import { createHmac, timingSafeEqual } from "node:crypto";

export const STRIPE_API_BASE = "https://api.stripe.com/v1";
export const PAYMENT_CURRENCIES = ["eur", "usd", "gbp", "chf"];
export const ZERO_DECIMAL_CURRENCIES = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg",
  "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf",
]);

const STRIPE_KEY_RE = /^(sk|rk)_(live|test)_([A-Za-z0-9_]{12,256})$/;
const STRIPE_WEBHOOK_RE = /^whsec_[A-Za-z0-9_]{12,256}$/;
const CURRENCY_RE = /^[a-z]{3}$/;

export class StripeApiError extends Error {
  constructor(message, { status = 502, code = "", type = "", param = "" } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.type = type;
    this.param = param;
  }
}

export function classifyStripeKey(raw) {
  const value = String(raw || "").trim();
  const match = STRIPE_KEY_RE.exec(value);
  if (!match) return { valid: false, keyType: "", mode: "", hint: "" };
  const [, prefix, mode, tail] = match;
  const keyType = prefix === "rk" ? "restricted" : "secret";
  const hint = `${prefix}_${mode}_…${tail.slice(-4)}`;
  return { valid: true, keyType, mode, hint };
}

export function classifyWebhookSecret(raw) {
  const value = String(raw || "").trim();
  if (!STRIPE_WEBHOOK_RE.test(value)) return { valid: false, hint: "" };
  return { valid: true, hint: `whsec_…${value.slice(-4)}` };
}

export function normalizeCurrency(raw, fallback = "eur") {
  const value = String(raw || fallback || "eur").trim().toLowerCase();
  return CURRENCY_RE.test(value) ? value : "";
}

export function toMinorUnits(amount, currency = "eur") {
  const cur = normalizeCurrency(currency);
  if (!cur) throw new StripeApiError("Invalid 3-letter currency code.", { status: 400 });
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) throw new StripeApiError("Amount must be a positive number.", { status: 400 });
  return ZERO_DECIMAL_CURRENCIES.has(cur) ? Math.round(num) : Math.round(num * 100);
}

export function fromMinorUnits(minor, currency = "eur") {
  const cur = normalizeCurrency(currency);
  const num = Number(minor) || 0;
  return ZERO_DECIMAL_CURRENCIES.has(cur) ? num : num / 100;
}

export function formatMinorAmount(minor, currency = "eur", locale = "it-IT") {
  const cur = (normalizeCurrency(currency) || "eur").toUpperCase();
  const major = fromMinorUnits(minor, cur.toLowerCase());
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency: cur }).format(major);
  } catch {
    return `${major.toFixed(ZERO_DECIMAL_CURRENCIES.has(cur.toLowerCase()) ? 0 : 2)} ${cur}`;
  }
}

/** Recursively encodes nested objects/arrays into Stripe's bracketed application/x-www-form-urlencoded format. */
export function encodeStripeForm(params) {
  const pairs = [];
  const walk = (prefix, value) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(`${prefix}[${index}]`, item));
      return;
    }
    if (typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined || item === null) continue;
        walk(prefix ? `${prefix}[${key}]` : key, item);
      }
      return;
    }
    const text = typeof value === "boolean" ? (value ? "true" : "false") : String(value);
    pairs.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(text)}`);
  };
  walk("", params || {});
  return pairs.join("&");
}

function cleanPath(path) {
  let clean = String(path || "").trim();
  if (!clean.startsWith("/")) clean = `/${clean}`;
  if (clean.startsWith("/v1/")) clean = clean.slice(3);
  if (clean.includes("..") || /[\r\n\s]/.test(clean) || /^\/\//.test(clean)) {
    throw new StripeApiError("Invalid Stripe API path.", { status: 400 });
  }
  return clean;
}

export async function stripeRequest({
  apiKey,
  path,
  method = "GET",
  params = null,
  idempotencyKey = "",
  apiBase = STRIPE_API_BASE,
  fetchImpl = fetch,
  timeoutMs = 25000,
}) {
  if (!apiKey) throw new StripeApiError("Stripe API key is not configured.", { status: 409 });
  const upper = String(method || "GET").toUpperCase();
  if (!["GET", "POST", "DELETE"].includes(upper)) {
    throw new StripeApiError(`Unsupported Stripe HTTP method: ${upper}`, { status: 400 });
  }
  const normalizedPath = cleanPath(path);
  const base = String(apiBase || STRIPE_API_BASE).replace(/\/+$/, "");
  const encoded = params && Object.keys(params).length ? encodeStripeForm(params) : "";
  const url = upper === "POST"
    ? `${base}${normalizedPath}`
    : `${base}${normalizedPath}${encoded ? (normalizedPath.includes("?") ? `&${encoded}` : `?${encoded}`) : ""}`;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "User-Agent": "Cora-Stripe/1.0",
  };
  if (upper === "POST") headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (upper === "POST" && idempotencyKey) headers["Idempotency-Key"] = String(idempotencyKey).slice(0, 255);

  let response;
  try {
    response = await fetchImpl(url, {
      method: upper,
      headers,
      body: upper === "POST" ? encoded : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new StripeApiError(`Stripe is unreachable (${error?.name === "TimeoutError" ? "timeout" : error?.cause?.code || "network error"}).`, { status: 502, type: "network_error" });
  }
  const text = await response.text().catch(() => "");
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = null; }
  if (!response.ok) {
    const err = data?.error || {};
    const msg = String(err.message || `Stripe answered HTTP ${response.status}`).slice(0, 500);
    throw new StripeApiError(msg, {
      status: response.status,
      code: String(err.code || ""),
      type: String(err.type || ""),
      param: String(err.param || ""),
    });
  }
  return data ?? {};
}

/** Verifies a Stripe-Signature webhook header against the raw UTF-8/Buffer payload. */
export function verifyStripeSignature(rawBody, signatureHeader, secret, { toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!secret || !signatureHeader) return false;
  const parts = String(signatureHeader).split(",").map((item) => item.trim()).filter(Boolean);
  let timestamp = "";
  const signatures = [];
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === "t" && /^\d+$/.test(val)) timestamp = val;
    else if (key === "v1" && /^[0-9a-f]{64}$/i.test(val)) signatures.push(val.toLowerCase());
  }
  if (!timestamp || !signatures.length) return false;
  const age = Math.abs(nowSec - Number(timestamp));
  if (!Number.isFinite(age) || age > toleranceSec) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody || "");
  const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  const expectedBuf = Buffer.from(expected, "hex");
  return signatures.some((sig) => {
    const actualBuf = Buffer.from(sig, "hex");
    return actualBuf.length === expectedBuf.length && timingSafeEqual(expectedBuf, actualBuf);
  });
}
