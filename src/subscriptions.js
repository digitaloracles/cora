import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve as resolvePath, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ValidationError } from "./store.js";
import { onPath } from "./llm.js";
import { HARNESSES, PI_SERVICES, SUBSCRIPTION_PROVIDERS, codexCredentialStore } from "./harnesses.js";
import { kimiAccessToken, kimiAccount, kimiEnds, kimiModels, kimiSignedIn, kimiUsage } from "./kimi-auth.js";
import { geminiScope, prepareGeminiProfile } from "./gemini-profile.js";
import { qwenAccount, qwenAuthorizeUrl, qwenDevice, qwenPoll, qwenSaveLogin } from "./qwen-auth.js";
import { mistralAccount, mistralCheckKey, mistralKeyShape, mistralModels, mistralSaveKey, mistralSignIn, mistralSignInKey, mistralUsage } from "./mistral-auth.js";
import { geminiQuotaMessage } from "./gemini-quota.js";
import { compareVersions } from "./harness-updates.js";
import { nodeCli } from "./cli.js";
import { VERSION } from "./version.js";
import { qwenUsage } from "./subscription-usage.js";
import { claudeEfforts, codexEfforts, grokEfforts, groupGeminiModels, museEfforts, qwenEfforts } from "./reasoning.js";

const LOGIN_MS = 10 * 60 * 1000;
// How long a provider's model list holds before Cora asks again; an older one is shown while it does.
const CATALOG_MS = 10 * 60 * 1000;
const CATALOG_TIMEOUT_MS = 45000;
const CATALOG_WAIT_MS = 8000;
const BROWSER_HELPER = fileURLToPath(new URL("./subscription-browser.js", import.meta.url));
const TERMINAL_HELPER = fileURLToPath(new URL("./subscription-terminal.py", import.meta.url));
const USAGE_HELPER = fileURLToPath(new URL("./subscription-usage-worker.js", import.meta.url));
const AUTH_FAILURE = /authentication_failed|failed to authenticate|login expired|not logged in|not signed in|not authenticated|please (run \/login|log in)|refresh token.*(expired|invalid|revoked)/i;
/** The CLIs that log in by showing a code to confirm on a page, and how to start it. */
// Kimi Code signs in on kimi.ai, the global service; kimi.com is the mainland one.
const DEVICE_LOGIN = { grok: ["login", "--device-auth"], muse: ["login"], kimi: ["login", "--region", "global"] };
// Kimi Code has no logout command and Pi's only forgets: removing the profile is the logout.
const LOGOUT = { claude: ["auth", "logout"], codex: ["-c", 'cli_auth_credentials_store="file"', "logout"], grok: ["logout"], muse: ["logout"], gemini: ["--settings", '{"disableSlashCommands":false}', "-p", "/logout"] };
/**
 * Antigravity's quota, which also says whether the account is signed in. `agy usage` (1.5.22) only reads
 * the saved sign-in; `-p /usage` without one starts Google's sign-in, which on a Mac opens the browser.
 */
const GEMINI_USAGE = ["usage", "--json"];
const GEMINI_PRINT_USAGE = ["--settings", '{"disableSlashCommands":false}', "-p", "/usage", "--output-format", "json"];
const GEMINI_USAGE_SINCE = "1.5.22";

function terminate(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 1500);
    timer.unref();
    child.once("close", () => { clearTimeout(timer); resolve(); });
    child.kill("SIGTERM");
  });
}

/** Do not let a host API key, proxy or cloud-provider override select another account. */
export function subscriptionEnvironment(provider, directory, source = process.env, platform = process.platform) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|TERM|TMPDIR|TEMP|TMP|SystemRoot|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|CODEX_CA_CERTIFICATE)$/.test(key) || /^LC_/.test(key)) env[key] = value;
  }
  env[HARNESSES[provider].homeVar] = directory;
  if (provider === "claude") env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  if (provider === "muse") {
    env.XDG_DATA_HOME = join(directory, "data");
    // A login in a file: a service on a Mac cannot always reach the Keychain.
    env.TBH_CREDENTIAL_BACKEND = "file";
    env.MUSE_NO_AUTO_UPDATE = "1";
  }
  if (provider === "grok") env.GROK_DISABLE_AUTOUPDATER = "1";
  if (provider === "kimi") {
    env.KIMI_DISABLE_TELEMETRY = "1";
    env.KIMI_CODE_NO_AUTO_UPDATE = "1";
  }
  if (provider === "pi") env.PI_TELEMETRY = "0";
  if (provider === "qwen") env.QWEN_TELEMETRY_ENABLED = "false";
  if (provider === "mistral") {
    // The account's key lives in its own .env: never in the machine's keyring, where every home would share it.
    env.PYTHON_KEYRING_BACKEND = "keyring.backends.null.Keyring";
    env.VIBE_ENABLE_TELEMETRY = "false";
    env.VIBE_ENABLE_UPDATE_CHECKS = "false";
    env.VIBE_ENABLE_AUTO_UPDATE = "false";
  }
  if (provider === "gemini") {
    env.ANTIGRAVITY_CREDENTIAL_SCOPE = geminiScope(directory);
    env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
    env.TERM = "xterm-256color";
    for (const key of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) if (source[key]) env[key] = source[key];
    if (platform === "darwin") {
      // A Mac's agy keeps the sign-in in the login Keychain, which macOS cannot find under the account's
      // own HOME: the sign-in stays in a file in that home instead.
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
      // Nor does it open Google's sign-in in the Mac's browser by itself: accounts sign in from the panel.
      env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
    }
  }
  return env;
}

// Detect support in the installed binary, even immediately after a CLI update.
function supportsGeminiManualLogin(bin, env, cwd) {
  return new Promise((resolve) => {
    execFile(bin, ["login", "--help"], { env, cwd, timeout: 3000, killSignal: "SIGKILL", maxBuffer: 32768 }, (error, stdout, stderr) => {
      resolve(!error && /(?:^|\s)--no-browser(?:\s|$)/.test(stdout + "\n" + stderr));
    });
  });
}

function allowedLoginUrl(value, provider) {
  try {
    const url = new URL(value);
    const { loginHosts, deviceParam, loginTokens = [] } = HARNESSES[provider];
    if (url.protocol !== "https:" || !loginHosts.includes(url.hostname) || url.username || url.password) return "";
    if ([...url.searchParams.keys()].some((key) => /token|secret/i.test(key) && !loginTokens.includes(key))) return "";
    // A device page may carry the code it shows; any other code in a link is an authorization code.
    if (url.searchParams.has("code") && deviceParam !== "code" && url.searchParams.get("code") !== "true") return "";
    return url.href;
  } catch { return ""; }
}

/**
 * The code a device page asks for: on a line of its own (Grok, Muse), after "code:" (Kimi, Pi),
 * or in the page's own address when the provider puts it there.
 */
function deviceCode(text, url, provider) {
  const shape = /^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/;
  const alone = text.match(/^\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*$/m)?.[1];
  if (alone) return alone;
  const after = text.match(/\bcode:?\s+([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\b/)?.[1];
  if (after) return after;
  const param = HARNESSES[provider]?.deviceParam;
  try { const value = param && url ? new URL(url).searchParams.get(param) : ""; if (value && shape.test(value)) return value; } catch {}
  return "";
}

class CodexAccount {
  constructor(bin, env, cwd, onEvent, onExit, resident = false) {
    this.pending = new Map();
    this.id = 0;
    this.child = spawn(bin, ["-c", codexCredentialStore(resident), "-c", 'forced_login_method="chatgpt"', "app-server"], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.closed = false;
    this.child.stdin.on("error", () => {});
    this.child.stderr.resume();
    let buffer = "";
    this.child.stdout.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) return this.close();
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        const request = this.pending.get(message.id);
        if (request) {
          this.pending.delete(message.id);
          clearTimeout(request.timer);
          if (message.error) request.reject(new Error("Codex ha rifiutato la richiesta di autenticazione"));
          else request.resolve(message.result);
        } else if (message.method) onEvent?.(message.method, message.params || {});
      }
    });
    const exit = () => {
      if (this.closed) return;
      this.closed = true;
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error("Codex non ha completato l'autenticazione"));
      }
      this.pending.clear();
      onExit?.();
    };
    this.child.on("error", exit);
    this.child.on("close", exit);
  }

  request(method, params) {
    if (this.closed) return Promise.reject(new Error("sessione di autenticazione chiusa"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("il provider non risponde, riprova"));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async initialize() {
    await this.request("initialize", { clientInfo: { name: "cora", version: VERSION }, capabilities: {} });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
  }

  close() {
    return terminate(this.child);
  }
}

/** The database selects an identity; the official CLI owns its protected credentials. */
/** Where the last "credits used up" of a Qwen account is kept, until its reset or a turn that goes through. */
const qwenQuotaKey = (id) => `qwenQuota:${id}`;

/** What an agent says when its Qwen subscription refuses a turn: the plan's credits are used up, and when they come back. */
export function qwenQuotaMessage({ quota, language = "it", timezone = "UTC" }) {
  const english = language === "en";
  const weekly = ["lite", "plus", "pro"].includes(String(quota?.memberType || "").toLowerCase());
  const parts = [english ? `The Qwen subscription has used up its ${weekly ? "weekly " : ""}credits.` : `L'abbonamento Qwen ha esaurito i crediti${weekly ? " della settimana" : ""}.`];
  if (quota?.resetsAt && Number.isFinite(Date.parse(quota.resetsAt))) {
    let reset;
    try { reset = new Intl.DateTimeFormat(english ? "en-GB" : "it-IT", { dateStyle: "medium", timeStyle: "short", timeZone: timezone }).format(new Date(quota.resetsAt)); }
    catch { timezone = "UTC"; reset = new Date(quota.resetsAt).toISOString().slice(0, 16).replace("T", " "); }
    parts.push(english ? `They come back on ${reset} (${timezone}).` : `Tornano il ${reset} (${timezone}).`);
  } else parts.push(english ? "Qwen did not say when they come back." : "Qwen non ha indicato quando tornano.");
  return parts.join(" ");
}

export class Subscriptions {
  constructor({ store, claudeBin, codexBin, grokBin = "grok", museBin = "muse", geminiBin = "agy", kimiBin = "kimi", qwenBin = "qwen", mistralBin = "vibe", piBin = "pi", timezone = "UTC", residentDirectories = {}, ownerScoped = false, emit = () => {}, onReady = () => {}, onCatalogUpdated = null, fetchImpl = null }) {
    this.fetchImpl = fetchImpl;
    this.store = store;
    this.ownerScoped = Boolean(ownerScoped);
    this.timezone = timezone;
    this.residentOverrides = residentDirectories;
    this.residentDirectories = Object.fromEntries(SUBSCRIPTION_PROVIDERS.map((provider) => [provider, residentDirectories[provider] || HARNESSES[provider].resident()]));
    this.bins = { claude: claudeBin, codex: codexBin, grok: grokBin, muse: museBin, gemini: geminiBin, kimi: kimiBin, qwen: qwenBin, mistral: mistralBin, pi: piBin };
    this.emit = emit;
    this.onReady = onReady;
    this.onCatalogUpdated = onCatalogUpdated;
    this.logins = new Map();
    this.stopping = new Map();
    this.running = new Map();
    this.busy = new Set();
    this.closed = false;
    for (const record of store.subscriptions()) {
      if (record.status === "connecting") store.updateSubscription(record.id, { status: "disconnected" });
    }
  }

  defaultId(provider, service = "") {
    const resident = this.store.settings.useResidentSubscriptions ? this.store.residentSubscription(provider) : null;
    if (resident?.status === "ready" && !this.logins.has(resident.id)) return resident.id;
    if (!this.ownerScoped) {
      const ready = this.store.subscriptions().filter((record) => !record.resident
        && record.provider === provider
        && record.status === "ready"
        && !this.logins.has(record.id)
        && (provider !== "pi" || !service || record.service === service));
      if (ready.length === 1) return ready[0].id;
    }
    return resident?.id || "";
  }

  /** Claude Code and Codex are always offered; a newer CLI shows up once it is installed here. */
  residentProviders() {
    return SUBSCRIPTION_PROVIDERS.filter((provider) => !HARNESSES[provider].managedOnly && (provider === "claude" || provider === "codex" || this.installed(provider) || this.store.residentSubscription(provider)));
  }

  async discoverResidents() {
    const providers = this.residentProviders();
    this.store.ensureResidentSubscriptions(providers);
    await Promise.all(providers.map((provider) => {
      const id = this.store.residentSubscription(provider).id;
      return this.busy.has(id) || this.running.has(id) ? this.view(id) : this.check(id);
    }));
    await this.consolidate();
  }

  directory(record) {
    if (record.resident) return resolvePath(this.residentDirectories[record.provider]);
    if (!/^sub_[a-f0-9]{12}$/.test(record.id)) throw new ValidationError("subscription non valida");
    const directory = resolvePath(this.store.home, "subscriptions", record.id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    return directory;
  }

  require(id) {
    const record = this.store.subscription(id);
    if (!record) throw new ValidationError("subscription non trovata");
    return record;
  }

  environment(record) {
    const env = subscriptionEnvironment(record.provider, this.directory(record));
    const variable = HARNESSES[record.provider].homeVar;
    if (record.resident && !this.residentOverrides[record.provider] && !process.env[variable]) delete env[variable];
    // The machine's own Muse keeps its sessions and credentials where it always has.
    if (record.resident) {
      delete env.XDG_DATA_HOME;
      if (record.provider === "muse") delete env.TBH_CREDENTIAL_BACKEND;
    }
    return env;
  }

  /** The command and leading arguments a provider's CLI starts with: Kimi Code, Qwen Code and Pi on Cora's own Node. */
  command(provider, args) {
    if (provider !== "kimi" && provider !== "pi" && provider !== "qwen") return [this.bins[provider], args];
    const cli = nodeCli(this.bins[provider]);
    return [cli.command, [...cli.args, ...args]];
  }

  /** Whether the CLI this account would be used through is installed here at all. */
  installed(provider) {
    return onPath(this.bins[provider] || provider);
  }

  view(id) {
    const record = this.require(id);
    const login = this.logins.get(id);
    return {
      ...record,
      installed: this.installed(record.provider),
      ...(HARNESSES[record.provider]?.keyLogin ? { keyLogin: true } : {}),
      ...(login ? { login: { url: login.url, userCode: login.userCode, manualCode: ["claude", "gemini"].includes(record.provider) || Boolean(record.provider === "pi" && PI_SERVICES[record.service]?.manualCode), expiresAt: login.expiresAt,
        phase: login.codeSubmitted ? "verifying" : login.url ? "authorizing" : "preparing" } } : {}),
    };
  }

  list() { return this.store.subscriptions().map((record) => this.view(record.id)); }

  /**
   * One real account, whichever agent connected it and however often: the provider and the
   * address it signs in with decide. With per-owner memory an account is still one per owner,
   * so a shared instance never joins two people's private logins.
   */
  accountKey(record) {
    const email = this.accountEmail(record);
    if (!email || record.resident) return "";
    return [record.provider, email, this.ownerScoped ? record.connectedBy?.id || "" : ""].join("\u0000");
  }

  /**
   * The stored address, or the one a profile already on disk signed in with. Antigravity keeps
   * its sign-in in the profile's own log, so two Gemini profiles can be compared before either
   * one is checked again.
   */
  accountEmail(record) {
    const stored = String(record.email || "").trim().toLowerCase();
    if (stored) return stored;
    return record.provider === "gemini" ? String(this.geminiLogEmail(record) || "").trim().toLowerCase() : "";
  }

  accountWeight(record) {
    const agents = this.store.agents().filter((agent) => agent.subscriptionId === record.id).length;
    return (record.status === "ready" ? 100 : 0) + agents;
  }

  /**
   * Merges the records that are the same account. The record that was just signed in stays
   * and keeps the panel's selection; the other copies hand their agents over and go away,
   * profile included. A copy a turn is using right now waits for that turn to end.
   */
  async consolidate(preferred = "") {
    if (this.closed) return new Map();
    const groups = new Map();
    for (const record of this.store.subscriptions()) {
      const key = this.accountKey(record);
      if (!key) continue;
      const group = groups.get(key) || [];
      group.push(record);
      groups.set(key, group);
    }
    const merged = new Map();
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (const record of group) {
        if (record.email) continue;
        const email = this.accountEmail(record);
        if (!email) continue;
        try { this.store.updateSubscription(record.id, { email }); } catch {}
      }
      const keep = group.find((record) => record.id === preferred)
        || [...group].sort((a, b) => this.accountWeight(b) - this.accountWeight(a)
          || String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || a.id.localeCompare(b.id))[0];
      for (const duplicate of group) {
        if (duplicate.id === keep.id) continue;
        if (this.running.has(duplicate.id) || this.logins.has(duplicate.id) || this.stopping.has(duplicate.id)) continue;
        let moved = true;
        for (const agent of this.store.agents()) {
          if (agent.subscriptionId !== duplicate.id) continue;
          try { this.store.updateAgent(agent.id, { subscriptionId: keep.id }); } catch { moved = false; break; }
        }
        if (!moved || !this.store.deleteSubscription(duplicate.id)) continue;
        this.usage?.invalidate(duplicate.id, { remove: true });
        try { rmSync(join(this.store.home, "subscriptions", duplicate.id), { recursive: true, force: true }); } catch {}
        merged.set(duplicate.id, keep.id);
      }
    }
    if (merged.size) this.emit({ type: "subscriptions" });
    return merged;
  }

  /**
   * The address Antigravity signed in with. Its /usage answer has no account in it, but the
   * CLI writes the sign-in to its own log, so a Google account is one account here too.
   */
  geminiLogEmail(record) {
    if (record.resident || !/^sub_[a-f0-9]{12}$/.test(record.id)) return "";
    const logs = join(this.store.home, "subscriptions", record.id, ".gemini", "antigravity-cli", "log");
    let files;
    try { files = readdirSync(logs).filter((name) => name.endsWith(".log")).sort(); } catch { return ""; }
    for (const name of files.reverse()) {
      const path = join(logs, name);
      let text;
      try { if (statSync(path).size > 4 * 1024 * 1024) continue; text = readFileSync(path, "utf8"); } catch { continue; }
      const matches = [...text.matchAll(/(?:authenticated successfully as|applyAuthResult: email=)\s*([^\s,]+@[^\s,]+)/g)];
      const email = matches[matches.length - 1]?.[1] || "";
      if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) return email.slice(0, 254);
    }
    return "";
  }

  changed(id, patch) {
    if (this.closed) return;
    if (patch.status && patch.status !== "ready") this.usage?.invalidate(id);
    const updated = this.store.updateSubscription(id, patch);
    if (updated?.status === "ready") {
      try { this.onReady?.(updated); } catch {}
    }
    // Authorization URLs and device codes stay in authenticated responses, never the activity feed.
    this.emit({ type: "subscriptions" });
  }

  finish(id, status, details = {}) {
    const login = this.logins.get(id);
    if (!login) return;
    this.logins.delete(id);
    clearTimeout(login.timer);
    const stopping = Promise.resolve(login.close?.());
    this.stopping.set(id, stopping);
    stopping.finally(() => { if (this.stopping.get(id) === stopping) this.stopping.delete(id); });
    this.changed(id, { status, ...details });
    login.ready?.();
    if (status === "ready" && details.email) void this.consolidate(id).catch(() => {});
  }

  async start(id, actor = null) {
    await this.stopping.get(id);
    let record = this.require(id);
    let installation;
    while ((installation = this.harnessInstallation?.(record.provider))) {
      await installation;
      record = this.require(id);
    }
    if (record.resident) throw new ValidationError("le subscription residenti si gestiscono sul server");
    if (this.closed) throw new ValidationError("Cora si sta fermando");
    if (!this.installed(record.provider)) {
      throw new ValidationError(`${HARNESSES[record.provider].product} non è installato su questa macchina: installalo sul server e riprova`);
    }
    if (this.busy.has(id) || this.running.has(id)) throw new ValidationError("subscription in uso: attendi la fine del lavoro");
    if (this.logins.has(id)) return this.view(id);
    const directory = this.directory(record);
    const env = subscriptionEnvironment(record.provider, directory);
    let ready;
    const available = new Promise((resolve) => { ready = resolve; });
    const login = { url: "", userCode: "", expiresAt: new Date(Date.now() + LOGIN_MS).toISOString(), ready };
    login.timer = setTimeout(() => this.finish(id, "error"), LOGIN_MS);
    login.timer.unref();
    this.logins.set(id, login);
    this.changed(id, { status: "connecting", ...(actor ? { connectedBy: actor } : {}) });
    try {
      if (record.provider === "gemini") {
        const existing = record.status === "ready" || existsSync(join(directory, ".gemini", "antigravity-cli", "installation_id"))
          ? await this.readGemini(record).catch(() => null) : null;
        if (this.logins.get(id) !== login) return this.view(id);
        if (existing) { this.finish(id, "ready", existing); return this.view(id); }
        prepareGeminiProfile(directory);
        const manual = await supportsGeminiManualLogin(this.bins.gemini, env, directory);
        if (this.logins.get(id) !== login) return this.view(id);
        const child = manual
          ? spawn(this.bins.gemini, ["login", "--no-browser"], { env, cwd: directory, stdio: ["pipe", "pipe", "pipe"] })
          : spawn("python3", [TERMINAL_HELPER, this.bins.gemini, "--settings", JSON.stringify({ altScreenMode: "never", showTips: false })], {
            env: { ...env, ANTIGRAVITY_REMOTE_OOB_AUTH: "true", SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0", BROWSER: `${process.execPath} ${BROWSER_HELPER}` }, cwd: directory, stdio: ["pipe", "pipe", "pipe"],
          });
        login.child = child;
        child.stdin.on("error", () => {});
        let checking = false;
        const check = async () => {
          if (checking || !login.url || this.logins.get(id) !== login) return;
          checking = true;
          try {
            const details = await this.readAccount(record);
            if (details && this.logins.get(id) === login) this.finish(id, "ready", details);
          } catch {} finally { checking = false; }
        };
        // The interactive CLI stays open after sign-in. The dedicated command exits instead.
        const poll = manual ? null : setInterval(check, 3000);
        poll?.unref();
        if (!manual) login.check = check;
        login.close = () => { clearInterval(poll); return terminate(child); };
        for (const stream of [child.stdout, child.stderr]) {
          let buffer = "";
          stream.on("data", (chunk) => {
            if (this.logins.get(id) !== login) return;
            buffer = (buffer + chunk.toString().replace(/\x1b\[[0-9;?<>]*[a-zA-Z]/g, "")).slice(-32000);
            // A pipe can split a URL anywhere, including before the OAuth state parameter.
            const end = manual ? buffer.lastIndexOf("\n") + 1 : buffer.length;
            const text = buffer.slice(0, end);
            if (manual) buffer = buffer.slice(end);
            for (const match of text.matchAll(/https:\/\/[^\s<>"'\x00-\x20\x7f-\x9f]+/g)) {
              const url = allowedLoginUrl(match[0], "gemini");
              if (url) { login.url = url; ready(); }
            }
          });
        }
        child.on("error", () => { if (this.logins.get(id) === login) this.finish(id, "error"); });
        child.on("close", async (code) => {
          clearInterval(poll);
          if (manual && code === 0 && login.codeSubmitted) await check();
          if (this.logins.get(id) === login) this.finish(id, "error");
        });
      } else if (record.provider === "codex") {
        const rpc = new CodexAccount(this.bins.codex, env, directory, (method, params) => {
          if (method !== "account/login/completed" || this.logins.get(id) !== login) return;
          if (!params.success) return this.finish(id, "error");
          this.readCodex(rpc).then((details) => {
            if (this.logins.get(id) === login) this.finish(id, details ? "ready" : "error", details || {});
          }).catch(() => { if (this.logins.get(id) === login) this.finish(id, "error"); });
        }, () => { if (this.logins.get(id) === login) this.finish(id, "error"); });
        login.close = () => rpc.close();
        await rpc.initialize();
        const result = await rpc.request("account/login/start", { type: "chatgptDeviceCode" });
        if (this.logins.get(id) === login) {
          login.url = allowedLoginUrl(result.verificationUrl, "codex");
          login.userCode = /^[A-Z0-9-]{4,32}$/i.test(result.userCode) ? result.userCode : "";
          if (!login.url || !login.userCode) throw new Error("invalid device authorization");
          ready();
        }
      } else if (record.provider === "qwen") {
        // Qwen Code signs a subscription in with a device code on chat.qwen.ai; Cora runs that flow
        // itself and writes the login where and as the CLI keeps it.
        const fetchImpl = this.fetchImpl || fetch;
        const stop = new AbortController();
        login.close = () => stop.abort();
        const device = await qwenDevice({ fetchImpl });
        if (this.logins.get(id) !== login) return this.view(id);
        login.userCode = /^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/i.test(device.user_code) ? device.user_code : "";
        login.url = login.userCode ? allowedLoginUrl(qwenAuthorizeUrl(login.userCode), "qwen") : "";
        if (!login.url || !login.userCode) throw new Error("invalid device authorization");
        ready();
        qwenPoll(device, { fetchImpl, signal: stop.signal })
          .then(async (tokens) => {
            if (this.logins.get(id) !== login) return;
            await qwenSaveLogin(directory, tokens);
            const details = await this.readQwen(record);
            if (this.logins.get(id) === login) this.finish(id, details ? "ready" : "error", details || {});
          })
          .catch(() => { if (this.logins.get(id) === login) this.finish(id, "error"); });
      } else if (record.provider === "mistral") {
        // Mistral Vibe signs in through the browser: the console makes a key for the account's
        // plan once the owner confirms. Cora runs that sign-in and keeps the key where the CLI does.
        const fetchImpl = this.fetchImpl || fetch;
        const stop = new AbortController();
        login.close = () => stop.abort();
        const attempt = await mistralSignIn({ fetchImpl, signal: stop.signal });
        if (this.logins.get(id) !== login) return this.view(id);
        login.url = allowedLoginUrl(attempt.url, "mistral");
        if (!login.url) throw new Error("invalid sign-in page");
        login.expiresAt = new Date(Math.min(attempt.expiresAt, Date.now() + LOGIN_MS)).toISOString();
        ready();
        mistralSignInKey(attempt, { fetchImpl, signal: stop.signal })
          .then(async (key) => {
            if (this.logins.get(id) !== login) return;
            mistralSaveKey(directory, key);
            const details = await this.readMistral(record);
            if (this.logins.get(id) === login) this.finish(id, details ? "ready" : "error", details || {});
          })
          .catch(() => { if (this.logins.get(id) === login) this.finish(id, "error"); });
      } else if (record.provider === "pi") {
        // Pi asks in a terminal: a device page and code for ChatGPT, a page whose code is pasted back for Claude.
        if (!PI_SERVICES[record.service]) throw new Error("Pi account without a service");
        const [command, args] = this.command("pi", ["auth", "login", record.service, "--no-browser"]);
        const child = spawn("python3", [TERMINAL_HELPER, command, ...args], { env: { ...env, TERM: "xterm-256color" }, cwd: directory, stdio: ["pipe", "pipe", "pipe"] });
        login.child = child;
        login.close = () => terminate(child);
        child.stdin.on("error", () => {});
        let buffer = "";
        const read = (chunk) => {
          buffer = (buffer + chunk.toString().replace(/\x1b\[[0-9;?<>]*[a-zA-Z]/g, "")).slice(-32000);
          if (login.url || this.logins.get(id) !== login) return;
          const url = [...buffer.matchAll(/https:\/\/[^\s<>"'\x00-\x20\x7f-\x9f]+/g)].map((match) => allowedLoginUrl(match[0], "pi")).find(Boolean);
          if (!url) return;
          const code = PI_SERVICES[record.service].manualCode ? "" : deviceCode(buffer, url, "pi");
          if (!PI_SERVICES[record.service].manualCode && !code) return;
          Object.assign(login, { url, userCode: code });
          ready();
        };
        child.stdout.on("data", read);
        child.stderr.on("data", read);
        child.on("error", () => { if (this.logins.get(id) === login) this.finish(id, "error"); });
        child.on("close", (code) => {
          if (this.logins.get(id) !== login) return;
          if (code !== 0) return this.finish(id, "error");
          this.readAccount(record).then((details) => {
            if (this.logins.get(id) === login) this.finish(id, details ? "ready" : "error", details || {});
          }).catch(() => { if (this.logins.get(id) === login) this.finish(id, "error"); });
        });
      } else if (DEVICE_LOGIN[record.provider]) {
        // Grok, Muse and Kimi Code print a page and a code to confirm there, then wait for the owner.
        const child = spawn(...this.command(record.provider, DEVICE_LOGIN[record.provider]), { env, cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
        login.close = () => terminate(child);
        let buffer = "";
        const read = (chunk) => {
          buffer = (buffer + chunk.toString().replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")).slice(-32000);
          const url = [...buffer.matchAll(/https:\/\/[^\s<>"']+/g)].map((match) => allowedLoginUrl(match[0], record.provider)).find(Boolean);
          const code = deviceCode(buffer, url, record.provider);
          if (url && code && this.logins.get(id) === login && !login.url) {
            Object.assign(login, { url, userCode: code });
            ready();
          }
        };
        child.stdout.on("data", read);
        child.stderr.on("data", read);
        child.on("error", () => { if (this.logins.get(id) === login) this.finish(id, "error"); });
        child.on("close", (code) => {
          if (this.logins.get(id) !== login) return;
          if (code !== 0) return this.finish(id, "error");
          this.readAccount(record).then((details) => {
            if (this.logins.get(id) === login) this.finish(id, details ? "ready" : "error", details || {});
          }).catch(() => { if (this.logins.get(id) === login) this.finish(id, "error"); });
        });
      } else {
        // Older CLIs and wrappers may ignore the directory override. Never log an account in there.
        await this.readClaude(record);
        if (this.logins.get(id) !== login) return this.view(id);
        const child = spawn(this.bins.claude, ["auth", "login", "--claudeai"], {
          env: { ...env, BROWSER: `${process.execPath} ${BROWSER_HELPER}` }, cwd: directory, stdio: ["pipe", "pipe", "pipe"],
        });
        login.child = child;
        login.close = () => terminate(child);
        child.stdin.on("error", () => {});
        let buffer = "";
        const read = (chunk) => {
          buffer = (buffer + chunk.toString().replace(/\x1b\[[0-9;]*m/g, "")).slice(-32000);
          for (const match of buffer.matchAll(/https:\/\/[^\s<>"']+/g)) {
            const url = allowedLoginUrl(match[0], "claude");
            if (url && this.logins.get(id) === login) { login.url = url; ready(); }
          }
        };
        child.stdout.on("data", read);
        child.stderr.on("data", read);
        child.on("error", () => { if (this.logins.get(id) === login) this.finish(id, "error"); });
        child.on("close", (code) => {
          if (this.logins.get(id) !== login) return;
          if (code !== 0) return this.finish(id, "error");
          this.readClaude(record).then((details) => {
            if (this.logins.get(id) === login) this.finish(id, details ? "ready" : "error", details || {});
          }).catch(() => { if (this.logins.get(id) === login) this.finish(id, "error"); });
        });
      }
      const timer = setTimeout(ready, record.provider === "gemini" ? 30000 : 12000);
      await available;
      clearTimeout(timer);
      if (this.logins.get(id) === login && !login.url) this.finish(id, "error");
      await this.stopping.get(id);
      return this.view(id);
    } catch (error) {
      if (this.logins.get(id) === login) this.finish(id, "error", { issue: error.code === "ISOLATION_UNAVAILABLE" ? "isolation" : "" });
      await this.stopping.get(id);
      return this.view(id);
    }
  }

  submitCode(id, value) {
    this.require(id);
    const login = this.logins.get(id);
    const code = String(value || "").trim();
    if (!login?.child || !login.url) throw new ValidationError("nessun accesso in attesa");
    if (!code || code.length > 4096 || /[\x00-\x20\x7f-\x9f]/.test(code)) throw new ValidationError("codice di autorizzazione non valido");
    if (login.codeSubmitted) return this.view(id);
    login.codeSubmitted = true;
    login.child.stdin.write(`${code}\n`);
    login.check?.();
    return this.view(id);
  }

  /**
   * An account that is an API key (Mistral): the key is checked with the provider, kept where
   * the CLI keeps it, and the account is ready. A sign-in still waiting is dropped.
   */
  async submitKey(id, value, actor = null) {
    await this.stopping.get(id);
    const record = this.require(id);
    if (!HARNESSES[record.provider]?.keyLogin) throw new ValidationError("questo account non si collega con una chiave");
    if (record.resident) throw new ValidationError("le subscription residenti si gestiscono sul server");
    if (this.closed) throw new ValidationError("Cora si sta fermando");
    const key = mistralKeyShape(value);
    if (!key) throw new ValidationError("chiave API non valida");
    if (this.busy.has(id) || this.running.has(id)) throw new ValidationError("subscription in uso: attendi la fine del lavoro");
    if (this.logins.has(id)) {
      this.finish(id, "disconnected");
      await this.stopping.get(id);
    }
    this.busy.add(id);
    try {
      try { await mistralCheckKey(key, { fetchImpl: this.fetchImpl || fetch }); }
      catch (error) { throw new ValidationError(error.code === "MISTRAL_AUTH" ? "Mistral non accetta questa chiave" : "Mistral non risponde: riprova tra poco"); }
      mistralSaveKey(this.directory(record), key);
      const details = await this.readMistral(record).catch(() => null);
      this.changed(id, { status: details ? "ready" : "error", email: "", plan: "", ...(details || {}), ...(actor ? { connectedBy: actor } : {}) });
    } finally { this.busy.delete(id); }
    this.forgetCatalog(record.provider);
    return this.view(id);
  }

  async cancel(id) {
    this.require(id);
    this.finish(id, "disconnected");
    await this.stopping.get(id);
    return this.view(id);
  }

  async readCodex(rpc) {
    const { account } = await rpc.request("account/read", {});
    return account?.type === "chatgpt" ? { email: String(account.email || "").slice(0, 254), plan: String(account.planType || "").slice(0, 80) } : null;
  }

  async usageData(id, signal) {
    const record = this.require(id), directory = this.directory(record);
    const unavailable = (code = "UNAVAILABLE") => Object.assign(new Error("Subscription usage unavailable"), { code });
    if (record.status !== "ready" || !this.installed(record.provider)) throw unavailable("AUTH_REQUIRED");
    if (record.provider === "codex") {
      const rpc = new CodexAccount(this.bins.codex, this.environment(record), record.resident ? this.store.home : directory, undefined, undefined, Boolean(record.resident));
      const abort = () => { void rpc.close(); };
      signal?.addEventListener("abort", abort, { once: true });
      try {
        signal?.throwIfAborted();
        await rpc.initialize();
        if (!await this.readCodex(rpc)) throw unavailable("AUTH_REQUIRED");
        return await rpc.request("account/rateLimits/read", {});
      } finally { signal?.removeEventListener("abort", abort); await rpc.close(); }
    }
    if (record.provider === "claude" && !await this.readClaude(record, signal)) throw unavailable("AUTH_REQUIRED");
    if (record.provider === "pi") throw unavailable("UNSUPPORTED");
    if (record.provider === "qwen") {
      const account = await this.readQwen(record).catch(() => { throw unavailable(); });
      if (!account) throw unavailable("AUTH_REQUIRED");
      return qwenUsage({ plan: account.plan || record.plan, quota: this.store.value(qwenQuotaKey(id), null), now: Date.now() });
    }
    if (record.provider === "mistral") {
      try { return await mistralUsage(this.mistralHome(record), { kind: /^API\b/.test(record.plan || "") ? "api" : "chat", fetchImpl: this.fetchImpl || fetch }); }
      catch (error) { throw unavailable(error.code === "MISTRAL_AUTH" ? "AUTH_REQUIRED" : "UNAVAILABLE"); }
    }
    if (record.provider === "kimi") {
      try { return await kimiUsage(this.kimiHome(record), { fetchImpl: this.fetchImpl || fetch }); }
      catch (error) { throw unavailable(error.code === "KIMI_AUTH" ? "AUTH_REQUIRED" : "UNAVAILABLE"); }
    }
    if (record.provider === "gemini") {
      const result = await this.geminiCommand(record, this.geminiUsageArgs(), signal);
      let data; try { data = JSON.parse(result.output); } catch { throw unavailable(); }
      if (result.code || data.status !== "SUCCESS") throw unavailable();
      return data;
    }
    return new Promise((resolve, reject) => {
      const args = record.provider === "muse" ? ["usage", "--json"] : [USAGE_HELPER, record.provider, directory, record.resident ? "resident" : "managed"];
      const child = spawn(record.provider === "muse" ? this.bins.muse : process.execPath, args, { env: this.environment(record), cwd: directory, stdio: ["ignore", "pipe", "ignore"], signal });
      let output = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(unavailable()); }, 28000);
      child.stdout.on("data", (chunk) => { output += chunk; if (output.length > 256 * 1024) { child.kill("SIGKILL"); reject(unavailable()); } });
      child.on("error", () => { clearTimeout(timer); reject(unavailable()); });
      child.on("close", (code) => {
        clearTimeout(timer);
        try {
          const data = JSON.parse(output);
          if (data.error) throw Object.assign(unavailable(["AUTH_REQUIRED", "RATE_LIMITED", "UNSUPPORTED"].includes(data.error) ? data.error : "UNAVAILABLE"), { retryAfterMs: Number(data.retryAfterMs) || 0 });
          if (code !== 0) throw unavailable();
          resolve(data);
        } catch (error) { reject(error.code ? error : unavailable()); }
      });
    });
  }

  /**
   * Who an account is, from the CLI that holds it: Grok says whether it is signed in
   * before it lists its models, Muse shows the plan it bills against.
   */
  readAccount(record, signal) {
    if (record.provider === "claude") return this.readClaude(record, signal);
    if (record.provider === "gemini") return this.readGemini(record, signal);
    if (record.provider === "kimi") return this.readKimi(record);
    if (record.provider === "qwen") return this.readQwen(record);
    if (record.provider === "mistral") return this.readMistral(record);
    if (record.provider === "pi") return this.readPi(record, signal);
    const args = record.provider === "grok" ? ["models"] : ["usage"];
    return new Promise((resolve, reject) => {
      const child = spawn(this.bins[record.provider], args, { env: this.environment(record), cwd: record.resident ? this.store.home : this.directory(record), stdio: ["ignore", "pipe", "pipe"], signal: signal || undefined });
      let output = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("provider timeout")); }, 15000);
      const read = (chunk) => { if (output.length < 32000) output += chunk; };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.on("error", () => { clearTimeout(timer); reject(signal?.reason || new Error(`${HARNESSES[record.provider].product} non disponibile`)); });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (record.provider === "grok") return resolve(code === 0 && /you are logged in/i.test(output) ? { email: "", plan: "" } : null);
        const tier = output.match(/^Tier:\s*(.+)$/m)?.[1]?.trim();
        resolve(code === 0 && tier && !AUTH_FAILURE.test(output) ? { email: "", plan: tier.slice(0, 80) } : null);
      });
    });
  }

  /** Who a Qwen Code account is, from the subscription's own userinfo with the account's token. */
  async readQwen(record) {
    const home = record.resident ? resolvePath(this.residentDirectories.qwen) : this.directory(record);
    try { return await qwenAccount(home, { fetchImpl: this.fetchImpl || fetch }); }
    catch (error) { if (error.code === "QWEN_AUTH") return null; throw error; }
  }

  /** The Vibe home a Mistral account's key lives in. */
  mistralHome(record) {
    return record.resident ? resolvePath(this.residentDirectories.mistral) : this.directory(record);
  }

  /** Who a Mistral account is: the plan its key bills against, from Mistral's own whoami. */
  async readMistral(record) {
    try { return await mistralAccount(this.mistralHome(record), { fetchImpl: this.fetchImpl || fetch }); }
    catch (error) { if (error.code === "MISTRAL_AUTH") return null; throw error; }
  }

  /** The Kimi home a record's login lives in. */
  kimiHome(record) {
    return record.resident ? resolvePath(this.residentDirectories.kimi) : this.directory(record);
  }

  /** Who a Kimi Code account is, from Kimi's own /me with the account's token. */
  async readKimi(record) {
    const home = this.kimiHome(record);
    if (!kimiSignedIn(home)) return null;
    try { return await kimiAccount(home, { fetchImpl: this.fetchImpl || fetch }); }
    catch (error) { if (error.code === "KIMI_AUTH") return null; throw error; }
  }

  /**
   * A fresh token of a Kimi Code account, for the relay that Hermes and Pi reach Kimi through.
   * Refreshed with the CLI's own lock: the CLI and Cora never spend one refresh token twice.
   */
  async kimiToken(id) {
    const record = this.require(id);
    if (record.provider !== "kimi" || record.status !== "ready") throw new ValidationError("subscription da collegare");
    try { return await kimiAccessToken(this.kimiHome(record), { fetchImpl: this.fetchImpl || fetch }); }
    catch (error) {
      if (error.code === "KIMI_AUTH") this.changed(id, { status: "disconnected" });
      throw error;
    }
  }

  /** Whether a Pi account is signed in to its service: Pi's own check, which never prints the credential. */
  readPi(record, signal) {
    if (!PI_SERVICES[record.service]) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const child = spawn(...this.command("pi", ["auth", "check", "--provider", record.service, "--json"]), { env: this.environment(record), cwd: this.directory(record), stdio: ["ignore", "pipe", "ignore"], signal: signal || undefined });
      let output = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("provider timeout")); }, 20000);
      child.stdout.on("data", (chunk) => { if (output.length < 32000) output += chunk; });
      child.on("error", () => { clearTimeout(timer); reject(signal?.reason || new Error("Pi non disponibile")); });
      child.on("close", (code) => {
        clearTimeout(timer);
        let data = {};
        try { data = JSON.parse(output); } catch {}
        const status = String(data.status || data.result || output.trim().split(/\s+/)[0] || "");
        resolve(code === 0 && /^ready$/i.test(status) ? { email: "", plan: PI_SERVICES[record.service].label } : null);
      });
    });
  }

  /** `agy usage` where the installed Antigravity has it; an older one answers only `-p /usage`. */
  geminiUsageArgs() {
    const version = this.harnessVersion?.("gemini") || "";
    return version && compareVersions(version, GEMINI_USAGE_SINCE) < 0 ? GEMINI_PRINT_USAGE : GEMINI_USAGE;
  }

  geminiCommand(record, args, signal) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.bins.gemini, args, { env: this.environment(record), cwd: this.directory(record), stdio: ["ignore", "pipe", "ignore"], signal: signal || undefined });
      let output = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Antigravity timeout")); }, 15000);
      child.stdout.on("data", (chunk) => { if (output.length < 64000) output += chunk; });
      child.on("error", () => { clearTimeout(timer); reject(signal?.reason || new Error("Antigravity non disponibile")); });
      child.on("close", (code) => { clearTimeout(timer); resolve({ code, output }); });
    });
  }

  async readGemini(record, signal) {
    const { code, output } = await this.geminiCommand(record, this.geminiUsageArgs(), signal);
    if (code !== 0 || !output.trim() || AUTH_FAILURE.test(output) || /authentication required|authentication failed/i.test(output)) return null;
    let value;
    try { value = JSON.parse(output); } catch {}
    if (value?.status && value.status !== "SUCCESS") return null;
    const text = String(value?.response || output);
    const email = text.match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/i)?.[0] || this.geminiLogEmail(record) || "";
    return { email: email.slice(0, 254), plan: "" };
  }

  /** The account a provider's models are asked through: the machine's own while it is in use, else a connected one. */
  catalogAccount(provider) {
    const ready = this.store.subscriptions().filter((record) => record.provider === provider && record.status === "ready" && !this.logins.has(record.id)
      && (!record.resident || this.store.settings.useResidentSubscriptions));
    return ready.find((record) => record.resident) || ready[0] || null;
  }

  catalogFile() { return join(this.store.home, "model-catalogs.json"); }

  /** A provider's catalog (or every provider's when omitted) is read again on the next look, kept until the new answer arrives. */
  forgetCatalog(provider = "") {
    if (!this.catalogs) {
      try { this.catalogs = JSON.parse(readFileSync(this.catalogFile(), "utf8")); } catch { this.catalogs = {}; }
    }
    for (const [key, entry] of Object.entries(this.catalogs)) {
      if (!provider || key === provider || key.startsWith(`${provider}:`)) entry.at = 0;
    }
  }

  /** Returns the currently cached catalog rows for a provider without spawning a CLI. */
  cachedModels(provider) {
    if (!this.catalogs) {
      try { this.catalogs = JSON.parse(readFileSync(this.catalogFile(), "utf8")); } catch { this.catalogs = {}; }
    }
    return this.catalogs[provider]?.models || [];
  }

  /**
   * The models a provider serves today, as its own CLI lists them for a connected account:
   * a model the provider adds shows up here without a new Cora. The last answer is kept,
   * on disk too, so a slow or failed check never empties the list.
   */
  async models(provider, { fresh = false } = {}) {
    if (provider === "pi") return [];
    const record = this.catalogAccount(provider);
    if (!record || !this.installed(provider)) return [];
    if (!this.catalogs) {
      try { this.catalogs = JSON.parse(readFileSync(this.catalogFile(), "utf8")); } catch { this.catalogs = {}; }
    }
    this.catalogLoads ||= new Map();
    const known = this.catalogs[provider];
    const other = !known || known.account !== record.id;
    if ((other || fresh || Date.now() - known.at > CATALOG_MS) && !this.catalogLoads.has(provider)) {
      const previous = JSON.stringify(known?.models || []);
      const load = this.readCatalog(provider, record).then((models) => {
        if (!models.length) return;
        this.catalogs[provider] = { at: Date.now(), account: record.id, models };
        try { writeFileSync(this.catalogFile(), JSON.stringify(this.catalogs), { mode: 0o600 }); } catch {}
        if (JSON.stringify(models) !== previous) this.onCatalogUpdated?.(provider);
      }).catch(() => {}).finally(() => this.catalogLoads.delete(provider));
      this.catalogLoads.set(provider, load);
    }
    // A first answer is waited for a little; a slow CLI fills the list on the next look.
    if (other || fresh) await Promise.race([this.catalogLoads.get(provider), new Promise((done) => setTimeout(done, CATALOG_WAIT_MS).unref())]);
    return this.catalogs[provider]?.models || [];
  }

  /**
   * The models of every service a Pi account is signed in to, one account asked per service and
   * the answer kept like any catalog: Claude's models only when a Claude account is ready.
   */
  async piModels({ fresh = false } = {}) {
    if (!this.installed("pi")) return [];
    const ready = this.store.subscriptions().filter((record) => record.provider === "pi" && record.status === "ready" && PI_SERVICES[record.service] && !this.logins.has(record.id));
    if (!this.catalogs) {
      try { this.catalogs = JSON.parse(readFileSync(this.catalogFile(), "utf8")); } catch { this.catalogs = {}; }
    }
    this.catalogLoads ||= new Map();
    const out = [];
    for (const service of [...new Set(ready.map((record) => record.service))]) {
      const record = ready.find((item) => item.service === service);
      const key = `pi:${service}`;
      const known = this.catalogs[key];
      const other = !known || known.account !== record.id;
      if ((other || fresh || Date.now() - known.at > CATALOG_MS) && !this.catalogLoads.has(key)) {
        const previous = JSON.stringify(known?.models || []);
        const load = this.readCatalog("pi", record).then((models) => {
          if (!models.length) return;
          this.catalogs[key] = { at: Date.now(), account: record.id, models };
          try { writeFileSync(this.catalogFile(), JSON.stringify(this.catalogs), { mode: 0o600 }); } catch {}
          if (JSON.stringify(models) !== previous) this.onCatalogUpdated?.("pi");
        }).catch(() => {}).finally(() => this.catalogLoads.delete(key));
        this.catalogLoads.set(key, load);
      }
      if (other || fresh) await Promise.race([this.catalogLoads.get(key), new Promise((done) => setTimeout(done, CATALOG_WAIT_MS).unref())]);
      out.push(...(this.catalogs[key]?.models || []));
    }
    return out;
  }

  /** Where a Kimi Code account's models answer: the region it signed in to. */
  kimiBase(id) {
    const record = this.store.subscription(id);
    return record?.provider === "kimi" ? kimiEnds(this.kimiHome(record)).baseUrl : "";
  }

  /** One conversation with a CLI over its stdout lines; `onLine` answers the value that ends it. */
  catalogCommand(record, args, { input = "", onLine = null, open = false } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(...this.command(record.provider, args), { env: this.environment(record), cwd: record.resident ? this.store.home : this.directory(record), stdio: ["pipe", "pipe", "ignore"] });
      let output = "", buffer = "", done = false;
      const finish = (error, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        terminate(child);
        error ? reject(error) : resolve(value);
      };
      const timer = setTimeout(() => finish(new Error(`${HARNESSES[record.provider].product}: nessuna lista dei modelli`)), CATALOG_TIMEOUT_MS);
      const write = (line) => { if (!done) child.stdin.write(`${JSON.stringify(line)}\n`); };
      child.stdin.on("error", () => {});
      child.stdout.on("data", (chunk) => {
        if (output.length < 4 * 1024 * 1024) output += chunk;
        if (!onLine) return;
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          let message;
          try { message = JSON.parse(line); } catch { continue; }
          const value = onLine(message, write);
          if (value) return finish(null, value);
        }
      });
      child.on("error", () => finish(new Error(`${HARNESSES[record.provider].product} non disponibile`)));
      child.on("close", (code) => finish(null, onLine ? [] : code === 0 ? output : ""));
      if (input) child.stdin.write(input);
      if (!open) child.stdin.end();
    });
  }

  async readCatalog(provider, record) {
    if (provider === "codex") {
      const output = await this.catalogCommand(record, ["-c", codexCredentialStore(record.resident), "debug", "models"]);
      const data = JSON.parse(output || "{}");
      return (Array.isArray(data) ? data : data.models || [])
        .filter((model) => model.slug && (model.visibility || "list") === "list")
        .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
        .map((model) => ({ name: model.slug, label: String(model.display_name || model.slug), ...codexEfforts(model) }));
    }
    if (provider === "claude") {
      // Claude Code's initialize returns resolvedModel ids and effort levels; claudeEfforts strips aliases and [1m] variants.
      return this.catalogCommand(record, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--tools", ""], {
        input: `${JSON.stringify({ type: "control_request", request_id: "cora-models", request: { subtype: "initialize" } })}\n`,
        open: true,
        onLine: (message) => {
          if (message.type !== "control_response" || message.response?.request_id !== "cora-models") return null;
          return claudeEfforts(message.response.response?.models);
        },
      });
    }
    if (provider === "grok") {
      const output = await this.catalogCommand(record, ["models"]);
      const seen = new Map();
      for (const line of output.replace(/\x1b\[[0-9;]*m/g, "").split("\n")) {
        const name = line.match(/^\s*[*-]\s+([a-z0-9][a-z0-9._:-]*)/i)?.[1];
        if (name && !seen.has(name)) seen.set(name, { name, label: name.split("-").map((part) => `${part[0].toUpperCase()}${part.slice(1)}`).join(" ") });
      }
      // `grok models` refreshes the cache beside the login, where each model says its levels.
      let cached = {};
      try { cached = JSON.parse(readFileSync(join(this.directory(record), "models_cache.json"), "utf8")).models || {}; } catch {}
      return [...seen.values()].map((model) => ({ ...model, ...grokEfforts(cached[model.name]?.info) }));
    }
    if (provider === "muse") {
      // Muse lists its provider's catalog over MSP, the protocol of `muse serve`.
      return this.catalogCommand(record, ["serve"], {
        input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "cora", version: "1" } } })}\n`,
        open: true,
        onLine: (message, write) => {
          if (message.id === 1 && message.result) {
            write({ jsonrpc: "2.0", method: "initialized", params: {} });
            write({ jsonrpc: "2.0", id: 2, method: "model/list", params: {} });
          }
          if (message.id === 1 && message.error) return [];
          if (message.id !== 2) return null;
          return (message.result?.models || []).filter((model) => model.modelId)
            .map((model) => ({ name: model.modelId, label: String(model.displayLabel || model.modelId), ...museEfforts(model) }));
        },
      });
    }
    if (provider === "kimi") return kimiModels(this.kimiHome(record), { fetchImpl: this.fetchImpl || fetch });
    // Mistral's own Vibe catalog, the list the CLI builds its models from: each model with its thinking levels.
    if (provider === "mistral") return mistralModels(this.mistralHome(record), { fetchImpl: this.fetchImpl || fetch });
    if (provider === "qwen") {
      // Qwen Code's ACP session lists the account's models, and for each model the reasoning levels it takes.
      const models = [];
      let options = [];
      let index = 0;
      let sessionId = "";
      const choices = (option) => (option?.options || []).flatMap((choice) => ("value" in choice ? [choice] : choice.options || []));
      const next = (write) => {
        const value = choices(options.find((item) => item.id === "model"))[index]?.value;
        if (!value) return models;
        write({ jsonrpc: "2.0", id: 100 + index, method: "session/set_config_option", params: { sessionId, configId: "model", value } });
        return null;
      };
      const row = (value, configOptions) => {
        const choice = choices(options.find((item) => item.id === "model")).find((item) => item.value === value);
        const name = String(value).replace(/\([^()]*\)$/, "");
        if (/^[\w.:-]{1,100}$/.test(name) && !models.some((model) => model.name === name)) {
          models.push({ name, label: String(choice?.name || name).replace(/\s*\([^()]*\)$/, "") || name, ...qwenEfforts(configOptions.find((item) => item.id === "reasoning_effort")) });
        }
      };
      return this.catalogCommand(record, ["--acp"], {
        input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })}\n`,
        open: true,
        onLine: (message, write) => {
          if (message.method && message.id !== undefined) { write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not supported by Cora" } }); return null; }
          if (message.id === 1) {
            if (message.error) return [];
            write({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: this.directory(record), mcpServers: [] } });
            return null;
          }
          if (message.id === 2) {
            if (message.error || !message.result?.sessionId) return [];
            sessionId = message.result.sessionId;
            options = message.result.configOptions || [];
            return next(write) || null;
          }
          if (typeof message.id === "number" && message.id >= 100) {
            const value = choices(options.find((item) => item.id === "model"))[message.id - 100]?.value;
            if (value && !message.error) row(value, message.result?.configOptions || []);
            index += 1;
            return next(write);
          }
          return null;
        },
      });
    }
    if (provider === "pi") {
      // Pi lists the models its signed-in services can run: a Pi account's, by service.
      const output = await this.catalogCommand(record, ["--list-models"]);
      const models = [];
      for (const line of output.replace(/\x1b\[[0-9;]*m/g, "").split("\n").slice(1)) {
        const [service, name] = line.trim().split(/\s+/);
        if (service === record.service && name && /^[\w.:-]{1,100}$/.test(name)) models.push({ name: `${service}/${name}`, label: name, via: `Pi · ${PI_SERVICES[service].label}`, service });
      }
      return models;
    }
    if (provider === "gemini") {
      const { code, output } = await this.geminiCommand(record, ["models"]);
      if (code !== 0) return [];
      const models = new Map();
      for (const line of output.replace(/\x1b\[[0-9;]*m/g, "").split("\n")) {
        const match = line.match(/^\s*[*·-]?\s*((?:gemini|claude|gpt)-[a-z0-9.-]+)\s+(.+?)\s*$/i);
        if (match) models.set(match[1], { name: match[1], label: match[2] });
      }
      return groupGeminiModels([...models.values()]);
    }
    return [];
  }

  readClaude(record, signal) {
    return new Promise((resolve, reject) => {
      const directory = this.directory(record);
      const child = spawn(this.bins.claude, ["auth", "status", "--json"], { env: this.environment(record), cwd: record.resident ? this.store.home : directory, stdio: ["ignore", "pipe", "ignore"], signal: signal || undefined });
      let output = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("provider timeout")); }, 12000);
      child.stdout.on("data", (chunk) => { if (output.length < 32000) output += chunk; });
      child.on("error", () => { clearTimeout(timer); reject(signal?.reason || new Error("Claude Code non disponibile")); });
      child.on("close", (code) => {
        clearTimeout(timer);
        try {
          const data = JSON.parse(output);
          if (!record.resident && (typeof data.configDirectory !== "string" || resolvePath(data.configDirectory) !== directory)) {
            const error = new Error("Claude Code non conferma il profilo isolato");
            error.code = "ISOLATION_UNAVAILABLE";
            reject(error);
            return;
          }
          resolve(code === 0 && data.loggedIn && data.authMethod === "claude.ai" ? { email: String(data.email || "").slice(0, 254), plan: String(data.subscriptionType || "").slice(0, 80) } : null);
        } catch {
          const error = new Error("Claude Code non conferma il profilo isolato");
          error.code = "ISOLATION_UNAVAILABLE";
          reject(error);
        }
      });
    });
  }

  async check(id) {
    await this.stopping.get(id);
    let record = this.require(id);
    let installation;
    while ((installation = this.harnessInstallation?.(record.provider))) {
      await installation;
      record = this.require(id);
    }
    if (this.logins.has(id)) return this.view(id);
    if (this.busy.has(id) || this.running.has(id)) throw new ValidationError("subscription in uso: attendi la fine del lavoro");
    this.busy.add(id);
    let rpc;
    try {
      let details;
      if (!this.installed(record.provider)) details = null;
      else if (record.provider !== "codex") details = await this.readAccount(record);
      else {
        const directory = this.directory(record);
        rpc = new CodexAccount(this.bins.codex, this.environment(record), record.resident ? this.store.home : directory, undefined, undefined, Boolean(record.resident));
        await rpc.initialize();
        details = await this.readCodex(rpc);
      }
      this.changed(id, { status: details ? "ready" : "disconnected", email: "", plan: "", ...(details || {}) });
    } catch (error) {
      this.changed(id, { status: "error", issue: error.code === "ISOLATION_UNAVAILABLE" ? "isolation" : "" });
    } finally { await rpc?.close(); this.busy.delete(id); }
    const merged = await this.consolidate(id);
    return this.view(merged.get(id) || id);
  }

  async remove(id) {
    let record = this.require(id);
    let installation;
    while ((installation = this.harnessInstallation?.(record.provider))) {
      await installation;
      record = this.require(id);
    }
    if (record.resident) throw new ValidationError("le subscription residenti si gestiscono sul server");
    if (this.busy.has(id) || this.running.has(id)) throw new ValidationError("subscription in uso: attendi la fine del lavoro");
    if (this.store.agents().some((agent) => agent.subscriptionId === id)) throw new ValidationError("subscription usata da un agente");
    this.busy.add(id);
    this.changed(id, { status: "disconnected" });
    try {
      await this.cancel(id);
      const directory = this.directory(record);
      if (LOGOUT[record.provider] && (record.provider !== "gemini" || record.status === "ready")) await new Promise((resolve, reject) => {
        const child = spawn(this.bins[record.provider], LOGOUT[record.provider], { env: subscriptionEnvironment(record.provider, directory), cwd: directory, stdio: "ignore" });
        const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new ValidationError("rimozione non riuscita: riprova")); }, 12000);
        child.on("error", () => { clearTimeout(timer); reject(new ValidationError("rimozione non riuscita: riprova")); });
        child.on("close", (code) => { clearTimeout(timer); if (code === 0) resolve(); else reject(new ValidationError("rimozione non riuscita: riprova")); });
      });
      this.store.deleteSubscription(record.id);
      this.usage?.invalidate(id, { remove: true });
      rmSync(directory, { recursive: true, force: true });
      this.emit({ type: "subscriptions" });
    } finally { this.busy.delete(id); }
  }

  /**
   * One turn on an account. Turns on the same account run side by side, one per
   * thread an agent works in: only a login, a check or a removal waits for them.
   */
  async run(id, provider, signal, execute) {
    await this.stopping.get(id);
    const record = this.require(id || "");
    if (record.provider !== provider || record.status !== "ready" || (record.resident && !this.store.settings.useResidentSubscriptions)) throw new ValidationError("subscription da collegare");
    if (this.closed || this.logins.has(id) || this.busy.has(id)) throw new ValidationError("subscription in aggiornamento, riprova");
    this.running.set(id, (this.running.get(id) || 0) + 1);
    try {
      signal?.throwIfAborted();
      if (provider === "claude" && !await this.readClaude(record, signal)) throw new Error("Claude: not logged in, collega la subscription");
      signal?.throwIfAborted();
      const result = await execute(this.environment(record), Boolean(record.resident));
      if (provider === "qwen" && this.store.value(qwenQuotaKey(id), null)) {
        // A turn went through: the credits are back, whatever the last refusal said.
        this.store.setValue(qwenQuotaKey(id), null);
        void this.usage?.recheck(id).catch(() => {});
      }
      return result;
    } catch (error) {
      if (provider === "qwen" && error.code === "QWEN_QUOTA_EXHAUSTED") {
        this.store.setValue(qwenQuotaKey(id), { ...error.quota, at: new Date().toISOString() });
        error.message = qwenQuotaMessage({ quota: error.quota, language: this.store.settings.language, timezone: this.timezone });
        error.userMessage = error.message;
        void this.usage?.recheck(id).catch(() => {});
      }
      if (provider === "gemini" && error.code === "GEMINI_QUOTA_EXHAUSTED") {
        signal?.throwIfAborted();
        let usage;
        try {
          const { code, output } = await this.geminiCommand(record, this.geminiUsageArgs(), signal);
          if (code === 0) { const data = JSON.parse(output); if (data.status === "SUCCESS") usage = data; }
        } catch {}
        signal?.throwIfAborted();
        error.message = geminiQuotaMessage({ model: error.model, usage, language: this.store.settings.language, timezone: this.timezone });
        error.userMessage = error.message;
      }
      if (AUTH_FAILURE.test(error.message || "")) this.changed(id, { status: "disconnected" });
      if (error.code === "ISOLATION_UNAVAILABLE") this.changed(id, { status: "error", issue: "isolation" });
      throw error;
    } finally {
      const left = (this.running.get(id) || 1) - 1;
      if (left) this.running.set(id, left);
      else { this.running.delete(id); void this.consolidate().catch(() => {}); }
    }
  }

  async close() {
    for (const id of [...this.logins.keys()]) this.finish(id, "disconnected");
    this.closed = true;
    await Promise.all(this.stopping.values());
  }
}
