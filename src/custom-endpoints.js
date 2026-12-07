import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { keyHint } from "./key-hint.js";
import { ValidationError, newId } from "./store.js";

export const CUSTOM_PROTOCOLS = ["openai", "anthropic"];
export const CUSTOM_AUTH_HEADERS = ["bearer", "x-api-key"];
export const CUSTOM_ENDPOINT_ID = /^ep_[a-f0-9]{12}$/;
export const ANTHROPIC_VERSION = "2023-06-01";
const MAX_ENDPOINTS = 20;
const MAX_MANUAL_MODELS = 40;
const MAX_DISCOVERED_MODELS = 200;

function seal(key, value, aad) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(Buffer.from(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

function unseal(key, sealed, aad) {
  const raw = Buffer.from(String(sealed), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
}

export function defaultAuthHeader(protocol) {
  return protocol === "anthropic" ? "x-api-key" : "bearer";
}

export function normalizeBaseUrl(value) {
  const raw = String(value || "").trim();
  if (!raw || raw.length > 500 || /[\r\n\x00\s]/.test(raw)) {
    throw new ValidationError("URL base non valido: inserisci un indirizzo http:// o https://");
  }
  let parsed;
  try { parsed = new URL(raw); }
  catch { throw new ValidationError("URL base non valido: inserisci un indirizzo http:// o https://"); }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new ValidationError("URL base non valido: usa http:// o https://");
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError("Non inserire credenziali nell'URL: usa il campo chiave API");
  }
  if (parsed.search || parsed.hash) {
    throw new ValidationError("URL base non valido: rimuovi query string e frammenti");
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function openaiUrl(baseUrl, suffix) {
  return `${String(baseUrl || "").replace(/\/+$/, "")}${suffix}`;
}

export function anthropicUrl(baseUrl, suffix) {
  const clean = String(baseUrl || "").replace(/\/+$/, "");
  return /\/v\d+$/i.test(clean) ? `${clean}${suffix}` : `${clean}/v1${suffix}`;
}

export function buildAuthHeaders(protocol, authHeader, apiKey) {
  const headers = protocol === "anthropic" ? { "anthropic-version": ANTHROPIC_VERSION } : {};
  if (!apiKey) return headers;
  const mode = CUSTOM_AUTH_HEADERS.includes(authHeader) ? authHeader : defaultAuthHeader(protocol);
  if (mode === "x-api-key") headers["x-api-key"] = apiKey;
  else headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

export function parseCustomModelId(model) {
  const value = String(model || "");
  const parts = value.split("/");
  if (parts[0] === "custom" && parts.length >= 3 && CUSTOM_ENDPOINT_ID.test(parts[1])) {
    const modelName = parts.slice(2).join("/");
    if (modelName) return { harness: "custom", endpointId: parts[1], modelName };
  }
  if (parts[0] === "hermes" && parts[1] === "custom" && parts.length >= 4 && CUSTOM_ENDPOINT_ID.test(parts[2])) {
    const modelName = parts.slice(3).join("/");
    if (modelName) return { harness: "hermes", endpointId: parts[2], modelName };
  }
  return null;
}

export function cleanManualModels(input) {
  const raw = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/[,\n]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const id = String(item || "").trim();
    if (!id) continue;
    if (id.length > 140 || /[\s\r\n\x00]/.test(id)) {
      throw new ValidationError(`ID modello non valido: ${id.slice(0, 40)}`);
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_MANUAL_MODELS) break;
  }
  return out;
}

export function parseDiscoveredModels(protocol, data, { visionDefault = true } = {}) {
  const items = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const id = String(item?.id || item?.name || "").trim();
    if (!id || id.length > 140 || /[\s\r\n\x00]/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = String(item?.display_name || item?.label || id).replace(/[\r\n]/g, " ").trim().slice(0, 140) || id;
    const caps = item?.capabilities && typeof item.capabilities === "object" ? item.capabilities : null;
    const vision = typeof caps?.vision === "boolean"
      ? caps.vision
      : typeof item?.vision === "boolean"
        ? item.vision
        : Boolean(visionDefault);
    const context = Number(item?.max_context_length || item?.context_length || item?.context_window || 0) || 0;
    out.push({ id, label, vision, ...(context > 0 ? { context } : {}) });
    if (out.length >= MAX_DISCOVERED_MODELS) break;
  }
  return out;
}

export async function probeCustomEndpoint({ protocol, baseUrl, authHeader = "", apiKey = "", models = [], vision = true, fetchImpl = fetch, timeoutMs = 15000 }) {
  if (!CUSTOM_PROTOCOLS.includes(protocol)) throw new ValidationError("protocollo non valido: usa openai o anthropic");
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  const manual = cleanManualModels(models);
  const url = protocol === "anthropic" ? anthropicUrl(normalizedUrl, "/models") : openaiUrl(normalizedUrl, "/models");
  const headers = { Accept: "application/json", ...buildAuthHeaders(protocol, authHeader, apiKey) };
  let response;
  try {
    response = await fetchImpl(url, { method: "GET", headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return { ok: false, status: "error", httpStatus: 0, discoveredModels: [], manualOnly: false, error: `L'endpoint non risponde: ${error?.message || "errore di rete"}` };
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel?.().catch(() => {});
    return { ok: false, status: "error", httpStatus: response.status, discoveredModels: [], manualOnly: false, error: `Autenticazione rifiutata dall'endpoint (HTTP ${response.status})` };
  }
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    await response.body?.cancel?.().catch(() => {});
    if (manual.length) {
      return { ok: true, status: "ready", httpStatus: response.status, discoveredModels: [], manualOnly: true, error: "" };
    }
    const hint = protocol === "openai" && !/\/v\d+$/i.test(normalizedUrl)
      ? " (controlla se l'URL richiede /v1 oppure indica manualmente gli ID modello)"
      : " (indica manualmente almeno un ID modello)";
    return { ok: false, status: "error", httpStatus: response.status, discoveredModels: [], manualOnly: false, error: `L'endpoint non espone /models (HTTP ${response.status})${hint}` };
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    return { ok: false, status: "error", httpStatus: response.status, discoveredModels: [], manualOnly: false, error: `Risposta HTTP ${response.status}${text ? `: ${text.slice(0, 140)}` : ""}` };
  }
  const data = await response.json().catch(() => null);
  if (!data || typeof data !== "object") {
    return { ok: false, status: "error", httpStatus: response.status, discoveredModels: [], manualOnly: false, error: "Risposta /models non JSON" };
  }
  const discoveredModels = parseDiscoveredModels(protocol, data, { visionDefault: Boolean(vision) });
  if (!discoveredModels.length && !manual.length) {
    return { ok: false, status: "error", httpStatus: response.status, discoveredModels: [], manualOnly: false, error: "L'endpoint ha risposto ma non elenca alcun modello: indica manualmente almeno un ID modello" };
  }
  return { ok: true, status: "ready", httpStatus: response.status, discoveredModels, manualOnly: false, error: "" };
}

function cleanName(value, protocol) {
  const clean = String(value || "").replace(/[\r\n]/g, " ").trim().slice(0, 80);
  return clean || (protocol === "anthropic" ? "Anthropic custom" : "OpenAI custom");
}

function cleanApiKey(value) {
  const text = String(value ?? "");
  if (!text) return "";
  if (text.length > 2048 || /[\r\n\x00]/.test(text)) throw new ValidationError("chiave API non valida");
  return text.trim();
}

export class CustomEndpoints {
  constructor({ store, key, fetchImpl = fetch }) {
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.key = key ? Buffer.from(hkdfSync("sha256", Buffer.from(String(key)), Buffer.alloc(0), Buffer.from("cora custom endpoints v1"), 32)) : null;
  }

  records() {
    return this.store.customEndpoints();
  }

  record(id) {
    if (!CUSTOM_ENDPOINT_ID.test(String(id || ""))) return null;
    return this.store.customEndpoint(id);
  }

  modelsFor(record) {
    if (!record) return [];
    const visionDefault = record.vision !== false;
    const seen = new Set();
    const out = [];
    for (const item of Array.isArray(record.discoveredModels) ? record.discoveredModels : []) {
      const id = String(item?.id || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        label: String(item?.label || id),
        vision: typeof item?.vision === "boolean" ? item.vision : visionDefault,
        ...(Number(item?.context) > 0 ? { context: Number(item.context) } : {}),
        discovered: true,
      });
    }
    for (const id of Array.isArray(record.models) ? record.models : []) {
      const clean = String(id || "").trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push({ id: clean, label: clean, vision: visionDefault, discovered: false });
    }
    return out;
  }

  view(record, { owner = false } = {}) {
    if (!record) return null;
    const { sealed, keyHint: storedHint, ...rest } = record;
    return {
      ...rest,
      baseUrl: owner ? rest.baseUrl : "",
      hasKey: Boolean(sealed),
      keyHint: owner && sealed ? String(storedHint || "••••") : "",
      effectiveModels: this.modelsFor(record),
    };
  }

  list({ owner = false } = {}) {
    return this.records().map((record) => this.view(record, { owner }));
  }

  get(id, { owner = false } = {}) {
    return this.view(this.record(id), { owner });
  }

  secret(id) {
    const record = this.record(id);
    if (!record?.sealed || !this.key) return "";
    try { return unseal(this.key, record.sealed, `${record.id}.${record.protocol}`).toString(); }
    catch { return ""; }
  }

  headers(id) {
    const record = this.record(id);
    if (!record) return {};
    return buildAuthHeaders(record.protocol, record.authHeader, this.secret(id));
  }

  async probeInput({ endpointId = "", protocol, baseUrl, authHeader = "", apiKey, clearKey = false, models = [], vision = true }) {
    const existing = endpointId ? this.record(endpointId) : null;
    const proto = protocol || existing?.protocol || "";
    const url = baseUrl !== undefined ? baseUrl : existing?.baseUrl || "";
    const header = authHeader || existing?.authHeader || defaultAuthHeader(proto);
    const keyValue = clearKey ? "" : apiKey !== undefined && apiKey !== "" ? cleanApiKey(apiKey) : existing ? this.secret(existing.id) : "";
    return probeCustomEndpoint({ protocol: proto, baseUrl: url, authHeader: header, apiKey: keyValue, models, vision, fetchImpl: this.fetchImpl });
  }

  async create({ name = "", protocol, baseUrl, apiKey = "", authHeader = "", models = [], vision = true, probe = true }) {
    if (!CUSTOM_PROTOCOLS.includes(protocol)) throw new ValidationError("protocollo non valido: usa openai o anthropic");
    if (this.records().length >= MAX_ENDPOINTS) throw new ValidationError("troppi endpoint custom: rimuovi quelli inutilizzati");
    const normalizedUrl = normalizeBaseUrl(baseUrl);
    const manual = cleanManualModels(models);
    const cleanedKey = cleanApiKey(apiKey);
    if (cleanedKey && !this.key) throw new ValidationError("impossibile conservare la chiave");
    const mode = CUSTOM_AUTH_HEADERS.includes(authHeader) ? authHeader : defaultAuthHeader(protocol);
    const supportsVision = vision !== false;
    const id = newId("ep");
    const at = new Date().toISOString();

    let discoveredModels = [];
    let status = manual.length ? "untested" : "untested";
    let error = "";
    let checkedAt = "";

    if (probe) {
      const outcome = await probeCustomEndpoint({
        protocol, baseUrl: normalizedUrl, authHeader: mode, apiKey: cleanedKey, models: manual, vision: supportsVision, fetchImpl: this.fetchImpl,
      });
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.error), { status: outcome.httpStatus === 0 || outcome.httpStatus >= 500 ? 502 : 400 });
      }
      discoveredModels = outcome.discoveredModels;
      status = outcome.status;
      error = "";
      checkedAt = at;
    } else if (!manual.length) {
      throw new ValidationError("indica almeno un modello oppure abilita la verifica dell'endpoint");
    }

    const record = {
      id,
      name: cleanName(name, protocol),
      protocol,
      baseUrl: normalizedUrl,
      authHeader: mode,
      vision: supportsVision,
      models: manual,
      discoveredModels,
      sealed: cleanedKey ? seal(this.key, cleanedKey, `${id}.${protocol}`) : "",
      keyHint: cleanedKey ? keyHint(cleanedKey) : "",
      status,
      error,
      checkedAt,
      createdAt: at,
      updatedAt: at,
    };
    this.store.saveCustomEndpoint(record);
    return this.view(record, { owner: true });
  }

  async update(id, input = {}) {
    const existing = this.record(id);
    if (!existing) throw Object.assign(new Error("endpoint custom non trovato"), { status: 404 });
    const protocol = input.protocol !== undefined ? input.protocol : existing.protocol;
    if (!CUSTOM_PROTOCOLS.includes(protocol)) throw new ValidationError("protocollo non valido: usa openai o anthropic");
    if (existing.protocol === "openai" && protocol !== "openai" && this.references(id, { hermesOnly: true }).length) {
      throw new ValidationError("endpoint usato da Hermes (che richiede il protocollo OpenAI-compatibile): cambia prima il modello");
    }
    const baseUrl = input.baseUrl !== undefined ? normalizeBaseUrl(input.baseUrl) : existing.baseUrl;
    const name = input.name !== undefined ? cleanName(input.name, protocol) : existing.name;
    const authHeader = input.authHeader !== undefined
      ? (CUSTOM_AUTH_HEADERS.includes(input.authHeader) ? input.authHeader : defaultAuthHeader(protocol))
      : (protocol !== existing.protocol ? defaultAuthHeader(protocol) : existing.authHeader || defaultAuthHeader(protocol));
    const vision = input.vision !== undefined ? Boolean(input.vision) : existing.vision !== false;
    const models = input.models !== undefined ? cleanManualModels(input.models) : (existing.models || []);

    let plainKey = this.secret(existing.id);
    let keyChanged = false;
    if (input.clearKey === true) {
      plainKey = "";
      keyChanged = true;
    } else if (input.apiKey !== undefined && String(input.apiKey).trim() !== "") {
      plainKey = cleanApiKey(input.apiKey);
      if (!this.key) throw new ValidationError("impossibile conservare la chiave");
      keyChanged = true;
    }

    const connectionChanged = protocol !== existing.protocol || baseUrl !== existing.baseUrl || authHeader !== existing.authHeader || keyChanged;
    const shouldProbe = input.probe === true || (input.probe !== false && connectionChanged);

    let discoveredModels = Array.isArray(existing.discoveredModels) ? existing.discoveredModels : [];
    let status = existing.status || "untested";
    let error = existing.error || "";
    let checkedAt = existing.checkedAt || "";
    const at = new Date().toISOString();

    if (shouldProbe) {
      const outcome = await probeCustomEndpoint({
        protocol, baseUrl, authHeader, apiKey: plainKey, models, vision, fetchImpl: this.fetchImpl,
      });
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.error), { status: outcome.httpStatus === 0 || outcome.httpStatus >= 500 ? 502 : 400 });
      }
      discoveredModels = outcome.discoveredModels;
      status = outcome.status;
      error = "";
      checkedAt = at;
    } else if (!discoveredModels.length && !models.length) {
      throw new ValidationError("indica almeno un modello oppure verifica l'endpoint");
    } else if (vision !== (existing.vision !== false)) {
      discoveredModels = discoveredModels.map((item) => ({ ...item, vision }));
    }

    const needReseal = keyChanged || (plainKey && protocol !== existing.protocol);
    const sealed = !plainKey ? "" : needReseal ? seal(this.key, plainKey, `${existing.id}.${protocol}`) : existing.sealed;
    const hint = plainKey ? (keyChanged ? keyHint(plainKey) : existing.keyHint || keyHint(plainKey)) : "";

    const updated = {
      ...existing,
      name,
      protocol,
      baseUrl,
      authHeader,
      vision,
      models,
      discoveredModels,
      sealed,
      keyHint: hint,
      status,
      error,
      checkedAt,
      updatedAt: at,
    };
    this.store.saveCustomEndpoint(updated);
    return this.view(updated, { owner: true });
  }

  async probeExisting(id) {
    const existing = this.record(id);
    if (!existing) throw Object.assign(new Error("endpoint custom non trovato"), { status: 404 });
    const at = new Date().toISOString();
    const outcome = await probeCustomEndpoint({
      protocol: existing.protocol,
      baseUrl: existing.baseUrl,
      authHeader: existing.authHeader,
      apiKey: this.secret(existing.id),
      models: existing.models || [],
      vision: existing.vision !== false,
      fetchImpl: this.fetchImpl,
    });
    const updated = {
      ...existing,
      discoveredModels: outcome.ok ? outcome.discoveredModels : (existing.discoveredModels || []),
      status: outcome.ok ? "ready" : "error",
      error: outcome.ok ? "" : outcome.error,
      checkedAt: at,
      updatedAt: at,
    };
    this.store.saveCustomEndpoint(updated);
    return { endpoint: this.view(updated, { owner: true }), probe: outcome };
  }

  references(id, { hermesOnly = false } = {}) {
    const uses = (model) => {
      const parsed = parseCustomModelId(model);
      if (parsed?.endpointId !== id) return false;
      return hermesOnly ? parsed.harness === "hermes" : true;
    };
    const refs = [];
    for (const agent of this.store.agents()) {
      if (uses(agent.model) || (agent.fallbacks || []).some((entry) => uses(entry?.model))) {
        refs.push(agent.name || agent.id);
      }
    }
    const s = this.store.settings || {};
    if (uses(s.defaultModel) || uses(s.decisionModel) || uses(s.brainModel)
      || (s.decisionBackups || []).some((entry) => uses(entry?.model))
      || (s.brainBackups || []).some((entry) => uses(entry?.model))) {
      refs.push("Impostazioni");
    }
    return refs;
  }

  remove(id) {
    const existing = this.record(id);
    if (!existing) throw Object.assign(new Error("endpoint custom non trovato"), { status: 404 });
    const refs = this.references(id);
    if (refs.length) {
      throw new ValidationError(`endpoint usato da ${refs.join(", ")}: cambia prima il modello`);
    }
    this.store.deleteCustomEndpoint(id);
  }
}
