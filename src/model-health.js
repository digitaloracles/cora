// Shared cooldown tracker for auxiliary models (disengagement, message evaluation,
// goal generation/check, work-block check, voice reply format, progress review,
// harness recovery, librarian, and nightly sleep). A model whose account is
// missing, whose quota is exhausted, or that hangs until timeout is moved
// behind healthy backups until its cooldown or reset window passes.

export const MODEL_COOLDOWN_MS = {
  authentication: 30 * 60 * 1000,
  rate_limit: 15 * 60 * 1000,
  timeout: 10 * 60 * 1000,
};

export const MAX_RESET_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

const ACCOUNT_AUTH_PROVIDERS = new Set([
  "claude", "codex", "grok", "muse", "gemini", "kimi", "pi", "qwen", "deepseek", "mistral",
]);

const ISO_RESET = /resets?\s*(?:at\s*)?:?\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i;
const RETRY_AFTER = /retry[- ]after\s*[:=]?\s*(\d+)\s*(ms|s|sec|seconds|m|min|minutes)?\b/i;

function briefError(error) {
  if (!error) return "";
  return String(error?.message || error).replace(/\s+/g, " ").trim().slice(0, 160);
}

export function modelEntryKey(entry) {
  return `${entry?.model || ""}|${entry?.subscriptionId || ""}|${entry?.credentialId || ""}`;
}

export function modelProvider(model) {
  const text = String(model || "");
  const slash = text.indexOf("/");
  return slash > 0 ? text.slice(0, slash) : "";
}

export function modelAccountKey(entry) {
  const provider = modelProvider(entry?.model);
  return provider ? `${provider}|${entry?.subscriptionId || ""}|${entry?.credentialId || ""}` : "";
}

export function classifyModelFailure(error, { timedOut = false } = {}) {
  const message = String(error?.message || error || "");
  if (timedOut || error?.timedOut || error?.name === "TimeoutError" || /\btimed\s+out\b|\btime\s+out\b|(?<![\w-])timeout(?![\w-])|no answer within \d+s/i.test(message)) {
    return "timeout";
  }
  if (/auth|subscription da collegare|not logged in|unauthorized|invalid.?api.?key|\b401\b|\b403\b/i.test(message)) {
    return "authentication";
  }
  if (error?.code === "QWEN_QUOTA_EXHAUSTED" || error?.code === "GEMINI_QUOTA_EXHAUSTED" || /\b429\b|quota|rate.?limit|credits|too many requests|resource_exhausted/i.test(message)) {
    return "rate_limit";
  }
  return "error";
}

export function parseModelResetAt(error, now = Date.now()) {
  const candidates = [error?.quota?.resetsAt, error?.resetsAt];
  for (const raw of candidates) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > now) {
      return Math.min(raw, now + MAX_RESET_COOLDOWN_MS);
    }
    if (typeof raw === "string" && raw) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed) && parsed > now) return Math.min(parsed, now + MAX_RESET_COOLDOWN_MS);
    }
  }
  const message = String(error?.message || error || "");
  const iso = ISO_RESET.exec(message);
  if (iso) {
    const parsed = Date.parse(iso[1]);
    if (Number.isFinite(parsed) && parsed > now) return Math.min(parsed, now + MAX_RESET_COOLDOWN_MS);
  }
  if (typeof error?.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
    return Math.min(now + error.retryAfterMs, now + MAX_RESET_COOLDOWN_MS);
  }
  const retry = RETRY_AFTER.exec(message);
  if (retry) {
    const value = Number(retry[1]);
    const unit = (retry[2] || "s").toLowerCase();
    const mult = unit === "ms" ? 1 : unit.startsWith("m") ? 60000 : 1000;
    if (value > 0) return Math.min(now + value * mult, now + MAX_RESET_COOLDOWN_MS);
  }
  return 0;
}

function isAccountWideFailure(entry, status, error) {
  const provider = modelProvider(entry?.model);
  if (!provider || provider === "ollama") return false;
  const message = String(error?.message || error || "");
  if (status === "authentication") {
    return /subscription da collegare|not logged in/i.test(message)
      || Boolean(entry?.subscriptionId || entry?.credentialId)
      || ACCOUNT_AUTH_PROVIDERS.has(provider);
  }
  if (status === "rate_limit") {
    return error?.code === "QWEN_QUOTA_EXHAUSTED"
      || /subscription quota|subscription credits used up|insufficient_quota/i.test(message);
  }
  return false;
}

export class ModelHealth {
  constructor() {
    this.entries = new Map();
    this.accounts = new Map();
    this.hardEntries = new Map();
    this.hardAccounts = new Map();
    this.entryMeta = new Map();
    this.accountMeta = new Map();
  }

  reset() {
    this.entries.clear();
    this.accounts.clear();
    this.hardEntries.clear();
    this.hardAccounts.clear();
    this.entryMeta.clear();
    this.accountMeta.clear();
  }

  until(entry, now = Date.now()) {
    const eKey = modelEntryKey(entry);
    const eUntil = this.entries.get(eKey) || 0;
    if (eUntil && eUntil <= now) {
      this.entries.delete(eKey);
      this.entryMeta.delete(eKey);
    }
    const aKey = modelAccountKey(entry);
    const aUntil = aKey ? (this.accounts.get(aKey) || 0) : 0;
    if (aUntil && aUntil <= now) {
      this.accounts.delete(aKey);
      this.accountMeta.delete(aKey);
    }
    return Math.max(eUntil > now ? eUntil : 0, aUntil > now ? aUntil : 0);
  }

  hardUntil(entry, now = Date.now()) {
    const eKey = modelEntryKey(entry);
    const eUntil = this.hardEntries.get(eKey) || 0;
    if (eUntil && eUntil <= now) this.hardEntries.delete(eKey);
    const aKey = modelAccountKey(entry);
    const aUntil = aKey ? (this.hardAccounts.get(aKey) || 0) : 0;
    if (aUntil && aUntil <= now) this.hardAccounts.delete(aKey);
    return Math.max(eUntil > now ? eUntil : 0, aUntil > now ? aUntil : 0);
  }

  isCooling(entry, now = Date.now()) {
    return this.until(entry, now) > now;
  }

  isHardCooling(entry, now = Date.now()) {
    return this.hardUntil(entry, now) > now;
  }

  /** Live health snapshot for one model entry: ready, cooldown (soft), or blocked (hard). */
  inspect(entry, now = Date.now()) {
    const softUntil = this.until(entry, now);
    const hardUntil = this.hardUntil(entry, now);
    const until = Math.max(softUntil, hardUntil);
    if (until <= now) {
      return { state: "ready", until: 0, remainingMs: 0, status: "", reason: "", scope: "" };
    }
    const eKey = modelEntryKey(entry);
    const aKey = modelAccountKey(entry);
    const eUntil = this.entries.get(eKey) || 0;
    const aUntil = aKey ? (this.accounts.get(aKey) || 0) : 0;
    const useAccount = aUntil >= eUntil && aUntil > now && this.accountMeta.has(aKey);
    const meta = (useAccount ? this.accountMeta.get(aKey) : this.entryMeta.get(eKey))
      || this.entryMeta.get(eKey)
      || (aKey ? this.accountMeta.get(aKey) : null)
      || {};
    return {
      state: hardUntil > now ? "blocked" : "cooldown",
      until,
      remainingMs: Math.max(0, until - now),
      status: meta.status || "",
      reason: meta.reason || "",
      scope: useAccount ? "account" : "model",
    };
  }

  order(chain, now = Date.now()) {
    const healthy = [];
    const softCooling = [];
    const hardCooling = [];
    for (const entry of chain) {
      if (this.isHardCooling(entry, now)) hardCooling.push({ entry, until: this.hardUntil(entry, now) });
      else if (this.isCooling(entry, now)) softCooling.push({ entry, until: this.until(entry, now) });
      else healthy.push(entry);
    }
    softCooling.sort((a, b) => a.until - b.until);
    hardCooling.sort((a, b) => a.until - b.until);
    return [...healthy, ...softCooling.map((item) => item.entry), ...hardCooling.map((item) => item.entry)];
  }

  runnable(chain, now = Date.now()) {
    return this.order(chain, now).filter((entry) => !this.isHardCooling(entry, now));
  }

  noteSuccess(entry) {
    const eKey = modelEntryKey(entry);
    this.entries.delete(eKey);
    this.hardEntries.delete(eKey);
    this.entryMeta.delete(eKey);
    const aKey = modelAccountKey(entry);
    if (aKey) {
      this.accounts.delete(aKey);
      this.hardAccounts.delete(aKey);
      this.accountMeta.delete(aKey);
    }
  }

  noteStatus(entry, status, { error = null, now = Date.now() } = {}) {
    if (status === "accepted") {
      this.noteSuccess(entry);
      return 0;
    }
    const baseMs = MODEL_COOLDOWN_MS[status];
    if (!baseMs) return 0;
    const resetUntil = status === "rate_limit" ? parseModelResetAt(error, now) : 0;
    const until = resetUntil > now ? resetUntil : now + baseMs;
    const hard = status === "authentication" || (status === "rate_limit" && resetUntil > now);
    const meta = { status, reason: briefError(error), at: now, until, hard };
    const eKey = modelEntryKey(entry);
    const nextEntryUntil = Math.max(this.entries.get(eKey) || 0, until);
    this.entries.set(eKey, nextEntryUntil);
    this.entryMeta.set(eKey, { ...meta, until: nextEntryUntil, hard: hard || (this.hardEntries.get(eKey) || 0) > now });
    if (hard) this.hardEntries.set(eKey, Math.max(this.hardEntries.get(eKey) || 0, until));
    if (isAccountWideFailure(entry, status, error)) {
      const aKey = modelAccountKey(entry);
      if (aKey) {
        const nextAccUntil = Math.max(this.accounts.get(aKey) || 0, until);
        this.accounts.set(aKey, nextAccUntil);
        this.accountMeta.set(aKey, { ...meta, until: nextAccUntil, hard: hard || (this.hardAccounts.get(aKey) || 0) > now });
        if (hard) this.hardAccounts.set(aKey, Math.max(this.hardAccounts.get(aKey) || 0, until));
      }
    }
    return until;
  }

  noteFailure(entry, error, { timedOut = false, now = Date.now() } = {}) {
    const status = classifyModelFailure(error, { timedOut });
    const until = this.noteStatus(entry, status, { error, now });
    return { status, until };
  }

  clearAccount(provider, subscriptionId = "", credentialId = "") {
    if (!provider) return;
    const aKey = `${provider}|${subscriptionId || ""}|${credentialId || ""}`;
    this.accounts.delete(aKey);
    this.hardAccounts.delete(aKey);
    this.accountMeta.delete(aKey);
    const prefix = `${provider}/`;
    const suffix = `|${subscriptionId || ""}|${credentialId || ""}`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix) && key.endsWith(suffix)) {
        this.entries.delete(key);
        this.entryMeta.delete(key);
      }
    }
    for (const key of this.hardEntries.keys()) {
      if (key.startsWith(prefix) && key.endsWith(suffix)) this.hardEntries.delete(key);
    }
  }
}

export const defaultModelHealth = new ModelHealth();
