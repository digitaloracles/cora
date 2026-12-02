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
 * The container starts on the first request and goes away when nobody calls it. See
 * docs/functions.md.
 */
export const FUNCTION_FILE = "function.json";
export const FUNCTION_PORT = 8080;
export const FUNCTIONS_NETWORK = "cora-functions";
export const FUNCTION_NETWORK_POLICY = "function-sealed-v1";
export const FUNCTION_LIMITS = { memory: [64, 1024, 256], cpus: [0.1, 2, 0.5], timeout: [1, 300, 30] };
export const BODY_LIMIT = 10 * 1024 * 1024;
const IDLE_MS = 10 * 60000;
const START_MS = 30000;
const BUILD_MS = 10 * 60000;
const RETRY_MS = 10000;
const REQUESTS_KEPT = 100;
const OUTPUT_LINES = 300;
const BACKUPS_KEPT = 10;
const SPEC_BYTES = 64 * 1024;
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

/** A function.json read and checked: `{ spec }` with every default filled in, or `{ error }` saying what is wrong. */
export function parseFunctionSpec(text) {
  let raw;
  try { raw = JSON.parse(String(text ?? "")); } catch (error) { return { error: `function.json is not valid JSON: ${error.message}` }; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "function.json must be an object" };
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (!command) return { error: "function.json needs a command, for example \"node server.js\"" };
  if (command.length > 2000 || command.includes("\0")) return { error: "command is too long" };
  const build = raw.build === undefined || raw.build === null ? "" : typeof raw.build === "string" ? raw.build.trim() : null;
  if (build === null || build.length > 2000 || build.includes("\0")) return { error: "build must be a command line" };
  const image = raw.image === undefined || raw.image === null ? "" : typeof raw.image === "string" ? raw.image.trim() : null;
  if (image === null || (image && (image.length > 255 || !IMAGE.test(image)))) return { error: "image must be a Docker image such as golang:1.23" };
  const routes = raw.routes === undefined || raw.routes === null ? ["/api/*"] : raw.routes;
  if (!Array.isArray(routes) || !routes.length || routes.length > 20 || routes.some((route) => typeof route !== "string" || !route.startsWith("/") || route.startsWith("/_cora") || route.length > 200 || route.slice(0, -1).includes("*") || /[\s?#]/.test(route))) {
    return { error: "routes must be paths such as \"/api/*\", with a star only at the end and never under /_cora" };
  }
  const number = (name) => {
    const [min, max, fallback] = FUNCTION_LIMITS[name];
    if (raw[name] === undefined || raw[name] === null) return fallback;
    const value = Number(raw[name]);
    return typeof raw[name] === "number" && value >= min && value <= max ? value : NaN;
  };
  const memory = number("memory");
  const cpus = number("cpus");
  const timeout = number("timeout");
  if (!Number.isInteger(memory)) return { error: `memory is in MB, from ${FUNCTION_LIMITS.memory[0]} to ${FUNCTION_LIMITS.memory[1]}` };
  if (Number.isNaN(cpus)) return { error: `cpus goes from ${FUNCTION_LIMITS.cpus[0]} to ${FUNCTION_LIMITS.cpus[1]}` };
  if (!Number.isInteger(timeout)) return { error: `timeout is in seconds, from ${FUNCTION_LIMITS.timeout[0]} to ${FUNCTION_LIMITS.timeout[1]}` };
  const env = {};
  if (raw.env !== undefined && raw.env !== null) {
    if (typeof raw.env !== "object" || Array.isArray(raw.env)) return { error: "env must be an object of names and values" };
    const entries = Object.entries(raw.env);
    if (entries.length > 50) return { error: "at most 50 variables in env" };
    for (const [name, value] of entries) {
      if (!validEnvName(name)) return { error: `${name} cannot be set in env` };
      if (!["string", "number", "boolean"].includes(typeof value)) return { error: `env ${name} must be text` };
      const text = String(value);
      if (text.length > 4096 || text.includes("\0")) return { error: `env ${name} is too long` };
      env[name] = text;
    }
  }
  return { spec: { command, build, image, routes: routes.map(String), memory, cpus: Math.round(cpus * 100) / 100, timeout, env } };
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
  constructor({ docker, image, home, store, artifacts, vault = null, log = () => {}, host = "127.0.0.1", idleMs = IDLE_MS, startMs = START_MS, buildMs = BUILD_MS }) {
    Object.assign(this, { docker, image, store, artifacts, vault, log, host, idleMs, startMs, buildMs });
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
  builder(id) { return `cora-fn-build-${id}`; }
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
    const image = spec.image || this.image;
    const buildKey = hash("build", commit.tree, spec.build, image);
    const runKey = hash("run", buildKey, spec.command, image, spec.memory, spec.cpus, JSON.stringify(spec.env), fingerprint);
    return { buildKey, runKey, image };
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
      if (failed?.runKey === keys.runKey && (failed.build || Date.now() - failed.at < RETRY_MS)) throw new FunctionError(failed.message, failed.status);
      if (again) await this.remove(id);
      this.live.delete(id);
      try {
        const port = await this.start(folder, commit, spec, keys, secrets);
        const entry = { runKey: keys.runKey, buildKey: keys.buildKey, commitId: commit.id, port, startedAt: Date.now(), lastUsed: Date.now(), inflight: 0, masks: secrets.masks };
        this.live.set(id, entry);
        this.failures.delete(id);
        this.log({ type: "artifact", text: `funzione di ${folder.path} avviata (${commit.id.slice(3, 10)})` });
        this.arm();
        return entry;
      } catch (error) {
        const message = mask(error.message, secrets.masks);
        const status = error instanceof FunctionError ? error.status : 502;
        this.failures.set(id, { runKey: keys.runKey, at: Date.now(), message, status, build: Boolean(error.build) });
        this.log({ type: "warning", text: `funzione di ${folder.path}: ${message.split("\n")[0].slice(0, 200)}` });
        await this.remove(id).catch(() => {});
        throw new FunctionError(message, status);
      }
    });
  }

  async start(folder, commit, spec, keys, secrets) {
    const id = folder.id;
    if (secrets.missing.length) throw new FunctionError(`the secrets ${secrets.missing.join(", ")} are bound to this function but are not in the vault`, 503);
    if (!(await this.imageReady(this.image))) throw new FunctionError(`the desktop image ${this.image} is not built: functions need it`, 503);
    if (spec.image && !(await this.imageReady(spec.image))) await this.must(["pull", spec.image], `could not pull ${spec.image}`, { timeoutMs: 10 * 60000 });
    await this.ensureNetwork();
    await this.remove(id);
    await this.startGuard(id);
    const fresh = await this.ensureData(id);
    const state = this.state(id);
    const volume = this.appVolume(id, keys.buildKey);
    if (!state.ready?.[keys.buildKey] || !(await this.volumeExists(volume))) {
      await this.prepareApp(id, commit, spec, keys.image, volume, secrets);
      state.ready = { [keys.buildKey]: Date.now(), ...(state.served && state.ready?.[state.served] ? { [state.served]: state.ready[state.served] } : {}) };
      this.saveState(id, state);
    }
    if (state.served && state.served !== keys.buildKey && !fresh) await this.backupData(id, commit);
    const env = { ...spec.env, ...secrets.env };
    await this.must(["run", "-d", "--name", this.name(id), "--restart", "no", "--network", `container:${this.guard(id)}`,
      "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m", "--memory", `${spec.memory}m`, "--memory-swap", `${spec.memory}m`,
      "--cpus", String(spec.cpus), "--pids-limit", "128",
      "-v", `${volume}:/app:ro`, "-v", `${this.dataVolume(id)}:/data`, "-w", "/app",
      "-e", `PORT=${FUNCTION_PORT}`, "-e", "HOME=/tmp", ...Object.keys(env).flatMap((name) => ["-e", name]),
      "--label", `cora.function=${id}`, "--label", `cora.functionVersion=${keys.runKey}`,
      "--entrypoint", "/bin/sh", keys.image, "-c", spec.command], "the function did not start", { env });
    const port = await this.port(id);
    await this.waitReady(id, port);
    const saved = this.state(id);
    if (saved.served !== keys.buildKey) {
      saved.previous = saved.served || "";
      saved.served = keys.buildKey;
      this.saveState(id, saved);
      await this.pruneApps(id, [keys.buildKey, saved.previous]).catch(() => {});
    }
    return port;
  }

  async imageReady(image) {
    return (await this.run(["image", "inspect", image, "--format", "{{.Id}}"], { timeoutMs: 20000 })).code === 0;
  }

  async volumeExists(volume) {
    return (await this.run(["volume", "inspect", volume, "--format", "{{.Name}}"], { timeoutMs: 20000 })).code === 0;
  }

  async ensureNetwork() {
    const policy = await this.run(["network", "inspect", FUNCTIONS_NETWORK, "--format", '{{index .Options "com.docker.network.bridge.enable_icc"}}'], { timeoutMs: 20000 });
    if (policy.code === 0) {
      if (policy.stdout.toString("utf8").trim() !== "false") throw new FunctionError("the functions network must disable inter-container traffic", 503);
      return;
    }
    const made = await this.run(["network", "create", "--driver", "bridge", "-o", "com.docker.network.bridge.enable_icc=false", "--label", "cora.functions=1", FUNCTIONS_NETWORK], { timeoutMs: 20000 });
    if (made.code !== 0 && !/already exists/.test(String(made.stderr))) throw new FunctionError(`docker network create failed: ${lastLines(made.stderr, 2)}`, 503);
  }

  /** The network namespace the function lives in: internet out, nothing private, in only on its port. */
  async startGuard(id) {
    await this.must(["run", "-d", "--name", this.guard(id), "--restart", "no", "--network", FUNCTIONS_NETWORK,
      "--dns", "1.1.1.1", "--dns", "9.9.9.9", "--cap-drop", "ALL", "--cap-add", "NET_ADMIN", "--security-opt", "no-new-privileges",
      "--read-only", "--tmpfs", "/run:rw,noexec,nosuid,size=1m", "--memory", "64m", "--cpus", "0.1",
      "-p", `127.0.0.1::${FUNCTION_PORT}`, "--label", `cora.function=${id}`, "--label", `cora.networkPolicy=${FUNCTION_NETWORK_POLICY}`,
      "--entrypoint", "/bin/sh", this.image, "-c", sealedFirewall([FUNCTION_PORT])], "the function's network did not start");
    const ready = await this.run(["exec", this.guard(id), "sh", "-c", "i=0; until test -f /run/cora-network-ready; do i=$((i+1)); test $i -lt 100 || exit 1; sleep 0.1; done"], { timeoutMs: 20000 });
    if (ready.code !== 0) throw new FunctionError("the function's firewall is unavailable: it was not started", 503);
  }

  /** /data, the folder's own: made once, owned by the function's user. True when it was just made. */
  async ensureData(id) {
    const volume = this.dataVolume(id);
    if (await this.volumeExists(volume)) return false;
    await this.must(["volume", "create", "--label", `cora.function=${id}`, "--label", "cora.functionData=1", volume], "could not create /data");
    await this.must(["run", "--rm", "--network", "none", "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--security-opt", "no-new-privileges",
      "-v", `${volume}:/data`, "--entrypoint", "/bin/sh", this.image, "-c", "chown 1000:1000 /data && chmod 700 /data"], "could not prepare /data");
    return true;
  }

  /** The folder's files at this version in a volume of their own, built once when function.json asks for it. */
  async prepareApp(id, commit, spec, image, volume, secrets) {
    await this.run(["volume", "rm", "-f", volume], { timeoutMs: 30000 });
    await this.must(["volume", "create", "--label", `cora.function=${id}`, volume], "could not create the function's volume");
    const tree = this.artifacts.readTree(commit.tree);
    const copied = await pipeDocker(this.docker, ["run", "-i", "--rm", "--network", "none", "--user", "0:0", "--cap-drop", "ALL",
      "--cap-add", "CHOWN", "--cap-add", "FOWNER", "--cap-add", "DAC_OVERRIDE", "--security-opt", "no-new-privileges",
      "-v", `${volume}:/app`, "--entrypoint", "/bin/sh", this.image, "-c", "tar -x -f - -C /app --no-same-owner && chown -R 1000:1000 /app"],
    { input: tarStream(tree, (file) => this.artifacts.stream(file.sha, null, file.storage)) });
    if (copied.code !== 0) throw new FunctionError(`could not copy the folder's files: ${lastLines(copied.stderr, 3)}`);
    if (!spec.build) {
      writeFileSync(join(this.folderDir(id), "build.log"), "", { mode: 0o600 });
      return;
    }
    const env = { ...spec.env, ...secrets.env };
    await this.run(["rm", "-f", this.builder(id)], { timeoutMs: 30000 });
    const built = await this.run(["run", "--rm", "--name", this.builder(id), "--network", `container:${this.guard(id)}`,
      "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g", "--memory", "1g", "--memory-swap", "1g", "--cpus", "1", "--pids-limit", "512",
      "-v", `${volume}:/app`, "-w", "/app", "-e", `PORT=${FUNCTION_PORT}`, "-e", "HOME=/tmp", ...Object.keys(env).flatMap((name) => ["-e", name]),
      "--label", `cora.function=${id}`, "--entrypoint", "/bin/sh", image, "-c", spec.build], { env, timeoutMs: this.buildMs, maxBytes: 512 * 1024 });
    const output = mask(`${built.stdout.toString("utf8")}${built.stderr ? `\n${built.stderr}` : ""}`.trim(), secrets.masks);
    writeFileSync(join(this.folderDir(id), "build.log"), `${output.split("\n").slice(-OUTPUT_LINES).join("\n")}\n`, { mode: 0o600 });
    if (built.timedOut) {
      await this.run(["rm", "-f", this.builder(id)], { timeoutMs: 30000 });
      throw Object.assign(new FunctionError(`the build took more than ${Math.round(this.buildMs / 60000)} minutes`, 504), { build: true });
    }
    if (built.code !== 0) throw Object.assign(new FunctionError(`the build failed (exit ${built.code}):\n${lastLines(output)}`), { build: true });
  }

  /** A copy of /data before another version goes on air: the last ten are kept. */
  async backupData(id, commit) {
    const dir = join(this.folderDir(id), "backups");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${commit.id.slice(3, 10)}.tar.gz`;
    const file = createWriteStream(join(dir, name), { mode: 0o600 });
    const saved = await pipeDocker(this.docker, ["run", "--rm", "--network", "none", "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "-v", `${this.dataVolume(id)}:/data:ro`, "--entrypoint", "/bin/sh", this.image, "-c", "tar -c -f - -C /data ."], { output: { transform: createGzip(), file } });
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
      if (volume.startsWith(`cora-fn-app-${id}-`) && !wanted.has(volume)) await this.run(["volume", "rm", "-f", volume], { timeoutMs: 30000 });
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
      await sleep(150);
    }
    throw new FunctionError(`the function did not answer on $PORT within ${Math.round(this.startMs / 1000)} seconds`, 504);
  }

  /** Stops a function and its network, keeping what it printed. */
  async remove(id) {
    const live = await this.liveOutput(id, OUTPUT_LINES).catch(() => "");
    if (live) {
      const file = join(this.folderDir(id), "output.log");
      appendFileSync(file, `${live}\n`, { mode: 0o600 });
      const lines = readFileSync(file, "utf8").split("\n");
      if (lines.length > OUTPUT_LINES * 3) writeFileSync(file, lines.slice(-OUTPUT_LINES * 2).join("\n"), { mode: 0o600 });
    }
    await this.run(["rm", "-f", this.name(id), this.guard(id)], { timeoutMs: 60000 });
  }

  async stop(id) {
    return this.withLock(id, async () => {
      this.live.delete(id);
      await this.remove(id);
    });
  }

  /** A new version went on air: the next request starts it. */
  published(folderId) {
    this.failures.delete(folderId);
    if (!this.live.has(folderId)) return Promise.resolve();
    return this.stop(folderId).catch((error) => this.log({ type: "warning", text: `funzione ${folderId}: ${error.message}` }));
  }

  /** A deleted folder leaves no container and no versions; its /data and its copies stay, as a backup. */
  async deleted(folderId) {
    await this.stop(folderId).catch(() => {});
    await this.pruneApps(folderId, []).catch(() => {});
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
        await this.remove(id);
      });
    }
    if (!this.live.size && this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** Containers left by a previous run of Cora: they start again on the next request. */
  async cleanup() {
    const listed = await this.run(["ps", "-aq", "--filter", "label=cora.function"], { timeoutMs: 20000 });
    const ids = listed.code === 0 ? listed.stdout.toString("utf8").split("\n").map((line) => line.trim()).filter(Boolean) : [];
    if (ids.length) await this.run(["rm", "-f", ...ids], { timeoutMs: 60000 });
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
    const timer = setTimeout(() => { timedOut = true; upstream.destroy(new Error("timeout")); }, spec.timeout * 1000);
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
      if (timedOut) return fail(504, `the function did not answer within ${spec.timeout} seconds`);
      // The container may be gone (out of memory, a crash): the next request starts it again.
      if (this.live.get(id) === live) this.live.delete(id);
      const state = await this.run(["inspect", "-f", "{{.State.Running}} {{.State.OOMKilled}}", this.name(id)], { timeoutMs: 10000 }).catch(() => null);
      const oom = state?.stdout?.toString("utf8").trim().endsWith("true");
      fail(502, oom ? `the function ran out of memory (${spec.memory} MB)` : `the function did not answer: ${error.message}`);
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
        upstream.setTimeout(spec.timeout * 1000, () => upstream.destroy(new FunctionError(`the function did not answer within ${spec.timeout} seconds`, 504)));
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
    let build = "";
    try { build = mask(readFileSync(join(this.folderDir(id), "build.log"), "utf8"), secrets.masks).trim(); } catch {}
    return {
      enabled: true,
      error: parsed.error || failure?.message || "",
      state: parsed.error ? "error" : live ? (live.commitId === folder.head ? "running" : "stale") : failure ? "error" : "stopped",
      version: live?.commitId || "",
      startedAt: live?.startedAt || 0,
      lastUsed: live?.lastUsed || 0,
      spec: parsed.spec ? { ...parsed.spec, env: Object.keys(parsed.spec.env) } : null,
      secrets: Array.isArray(folder.functionSecrets) ? folder.functionSecrets : [],
      missingSecrets: secrets.missing,
      requests: this.requestsOf(id).slice().reverse(),
      build,
      output: output ? await this.output(folder) : "",
      backups: this.backups(id),
    };
  }
}
