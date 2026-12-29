import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { CUSTOM_AUTH_HEADERS, CUSTOM_ENDPOINT_ID, defaultAuthHeader, normalizeBaseUrl } from "./custom-endpoints.js";
import { keyHint } from "./key-hint.js";
import { ValidationError } from "./store.js";

// The commands doc-hook lets through to publish_guard: only these could post a comment.
const PUBLISHING = /gh\s+(?:issue|pr)\s+(?:comment|create|edit|review)|gh\s+api[^|;&]*comment|grog(?:\/index\.js)?\s+(?:answer|create|update)/;
// Shorter than this, doc's reply_check passes a text without reading it.
const SHORTEST_REPLY = 40;
const BODY_LIMIT = 256 * 1024;
// A day of decisions fits many times over in the end of the log, which only grows.
const LOG_TAIL = 1024 * 1024;
const DOC_BACKEND_AAD = "cora.doc.backend.v1";

export const DOC_BACKEND_MODES = ["typesafe", "custom_endpoint", "custom"];
export const DEFAULT_TYPESAFE_MODEL = "jev-1.13.0";

function sealValue(key, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(DOC_BACKEND_AAD));
  const data = Buffer.concat([cipher.update(Buffer.from(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

function unsealValue(key, sealed) {
  const raw = Buffer.from(String(sealed), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(DOC_BACKEND_AAD));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

/** Derive a System One endpoint URL from a base URL (e.g. `.../v1` → `.../v1/systemone`). */
export function systemOneUrl(baseUrl) {
  const clean = normalizeBaseUrl(baseUrl);
  if (/\/systemone$/i.test(clean)) return clean;
  if (/\/v\d+$/i.test(clean)) return `${clean}/systemone`;
  return `${clean}/v1/systemone`;
}

function cleanModel(value, { required = false } = {}) {
  const text = String(value ?? "").trim();
  if (!text) {
    if (required) throw new ValidationError("indica l'ID del modello System One");
    return "";
  }
  if (text.length > 140 || /[\s\r\n\x00]/.test(text)) {
    throw new ValidationError("ID modello System One non valido");
  }
  return text;
}

function cleanApiKey(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  if (text.length > 2048 || /[\r\n\x00]/.test(text)) throw new ValidationError("chiave API non valida");
  return text;
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return ""; }
}

/**
 * Where doc is on this machine: the folder holding the `doc` Python package.
 * `CORA_DOC_DIR` names it (`off` turns the checks off); otherwise the `doc` CLI on
 * PATH, or where Fluxkit and a plain clone put it.
 */
export function findDoc(configured = "") {
  if (configured === "off") return "";
  const onPath = String(process.env.PATH || "").split(delimiter).filter(Boolean).map((dir) => join(dir, "doc")).find((bin) => existsSync(bin));
  let fromPath = "";
  try { if (onPath) fromPath = dirname(dirname(realpathSync(onPath))); } catch {}
  return [configured, fromPath, join(homedir(), ".fluxkit", "src", "doc"), join(homedir(), "doc")]
    .find((root) => root && existsSync(join(root, "doc", "reply_check.py")) && existsSync(join(root, "doc", "publish_guard.py"))) || "";
}

/** The file a publishing command posts, when it posts one: its text lives in the agent's computer, not here. */
export function bodyFile(command) {
  const field = /\bbody=@(['"]?)([^\s'"]+)\1/.exec(command);
  if (field) return field[2];
  const flag = /(?:^|\s)(?:--body-file|--description-file|-F)(?:=|\s+)(['"]?)([^\s'"]+)\1/.exec(command);
  if (flag) return flag[2] === "-" ? "" : flag[2];
  return /grog(?:\/index\.js)?\s+answer\s+\S+\s+(['"]?)([^\s'"]+)\1/.exec(command)?.[2] || "";
}

/**
 * doc's checks on what Cora's agents publish and say: the same Python modules the
 * owner's coding agents run as hooks, called by the Cora harness so they hold for
 * every model. Uses TypeSafe Cloud by default or any System One compatible server
 * (an existing custom endpoint such as oMLX, or a direct System One URL). Without
 * a configured System One backend only doc's exact rules apply. Without doc nothing
 * is checked, and a check that fails or runs out of time lets the action through.
 */
export class Doc {
  constructor({ root = "", key = "", python = "python3", usageLog = "", rulesFile = "", timeoutMs = 25000, store = null, customEndpoints = null, sealKey = "", envBackend = null } = {}) {
    this.root = root;
    this.key = key;
    this.python = python;
    this.usageLog = usageLog;
    this.rulesFile = rulesFile;
    this.timeoutMs = timeoutMs;
    this.store = store;
    this.customEndpoints = customEndpoints;
    this.sealKey = sealKey ? Buffer.from(hkdfSync("sha256", Buffer.from(String(sealKey)), Buffer.alloc(0), Buffer.from("cora doc backend v1"), 32)) : null;
    this.envBackend = envBackend && typeof envBackend === "object" ? envBackend : null;
    this.rules = { off: [], add: [] };
    try {
      const saved = JSON.parse(readFileSync(rulesFile, "utf8"));
      this.rules = { off: Array.isArray(saved.off) ? saved.off : [], add: Array.isArray(saved.add) ? saved.add : [] };
    } catch {}
    this.builtinRules = null;
  }

  get installed() {
    return Boolean(this.root);
  }

  /** An older doc checks with its own rules only: the owner's need doc.rules. */
  get supportsRules() {
    return Boolean(this.root) && existsSync(join(this.root, "doc", "rules.py"));
  }

  /** Whether this doc checkout supports custom System One URLs (`DOC_JEV_URL`). */
  get supportsCustomUrl() {
    if (!this.root) return false;
    try {
      return readFileSync(join(this.root, "doc", "jev.py"), "utf8").includes("DOC_JEV_URL");
    } catch {
      return false;
    }
  }

  /** Stored backend config from SQLite, falling back to environment defaults or TypeSafe Cloud. */
  storedBackend() {
    const saved = this.store?.value?.("docBackend");
    if (saved && typeof saved === "object" && DOC_BACKEND_MODES.includes(saved.mode)) return saved;
    const envUrl = String(this.envBackend?.url || "").trim();
    if (envUrl) {
      return {
        mode: "custom",
        url: envUrl,
        model: String(this.envBackend?.model || "").trim(),
        authHeader: CUSTOM_AUTH_HEADERS.includes(this.envBackend?.authHeader) ? this.envBackend.authHeader : "bearer",
        envApiKey: String(this.envBackend?.apiKey || "").trim(),
      };
    }
    return { mode: "typesafe", model: String(this.envBackend?.model || "").trim() };
  }

  unsealBackendKey(record) {
    if (!record?.sealed || !this.sealKey) return "";
    try { return unsealValue(this.sealKey, record.sealed); }
    catch { return ""; }
  }

  /** Effective runtime System One backend, never leaking the TypeSafe key to custom servers. */
  resolveBackend(record = this.storedBackend()) {
    const mode = DOC_BACKEND_MODES.includes(record?.mode) ? record.mode : "typesafe";
    if (mode === "custom_endpoint") {
      const endpointId = String(record.endpointId || "").trim();
      const ep = endpointId && this.customEndpoints ? this.customEndpoints.record(endpointId) : null;
      const model = String(record.model || "").trim();
      let url = "";
      if (ep?.baseUrl) {
        try { url = systemOneUrl(ep.baseUrl); } catch { url = ""; }
      }
      const authHeader = ep ? (CUSTOM_AUTH_HEADERS.includes(ep.authHeader) ? ep.authHeader : defaultAuthHeader(ep.protocol)) : "bearer";
      const apiKey = ep ? (this.customEndpoints.secret(ep.id) || "") : "";
      const hint = ep?.sealed ? (ep.keyHint || (apiKey ? keyHint(apiKey) : "••••")) : "";
      return {
        mode,
        endpointId,
        endpointName: ep?.name || "",
        endpointMissing: Boolean(endpointId && !ep),
        url,
        model,
        authHeader,
        apiKey,
        hasKey: Boolean(apiKey),
        keyHint: hint,
        configured: Boolean(ep && url && model),
        label: ep ? (model ? `${ep.name} · ${model}` : ep.name) : "Endpoint custom non trovato",
      };
    }
    if (mode === "custom") {
      let url = "";
      if (record.url) {
        try { url = normalizeBaseUrl(record.url); } catch { url = ""; }
      }
      const model = String(record.model || "").trim();
      const authHeader = CUSTOM_AUTH_HEADERS.includes(record.authHeader) ? record.authHeader : "bearer";
      const apiKey = record.apiKey !== undefined ? String(record.apiKey || "") : (record.sealed ? this.unsealBackendKey(record) : String(record.envApiKey || ""));
      const hint = apiKey ? (record.keyHint || keyHint(apiKey)) : "";
      const host = hostOf(url);
      return {
        mode,
        endpointId: "",
        endpointName: "",
        endpointMissing: false,
        url,
        model,
        authHeader,
        apiKey,
        hasKey: Boolean(apiKey),
        keyHint: hint,
        configured: Boolean(url && model),
        label: host ? (model ? `${host} · ${model}` : host) : "Server System One",
      };
    }
    const model = String(record?.model || "").trim();
    const apiKey = String(this.key || "");
    return {
      mode: "typesafe",
      endpointId: "",
      endpointName: "",
      endpointMissing: false,
      url: "https://api.typesafe.ai/v1/systemone",
      model,
      authHeader: "bearer",
      apiKey,
      hasKey: Boolean(apiKey),
      keyHint: apiKey ? keyHint(apiKey) : "",
      configured: Boolean(apiKey),
      label: model && model !== DEFAULT_TYPESAFE_MODEL ? `TypeSafe Jev · ${model}` : "TypeSafe Jev",
    };
  }

  get judgeConfigured() {
    return Boolean(this.resolveBackend().configured);
  }

  /** Safe view of the configured System One backend for panel/API responses. */
  backendView({ owner = false } = {}) {
    const resolved = this.resolveBackend();
    return {
      installed: this.installed,
      supportsCustomUrl: this.supportsCustomUrl,
      mode: resolved.mode,
      endpointId: resolved.endpointId,
      endpointName: resolved.endpointName,
      endpointMissing: resolved.endpointMissing,
      url: owner ? resolved.url : "",
      model: resolved.model,
      authHeader: resolved.authHeader,
      hasKey: resolved.hasKey,
      keyHint: owner ? resolved.keyHint : "",
      configured: resolved.configured,
      label: resolved.label,
    };
  }

  /** Validate and materialize a backend config for saving or live probing. */
  prepareBackend(input = {}) {
    const existing = this.storedBackend();
    const mode = String(input.mode || existing.mode || "typesafe").trim();
    if (!DOC_BACKEND_MODES.includes(mode)) {
      throw new ValidationError("modalità non valida: usa typesafe, custom_endpoint o custom");
    }
    if (mode === "typesafe") {
      const model = cleanModel(input.model ?? "", { required: false });
      const record = { mode: "typesafe", model, updatedAt: new Date().toISOString() };
      return { record, resolved: this.resolveBackend(record) };
    }
    if (mode === "custom_endpoint") {
      const endpointId = String(input.endpointId || "").trim();
      if (!CUSTOM_ENDPOINT_ID.test(endpointId)) throw new ValidationError("seleziona un endpoint custom");
      const ep = this.customEndpoints?.record(endpointId);
      if (!ep) throw new ValidationError("endpoint custom non trovato");
      const model = cleanModel(input.model, { required: true });
      const record = { mode: "custom_endpoint", endpointId: ep.id, model, updatedAt: new Date().toISOString() };
      return { record, resolved: this.resolveBackend(record) };
    }
    const url = normalizeBaseUrl(input.url);
    const model = cleanModel(input.model, { required: true });
    const authHeader = input.authHeader !== undefined
      ? (CUSTOM_AUTH_HEADERS.includes(input.authHeader) ? input.authHeader : (() => { throw new ValidationError("header di autenticazione non valido: usa bearer o x-api-key"); })())
      : (existing.mode === "custom" && CUSTOM_AUTH_HEADERS.includes(existing.authHeader) ? existing.authHeader : "bearer");
    let plainKey = existing.mode === "custom" ? (existing.sealed ? this.unsealBackendKey(existing) : String(existing.envApiKey || "")) : "";
    let keyChanged = false;
    if (input.clearKey === true) {
      plainKey = "";
      keyChanged = true;
    } else if (input.apiKey !== undefined && String(input.apiKey).trim() !== "") {
      plainKey = cleanApiKey(input.apiKey);
      keyChanged = true;
    }
    const record = {
      mode: "custom",
      url,
      model,
      authHeader,
      sealed: plainKey ? (this.sealKey ? sealValue(this.sealKey, plainKey) : "") : "",
      keyHint: plainKey ? (keyChanged ? keyHint(plainKey) : (existing.keyHint || keyHint(plainKey))) : "",
      updatedAt: new Date().toISOString(),
    };
    if (plainKey && !this.sealKey && input._persist) {
      throw new ValidationError("impossibile conservare la chiave API in modo sicuro");
    }
    const resolved = this.resolveBackend({ ...record, apiKey: plainKey });
    return { record, resolved };
  }

  saveBackend(input = {}) {
    if (!this.store?.setValue) throw new ValidationError("archivio impostazioni non disponibile");
    const { record } = this.prepareBackend({ ...input, _persist: true });
    this.store.setValue("docBackend", record);
    return this.backendView({ owner: true });
  }

  backendEnv(resolved = this.resolveBackend()) {
    if (resolved.mode === "typesafe") {
      return {
        ...(resolved.apiKey ? { TYPESAFE_API_KEY: resolved.apiKey } : {}),
        ...(resolved.model ? { DOC_JEV_MODEL: resolved.model } : {}),
      };
    }
    return {
      ...(resolved.url ? { DOC_JEV_URL: resolved.url } : {}),
      ...(resolved.model ? { DOC_JEV_MODEL: resolved.model } : {}),
      ...(resolved.authHeader ? { DOC_JEV_AUTH_HEADER: resolved.authHeader } : {}),
      ...(resolved.apiKey ? { DOC_JEV_API_KEY: resolved.apiKey } : {}),
    };
  }

  /** doc's built-in Jev rules, as doc lists them: key, the kind of text, the reason. */
  async builtins() {
    if (!this.supportsRules) return [];
    if (!this.builtinRules) {
      const listed = await this.run("rules", null, { log: "/dev/null" });
      if (Array.isArray(listed)) this.builtinRules = listed.filter((rule) => rule && typeof rule.key === "string" && ["reply", "comment"].includes(rule.on));
    }
    return this.builtinRules || [];
  }

  /** The owner's rules, in the file doc reads through DOC_RULES; written whole, never half. */
  saveRules(rules) {
    const temporary = `${this.rulesFile}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(rules, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.rulesFile);
    this.rules = rules;
  }

  /** System One's score for one rule, saved or not, on one text: `{score}`, `{error}` or null. */
  score(target, text, rule, options = {}) {
    return this.run("rules", { target, text: String(text || ""), rule: { question: String(rule?.question || "") } }, { ...options, args: ["try"] });
  }

  /**
   * A shell command that would post a GitHub or Linear comment: allowed (null),
   * or `{decision: "deny"|"ask", reason}`. A body file is read from the agent's
   * computer through `readFile`, since doc runs here.
   */
  async publishGuard(command, readFile, options) {
    if (!this.root || !PUBLISHING.test(command)) return null;
    let checked = command;
    const file = bodyFile(command);
    if (file) {
      let body;
      try { body = String(await readFile(file)); } catch { return null; }
      checked = `gh issue comment --body-file - <<'CORA_DOC_BODY'\n${body}\nCORA_DOC_BODY\n`;
    }
    const answer = await this.run("publish_guard", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: checked } }, options);
    const output = answer?.hookSpecificOutput;
    if (!["deny", "ask"].includes(output?.permissionDecision)) return null;
    return { decision: output.permissionDecision, reason: String(output.permissionDecisionReason || "doc: this comment breaks the publishing rules.") };
  }

  /** A message for people: "" when it may go out, otherwise doc's reason. */
  async replyCheck(text, options) {
    if (!this.root || String(text || "").trim().length < SHORTEST_REPLY) return "";
    const answer = await this.run("reply_check", { hook_event_name: "Stop", last_assistant_message: String(text), stop_hook_active: false }, options);
    return answer?.decision === "block" ? String(answer.reason || "") : "";
  }

  /** What doc did here in the last day, from the log it keeps for this instance: decisions only, never the text. */
  activity(now = Date.now()) {
    const since = now / 1000 - 86400;
    const report = { checks: 0, stopped: 0, judgedAt: "" };
    let lines = [];
    try {
      const size = statSync(this.usageLog).size;
      const length = Math.min(size, LOG_TAIL);
      const buffer = Buffer.alloc(length);
      const fd = openSync(this.usageLog, "r");
      try { readSync(fd, buffer, 0, length, size - length); } finally { closeSync(fd); }
      lines = buffer.toString("utf8").split("\n");
    } catch { return report; }
    let judged = 0;
    for (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!(entry.ts >= since)) continue;
      if (entry.outcome) {
        report.checks += 1;
        if (["blocked", "deny", "ask"].includes(entry.outcome)) report.stopped += 1;
      }
      if (entry.input_tokens) judged = Math.max(judged, entry.ts);
    }
    if (judged) report.judgedAt = new Date(judged * 1000).toISOString();
    return report;
  }

  /**
   * A live proof, kept out of the log: doc answers (an exact rule, no key needed)
   * and the configured System One backend judges (a sentence with an effort estimate).
   */
  async probe() {
    if (!this.root) return { installed: false, runs: false, jev: false };
    const exact = await this.publishGuard('gh pr comment 1 --body "Fixed in /home/agent/work/app.js"', null, { log: "/dev/null" });
    const judged = this.judgeConfigured ? await this.replyCheck("Per finire tutto il lavoro ci vorranno ancora circa tre giorni di sviluppo.", { log: "/dev/null" }) : "";
    return { installed: true, runs: exact?.decision === "deny", jev: Boolean(judged) };
  }

  /** Detailed live probe for the saved backend or a candidate configuration from the panel. */
  async probeBackend(input = null) {
    const hasDraft = input && typeof input === "object" && Object.keys(input).length > 0;
    const resolved = hasDraft ? this.prepareBackend(input).resolved : this.resolveBackend();
    const base = {
      ok: false,
      installed: this.installed,
      supportsCustomUrl: this.supportsCustomUrl,
      runs: false,
      judged: false,
      score: null,
      ms: 0,
      mode: resolved.mode,
      model: resolved.model || (resolved.mode === "typesafe" ? DEFAULT_TYPESAFE_MODEL : ""),
      label: resolved.label,
      error: "",
    };
    if (!this.root) return { ...base, error: "doc non è installato su questa macchina" };
    const exact = await this.publishGuard('gh pr comment 1 --body "Fixed in /home/agent/work/app.js"', null, { log: "/dev/null", backend: resolved });
    base.runs = exact?.decision === "deny";
    if (!base.runs) return { ...base, error: "doc non ha risposto su questa macchina" };
    if (resolved.mode !== "typesafe" && !this.supportsCustomUrl) {
      return { ...base, error: "questa versione di doc non supporta endpoint System One custom: aggiorna doc" };
    }
    if (!resolved.configured) {
      return {
        ...base,
        error: resolved.mode === "typesafe"
          ? "chiave TypeSafe non configurata"
          : resolved.endpointMissing
            ? "l'endpoint custom selezionato non esiste più"
            : "configurazione System One incompleta",
      };
    }
    const sample = "Per finire tutto il lavoro ci vorranno ancora circa tre giorni di sviluppo.";
    const started = Date.now();
    if (this.supportsRules) {
      const answer = await this.score("reply", sample, {
        question: "Does `reply` estimate how much time or effort some work takes or will take, such as hours or days of development?",
      }, { log: "/dev/null", backend: resolved });
      base.ms = Date.now() - started;
      if (answer && typeof answer.score === "number") {
        base.score = Math.round(answer.score * 1000) / 1000;
        base.judged = answer.score >= 0.5;
        base.ok = base.runs && base.judged;
        if (!base.judged) base.error = `il modello ha risposto ma con punteggio troppo basso (${base.score.toFixed(2)})`;
        return base;
      }
      return { ...base, error: String(answer?.error || "nessuna risposta dal server System One") };
    }
    const judged = await this.replyCheck(sample, { log: "/dev/null", backend: resolved });
    base.ms = Date.now() - started;
    base.judged = Boolean(judged);
    base.ok = base.runs && base.judged;
    if (!base.judged) base.error = "il server System One non ha giudicato la frase di prova";
    return base;
  }

  run(module, payload, { log = this.usageLog, args = [], backend = null } = {}) {
    return new Promise((resolve) => {
      const resolved = backend || this.resolveBackend();
      const env = {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: homedir(),
        PYTHONPATH: this.root,
        ...this.backendEnv(resolved),
        ...(log ? { DOC_USAGE_LOG: log } : {}),
        ...(this.rulesFile && existsSync(this.rulesFile) ? { DOC_RULES: this.rulesFile } : {}),
      };
      let child;
      try {
        child = spawn(this.python, ["-m", `doc.${module}`, ...args], { cwd: this.root, env, stdio: ["pipe", "pipe", "ignore"] });
      } catch {
        return resolve(null);
      }
      const chunks = [];
      let size = 0;
      const timer = setTimeout(() => child.kill("SIGKILL"), this.timeoutMs);
      child.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size <= BODY_LIMIT) chunks.push(chunk);
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolve(null);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const text = Buffer.concat(chunks).toString("utf8").trim();
        if (code !== 0 || !text) return resolve(null);
        try { resolve(JSON.parse(text)); } catch { resolve(null); }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(payload === null ? "" : JSON.stringify(payload));
    });
  }
}
