import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createGzip } from "node:zlib";
import { runProcess, sealedFirewall } from "./box.js";

/**
 * Functions: a site folder in Artifacts whose published version has a function.json runs
 * that program for its API routes, in a Docker container of its own on a sealed network.
 * function.json says only the image and the command, the first and the last line of the
 * container; everything in between is Cora's. The container starts on the first request
 * and goes away when nobody calls it. See docs/functions.md.
 */
export const FUNCTION_FILE = "function.json";
export const FUNCTION_PORT = 8080;
export const FUNCTIONS_NETWORK = "cora-functions";
export const FUNCTION_NETWORK_POLICY = "function-sealed-v1";
export const FUNCTION_LIMITS = Object.freeze({ memory: 512, cpus: 1, timeout: 60, pids: 256 });
export const FUNCTION_ROUTES = Object.freeze(["/api/*"]);
// Cora's own image for what is not the agent's program: the network guard, the copy of the files, the copies of /data.
export const HELPER_DOCKERFILE = "FROM alpine:3.22\nRUN apk add --no-cache iptables ip6tables tar\n";
export const HELPER_IMAGE = `cora-fn-helper:${createHash("sha256").update(HELPER_DOCKERFILE).digest("hex").slice(0, 12)}`;
export const BODY_LIMIT = 10 * 1024 * 1024;
export const SPEC_BYTES = 64 * 1024;
const SPEC_KEYS = new Set(["image", "command"]);
const IDLE_MS = 10 * 60000;
const START_MS = 30000;
const PULL_MS = 10 * 60000;
const RETRY_MS = 10000;
const REQUESTS_KEPT = 100;
const OUTPUT_LINES = 300;
const BACKUPS_KEPT = 10;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// Variables of the container itself, and those the docker command line reads for its own connection.
const RESERVED = /^(PORT|HOME|PATH|HOSTNAME|(DOCKER|BUILDX|BUILDKIT|COMPOSE)_.*|(HTTPS?|NO|ALL|FTP)_PROXY)$/i;
const IMAGE = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(@sha256:[a-f0-9]{64})?$/;
const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "host"]);
const CORA_COOKIES = new Set(["__Host-cora_share", "cora_share", "__Host-cora_raw", "cora_raw"]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hash = (...parts) => createHash("sha256").update(parts.map(String).join("\0")).digest("hex");
const lastLines = (text, count = 8) => String(text || "").trim().split("\n").slice(-count).join("\n").slice(-2000);

export class FunctionError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

export const validEnvName = (name) => ENV_NAME.test(String(name)) && !RESERVED.test(String(name));

/**
 * A function.json read and checked: `{ spec }` with its image and its command, or `{ error }`
 * saying what is wrong. Both are required and nothing else is accepted: Cora sets the rest.
 */
export function parseFunctionSpec(text) {
  let raw;
  try { raw = JSON.parse(String(text ?? "")); } catch (error) { return { error: `function.json is not valid JSON: ${error.message}` }; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "function.json must be an object with image and command" };
  const extra = Object.keys(raw).filter((key) => !SPEC_KEYS.has(key));
  if (extra.length) return { error: `function.json takes only image and command, Cora sets everything else: remove ${extra.join(", ")}` };
  const image = typeof raw.image === "string" ? raw.image.trim() : raw.image;
  if (image === undefined || image === null || image === "") return { error: "function.json needs image, the Docker image the program runs in, for example \"node:22-alpine\"" };
  if (typeof image !== "string" || image.length > 255 || !IMAGE.test(image)) return { error: "image must be a Docker image such as node:22-alpine or python:3.13-alpine" };
  const needed = { error: "function.json needs command, what starts the program, for example [\"node\", \"server.js\"]" };
  const wrong = { error: "command must be a command line, or a list of words such as [\"node\", \"server.js\"]" };
  let command;
  if (raw.command === undefined || raw.command === null) return needed;
  if (typeof raw.command === "string") {
    command = raw.command.trim();
    if (!command) return needed;
    if (command.length > 2000 || command.includes("\0")) return wrong;
  } else if (Array.isArray(raw.command)) {
    if (!raw.command.length) return needed;
    if (raw.command.length > 64 || raw.command.some((word) => typeof word !== "string" || word.length > 2000 || word.includes("\0")) || !raw.command[0].trim()) return wrong;
    command = [...raw.command];
  } else return wrong;
  return { spec: { image, command } };
}

/** Whether a path goes to the function: "/api/*" takes /api and everything under it, a route without a star only itself. */
export function routeMatches(routes, pathname) {
  return routes.some((route) => {
    if (!route.endsWith("*")) return pathname === route;
    const prefix = route.slice(0, -1);
    return pathname.startsWith(prefix) || (prefix.length > 1 && prefix.endsWith("/") && pathname === prefix.slice(0, -1));
  });
}

/** Secret values replaced by their names, in anything Cora shows of a function. */
export function mask(text, masks = []) {
  let out = String(text ?? "");
  for (const [value, name] of masks) if (value) out = out.split(value).join(`[${name}]`);
  return out;
}

const octal = (value, length) => `${value.toString(8).padStart(length - 1, "0")}\0`;

function tarHeader(name, size, type = "0") {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write(octal(0o755, 8), 100, 8, "ascii");
  block.write(octal(0, 8), 108, 8, "ascii");
  block.write(octal(0, 8), 116, 8, "ascii");
  block.write(octal(size, 12), 124, 12, "ascii");
  block.write(octal(0, 12), 136, 12, "ascii");
  block.fill(0x20, 148, 156);
  block.write(type, 156, 1, "ascii");
  block.write("ustar\0", 257, 6, "ascii");
  block.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return block;
}

const padding = (size) => Buffer.alloc((512 - (size % 512)) % 512);

/** A pax record "<length> path=<value>\n", whose length counts itself. */
function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bytes = Buffer.byteLength(body);
  let length = bytes + 1;
  while (String(length).length + bytes !== length) length = String(length).length + bytes;
  return `${length}${body}`;
}

/** A folder's files as a tar stream, read one at a time: what the container gets as /app. */
export async function* tarStream(tree, open) {
  for (const [path, file] of [...tree.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (Buffer.byteLength(path) > 100) {
      const record = Buffer.from(paxRecord("path", path), "utf8");
      yield tarHeader("PaxHeader", record.length, "x");
      yield record;
      yield padding(record.length);
    }
    yield tarHeader(path, file.size, "0");
    let sent = 0;
    for await (const chunk of open(file)) {
      sent += chunk.length;
      if (sent > file.size) throw new FunctionError(`${path} changed while it was copied`);
      yield chunk;
    }
    if (sent !== file.size) throw new FunctionError(`${path} is not complete`);
    yield padding(file.size);
  }
  yield Buffer.alloc(1024);
}

/** One docker command fed from a stream, or writing to one: copying files in and saving /data out. */
function pipeDocker(docker, args, { input = null, output = null, timeoutMs = 5 * 60000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(docker, args, { stdio: ["pipe", output ? "pipe" : "ignore", "pipe"] });
    let stderr = "";
    let failure = "";
    const timer = setTimeout(() => { failure = "took too long"; child.kill("SIGKILL"); }, timeoutMs);
    child.stderr.on("data", (chunk) => { if (stderr.length < 16384) stderr += chunk; });
    child.on("error", (error) => { failure = error.message; });
    child.stdin.on("error", () => {});
    if (input) {
      const source = Readable.from(input);
      source.on("error", (error) => { failure = error.message; child.kill("SIGKILL"); });
      source.pipe(child.stdin);
    } else child.stdin.end();
    let written = Promise.resolve();
    if (output) {
      written = new Promise((done) => {
        child.stdout.pipe(output.transform).pipe(output.file);
        output.file.on("finish", done);
        output.file.on("error", (error) => { failure = error.message; done(); });
      });
    }
    child.on("close", async (code) => {
      clearTimeout(timer);
      await written;
      resolve({ code: failure ? -1 : code, stderr: failure || stderr });
    });
  });
}

/** Whether something answers HTTP on the port: Docker's proxy accepts a connection even when nothing listens behind it. */
function probe(host, port) {
  return new Promise((resolve) => {
    const req = request({ host, port, path: "/", method: "GET", timeout: 1500, headers: { "User-Agent": "cora-function-probe" } }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  });
}

function forwardHeaders(incoming, { access, email, host, proto, ip }) {
  const out = {};
  for (const [name, value] of Object.entries(incoming)) {
    const key = name.toLowerCase();
    if (HOP.has(key) || key.startsWith("x-cora-") || key.startsWith("x-forwarded-") || key === "forwarded") continue;
    if (key === "cookie") {
      const kept = String(value).split(";").map((part) => part.trim()).filter((part) => part && !CORA_COOKIES.has(part.slice(0, part.indexOf("=") < 0 ? part.length : part.indexOf("="))));
      if (kept.length) out.cookie = kept.join("; ");
      continue;
    }
    out[key] = value;
  }
  out.host = host;
  out["x-forwarded-host"] = host;
  out["x-forwarded-proto"] = proto;
  if (ip) out["x-forwarded-for"] = ip;
  out["x-cora-access"] = access;
  if (email) out["x-cora-email"] = email;
  return out;
}

function responseHeaders(incoming) {
  const out = {};
  for (const [name, value] of Object.entries(incoming)) if (!HOP.has(name.toLowerCase())) out[name] = value;
  out["x-content-type-options"] = "nosniff";
  out["x-robots-tag"] = "noindex, nofollow";
  return out;
}

export class Functions {
  constructor({ docker, helperImage = HELPER_IMAGE, home, store, artifacts, vault = null, log = () => {}, host = "127.0.0.1", idleMs = IDLE_MS, startMs = START_MS }) {
    Object.assign(this, { docker, helperImage, store, artifacts, vault, log, host, idleMs, startMs });
    this.helperReady = null;
    // What this run of Cora already knows is there: the guards (and their ports), images, volumes, the network.
    this.guards = new Map();
    this.images = new Set();
    this.apps = new Set();
    this.datas = new Set();
    this.networkReady = false;
    this.dir = join(home, "functions");
    this.live = new Map();
    this.locks = new Map();
    this.failures = new Map();
    this.requestLogs = new Map();
    this.specs = new Map();
    this.timer = null;
  }

  name(id) { return `cora-fn-${id}`; }
  guard(id) { return `cora-fn-net-${id}`; }
  dataVolume(id) { return `cora-fn-data-${id}`; }
  appVolume(id, key) { return `cora-fn-app-${id}-${key.slice(0, 12)}`; }

  folderDir(id) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new FunctionError("invalid folder", 400);
    const dir = join(this.dir, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  state(id) {
    try { return JSON.parse(readFileSync(join(this.folderDir(id), "state.json"), "utf8")) || {}; } catch { return {}; }
  }

  saveState(id, state) {
    writeFileSync(join(this.folderDir(id), "state.json"), JSON.stringify(state, null, 2), { mode: 0o600 });
  }

  withLock(id, work) {
    const previous = this.locks.get(id) || Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    const tail = next.catch(() => {});
    this.locks.set(id, tail);
    tail.then(() => { if (this.locks.get(id) === tail) this.locks.delete(id); });
    return next;
  }

  async run(args, options = {}) {
    return runProcess(this.docker, args, { timeoutMs: 60000, ...options });
  }

  async must(args, what, options = {}) {
    const result = await this.run(args, options);
    if (result.code !== 0) throw new FunctionError(`${what}: ${lastLines(result.stderr, 3) || `exit ${result.code}`}`);
    return result.stdout.toString("utf8").trim();
  }

  /* ---------- what a folder asks for ---------- */

  /** The function.json of a tree: null when there is none, `{ error }` when it is wrong, `{ spec }` otherwise. */
  async specFor(tree) {
    const file = tree.get(FUNCTION_FILE);
    if (!file) return null;
    const key = `${file.sha}:${file.storage || ""}`;
    if (this.specs.has(key)) return this.specs.get(key);
    let parsed;
    if (file.storage) parsed = { error: "functions are not available in a sealed agent's folder" };
    else if (file.size > SPEC_BYTES) parsed = { error: "function.json is larger than 64 KB" };
    else {
      const bytes = await this.artifacts.readFile(file, SPEC_BYTES);
      parsed = bytes ? parseFunctionSpec(Buffer.from(bytes).toString("utf8")) : { error: "function.json could not be read" };
    }
    if (this.specs.size > 500) this.specs.clear();
    this.specs.set(key, parsed);
    return parsed;
  }

  /** The secrets bound to a folder, read from the vault: values for the container, masks for what Cora shows. */
  secretsFor(folder) {
    const names = Array.isArray(folder.functionSecrets) ? folder.functionSecrets : [];
    const env = {};
    const masks = [];
    const missing = [];
    const parts = [];
    for (const name of names) {
      const secret = this.store.vaultSecret?.(name);
      if (!secret || !this.vault) { missing.push(name); continue; }
      const value = Buffer.from(this.vault.value(secret)).toString("utf8");
      env[name] = value;
      if (String(value).length >= 4) masks.push([String(value), name]);
      parts.push(`${name}:${secret.id}:${secret.updatedAt || secret.createdAt || ""}`);
    }
    masks.sort((a, b) => b[0].length - a[0].length);
    return { env, masks, missing, fingerprint: hash(...parts) };
  }

  keys(commit, spec, fingerprint) {
    const appKey = hash("app", commit.tree);
    const runKey = hash("run", appKey, spec.image, JSON.stringify(spec.command), fingerprint);
    return { appKey, runKey };
  }

  /* ---------- the container ---------- */

  /** The running container for this version of the folder: started, or built and started, when it is not. */
  async ensure(folder, commit, spec) {
    const id = folder.id;
    const secrets = this.secretsFor(folder);
    const keys = this.keys(commit, spec, secrets.fingerprint);
    const ready = this.live.get(id);
    if (ready?.runKey === keys.runKey && ready.port) return ready;
    return this.withLock(id, async () => {
      const again = this.live.get(id);
      if (again?.runKey === keys.runKey && again.port) return again;
      const failed = this.failures.get(id);
      if (failed?.runKey === keys.runKey && Date.now() - failed.at < RETRY_MS) throw new FunctionError(failed.message, failed.status);
      if (again) await this.removeFunction(id);
      this.live.delete(id);
      try {
        const port = await this.start(folder, commit, spec, keys, secrets);
        const entry = { runKey: keys.runKey, appKey: keys.appKey, commitId: commit.id, port, startedAt: Date.now(), lastUsed: Date.now(), inflight: 0, masks: secrets.masks };
        this.live.set(id, entry);
        this.failures.delete(id);
        this.log({ type: "artifact", text: `funzione di ${folder.path} avviata (${commit.id.slice(3, 10)})` });
        this.arm();
        return entry;
      } catch (error) {
        const message = mask(error.message, secrets.masks);
        const status = error instanceof FunctionError ? error.status : 502;
        this.failures.set(id, { runKey: keys.runKey, at: Date.now(), message, status });
        this.log({ type: "warning", text: `funzione di ${folder.path}: ${message.split("\n")[0].slice(0, 200)}` });
        await this.removeFunction(id).catch(() => {});
        throw new FunctionError(message, status);
      }
    });
  }

  async start(folder, commit, spec, keys, secrets) {
    const id = folder.id;
    if (secrets.missing.length) throw new FunctionError(`the secrets ${secrets.missing.join(", ")} are bound to this function but are not in the vault`, 503);
    await this.helper();
    await this.pull(spec.image);
    await this.removeFunction(id);
    const port = await this.ensureGuard(id);
    const fresh = await this.ensureData(id);
    const volume = await this.ensureApp(id, commit, keys.appKey);
    const state = this.state(id);
    if (state.served && state.served !== keys.appKey && !fresh) await this.backupData(id, commit);
    // The first line is the agent's image, the last its command: every line in between is Cora's.
    const [entrypoint, ...args] = typeof spec.command === "string" ? ["/bin/sh", "-c", spec.command] : spec.command;
    await this.must(["run", "-d", "--name", this.name(id), "--restart", "no", "--network", `container:${this.guard(id)}`,
      "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m", "--memory", `${FUNCTION_LIMITS.memory}m`, "--memory-swap", `${FUNCTION_LIMITS.memory}m`,
      "--cpus", String(FUNCTION_LIMITS.cpus), "--pids-limit", String(FUNCTION_LIMITS.pids),
      "-v", `${volume}:/app:ro`, "-v", `${this.dataVolume(id)}:/data`, "-w", "/app",
      "-e", `PORT=${FUNCTION_PORT}`, "-e", "HOME=/tmp", ...Object.keys(secrets.env).flatMap((name) => ["-e", name]),
      "--label", `cora.function=${id}`, "--label", `cora.functionVersion=${keys.runKey}`,
      "--entrypoint", entrypoint, spec.image, ...args], "the function did not start", { env: secrets.env });
    await this.waitReady(id, port);
    if (state.served !== keys.appKey) {
      state.previous = state.served || "";
      state.served = keys.appKey;
      this.saveState(id, state);
      await this.pruneApps(id, [keys.appKey, state.previous]).catch(() => {});
    }
    return port;
  }

  /** Cora's helper image, built on this host the first time a function needs it: Alpine with iptables and tar. */
  helper() {
    this.helperReady ||= (async () => {
      if (await this.imageReady(this.helperImage)) return;
      const built = await this.run(["build", "--tag", this.helperImage, "--label", "cora.functions=1", "-"], { input: HELPER_DOCKERFILE, timeoutMs: PULL_MS });
      if (built.code !== 0) throw new FunctionError(`could not build Cora's helper image for functions: ${lastLines(built.stderr, 3) || `exit ${built.code}`}`, 503);
    })().catch((error) => {
      this.helperReady = null;
      throw error;
    });
    return this.helperReady;
  }

  /** The image function.json names, downloaded once. */
  async pull(image) {
    if (await this.imageReady(image)) return;
    const pulled = await this.run(["pull", image], { timeoutMs: PULL_MS });
    if (pulled.code !== 0) throw new FunctionError(`could not pull the image ${image}: ${lastLines(pulled.stderr, 3) || `exit ${pulled.code}`}`, 502);
  }

  /**
   * A version just published: Cora's helper, its image and its files in their volume are made ready
   * now, so that its first request only starts the container.
   */
  async warm(folderId) {
    const folder = this.store.artifactFolder(folderId);
    const commit = folder?.head ? this.store.artifactCommit(folder.head) : null;
    if (!commit || folder.sealedAgentId) return;
    const parsed = await this.specFor(this.artifacts.readTree(commit.tree));
    if (!parsed?.spec) return;
    await this.helper();
    await this.pull(parsed.spec.image);
    await this.withLock(folderId, async () => {
      if (this.store.artifactFolder(folderId)?.head !== commit.id) return;
      await this.ensureApp(folderId, commit, this.keys(commit, parsed.spec, "").appKey);
    });
  }

  async imageReady(image) {
    if (this.images.has(image)) return true;
    const ready = (await this.run(["image", "inspect", image, "--format", "{{.Id}}"], { timeoutMs: 20000 })).code === 0;
    if (ready) this.images.add(image);
    return ready;
  }

  async volumeExists(volume) {
    return (await this.run(["volume", "inspect", volume, "--format", "{{.Name}}"], { timeoutMs: 20000 })).code === 0;
  }

  async ensureNetwork() {
    if (this.networkReady) return;
    const policy = await this.run(["network", "inspect", FUNCTIONS_NETWORK, "--format", '{{index .Options "com.docker.network.bridge.enable_icc"}}'], { timeoutMs: 20000 });
    if (policy.code === 0) {
      if (policy.stdout.toString("utf8").trim() !== "false") throw new FunctionError("the functions network must disable inter-container traffic", 503);
      this.networkReady = true;
      return;
    }
    const made = await this.run(["network", "create", "--driver", "bridge", "-o", "com.docker.network.bridge.enable_icc=false", "--label", "cora.functions=1", FUNCTIONS_NETWORK], { timeoutMs: 20000 });
    if (made.code !== 0 && !/already exists/.test(String(made.stderr))) throw new FunctionError(`docker network create failed: ${lastLines(made.stderr, 2)}`, 503);
    this.networkReady = true;
  }

  /**
   * The network namespace the function lives in: internet out, nothing private, in only on its port.
   * It outlives the function's container, so that a function starts again without it: the port on
   * 127.0.0.1 it published, as long as it runs.
   */
  async ensureGuard(id) {
    const known = this.guards.get(id);
    if (known) {
      const running = await this.run(["inspect", "-f", "{{.State.Running}}", this.guard(id)], { timeoutMs: 10000 });
      if (running.code === 0 && running.stdout.toString("utf8").trim() === "true") return known.port;
      this.guards.delete(id);
    }
    await this.ensureNetwork();
    await this.run(["rm", "-f", this.guard(id)], { timeoutMs: 60000 });
    try {
      await this.must(["run", "-d", "--name", this.guard(id), "--restart", "no", "--network", FUNCTIONS_NETWORK,
        "--dns", "1.1.1.1", "--dns", "9.9.9.9", "--cap-drop", "ALL", "--cap-add", "NET_ADMIN", "--security-opt", "no-new-privileges",
        "--read-only", "--tmpfs", "/run:rw,noexec,nosuid,size=1m", "--memory", "16m", "--cpus", "0.1", "--pids-limit", "8",
        "-p", `127.0.0.1::${FUNCTION_PORT}`, "--label", `cora.function=${id}`, "--label", `cora.networkPolicy=${FUNCTION_NETWORK_POLICY}`,
        "--entrypoint", "/bin/sh", this.helperImage, "-c", sealedFirewall([FUNCTION_PORT], { announce: true })], "the function's network did not start");
      await this.waitFirewall(id);
      const port = await this.port(id);
      this.guards.set(id, { port });
      return port;
    } catch (error) {
      this.networkReady = false;
      await this.run(["rm", "-f", this.guard(id)], { timeoutMs: 60000 });
      throw error;
    }
  }

  /** The guard says on its output when its rules are in: nothing else writes there, and the program does not exist yet. */
  async waitFirewall(id) {
    const deadline = Date.now() + 15000;
    let checked = Date.now();
    while (Date.now() < deadline) {
      const logs = await this.run(["logs", this.guard(id)], { timeoutMs: 10000 });
      const said = `${logs.stdout.toString("utf8")}\n${logs.stderr}`;
      if (logs.code === 0 && /^cora-network-ready$/m.test(logs.stdout.toString("utf8"))) return;
      if (Date.now() - checked > 1000) {
        checked = Date.now();
        const running = await this.run(["inspect", "-f", "{{.State.Running}}", this.guard(id)], { timeoutMs: 10000 });
        if (running.stdout.toString("utf8").trim() !== "true") throw new FunctionError(`the function's firewall is unavailable: ${lastLines(said, 3) || "the guard stopped"}`, 503);
      }
      await sleep(50);
    }
    throw new FunctionError("the function's firewall is unavailable: it did not start in time", 503);
  }

  /**
   * /data, the folder's own: made once, owned by the function's user. True when it was just made.
   * The mode is set while root still owns it: without CAP_FOWNER root cannot chmod it after the chown.
   */
  async ensureData(id) {
    const volume = this.dataVolume(id);
    if (this.datas.has(volume)) return false;
    if (await this.volumeExists(volume)) {
      this.datas.add(volume);
      return false;
    }
    await this.must(["volume", "create", "--label", `cora.function=${id}`, "--label", "cora.functionData=1", volume], "could not create /data");
    await this.must(["run", "--rm", "--network", "none", "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--security-opt", "no-new-privileges",
      "-v", `${volume}:/data`, "--entrypoint", "/bin/sh", this.helperImage, "-c", "chmod 700 /data && chown 1000:1000 /data"], "could not prepare /data");
    this.datas.add(volume);
    return true;
  }

  /** The volume with the folder's files at this version: copied once, then reused by every start. */
  async ensureApp(id, commit, appKey) {
    const volume = this.appVolume(id, appKey);
    if (this.apps.has(volume)) return volume;
    const state = this.state(id);
    if (!state.ready?.[appKey] || !(await this.volumeExists(volume))) {
      await this.prepareApp(id, commit, volume);
      const saved = this.state(id);
      saved.ready = { [appKey]: Date.now(), ...(saved.served && saved.ready?.[saved.served] ? { [saved.served]: saved.ready[saved.served] } : {}) };
      this.saveState(id, saved);
    }
    this.apps.add(volume);
    return volume;
  }

  /** The folder's files at this version in a volume of their own, read-only for the program. */
  async prepareApp(id, commit, volume) {
    await this.run(["volume", "rm", "-f", volume], { timeoutMs: 30000 });
    await this.must(["volume", "create", "--label", `cora.function=${id}`, volume], "could not create the function's volume");
    const tree = this.artifacts.readTree(commit.tree);
    const copied = await pipeDocker(this.docker, ["run", "-i", "--rm", "--network", "none", "--user", "0:0", "--cap-drop", "ALL",
      "--cap-add", "CHOWN", "--cap-add", "FOWNER", "--cap-add", "DAC_OVERRIDE", "--security-opt", "no-new-privileges",
      "-v", `${volume}:/app`, "--entrypoint", "/bin/sh", this.helperImage, "-c", "tar -x -f - -C /app --no-same-owner && chown -R 1000:1000 /app"],
    { input: tarStream(tree, (file) => this.artifacts.stream(file.sha, null, file.storage)) });
    if (copied.code !== 0) throw new FunctionError(`could not copy the folder's files: ${lastLines(copied.stderr, 3)}`);
  }

  /** A copy of /data before another version goes on air: the last ten are kept. */
  async backupData(id, commit) {
    const dir = join(this.folderDir(id), "backups");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${commit.id.slice(3, 10)}.tar.gz`;
    const file = createWriteStream(join(dir, name), { mode: 0o600 });
    const saved = await pipeDocker(this.docker, ["run", "--rm", "--network", "none", "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "-v", `${this.dataVolume(id)}:/data:ro`, "--entrypoint", "/bin/sh", this.helperImage, "-c", "tar -c -f - -C /data ."], { output: { transform: createGzip(), file } });
    if (saved.code !== 0) {
      rmSync(join(dir, name), { force: true });
      throw new FunctionError(`could not save /data before the new version: ${lastLines(saved.stderr, 3)}`);
    }
    for (const old of this.backups(id).slice(BACKUPS_KEPT)) rmSync(join(dir, old.name), { force: true });
  }

  backups(id) {
    const dir = join(this.folderDir(id), "backups");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => name.endsWith(".tar.gz")).sort().reverse().map((name) => ({ name, size: statSync(join(dir, name)).size }));
  }

  async pruneApps(id, keep) {
    const wanted = new Set(keep.filter(Boolean).map((key) => this.appVolume(id, key)));
    const listed = await this.run(["volume", "ls", "-q", "--filter", `label=cora.function=${id}`], { timeoutMs: 20000 });
    if (listed.code !== 0) return;
    for (const volume of listed.stdout.toString("utf8").split("\n").map((line) => line.trim()).filter(Boolean)) {
      if (volume.startsWith(`cora-fn-app-${id}-`) && !wanted.has(volume)) {
        this.apps.delete(volume);
        await this.run(["volume", "rm", "-f", volume], { timeoutMs: 30000 });
      }
    }
  }

  async port(id) {
    const out = await this.must(["port", this.guard(id), `${FUNCTION_PORT}/tcp`], "the function's port is not published");
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(out)?.[1] || /:(\d+)\s*$/m.exec(out)?.[1]);
    if (!port) throw new FunctionError("the function's port is not published");
    return port;
  }

  async waitReady(id, port) {
    const deadline = Date.now() + this.startMs;
    let checked = 0;
    while (Date.now() < deadline) {
      if (await probe(this.host, port)) return;
      if (Date.now() - checked > 1000) {
        checked = Date.now();
        const state = await this.run(["inspect", "-f", "{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}", this.name(id)], { timeoutMs: 10000 });
        const [running, code, oom] = state.stdout.toString("utf8").trim().split(" ");
        if (state.code !== 0 || running !== "true") {
          const output = await this.liveOutput(id, 8);
          throw new FunctionError(oom === "true" ? "the function ran out of memory while starting" : `the function stopped while starting (exit ${code || "?"})${output ? `:\n${output}` : ""}`);
        }
      }
      await sleep(50);
    }
    throw new FunctionError(`the function did not answer on $PORT within ${Math.round(this.startMs / 1000)} seconds`, 504);
  }

  /** Stops a function's container, keeping what it printed. Its guard stays, ready for the next start. */
  async removeFunction(id) {
    const live = await this.liveOutput(id, OUTPUT_LINES).catch(() => "");
    if (live) {
      const file = join(this.folderDir(id), "output.log");
      appendFileSync(file, `${live}\n`, { mode: 0o600 });
      const lines = readFileSync(file, "utf8").split("\n");
      if (lines.length > OUTPUT_LINES * 3) writeFileSync(file, lines.slice(-OUTPUT_LINES * 2).join("\n"), { mode: 0o600 });
    }
    await this.run(["rm", "-f", "-v", this.name(id)], { timeoutMs: 60000 });
  }

  async stop(id) {
    return this.withLock(id, async () => {
      this.live.delete(id);
      await this.removeFunction(id);
    });
  }

  /** A new version went on air: the next request starts it. */
  published(folderId) {
    this.failures.delete(folderId);
    const warm = () => this.warm(folderId).catch((error) => this.log({ type: "warning", text: `funzione ${folderId}: ${error.message}` }));
    if (!this.live.has(folderId)) {
      warm();
      return Promise.resolve();
    }
    return this.stop(folderId).catch((error) => this.log({ type: "warning", text: `funzione ${folderId}: ${error.message}` })).then(() => { warm(); });
  }

  /** A deleted folder leaves no container and no versions; its /data and its copies stay, as a backup. */
  async deleted(folderId) {
    await this.withLock(folderId, async () => {
      this.live.delete(folderId);
      await this.removeFunction(folderId);
      this.guards.delete(folderId);
      await this.run(["rm", "-f", this.guard(folderId)], { timeoutMs: 60000 });
      await this.pruneApps(folderId, []);
    }).catch(() => {});
  }

  arm() {
    if (this.timer) return;
    this.timer = setInterval(() => this.reap().catch(() => {}), 60000);
    this.timer.unref?.();
  }

  async reap(now = Date.now()) {
    for (const [id, entry] of [...this.live]) {
      if (entry.inflight > 0 || now - entry.lastUsed < this.idleMs) continue;
      await this.withLock(id, async () => {
        const current = this.live.get(id);
        if (current !== entry || entry.inflight > 0 || Date.now() - entry.lastUsed < this.idleMs) return;
        this.live.delete(id);
        await this.removeFunction(id);
      });
    }
    if (!this.live.size && this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** Containers left by a previous run of Cora, guards included: they start again on the next request. */
  async cleanup() {
    this.guards.clear();
    const listed = await this.run(["ps", "-aq", "--filter", "label=cora.function"], { timeoutMs: 20000 });
    const ids = listed.code === 0 ? listed.stdout.toString("utf8").split("\n").map((line) => line.trim()).filter(Boolean) : [];
    if (ids.length) await this.run(["rm", "-f", "-v", ...ids], { timeoutMs: 60000 });
    return ids.length;
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /* ---------- requests ---------- */

  addRequest(id, entry) {
    const list = this.requestsOf(id);
    list.push(entry);
    if (list.length > REQUESTS_KEPT) list.splice(0, list.length - REQUESTS_KEPT);
    try {
      const file = join(this.folderDir(id), "requests.jsonl");
      appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      if (statSync(file).size > 512 * 1024) writeFileSync(file, `${list.map((item) => JSON.stringify(item)).join("\n")}\n`, { mode: 0o600 });
    } catch {}
  }

  requestsOf(id) {
    if (!this.requestLogs.has(id)) {
      let list = [];
      try {
        list = readFileSync(join(this.folderDir(id), "requests.jsonl"), "utf8").split("\n").filter(Boolean).slice(-REQUESTS_KEPT).map((line) => JSON.parse(line));
      } catch { list = []; }
      this.requestLogs.set(id, list);
    }
    return this.requestLogs.get(id);
  }

  /** One request on its way to the function, and its answer on its way back. */
  async proxy(req, res, { folder, commit, spec, path, search = "", access, email = "", host, proto = "https", agent = "" }) {
    const id = folder.id;
    const started = Date.now();
    const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim();
    const entry = { at: started, method: req.method, path: path.slice(0, 300), status: 0, ms: 0, who: agent ? `agent:${agent}` : email || access };
    const fail = (status, message) => {
      entry.status = status;
      entry.error = String(message).split("\n")[0].slice(0, 300);
      entry.ms = Date.now() - started;
      this.addRequest(id, entry);
      if (!res.headersSent) {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        res.end(JSON.stringify({ error: message }));
      } else res.destroy();
    };
    const declared = Number(req.headers["content-length"] || 0);
    if (declared > BODY_LIMIT) return fail(413, "the request body is larger than 10 MB");
    let live;
    try {
      live = await this.ensure(folder, commit, spec);
    } catch (error) {
      return fail(error.status || 502, error.message);
    }
    entry.path = mask(entry.path, live.masks);
    live.inflight += 1;
    live.lastUsed = Date.now();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      live.inflight -= 1;
      live.lastUsed = Date.now();
    };
    let timedOut = false;
    const upstream = request({ host: this.host, port: live.port, method: req.method, path: `${path}${search}`, headers: forwardHeaders(req.headers, { access: agent ? "agent" : access, email, host, proto, ip }) });
    const timer = setTimeout(() => { timedOut = true; upstream.destroy(new Error("timeout")); }, FUNCTION_LIMITS.timeout * 1000);
    upstream.on("response", (response) => {
      entry.status = response.statusCode || 502;
      res.writeHead(entry.status, responseHeaders(response.headers));
      response.pipe(res);
      response.on("end", () => {
        clearTimeout(timer);
        finish();
        entry.ms = Date.now() - started;
        this.addRequest(id, entry);
      });
      response.on("error", () => { clearTimeout(timer); finish(); res.destroy(); });
    });
    upstream.on("error", async (error) => {
      clearTimeout(timer);
      finish();
      if (timedOut) return fail(504, `the function did not answer within ${FUNCTION_LIMITS.timeout} seconds`);
      // The container may be gone (out of memory, a crash): the next request starts it again.
      if (this.live.get(id) === live) this.live.delete(id);
      const state = await this.run(["inspect", "-f", "{{.State.Running}} {{.State.OOMKilled}}", this.name(id)], { timeoutMs: 10000 }).catch(() => null);
      const oom = state?.stdout?.toString("utf8").trim().endsWith("true");
      fail(502, oom ? `the function ran out of memory (${FUNCTION_LIMITS.memory} MB)` : `the function did not answer: ${error.message}`);
    });
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        clearTimeout(timer);
        upstream.destroy();
        finish();
        req.unpipe(upstream);
        fail(413, "the request body is larger than 10 MB");
      }
    });
    req.pipe(upstream);
  }

  /** A request an agent sends to the published function, without a link: its answer as text, secrets masked. */
  async call(folder, commit, spec, { method = "GET", path = "/", body = "", headers = {}, agent = "" }) {
    const id = folder.id;
    const started = Date.now();
    const entry = { at: started, method, path: String(path).slice(0, 300), status: 0, ms: 0, who: `agent:${agent}` };
    let live;
    try {
      live = await this.ensure(folder, commit, spec);
    } catch (error) {
      Object.assign(entry, { status: error.status || 502, error: error.message.split("\n")[0].slice(0, 300), ms: Date.now() - started });
      this.addRequest(id, entry);
      throw error;
    }
    entry.path = mask(entry.path, live.masks);
    live.inflight += 1;
    live.lastUsed = Date.now();
    const limit = 64 * 1024;
    try {
      const sent = Buffer.from(String(body ?? ""), "utf8");
      if (sent.length > BODY_LIMIT) throw new FunctionError("the request body is larger than 10 MB", 413);
      const result = await new Promise((resolve, reject) => {
        const upstream = request({ host: this.host, port: live.port, method, path, headers: { ...forwardHeaders(headers, { access: "agent", email: "", host: "function.local", proto: "http", ip: "" }), "x-cora-agent": agent, "content-length": String(sent.length) } }, (response) => {
          const chunks = [];
          let size = 0;
          response.on("data", (chunk) => { size += chunk.length; if (size <= limit) chunks.push(chunk); });
          response.on("end", () => resolve({ status: response.statusCode || 502, headers: response.headers, body: Buffer.concat(chunks).toString("utf8").slice(0, limit), truncated: size > limit }));
          response.on("error", reject);
        });
        upstream.setTimeout(FUNCTION_LIMITS.timeout * 1000, () => upstream.destroy(new FunctionError(`the function did not answer within ${FUNCTION_LIMITS.timeout} seconds`, 504)));
        upstream.on("error", (error) => reject(error instanceof FunctionError ? error : new FunctionError(`the function did not answer: ${error.message}`)));
        upstream.end(sent);
      });
      Object.assign(entry, { status: result.status, ms: Date.now() - started });
      this.addRequest(id, entry);
      return { status: result.status, headers: { "content-type": result.headers["content-type"] || "" }, body: mask(result.body, live.masks), truncated: result.truncated };
    } catch (error) {
      if (this.live.get(id) === live && !(error.status === 504 || error.status === 413)) this.live.delete(id);
      Object.assign(entry, { status: error.status || 502, error: mask(error.message, live.masks).slice(0, 300), ms: Date.now() - started });
      this.addRequest(id, entry);
      throw error instanceof FunctionError ? new FunctionError(mask(error.message, live.masks), error.status) : new FunctionError(mask(error.message, live.masks));
    } finally {
      live.inflight -= 1;
      live.lastUsed = Date.now();
    }
  }

  /* ---------- what the panel and the agents see ---------- */

  async liveOutput(id, lines = OUTPUT_LINES) {
    const result = await this.run(["logs", "--tail", String(lines), "--timestamps", this.name(id)], { timeoutMs: 20000, maxBytes: 1024 * 1024 });
    if (result.code !== 0) return "";
    const all = `${result.stdout.toString("utf8")}\n${result.stderr}`.split("\n").filter(Boolean);
    return all.sort().slice(-lines).join("\n");
  }

  async output(folder, lines = OUTPUT_LINES) {
    const id = folder.id;
    let saved = "";
    try { saved = readFileSync(join(this.folderDir(id), "output.log"), "utf8"); } catch {}
    const live = await this.liveOutput(id, lines).catch(() => "");
    const masks = [...this.secretsFor(folder).masks, ...(this.live.get(id)?.masks || [])];
    return mask(`${saved}\n${live}`.split("\n").filter(Boolean).slice(-lines).join("\n"), masks);
  }

  async status(folder, { output = true } = {}) {
    const id = folder.id;
    const commit = folder.head ? this.store.artifactCommit(folder.head) : null;
    const parsed = commit ? await this.specFor(this.artifacts.readTree(commit.tree)) : null;
    if (!parsed) return { enabled: false };
    const live = this.live.get(id);
    const failure = this.failures.get(id);
    const secrets = this.secretsFor(folder);
    return {
      enabled: true,
      error: parsed.error || failure?.message || "",
      state: parsed.error ? "error" : live ? (live.commitId === folder.head ? "running" : "stale") : failure ? "error" : "stopped",
      version: live?.commitId || "",
      startedAt: live?.startedAt || 0,
      lastUsed: live?.lastUsed || 0,
      spec: parsed.spec ? { ...parsed.spec } : null,
      limits: FUNCTION_LIMITS,
      routes: FUNCTION_ROUTES,
      secrets: Array.isArray(folder.functionSecrets) ? folder.functionSecrets : [],
      missingSecrets: secrets.missing,
      requests: this.requestsOf(id).slice().reverse(),
      output: output ? await this.output(folder) : "",
      backups: this.backups(id),
    };
  }
}
