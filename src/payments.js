import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { EMBED_PAYWALL_CURRENCIES, EMBED_PAYWALL_LIMITS, EMBED_PAYWALL_MODES } from "./embed.js";
import {
  STRIPE_API_BASE,
  StripeApiError,
  classifyStripeKey,
  classifyWebhookSecret,
  formatMinorAmount,
  normalizeCurrency,
  stripeRequest,
  toMinorUnits,
  verifyStripeSignature,
} from "./stripe-api.js";

const CONFIG_KEY = "stripePayments";
const ACCESS_TOKEN_RE = /^cp_[A-Za-z0-9_-]{24,64}$/;
const EMAIL_RE = /^[^\s<>@]+@[^\s<>@]+\.[a-z]{2,63}$/i;
const INTERVALS = ["day", "week", "month", "year"];
export const STRIPE_WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.expired",
  "charge.refunded",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS embed_payments (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  visitor TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'lifetime',
  duration_hours INTEGER NOT NULL DEFAULT 0,
  amount_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'eur',
  status TEXT NOT NULL DEFAULT 'pending',
  source TEXT NOT NULL DEFAULT 'stripe',
  livemode INTEGER NOT NULL DEFAULT 0,
  stripe_session_id TEXT NOT NULL DEFAULT '',
  stripe_payment_intent TEXT NOT NULL DEFAULT '',
  stripe_customer_id TEXT NOT NULL DEFAULT '',
  access_hash TEXT NOT NULL DEFAULT '',
  access_sealed TEXT NOT NULL DEFAULT '',
  access_code_hint TEXT NOT NULL DEFAULT '',
  email_status TEXT NOT NULL DEFAULT 'not_sent',
  email_sent_at INTEGER NOT NULL DEFAULT 0,
  email_error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  paid_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS embed_payments_agent ON embed_payments(agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS embed_payments_visitor ON embed_payments(agent_id, visitor, status);
CREATE INDEX IF NOT EXISTS embed_payments_hash ON embed_payments(access_hash) WHERE access_hash != '';
CREATE UNIQUE INDEX IF NOT EXISTS embed_payments_session ON embed_payments(stripe_session_id) WHERE stripe_session_id != '';

CREATE TABLE IF NOT EXISTS embed_payment_visitors (
  payment_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  visitor TEXT NOT NULL,
  linked_at INTEGER NOT NULL,
  PRIMARY KEY (payment_id, visitor)
);
CREATE INDEX IF NOT EXISTS embed_payment_visitors_lookup ON embed_payment_visitors(agent_id, visitor, linked_at DESC);

CREATE TABLE IF NOT EXISTS payment_records (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  stripe_id TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'eur',
  interval TEXT NOT NULL DEFAULT '',
  customer_email TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  livemode INTEGER NOT NULL DEFAULT 0,
  created_by_kind TEXT NOT NULL DEFAULT '',
  created_by_id TEXT NOT NULL DEFAULT '',
  created_by_name TEXT NOT NULL DEFAULT '',
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS payment_records_kind ON payment_records(kind, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS payment_records_stripe ON payment_records(kind, stripe_id) WHERE stripe_id != '';
`;

export class PaymentsError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const sha256 = (value) => createHash("sha256").update(String(value || "")).digest("hex");
const escHtml = (value) => String(value || "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const csvCell = (value) => {
  const s = String(value ?? "");
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

function sealValue(key, value, aad) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(Buffer.from(String(value), "utf8")), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

function unsealValue(key, sealed, aad) {
  const raw = Buffer.from(String(sealed || ""), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

function extractAccessCode(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  if (ACCESS_TOKEN_RE.test(raw)) return raw;
  try {
    const parsed = new URL(raw);
    const param = parsed.searchParams.get("access") || "";
    if (ACCESS_TOKEN_RE.test(param)) return param;
  } catch {}
  const match = raw.match(/\b(cp_[A-Za-z0-9_-]{24,64})\b/);
  return match ? match[1] : "";
}

function cleanEmail(raw) {
  const value = String(raw || "").trim().toLowerCase().slice(0, 160);
  return EMAIL_RE.test(value) ? value : "";
}

export function isPublicWebhookUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) return false;
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || !host.includes(".") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split(".").map(Number);
    if (parts.some((n) => n > 255)) return false;
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return false;
    if (parts[0] === 169 && parts[1] === 254) return false;
    if (parts[0] === 192 && parts[1] === 168) return false;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return false;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return false;
  }
  if (host.includes(":")) return false;
  return true;
}

function isStripePermissionError(error) {
  if (!error) return false;
  if (error.status === 403) return true;
  if (error.type === "permission_error") return true;
  return /does not have the required permissions|lacks permission|permission/i.test(String(error.message || ""));
}

function defaultConfig() {
  return {
    keySealed: "",
    keyHint: "",
    keyType: "",
    mode: "",
    webhookSealed: "",
    webhookHint: "",
    webhookEndpointId: "",
    webhookManaged: false,
    webhookMode: "",
    webhookUrlConfigured: "",
    webhookStatus: "unconfigured",
    webhookReason: "",
    webhookError: "",
    webhookExistingId: "",
    webhookCheckedAt: 0,
    webhookCanAuto: null,
    agents: [],
    accessEmail: { domainId: "", local: "access", fromName: "" },
    health: {
      status: "disconnected",
      checkedAt: 0,
      livemode: false,
      accountId: "",
      accountName: "",
      country: "",
      defaultCurrency: "",
      chargesEnabled: false,
      payoutsEnabled: false,
      detailsSubmitted: false,
      checks: {},
      balance: [],
      warnings: [],
      error: "",
    },
    connectedAt: "",
    updatedAt: "",
    connectedBy: null,
  };
}

function normalizeUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    return url.toString();
  } catch {
    return "";
  }
}

const TAX_CODE_RE = /^txcd_\d{6,16}$/;

function cleanTaxCode(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (!TAX_CODE_RE.test(value)) {
    throw new PaymentsError("tax_code Stripe non valido (usa il formato txcd_…, es. txcd_10000000).", 400);
  }
  return value;
}

function parseManagedPaymentsOption(input = {}) {
  const raw = input?.managed_payments !== undefined ? input.managed_payments : input?.managedPayments;
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "boolean") return { enabled: raw };
  if (typeof raw === "object" && typeof raw.enabled === "boolean") return { enabled: raw.enabled };
  return null;
}

export function isManagedPaymentsRejection(error) {
  if (!(error instanceof StripeApiError) || error.status !== 400) return false;
  const msg = String(error.message || "");
  const param = String(error.param || "");
  if (/managed[\s_-]?payments/i.test(msg) || /managed_payments/i.test(param)) return true;
  if (/tax[\s_-]?code/i.test(msg) && /(managed|eligible|required)/i.test(msg)) return true;
  return false;
}

function normalizeStripeApiPath(rawPath) {
  let clean = String(rawPath || "").trim();
  const q = clean.indexOf("?");
  if (q >= 0) clean = clean.slice(0, q);
  if (!clean.startsWith("/")) clean = `/${clean}`;
  if (clean.startsWith("/v1/")) clean = clean.slice(3);
  if (clean.length > 1) clean = clean.replace(/\/+$/, "");
  return clean;
}

function withCoraMetadata(params, actor) {
  if (!actor?.name) return params;
  const next = params && typeof params === "object" && !Array.isArray(params) ? { ...params } : {};
  const hasFlatMeta = Object.keys(next).some((k) => k.startsWith("metadata["));
  if (hasFlatMeta) {
    if (!Object.prototype.hasOwnProperty.call(next, "metadata[cora_created_by]")) {
      next["metadata[cora_created_by]"] = String(actor.name).slice(0, 120);
    }
    if (actor.id && !Object.prototype.hasOwnProperty.call(next, "metadata[cora_actor_id]")) {
      next["metadata[cora_actor_id]"] = String(actor.id);
    }
    return next;
  }
  const meta = next.metadata && typeof next.metadata === "object" && !Array.isArray(next.metadata) ? { ...next.metadata } : {};
  if (!meta.cora_created_by) meta.cora_created_by = String(actor.name).slice(0, 120);
  if (actor.id && !meta.cora_actor_id) meta.cora_actor_id = String(actor.id);
  next.metadata = meta;
  return next;
}

export class Payments {
  constructor({
    store,
    key = "",
    mailDomains = null,
    skills = null,
    instanceUrl = "",
    stripeApi = STRIPE_API_BASE,
    fetchImpl = fetch,
    log = () => {},
    now = () => Date.now(),
    emailSender = null,
  }) {
    this.store = store;
    this.key = key ? Buffer.from(hkdfSync("sha256", Buffer.from(String(key)), Buffer.alloc(0), Buffer.from("cora payments v1"), 32)) : null;
    this.mailDomains = mailDomains;
    this.skills = skills;
    this.instanceUrl = String(instanceUrl || "").replace(/\/+$/, "");
    this.stripeApi = String(stripeApi || STRIPE_API_BASE).replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.now = now;
    this.emailSender = emailSender;
    this.resendRates = new Map();
    this.store.db.exec(SCHEMA);
  }

  rawConfig() {
    const saved = this.store.value(CONFIG_KEY, null) || {};
    const base = defaultConfig();
    return {
      ...base,
      ...saved,
      accessEmail: { ...base.accessEmail, ...(saved.accessEmail || {}) },
      health: { ...base.health, ...(saved.health || {}) },
      agents: Array.isArray(saved.agents) ? saved.agents : [],
    };
  }

  saveConfig(next) {
    this.store.setValue(CONFIG_KEY, next);
    return next;
  }

  needEncryptionKey() {
    if (!this.key) throw new PaymentsError("Manca la chiave di cifratura del server (CORA_SESSION_KEY).", 409);
  }

  apiKey() {
    const cfg = this.rawConfig();
    if (!cfg.keySealed || !this.key) return "";
    try { return unsealValue(this.key, cfg.keySealed, "stripe.apiKey"); } catch { return ""; }
  }

  webhookSecret() {
    const cfg = this.rawConfig();
    if (!cfg.webhookSealed || !this.key) return "";
    try { return unsealValue(this.key, cfg.webhookSealed, "stripe.webhookSecret"); } catch { return ""; }
  }

  get configured() {
    return Boolean(this.rawConfig().keySealed && this.key);
  }

  readyForPaywall() {
    const cfg = this.rawConfig();
    return Boolean(cfg.keySealed && this.key && !["disconnected", "error"].includes(cfg.health?.status));
  }

  cleanAgents(list) {
    const items = Array.isArray(list) ? list.map(String) : [];
    if (items.includes("*")) return ["*"];
    const known = new Set(this.store.agents().map((agent) => agent.id));
    return [...new Set(items.filter((id) => known.has(id)))];
  }

  canUse(agent) {
    if (!agent || !this.configured) return false;
    const cfg = this.rawConfig();
    if (cfg.health?.status === "error") return false;
    if (agent.sealed) return cfg.agents.includes(agent.id);
    return cfg.agents.includes("*") || cfg.agents.includes(agent.id);
  }

  /** Resolves the Resend sender configured for paywall access emails (or an agent's own verified Resend sender). */
  resolveEmailDelivery(agent = null) {
    const cfg = this.rawConfig();
    const availableDomains = this.mailDomains?.senderDomains?.() || [];
    if (this.emailSender) {
      return { ready: true, provider: "custom", from: "access@cora.local", domainId: "", local: "access", fromName: cfg.accessEmail.fromName || "", availableDomains };
    }
    const chosen = cfg.accessEmail || {};
    if (chosen.domainId) {
      const domain = availableDomains.find((item) => item.id === chosen.domainId);
      const local = String(chosen.local || "access").trim().toLowerCase();
      if (domain && /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/.test(local)) {
        return { ready: true, provider: "resend", from: `${local}@${domain.name}`, domainId: domain.id, local, fromName: chosen.fromName || "", availableDomains };
      }
    }
    if (agent) {
      const rule = this.store.value(`emailRules:${agent.id}`, {})?.resendSender;
      if (rule?.domainId && rule?.local) {
        const domain = availableDomains.find((item) => item.id === rule.domainId);
        if (domain) {
          return { ready: true, provider: "agent-resend", from: `${rule.local}@${domain.name}`, domainId: domain.id, local: rule.local, fromName: agent.name || "", availableDomains };
        }
      }
    }
    return { ready: false, provider: "", from: "", domainId: chosen.domainId || "", local: chosen.local || "access", fromName: chosen.fromName || "", availableDomains };
  }

  resolveWebhookUrl(origin = "") {
    const base = String(origin || this.instanceUrl || "").replace(/\/+$/, "");
    return base ? `${base}/webhooks/stripe` : "/webhooks/stripe";
  }

  publicStripeConfig(origin = "") {
    const cfg = this.rawConfig();
    const webhookUrl = this.resolveWebhookUrl(origin);
    const urlIsPublic = isPublicWebhookUrl(webhookUrl);
    const configured = Boolean(cfg.keySealed);
    const webhookConfigured = Boolean(cfg.webhookSealed);
    const webhookManaged = Boolean(webhookConfigured && cfg.webhookManaged);
    const checksWebhooks = cfg.health?.checks?.webhooks;
    let canAutoManage = null;
    if (!configured) canAutoManage = null;
    else if (!urlIsPublic) canAutoManage = false;
    else if (cfg.webhookCanAuto === false || checksWebhooks?.ok === false) canAutoManage = false;
    else if (cfg.webhookCanAuto === true) canAutoManage = true;
    else if (checksWebhooks?.ok === true && cfg.keyType === "secret") canAutoManage = true;

    let webhookStatus = "unconfigured";
    let webhookReason = cfg.webhookReason || "";
    if (!configured) {
      webhookStatus = "disconnected";
      webhookReason = "";
    } else if (webhookConfigured) {
      if (webhookManaged) webhookStatus = cfg.webhookStatus === "error" ? "error" : "active_auto";
      else webhookStatus = "active_manual";
    } else if (!urlIsPublic) {
      webhookStatus = "manual_required";
      webhookReason = "non_public_url";
    } else if (cfg.webhookStatus === "manual_required" || checksWebhooks?.ok === false || cfg.webhookCanAuto === false) {
      webhookStatus = "manual_required";
      webhookReason = webhookReason || "no_permission";
    } else if (cfg.webhookStatus === "existing_needs_secret") {
      webhookStatus = "existing_needs_secret";
      webhookReason = webhookReason || "existing_endpoint";
    } else if (cfg.webhookStatus === "error") {
      webhookStatus = "error";
    }

    const agents = this.store.agents();
    const authorizedAgents = agents.filter((agent) => this.canUse(agent)).map((agent) => ({
      id: agent.id,
      name: agent.name,
      sealed: Boolean(agent.sealed),
      hasSkill: Boolean(this.skills?.find(agent.id, "stripe") && !this.skills.find(agent.id, "stripe").disabled),
    }));
    return {
      configured,
      keyHint: cfg.keyHint || "",
      keyType: cfg.keyType || "",
      mode: cfg.mode || "",
      webhookConfigured,
      webhookHint: cfg.webhookHint || "",
      webhookUrl,
      webhookEvents: STRIPE_WEBHOOK_EVENTS,
      webhook: {
        configured: webhookConfigured,
        managed: webhookManaged,
        mode: webhookConfigured ? (webhookManaged ? "auto" : "manual") : "",
        status: webhookStatus,
        reason: webhookReason,
        error: cfg.webhookError || "",
        endpointId: cfg.webhookEndpointId || "",
        existingEndpointId: cfg.webhookExistingId || "",
        hint: cfg.webhookHint || "",
        url: webhookUrl,
        configuredUrl: cfg.webhookUrlConfigured || "",
        urlIsPublic,
        canAutoManage,
        checkedAt: cfg.webhookCheckedAt || 0,
        events: STRIPE_WEBHOOK_EVENTS,
      },
      agents: cfg.agents,
      authorizedAgents,
      accessEmail: cfg.accessEmail,
      emailDelivery: this.resolveEmailDelivery(),
      health: cfg.health,
      connectedAt: cfg.connectedAt,
      updatedAt: cfg.updatedAt,
    };
  }

  /** Compact status exposed in GET /api/state for sidebar badges and Settings rail LEDs. */
  stateSummary(embeds = null) {
    const cfg = this.rawConfig();
    const now = this.now();
    this.expireTimedPasses(now);
    const activePasses = this.store.db.prepare("SELECT COUNT(*) AS count FROM embed_payments WHERE status = 'active'").get().count;
    let embedPaywalls = 0;
    if (embeds) {
      for (const agent of this.store.agents()) {
        const ec = embeds.config(agent.id);
        if (ec.enabled && ec.paywall?.enabled) embedPaywalls++;
      }
    }
    return {
      configured: Boolean(cfg.keySealed),
      status: cfg.keySealed ? (cfg.health?.status || "unknown") : "disconnected",
      mode: cfg.mode || "",
      accountName: cfg.health?.accountName || "",
      checkedAt: cfg.health?.checkedAt || 0,
      activePasses,
      embedPaywalls,
    };
  }

  async stripe(path, options = {}, overrideKey = "") {
    const apiKey = overrideKey || this.apiKey();
    if (!apiKey) throw new PaymentsError("Stripe non è collegato. Aggiungi la chiave API in Impostazioni → Pagamenti.", 409);
    try {
      return await stripeRequest({
        apiKey,
        path,
        method: options.method || "GET",
        params: options.params || null,
        idempotencyKey: options.idempotencyKey || "",
        apiBase: this.stripeApi,
        fetchImpl: this.fetchImpl,
      });
    } catch (error) {
      if (error instanceof StripeApiError) {
        if (error.status === 401 && !overrideKey) {
          const cfg = this.rawConfig();
          cfg.health = { ...cfg.health, status: "error", checkedAt: this.now(), error: error.message };
          this.saveConfig(cfg);
        }
        throw error;
      }
      throw new StripeApiError(error?.message || "Stripe error", { status: 502 });
    }
  }

  async stripeCreateWithManagedFallback(path, params, { allowFallback = true, idempotencyKey = "" } = {}) {
    try {
      const data = await this.stripe(path, { method: "POST", params, idempotencyKey });
      return { data, managedPaymentsFallback: false };
    } catch (error) {
      if (allowFallback && params?.managed_payments === undefined && isManagedPaymentsRejection(error)) {
        const retryKey = idempotencyKey ? `${idempotencyKey}-nomp`.slice(0, 255) : "";
        const data = await this.stripe(path, {
          method: "POST",
          params: { ...params, managed_payments: { enabled: false } },
          idempotencyKey: retryKey,
        });
        return { data, managedPaymentsFallback: true };
      }
      throw error;
    }
  }

  /** Probes a Stripe API key against live/test endpoints to verify identity, mode, charges readiness, and capabilities. */
  async probeStripeKey(apiKey, keyMeta = null) {
    const classified = keyMeta || classifyStripeKey(apiKey);
    const checkedAt = this.now();
    const checks = {
      account: { ok: false, error: "" },
      balance: { ok: false, error: "" },
      checkout: { ok: false, error: "" },
      paymentLinks: { ok: false, error: "" },
      subscriptions: { ok: false, error: "" },
      webhooks: { ok: false, error: "" },
    };
    let account = null;
    let balance = null;
    let authFailure = "";

    try {
      balance = await this.stripe("/balance", { method: "GET" }, apiKey);
      checks.balance = { ok: true, error: "" };
    } catch (error) {
      checks.balance = { ok: false, error: error.message };
      if (error.status === 401) authFailure = error.message;
    }

    if (!authFailure) {
      try {
        account = await this.stripe("/account", { method: "GET" }, apiKey);
        checks.account = { ok: true, error: "" };
      } catch (error) {
        checks.account = { ok: false, error: error.message };
        if (error.status === 401) authFailure = error.message;
      }
    }

    if (!authFailure) {
      const probes = [
        ["checkout", "/checkout/sessions", { limit: 1 }],
        ["paymentLinks", "/payment_links", { limit: 1 }],
        ["subscriptions", "/subscriptions", { limit: 1 }],
        ["webhooks", "/webhook_endpoints", { limit: 1 }],
      ];
      await Promise.all(probes.map(async ([name, path, params]) => {
        try {
          await this.stripe(path, { method: "GET", params }, apiKey);
          checks[name] = { ok: true, error: "" };
        } catch (error) {
          checks[name] = { ok: false, error: error.message };
          if (error.status === 401) authFailure = error.message;
        }
      }));
    }

    const anyOk = Object.values(checks).some((item) => item.ok);
    if (authFailure || !anyOk) {
      return {
        status: "error",
        checkedAt,
        livemode: classified.mode === "live",
        accountId: "",
        accountName: "",
        country: "",
        defaultCurrency: "",
        chargesEnabled: false,
        payoutsEnabled: false,
        detailsSubmitted: false,
        checks,
        balance: [],
        warnings: [],
        error: authFailure || checks.balance.error || checks.account.error || "Stripe non ha confermato la chiave API.",
      };
    }

    const livemode = typeof balance?.livemode === "boolean" ? balance.livemode : classified.mode === "live";
    const accountName = String(
      account?.business_profile?.name
      || account?.settings?.dashboard?.display_name
      || account?.email
      || account?.id
      || (classified.keyType === "restricted" ? "Restricted key" : "Stripe"),
    ).slice(0, 120);
    const chargesEnabled = account ? account.charges_enabled === true : true;
    const payoutsEnabled = account ? account.payouts_enabled === true : false;
    const detailsSubmitted = account ? account.details_submitted === true : false;
    const warnings = [];
    if (account && !chargesEnabled) warnings.push("charges_disabled");
    if (!checks.checkout.ok) warnings.push("missing_checkout_permission");
    if (!checks.paymentLinks.ok) warnings.push("missing_payment_links_permission");
    if (!checks.subscriptions.ok) warnings.push("missing_subscriptions_permission");
    if (!checks.balance.ok) warnings.push("missing_balance_permission");

    const availableBalance = Array.isArray(balance?.available)
      ? balance.available.map((item) => ({ amount: Number(item.amount) || 0, currency: String(item.currency || "eur").toLowerCase() }))
      : [];

    return {
      status: warnings.length ? "degraded" : "healthy",
      checkedAt,
      livemode,
      accountId: String(account?.id || ""),
      accountName,
      country: String(account?.country || "").toUpperCase(),
      defaultCurrency: String(account?.default_currency || availableBalance[0]?.currency || "eur").toLowerCase(),
      chargesEnabled,
      payoutsEnabled,
      detailsSubmitted,
      checks,
      balance: availableBalance,
      warnings,
      error: "",
    };
  }

  clearWebhookFields(target, { reason = "" } = {}) {
    target.webhookSealed = "";
    target.webhookHint = "";
    target.webhookEndpointId = "";
    target.webhookManaged = false;
    target.webhookMode = "";
    target.webhookUrlConfigured = "";
    target.webhookStatus = "unconfigured";
    target.webhookReason = reason;
    target.webhookError = "";
    target.webhookExistingId = "";
  }

  async deleteManagedStripeWebhook(endpointId, apiKey) {
    if (!endpointId || !apiKey) return false;
    try {
      await this.stripe(`/webhook_endpoints/${encodeURIComponent(endpointId)}`, { method: "DELETE" }, apiKey);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Checks whether the Stripe key can manage webhook endpoints and automatically provisions
   * or reconciles `<origin>/webhooks/stripe`. Falls back cleanly to manual setup when the key
   * lacks webhook permissions or when the space URL is not publicly reachable over HTTPS.
   */
  async ensureStripeWebhook(next, { apiKey, origin = "", replaceExisting = false, forceCreate = false, preserveManual = true } = {}) {
    const webhookUrl = this.resolveWebhookUrl(origin);
    const now = this.now();
    next.webhookCheckedAt = now;

    if (!isPublicWebhookUrl(webhookUrl)) {
      next.webhookCanAuto = false;
      next.webhookError = "";
      next.webhookExistingId = "";
      if (!next.webhookSealed || !preserveManual) {
        if (!next.webhookSealed) {
          next.webhookStatus = "manual_required";
          next.webhookReason = "non_public_url";
        }
      }
      return { outcome: "non_public_url" };
    }

    if (next.health?.checks?.webhooks && next.health.checks.webhooks.ok === false && !forceCreate) {
      next.webhookCanAuto = false;
      next.webhookError = "";
      next.webhookExistingId = "";
      if (!next.webhookSealed) {
        next.webhookStatus = "manual_required";
        next.webhookReason = "no_permission";
      }
      return { outcome: "no_permission" };
    }

    let endpoints = [];
    try {
      const listed = await this.stripe("/webhook_endpoints", { method: "GET", params: { limit: 100 } }, apiKey);
      endpoints = Array.isArray(listed?.data) ? listed.data : [];
      if (next.health?.checks) next.health.checks.webhooks = { ok: true, error: "" };
    } catch (error) {
      if (isStripePermissionError(error)) {
        if (next.health?.checks) next.health.checks.webhooks = { ok: false, error: error.message };
        next.webhookCanAuto = false;
        next.webhookError = "";
        next.webhookExistingId = "";
        if (!next.webhookSealed) {
          next.webhookStatus = "manual_required";
          next.webhookReason = "no_permission";
        }
        return { outcome: "no_permission" };
      }
      if (!next.webhookSealed) {
        next.webhookStatus = "error";
        next.webhookReason = "api_error";
      }
      next.webhookError = String(error?.message || "Errore Stripe durante il controllo webhook.").slice(0, 300);
      return { outcome: "error", error: next.webhookError };
    }

    const cleanUrl = webhookUrl.replace(/\/+$/, "");
    const byId = next.webhookEndpointId ? endpoints.find((ep) => ep.id === next.webhookEndpointId) : null;
    const matchingByUrl = endpoints.filter((ep) => String(ep.url || "").replace(/\/+$/, "") === cleanUrl);
    const hasAllEvents = (ep) => {
      const evs = Array.isArray(ep?.enabled_events) ? ep.enabled_events : [];
      return evs.includes("*") || STRIPE_WEBHOOK_EVENTS.every((ev) => evs.includes(ev));
    };

    if (!replaceExisting && next.webhookSealed && next.webhookManaged && byId && String(byId.url || "").replace(/\/+$/, "") === cleanUrl) {
      if (byId.status !== "enabled" || !hasAllEvents(byId)) {
        try {
          await this.stripe(`/webhook_endpoints/${encodeURIComponent(byId.id)}`, {
            method: "POST",
            params: { enabled_events: STRIPE_WEBHOOK_EVENTS, disabled: false, description: "Cora Payments", metadata: { cora_managed: "true" } },
          }, apiKey);
        } catch (error) {
          if (isStripePermissionError(error)) {
            next.webhookCanAuto = false;
            next.webhookReason = "no_write_permission";
            next.webhookError = "";
            return { outcome: "no_write_permission" };
          }
          next.webhookError = String(error?.message || "Impossibile aggiornare il webhook su Stripe.").slice(0, 300);
          return { outcome: "error", error: next.webhookError };
        }
      }
      next.webhookStatus = "active_auto";
      next.webhookReason = "";
      next.webhookError = "";
      next.webhookExistingId = "";
      next.webhookUrlConfigured = cleanUrl;
      next.webhookCanAuto = true;
      return { outcome: "reconciled", endpointId: byId.id };
    }

    if (!replaceExisting && preserveManual && next.webhookSealed && !next.webhookManaged) {
      next.webhookStatus = "active_manual";
      next.webhookReason = "";
      next.webhookError = "";
      next.webhookExistingId = matchingByUrl[0]?.id || "";
      next.webhookCanAuto = next.keyType === "secret" ? true : null;
      return { outcome: "preserved_manual" };
    }

    const isCoraManagedEp = (ep) => ep?.metadata?.cora_managed === "true" || (next.webhookEndpointId && ep.id === next.webhookEndpointId);
    const externalMatches = matchingByUrl.filter((ep) => !isCoraManagedEp(ep));
    if (externalMatches.length > 0 && !replaceExisting) {
      next.webhookStatus = "existing_needs_secret";
      next.webhookReason = "existing_endpoint";
      next.webhookExistingId = externalMatches[0].id;
      next.webhookError = "";
      next.webhookCanAuto = next.keyType === "secret" ? true : null;
      return { outcome: "existing_needs_secret", existingEndpointId: externalMatches[0].id };
    }

    const oldManagedId = next.webhookManaged ? next.webhookEndpointId : "";
    let created;
    try {
      created = await this.stripe("/webhook_endpoints", {
        method: "POST",
        params: {
          url: cleanUrl,
          enabled_events: STRIPE_WEBHOOK_EVENTS,
          description: "Cora Payments",
          metadata: { cora_managed: "true" },
        },
      }, apiKey);
    } catch (error) {
      if (isStripePermissionError(error)) {
        next.webhookCanAuto = false;
        next.webhookError = "";
        if (!next.webhookSealed) {
          next.webhookStatus = "manual_required";
          next.webhookReason = "no_write_permission";
        }
        return { outcome: "no_write_permission" };
      }
      if (!next.webhookSealed) {
        next.webhookStatus = "error";
        next.webhookReason = "api_error";
      }
      next.webhookError = String(error?.message || "Impossibile creare il webhook su Stripe.").slice(0, 300);
      return { outcome: "error", error: next.webhookError };
    }

    const secretCheck = classifyWebhookSecret(created?.secret);
    if (!created?.id || !secretCheck.valid) {
      if (created?.id) await this.deleteManagedStripeWebhook(created.id, apiKey);
      if (!next.webhookSealed) {
        next.webhookStatus = "error";
        next.webhookReason = "api_error";
      }
      next.webhookError = "Stripe non ha restituito un signing secret valido per il nuovo endpoint.";
      return { outcome: "error", error: next.webhookError };
    }

    next.webhookSealed = sealValue(this.key, String(created.secret).trim(), "stripe.webhookSecret");
    next.webhookHint = secretCheck.hint;
    next.webhookEndpointId = String(created.id);
    next.webhookManaged = true;
    next.webhookMode = "auto";
    next.webhookUrlConfigured = cleanUrl;
    next.webhookStatus = "active_auto";
    next.webhookReason = "";
    next.webhookError = "";
    next.webhookExistingId = "";
    next.webhookCanAuto = true;

    const toCleanup = new Set();
    for (const ep of matchingByUrl) {
      if (ep.id && ep.id !== created.id && (replaceExisting || isCoraManagedEp(ep))) toCleanup.add(ep.id);
    }
    if (oldManagedId && oldManagedId !== created.id) toCleanup.add(oldManagedId);
    for (const staleId of toCleanup) {
      await this.deleteManagedStripeWebhook(staleId, apiKey);
    }

    this.log({ type: "settings", text: `Webhook Stripe configurato automaticamente (${created.id})` });
    return { outcome: "created", endpointId: created.id };
  }

  /** Connects or updates Stripe configuration in Settings -> Pagamenti. */
  async connectStripe(input = {}, user = null, origin = "") {
    this.needEncryptionKey();
    const cfg = this.rawConfig();
    const next = { ...cfg, updatedAt: new Date(this.now()).toISOString() };
    let keyChanged = false;
    let activeKey = this.apiKey();
    let webhookAction = "";

    if (input.apiKey !== undefined && String(input.apiKey).trim() !== "") {
      const apiKey = String(input.apiKey).trim();
      const classified = classifyStripeKey(apiKey);
      if (!classified.valid) {
        throw new PaymentsError("Chiave Stripe non valida: usa una chiave segreta (sk_live_… / sk_test_…) o ristretta (rk_live_… / rk_test_…).");
      }
      const health = await this.probeStripeKey(apiKey, classified);
      if (health.status === "error") {
        throw new PaymentsError(`Stripe ha rifiutato la chiave: ${health.error}`, 400);
      }
      const nextMode = health.livemode ? "live" : "test";
      const accountChanged = Boolean(cfg.health?.accountId && health.accountId && cfg.health.accountId !== health.accountId);
      const modeChanged = Boolean(cfg.mode && cfg.mode !== nextMode);
      if (accountChanged || modeChanged) {
        this.clearWebhookFields(next);
        next.webhookCanAuto = null;
      } else {
        next.webhookCanAuto = null;
        next.webhookReason = next.webhookReason === "removed_by_user" ? "" : next.webhookReason;
        next.webhookError = "";
      }
      next.keySealed = sealValue(this.key, apiKey, "stripe.apiKey");
      next.keyHint = classified.hint;
      next.keyType = classified.keyType;
      next.mode = nextMode;
      next.health = health;
      next.connectedAt = cfg.connectedAt || next.updatedAt;
      next.connectedBy = user ? { id: String(user.id || ""), name: String(user.name || user.email || "") } : cfg.connectedBy;
      activeKey = apiKey;
      keyChanged = true;
    }

    const explicitManualWebhook = input.webhookSecret !== undefined && String(input.webhookSecret).trim() !== "";
    if (input.clearWebhook === true) {
      if (next.webhookManaged && next.webhookEndpointId && activeKey) {
        await this.deleteManagedStripeWebhook(next.webhookEndpointId, activeKey);
      }
      this.clearWebhookFields(next, { reason: "removed_by_user" });
      webhookAction = "removed";
    } else if (explicitManualWebhook) {
      const wh = String(input.webhookSecret).trim();
      const classified = classifyWebhookSecret(wh);
      if (!classified.valid) throw new PaymentsError("Webhook signing secret non valido: deve iniziare con whsec_…");
      if (next.webhookManaged && next.webhookEndpointId && activeKey) {
        await this.deleteManagedStripeWebhook(next.webhookEndpointId, activeKey);
      }
      next.webhookSealed = sealValue(this.key, wh, "stripe.webhookSecret");
      next.webhookHint = classified.hint;
      next.webhookEndpointId = "";
      next.webhookManaged = false;
      next.webhookMode = "manual";
      next.webhookUrlConfigured = this.resolveWebhookUrl(origin);
      next.webhookStatus = "active_manual";
      next.webhookReason = "";
      next.webhookError = "";
      next.webhookExistingId = "";
      next.webhookCheckedAt = this.now();
      webhookAction = "manual_saved";
    } else if (keyChanged && input.autoWebhook !== false) {
      const provisioned = await this.ensureStripeWebhook(next, {
        apiKey: activeKey,
        origin,
        replaceExisting: false,
        preserveManual: true,
      });
      webhookAction = provisioned.outcome;
    }

    if (input.accessEmail !== undefined) {
      const domainId = String(input.accessEmail?.domainId || "").trim();
      const local = String(input.accessEmail?.local || "access").trim().toLowerCase();
      const fromName = String(input.accessEmail?.fromName || "").replace(/[\r\n<>"]+/g, " ").trim().slice(0, 80);
      if (domainId) {
        const available = this.mailDomains?.senderDomains?.() || [];
        if (!available.some((d) => d.id === domainId)) throw new PaymentsError("Scegli un dominio email verificato in Impostazioni → Domini.");
        if (!/^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/.test(local)) throw new PaymentsError("Nome mittente email non valido (es. access o noreply).");
      }
      next.accessEmail = { domainId, local: local || "access", fromName };
    }

    let syncSkillFor = [];
    if (input.agents !== undefined) {
      next.agents = this.cleanAgents(input.agents);
      syncSkillFor = this.store.agents().filter((agent) => (agent.sealed ? next.agents.includes(agent.id) : next.agents.includes("*") || next.agents.includes(agent.id)));
    }

    this.saveConfig(next);
    if (syncSkillFor.length && input.syncSkill !== false) {
      await this.syncBuiltInSkill(syncSkillFor, user);
    }
    if (keyChanged) {
      this.log({ type: "settings", text: `Stripe collegato (${next.mode === "live" ? "Live" : "Test"} · ${next.health.accountName || next.keyHint})` });
    }
    const pub = this.publicStripeConfig(origin);
    return webhookAction ? { ...pub, webhookAction } : pub;
  }

  /** Explicitly checks permissions and creates/reconciles/replaces the Stripe webhook endpoint. */
  async setupStripeWebhook({ replaceExisting = false } = {}, origin = "") {
    this.needEncryptionKey();
    const apiKey = this.apiKey();
    if (!apiKey) throw new PaymentsError("Collega prima una chiave API Stripe.", 409);
    const cfg = this.rawConfig();
    const next = { ...cfg, updatedAt: new Date(this.now()).toISOString() };
    if (next.webhookReason === "removed_by_user") next.webhookReason = "";
    const result = await this.ensureStripeWebhook(next, {
      apiKey,
      origin,
      replaceExisting: replaceExisting === true,
      forceCreate: true,
      preserveManual: replaceExisting !== true,
    });
    this.saveConfig(next);
    return { ...this.publicStripeConfig(origin), webhookAction: result.outcome };
  }

  async syncBuiltInSkill(agents, user = null) {
    if (!this.skills?.installBuiltIn) return [];
    const results = [];
    const by = user ? { kind: "user", id: user.id || "", name: user.name || user.email || "" } : { kind: "system", id: "payments", name: "Cora" };
    for (const agent of agents) {
      try {
        if (this.skills.find(agent.id, "stripe")) continue;
        await this.skills.installBuiltIn(agent, "stripe", by);
        results.push({ agentId: agent.id, installed: true });
      } catch (error) {
        results.push({ agentId: agent.id, installed: false, error: error.message });
      }
    }
    return results;
  }

  async updateAgents(agentsList, { syncSkill = true } = {}, user = null, origin = "") {
    const cfg = this.rawConfig();
    const next = { ...cfg, agents: this.cleanAgents(agentsList), updatedAt: new Date(this.now()).toISOString() };
    this.saveConfig(next);
    if (syncSkill) {
      const target = this.store.agents().filter((agent) => (agent.sealed ? next.agents.includes(agent.id) : next.agents.includes("*") || next.agents.includes(agent.id)));
      await this.syncBuiltInSkill(target, user);
    }
    return this.publicStripeConfig(origin);
  }

  async checkStripe(origin = "") {
    const apiKey = this.apiKey();
    if (!apiKey) throw new PaymentsError("Collega prima una chiave API Stripe.", 409);
    const cfg = this.rawConfig();
    const prevStatus = cfg.health?.status;
    const classified = classifyStripeKey(apiKey);
    const health = await this.probeStripeKey(apiKey, classified);
    cfg.health = health;
    let webhookAction = "";
    if (health.status !== "error") {
      cfg.mode = health.livemode ? "live" : "test";
      const now = this.now();
      if (cfg.webhookManaged && cfg.webhookEndpointId) {
        try {
          const ep = await this.stripe(`/webhook_endpoints/${encodeURIComponent(cfg.webhookEndpointId)}`, { method: "GET" }, apiKey);
          cfg.webhookCheckedAt = now;
          if (ep?.status !== "enabled") {
            cfg.webhookStatus = "error";
            cfg.webhookReason = "endpoint_disabled";
            cfg.webhookError = "L'endpoint webhook è disabilitato su Stripe.";
          } else {
            cfg.webhookStatus = "active_auto";
            cfg.webhookReason = "";
            cfg.webhookError = "";
          }
        } catch (error) {
          cfg.webhookCheckedAt = now;
          if (error?.status === 404) {
            cfg.webhookStatus = "error";
            cfg.webhookReason = "deleted_on_stripe";
            cfg.webhookError = "L'endpoint webhook è stato eliminato su Stripe.";
          } else if (isStripePermissionError(error)) {
            cfg.webhookCanAuto = false;
          }
        }
      } else if (!cfg.webhookSealed && cfg.webhookReason !== "removed_by_user") {
        const res = await this.ensureStripeWebhook(cfg, { apiKey, origin, replaceExisting: false, preserveManual: true });
        webhookAction = res.outcome;
      }
    }
    cfg.updatedAt = new Date(this.now()).toISOString();
    this.saveConfig(cfg);
    if (prevStatus !== health.status) {
      this.log({ type: health.status === "error" ? "error" : "settings", text: `Stripe: stato chiave ${health.status}${health.error ? ` (${health.error})` : ""}` });
    }
    const pub = this.publicStripeConfig(origin);
    return webhookAction ? { ...pub, webhookAction } : pub;
  }

  async disconnectStripe(user = null, origin = "") {
    const cfg = this.rawConfig();
    const apiKey = this.apiKey();
    if (cfg.webhookManaged && cfg.webhookEndpointId && apiKey) {
      await this.deleteManagedStripeWebhook(cfg.webhookEndpointId, apiKey);
    }
    const next = {
      ...defaultConfig(),
      accessEmail: cfg.accessEmail,
      agents: cfg.agents,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.saveConfig(next);
    this.log({ type: "settings", text: "Stripe scollegato" });
    return this.publicStripeConfig(origin);
  }

  // ==================== EMBED PAYWALL ====================

  expireTimedPasses(now = this.now()) {
    this.store.db.prepare("UPDATE embed_payments SET status = 'expired', updated_at = ? WHERE status = 'active' AND mode = 'timed' AND expires_at > 0 AND expires_at <= ?").run(now, now);
  }

  rowToAccess(row, now = this.now()) {
    if (!row) return null;
    const expired = row.status === "expired" || (row.status === "active" && row.mode === "timed" && row.expires_at > 0 && row.expires_at <= now);
    const status = expired ? "expired" : row.status;
    return {
      id: row.id,
      agentId: row.agent_id,
      visitor: row.visitor,
      email: row.email,
      name: row.name,
      mode: row.mode,
      durationHours: row.duration_hours,
      amountCents: row.amount_cents,
      currency: row.currency,
      status,
      source: row.source,
      livemode: Boolean(row.livemode),
      stripeSessionId: row.stripe_session_id,
      stripePaymentIntent: row.stripe_payment_intent,
      accessCodeHint: row.access_code_hint,
      emailStatus: row.email_status,
      emailSentAt: row.email_sent_at,
      emailError: row.email_error,
      createdAt: row.created_at,
      paidAt: row.paid_at,
      expiresAt: row.expires_at,
      remainingMs: status === "active" && row.mode === "timed" && row.expires_at > 0 ? Math.max(0, row.expires_at - now) : 0,
      revokedAt: row.revoked_at,
    };
  }

  linkVisitorToPayment(paymentId, agentId, visitor, at = this.now()) {
    if (!paymentId || !agentId || !visitor) return;
    this.store.db.prepare("INSERT OR REPLACE INTO embed_payment_visitors (payment_id, agent_id, visitor, linked_at) VALUES (?, ?, ?, ?)").run(String(paymentId), String(agentId), String(visitor), at);
  }

  /** Evaluates whether a visitor (with optional access token) is unlocked on a paywalled embed. */
  accessStatus(agentId, visitor, accessToken = "", paywallConfig = null) {
    if (!paywallConfig?.enabled) return { required: false, unlocked: true, expired: false };
    const now = this.now();
    this.expireTimedPasses(now);
    const cleanToken = extractAccessCode(accessToken);

    if (cleanToken) {
      const hash = sha256(cleanToken);
      const byToken = this.store.db.prepare("SELECT * FROM embed_payments WHERE agent_id = ? AND access_hash = ? LIMIT 1").get(String(agentId), hash);
      if (byToken) {
        const view = this.rowToAccess(byToken, now);
        if (view.status === "active") {
          if (visitor) this.linkVisitorToPayment(byToken.id, agentId, visitor, now);
          return { required: true, unlocked: true, expired: false, paymentId: view.id, mode: view.mode, durationHours: view.durationHours, expiresAt: view.expiresAt, remainingMs: view.remainingMs, email: view.email, paidAt: view.paidAt };
        }
        if (view.status === "expired") {
          return { required: true, unlocked: false, expired: true, paymentId: view.id, mode: view.mode, expiresAt: view.expiresAt, email: view.email };
        }
      }
    }

    if (visitor) {
      const linked = this.store.db.prepare(`
        SELECT p.* FROM embed_payments p
        LEFT JOIN embed_payment_visitors v ON v.payment_id = p.id AND v.visitor = ?
        WHERE p.agent_id = ? AND (p.visitor = ? OR v.visitor IS NOT NULL)
          AND p.status IN ('active', 'expired')
        ORDER BY CASE p.status WHEN 'active' THEN 0 ELSE 1 END, p.paid_at DESC, p.created_at DESC
        LIMIT 1
      `).get(String(visitor), String(agentId), String(visitor));
      if (linked) {
        const view = this.rowToAccess(linked, now);
        if (view.status === "active") {
          return { required: true, unlocked: true, expired: false, paymentId: view.id, mode: view.mode, durationHours: view.durationHours, expiresAt: view.expiresAt, remainingMs: view.remainingMs, email: view.email, paidAt: view.paidAt };
        }
        if (view.status === "expired") {
          return { required: true, unlocked: false, expired: true, paymentId: view.id, mode: view.mode, expiresAt: view.expiresAt, email: view.email };
        }
      }
    }

    return { required: true, unlocked: false, expired: false };
  }

  async createPaywallCheckout({ agent, paywall, visitor, email = "", origin = "", embedPath = "" }) {
    if (!paywall?.enabled) throw new PaymentsError("Il paywall non è attivo per questo agente.", 409);
    if (!this.readyForPaywall()) throw new PaymentsError("Pagamenti temporaneamente non disponibili.", 503);
    const cleanedEmail = email ? cleanEmail(email) : "";
    if (email && !cleanedEmail) throw new PaymentsError("Controlla l'indirizzo email.", 400);
    const base = String(origin || this.instanceUrl || "").replace(/\/+$/, "");
    if (!base) throw new PaymentsError("Indirizzo pubblico dello spazio non disponibile.", 500);
    const path = embedPath || `/embed/${agent.id}`;
    const paymentId = `ep_${randomBytes(8).toString("hex")}`;
    const now = this.now();
    const productName = paywall.title || `${agent.name} · Chat access`;
    const productDesc = paywall.description
      || (paywall.mode === "timed" ? `Timed chat access (${paywall.durationHours}h)` : "One-time permanent chat access");

    const params = {
      mode: "payment",
      customer_creation: "if_required",
      ...(cleanedEmail ? { customer_email: cleanedEmail } : {}),
      line_items: [{
        quantity: 1,
        price_data: {
          currency: paywall.currency,
          unit_amount: paywall.amountCents,
          product_data: { name: productName.slice(0, 120), description: productDesc.slice(0, 400) },
        },
      }],
      metadata: {
        cora_kind: "embed_paywall",
        cora_embed_payment_id: paymentId,
        cora_agent_id: agent.id,
        cora_visitor: String(visitor || ""),
        cora_mode: paywall.mode,
        cora_duration_hours: String(paywall.mode === "timed" ? paywall.durationHours : 0),
      },
      success_url: `${base}${path}?paywall=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${base}${path}?paywall=cancel`,
    };

    const { data: session } = await this.stripeCreateWithManagedFallback("/checkout/sessions", params, {
      allowFallback: true,
      idempotencyKey: `cora-pw-${paymentId}`,
    });
    if (!session?.id || !session?.url) throw new PaymentsError("Stripe non ha restituito l'URL di pagamento.", 502);

    this.store.db.prepare(`
      INSERT INTO embed_payments (id, agent_id, visitor, email, name, mode, duration_hours, amount_cents, currency, status, source, livemode, stripe_session_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, 'pending', 'stripe', ?, ?, ?, ?)
    `).run(
      paymentId,
      agent.id,
      String(visitor || ""),
      cleanedEmail,
      paywall.mode,
      paywall.mode === "timed" ? paywall.durationHours : 0,
      paywall.amountCents,
      paywall.currency,
      session.livemode ? 1 : 0,
      session.id,
      now,
      now,
    );

    return { paymentId, sessionId: session.id, checkoutUrl: session.url };
  }

  decryptAccessToken(row) {
    if (!row?.access_sealed || !this.key) return "";
    try { return unsealValue(this.key, row.access_sealed, `embed_access.${row.id}`); } catch { return ""; }
  }

  accessUrlFor(embedToken, rawCode, origin = "") {
    const base = String(origin || this.instanceUrl || "").replace(/\/+$/, "");
    const path = `/embed/${embedToken}?access=${encodeURIComponent(rawCode)}`;
    return base ? `${base}${path}` : path;
  }

  async activateEmbedPayment(paymentId, {
    email = "",
    name = "",
    paymentIntent = "",
    customerId = "",
    livemode = null,
    origin = "",
    embedToken = "",
    agent = null,
    embeds = null,
    sendEmail = true,
  } = {}) {
    const row = this.store.db.prepare("SELECT * FROM embed_payments WHERE id = ?").get(String(paymentId));
    if (!row) return null;
    const now = this.now();
    let rawCode = this.decryptAccessToken(row);
    const resolvedAgent = agent || this.store.agent(row.agent_id);
    const resolvedToken = embedToken || embeds?.config(row.agent_id)?.token || "";
    const finalEmail = cleanEmail(email) || row.email || "";
    const finalName = String(name || row.name || "").trim().slice(0, 80);

    if (row.status === "pending") {
      this.needEncryptionKey();
      rawCode = `cp_${randomBytes(24).toString("base64url")}`;
      const hash = sha256(rawCode);
      const sealed = sealValue(this.key, rawCode, `embed_access.${row.id}`);
      const expiresAt = row.mode === "timed" ? now + (Math.max(1, row.duration_hours || 24) * 3600000) : 0;
      const updated = this.store.db.prepare(`
        UPDATE embed_payments
        SET status = 'active',
            email = CASE WHEN ? != '' THEN ? ELSE email END,
            name = CASE WHEN ? != '' THEN ? ELSE name END,
            stripe_payment_intent = CASE WHEN ? != '' THEN ? ELSE stripe_payment_intent END,
            stripe_customer_id = CASE WHEN ? != '' THEN ? ELSE stripe_customer_id END,
            livemode = COALESCE(?, livemode),
            access_hash = ?,
            access_sealed = ?,
            access_code_hint = ?,
            paid_at = ?,
            expires_at = ?,
            updated_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(
        finalEmail, finalEmail,
        finalName, finalName,
        String(paymentIntent || ""), String(paymentIntent || ""),
        String(customerId || ""), String(customerId || ""),
        livemode === null ? null : (livemode ? 1 : 0),
        hash,
        sealed,
        rawCode.slice(-6),
        now,
        expiresAt,
        now,
        row.id,
      );
      if (updated.changes > 0) {
        if (row.visitor) {
          this.linkVisitorToPayment(row.id, row.agent_id, row.visitor, now);
          embeds?.recordPaidContact?.(row.agent_id, row.visitor, { email: finalEmail, name: finalName });
        }
        this.log({
          type: "embed",
          agentId: row.agent_id,
          text: `paywall sbloccato (${formatMinorAmount(row.amount_cents, row.currency)} · ${row.mode === "timed" ? `${row.duration_hours}h` : "una tantum"}${finalEmail ? ` · ${finalEmail}` : ""})`,
        });
      }
    }

    const fresh = this.store.db.prepare("SELECT * FROM embed_payments WHERE id = ?").get(String(paymentId));
    rawCode = this.decryptAccessToken(fresh) || rawCode;
    const shouldEmail = sendEmail && fresh.status === "active" && fresh.email && fresh.email_status === "not_sent" && (fresh.mode === "lifetime" || embeds?.config(fresh.agent_id)?.paywall?.sendAccessEmail !== false);
    if (shouldEmail && resolvedToken) {
      await this.sendAccessEmail(fresh.id, { origin, agent: resolvedAgent, embedToken: resolvedToken });
    }
    const finalRow = this.store.db.prepare("SELECT * FROM embed_payments WHERE id = ?").get(String(paymentId));
    return {
      record: this.rowToAccess(finalRow, now),
      accessCode: rawCode,
      accessLink: rawCode && resolvedToken ? this.accessUrlFor(resolvedToken, rawCode, origin) : "",
    };
  }

  async sendAccessEmail(paymentId, { origin = "", agent = null, embedToken = "" } = {}) {
    const row = this.store.db.prepare("SELECT * FROM embed_payments WHERE id = ?").get(String(paymentId));
    if (!row) throw new PaymentsError("Accesso non trovato.", 404);
    if (row.status !== "active") throw new PaymentsError("Questo accesso non è attivo.", 409);
    if (!row.email) throw new PaymentsError("Nessun indirizzo email associato a questo accesso.", 400);
    const rawCode = this.decryptAccessToken(row);
    if (!rawCode) throw new PaymentsError("Codice di accesso non disponibile.", 409);
    const resolvedAgent = agent || this.store.agent(row.agent_id);
    const token = embedToken || "";
    const link = token ? this.accessUrlFor(token, rawCode, origin) : "";
    const delivery = this.resolveEmailDelivery(resolvedAgent);
    const now = this.now();

    if (!delivery.ready) {
      this.store.db.prepare("UPDATE embed_payments SET email_status = 'unconfigured', email_error = ?, updated_at = ? WHERE id = ?")
        .run("Nessun dominio email verificato configurato in Impostazioni → Pagamenti.", now, row.id);
      return { sent: false, status: "unconfigured", error: "Nessun dominio email verificato configurato in Impostazioni → Pagamenti." };
    }

    const english = (resolvedAgent?.language || this.store.settings?.language) === "en";
    const agentName = resolvedAgent?.name || "Agent";
    const price = row.amount_cents > 0 ? formatMinorAmount(row.amount_cents, row.currency, english ? "en-GB" : "it-IT") : "";
    const expiresText = row.mode === "timed" && row.expires_at
      ? new Date(row.expires_at).toLocaleString(english ? "en-GB" : "it-IT", { dateStyle: "medium", timeStyle: "short" })
      : "";
    const subject = english ? `Your access to ${agentName}` : `Il tuo accesso a ${agentName}`;
    const accessTypeLine = row.mode === "timed"
      ? (english ? `Timed access valid until ${expiresText}.` : `Accesso a tempo valido fino al ${expiresText}.`)
      : (english ? "One-time permanent access. Keep this email to reopen the chat from any device." : "Accesso permanente una tantum. Conserva questa email per riaprire la chat da qualsiasi dispositivo.");
    const text = [
      english ? `Hi${row.name ? ` ${row.name}` : ""},` : `Ciao${row.name ? ` ${row.name}` : ""},`,
      "",
      english ? `Your access to ${agentName} is ready${price ? ` (${price})` : ""}.` : `Il tuo accesso a ${agentName} è attivo${price ? ` (${price})` : ""}.`,
      accessTypeLine,
      "",
      link ? `${english ? "Open chat" : "Apri la chat"}: ${link}` : "",
      `${english ? "Access code (for embedded chat)" : "Codice di accesso (per la chat incorporata)"}: ${rawCode}`,
    ].filter(Boolean).join("\n");
    const html = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#f5f3ec;color:#0f1a3d;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:28px 16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:540px;margin:auto;background:#ffffff;border:1px solid #e4e1d8;border-radius:14px"><tr><td style="padding:28px"><h1 style="margin:0 0 12px;font-size:21px;line-height:1.3;color:#0f1a3d">${escHtml(subject)}</h1><p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#27304d">${escHtml(english ? `Your access to ${agentName} is ready${price ? ` (${price})` : ""}.` : `Il tuo accesso a ${agentName} è attivo${price ? ` (${price})` : ""}.`)}</p><p style="margin:0 0 20px;font-size:14px;line-height:1.55;color:#525b76">${escHtml(accessTypeLine)}</p>${link ? `<p style="margin:0 0 22px"><a href="${escHtml(link)}" style="display:inline-block;background:#264cd6;color:#ffffff;text-decoration:none;border-radius:8px;padding:12px 20px;font-weight:600;font-size:15px">${escHtml(english ? "Open chat" : "Apri la chat")}</a></p>` : ""}<p style="margin:0 0 6px;font-size:12px;color:#6b7280">${escHtml(english ? "Access code (if you open the chat inside a website):" : "Codice di accesso (se apri la chat dentro un sito):")}</p><p style="margin:0;padding:10px 12px;background:#f5f3ec;border:1px solid #e4e1d8;border-radius:8px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;word-break:break-all;color:#0f1a3d">${escHtml(rawCode)}</p></td></tr></table></td></tr></table></body></html>`;

    try {
      if (this.emailSender) {
        await this.emailSender({ to: row.email, from: delivery.from, subject, text, html, paymentId: row.id, link, code: rawCode });
      } else {
        await this.mailDomains.sendTransactional({
          domainId: delivery.domainId,
          local: delivery.local,
          fromName: delivery.fromName || agentName,
          to: row.email,
          subject,
          text,
          html,
        });
      }
      this.store.db.prepare("UPDATE embed_payments SET email_status = 'sent', email_sent_at = ?, email_error = '', updated_at = ? WHERE id = ?").run(now, now, row.id);
      return { sent: true, status: "sent", from: delivery.from };
    } catch (error) {
      const msg = String(error?.message || "Invio email non riuscito.").slice(0, 300);
      this.store.db.prepare("UPDATE embed_payments SET email_status = 'failed', email_error = ?, updated_at = ? WHERE id = ?").run(msg, now, row.id);
      return { sent: false, status: "failed", error: msg };
    }
  }

  async verifyPaywallSession({ agent, paywall, visitor, sessionId, origin = "", embedToken = "", embeds = null }) {
    const cleanId = String(sessionId || "").trim();
    if (!/^cs_[A-Za-z0-9_]{8,200}$/.test(cleanId)) throw new PaymentsError("Sessione di pagamento non valida.", 400);
    const row = this.store.db.prepare("SELECT * FROM embed_payments WHERE agent_id = ? AND stripe_session_id = ? LIMIT 1").get(agent.id, cleanId);
    if (!row) throw new PaymentsError("Pagamento non trovato.", 404);
    const now = this.now();

    if (row.status === "active") {
      if (visitor) this.linkVisitorToPayment(row.id, agent.id, visitor, now);
      const access = this.accessStatus(agent.id, visitor, "", paywall);
      const rawCode = this.decryptAccessToken(row);
      return {
        paid: access.unlocked,
        status: access.unlocked ? "active" : "expired",
        access,
        accessCode: access.unlocked && row.visitor === visitor ? rawCode : "",
        accessLink: access.unlocked && row.visitor === visitor && rawCode && embedToken ? this.accessUrlFor(embedToken, rawCode, origin) : "",
        emailStatus: row.email_status,
        email: row.email,
      };
    }

    const session = await this.stripe(`/checkout/sessions/${encodeURIComponent(cleanId)}`, { method: "GET" });
    if (session.payment_status === "paid" || (session.status === "complete" && Number(session.amount_total) === 0)) {
      const activated = await this.activateEmbedPayment(row.id, {
        email: session.customer_details?.email || session.customer_email || "",
        name: session.customer_details?.name || "",
        paymentIntent: typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id || "",
        customerId: typeof session.customer === "string" ? session.customer : session.customer?.id || "",
        livemode: Boolean(session.livemode),
        origin,
        embedToken,
        agent,
        embeds,
        sendEmail: true,
      });
      if (visitor) this.linkVisitorToPayment(row.id, agent.id, visitor, now);
      const access = this.accessStatus(agent.id, visitor, "", paywall);
      return {
        paid: true,
        status: "active",
        access,
        accessCode: activated?.accessCode || "",
        accessLink: activated?.accessLink || "",
        emailStatus: activated?.record?.emailStatus || "not_sent",
        email: activated?.record?.email || "",
      };
    }

    if (session.status === "expired") {
      this.store.db.prepare("UPDATE embed_payments SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'").run(now, row.id);
      return { paid: false, status: "expired", access: this.accessStatus(agent.id, visitor, "", paywall) };
    }

    return { paid: false, status: session.status || "open", access: this.accessStatus(agent.id, visitor, "", paywall) };
  }

  redeemAccess({ agentId, visitor, code, paywall }) {
    const cleanCode = extractAccessCode(code);
    if (!cleanCode) throw new PaymentsError("Codice o link di accesso non valido.", 400);
    const now = this.now();
    this.expireTimedPasses(now);
    const row = this.store.db.prepare("SELECT * FROM embed_payments WHERE agent_id = ? AND access_hash = ? LIMIT 1").get(String(agentId), sha256(cleanCode));
    if (!row) throw new PaymentsError("Codice di accesso non trovato o revocato.", 404);
    const view = this.rowToAccess(row, now);
    if (view.status === "expired") throw new PaymentsError("Questo accesso a tempo è scaduto.", 410);
    if (view.status !== "active") throw new PaymentsError("Questo accesso non è più attivo.", 403);
    if (visitor) this.linkVisitorToPayment(row.id, agentId, visitor, now);
    return {
      access: this.accessStatus(agentId, visitor, cleanCode, paywall),
      accessCode: cleanCode,
      email: view.email,
    };
  }

  async resendAccessByEmail({ agent, email, origin = "", embedToken = "" }) {
    const cleaned = cleanEmail(email);
    if (!cleaned) throw new PaymentsError("Inserisci un indirizzo email valido.", 400);
    const now = this.now();
    const key = `${agent.id}:${cleaned}`;
    const recent = (this.resendRates.get(key) || []).filter((ts) => now - ts < 15 * 60 * 1000);
    if (recent.length >= 3) throw new PaymentsError("Troppi invii ravvicinati. Riprova tra qualche minuto.", 429);
    recent.push(now);
    this.resendRates.set(key, recent);

    this.expireTimedPasses(now);
    const row = this.store.db.prepare(`
      SELECT * FROM embed_payments
      WHERE agent_id = ? AND lower(email) = ? AND status = 'active'
      ORDER BY CASE mode WHEN 'lifetime' THEN 0 ELSE 1 END, paid_at DESC, created_at DESC
      LIMIT 1
    `).get(agent.id, cleaned);
    if (row) {
      await this.sendAccessEmail(row.id, { origin, agent, embedToken });
    }
    return { ok: true };
  }

  async grantManualAccess({ agent, email = "", name = "", mode = "lifetime", durationHours = 24, sendEmail = true, origin = "", embedToken = "", user = null }) {
    this.needEncryptionKey();
    if (!EMBED_PAYWALL_MODES.includes(mode)) throw new PaymentsError("Modalità non valida.");
    const cleanedEmail = email ? cleanEmail(email) : "";
    if (email && !cleanedEmail) throw new PaymentsError("Indirizzo email non valido.");
    if (sendEmail && !cleanedEmail) throw new PaymentsError("Per inviare l'email di accesso serve un indirizzo email.");
    const hours = mode === "timed" ? Number(durationHours) : 0;
    if (mode === "timed" && (!Number.isInteger(hours) || hours < EMBED_PAYWALL_LIMITS.minHours || hours > EMBED_PAYWALL_LIMITS.maxHours)) {
      throw new PaymentsError("Durata non valida: scegli da 1 a 8760 ore.");
    }
    const id = `ep_${randomBytes(8).toString("hex")}`;
    const now = this.now();
    const rawCode = `cp_${randomBytes(24).toString("base64url")}`;
    const expiresAt = mode === "timed" ? now + hours * 3600000 : 0;
    this.store.db.prepare(`
      INSERT INTO embed_payments (id, agent_id, visitor, email, name, mode, duration_hours, amount_cents, currency, status, source, livemode, access_hash, access_sealed, access_code_hint, email_status, created_at, paid_at, expires_at, updated_at)
      VALUES (?, ?, '', ?, ?, ?, ?, 0, 'eur', 'active', 'manual', 0, ?, ?, ?, 'not_sent', ?, ?, ?, ?)
    `).run(
      id,
      agent.id,
      cleanedEmail,
      String(name || "").trim().slice(0, 80),
      mode,
      hours,
      sha256(rawCode),
      sealValue(this.key, rawCode, `embed_access.${id}`),
      rawCode.slice(-6),
      now,
      now,
      expiresAt,
      now,
    );
    if (sendEmail && cleanedEmail && embedToken) {
      await this.sendAccessEmail(id, { origin, agent, embedToken });
    }
    const row = this.store.db.prepare("SELECT * FROM embed_payments WHERE id = ?").get(id);
    this.log({ type: "embed", agentId: agent.id, text: `accesso manuale concesso (${mode === "timed" ? `${hours}h` : "una tantum"}${cleanedEmail ? ` · ${cleanedEmail}` : ""})` });
    return {
      record: this.rowToAccess(row, now),
      accessCode: rawCode,
      accessLink: embedToken ? this.accessUrlFor(embedToken, rawCode, origin) : "",
    };
  }

  revokeAccess(paymentId) {
    const row = this.store.db.prepare("SELECT * FROM embed_payments WHERE id = ?").get(String(paymentId));
    if (!row) throw new PaymentsError("Accesso non trovato.", 404);
    const now = this.now();
    this.store.db.prepare("UPDATE embed_payments SET status = 'revoked', access_hash = '', access_sealed = '', revoked_at = ?, updated_at = ? WHERE id = ?").run(now, now, row.id);
    this.store.db.prepare("DELETE FROM embed_payment_visitors WHERE payment_id = ?").run(row.id);
    this.log({ type: "embed", agentId: row.agent_id, text: `accesso revocato (${row.email || row.id})` });
    return this.rowToAccess(this.store.db.prepare("SELECT * FROM embed_payments WHERE id = ?").get(row.id), now);
  }

  accessLinkForOwner(paymentId, { origin = "", embedToken = "" } = {}) {
    const row = this.store.db.prepare("SELECT * FROM embed_payments WHERE id = ?").get(String(paymentId));
    if (!row) throw new PaymentsError("Accesso non trovato.", 404);
    if (row.status !== "active") throw new PaymentsError("Questo accesso non è attivo.", 409);
    const rawCode = this.decryptAccessToken(row);
    if (!rawCode) throw new PaymentsError("Link di accesso non disponibile.", 409);
    return {
      id: row.id,
      accessCode: rawCode,
      accessLink: embedToken ? this.accessUrlFor(embedToken, rawCode, origin) : "",
    };
  }

  listAccess({ agentId = "", status = "", mode = "", q = "", limit = 200 } = {}) {
    const now = this.now();
    this.expireTimedPasses(now);
    const where = [];
    const args = [];
    if (agentId) { where.push("agent_id = ?"); args.push(String(agentId)); }
    if (status && ["pending", "active", "expired", "revoked", "refunded"].includes(status)) { where.push("status = ?"); args.push(status); }
    if (mode && EMBED_PAYWALL_MODES.includes(mode)) { where.push("mode = ?"); args.push(mode); }
    const search = String(q || "").trim().toLowerCase();
    if (search) {
      where.push("(lower(email) LIKE ? OR lower(name) LIKE ? OR lower(id) LIKE ? OR lower(visitor) LIKE ?)");
      const like = `%${search}%`;
      args.push(like, like, like, like);
    }
    const max = Math.min(1000, Math.max(1, Number(limit) || 200));
    const sql = `SELECT * FROM embed_payments${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`;
    const rows = this.store.db.prepare(sql).all(...args, max);
    const agentNames = new Map(this.store.agents().map((agent) => [agent.id, agent.name]));
    return rows.map((row) => ({ ...this.rowToAccess(row, now), agentName: agentNames.get(row.agent_id) || row.agent_id }));
  }

  accessCsv(filters = {}) {
    const rows = this.listAccess({ ...filters, limit: 1000 });
    const header = ["id", "agent", "email", "name", "mode", "duration_hours", "amount", "currency", "status", "source", "email_status", "paid_at", "expires_at", "created_at"];
    const lines = [header.join(",")];
    for (const row of rows) {
      lines.push([
        row.id,
        row.agentName,
        row.email,
        row.name,
        row.mode,
        row.durationHours,
        (row.amountCents / 100).toFixed(2),
        row.currency.toUpperCase(),
        row.status,
        row.source,
        row.emailStatus,
        row.paidAt ? new Date(row.paidAt).toISOString() : "",
        row.expiresAt ? new Date(row.expiresAt).toISOString() : "",
        row.createdAt ? new Date(row.createdAt).toISOString() : "",
      ].map(csvCell).join(","));
    }
    return `${lines.join("\r\n")}\r\n`;
  }

  // ==================== WEBHOOK HANDLER ====================

  async handleStripeWebhook(rawBody, signatureHeader, { origin = "", embeds = null } = {}) {
    const secret = this.webhookSecret();
    if (!secret) throw new PaymentsError("Webhook secret Stripe non configurato.", 400);
    if (!verifyStripeSignature(rawBody, signatureHeader, secret, { nowSec: Math.floor(this.now() / 1000) })) {
      throw new PaymentsError("Firma Stripe-Signature non valida.", 400);
    }
    let event;
    try {
      event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody || ""));
    } catch {
      throw new PaymentsError("Payload webhook non valido.", 400);
    }
    const type = String(event?.type || "");
    const obj = event?.data?.object || {};
    const now = this.now();

    if (type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded") {
      const paymentId = obj.metadata?.cora_embed_payment_id;
      if (paymentId) {
        const row = this.store.db.prepare("SELECT * FROM embed_payments WHERE id = ?").get(String(paymentId));
        if (row) {
          const agent = this.store.agent(row.agent_id);
          const embedToken = embeds?.config(row.agent_id)?.token || "";
          await this.activateEmbedPayment(row.id, {
            email: obj.customer_details?.email || obj.customer_email || "",
            name: obj.customer_details?.name || "",
            paymentIntent: typeof obj.payment_intent === "string" ? obj.payment_intent : obj.payment_intent?.id || "",
            customerId: typeof obj.customer === "string" ? obj.customer : obj.customer?.id || "",
            livemode: Boolean(obj.livemode),
            origin,
            embedToken,
            agent,
            embeds,
            sendEmail: true,
          });
        }
      }
      if (obj.id) {
        this.store.db.prepare("UPDATE payment_records SET status = 'complete', updated_at = ? WHERE stripe_id = ?").run(now, String(obj.id));
      }
    } else if (type === "checkout.session.expired") {
      const paymentId = obj.metadata?.cora_embed_payment_id;
      if (paymentId) {
        this.store.db.prepare("UPDATE embed_payments SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'").run(now, String(paymentId));
      }
    } else if (type === "charge.refunded") {
      const pi = typeof obj.payment_intent === "string" ? obj.payment_intent : obj.payment_intent?.id || "";
      if (pi && obj.refunded === true) {
        const rows = this.store.db.prepare("SELECT id, agent_id, email FROM embed_payments WHERE stripe_payment_intent = ? AND status = 'active'").all(pi);
        for (const row of rows) {
          this.store.db.prepare("UPDATE embed_payments SET status = 'refunded', access_hash = '', access_sealed = '', revoked_at = ?, updated_at = ? WHERE id = ?").run(now, now, row.id);
          this.store.db.prepare("DELETE FROM embed_payment_visitors WHERE payment_id = ?").run(row.id);
          this.log({ type: "embed", agentId: row.agent_id, text: `accesso revocato per rimborso Stripe (${row.email || row.id})` });
        }
      }
    } else if (type.startsWith("customer.subscription.") && obj.id) {
      this.store.db.prepare("UPDATE payment_records SET status = ?, updated_at = ? WHERE kind = 'subscription' AND stripe_id = ?")
        .run(String(obj.status || "updated"), now, String(obj.id));
    }

    return { received: true, type };
  }

  // ==================== PAYMENT RECORDS, LINKS & SUBSCRIPTIONS ====================

  recordPaymentObject({ kind, stripeId = "", url = "", title = "", amountCents = 0, currency = "eur", interval = "", customerEmail = "", status = "active", livemode = false, actor = null, metadata = {}, createdAt = 0 }) {
    const id = `pr_${randomBytes(8).toString("hex")}`;
    const now = this.now();
    const ts = Number(createdAt) > 0 ? Math.round(Number(createdAt)) : now;
    this.store.db.prepare(`
      INSERT INTO payment_records (id, kind, stripe_id, url, title, amount_cents, currency, interval, customer_email, status, livemode, created_by_kind, created_by_id, created_by_name, metadata, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (kind, stripe_id) WHERE stripe_id != '' DO UPDATE SET
        url = CASE WHEN excluded.url != '' THEN excluded.url ELSE payment_records.url END,
        title = CASE WHEN excluded.title != '' AND (payment_records.title = '' OR payment_records.title = payment_records.stripe_id) THEN excluded.title ELSE payment_records.title END,
        amount_cents = CASE WHEN excluded.amount_cents > 0 THEN excluded.amount_cents ELSE payment_records.amount_cents END,
        currency = CASE WHEN excluded.amount_cents > 0 AND excluded.currency != '' THEN excluded.currency ELSE payment_records.currency END,
        interval = CASE WHEN excluded.interval != '' THEN excluded.interval ELSE payment_records.interval END,
        customer_email = CASE WHEN excluded.customer_email != '' THEN excluded.customer_email ELSE payment_records.customer_email END,
        status = excluded.status,
        livemode = excluded.livemode,
        created_by_kind = CASE WHEN payment_records.created_by_name = '' AND excluded.created_by_name != '' THEN excluded.created_by_kind ELSE payment_records.created_by_kind END,
        created_by_id = CASE WHEN payment_records.created_by_name = '' AND excluded.created_by_name != '' THEN excluded.created_by_id ELSE payment_records.created_by_id END,
        created_by_name = CASE WHEN payment_records.created_by_name = '' AND excluded.created_by_name != '' THEN excluded.created_by_name ELSE payment_records.created_by_name END,
        updated_at = excluded.updated_at
    `).run(
      id,
      kind,
      String(stripeId || ""),
      String(url || ""),
      String(title || "").slice(0, 160),
      Number(amountCents) || 0,
      normalizeCurrency(currency) || "eur",
      String(interval || ""),
      cleanEmail(customerEmail),
      String(status || "active"),
      livemode ? 1 : 0,
      String(actor?.kind || ""),
      String(actor?.id || ""),
      String(actor?.name || "").slice(0, 120),
      JSON.stringify(metadata || {}),
      ts,
      now,
    );
  }

  localRecords(kind = "", limit = 100) {
    const rows = kind
      ? this.store.db.prepare("SELECT * FROM payment_records WHERE kind = ? ORDER BY created_at DESC LIMIT ?").all(kind, limit)
      : this.store.db.prepare("SELECT * FROM payment_records ORDER BY created_at DESC LIMIT ?").all(limit);
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      stripeId: row.stripe_id,
      url: row.url,
      title: row.title,
      amountCents: row.amount_cents,
      currency: row.currency,
      interval: row.interval,
      customerEmail: row.customer_email,
      status: row.status,
      livemode: Boolean(row.livemode),
      createdBy: row.created_by_name ? { kind: row.created_by_kind, id: row.created_by_id, name: row.created_by_name } : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  /** Helper: ensures a Stripe Price id from either an existing price_id or inline name + amount + currency (+ optional recurring interval). */
  async resolveOrCreatePrice({ priceId = "", name = "", description = "", amount = null, amountCents = null, currency = "", interval = "", intervalCount = 1, taxCode = "" }) {
    if (priceId) {
      const price = await this.stripe(`/prices/${encodeURIComponent(String(priceId).trim())}`, {
        method: "GET",
        params: { expand: ["product"] },
      });
      const productName = typeof price.product === "object" && price.product ? String(price.product.name || "") : "";
      return {
        priceId: price.id,
        amountCents: Number(price.unit_amount) || 0,
        currency: String(price.currency || "eur").toLowerCase(),
        interval: price.recurring?.interval || "",
        title: name || productName || price.nickname || price.id,
      };
    }
    const cleanName = String(name || "").trim().slice(0, 120);
    if (!cleanName) throw new PaymentsError("Serve il nome del pagamento/prodotto (name) oppure un price_id esistente.", 400);
    const cur = normalizeCurrency(currency || this.rawConfig().health?.defaultCurrency || "eur");
    if (!cur) throw new PaymentsError("Valuta non valida (usa codice ISO a 3 lettere, es. eur, usd).", 400);
    const minor = amountCents !== null && amountCents !== undefined && amountCents !== ""
      ? Math.round(Number(amountCents))
      : toMinorUnits(amount, cur);
    if (!Number.isInteger(minor) || minor < 50) throw new PaymentsError("Importo troppo basso (minimo 0,50 nella valuta scelta).", 400);
    const cleanInterval = interval ? String(interval).trim().toLowerCase() : "";
    if (cleanInterval && !INTERVALS.includes(cleanInterval)) {
      throw new PaymentsError(`Intervallo non valido: scegli uno tra ${INTERVALS.join(", ")}.`, 400);
    }
    const count = Math.max(1, Math.min(365, Math.round(Number(intervalCount) || 1)));
    const validTaxCode = cleanTaxCode(taxCode);
    const product = await this.stripe("/products", {
      method: "POST",
      params: {
        name: cleanName,
        ...(description ? { description: String(description).trim().slice(0, 400) } : {}),
        ...(validTaxCode ? { tax_code: validTaxCode } : {}),
      },
    });
    const price = await this.stripe("/prices", {
      method: "POST",
      params: {
        product: product.id,
        currency: cur,
        unit_amount: minor,
        ...(cleanInterval ? { recurring: { interval: cleanInterval, ...(count > 1 ? { interval_count: count } : {}) } } : {}),
      },
    });
    return { priceId: price.id, productId: product.id, amountCents: minor, currency: cur, interval: cleanInterval, title: cleanName };
  }

  async createPaymentLink(input = {}, actor = null) {
    const resolved = await this.resolveOrCreatePrice({
      priceId: input.price_id || input.priceId || "",
      name: input.name || input.title || "",
      description: input.description || "",
      amount: input.amount,
      amountCents: input.amount_cents ?? input.amountCents,
      currency: input.currency || "",
      interval: input.interval || "",
      intervalCount: input.interval_count ?? input.intervalCount ?? 1,
      taxCode: input.tax_code || input.taxCode || "",
    });
    const quantity = Math.max(1, Math.min(999, Math.round(Number(input.quantity) || 1)));
    const redirectUrl = normalizeUrl(input.after_completion_url || input.redirectUrl || "");
    const managedOpt = parseManagedPaymentsOption(input);
    const params = {
      line_items: [{
        price: resolved.priceId,
        quantity,
        ...(input.adjustable_quantity ? { adjustable_quantity: { enabled: true, minimum: 1, maximum: 99 } } : {}),
      }],
      ...(managedOpt ? { managed_payments: managedOpt } : {}),
      ...(input.allow_promotion_codes ? { allow_promotion_codes: true } : {}),
      ...(input.collect_phone ? { phone_number_collection: { enabled: true } } : {}),
      ...(input.collect_billing_address ? { billing_address_collection: "required" } : {}),
      ...(redirectUrl ? { after_completion: { type: "redirect", redirect: { url: redirectUrl } } } : {}),
      metadata: {
        cora_created_by: actor?.name || "Cora",
        ...(actor?.id ? { cora_actor_id: String(actor.id) } : {}),
        ...(input.metadata && typeof input.metadata === "object" ? Object.fromEntries(Object.entries(input.metadata).slice(0, 10).map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 200)])) : {}),
      },
    };
    const { data: created, managedPaymentsFallback } = await this.stripeCreateWithManagedFallback("/payment_links", params, {
      allowFallback: !managedOpt,
    });
    this.recordPaymentObject({
      kind: "payment_link",
      stripeId: created.id,
      url: created.url,
      title: resolved.title,
      amountCents: resolved.amountCents,
      currency: resolved.currency,
      interval: resolved.interval,
      status: created.active ? "active" : "inactive",
      livemode: Boolean(created.livemode),
      actor,
    });
    this.log({ type: "settings", agentId: actor?.kind === "agent" ? actor.id : undefined, text: `link di pagamento creato (${resolved.title} · ${formatMinorAmount(resolved.amountCents, resolved.currency)})` });
    return {
      id: created.id,
      url: created.url,
      active: Boolean(created.active),
      title: resolved.title,
      amountCents: resolved.amountCents,
      currency: resolved.currency,
      interval: resolved.interval,
      priceId: resolved.priceId,
      livemode: Boolean(created.livemode),
      ...(managedPaymentsFallback ? { managedPayments: false } : {}),
    };
  }

  async listPaymentLinks({ active = undefined, limit = 30 } = {}) {
    const localMap = new Map(this.localRecords("payment_link", 200).map((item) => [item.stripeId, item]));
    if (!this.configured) return { configured: false, links: [...localMap.values()] };
    const params = {
      limit: Math.min(100, Math.max(1, Number(limit) || 30)),
      ...(typeof active === "boolean" ? { active } : {}),
      expand: ["data.line_items"],
    };
    const res = await this.stripe("/payment_links", { method: "GET", params });
    const links = (res.data || []).map((item) => {
      const local = localMap.get(item.id);
      const firstLine = item.line_items?.data?.[0];
      const price = firstLine?.price;
      const createdBy = local?.createdBy || (item.metadata?.cora_created_by ? { kind: "cora", id: item.metadata?.cora_actor_id || "", name: item.metadata.cora_created_by } : null);
      const localTitle = local?.title && local.title !== item.id ? local.title : "";
      const mapped = {
        id: item.id,
        url: item.url,
        active: Boolean(item.active),
        title: localTitle || firstLine?.description || price?.nickname || item.id,
        amountCents: Number(price?.unit_amount ?? local?.amountCents ?? 0),
        currency: String(price?.currency || local?.currency || "eur").toLowerCase(),
        interval: price?.recurring?.interval || local?.interval || "",
        livemode: Boolean(item.livemode),
        createdBy,
        createdAt: local?.createdAt || 0,
      };
      this.recordPaymentObject({
        kind: "payment_link",
        stripeId: mapped.id,
        url: mapped.url,
        title: mapped.title,
        amountCents: mapped.amountCents,
        currency: mapped.currency,
        interval: mapped.interval,
        status: mapped.active ? "active" : "inactive",
        livemode: mapped.livemode,
        actor: createdBy,
      });
      return mapped;
    });
    return { configured: true, links };
  }

  async deactivatePaymentLink(stripeId, actor = null) {
    const id = String(stripeId || "").trim();
    if (!/^plink_[A-Za-z0-9_]+$/.test(id)) throw new PaymentsError("ID del payment link non valido (deve iniziare con plink_).", 400);
    const updated = await this.stripe(`/payment_links/${encodeURIComponent(id)}`, { method: "POST", params: { active: false } });
    this.store.db.prepare("UPDATE payment_records SET status = 'inactive', updated_at = ? WHERE kind = 'payment_link' AND stripe_id = ?").run(this.now(), id);
    this.log({ type: "settings", agentId: actor?.kind === "agent" ? actor.id : undefined, text: `link di pagamento disattivato (${id})` });
    return { id: updated.id, url: updated.url, active: Boolean(updated.active) };
  }

  async createCheckoutSession(input = {}, actor = null, origin = "") {
    const isSub = input.mode === "subscription" || Boolean(input.interval);
    const resolved = await this.resolveOrCreatePrice({
      priceId: input.price_id || input.priceId || "",
      name: input.name || input.title || "",
      description: input.description || "",
      amount: input.amount,
      amountCents: input.amount_cents ?? input.amountCents,
      currency: input.currency || "",
      interval: input.interval || (isSub && !input.price_id && !input.priceId ? "month" : ""),
      intervalCount: input.interval_count ?? input.intervalCount ?? 1,
      taxCode: input.tax_code || input.taxCode || "",
    });
    const mode = isSub || resolved.interval ? "subscription" : "payment";
    const email = input.customer_email || input.customerEmail ? cleanEmail(input.customer_email || input.customerEmail) : "";
    if ((input.customer_email || input.customerEmail) && !email) throw new PaymentsError("Indirizzo email cliente non valido.", 400);
    const base = String(origin || this.instanceUrl || "https://usecora.space").replace(/\/+$/, "");
    const successUrl = normalizeUrl(input.success_url || input.successUrl) || `${base}/#/pagamenti?checkout=success`;
    const cancelUrl = normalizeUrl(input.cancel_url || input.cancelUrl) || `${base}/#/pagamenti?checkout=cancel`;
    const trialDays = Math.max(0, Math.min(730, Math.round(Number(input.trial_period_days ?? input.trialDays) || 0)));
    const managedOpt = parseManagedPaymentsOption(input);
    const params = {
      mode,
      ...(email ? { customer_email: email } : {}),
      ...(input.customer_id ? { customer: String(input.customer_id).trim() } : {}),
      line_items: [{ price: resolved.priceId, quantity: Math.max(1, Math.min(999, Math.round(Number(input.quantity) || 1))) }],
      ...(managedOpt ? { managed_payments: managedOpt } : {}),
      ...(mode === "subscription" && trialDays > 0 ? { subscription_data: { trial_period_days: trialDays } } : {}),
      ...(input.allow_promotion_codes ? { allow_promotion_codes: true } : {}),
      success_url: successUrl,
      cancel_url: cancelUrl,
      metadata: {
        cora_created_by: actor?.name || "Cora",
        ...(actor?.id ? { cora_actor_id: String(actor.id) } : {}),
      },
    };
    const { data: session, managedPaymentsFallback } = await this.stripeCreateWithManagedFallback("/checkout/sessions", params, {
      allowFallback: !managedOpt,
    });
    this.recordPaymentObject({
      kind: mode === "subscription" ? "subscription_checkout" : "checkout",
      stripeId: session.id,
      url: session.url || "",
      title: resolved.title,
      amountCents: resolved.amountCents,
      currency: resolved.currency,
      interval: resolved.interval,
      customerEmail: email,
      status: session.status || "open",
      livemode: Boolean(session.livemode),
      actor,
    });
    return {
      id: session.id,
      url: session.url,
      mode,
      status: session.status,
      title: resolved.title,
      amountCents: resolved.amountCents,
      currency: resolved.currency,
      interval: resolved.interval,
      customerEmail: email,
      livemode: Boolean(session.livemode),
      ...(managedPaymentsFallback ? { managedPayments: false } : {}),
    };
  }

  async findOrCreateCustomer({ customerId = "", email = "", name = "" }) {
    if (customerId) return { id: String(customerId).trim(), email: cleanEmail(email) };
    const cleaned = cleanEmail(email);
    if (!cleaned) throw new PaymentsError("Serve customer_email oppure customer_id.", 400);
    const existing = await this.stripe("/customers", { method: "GET", params: { email: cleaned, limit: 1 } });
    if (existing.data?.[0]) return existing.data[0];
    return this.stripe("/customers", { method: "POST", params: { email: cleaned, ...(name ? { name: String(name).trim().slice(0, 120) } : {}) } });
  }

  /**
   * Creates a Stripe subscription:
   * - mode "checkout" (default): returns a ready-to-share Stripe Checkout subscription URL so the customer enters their card securely.
   * - mode "invoice": creates a Stripe Customer (if needed) and a Subscription with collection_method=send_invoice.
   * - mode "charge_automatically": creates a Subscription directly on a customer who already has a default payment method.
   */
  async createSubscription(input = {}, actor = null, origin = "") {
    const mode = ["checkout", "invoice", "charge_automatically"].includes(input.mode) ? input.mode : "checkout";
    const interval = input.interval || (input.price_id || input.priceId ? "" : "month");
    if (mode === "checkout") {
      return this.createCheckoutSession({ ...input, mode: "subscription", interval }, actor, origin);
    }
    const resolved = await this.resolveOrCreatePrice({
      priceId: input.price_id || input.priceId || "",
      name: input.name || input.title || "",
      description: input.description || "",
      amount: input.amount,
      amountCents: input.amount_cents ?? input.amountCents,
      currency: input.currency || "",
      interval,
      intervalCount: input.interval_count ?? input.intervalCount ?? 1,
      taxCode: input.tax_code || input.taxCode || "",
    });
    if (!resolved.interval) throw new PaymentsError("Per un abbonamento serve un prezzo ricorrente (interval: day, week, month o year).", 400);
    const customer = await this.findOrCreateCustomer({
      customerId: input.customer_id || input.customerId || "",
      email: input.customer_email || input.customerEmail || "",
      name: input.customer_name || input.customerName || "",
    });
    const trialDays = Math.max(0, Math.min(730, Math.round(Number(input.trial_period_days ?? input.trialDays) || 0)));
    const daysUntilDue = Math.max(1, Math.min(90, Math.round(Number(input.days_until_due ?? input.daysUntilDue) || 7)));
    const params = {
      customer: customer.id,
      items: [{ price: resolved.priceId, quantity: Math.max(1, Math.min(999, Math.round(Number(input.quantity) || 1))) }],
      collection_method: mode === "invoice" ? "send_invoice" : "charge_automatically",
      ...(mode === "invoice" ? { days_until_due: daysUntilDue } : {}),
      ...(trialDays > 0 ? { trial_period_days: trialDays } : {}),
      expand: ["latest_invoice"],
      metadata: {
        cora_created_by: actor?.name || "Cora",
        ...(actor?.id ? { cora_actor_id: String(actor.id) } : {}),
      },
    };
    const sub = await this.stripe("/subscriptions", { method: "POST", params });
    const invoiceUrl = sub.latest_invoice?.hosted_invoice_url || "";
    this.recordPaymentObject({
      kind: "subscription",
      stripeId: sub.id,
      url: invoiceUrl,
      title: resolved.title,
      amountCents: resolved.amountCents,
      currency: resolved.currency,
      interval: resolved.interval,
      customerEmail: customer.email || input.customer_email || "",
      status: sub.status || "active",
      livemode: Boolean(sub.livemode),
      actor,
    });
    this.log({ type: "settings", agentId: actor?.kind === "agent" ? actor.id : undefined, text: `abbonamento creato (${resolved.title} · ${customer.email || customer.id})` });
    return {
      id: sub.id,
      status: sub.status,
      customerId: customer.id,
      customerEmail: customer.email || "",
      hostedInvoiceUrl: invoiceUrl,
      title: resolved.title,
      amountCents: resolved.amountCents,
      currency: resolved.currency,
      interval: resolved.interval,
      livemode: Boolean(sub.livemode),
    };
  }

  async listSubscriptions({ status = "all", customer = "", email = "", limit = 30 } = {}) {
    const localMap = new Map(this.localRecords("subscription", 200).map((item) => [item.stripeId, item]));
    if (!this.configured) return { configured: false, subscriptions: [...localMap.values()] };
    let customerId = String(customer || "").trim();
    if (!customerId && email) {
      const cleaned = cleanEmail(email);
      if (cleaned) {
        const found = await this.stripe("/customers", { method: "GET", params: { email: cleaned, limit: 1 } });
        if (!found.data?.[0]) return { configured: true, subscriptions: [] };
        customerId = found.data[0].id;
      }
    }
    const params = {
      limit: Math.min(100, Math.max(1, Number(limit) || 30)),
      status: ["active", "past_due", "unpaid", "canceled", "incomplete", "trialing", "paused", "all"].includes(status) ? status : "all",
      ...(customerId ? { customer: customerId } : {}),
      expand: ["data.customer"],
    };
    const res = await this.stripe("/subscriptions", { method: "GET", params });
    const subscriptions = (res.data || []).map((sub) => {
      const local = localMap.get(sub.id);
      const item = sub.items?.data?.[0];
      const price = item?.price;
      const cust = typeof sub.customer === "object" && sub.customer ? sub.customer : null;
      const createdBy = local?.createdBy || (sub.metadata?.cora_created_by ? { kind: "cora", id: sub.metadata?.cora_actor_id || "", name: sub.metadata.cora_created_by } : null);
      const localTitle = local?.title && local.title !== sub.id ? local.title : "";
      const mapped = {
        id: sub.id,
        status: sub.status,
        cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
        customerId: cust?.id || (typeof sub.customer === "string" ? sub.customer : ""),
        customerEmail: cust?.email || local?.customerEmail || "",
        customerName: cust?.name || "",
        title: localTitle || price?.nickname || price?.id || sub.id,
        amountCents: Number(price?.unit_amount ?? local?.amountCents ?? 0),
        currency: String(price?.currency || local?.currency || "eur").toLowerCase(),
        interval: price?.recurring?.interval || local?.interval || "",
        currentPeriodEnd: sub.current_period_end ? sub.current_period_end * 1000 : 0,
        createdAt: sub.created ? sub.created * 1000 : (local?.createdAt || 0),
        livemode: Boolean(sub.livemode),
        createdBy,
      };
      this.recordPaymentObject({
        kind: "subscription",
        stripeId: mapped.id,
        title: mapped.title,
        amountCents: mapped.amountCents,
        currency: mapped.currency,
        interval: mapped.interval,
        customerEmail: mapped.customerEmail,
        status: mapped.status || "active",
        livemode: mapped.livemode,
        actor: createdBy,
        createdAt: mapped.createdAt,
      });
      return mapped;
    });
    return { configured: true, subscriptions };
  }

  async cancelSubscription(stripeId, { immediately = false } = {}, actor = null) {
    const id = String(stripeId || "").trim();
    if (!/^sub_[A-Za-z0-9_]+$/.test(id)) throw new PaymentsError("ID abbonamento non valido (deve iniziare con sub_).", 400);
    const sub = immediately
      ? await this.stripe(`/subscriptions/${encodeURIComponent(id)}`, { method: "DELETE" })
      : await this.stripe(`/subscriptions/${encodeURIComponent(id)}`, { method: "POST", params: { cancel_at_period_end: true } });
    this.store.db.prepare("UPDATE payment_records SET status = ?, updated_at = ? WHERE kind = 'subscription' AND stripe_id = ?").run(sub.status || "canceled", this.now(), id);
    this.log({ type: "settings", agentId: actor?.kind === "agent" ? actor.id : undefined, text: `abbonamento ${immediately ? "annullato subito" : "in chiusura a fine periodo"} (${id})` });
    return { id: sub.id, status: sub.status, cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end) };
  }

  async listProducts({ active = true, limit = 30 } = {}) {
    const res = await this.stripe("/products", { method: "GET", params: { limit: Math.min(100, Math.max(1, Number(limit) || 30)), active, expand: ["data.default_price"] } });
    return (res.data || []).map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description || "",
      active: Boolean(p.active),
      defaultPrice: p.default_price && typeof p.default_price === "object" ? {
        id: p.default_price.id,
        amountCents: Number(p.default_price.unit_amount) || 0,
        currency: String(p.default_price.currency || "").toLowerCase(),
        interval: p.default_price.recurring?.interval || "",
      } : null,
    }));
  }

  async createProduct(input = {}) {
    const name = String(input.name || "").trim().slice(0, 120);
    if (!name) throw new PaymentsError("name is required", 400);
    const taxCode = cleanTaxCode(input.tax_code || input.taxCode || "");
    const hasPrice = input.amount !== undefined || input.amount_cents !== undefined;
    if (hasPrice) {
      const resolved = await this.resolveOrCreatePrice({
        name,
        description: input.description || "",
        amount: input.amount,
        amountCents: input.amount_cents,
        currency: input.currency || "",
        interval: input.interval || "",
        intervalCount: input.interval_count || 1,
        taxCode,
      });
      return { id: resolved.productId, name, priceId: resolved.priceId, amountCents: resolved.amountCents, currency: resolved.currency, interval: resolved.interval };
    }
    const product = await this.stripe("/products", {
      method: "POST",
      params: {
        name,
        ...(input.description ? { description: String(input.description).trim().slice(0, 400) } : {}),
        ...(taxCode ? { tax_code: taxCode } : {}),
      },
    });
    return { id: product.id, name: product.name, description: product.description || "", ...(product.tax_code ? { taxCode: product.tax_code } : {}) };
  }

  async listCustomers({ email = "", limit = 25 } = {}) {
    const params = { limit: Math.min(100, Math.max(1, Number(limit) || 25)), ...(email ? { email: cleanEmail(email) || String(email).trim() } : {}) };
    const res = await this.stripe("/customers", { method: "GET", params });
    return (res.data || []).map((c) => ({ id: c.id, email: c.email || "", name: c.name || "", phone: c.phone || "", created: c.created ? c.created * 1000 : 0 }));
  }

  async createCustomer({ email = "", name = "", phone = "", description = "" } = {}) {
    const cleaned = email ? cleanEmail(email) : "";
    if (email && !cleaned) throw new PaymentsError("Indirizzo email non valido.", 400);
    if (!cleaned && !name) throw new PaymentsError("Serve almeno email o name.", 400);
    const c = await this.stripe("/customers", {
      method: "POST",
      params: {
        ...(cleaned ? { email: cleaned } : {}),
        ...(name ? { name: String(name).trim().slice(0, 120) } : {}),
        ...(phone ? { phone: String(phone).trim().slice(0, 40) } : {}),
        ...(description ? { description: String(description).trim().slice(0, 300) } : {}),
      },
    });
    return { id: c.id, email: c.email || "", name: c.name || "", phone: c.phone || "" };
  }

  async listPayments({ limit = 25 } = {}) {
    const res = await this.stripe("/payment_intents", { method: "GET", params: { limit: Math.min(100, Math.max(1, Number(limit) || 25)) } });
    return (res.data || []).map((pi) => ({
      id: pi.id,
      amountCents: Number(pi.amount) || 0,
      currency: String(pi.currency || "eur").toLowerCase(),
      status: pi.status,
      receiptEmail: pi.receipt_email || "",
      description: pi.description || "",
      createdAt: pi.created ? pi.created * 1000 : 0,
      livemode: Boolean(pi.livemode),
    }));
  }

  async createRefund({ payment_intent = "", charge = "", amount = null, amount_cents = null, reason = "" } = {}, actor = null) {
    if (!payment_intent && !charge) throw new PaymentsError("Serve payment_intent (pi_…) o charge (ch_…).", 400);
    const params = {
      ...(payment_intent ? { payment_intent: String(payment_intent).trim() } : { charge: String(charge).trim() }),
      ...(amount_cents ? { amount: Math.round(Number(amount_cents)) } : amount ? { amount: toMinorUnits(amount, "eur") } : {}),
      ...(["duplicate", "fraudulent", "requested_by_customer"].includes(reason) ? { reason } : {}),
    };
    const refund = await this.stripe("/refunds", { method: "POST", params });
    this.log({ type: "settings", agentId: actor?.kind === "agent" ? actor.id : undefined, text: `rimborso Stripe creato (${refund.id} · ${formatMinorAmount(refund.amount, refund.currency)})` });
    return { id: refund.id, status: refund.status, amountCents: refund.amount, currency: refund.currency };
  }

  /** Dashboard overview aggregating embed paywall KPIs, live-reconciled Stripe links/subscriptions, paywalled agents, and recent activity. */
  async overview({ embeds = null, origin = "", syncStripe = true } = {}) {
    const now = this.now();
    this.expireTimedPasses(now);
    const cfg = this.rawConfig();
    const stripeSynced = { links: false, subscriptions: false };
    let syncedLinks = null;
    let syncedSubs = null;

    if (syncStripe && this.configured && cfg.health?.status !== "error") {
      const [linksRes, subsRes] = await Promise.allSettled([
        this.listPaymentLinks({ limit: 100 }),
        this.listSubscriptions({ status: "all", limit: 100 }),
      ]);
      if (linksRes.status === "fulfilled" && linksRes.value?.configured) {
        stripeSynced.links = true;
        syncedLinks = linksRes.value.links || [];
      }
      if (subsRes.status === "fulfilled" && subsRes.value?.configured) {
        stripeSynced.subscriptions = true;
        syncedSubs = subsRes.value.subscriptions || [];
      }
    }

    const since30d = now - 30 * 86400000;
    const paidRows = this.store.db.prepare("SELECT amount_cents, currency, status, mode, paid_at FROM embed_payments WHERE paid_at > 0 AND status != 'refunded'").all();
    const revenueByCurrency = {};
    const revenue30dByCurrency = {};
    for (const row of paidRows) {
      const cur = String(row.currency || "eur").toLowerCase();
      revenueByCurrency[cur] = (revenueByCurrency[cur] || 0) + (Number(row.amount_cents) || 0);
      if (row.paid_at >= since30d) revenue30dByCurrency[cur] = (revenue30dByCurrency[cur] || 0) + (Number(row.amount_cents) || 0);
    }
    const activePasses = this.store.db.prepare("SELECT COUNT(*) AS count FROM embed_payments WHERE status = 'active'").get().count;
    const lifetimeActive = this.store.db.prepare("SELECT COUNT(*) AS count FROM embed_payments WHERE status = 'active' AND mode = 'lifetime'").get().count;
    const timedActive = this.store.db.prepare("SELECT COUNT(*) AS count FROM embed_payments WHERE status = 'active' AND mode = 'timed'").get().count;
    const totalPaid = paidRows.length;

    const filterMode = this.configured && (cfg.mode === "live" || cfg.mode === "test");
    const liveVal = cfg.mode === "live" ? 1 : 0;
    const modeSql = filterMode ? " AND livemode = ?" : "";
    const modeArgs = filterMode ? [liveVal] : [];

    const activeLinks = syncedLinks
      ? syncedLinks.filter((l) => l.active).length
      : this.store.db.prepare(`SELECT COUNT(*) AS count FROM payment_records WHERE kind = 'payment_link' AND status = 'active'${modeSql}`).get(...modeArgs).count;
    const totalLinks = syncedLinks
      ? syncedLinks.length
      : this.store.db.prepare(`SELECT COUNT(*) AS count FROM payment_records WHERE kind = 'payment_link'${modeSql}`).get(...modeArgs).count;
    const coraLinks = syncedLinks
      ? syncedLinks.filter((l) => l.active && l.createdBy?.name).length
      : this.store.db.prepare(`SELECT COUNT(*) AS count FROM payment_records WHERE kind = 'payment_link' AND status = 'active' AND created_by_name != ''${modeSql}`).get(...modeArgs).count;
    const activeSubscriptions = syncedSubs
      ? syncedSubs.filter((s) => s.status === "active" || s.status === "trialing").length
      : this.store.db.prepare(`SELECT COUNT(*) AS count FROM payment_records WHERE kind = 'subscription' AND status IN ('active', 'trialing')${modeSql}`).get(...modeArgs).count;
    const totalSubscriptions = syncedSubs
      ? syncedSubs.length
      : this.store.db.prepare(`SELECT COUNT(*) AS count FROM payment_records WHERE kind = 'subscription'${modeSql}`).get(...modeArgs).count;
    const trackedSubscriptions = this.store.db.prepare(`SELECT COUNT(*) AS count FROM payment_records WHERE kind IN ('subscription', 'subscription_checkout')${modeSql}`).get(...modeArgs).count;

    const recentLinks = syncedLinks
      ? [...syncedLinks].sort((a, b) => Number(b.active) - Number(a.active)).slice(0, 6)
      : this.store.db.prepare(`SELECT * FROM payment_records WHERE kind = 'payment_link'${modeSql} ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC, created_at DESC LIMIT 6`).all(...modeArgs).map((row) => ({
          id: row.stripe_id || row.id,
          url: row.url,
          active: row.status === "active",
          title: row.title || row.stripe_id || row.id,
          amountCents: row.amount_cents,
          currency: row.currency,
          interval: row.interval,
          livemode: Boolean(row.livemode),
          createdBy: row.created_by_name ? { kind: row.created_by_kind, id: row.created_by_id, name: row.created_by_name } : null,
          createdAt: row.created_at,
        }));

    const paywalledAgents = [];
    if (embeds) {
      for (const agent of this.store.agents()) {
        const ec = embeds.config(agent.id);
        if (!ec.paywall?.enabled) continue;
        const stats = this.store.db.prepare(`
          SELECT
            SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_count,
            SUM(CASE WHEN paid_at > 0 AND status != 'refunded' THEN amount_cents ELSE 0 END) AS total_cents,
            COUNT(CASE WHEN paid_at > 0 AND status != 'refunded' THEN 1 END) AS paid_count
          FROM embed_payments WHERE agent_id = ?
        `).get(agent.id);
        paywalledAgents.push({
          agentId: agent.id,
          name: agent.name,
          color: agent.color || "#264cd6",
          avatarVersion: agent.avatarVersion || "",
          embedEnabled: ec.enabled,
          paywall: ec.paywall,
          activePasses: Number(stats?.active_count) || 0,
          paidCount: Number(stats?.paid_count) || 0,
          revenueCents: Number(stats?.total_cents) || 0,
        });
      }
    }

    return {
      stripe: this.publicStripeConfig(origin),
      stripeSynced,
      summary: {
        revenueByCurrency,
        revenue30dByCurrency,
        totalPaid,
        activePasses,
        lifetimeActive,
        timedActive,
        activeLinks,
        totalLinks,
        coraLinks,
        activeSubscriptions,
        totalSubscriptions,
        trackedSubscriptions,
      },
      paywalledAgents,
      recentLinks,
      recentAccess: this.listAccess({ limit: 15 }),
      recentRecords: this.localRecords("", 15),
    };
  }

  /** Executes a fallback stripe_api call while automatically tagging creator metadata and recording payment links, checkouts, and subscriptions. */
  async callStripeApi({ path = "", method = "GET", params = null } = {}, actor = null) {
    const upper = String(method || "GET").toUpperCase();
    const clean = normalizeStripeApiPath(path);
    const isCreateLink = upper === "POST" && clean === "/payment_links";
    const isCreateSession = upper === "POST" && clean === "/checkout/sessions";
    const isCreateSub = upper === "POST" && clean === "/subscriptions";
    const reqParams = (isCreateLink || isCreateSession || isCreateSub) ? withCoraMetadata(params, actor) : params;
    const data = await this.stripe(path, { method: upper, params: reqParams });
    try {
      await this.trackStripeApiResult({ method: upper, cleanPath: clean, params: reqParams, data, actor });
    } catch {
      // Never fail a successful Stripe API call if local tracking lookup fails.
    }
    return data;
  }

  async trackStripeApiResult({ method, cleanPath, params, data, actor }) {
    if (!data || typeof data !== "object") return;
    const id = String(data.id || "");
    const isCreate = method === "POST" && (cleanPath === "/payment_links" || cleanPath === "/checkout/sessions" || cleanPath === "/subscriptions");
    const recActor = isCreate
      ? actor
      : (data.metadata?.cora_created_by ? { kind: "cora", id: data.metadata?.cora_actor_id || "", name: data.metadata.cora_created_by } : null);

    if (data.object === "payment_link" || /^plink_/.test(id)) {
      const firstLine = data.line_items?.data?.[0];
      let price = firstLine?.price || null;
      let title = firstLine?.description || price?.nickname || "";
      if (!price && params && typeof params === "object") {
        const priceId = params.line_items?.[0]?.price || params["line_items[0][price]"] || "";
        if (typeof priceId === "string" && /^price_[A-Za-z0-9_]+$/.test(priceId)) {
          try {
            price = await this.stripe(`/prices/${encodeURIComponent(priceId)}`, { method: "GET", params: { expand: ["product"] } });
            if (!title) title = (typeof price.product === "object" && price.product?.name) || price.nickname || "";
          } catch {}
        }
      }
      this.recordPaymentObject({
        kind: "payment_link",
        stripeId: id,
        url: data.url || "",
        title: title || id,
        amountCents: Number(price?.unit_amount) || 0,
        currency: String(price?.currency || "eur").toLowerCase(),
        interval: price?.recurring?.interval || "",
        status: data.active === false ? "inactive" : "active",
        livemode: Boolean(data.livemode),
        actor: recActor,
      });
      return;
    }

    if (data.object === "checkout.session" || /^cs_/.test(id)) {
      this.recordPaymentObject({
        kind: data.mode === "subscription" ? "subscription_checkout" : "checkout",
        stripeId: id,
        url: data.url || "",
        title: String(data.metadata?.title || id),
        amountCents: Number(data.amount_total) || 0,
        currency: String(data.currency || "eur").toLowerCase(),
        customerEmail: data.customer_email || data.customer_details?.email || "",
        status: data.status || "open",
        livemode: Boolean(data.livemode),
        actor: recActor,
      });
      return;
    }

    if (data.object === "subscription" || /^sub_/.test(id)) {
      const price = data.items?.data?.[0]?.price || null;
      const cust = typeof data.customer === "object" && data.customer ? data.customer : null;
      this.recordPaymentObject({
        kind: "subscription",
        stripeId: id,
        url: data.latest_invoice?.hosted_invoice_url || "",
        title: price?.nickname || id,
        amountCents: Number(price?.unit_amount) || 0,
        currency: String(price?.currency || "eur").toLowerCase(),
        interval: price?.recurring?.interval || "",
        customerEmail: cust?.email || "",
        status: data.status || "active",
        livemode: Boolean(data.livemode),
        actor: recActor,
        createdAt: data.created ? data.created * 1000 : 0,
      });
    }
  }

  // ==================== AGENT MCP TOOLS (stripe_*) ====================

  handles(name) {
    return STRIPE_TOOLS.some((tool) => tool.name === name);
  }

  toolsFor(agent) {
    if (!this.canUse(agent)) return [];
    const cfg = this.rawConfig();
    const modeNote = cfg.mode === "live" ? "Stripe is in LIVE mode (real money)." : "Stripe is in TEST mode.";
    return STRIPE_TOOLS.map((tool) => ({
      name: tool.name,
      description: `${tool.description} ${modeNote}`,
      parameters: tool.parameters,
    }));
  }

  summarizeTool(name, args = {}) {
    const bits = [];
    if (args.name) bits.push(String(args.name).slice(0, 60));
    if (args.amount !== undefined) bits.push(`${args.amount} ${String(args.currency || "").toUpperCase()}`.trim());
    if (args.interval) bits.push(`/${args.interval}`);
    if (args.customer_email || args.email) bits.push(String(args.customer_email || args.email).slice(0, 60));
    if (args.id || args.payment_link_id || args.subscription_id) bits.push(String(args.id || args.payment_link_id || args.subscription_id).slice(0, 50));
    if (args.path) bits.push(`${String(args.method || "GET").toUpperCase()} ${String(args.path).slice(0, 60)}`);
    return bits.join(" · ").slice(0, 180);
  }

  async runTool(agent, name, args = {}) {
    if (!this.canUse(agent)) return { text: "error: Stripe is not enabled for you. Ask the owner to connect Stripe and authorize you in Settings → Pagamenti." };
    const actor = { kind: "agent", id: agent.id, name: agent.name || agent.id };
    try {
      let data;
      switch (name) {
        case "stripe_status": {
          const cfg = this.publicStripeConfig();
          data = { configured: cfg.configured, mode: cfg.mode, status: cfg.health.status, accountName: cfg.health.accountName, country: cfg.health.country, defaultCurrency: cfg.health.defaultCurrency, chargesEnabled: cfg.health.chargesEnabled, checkedAt: cfg.health.checkedAt, warnings: cfg.health.warnings };
          break;
        }
        case "stripe_balance":
          data = await this.stripe("/balance");
          break;
        case "stripe_list_products":
          data = { products: await this.listProducts({ active: args.active !== false, limit: args.limit }) };
          break;
        case "stripe_create_product":
          data = await this.createProduct(args);
          break;
        case "stripe_create_payment_link":
          data = await this.createPaymentLink(args, actor);
          break;
        case "stripe_list_payment_links":
          data = await this.listPaymentLinks({ active: args.active, limit: args.limit });
          break;
        case "stripe_deactivate_payment_link":
          data = await this.deactivatePaymentLink(args.payment_link_id || args.id, actor);
          break;
        case "stripe_create_checkout_session":
          data = await this.createCheckoutSession(args, actor);
          break;
        case "stripe_create_subscription":
          data = await this.createSubscription(args, actor);
          break;
        case "stripe_list_subscriptions":
          data = await this.listSubscriptions({ status: args.status, customer: args.customer_id, email: args.email, limit: args.limit });
          break;
        case "stripe_cancel_subscription":
          data = await this.cancelSubscription(args.subscription_id || args.id, { immediately: args.immediately === true }, actor);
          break;
        case "stripe_list_customers":
          data = { customers: await this.listCustomers({ email: args.email, limit: args.limit }) };
          break;
        case "stripe_create_customer":
          data = await this.createCustomer(args);
          break;
        case "stripe_list_payments":
          data = { payments: await this.listPayments({ limit: args.limit }) };
          break;
        case "stripe_create_refund":
          data = await this.createRefund(args, actor);
          break;
        case "stripe_api":
          data = await this.callStripeApi({ path: args.path, method: args.method || "GET", params: args.params || null }, actor);
          break;
        default:
          return { text: `error: unknown Stripe tool ${name}` };
      }
      return { text: JSON.stringify(data, null, 2).slice(0, 36000) };
    } catch (error) {
      return { text: `error: ${error.message}` };
    }
  }
}

export const STRIPE_TOOLS = [
  {
    name: "stripe_status",
    description: "Check the connected Stripe account health, live/test mode, default currency, and verified permissions.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "stripe_balance",
    description: "Read the connected Stripe account's available and pending balance.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "stripe_list_products",
    description: "List Stripe products and their default prices.",
    parameters: {
      type: "object",
      properties: {
        active: { type: "boolean", description: "Only active products (default true)." },
        limit: { type: "integer", description: "Maximum results (1-100, default 30)." },
      },
    },
  },
  {
    name: "stripe_create_product",
    description: "Create a Stripe product, optionally with an initial one-time or recurring price.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Product name." },
        description: { type: "string", description: "Optional product description." },
        amount: { type: "number", description: "Optional price in major currency units (e.g. 49.90 for €49.90)." },
        currency: { type: "string", description: "3-letter ISO currency code (e.g. eur, usd)." },
        interval: { type: "string", enum: INTERVALS, description: "Optional billing interval for a recurring price." },
        interval_count: { type: "integer", description: "Intervals between billings (default 1)." },
        tax_code: { type: "string", description: "Optional Stripe tax_code (e.g. txcd_10000000)." },
      },
      required: ["name"],
    },
  },
  {
    name: "stripe_create_payment_link",
    description: "Create a shareable Stripe Payment Link (one-time or recurring subscription) in one call. Pass either name + amount (+ optional currency & interval) or an existing price_id, and send the returned url to the customer.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Item or plan title shown on checkout (e.g. 'Consulenza 1h')." },
        description: { type: "string", description: "Optional description shown on checkout." },
        amount: { type: "number", description: "Amount in major currency units (e.g. 50 for €50.00, 19.99 for €19.99)." },
        currency: { type: "string", description: "3-letter ISO currency code (default account currency or eur)." },
        interval: { type: "string", enum: INTERVALS, description: "Set to day, week, month, or year to make this a recurring subscription payment link." },
        interval_count: { type: "integer", description: "Number of intervals between billings (default 1)." },
        price_id: { type: "string", description: "Existing Stripe price_… ID instead of creating an inline price." },
        quantity: { type: "integer", description: "Quantity (default 1)." },
        adjustable_quantity: { type: "boolean", description: "Allow the buyer to adjust quantity." },
        allow_promotion_codes: { type: "boolean", description: "Allow promo codes on checkout." },
        collect_phone: { type: "boolean", description: "Collect phone number on checkout." },
        collect_billing_address: { type: "boolean", description: "Require billing address." },
        after_completion_url: { type: "string", description: "Optional https:// URL to redirect after payment." },
        tax_code: { type: "string", description: "Optional Stripe product tax_code (e.g. txcd_10000000)." },
        managed_payments: { type: "boolean", description: "Explicitly enable or disable Stripe Managed Payments (omit to use account default with automatic fallback when ineligible)." },
      },
    },
  },
  {
    name: "stripe_list_payment_links",
    description: "List Stripe Payment Links.",
    parameters: {
      type: "object",
      properties: {
        active: { type: "boolean", description: "Filter by active state." },
        limit: { type: "integer", description: "Maximum results (1-100, default 30)." },
      },
    },
  },
  {
    name: "stripe_deactivate_payment_link",
    description: "Deactivate an existing Stripe Payment Link (plink_…) so it can no longer be paid.",
    parameters: {
      type: "object",
      properties: {
        payment_link_id: { type: "string", description: "Stripe Payment Link ID (plink_…)." },
      },
      required: ["payment_link_id"],
    },
  },
  {
    name: "stripe_create_checkout_session",
    description: "Create a single-use Stripe Checkout Session URL for a one-time payment or subscription, optionally prefilling customer_email and trial days.",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["payment", "subscription"], description: "Checkout mode (default payment, or subscription if interval is set)." },
        name: { type: "string", description: "Item or plan title." },
        description: { type: "string", description: "Optional checkout description." },
        amount: { type: "number", description: "Amount in major currency units (e.g. 50)." },
        currency: { type: "string", description: "3-letter ISO currency code (default eur)." },
        interval: { type: "string", enum: INTERVALS, description: "Recurring interval for subscription mode." },
        interval_count: { type: "integer", description: "Interval count (default 1)." },
        price_id: { type: "string", description: "Existing Stripe price_… ID." },
        customer_email: { type: "string", description: "Prefill the customer's email address." },
        customer_id: { type: "string", description: "Existing Stripe cus_… ID." },
        trial_period_days: { type: "integer", description: "Optional free trial days (subscription mode)." },
        allow_promotion_codes: { type: "boolean", description: "Allow promo codes." },
        success_url: { type: "string", description: "Optional https:// redirect URL on success." },
        cancel_url: { type: "string", description: "Optional https:// redirect URL on cancel." },
        tax_code: { type: "string", description: "Optional Stripe product tax_code (e.g. txcd_10000000)." },
        managed_payments: { type: "boolean", description: "Explicitly enable or disable Stripe Managed Payments (omit to use account default with automatic fallback when ineligible)." },
      },
    },
  },
  {
    name: "stripe_create_subscription",
    description: "Create a Stripe subscription for a customer. Default mode 'checkout' creates a ready-to-share subscription checkout URL; mode 'invoice' creates the customer+subscription and sends a Stripe invoice; mode 'charge_automatically' charges an existing customer_id with a saved payment method.",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["checkout", "invoice", "charge_automatically"], description: "How the customer pays (default checkout)." },
        name: { type: "string", description: "Subscription plan name." },
        description: { type: "string", description: "Optional plan description." },
        amount: { type: "number", description: "Recurring amount in major currency units (e.g. 29)." },
        currency: { type: "string", description: "3-letter ISO currency code (default eur)." },
        interval: { type: "string", enum: INTERVALS, description: "Billing interval (default month)." },
        interval_count: { type: "integer", description: "Intervals between billings (default 1)." },
        price_id: { type: "string", description: "Existing recurring price_… ID." },
        customer_email: { type: "string", description: "Customer email address." },
        customer_name: { type: "string", description: "Optional customer name (for invoice mode)." },
        customer_id: { type: "string", description: "Existing cus_… ID." },
        trial_period_days: { type: "integer", description: "Optional free trial days." },
        days_until_due: { type: "integer", description: "Days until invoice due date (invoice mode, default 7)." },
        tax_code: { type: "string", description: "Optional Stripe product tax_code (e.g. txcd_10000000)." },
        managed_payments: { type: "boolean", description: "Explicitly enable or disable Stripe Managed Payments for checkout mode." },
      },
    },
  },
  {
    name: "stripe_list_subscriptions",
    description: "List Stripe subscriptions with optional status or customer/email filter.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["all", "active", "trialing", "past_due", "unpaid", "canceled", "incomplete", "paused"], description: "Status filter (default all)." },
        email: { type: "string", description: "Filter by customer email." },
        customer_id: { type: "string", description: "Filter by cus_… ID." },
        limit: { type: "integer", description: "Maximum results (1-100, default 30)." },
      },
    },
  },
  {
    name: "stripe_cancel_subscription",
    description: "Cancel a Stripe subscription (sub_…). Defaults to canceling at period end; set immediately=true only on explicit owner request.",
    parameters: {
      type: "object",
      properties: {
        subscription_id: { type: "string", description: "Stripe subscription ID (sub_…)." },
        immediately: { type: "boolean", description: "Cancel immediately instead of at period end (default false)." },
      },
      required: ["subscription_id"],
    },
  },
  {
    name: "stripe_list_customers",
    description: "Search or list Stripe customers.",
    parameters: {
      type: "object",
      properties: {
        email: { type: "string", description: "Exact email filter." },
        limit: { type: "integer", description: "Maximum results (1-100, default 25)." },
      },
    },
  },
  {
    name: "stripe_create_customer",
    description: "Create a Stripe customer record.",
    parameters: {
      type: "object",
      properties: {
        email: { type: "string", description: "Customer email." },
        name: { type: "string", description: "Customer full name." },
        phone: { type: "string", description: "Customer phone." },
        description: { type: "string", description: "Optional internal note." },
      },
    },
  },
  {
    name: "stripe_list_payments",
    description: "List recent Stripe payment intents.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "Maximum results (1-100, default 25)." },
      },
    },
  },
  {
    name: "stripe_create_refund",
    description: "Create a refund for a payment_intent (pi_…) or charge (ch_…). Only run on explicit owner request.",
    parameters: {
      type: "object",
      properties: {
        payment_intent: { type: "string", description: "Stripe PaymentIntent ID (pi_…)." },
        charge: { type: "string", description: "Stripe Charge ID (ch_…)." },
        amount: { type: "number", description: "Optional partial refund amount in major currency units; omit for full refund." },
        reason: { type: "string", enum: ["duplicate", "fraudulent", "requested_by_customer"], description: "Optional refund reason." },
      },
    },
  },
  {
    name: "stripe_api",
    description: "Fallback call to any Stripe REST API v1 endpoint (GET, POST, or DELETE) not covered by the dedicated stripe_* tools.",
    parameters: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST", "DELETE"], description: "HTTP method (default GET)." },
        path: { type: "string", description: "Stripe API path under /v1, e.g. /invoices or /coupons." },
        params: { type: "object", description: "Optional query or form parameters." },
      },
      required: ["path"],
    },
  },
];
