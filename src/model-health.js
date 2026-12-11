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
  }

  reset() {
    this.entries.clear();
    this.accounts.clear();
    this.hardEntries.clear();
    this.hardAccounts.clear();
  }

  until(entry, now = Date.now()) {
    const eKey = modelEntryKey(entry);
    const eUntil = this.entries.get(eKey) || 0;
    if (eUntil && eUntil <= now) this.entries.delete(eKey);
    const aKey = modelAccountKey(entry);
    const aUntil = aKey ? (this.accounts.get(aKey) || 0) : 0;
    if (aUntil && aUntil <= now) this.accounts.delete(aKey);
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
    const aKey = modelAccountKey(entry);
    if (aKey) {
      this.accounts.delete(aKey);
      this.hardAccounts.delete(aKey);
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
    const eKey = modelEntryKey(entry);
    this.entries.set(eKey, Math.max(this.entries.get(eKey) || 0, until));
    if (hard) this.hardEntries.set(eKey, Math.max(this.hardEntries.get(eKey) || 0, until));
    if (isAccountWideFailure(entry, status, error)) {
      const aKey = modelAccountKey(entry);
      if (aKey) {
        this.accounts.set(aKey, Math.max(this.accounts.get(aKey) || 0, until));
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
    const prefix = `${provider}/`;
    const suffix = `|${subscriptionId || ""}|${credentialId || ""}`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix) && key.endsWith(suffix)) this.entries.delete(key);
    }
    for (const key of this.hardEntries.keys()) {
      if (key.startsWith(prefix) && key.endsWith(suffix)) this.hardEntries.delete(key);
    }
  }
}

export const defaultModelHealth = new ModelHealth();
