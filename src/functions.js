import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { cleanTreePath, validFolderPath } from "./artifacts.js";
import { runProcess, sealedFirewall } from "./box.js";
import { EMBED_TOKEN, findEmbedByToken, readEmbedMessages } from "./embed.js";
import { encryptedFolder, encryptionRequired } from "./encrypted-space.js";

/**
 * Functions: a site folder in Artifacts whose published version has a function.json runs
 * that program for its API routes, in a Docker container of its own on a sealed network.
 * function.json says only the image and the command, the first and the last line of the
 * container; everything in between is Cora's. A version is on air from when it is published:
 * it starts beside the one before, which answers until the new one does; a function nobody
 * calls is frozen and thaws on its next request; Docker keeps it running while Cora restarts.
 * See docs/functions.md.
 */
export const FUNCTION_FILE = "function.json";
// Two ports per function, one per slot: a new version starts on the free one, beside the one on air.
export const FUNCTION_PORTS = Object.freeze([8080, 8081]);
export const FUNCTION_PORT = FUNCTION_PORTS[0];
export const FUNCTIONS_NETWORK = "cora-functions";
export const FUNCTION_NETWORK_POLICY = "function-sealed-v2";
export const FUNCTION_LIMITS = Object.freeze({ memory: 512, cpus: 1, timeout: 60, pids: 256 });
export const FUNCTION_ROUTES = Object.freeze(["/api/*"]);
// Cora's own image for what is not the agent's program: the network guard, the copy of the files, the copies of /data.
export const HELPER_DOCKERFILE = "FROM alpine:3.22\nRUN apk add --no-cache iptables ip6tables tar socat\n";
export const HELPER_IMAGE = `cora-fn-helper:${createHash("sha256").update(HELPER_DOCKERFILE).digest("hex").slice(0, 12)}`;
export const BODY_LIMIT = 10 * 1024 * 1024;
export const SPEC_BYTES = 64 * 1024;
const SPEC_KEYS = new Set(["image", "command", "artifacts", "embeds"]);
// Where the program reaches Cora for artifacts and declared embeds: a port on its own loopback, relayed by the guard to a socket of Cora's.
export const FUNCTION_API_PORT = 4400;
const API_SOCKET = "s.sock";
const ARTIFACTS_LISTED = 20;
const EMBEDS_LISTED = 10;
const EMBED_MESSAGE_ROLES = new Set(["all", "visitor", "agent"]);
const WRITE_LIMIT = 25 * 1024 * 1024;
// A function nobody called for this long is frozen; Cora looks at its containers this often.
const IDLE_MS = 5 * 60000;
const CHECK_MS = 30000;
const START_MS = 30000;
const PULL_MS = 10 * 60000;
const RETRY_MS = 10000;
const REQUESTS_KEPT = 100;
const OUTPUT_LINES = 300;
const BACKUPS_KEPT = 10;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// Variables of the container itself, and those the docker command line reads for its own connection.
const RESERVED = /^(PORT|HOME|PATH|HOSTNAME|CORA_API|(DOCKER|BUILDX|BUILDKIT|COMPOSE)_.*|(HTTPS?|NO|ALL|FTP)_PROXY)$/i;
const IMAGE = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(@sha256:[a-f0-9]{64})?$/;
// An image comes from a public registry, pulled without the host's credentials and run by its digest there:
// never one built or kept only on this host, nor a private one the host could log in to.
const REGISTRIES = new Set(["docker.io", "index.docker.io", "ghcr.io", "quay.io", "gcr.io", "mirror.gcr.io", "us.gcr.io", "eu.gcr.io", "asia.gcr.io", "public.ecr.aws", "mcr.microsoft.com", "registry.gitlab.com", "registry.k8s.io", "cgr.dev"]);
const ARTIFACT_REGISTRY = /^[a-z0-9]+(-[a-z0-9]+)*-docker\.pkg\.dev$/;
// A tag is asked to its registry again after this long; a digest never changes.
const PIN_MS = 60 * 60000;
// Docker keeps a container's output in rotated files of this size, never more: a program that prints
// without end does not fill the host's disk. The copies stream files on their output: Docker keeps none of it.
export const FUNCTION_LOGS = Object.freeze(["--log-driver", "local", "--log-opt", "max-size=5m", "--log-opt", "max-file=2"]);
const NO_LOGS = ["--log-driver", "none"];
// The docker command of an installed Docker, which talks to the Engine's local socket.
const PLAIN_DOCKER = /^(?:docker|\/(?:usr\/(?:local\/)?|opt\/homebrew\/|snap\/)?bin\/docker)$/;
const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "host"]);
const CORA_COOKIES = new Set(["__Host-cora_share", "cora_share", "__Host-cora_raw", "cora_raw"]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Cora froze or thawed the container: when, so that an older list of Docker's does not undo it.
const moved = (live, paused) => { live.paused = paused; live.movedAt = Date.now(); };
const hash = (...parts) => createHash("sha256").update(parts.map(String).join("\0")).digest("hex");
const lastLines = (text, count = 8) => String(text || "").trim().split("\n").slice(-count).join("\n").slice(-2000);

export class FunctionError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

export const validEnvName = (name) => ENV_NAME.test(String(name)) && !RESERVED.test(String(name));
export const FUNCTION_SECRETS_MAX = 30;
const BOUND_EVENTS = new Set(["secret-bound", "secret-bind-approved", "secret-unbound"]);
/** The secrets agents asked to bind before they bound them on their own: they still wait for the folder's owner. */
export const proposalsOf = (folder) => Array.isArray(folder?.functionSecretProposals) ? folder.functionSecretProposals : [];

/**
 * A function.json read and checked: `{ spec }` with its image and its command, or `{ error }`
 * saying what is wrong. Both are required and nothing else is accepted: Cora sets the rest.
 */
export function parseFunctionSpec(text) {
  let raw;
  try { raw = JSON.parse(String(text ?? "")); } catch (error) { return { error: `function.json is not valid JSON: ${error.message}` }; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "function.json must be an object with image and command" };
  const extra = Object.keys(raw).filter((key) => !SPEC_KEYS.has(key));
  if (extra.length) return { error: `function.json takes only image, command, artifacts and embeds, Cora sets everything else: remove ${extra.join(", ")}` };
  const image = typeof raw.image === "string" ? raw.image.trim() : raw.image;
  if (image === undefined || image === null || image === "") return { error: "function.json needs image, the Docker image the program runs in, for example \"node:22-alpine\"" };
  if (typeof image !== "string" || image.length > 255 || !IMAGE.test(image)) return { error: "image must be a Docker image such as node:22-alpine or python:3.13-alpine" };
  const registry = imageRegistry(image);
  if (!REGISTRIES.has(registry) && !ARTIFACT_REGISTRY.test(registry)) return { error: `image must be a public image of Docker Hub, ghcr.io, quay.io, gcr.io, mcr.microsoft.com, public.ecr.aws or registry.gitlab.com: Cora does not pull from ${registry}` };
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
  let artifacts;
  if (raw.artifacts !== undefined && raw.artifacts !== null) {
    const listed = Array.isArray(raw.artifacts) ? raw.artifacts.map((entry) => (typeof entry === "string" ? entry.trim().replace(/^\/+/, "").toLowerCase() : null)) : null;
    if (!listed || listed.length > ARTIFACTS_LISTED || listed.some((entry) => entry === null || !(entry === "*" || validFolderPath(entry.replace(/\/\*$/, "").replace(/\/+$/, ""))))) {
      return { error: `artifacts is a list of up to ${ARTIFACTS_LISTED} folders the program may read, and write where they publish at once: a folder ("progetti/report"), a level ("progetti/*") or every folder ("*")` };
    }
    artifacts = [...new Set(listed.map((entry) => (entry.endsWith("/*") || entry === "*" ? entry : entry.replace(/\/+$/, ""))))];
  }
  let embeds;
  if (raw.embeds !== undefined && raw.embeds !== null) {
    const listed = Array.isArray(raw.embeds) ? raw.embeds.map((entry) => (typeof entry === "string" ? entry.trim() : null)) : null;
    if (!listed || listed.length > EMBEDS_LISTED || listed.some((entry) => entry === null || !EMBED_TOKEN.test(entry))) {
      return { error: `embeds is a list of up to ${EMBEDS_LISTED} embed tokens (24 characters, from /embed/<token>) whose public chat messages the program may read` };
    }
    embeds = [...new Set(listed)];
  }
  return { spec: { image, command, ...(artifacts ? { artifacts } : {}), ...(embeds ? { embeds } : {}) } };
}

/** The registry an image comes from: Docker Hub, unless its first part names a host. */
export function imageRegistry(image) {
  const first = String(image).split("/")[0];
  return String(image).includes("/") && (first.includes(".") || first.includes(":") || first === "localhost") ? first : "docker.io";
}

/** The image without its tag and digest: what its digest is pinned to. */
export function imageRepository(image) {
  return String(image).replace(/@sha256:[a-f0-9]{64}$/, "").replace(/:[^/]+$/, "");
}

/** Whether a folder is among those a function.json lists: itself, a level with "/*", or every folder with "*". */
export function artifactListed(entries, path) {
  return (entries || []).some((entry) => entry === "*" || entry === path || (entry.endsWith("/*") && path.startsWith(entry.slice(0, -1))));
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

/** The Docker Engine's local socket, when the docker command is an installed Docker's and talks to it. */
export function engineSocket(docker, env = process.env) {
  if (!PLAIN_DOCKER.test(String(docker)) || (env.DOCKER_CONTEXT && env.DOCKER_CONTEXT !== "default")) return null;
  const host = env.DOCKER_HOST || "";
  if (host && !host.startsWith("unix://")) return null;
  const path = host ? host.slice("unix://".length) : "/var/run/docker.sock";
  return existsSync(path) ? path : null;
}

/** One POST to the Docker Engine on its socket: its status code, or 0 when it did not answer. */
function engineCall(socketPath, path) {
  return new Promise((resolve) => {
    const req = request({ socketPath, path, method: "POST", timeout: 10000, headers: { "content-length": "0" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode || 0));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(0));
    req.end();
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
    // Freezing and thawing sit on a request's path: through the Engine's socket they take milliseconds, not a docker command.
    this.engine = engineSocket(docker);
    this.helperReady = null;
    // What this run of Cora already knows is there: the guards (and their ports), images, volumes, the network.
    this.guards = new Map();
    this.images = new Set();
    // The agents' images, pinned to the digest their registry gave: { ref, at } by the name function.json says.
    this.pins = new Map();
    this.apps = new Set();
    this.datas = new Set();
    this.networkReady = false;
    // Each function's door to the artifacts: a socket of its own, so the caller is known without a token.
    this.apis = new Map();
    // For a version the function wrote itself, the version whose code it runs.
    this.codeOf = new Map();
    // Who each function acts as, by the commit it was asked about: one walk of the history per version.
    this.authors = new Map();
    this.dir = join(home, "functions");
    this.live = new Map();
    this.locks = new Map();
    this.failures = new Map();
    this.requestLogs = new Map();
    this.specs = new Map();
    // The secrets an older Cora bound to each function, from the vault's log (secretsSeen).
    this.logged = new Map();
    // Starts under way, containers of versions leaving the air, and the containers Cora knows are there.
    this.starting = new Map();
    this.retiring = new Map();
    this.containers = new Set();
    this.adopting = null;
    this.timer = null;
  }

  name(id, slot = 0) { return `cora-fn-${id}-${slot ? "b" : "a"}`; }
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

  /**
   * Every secret a folder's function ever had: what it printed with one stays masked after it is unbound.
   * A folder bound before Cora kept the names has them in the vault's log.
   */
  secretsSeen(folder) {
    const kept = Array.isArray(folder.functionSecretsSeen) ? folder.functionSecretsSeen : this.loggedSecrets(folder);
    return [...new Set([...kept, ...(Array.isArray(folder.functionSecrets) ? folder.functionSecrets : [])])];
  }

  /** The secrets the vault's log says a folder's function had, all of its lines about that folder, read once per folder. */
  loggedSecrets(folder) {
    if (!this.logged.has(folder.id)) {
      const names = this.store.vaultEventNames?.({ folder: folder.path, kinds: [...BOUND_EVENTS] }) || [];
      if (this.logged.size > 500) this.logged.clear();
      this.logged.set(folder.id, names);
    }
    return this.logged.get(folder.id);
  }

  /** The masks for what Cora shows of a function: the values the vault holds of every secret it ever had, the longest first. */
  masksFor(folder, more = []) {
    const masks = [...more];
    for (const name of this.secretsSeen(folder)) {
      const secret = this.store.vaultSecret?.(name);
      if (!secret || !this.vault) continue;
      const value = Buffer.from(this.vault.value(secret)).toString("utf8");
      if (value.length >= 4) masks.push([value, name]);
    }
    return masks.sort((a, b) => b[0].length - a[0].length);
  }

  /** The masks for what the requests to a running container leave in Cora, worked out once per container: a binding starts another. */
  liveMasks(folder, live) {
    return live.seen ||= this.masksFor(folder, live.masks);
  }

  /** A line of the request log as Cora shows it: path and error with every secret the function ever had masked, also one saved before. */
  maskedRequest(entry, masks) {
    return { ...entry, path: mask(entry.path, masks), ...(entry.error ? { error: mask(entry.error, masks) } : {}) };
  }

  /**
   * The version a function runs: the published one, or, when the function itself wrote the latest
   * versions into its own folder, the last one before them. Its own writes do not restart it.
   */
  codeCommit(folder, head) {
    const own = (commit) => commit?.author?.kind === "function" && commit.author.id === folder.id;
    if (!own(head)) return head;
    const walked = [];
    let commit = head;
    while (own(commit) && walked.length < 100000) {
      const known = this.codeOf.get(commit.id);
      if (known) {
        commit = this.store.artifactCommit(known) || commit;
        break;
      }
      walked.push(commit.id);
      const parent = commit.parent ? this.store.artifactCommit(commit.parent) : null;
      if (!parent) break;
      commit = parent;
    }
    if (this.codeOf.size > 5000) this.codeOf.clear();
    for (const id of walked) this.codeOf.set(id, commit.id);
    return commit;
  }

  /**
   * Who a function acts as: the author of the version that last wrote its function.json, never whoever
   * published the latest commit. Restoring an older version, or a page uploaded above the code, does not
   * hand the function the rights of the person doing it; a commit that changes function.json does.
   */
  codeAuthor(folder, head) {
    if (!head) return null;
    if (this.authors.has(head.id)) return this.authors.get(head.id);
    let commit = this.codeCommit(folder, head);
    const asked = this.specSha(commit);
    for (let steps = 0; commit?.parent && steps < 100000; steps += 1) {
      const parent = this.store.artifactCommit(commit.parent);
      if (!parent || this.specSha(parent) !== asked) break;
      commit = parent;
    }
    const author = commit?.author || null;
    if (this.authors.size > 5000) this.authors.clear();
    this.authors.set(head.id, author);
    return author;
  }

  /** The function.json a commit carries: the sha of what makes a function the function it is. */
  specSha(commit) {
    return commit ? this.artifacts.readTree(commit.tree).get(FUNCTION_FILE)?.sha || "" : "";
  }

  keys(commit, spec, fingerprint) {
    const appKey = hash("app", commit.tree);
    const runKey = hash("run", appKey, spec.image, JSON.stringify(spec.command), fingerprint);
    return { appKey, runKey };
  }

  /* ---------- the container ---------- */

  /**
   * The container that answers for a folder's published version. One on air answers at once, thawed
   * first if it was frozen; while a newer version starts beside it, the one on air keeps answering,
   * unless `exact` asks for the published version itself, as an agent trying what it just pushed.
   * Only a function with nothing on air waits for its start.
   */
  async ensure(folder, head, spec, { exact = false } = {}) {
    const id = folder.id;
    const commit = this.codeCommit(folder, head);
    const secrets = this.secretsFor(folder);
    const keys = this.keys(commit, spec, secrets.fingerprint);
    const live = this.live.get(id);
    if (live && (live.runKey === keys.runKey || !exact)) {
      if (live.runKey !== keys.runKey && this.failures.get(id)?.runKey !== keys.runKey) this.upgrade(folder, commit, spec, keys, secrets).catch(() => {});
      if (await this.awake(id, live)) return live;
    }
    return this.upgrade(folder, commit, spec, keys, secrets);
  }

  /** A frozen function runs again before its request goes in. False when its container is gone. */
  async awake(id, live) {
    live.lastUsed = Date.now();
    for (let tries = 0; live.busy || live.paused; tries += 1) {
      if (!live.busy) {
        if (tries > 2) break;
        live.busy = this.freeze(live.name, "unpause")
          .then((result) => { if (result.code === 0 || /not paused/i.test(String(result.stderr))) moved(live, false); })
          .finally(() => { live.busy = null; });
      }
      await live.busy;
    }
    if (!live.paused) {
      live.lastUsed = Date.now();
      return true;
    }
    this.revive(id, live);
    return false;
  }

  /** `docker pause` or `docker unpause`: on the Engine's socket when there is one, else with the docker command. */
  async freeze(name, action) {
    if (this.engine) {
      const status = await engineCall(this.engine, `/containers/${encodeURIComponent(name)}/${action}`);
      if (status === 204) return { code: 0, stderr: "" };
      if (status === 409) return { code: 1, stderr: action === "unpause" ? "not paused" : "already paused or not running" };
    }
    const result = await this.run([action, name], { timeoutMs: 20000 });
    return { code: result.code, stderr: String(result.stderr || "") };
  }

  /** A function nobody called for a while is frozen: it keeps its memory and uses no processor until its next request. */
  async doze(live, now = Date.now()) {
    if (live.busy || live.paused || live.inflight > 0 || now - live.lastUsed < this.idleMs) return;
    live.busy = this.freeze(live.name, "pause")
      .then((result) => { if (result.code === 0) moved(live, true); })
      .finally(() => { live.busy = null; });
    await live.busy;
  }

  /** Runs `work` while the container is frozen, so that what it copies does not change meanwhile; then it runs again. */
  async frozen(live, work) {
    while (live.busy) await live.busy;
    const was = live.paused;
    let release = () => {};
    live.busy = new Promise((resolve) => { release = resolve; });
    try {
      if (!was && (await this.freeze(live.name, "pause")).code === 0) moved(live, true);
      return await work();
    } finally {
      if (!was && live.paused && (await this.freeze(live.name, "unpause")).code === 0) moved(live, false);
      live.busy = null;
      release();
    }
  }

  /**
   * Puts a version on air. It starts beside the one answering now, in the guard's other slot, and
   * takes the requests once it answers on its port; the one before finishes its requests and goes.
   * A version that does not start leaves the one before on air. One start per version at a time.
   */
  upgrade(folder, commit, spec, keys, secrets) {
    const id = folder.id;
    const pending = this.starting.get(id);
    if (pending?.runKey === keys.runKey) return pending.promise;
    const promise = this.withLock(id, async () => {
      if (this.adopting) await this.adopting.catch(() => {});
      const current = this.live.get(id);
      if (current?.runKey === keys.runKey) return current;
      const failed = this.failures.get(id);
      if (failed?.runKey === keys.runKey && Date.now() - failed.at < RETRY_MS) throw new FunctionError(failed.message, failed.status);
      const slot = current ? 1 - current.slot : this.freeSlot(id);
      try {
        const entry = await this.start(folder, commit, spec, keys, secrets, { slot, old: current });
        const before = this.live.get(id);
        this.live.set(id, entry);
        this.failures.delete(id);
        this.log({ type: "artifact", text: `funzione di ${folder.path} in onda (${commit.id.slice(3, 10)})` });
        this.arm();
        if (before && before !== entry) this.retire(id, before);
        return entry;
      } catch (error) {
        const message = mask(error.message, this.masksFor(folder, secrets.masks));
        const status = error instanceof FunctionError ? error.status : 502;
        this.failures.set(id, { runKey: keys.runKey, at: Date.now(), message, status });
        this.log({ type: "warning", text: `funzione di ${folder.path}: ${message.split("\n")[0].slice(0, 200)}` });
        const name = this.name(id, slot);
        if (this.containers.has(name)) await this.removeContainer(id, name, secrets.masks).catch(() => {});
        throw new FunctionError(message, status);
      }
    });
    this.starting.set(id, { runKey: keys.runKey, promise });
    promise.catch(() => {}).finally(() => { if (this.starting.get(id)?.promise === promise) this.starting.delete(id); });
    return promise;
  }

  /** The slot for a start with nothing on air: one without a container, else the first. */
  freeSlot(id) {
    return this.containers.has(this.name(id, 0)) && !this.containers.has(this.name(id, 1)) ? 1 : 0;
  }

  async start(folder, commit, spec, keys, secrets, { slot = 0, old = null } = {}) {
    const id = folder.id;
    if (secrets.missing.length) throw new FunctionError(`the secrets ${secrets.missing.join(", ")} are bound to this function but are not in the vault`, 503);
    await this.helper();
    const image = await this.pull(spec.image);
    const ports = await this.ensureGuard(id);
    const fresh = await this.ensureData(id);
    const volume = await this.ensureApp(id, commit, keys.appKey);
    const state = this.state(id);
    // A copy of /data before another version goes on air, taken while the one on air is frozen.
    if (state.served && state.served !== keys.appKey && !fresh) {
      if (old && this.live.get(id) === old) await this.frozen(old, () => this.backupData(id, commit));
      else await this.backupData(id, commit);
    }
    const name = this.name(id, slot);
    await this.retiring.get(name);
    if (this.containers.has(name)) await this.removeContainer(id, name);
    const api = this.apis.has(id);
    // The first line is the agent's image, the last its command: every line in between is Cora's.
    const [entrypoint, ...args] = typeof spec.command === "string" ? ["/bin/sh", "-c", spec.command] : spec.command;
    this.containers.add(name);
    await this.must(["run", "-d", "--name", name, "--restart", "no", "--network", `container:${this.guard(id)}`,
      "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m", "--memory", `${FUNCTION_LIMITS.memory}m`, "--memory-swap", `${FUNCTION_LIMITS.memory}m`,
      "--cpus", String(FUNCTION_LIMITS.cpus), "--pids-limit", String(FUNCTION_LIMITS.pids),
      "-v", `${volume}:/app:ro`, "-v", `${this.dataVolume(id)}:/data`, "-w", "/app",
      "-e", `PORT=${FUNCTION_PORTS[slot]}`, "-e", "HOME=/tmp", ...(api ? ["-e", `CORA_API=http://127.0.0.1:${FUNCTION_API_PORT}`] : []), ...Object.keys(secrets.env).flatMap((key) => ["-e", key]),
      "--label", `cora.function=${id}`, "--label", `cora.functionVersion=${keys.runKey}`, ...FUNCTION_LOGS, "--pull", "never",
      "--entrypoint", entrypoint, image, ...args], "the function did not start", { env: secrets.env });
    await this.waitReady(name, ports[slot]);
    if (state.served !== keys.appKey) {
      state.previous = state.served || "";
      state.served = keys.appKey;
      this.saveState(id, state);
      this.pruneApps(id, [keys.appKey, state.previous]).catch(() => {});
    }
    return { runKey: keys.runKey, appKey: keys.appKey, commitId: commit.id, name, slot, port: ports[slot], startedAt: Date.now(), lastUsed: Date.now(), inflight: 0, masks: secrets.masks, paused: false, busy: null };
  }

  /** The folder's published version on air: started when it is not, stopped when the folder no longer has a function. */
  async goLive(folderId) {
    const folder = this.store.artifactFolder(folderId);
    const head = folder?.head && !folder.sealedAgentId && !encryptedFolder(this.store, folderId) ? this.store.artifactCommit(folder.head) : null;
    const parsed = head ? await this.specFor(this.artifacts.readTree(head.tree)) : null;
    if (!parsed?.spec) {
      if (this.live.has(folderId) || [0, 1].some((slot) => this.containers.has(this.name(folderId, slot)))) await this.stop(folderId);
      return null;
    }
    const commit = this.codeCommit(folder, head);
    const secrets = this.secretsFor(folder);
    return this.upgrade(folder, commit, parsed.spec, this.keys(commit, parsed.spec, secrets.fingerprint), secrets);
  }

  /** The container of a version no longer on air: it finishes its requests, then goes, its output kept. */
  retire(id, old, { now = false } = {}) {
    if (this.retiring.has(old.name)) return this.retiring.get(old.name);
    const done = (async () => {
      const deadline = Date.now() + (FUNCTION_LIMITS.timeout + 5) * 1000;
      while (!now && old.inflight > 0 && Date.now() < deadline) await sleep(100);
      while (old.busy) await old.busy;
      if (old.paused) await this.freeze(old.name, "unpause");
      await this.removeContainer(id, old.name, old.masks);
    })().catch(() => {}).finally(() => { if (this.retiring.get(old.name) === done) this.retiring.delete(old.name); });
    this.retiring.set(old.name, done);
    return done;
  }

  /** A function whose container went away (a crash, out of memory): it starts again at once. */
  revive(id, dead) {
    if (this.live.get(id) === dead) this.live.delete(id);
    this.retire(id, dead, { now: true });
    this.goLive(id).catch((error) => this.log({ type: "warning", text: `funzione ${id}: ${error.message}` }));
  }

  /**
   * After a request that got no answer: whether the container is still there. One that stopped
   * (a crash, out of memory) starts again at once; "oom" when memory ran out.
   */
  async gone(id, live) {
    for (let look = 0; look < 2; look += 1) {
      const state = await this.run(["inspect", "-f", "{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}", live.name], { timeoutMs: 10000 }).catch(() => null);
      const [running, , oom] = String(state?.stdout || "").trim().split(" ");
      if (!state || state.code !== 0 || running !== "true") {
        if (this.live.get(id) === live) this.revive(id, live);
        return oom === "true" ? "oom" : "stopped";
      }
      await sleep(150);
    }
    return "";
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

  /**
   * The image function.json names, pulled from its public registry without the host's credentials and
   * pinned to the digest it has there: the container runs that digest, never an image only this host has.
   * A tag is asked again after an hour; until then a start finds it on the host.
   */
  async pull(image) {
    const known = this.pins.get(image);
    if (known && Date.now() - known.at < PIN_MS && (await this.run(["image", "inspect", known.ref, "--format", "{{.Id}}"], { timeoutMs: 20000 })).code === 0) return known.ref;
    const pulled = await this.run(["pull", image], { timeoutMs: PULL_MS, env: { DOCKER_CONFIG: this.anonymousConfig(), DOCKER_AUTH_CONFIG: "" } });
    if (pulled.code !== 0) throw new FunctionError(`could not pull the image ${image} from its public registry: ${lastLines(pulled.stderr, 3) || `exit ${pulled.code}`}`, 502);
    const digest = /^Digest: (sha256:[a-f0-9]{64})\s*$/m.exec(pulled.stdout.toString("utf8"))?.[1];
    const asked = /@(sha256:[a-f0-9]{64})$/.exec(image)?.[1];
    if (!digest || (asked && digest !== asked)) throw new FunctionError(`could not pin the image ${image} to its digest`, 502);
    const ref = `${imageRepository(image)}@${digest}`;
    this.pins.set(image, { ref, at: Date.now() });
    return ref;
  }

  /** A docker configuration with no credentials, no helpers and no context, written again before each pull. */
  anonymousConfig() {
    const dir = join(this.dir, "docker-anonymous");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "config.json"), "{}\n", { mode: 0o600 });
    return dir;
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
   * The network namespace the function lives in: internet out, nothing private, in only on its two
   * ports, one per slot, so that a new version starts beside the one on air. It outlives the
   * function's containers: restarts, crashes and new versions reuse it.
   */
  async ensureGuard(id) {
    const known = this.guards.get(id);
    if (known) {
      const running = await this.run(["inspect", "-f", "{{.State.Running}}", this.guard(id)], { timeoutMs: 10000 });
      if (running.code === 0 && running.stdout.toString("utf8").trim() === "true") return known.ports;
      this.guards.delete(id);
    }
    await this.ensureNetwork();
    await this.run(["rm", "-f", this.guard(id)], { timeoutMs: 60000 });
    const api = await this.ensureApi(id);
    // The guard relays the program's own loopback port to Cora's socket for this folder: no network, no token.
    const relay = api ? `(while :; do socat TCP-LISTEN:${FUNCTION_API_PORT},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/cora-api/${API_SOCKET}; sleep 1; done) &` : "";
    try {
      await this.must(["run", "-d", "--name", this.guard(id), "--restart", "no", "--network", FUNCTIONS_NETWORK,
        "--dns", "1.1.1.1", "--dns", "9.9.9.9", "--cap-drop", "ALL", "--cap-add", "NET_ADMIN", "--security-opt", "no-new-privileges",
        "--read-only", "--tmpfs", "/run:rw,noexec,nosuid,size=1m", "--memory", "32m", "--cpus", "0.5", "--pids-limit", "64",
        ...(api ? ["-v", `${api}:/cora-api:ro`] : []),
        ...FUNCTION_PORTS.flatMap((port) => ["-p", `127.0.0.1::${port}`]), "--label", `cora.function=${id}`, "--label", `cora.networkPolicy=${FUNCTION_NETWORK_POLICY}`,
        ...FUNCTION_LOGS, "--entrypoint", "/bin/sh", this.helperImage, "-c", sealedFirewall(FUNCTION_PORTS, { announce: true, run: relay })], "the function's network did not start");
      await this.waitFirewall(id);
      const ports = await this.guardPorts(id);
      this.guards.set(id, { ports });
      return ports;
    } catch (error) {
      this.networkReady = false;
      await this.run(["rm", "-f", this.guard(id)], { timeoutMs: 60000 });
      throw error;
    }
  }

  /** The ports on 127.0.0.1 the guard published, one per slot. */
  async guardPorts(id) {
    const out = await this.must(["inspect", "-f", "{{json .NetworkSettings.Ports}}", this.guard(id)], "the function's ports are not published");
    let bound = null;
    try { bound = JSON.parse(out); } catch {}
    const ports = FUNCTION_PORTS.map((port) => Number((bound?.[`${port}/tcp`] || []).find((item) => item.HostIp === "127.0.0.1")?.HostPort || 0));
    if (ports.some((port) => !port)) throw new FunctionError("the function's ports are not published");
    return ports;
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

  /** The socket Cora listens on for one function, in a directory only its guard mounts. */
  async ensureApi(id) {
    if (this.apis.has(id)) return this.apis.get(id).dir;
    const dir = join(this.folderDir(id), "api");
    const socket = join(dir, API_SOCKET);
    if (Buffer.byteLength(socket) > 100) {
      this.log({ type: "warning", text: `funzione ${id}: il percorso del socket per gli artefatti è troppo lungo (${socket})` });
      return null;
    }
    mkdirSync(dir, { recursive: true, mode: 0o711 });
    chmodSync(dir, 0o711);
    rmSync(socket, { force: true });
    const server = createServer((req, res) => {
      this.api(id, req, res).catch((error) => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: error.message }));
      });
    });
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(socket, resolve);
      });
      chmodSync(socket, 0o666);
    } catch (error) {
      this.log({ type: "warning", text: `funzione ${id}: niente accesso agli artefatti (${error.message})` });
      server.close();
      return null;
    }
    this.apis.set(id, { server, dir });
    return dir;
  }

  closeApi(id) {
    const api = this.apis.get(id);
    if (!api) return;
    this.apis.delete(id);
    api.server.close();
    api.server.closeAllConnections?.();
    rmSync(join(api.dir, API_SOCKET), { force: true });
  }

  /** What a function may do with one folder: it acts as the one who uploaded its code (Artifacts.functionAccess). */
  artifactAccess(path, author) {
    return { path, ...this.artifacts.functionAccess(this.store.artifactFolderByPath(path), author) };
  }

  /** The folders a function reaches: its own, and those its function.json lists, by name, by level or all. */
  artifactFolders(self, spec, author) {
    const entries = spec?.artifacts || [];
    const paths = new Set([self.path]);
    const folders = this.store.artifactFolders();
    for (const folder of folders) if (artifactListed(entries, folder.path)) paths.add(folder.path);
    // A name or a level that reaches no folder, a typo or a folder not made yet, is listed as missing rather than left out.
    for (const entry of entries) if (entry !== "*" && !folders.some((folder) => artifactListed([entry], folder.path))) paths.add(entry);
    return [...paths].map((path) => ({ ...this.artifactAccess(path, author), self: path === self.path }));
  }

  /** Whether a function may read messages from one Embed public chat: acts as the author of function.json, strictly read-only. */
  embedAccess(token, author) {
    if (encryptionRequired(this.store)) {
      return { token, read: false, agentId: "", agentName: "", why: "public chats are off while space encryption is required", reason: "closed" };
    }
    const found = findEmbedByToken(this.store, token);
    if (!found || !found.agent) {
      return { token, read: false, agentId: "", agentName: "", why: "there is no public chat with this token", reason: "missing" };
    }
    const { agent, enabled } = found;
    if (!enabled) {
      return { token, read: false, agentId: agent.id, agentName: agent.name, why: "this public chat is off", reason: "disabled" };
    }
    const knowledge = this.artifacts?.knowledge;
    let read = false;
    if (author?.kind === "user") {
      const user = this.store.panelUser(author.id);
      read = Boolean(user && !user.blocked && (knowledge ? knowledge.canManage(agent, user) : user.role === "owner"));
    } else if (author?.kind === "agent") {
      const caller = this.store.agent(author.id);
      if (caller && caller.enabled !== false) {
        if (caller.id === agent.id) read = true;
        else if (!knowledge?.isSealed(caller) && !knowledge?.isExternal(caller)) {
          if (!knowledge) read = true;
          else if (knowledge.ownerMemory) {
            const owner = this.store.panelUser(knowledge.ownerId(caller));
            read = Boolean(owner && knowledge.canManage(agent, owner));
          } else {
            const owner = caller.brainOwnerId ? this.store.panelUser(caller.brainOwnerId) : null;
            read = owner
              ? knowledge.canManage(agent, owner)
              : !(knowledge.isSealed(agent) && knowledge.proprietorIds(agent).length);
          }
        }
      }
    }
    if (!read) {
      const who = author?.name || "who uploaded the function";
      return { token, read: false, agentId: agent.id, agentName: agent.name, why: `${who} may not read this public chat, so neither may the function`, reason: "author" };
    }
    return { token, read: true, agentId: agent.id, agentName: agent.name, why: "", reason: "" };
  }

  /** The Embed public chats declared in function.json, each with whether the function may read its messages. */
  embedTargets(spec, author) {
    return (spec?.embeds || []).map((token) => this.embedAccess(token, author));
  }

  /**
   * A request from a function's program to its socket: the folders it reaches, their files at the
   * published version, writes that publish at once where allowed, and read-only Embed messages.
   */
  async api(id, req, res) {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url || "/", "http://cora");
    try {
      const self = this.store.artifactFolder(id);
      const head = self?.head ? this.store.artifactCommit(self.head) : null;
      const parsed = head ? await this.specFor(this.artifacts.readTree(head.tree)) : null;
      if (!parsed?.spec) throw new FunctionError("this function is not on air", 409);
      // The function acts as the one who wrote the function.json of the version it runs.
      const author = this.codeAuthor(self, head);
      if (url.pathname === "/folders" && req.method === "GET") return send(200, { self: self.path, folders: this.artifactFolders(self, parsed.spec, author) });
      if (url.pathname === "/embeds") {
        if (req.method !== "GET") throw new FunctionError("the method is GET", 405);
        return send(200, { embeds: this.embedTargets(parsed.spec, author) });
      }
      if (url.pathname === "/embed/messages") {
        if (req.method !== "GET") throw new FunctionError("the method is GET", 405);
        const listed = parsed.spec.embeds || [];
        const rawToken = String(url.searchParams.get("embed") || "").trim();
        const token = rawToken || (listed.length === 1 ? listed[0] : "");
        if (!token || !EMBED_TOKEN.test(token)) throw new FunctionError("embed must be a 24-character embed token", 400);
        if (!listed.includes(token)) throw new FunctionError(`${token} is not among the embeds of this function: list it in function.json`, 403);
        const access = this.embedAccess(token, author);
        if (!access.read) throw new FunctionError(`${token}: ${access.why}`, access.reason === "missing" ? 404 : 403);
        const role = String(url.searchParams.get("role") || "all").trim().toLowerCase();
        if (!EMBED_MESSAGE_ROLES.has(role)) throw new FunctionError("role must be visitor, agent or all", 400);
        const sinceRaw = url.searchParams.get("since");
        let since = 0;
        if (sinceRaw !== null && sinceRaw !== "") {
          since = Number(sinceRaw);
          if (!Number.isFinite(since) || !Number.isInteger(since) || since < 0) throw new FunctionError("since must be a non-negative integer timestamp in milliseconds", 400);
        }
        const limitRaw = url.searchParams.get("limit");
        let limit = 100;
        if (limitRaw !== null && limitRaw !== "") {
          const parsedLimit = Number(limitRaw);
          if (!Number.isFinite(parsedLimit) || !Number.isInteger(parsedLimit) || parsedLimit < 1) throw new FunctionError("limit must be a positive integer up to 200", 400);
          limit = Math.min(parsedLimit, 200);
        }
        const messages = readEmbedMessages(this.store, access.agentId, { since, limit, role });
        return send(200, { embed: token, agent: { id: access.agentId, name: access.agentName }, messages });
      }
      const path = String(url.searchParams.get("folder") || self.path).trim().replace(/^\/+|\/+$/g, "").toLowerCase();
      if (path !== self.path && !artifactListed(parsed.spec.artifacts, path)) throw new FunctionError(`${path} is not among the artifacts of this function: list it in function.json`, 403);
      const access = this.artifactAccess(path, author);
      if (!access.read) throw new FunctionError(`${path}: ${access.why}`, access.why.startsWith("there is no") ? 404 : 403);
      const folder = this.store.artifactFolderByPath(path);
      const commit = folder.head ? this.store.artifactCommit(folder.head) : null;
      const tree = commit ? this.artifacts.readTree(commit.tree) : new Map();
      if (url.pathname === "/files" && req.method === "GET") {
        return send(200, { folder: path, version: commit?.id || "", write: access.write, files: [...tree].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, file]) => ({ path: name, size: file.size })) });
      }
      if (url.pathname !== "/file") throw new FunctionError("use /folders, /files?folder=…, /file?folder=…&path=…, /embeds or /embed/messages?embed=…", 404);
      let name;
      try { name = cleanTreePath(String(url.searchParams.get("path") || "").replace(/^\/+/, "")); } catch (error) { throw new FunctionError(error.message, 400); }
      if (req.method === "GET" || req.method === "HEAD") {
        const file = tree.get(name);
        if (!file) throw new FunctionError(`${name} is not in ${path}`, 404);
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(file.size), "x-cora-version": commit.id });
        if (req.method === "HEAD") return res.end();
        return pipeline(this.artifacts.stream(file.sha, null, file.storage), res);
      }
      if (req.method !== "PUT" && req.method !== "DELETE") throw new FunctionError("the methods are GET, HEAD, PUT and DELETE", 405);
      if (!access.write) throw new FunctionError(`${path}: ${access.why}`, 403);
      let data = null;
      if (req.method === "PUT") {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > WRITE_LIMIT) throw new FunctionError(`a file written by a function is at most ${WRITE_LIMIT / 1024 / 1024} MB`, 413);
          chunks.push(chunk);
        }
        data = Buffer.concat(chunks);
      }
      const by = { kind: "function", id: self.id, name: `funzione di ${self.path}` };
      const result = await this.artifacts.functionWrite(folder.id, { by, path: name, data });
      return send(result.unchanged ? 200 : 201, result);
    } catch (error) {
      if (res.headersSent) return res.destroy();
      send(error.status || 500, { error: error.message });
    }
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
      ...NO_LOGS, "-v", `${volume}:/data`, "--entrypoint", "/bin/sh", this.helperImage, "-c", "chmod 700 /data && chown 1000:1000 /data"], "could not prepare /data");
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
      ...NO_LOGS, "-v", `${volume}:/app`, "--entrypoint", "/bin/sh", this.helperImage, "-c", "tar -x -f - -C /app --no-same-owner && chown -R 1000:1000 /app"],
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
      ...NO_LOGS, "-v", `${this.dataVolume(id)}:/data:ro`, "--entrypoint", "/bin/sh", this.helperImage, "-c", "tar -c -f - -C /data ."], { output: { transform: createGzip(), file } });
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

  /** Until the program answers on its port; a container that stops meanwhile says why. */
  async waitReady(name, port) {
    const started = Date.now();
    const deadline = started + this.startMs;
    let checked = started;
    while (Date.now() < deadline) {
      if (await probe(this.host, port)) return;
      if (Date.now() - checked > 1000) {
        checked = Date.now();
        const state = await this.run(["inspect", "-f", "{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}", name], { timeoutMs: 10000 });
        const [running, code, oom] = state.stdout.toString("utf8").trim().split(" ");
        if (state.code !== 0 || running !== "true") {
          const output = await this.liveOutput(name, 8);
          throw new FunctionError(oom === "true" ? "the function ran out of memory while starting" : `the function stopped while starting (exit ${code || "?"})${output ? `:\n${output}` : ""}`);
        }
      }
      // Most programs listen within a fraction of a second: look often at first.
      await sleep(Date.now() - started < 2000 ? 10 : 50);
    }
    throw new FunctionError(`the function did not answer on $PORT within ${Math.round(this.startMs / 1000)} seconds`, 504);
  }

  /**
   * Removes one of a function's containers, keeping what it printed with the values of its secrets masked:
   * those it ran with (`masks`) and any other the function ever had. The guard stays, ready for the next start.
   */
  async removeContainer(id, name, masks = []) {
    const folder = this.store.artifactFolder(id);
    const printed = mask(await this.liveOutput(name, OUTPUT_LINES).catch(() => ""), folder ? this.masksFor(folder, masks) : masks);
    if (printed) {
      const file = join(this.folderDir(id), "output.log");
      appendFileSync(file, `${printed}\n`, { mode: 0o600 });
      const lines = readFileSync(file, "utf8").split("\n");
      if (lines.length > OUTPUT_LINES * 3) writeFileSync(file, lines.slice(-OUTPUT_LINES * 2).join("\n"), { mode: 0o600 });
    }
    await this.run(["rm", "-f", "-v", name], { timeoutMs: 60000 });
    this.containers.delete(name);
  }

  /** Takes a function off the air: its containers go, its guard stays. */
  async stop(id) {
    return this.withLock(id, async () => {
      const live = this.live.get(id);
      this.live.delete(id);
      if (live) await this.retire(id, live, { now: true });
      for (const slot of [0, 1]) {
        const name = this.name(id, slot);
        await this.retiring.get(name);
        if (this.containers.has(name)) await this.removeContainer(id, name);
      }
    });
  }

  /** The panel's Restart: the published version starts again from scratch. */
  async restart(id) {
    this.failures.delete(id);
    await this.stop(id);
    return this.goLive(id);
  }

  /**
   * The vault secrets a folder's function gets, by name, in place of the ones it had: it restarts with them.
   * Who may bind which secret is the caller's rule (the owner in the panel, an agent on its own with
   * artifact_function_secrets); each one bound or unbound goes in the activity and in the vault's log, with who did it.
   * A request saved by an earlier version stops waiting once its secret is bound; `approved` is the one the owner approved, whose chat hears it.
   */
  async bindSecrets(folder, names, by, { approved = null } = {}) {
    const current = this.store.artifactFolder(folder.id) || folder;
    const before = Array.isArray(current.functionSecrets) ? current.functionSecrets : [];
    const next = [...new Set(names)];
    const added = next.filter((name) => !before.includes(name));
    const removed = before.filter((name) => !next.includes(name));
    const asked = proposalsOf(current);
    const waiting = asked.filter((item) => !next.includes(item.name));
    if (!added.length && !removed.length) {
      if (waiting.length !== asked.length) this.store.writeArtifactFolder({ ...current, functionSecretProposals: waiting });
      return { added, removed };
    }
    this.store.writeArtifactFolder({ ...current, functionSecrets: next, functionSecretProposals: waiting, functionSecretsSeen: [...this.secretsSeen(current).filter((name) => !next.includes(name) && this.store.vaultSecret?.(name)), ...next] });
    const who = [by?.name, by?.for ? `per ${by.for}` : ""].filter(Boolean).join(" ");
    this.log({ type: "secret", ...(by?.kind === "agent" ? { agentId: by.id } : {}), text: `segreti della funzione di ${current.path}: ${next.join(", ") || "nessuno"}${who ? ` (${who})` : ""}` });
    const author = by ? { kind: by.kind || "user", ...(by.kind === "agent" ? { id: by.id } : {}), name: by.name || "" } : null;
    for (const name of added) {
      if (approved?.name !== name) { this.vault?.event("secret-bound", { name, folder: current.path, by: author }); continue; }
      this.vault?.event("secret-bind-approved", { name, folder: current.path, by: author, agent: approved.by?.name || "", for: approved.for || "" });
      if (approved.channelId && this.vault?.notice) Promise.resolve(this.vault.notice(approved.channelId, `🔐 Il proprietario ha approvato **${name}** per la funzione di ${current.path}: è ripartita con il segreto.`)).catch(() => {});
    }
    for (const name of removed) this.vault?.event("secret-unbound", { name, folder: current.path, by: author });
    await this.published(current.id);
    return { added, removed };
  }

  /** The folder's owner turns down a secret an agent asked to bind: it stays unbound and the request is gone. */
  rejectSecret(folder, name, by) {
    const current = this.store.artifactFolder(folder.id) || folder;
    const asked = proposalsOf(current);
    const proposal = asked.find((item) => item.name === name);
    if (!proposal) return false;
    this.store.writeArtifactFolder({ ...current, functionSecretProposals: asked.filter((item) => item !== proposal) });
    this.log({ type: "secret", text: `${by?.name || "il proprietario"} non collega ${name} alla funzione di ${current.path}, chiesto da ${proposal.by?.name || "un agente"}` });
    this.vault?.event("secret-bind-rejected", { name, folder: current.path, by: by ? { kind: by.kind || "user", name: by.name || "" } : null, agent: proposal.by?.name || "", for: proposal.for || "" });
    return true;
  }

  /** A new version went on air: it starts now, beside the one before, which answers until the new one does. */
  published(folderId, commitId = "") {
    // A version the function wrote into its own folder: it keeps running the code it has.
    const commit = commitId ? this.store.artifactCommit(commitId) : null;
    if (commit?.author?.kind === "function" && commit.author.id === folderId) return Promise.resolve();
    this.failures.delete(folderId);
    return this.goLive(folderId).catch((error) => this.log({ type: "warning", text: `funzione ${folderId}: ${error.message}` }));
  }

  /** A deleted folder leaves no container and no versions; its /data and its copies stay, as a backup. */
  async deleted(folderId) {
    await this.stop(folderId).catch(() => {});
    await this.withLock(folderId, async () => {
      this.guards.delete(folderId);
      this.closeApi(folderId);
      await this.run(["rm", "-f", this.guard(folderId)], { timeoutMs: 60000 });
      await this.pruneApps(folderId, []);
    }).catch(() => {});
  }

  arm() {
    if (this.timer) return;
    this.timer = setInterval(() => this.reap().catch(() => {}), CHECK_MS);
    this.timer.unref?.();
  }

  /** Every half minute: a container that went away starts again, and a function nobody called for a while is frozen. */
  async reap(now = Date.now()) {
    const entries = [...this.live];
    if (!entries.length) {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      return;
    }
    const listedAt = Date.now();
    const rows = await this.listContainers();
    if (!rows) return;
    const states = new Map(rows.map((row) => [row.name, row.state]));
    for (const [id, live] of entries) {
      if (this.live.get(id) !== live || live.busy) continue;
      const state = states.get(live.name);
      if (state !== "running" && state !== "paused") {
        this.revive(id, live);
        continue;
      }
      // A request that thawed it, or a freeze, while Docker was listing is newer than the list.
      if (!(live.movedAt >= listedAt)) live.paused = state === "paused";
      await this.doze(live, now);
    }
  }

  /** Cora's function containers on this Docker: name, state, folder, version and network policy. Null when Docker does not answer. */
  async listContainers() {
    const listed = await this.run(["ps", "-a", "--filter", "label=cora.function", "--format", '{{.Names}}\t{{.State}}\t{{.Label "cora.function"}}\t{{.Label "cora.functionVersion"}}\t{{.Label "cora.networkPolicy"}}'], { timeoutMs: 20000 });
    if (listed.code !== 0) return null;
    return listed.stdout.toString("utf8").split("\n").filter((line) => line.trim()).map((line) => {
      const [name = "", state = "", id = "", version = "", policy = ""] = line.split("\t").map((part) => part.trim());
      return { name, state, id, version, policy };
    }).filter((row) => row.name.startsWith("cora-fn-") && row.id);
  }

  /**
   * Cora starts: the functions Docker kept running while Cora was away are taken back as they are,
   * when they still run the published version, so that nobody waits for them. Everything else of
   * theirs goes, and each published function not on air starts, one after the other.
   */
  async boot() {
    // Starts asked for meanwhile wait for this: a container to take back is not started a second time.
    this.adopting = this.adopt();
    let wanted;
    try {
      wanted = await this.adopting;
    } finally {
      this.adopting = null;
    }
    if (wanted.size) this.log({ type: "artifact", text: `funzioni: ${this.live.size} riprese come erano, ${wanted.size - this.live.size} da avviare` });
    for (const [id, want] of wanted) {
      if (!this.live.has(id)) await this.upgrade(want.folder, want.commit, want.spec, want.keys, want.secrets).catch(() => {});
    }
    return this.live.size;
  }

  /** The containers Docker kept: those still running the published version are on air again. The published functions, by folder. */
  async adopt() {
    this.guards.clear();
    const wanted = new Map();
    for (const folder of this.store.artifactFolders()) {
      const head = folder.head && !folder.sealedAgentId && !encryptedFolder(this.store, folder.id) ? this.store.artifactCommit(folder.head) : null;
      const parsed = head ? await this.specFor(this.artifacts.readTree(head.tree)).catch(() => null) : null;
      if (!parsed?.spec) continue;
      const commit = this.codeCommit(folder, head);
      const secrets = this.secretsFor(folder);
      wanted.set(folder.id, { folder, commit, spec: parsed.spec, secrets, keys: this.keys(commit, parsed.spec, secrets.fingerprint) });
    }
    const rows = await this.listContainers();
    if (!rows) return wanted;
    const guards = new Set(rows.filter((row) => row.name === this.guard(row.id) && row.state === "running" && row.policy === FUNCTION_NETWORK_POLICY && wanted.has(row.id)).map((row) => row.id));
    const remove = [];
    const adopted = new Map();
    for (const row of rows) {
      if (row.name === this.guard(row.id)) {
        if (!guards.has(row.id)) remove.push(row.name);
        continue;
      }
      const want = wanted.get(row.id);
      const slot = [0, 1].find((index) => row.name === this.name(row.id, index));
      if (want && slot !== undefined && guards.has(row.id) && !adopted.has(row.id) && row.version === want.keys.runKey && (row.state === "running" || row.state === "paused")) {
        adopted.set(row.id, { name: row.name, slot, paused: row.state === "paused", want });
      } else remove.push(row.name);
    }
    for (const [id, { name, slot, paused, want }] of adopted) {
      try {
        const ports = await this.guardPorts(id);
        this.guards.set(id, { ports });
        await this.ensureApi(id);
        this.containers.add(name);
        this.live.set(id, { runKey: want.keys.runKey, appKey: want.keys.appKey, commitId: want.commit.id, name, slot, port: ports[slot], startedAt: Date.now(), lastUsed: Date.now(), inflight: 0, masks: want.secrets.masks, paused, busy: null });
      } catch {
        this.guards.delete(id);
        remove.push(name, this.guard(id));
      }
    }
    if (remove.length) await this.run(["rm", "-f", "-v", ...remove], { timeoutMs: 120000 });
    if (this.live.size) this.arm();
    return wanted;
  }

  /** Cora stops: its functions keep running, and the next Cora takes them back. */
  close() {
    for (const id of [...this.apis.keys()]) this.closeApi(id);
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
    let live;
    // What a request leaves in the log, and an error it answers, hide every secret the function ever had: one unbound may still sit in its data.
    const fail = (status, message) => {
      const masks = live ? this.liveMasks(folder, live) : this.masksFor(folder);
      const text = mask(message, masks);
      entry.status = status;
      entry.path = mask(entry.path, masks);
      entry.error = text.split("\n")[0].slice(0, 300);
      entry.ms = Date.now() - started;
      this.addRequest(id, entry);
      if (!res.headersSent) {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        res.end(JSON.stringify({ error: text }));
      } else res.destroy();
    };
    const declared = Number(req.headers["content-length"] || 0);
    if (declared > BODY_LIMIT) return fail(413, "the request body is larger than 10 MB");
    try {
      live = await this.ensure(folder, commit, spec);
    } catch (error) {
      return fail(error.status || 502, error.message);
    }
    entry.path = mask(entry.path, this.liveMasks(folder, live));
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
      // The container may be gone (out of memory, a crash): it starts again at once.
      const gone = await this.gone(id, live);
      fail(502, gone === "oom" ? `the function ran out of memory (${FUNCTION_LIMITS.memory} MB)` : `the function did not answer: ${error.message}`);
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
      live = await this.ensure(folder, commit, spec, { exact: true });
    } catch (error) {
      const masks = this.masksFor(folder);
      Object.assign(entry, { path: mask(entry.path, masks), status: error.status || 502, error: mask(error.message, masks).split("\n")[0].slice(0, 300), ms: Date.now() - started });
      this.addRequest(id, entry);
      throw error instanceof FunctionError ? new FunctionError(mask(error.message, masks), error.status) : new FunctionError(mask(error.message, masks));
    }
    // What an agent reads back hides every secret the function ever had: one unbound may still sit in its data.
    const masks = this.liveMasks(folder, live);
    entry.path = mask(entry.path, masks);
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
      return { status: result.status, headers: { "content-type": mask(result.headers["content-type"] || "", masks) }, body: mask(result.body, masks), truncated: result.truncated };
    } catch (error) {
      if (!(error.status === 504 || error.status === 413)) await this.gone(id, live);
      Object.assign(entry, { status: error.status || 502, error: mask(error.message, masks).slice(0, 300), ms: Date.now() - started });
      this.addRequest(id, entry);
      throw error instanceof FunctionError ? new FunctionError(mask(error.message, masks), error.status) : new FunctionError(mask(error.message, masks));
    } finally {
      live.inflight -= 1;
      live.lastUsed = Date.now();
    }
  }

  /* ---------- what the panel and the agents see ---------- */

  async liveOutput(name, lines = OUTPUT_LINES) {
    if (!name) return "";
    const result = await this.run(["logs", "--tail", String(lines), "--timestamps", name], { timeoutMs: 20000, maxBytes: 1024 * 1024 });
    if (result.code !== 0) return "";
    const all = `${result.stdout.toString("utf8")}\n${result.stderr}`.split("\n").filter(Boolean);
    return all.sort().slice(-lines).join("\n");
  }

  async output(folder, lines = OUTPUT_LINES, masks = null) {
    const id = folder.id;
    let saved = "";
    try { saved = readFileSync(join(this.folderDir(id), "output.log"), "utf8"); } catch {}
    const live = await this.liveOutput(this.live.get(id)?.name, lines).catch(() => "");
    return mask(`${saved}\n${live}`.split("\n").filter(Boolean).slice(-lines).join("\n"), masks || this.masksFor(folder, this.live.get(id)?.masks || []));
  }

  async status(folder, { output = true } = {}) {
    const id = folder.id;
    const commit = folder.head ? this.store.artifactCommit(folder.head) : null;
    const parsed = commit ? await this.specFor(this.artifacts.readTree(commit.tree)) : null;
    if (!parsed) return { enabled: false };
    const live = this.live.get(id);
    const failure = this.failures.get(id);
    const secrets = this.secretsFor(folder);
    const code = commit ? this.codeCommit(folder, commit) : null;
    const author = commit ? this.codeAuthor(folder, commit) : null;
    // The request log, the output and the error hide every secret the function ever had, also in lines saved before.
    const masks = this.masksFor(folder, live?.masks || []);
    return {
      enabled: true,
      error: mask(parsed.error || failure?.message || "", masks),
      state: parsed.error ? "error" : live ? (live.commitId === code?.id ? "running" : "stale") : this.starting.has(id) ? "starting" : failure ? "error" : "stopped",
      frozen: Boolean(live?.paused),
      starting: this.starting.has(id),
      version: live?.commitId || "",
      startedAt: live?.startedAt || 0,
      lastUsed: live?.lastUsed || 0,
      spec: parsed.spec ? { ...parsed.spec } : null,
      limits: FUNCTION_LIMITS,
      routes: FUNCTION_ROUTES,
      artifacts: parsed.spec ? this.artifactFolders(folder, parsed.spec, author) : [],
      embeds: parsed.spec ? this.embedTargets(parsed.spec, author) : [],
      author: author?.name || "",
      secrets: Array.isArray(folder.functionSecrets) ? folder.functionSecrets : [],
      proposals: proposalsOf(folder).map((item) => ({ name: item.name, by: item.by?.name || "", for: item.for || "", at: item.at || 0 })),
      missingSecrets: secrets.missing,
      requests: this.requestsOf(id).slice().reverse().map((entry) => this.maskedRequest(entry, masks)),
      output: output ? await this.output(folder, OUTPUT_LINES, masks) : "",
      backups: this.backups(id),
    };
  }
}
