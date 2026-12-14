import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { processesWithEnv, stopProcesses } from "./process-scan.js";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

/**
 * Where each harness comes from. A CLI that is behind its provider sees fewer models
 * (Codex lists gpt-6.2 only to new clients), so Cora keeps them current by itself:
 * npm packages through whatever installed them, self-updating CLIs through their own
 * command, a git checkout through its own updater, which keeps local edits, and a PyPI
 * tool (Mistral Vibe) through its maker's installer, which upgrades what it installed.
 */
export const HARNESS_SOURCES = {
  claude: { product: "Claude Code", package: "@anthropic-ai/claude-code", nativeUpdate: ["update"] },
  codex: { product: "Codex", package: "@openai/codex", nativeUpdate: ["update"] },
  grok: { product: "Grok Build", package: "@xai-official/grok", nativeUpdate: ["update"] },
  gemini: { product: "Antigravity CLI", selfUpdate: ["update"] },
  muse: { product: "Muse Code", self: true },
  kimi: { product: "Kimi Code", package: "@moonshot-ai/kimi-code" },
  qwen: { product: "Qwen Code", package: "@qwen-code/qwen-code" },
  mistral: { product: "Mistral Vibe", pypi: "mistral-vibe" },
  pi: { product: "Pi", package: "@earendil-works/pi-coding-agent" },
  hermes: { product: "Hermes", git: true },
  deepseek: { product: "DeepSeek Harness", package: "@deepseek-ai/dsh" },
};

/**
 * How a missing harness is installed from the panel: its npm package into Cora's own prefix,
 * or its maker's installer. Muse comes with its own setup.
 */
export const HARNESS_INSTALLERS = {
  ...Object.fromEntries(Object.entries(HARNESS_SOURCES).filter(([, source]) => source.package).map(([provider, source]) => [provider, { package: source.package }])),
  hermes: { script: "https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh", args: ["--non-interactive", "--skip-browser", "--skip-computer-use"] },
  // Google's installer for macOS and Linux: agy goes where the server already looks.
  gemini: { script: "https://antigravity.google/cli/install.sh", args: (prefix) => ["--dir", join(prefix, "bin")] },
  // Mistral's installer: uv (installed first when missing) puts vibe where the server already looks.
  // Run again over a uv or Homebrew install, it upgrades it.
  mistral: { script: "https://mistral.ai/vibe/install.sh", args: [], env: (prefix) => ({ UV_INSTALL_DIR: join(prefix, "bin"), UV_TOOL_BIN_DIR: join(prefix, "bin") }) },
};

const lastLine = (text) => String(text || "").trim().split("\n").map((line) => line.trim()).filter(Boolean).pop() || "";

const CHECK_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;
const FIRST_MS = 2 * 60 * 1000;
const VERSION = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/;

export function parseVersion(text) {
  return VERSION.exec(String(text || ""))?.[0] || "";
}

const UPDATE_REQUIRED_VERSION = /(?:does not support this model[^.\n]*version\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\s+or\s+(?:newer|later|higher|above)\s+is\s+required|version\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\s+or\s+(?:newer|later|higher|above)\s+is\s+required|requires?\s+(?:[\w\s-]{0,30}?\s+)?version\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)(?:\s+or\s+(?:newer|later|higher|\+))?|minimum\s+(?:supported\s+)?(?:cli\s+|client\s+)?version(?:\s+is)?\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)|upgrade\s+to\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?))/i;
const UPDATE_REQUIRED_PHRASE = /(?:run\s+['"`]?(?:claude|codex|grok|agy|hermes|vibe|kimi|qwen|pi|dsh)\s+update['"`]?|(?:claude\s+code|codex(?:\s+cli)?|grok(?:\s+build|\s+cli)?|antigravity(?:\s+cli)?|kimi\s+code|qwen\s+code|mistral\s+vibe|hermes|deepseek(?:\s+harness)?|cli|client\s+version)\s+(?:v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?\s+)?(?:is\s+)?(?:outdated|too\s+old|no\s+longer\s+supported|unsupported(?:\s+version)?)|please\s+(?:update|upgrade)\s+(?:your\s+)?(?:claude(?:\s+code)?|codex|grok|antigravity|agy|kimi|qwen|mistral|vibe|pi|hermes|deepseek)(?:\s+cli)?)/i;
const PROVIDER_PREFIX = /^\s*(claude|codex|grok|gemini|muse|kimi|qwen|mistral|pi|hermes|deepseek)\s*:/i;
const PROVIDER_PATTERNS = [
  ["claude", /\bclaude\s+(?:code|update|cli)\b/i],
  ["codex", /\bcodex\b/i],
  ["grok", /\bgrok\b/i],
  ["gemini", /\b(?:antigravity|agy)\b/i],
  ["muse", /\bmuse\s+code\b/i],
  ["kimi", /\bkimi\b/i],
  ["qwen", /\bqwen\b/i],
  ["mistral", /\b(?:mistral\s+vibe|vibe)\b/i],
  ["hermes", /\bhermes\b/i],
  ["deepseek", /\b(?:deepseek|dsh)\b/i],
];

/** Recognizes CLI/API errors caused by an outdated harness and identifies which harness must be updated. */
export function detectHarnessUpdateError(error, { providerHint = "" } = {}) {
  const raw = String(typeof error === "string" ? error : error?.message || "").trim();
  if (!raw) return null;
  const versionMatch = UPDATE_REQUIRED_VERSION.exec(raw);
  const phraseMatch = UPDATE_REQUIRED_PHRASE.exec(raw);
  if (!versionMatch && !phraseMatch) return null;

  let provider = PROVIDER_PREFIX.exec(raw)?.[1]?.toLowerCase() || "";
  if (!provider) {
    for (const [candidate, pattern] of PROVIDER_PATTERNS) {
      if (pattern.test(raw)) { provider = candidate; break; }
    }
  }
  if (!provider && providerHint && HARNESS_SOURCES[providerHint]) provider = providerHint;
  if (!provider || !HARNESS_SOURCES[provider]) return null;

  const requiredVersion = (versionMatch?.slice(1).find(Boolean)) || "";
  const currentMatch = /(?:claude\s+code|codex(?:\s+cli)?|grok(?:\s+build|\s+cli)?|antigravity(?:\s+cli)?|kimi\s+code|qwen\s+code|mistral\s+vibe|hermes|deepseek(?:\s+harness)?|version)\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/i.exec(raw);
  const currentVersion = currentMatch?.[1] && currentMatch[1] !== requiredVersion ? currentMatch[1] : "";

  return {
    provider,
    product: HARNESS_SOURCES[provider].product,
    currentVersion,
    requiredVersion,
  };
}

/** Human-readable chat explanation for an outdated-harness error (panel card or external chat). */
export function formatHarnessUpdateMessage(info, { language = "it", inPanel = true } = {}) {
  const product = info?.product || HARNESS_SOURCES[info?.provider]?.product || "l'harness";
  const required = info?.requiredVersion || "";
  if (language === "en") {
    const base = required
      ? `To reply with this model, ${product} needs an update (version ${required} or newer).`
      : `To reply with this model, ${product} needs an update.`;
    return inPanel ? base : `${base} Open Settings → Harness in Cora to update it.`;
  }
  const base = required
    ? `Per rispondere con questo modello serve aggiornare ${product} (versione ${required} o successiva).`
    : `Per rispondere con questo modello serve aggiornare ${product}.`;
  return inPanel ? base : `${base} Apri Impostazioni → Harness in Cora per aggiornarlo.`;
}

/** -1, 0 or 1. A prerelease sorts before its release; parts are compared as numbers where they are numbers. */
export function compareVersions(a, b) {
  const split = (value) => {
    const [core, pre = ""] = String(value).split("-", 2);
    return { core: core.split(".").map(Number), pre: pre ? pre.split(".") : [] };
  };
  const left = split(a), right = split(b);
  for (let index = 0; index < 3; index += 1) {
    const diff = (left.core[index] || 0) - (right.core[index] || 0);
    if (diff) return Math.sign(diff);
  }
  if (!left.pre.length || !right.pre.length) return left.pre.length === right.pre.length ? 0 : left.pre.length ? -1 : 1;
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    const x = left.pre[index], y = right.pre[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = Number(x), ny = Number(y);
    const diff = Number.isFinite(nx) && Number.isFinite(ny) ? nx - ny : x.localeCompare(y);
    if (diff) return Math.sign(diff);
  }
  return 0;
}

function which(bin, path) {
  if (!bin) return "";
  if (bin.includes("/")) return existsSync(bin) ? bin : "";
  for (const dir of String(path || "").split(":")) {
    if (dir && existsSync(join(dir, bin))) return join(dir, bin);
  }
  return "";
}

function real(file) {
  try { return realpathSync(file); } catch { return file; }
}

function head(file) {
  try {
    const text = readFileSync(file).subarray(0, 4096);
    return text.includes(0) ? "" : text.toString("utf8");
  } catch { return ""; }
}

export class HarnessUpdates {
  /**
   * `bins` maps a harness to the command Cora runs it with; `busy(provider)` says whether a turn
   * is using it now; `interrupt(provider)` stops the turns running on it, which start again once
   * the new version is in place; `homes` maps a harness to the home prefix of the processes Cora
   * runs it with, which are stopped before it is rewritten; `changed(provider)` is told after a
   * new version is in place, so the model catalogs are read again with it.
   */
  constructor({ store, bins, busy = () => false, interrupt = () => 0, homes = {}, changed = () => {}, emit = () => {}, fetchImpl = fetch, registry = "https://registry.npmjs.org", pypi = "https://pypi.org/pypi", env = process.env, grokHome = "", checkMs = CHECK_MS, retryMs = RETRY_MS, commandTimeoutMs = 10 * 60 * 1000, stopMs = 30000, procRoot = "/proc" }) {
    this.store = store;
    this.bins = bins;
    this.busy = busy;
    this.interruptTurns = interrupt;
    this.homes = homes;
    this.stopMs = stopMs;
    this.procRoot = procRoot;
    this.changed = changed;
    this.emit = emit;
    this.fetchImpl = fetchImpl;
    this.registry = registry.replace(/\/$/, "");
    this.pypi = pypi.replace(/\/$/, "");
    this.env = env;
    this.grokHome = grokHome || env.GROK_HOME || join(homedir(), ".grok");
    this.checkMs = checkMs;
    this.retryMs = retryMs;
    this.commandTimeoutMs = commandTimeoutMs;
    this.states = { ...(store.value("harnessVersions", {}) || {}) };
    this.timer = null;
    for (const [provider, state] of Object.entries(this.states)) {
      if (state.state === "updating") state.state = "unknown";
      if (state.state === "installing") state.state = "missing";
      if (state.method === "manual" && (HARNESS_SOURCES[provider]?.nativeUpdate || /\/(?:Caskroom|Cellar)\//.test(real(state.path || "")))) {
        state.auto = true;
        if (/installato a mano/i.test(state.error || "")) state.error = "";
      }
    }
    this.running = null;
    this.progress = null;
    this.installations = new Map();
    this.installing = new Map();
    this.updating = new Map();
    // Where the panel installs a missing harness: the Mac app's own folder, or ~/.local here.
    this.prefix = env.CORA_HARNESS_PREFIX || join(env.HOME || homedir(), ".local");
    this.npmCli = env.CORA_NPM_CLI || "";
    const installBin = join(this.prefix, "bin");
    if (!String(env.PATH || "").split(":").includes(installBin)) env.PATH = [env.PATH, installBin].filter(Boolean).join(":");
  }

  installable(provider) {
    return Boolean(HARNESS_INSTALLERS[provider]);
  }

  emitStatus() {
    this.emit({ type: "harness-versions", harnesses: this.status(), progress: this.progress });
  }

  /** Installs a missing harness once, however many times it is asked while it runs. */
  install(provider) {
    if (!this.installable(provider)) return Promise.reject(new Error("questo harness non si installa dal pannello"));
    if (this.installing.has(provider)) return this.installing.get(provider);
    const job = this.installOne(provider).finally(() => this.installing.delete(provider));
    this.installing.set(provider, job);
    return job;
  }

  async installOne(provider) {
    if (which(this.bins[provider], this.env.PATH)) return this.checkOne(provider, { update: false });
    const recipe = HARNESS_INSTALLERS[provider];
    this.set(provider, { state: "installing", error: "" });
    this.emitStatus();
    let result;
    try {
      result = recipe.package ? await this.npmInstall(recipe.package) : await this.scriptInstall(provider, recipe);
    } catch (error) {
      result = { code: -1, output: error.message };
    }
    if (!which(this.bins[provider], this.env.PATH)) {
      const detail = result.code !== 0
        ? (/ENOENT/.test(result.output) && recipe.package ? "npm non è installato sul server" : lastLine(result.output) || "uscito con codice " + result.code)
        : "installato, ma il comando non è nel PATH del server";
      this.set(provider, { state: "missing", version: "", error: ("installazione non riuscita: " + detail).slice(0, 300) });
      this.emitStatus();
      return this.states[provider];
    }
    try {
      await this.checkOne(provider, { update: false });
    } catch (error) {
      this.set(provider, { state: "unknown", error: error.message });
    }
    this.set(provider, { installedAt: new Date().toISOString() });
    await this.changed(provider);
    this.emitStatus();
    return this.states[provider];
  }

  npmInstall(pkg) {
    mkdirSync(this.prefix, { recursive: true });
    const args = ["install", "--global", "--prefix", this.prefix, "--no-audit", "--no-fund", `${pkg}@latest`];
    const [command, before] = this.npmCli ? [process.execPath, [this.npmCli]] : ["npm", []];
    return this.run(command, [...before, ...args], { timeoutMs: this.commandTimeoutMs, env: { npm_config_update_notifier: "false" } });
  }

  async scriptInstall(provider, recipe, { prefix = this.prefix } = {}) {
    const response = await this.fetchImpl(recipe.script);
    if (!response.ok) return { code: -1, output: `installer non scaricato: HTTP ${response.status}` };
    const dir = mkdtempSync(join(tmpdir(), `cora-install-${provider}-`));
    const file = join(dir, "install.sh");
    writeFileSync(file, await response.text(), { mode: 0o700 });
    try {
      const args = typeof recipe.args === "function" ? recipe.args(prefix) : recipe.args;
      const env = typeof recipe.env === "function" ? recipe.env(prefix) : recipe.env || {};
      return await this.run("/bin/bash", [file, ...args], { timeoutMs: this.commandTimeoutMs, env: { TERM: "dumb", ...env } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  enabled() {
    return this.store.settings.harnessAutoUpdate !== false;
  }

  status() {
    // Where a CLI lives on the server stays on the server.
    return Object.keys(HARNESS_SOURCES).map((provider) => {
      const { path: _path, ...state } = this.states[provider] || { state: "unknown" };
      return { provider, product: HARNESS_SOURCES[provider].product, installable: this.installable(provider), ...state };
    });
  }

  publishProgress(values) {
    this.progress = { ...this.progress, ...values };
    this.emit({ type: "harness-versions", harnesses: this.status(), progress: this.progress });
  }

  phase(provider, phase) {
    if (this.progress?.provider === provider) this.publishProgress({ phase });
  }

  installation(provider) {
    return this.installations.get(provider);
  }

  /** One harness's version, for the selectors: empty when it was never read. */
  version(provider) {
    return this.states[provider]?.version || "";
  }

  start({ firstMs = FIRST_MS } = {}) {
    this.stop();
    const tick = async (delay) => {
      this.timer = setTimeout(async () => {
        let deferred = false;
        try { deferred = (await this.checkAll({ update: this.enabled() })).some((item) => item.state === "deferred"); } catch {}
        if (this.timer) tick(deferred ? this.retryMs : this.checkMs);
      }, delay);
      this.timer.unref?.();
    };
    tick(firstMs);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  run(command, args, { timeoutMs = 20000, env = {} } = {}) {
    return new Promise((resolve) => {
      let output = "";
      let child;
      try {
        child = spawn(command, args, { env: { ...this.env, ...env, NO_COLOR: "1", CI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        resolve({ code: -1, output: error.message });
        return;
      }
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      const keep = (chunk) => { if (output.length < 64000) output += chunk; };
      child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      child.on("error", (error) => { clearTimeout(timer); resolve({ code: -1, output: error.message }); });
      child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, output: output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "") }); });
    });
  }

  pypiMetadataVersion(pkg, path) {
    const target = real(path);
    const venv = dirname(dirname(target));
    const lib = join(venv, "lib");
    const expected = pkg.toLowerCase().replace(/[-_.]+/g, "_");
    let pythons;
    try { pythons = readdirSync(lib).filter((name) => name.startsWith("python")); } catch { return ""; }
    for (const py of pythons) {
      const site = join(lib, py, "site-packages");
      let entries;
      try { entries = readdirSync(site); } catch { continue; }
      for (const entry of entries) {
        if (!entry.toLowerCase().endsWith(".dist-info")) continue;
        const pkgName = entry.slice(0, -".dist-info".length).split("-")[0].toLowerCase().replace(/[-_.]+/g, "_");
        if (pkgName !== expected) continue;
        try {
          const meta = readFileSync(join(site, entry, "METADATA"), "utf8");
          const line = /^Version:\s*(.+)$/mi.exec(meta)?.[1];
          const found = parseVersion(line);
          if (found) return found;
        } catch {}
      }
    }
    return "";
  }

  async readVersion(provider, path) {
    const { code, output } = await this.run(path, ["--version"]);
    if (code === 0) {
      const version = parseVersion(output);
      // A checkout keeps its release number between releases: the upstream commit says where it stands.
      const commit = HARNESS_SOURCES[provider]?.git && /upstream\s+([0-9a-f]{7,})/i.exec(output)?.[1];
      if (version) return commit ? `${version} · ${commit.slice(0, 8)}` : version;
    }
    const source = HARNESS_SOURCES[provider];
    if (source?.pypi) return this.pypiMetadataVersion(source.pypi, path);
    return "";
  }

  /** How a CLI was installed, which decides how it is brought up to date. */
  async method(provider, path) {
    const source = HARNESS_SOURCES[provider];
    if (source.self) return { kind: "self" };
    if (source.git) return { kind: "git" };
    if (source.selfUpdate) return { kind: "command", args: source.selfUpdate };
    if (source.pypi) {
      // The maker's installer upgrades what uv or Homebrew installed; a pip or pipx copy is the owner's.
      const target = real(path);
      const name = source.pypi.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`/uv/tools/${name}/|/Cellar/${name}/`).test(target) ? { kind: "installer" } : { kind: "manual" };
    }
    const text = head(path);
    const wrapped = /\bmise\s+(?:x|exec)\s+(?:--\s+)?["']?([^"'\s]+)["']?\s+--/.exec(text)?.[1];
    if (wrapped) return { kind: "mise", tool: wrapped };
    const target = real(path);
    if (/\/mise\/(shims|installs)\//.test(path) || /\/mise\/installs\//.test(target) || /\/mise$/.test(target)) {
      const tool = await this.miseTool(path);
      if (tool) return { kind: "mise", tool };
    }
    const name = source.package.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const global = new RegExp(`^(.*)/lib/node_modules/${name}/`).exec(target);
    if (global) return { kind: "npm", prefix: global[1], global: true };
    const local = new RegExp(`^(.*)/node_modules/${name}/`).exec(target);
    if (local) return { kind: "npm", prefix: local[1], global: false };
    const cask = /^(.*)\/Caskroom\/([^/]+)\//.exec(target);
    if (cask) return { kind: "brew", cask: true, formula: cask[2], prefix: cask[1] };
    const cellar = /^(.*)\/Cellar\/([^/]+)\//.exec(target);
    if (cellar) return { kind: "brew", cask: false, formula: cellar[2], prefix: cellar[1] };
    if (source.nativeUpdate) return { kind: "command", args: source.nativeUpdate };
    return { kind: "manual" };
  }

  async miseTool(path) {
    const name = path.split("/").pop();
    const located = await this.run("mise", ["which", name]);
    const resolved = located.code === 0 ? real(located.output.trim()) : real(path);
    const listed = await this.run("mise", ["ls", "--current", "--json"]);
    if (listed.code !== 0) return "";
    try {
      for (const [tool, versions] of Object.entries(JSON.parse(listed.output))) {
        for (const version of versions || []) {
          const root = version.install_path && real(version.install_path);
          if (root && resolved.startsWith(`${root}/`)) return tool;
        }
      }
    } catch {}
    return "";
  }

  async latest(provider) {
    const source = HARNESS_SOURCES[provider];
    if (source.pypi) {
      const response = await this.fetchImpl(`${this.pypi}/${source.pypi}/json`, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`PyPI risponde ${response.status}`);
      return parseVersion((await response.json())?.info?.version);
    }
    if (!source.package) return "";
    const response = await this.fetchImpl(`${this.registry}/${source.package.replace("/", "%2f")}/latest`, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`npm risponde ${response.status}`);
    return parseVersion((await response.json()).version);
  }

  async update(provider, method, latest) {
    const source = HARNESS_SOURCES[provider];
    const timeoutMs = this.commandTimeoutMs;
    if (method.kind === "mise") return this.run("mise", ["upgrade", method.tool], { timeoutMs, env: { MISE_MINIMUM_RELEASE_AGE: "0", MISE_YES: "1" } });
    if (method.kind === "npm") {
      const args = ["install", ...(method.global ? ["-g"] : []), "--prefix", method.prefix, `${source.package}@${latest}`];
      const [command, before] = this.npmCli ? [process.execPath, [this.npmCli]] : ["npm", []];
      return this.run(command, [...before, ...args], { timeoutMs, env: { npm_config_update_notifier: "false" } });
    }
    if (method.kind === "brew") {
      const sibling = method.prefix ? join(method.prefix, "bin", "brew") : "";
      const brew = (sibling && existsSync(sibling) ? sibling : "") || which("brew", this.env.PATH) || "brew";
      const args = method.cask ? ["upgrade", "--cask", method.formula] : ["upgrade", method.formula];
      return this.run(brew, args, { timeoutMs, env: { HOMEBREW_NO_ENV_HINTS: "1" } });
    }
    if (method.kind === "command") return this.run(this.states[provider]?.path || this.bins[provider], method.args || source.selfUpdate || source.nativeUpdate, { timeoutMs });
    if (method.kind === "installer") {
      const existing = this.states[provider]?.path;
      const prefix = existing && dirname(existing).endsWith("/bin") ? dirname(dirname(existing)) : this.prefix;
      return this.scriptInstall(provider, HARNESS_INSTALLERS[provider], { prefix });
    }
    return { code: -1, output: "nessun modo noto per aggiornarlo" };
  }

  /**
   * Grok's npm launcher runs the binary it once copied to ~/.grok/bin and only copies a new one
   * when that link is missing: after an upgrade the link is dropped so the next start relinks.
   */
  relinkGrok(previous) {
    const link = join(this.grokHome, "bin", "grok");
    try {
      if (lstatSync(link).isSymbolicLink() && real(link).endsWith(`grok-${previous}`)) unlinkSync(link);
    } catch {}
  }

  /**
   * Holds a harness for an install in place: new turns wait from here on. With `interrupt` (the
   * panel's button) the turns running on it are stopped instead of waited for, since a busy harness
   * may never be idle; without it a busy harness is left alone. The processes Cora left running
   * from it are stopped too, so nothing keeps the old code loaded. Answers the release, or null.
   */
  async hold(provider, { interrupt = false } = {}) {
    let release;
    this.installations.set(provider, new Promise((resolve) => { release = resolve; }));
    const free = () => {
      this.installations.delete(provider);
      release();
    };
    if (this.busy(provider)) {
      if (!interrupt) { free(); return null; }
      this.phase(provider, "stopping");
      this.interruptTurns(provider);
      const deadline = Date.now() + this.stopMs;
      while (this.busy(provider) && Date.now() < deadline) await wait(200, undefined, { ref: false });
      if (this.busy(provider)) { free(); return null; }
    }
    await this.stopProcesses(provider);
    return free;
  }

  /** The processes run with this harness's home that are still alive (Linux, same user). */
  leftovers(provider) {
    const home = this.homes[provider];
    if (!home) return [];
    return processesWithEnv("HERMES_HOME", (value) => value === home || value.startsWith(`${home}-`) || value.startsWith(`${home}/`), { procRoot: this.procRoot });
  }

  async stopProcesses(provider) {
    return stopProcesses(this.leftovers(provider));
  }

  set(provider, values) {
    this.states[provider] = { ...(this.states[provider] || {}), ...values };
    this.store.setValue("harnessVersions", this.states);
  }

  /** Where a git checkout stands against its upstream, as `<cli> update --check` tells it. */
  async checkoutStatus(path) {
    const { code, output } = await this.run(path, ["update", "--check"], { timeoutMs: 120000 });
    const available = code === 0 && /update available/i.test(output);
    const behind = /(\d+)\s+commits?\s+behind/i.exec(output)?.[1];
    return {
      code, available,
      state: available ? "outdated" : code === 0 ? "current" : "unknown",
      latest: available ? (behind ? `+${behind} commit` : "nuova") : "",
      error: code === 0 ? "" : output.trim().split("\n").pop()?.slice(0, 200) || "",
    };
  }

  /**
   * A git checkout (Hermes) is brought up to date by its own updater: `update --yes` parks local
   * edits, pulls, reinstalls its dependencies and puts the edits back. The turns using it wait, as
   * for any install in place, and the result is checked against the upstream again.
   */
  async updateCheckout(provider, path, version, { update, interrupt }) {
    const found = await this.checkoutStatus(path);
    this.set(provider, { state: found.state, latest: found.latest, error: found.error });
    if (!found.available || !update) return this.states[provider];
    const release = await this.hold(provider, { interrupt });
    if (!release) {
      this.set(provider, { state: "deferred", error: "" });
      return this.states[provider];
    }
    try {
      this.set(provider, { state: "updating", error: "" });
      this.phase(provider, "installing");
      const result = await this.run(path, ["update", "--yes"], { timeoutMs: this.commandTimeoutMs });
      this.phase(provider, "restarting");
      const started = await this.readVersion(provider, path);
      this.phase(provider, "verifying");
      const after = await this.checkoutStatus(path);
      const now = started && await this.readVersion(provider, path);
      if (result.code !== 0 || !now || after.code !== 0 || after.available) {
        const detail = result.code !== 0
          ? result.output.trim().split("\n").filter(Boolean).pop() || "uscito con codice " + result.code
          : !now ? "il nuovo eseguibile non risponde"
            : after.available ? `ancora indietro (${after.latest})` : after.error || "verifica non riuscita";
        this.set(provider, { state: "failed", version: now || version, latest: after.latest || found.latest, error: detail.slice(0, 300) });
        return this.states[provider];
      }
      this.set(provider, { version: now });
      await this.changed(provider);
      const verifiedAt = new Date().toISOString();
      this.set(provider, { state: "current", latest: "", error: "", checkedAt: verifiedAt, previous: version, updatedAt: verifiedAt, verifiedVersion: now });
      return this.states[provider];
    } finally {
      release();
    }
  }

  async checkOne(provider, { update = true, interrupt = false } = {}) {
    const source = HARNESS_SOURCES[provider];
    const path = which(this.bins[provider], this.env.PATH);
    const checkedAt = new Date().toISOString();
    if (!path) {
      this.set(provider, { state: "missing", auto: false, version: "", latest: "", method: "", path: "", error: "", checkedAt });
      return this.states[provider];
    }
    const version = await this.readVersion(provider, path);
    const method = await this.method(provider, path);
    this.set(provider, { path, version, method: method.kind, checkedAt, auto: ["mise", "npm", "brew", "command", "git", "installer"].includes(method.kind) });
    if (method.kind === "self") {
      this.set(provider, { state: "self", latest: "", error: "" });
      return this.states[provider];
    }
    if (method.kind === "git") return this.updateCheckout(provider, path, version, { update, interrupt });
    let latest = "";
    const versioned = Boolean(source.package || source.pypi);
    if (versioned) {
      try { latest = await this.latest(provider); } catch (error) {
        this.set(provider, { state: "unknown", latest: "", error: `ultima versione non letta: ${error.message}` });
        return this.states[provider];
      }
      if (!version || !latest || compareVersions(version, latest) >= 0) {
        this.set(provider, { state: version && latest ? "current" : "unknown", latest, error: !version ? "versione non letta" : !latest ? "ultima versione non letta" : "" });
        return this.states[provider];
      }
      this.set(provider, { state: "outdated", latest, error: "" });
    }
    if (!update || method.kind === "manual") {
      if (method.kind === "manual" && latest) this.set(provider, { error: "installato a mano: aggiornalo su questa macchina" });
      if (!versioned) this.set(provider, { state: "unknown", latest: "" });
      return this.states[provider];
    }
    // A versioned install (mise) leaves the running turns on their own copy; anything rewritten in place holds them.
    const release = method.kind === "mise" ? () => {} : await this.hold(provider, { interrupt });
    if (!release) {
      this.set(provider, { state: "deferred", error: "" });
      return this.states[provider];
    }
    try {
      this.set(provider, { state: "updating", error: "" });
      this.phase(provider, "installing");
      const result = await this.update(provider, method, latest);
      this.phase(provider, "restarting");
      if (provider === "grok" && (method.kind === "npm" || method.kind === "mise")) this.relinkGrok(version);
      // Agents start a fresh CLI for each turn. Launch the installed executable through the
      // same path before releasing any waiting turns, then check it in a second fresh process.
      const started = await this.readVersion(provider, path);
      this.phase(provider, "verifying");
      const now = started && await this.readVersion(provider, path);
      const advanced = now && (!version || compareVersions(now, version) > 0);
      const verified = now && now === started && (!latest || compareVersions(now, latest) >= 0);
      const channelLag = !verified && result.code === 0 && now && now === started && advanced && ["brew", "command"].includes(method.kind);
      const noChange = !versioned && result.code === 0 && now === version;
      if (channelLag) {
        const verifiedAt = new Date().toISOString();
        this.set(provider, { version: now, previous: version, updatedAt: verifiedAt, checkedAt: verifiedAt, state: "outdated", error: "" });
        await this.changed(provider);
        return this.states[provider];
      }
      if (!verified || (!advanced && !noChange)) {
        const detail = result.code !== 0
          ? result.output.trim().split("\n").filter(Boolean).pop() || "uscito con codice " + result.code
          : "verifica della versione non riuscita (" + (now || started || "versione non leggibile") + ")";
        this.set(provider, { state: "failed", version: now || version, error: detail.slice(0, 300) });
        return this.states[provider];
      }
      if (advanced) {
        this.set(provider, { version: now });
        await this.changed(provider);
      }
      const verifiedAt = new Date().toISOString();
      this.set(provider, {
        state: "current", error: "", checkedAt: verifiedAt,
        ...(advanced ? { previous: version, updatedAt: verifiedAt, verifiedVersion: now } : {}),
      });
      return this.states[provider];
    } finally {
      release();
    }
  }

  async checkBatch({ update, waitForTurns }) {
    const providers = Object.keys(HARNESS_SOURCES);
    const deferred = [];
    let done = 0;
    const check = async (provider) => {
      if (this.installing.has(provider) || this.updating.has(provider)) return this.states[provider];
      this.publishProgress({ active: true, provider, phase: "checking", done, total: providers.length });
      try {
        return await this.checkOne(provider, { update, interrupt: waitForTurns });
      } catch (error) {
        this.set(provider, { state: this.states[provider]?.state === "updating" ? "failed" : "unknown", error: error.message });
        return this.states[provider];
      }
    };
    for (const provider of providers) {
      const item = await check(provider);
      if (waitForTurns && item.state === "deferred") deferred.push(provider);
      else done++;
    }
    const deadline = Date.now() + 120000;
    for (const provider of deferred) {
      this.publishProgress({ provider, phase: "waiting", done });
      while (this.busy(provider) && Date.now() < deadline) await wait(1000, undefined, { ref: false });
      if (!this.busy(provider)) await check(provider);
      done++;
    }
    return providers.map((provider) => ({ provider, ...this.states[provider] }));
  }

  /** Checks and updates one harness, sharing live progress events and deduplicating clicks. */
  updateOne(provider, { waitForTurns = true } = {}) {
    if (!HARNESS_SOURCES[provider]) return Promise.reject(new Error("harness sconosciuto"));
    if (this.updating.has(provider)) return this.updating.get(provider);
    if (this.installing.has(provider)) return this.installing.get(provider);
    const run = async () => {
      if (this.running) await this.running.catch(() => {});
      this.publishProgress({ active: true, provider, phase: "checking", done: 0, total: 1 });
      try {
        let item = await this.checkOne(provider, { update: true, interrupt: waitForTurns });
        if (waitForTurns && item.state === "deferred") {
          const deadline = Date.now() + 120000;
          this.publishProgress({ provider, phase: "waiting", done: 0, total: 1 });
          while (this.busy(provider) && Date.now() < deadline) await wait(1000, undefined, { ref: false });
          if (!this.busy(provider)) item = await this.checkOne(provider, { update: true, interrupt: waitForTurns });
        }
        return item;
      } catch (error) {
        this.set(provider, { state: this.states[provider]?.state === "updating" ? "failed" : "unknown", error: error.message });
        return this.states[provider];
      } finally {
        this.updating.delete(provider);
        this.publishProgress({ active: Boolean(this.running || this.updating.size), provider: "", phase: "", done: 1, total: 1 });
      }
    };
    const job = run();
    this.updating.set(provider, job);
    return job;
  }

  /** Join a compatible check. A manual update following a read-only check still installs. */
  checkAll({ update = this.enabled(), waitForTurns = false } = {}) {
    if (this.queued) return this.queued;
    if (this.running) {
      if ((!update || this.runningUpdate) && (!waitForTurns || this.runningWait)) return this.running;
      const next = () => {
        this.queued = null;
        return this.checkAll({ update, waitForTurns });
      };
      this.queued = this.running.then(next, next);
      return this.queued;
    }
    this.runningUpdate = update;
    this.runningWait = waitForTurns;
    this.running = this.checkBatch({ update, waitForTurns }).finally(() => {
      this.running = null;
      this.publishProgress({ active: Boolean(this.queued), provider: "", phase: "", done: this.progress.total });
    });
    return this.running;
  }
}
