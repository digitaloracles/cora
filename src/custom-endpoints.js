import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import http from "node:http";
import { keyHint } from "./key-hint.js";
import { ValidationError, newId } from "./store.js";
import { createHttpStreamMeter, extractRequestModel, isCompletionRequest } from "./llm-telemetry.js";

export const CUSTOM_PROTOCOLS = ["openai", "anthropic"];
export const CUSTOM_AUTH_HEADERS = ["bearer", "x-api-key"];
export const CUSTOM_ENDPOINT_ID = /^ep_[a-f0-9]{12}$/;
export const ANTHROPIC_VERSION = "2023-06-01";
export const CUSTOM_HARNESS_PROTOCOLS = {
  custom: ["openai", "anthropic"],
  hermes: ["openai", "anthropic"],
  pi: ["openai", "anthropic"],
  deepseek: ["openai", "anthropic"],
  qwen: ["openai", "anthropic"],
  kimi: ["openai", "anthropic"],
  grok: ["openai", "anthropic"],
  mistral: ["openai", "anthropic"],
  claude: ["anthropic"],
  codex: ["openai"],
};
export const CUSTOM_CLI_HARNESSES = Object.keys(CUSTOM_HARNESS_PROTOCOLS).filter((name) => name !== "custom");
export const CUSTOM_HARNESS_LABELS = {
  custom: "Harness di Cora",
  hermes: "Hermes",
  pi: "Pi",
  deepseek: "DeepSeek Harness",
  qwen: "Qwen Code",
  kimi: "Kimi Code",
  grok: "Grok Build",
  mistral: "Mistral Vibe",
  claude: "Claude Code",
  codex: "Codex",
};

export function harnessSupportsCustomProtocol(harness, protocol) {
  const key = harness === "cora" ? "custom" : String(harness || "");
  return Boolean(CUSTOM_HARNESS_PROTOCOLS[key]?.includes(protocol));
}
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
  if (CUSTOM_CLI_HARNESSES.includes(parts[0]) && parts[1] === "custom" && parts.length >= 4 && CUSTOM_ENDPOINT_ID.test(parts[2])) {
    const modelName = parts.slice(3).join("/");
    if (modelName) return { harness: parts[0], endpointId: parts[2], modelName };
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
    const modelType = String(item?.model_type || item?.modelType || "").trim().slice(0, 40);
    out.push({ id, label, vision, ...(context > 0 ? { context } : {}), ...(modelType ? { modelType } : {}) });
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
        ...(item?.modelType ? { modelType: String(item.modelType) } : {}),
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
    if (protocol !== existing.protocol) {
      const blocked = this.incompatibleReferences(id, protocol);
      if (blocked.length) {
        const expected = existing.protocol === "anthropic" ? "Anthropic-compatibile" : "OpenAI-compatibile";
        const details = blocked.map((item) => `${item.owner} (${CUSTOM_HARNESS_LABELS[item.harness] || item.harness})`).join(", ");
        throw new ValidationError(`endpoint usato da ${details}, che richiede il protocollo ${expected}: cambia prima il modello`);
      }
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

  incompatibleReferences(id, protocol) {
    const entries = [];
    const seen = new Set();
    const check = (owner, model) => {
      const parsed = parseCustomModelId(model);
      if (parsed?.endpointId !== id) return;
      if (harnessSupportsCustomProtocol(parsed.harness, protocol)) return;
      const key = `${owner}|${parsed.harness}`;
      if (seen.has(key)) return;
      seen.add(key);
      entries.push({ owner, harness: parsed.harness });
    };
    for (const agent of this.store.agents()) {
      const owner = agent.name || agent.id;
      check(owner, agent.model);
      for (const entry of agent.fallbacks || []) check(owner, entry?.model);
    }
    const s = this.store.settings || {};
    for (const model of [s.defaultModel, s.decisionModel, s.brainModel,
      ...(s.decisionBackups || []).map((entry) => entry?.model),
      ...(s.brainBackups || []).map((entry) => entry?.model)]) {
      check("Impostazioni", model);
    }
    return entries;
  }

  references(id, { harness = "" } = {}) {
    const uses = (model) => {
      const parsed = parseCustomModelId(model);
      if (parsed?.endpointId !== id) return false;
      return harness ? parsed.harness === harness : true;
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
    if (!harness) {
      const docBackend = this.store.value?.("docBackend");
      if (docBackend?.mode === "custom_endpoint" && docBackend.endpointId === id) {
        refs.push("Controlli di doc");
      }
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

const PROXY_SKIP_REQ_HEADERS = new Set(["host", "connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "te", "proxy-connection", "accept-encoding", "authorization", "x-api-key"]);
const PROXY_SKIP_RES_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding"]);

function stripChatReasoningDetails(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return body;
  let changed = false;
  const messages = body.messages.map((message) => {
    if (!message || typeof message !== "object" || !Object.prototype.hasOwnProperty.call(message, "reasoning_details")) return message;
    changed = true;
    const { reasoning_details: _, ...rest } = message;
    return rest;
  });
  return changed ? { ...body, messages } : body;
}

function responsesContentToChat(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  let hasImage = false;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if ((part.type === "input_text" || part.type === "output_text" || part.type === "text") && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
    } else if (part.type === "input_image") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url || "";
      if (url) {
        hasImage = true;
        parts.push({ type: "image_url", image_url: { url } });
      }
    }
  }
  if (!parts.length) return "";
  if (!hasImage) return parts.map((item) => item.text).join("\n");
  return parts;
}

export function responsesRequestToChatBody(reqBody) {
  const messages = [];
  const namespacedTools = new Map();
  if (typeof reqBody?.instructions === "string" && reqBody.instructions.trim()) {
    messages.push({ role: "system", content: reqBody.instructions });
  }
  const flushAssistantCalls = () => {
    const last = messages[messages.length - 1];
    return last && last.role === "assistant" ? last : null;
  };
  const input = reqBody?.input;
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "function_call") {
        const wireName = item.namespace ? `${item.namespace}__${item.name}` : String(item.name || "");
        const call = {
          id: String(item.call_id || item.id || `call_${randomBytes(6).toString("hex")}`),
          type: "function",
          function: {
            name: wireName,
            arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments || {}),
          },
        };
        const prev = flushAssistantCalls();
        if (prev) {
          prev.tool_calls = [...(prev.tool_calls || []), call];
        } else {
          messages.push({ role: "assistant", content: null, tool_calls: [call] });
        }
        continue;
      }
      if (item.type === "function_call_output") {
        const output = typeof item.output === "string"
          ? item.output
          : Array.isArray(item.output)
            ? item.output.map((part) => (typeof part === "string" ? part : part?.type === "input_image" ? "[image]" : part?.text || JSON.stringify(part))).join("\n")
            : JSON.stringify(item.output ?? "");
        messages.push({ role: "tool", tool_call_id: String(item.call_id || ""), content: output });
        continue;
      }
      if (item.type === "reasoning") continue;
      if (item.type === "message" || item.role) {
        const rawRole = String(item.role || "user");
        const role = rawRole === "developer" ? "system" : ["system", "user", "assistant"].includes(rawRole) ? rawRole : "user";
        const content = responsesContentToChat(item.content);
        if (content || role === "user") messages.push({ role, content });
      }
    }
  }
  const chat = { model: String(reqBody?.model || ""), messages, stream: false };
  if (typeof reqBody?.max_output_tokens === "number" && reqBody.max_output_tokens > 0) chat.max_tokens = reqBody.max_output_tokens;
  if (typeof reqBody?.temperature === "number") chat.temperature = reqBody.temperature;
  if (reqBody?.reasoning?.effort && reqBody.reasoning.effort !== "none") chat.reasoning_effort = String(reqBody.reasoning.effort);
  if (Array.isArray(reqBody?.tools)) {
    const tools = [];
    for (const tool of reqBody.tools) {
      if (tool?.type === "function" && tool.name) {
        tools.push({
          type: "function",
          function: {
            name: String(tool.name),
            description: String(tool.description || ""),
            parameters: tool.parameters || { type: "object", properties: {} },
          },
        });
      } else if (tool?.type === "namespace" && tool.name && Array.isArray(tool.tools)) {
        const ns = String(tool.name);
        for (const sub of tool.tools) {
          if (sub?.type !== "function" || !sub.name) continue;
          const wireName = `${ns}__${sub.name}`;
          namespacedTools.set(wireName, { namespace: ns, name: String(sub.name) });
          tools.push({
            type: "function",
            function: {
              name: wireName,
              description: String(sub.description || ""),
              parameters: sub.parameters || { type: "object", properties: {} },
            },
          });
        }
      }
    }
    if (tools.length) chat.tools = tools;
  }
  if (typeof reqBody?.tool_choice === "string") chat.tool_choice = reqBody.tool_choice;
  else if (reqBody?.tool_choice?.type === "function" && reqBody.tool_choice.name) {
    chat.tool_choice = { type: "function", function: { name: String(reqBody.tool_choice.name) } };
  }
  return { chat, namespacedTools };
}

export function writeResponsesSseFromChat(res, data, fallbackModel = "", namespacedTools = null) {
  const respId = `resp_${randomBytes(8).toString("hex")}`;
  const model = String(data?.model || fallbackModel || "");
  const choice = Array.isArray(data?.choices) ? data.choices[0] || {} : {};
  const message = choice.message || {};
  const output = [];
  let seq = 0;
  const emit = (type, payload) => {
    seq += 1;
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq, ...payload })}\n\n`);
  };
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
  emit("response.created", { response: { id: respId, object: "response", status: "in_progress", model, output: [] } });

  const reasoning = typeof message.reasoning_content === "string"
    ? message.reasoning_content
    : typeof message.reasoning === "string" ? message.reasoning : "";
  if (reasoning.trim()) {
    const idx = output.length;
    const itemId = `rs_${randomBytes(6).toString("hex")}`;
    emit("response.output_item.added", { output_index: idx, item: { id: itemId, type: "reasoning", status: "in_progress", summary: [] } });
    emit("response.reasoning_summary_part.added", { item_id: itemId, output_index: idx, summary_index: 0, part: { type: "summary_text", text: "" } });
    emit("response.reasoning_summary_text.delta", { item_id: itemId, output_index: idx, summary_index: 0, delta: reasoning });
    emit("response.reasoning_summary_text.done", { item_id: itemId, output_index: idx, summary_index: 0, text: reasoning });
    emit("response.reasoning_summary_part.done", { item_id: itemId, output_index: idx, summary_index: 0, part: { type: "summary_text", text: reasoning } });
    const doneItem = { id: itemId, type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: reasoning }] };
    emit("response.output_item.done", { output_index: idx, item: doneItem });
    output.push(doneItem);
  }

  const text = typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? message.content.filter((part) => part?.type === "text" && part.text).map((part) => String(part.text)).join("")
      : "";
  if (text) {
    const idx = output.length;
    const itemId = `msg_${randomBytes(6).toString("hex")}`;
    emit("response.output_item.added", { output_index: idx, item: { id: itemId, type: "message", role: "assistant", status: "in_progress", content: [] } });
    emit("response.content_part.added", { item_id: itemId, output_index: idx, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
    emit("response.output_text.delta", { item_id: itemId, output_index: idx, content_index: 0, delta: text });
    emit("response.output_text.done", { item_id: itemId, output_index: idx, content_index: 0, text });
    emit("response.content_part.done", { item_id: itemId, output_index: idx, content_index: 0, part: { type: "output_text", text, annotations: [] } });
    const doneItem = { id: itemId, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    emit("response.output_item.done", { output_index: idx, item: doneItem });
    output.push(doneItem);
  }

  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const idx = output.length;
    const itemId = `fc_${randomBytes(6).toString("hex")}`;
    const callId = String(call.id || `call_${randomBytes(6).toString("hex")}`);
    const rawName = String(call.function?.name || call.name || "");
    const mapped = namespacedTools?.get(rawName);
    const nsFields = mapped ? { namespace: mapped.namespace, name: mapped.name } : { name: rawName };
    const rawArgs = call.function?.arguments ?? call.arguments ?? "{}";
    const args = typeof rawArgs === "string" ? (rawArgs.trim() ? rawArgs : "{}") : JSON.stringify(rawArgs);
    emit("response.output_item.added", { output_index: idx, item: { id: itemId, type: "function_call", status: "in_progress", call_id: callId, ...nsFields, arguments: "" } });
    emit("response.function_call_arguments.delta", { item_id: itemId, output_index: idx, delta: args });
    emit("response.function_call_arguments.done", { item_id: itemId, output_index: idx, arguments: args });
    const doneItem = { id: itemId, type: "function_call", status: "completed", call_id: callId, ...nsFields, arguments: args };
    emit("response.output_item.done", { output_index: idx, item: doneItem });
    output.push(doneItem);
  }

  const rawUsage = data?.usage || {};
  const inputTokens = Number(rawUsage.prompt_tokens) || 0;
  const outputTokens = Number(rawUsage.completion_tokens) || 0;
  const usage = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: Number(rawUsage.total_tokens) || (inputTokens + outputTokens),
    ...(rawUsage.prompt_tokens_details?.cached_tokens ? { input_tokens_details: { cached_tokens: Number(rawUsage.prompt_tokens_details.cached_tokens) || 0 } } : {}),
    ...(rawUsage.completion_tokens_details?.reasoning_tokens ? { output_tokens_details: { reasoning_tokens: Number(rawUsage.completion_tokens_details.reasoning_tokens) || 0 } } : {}),
  };
  emit("response.completed", { response: { id: respId, object: "response", status: "completed", model, output, usage } });
  res.end();
}

/**
 * Per-turn loopback HTTP bridge for CLI harnesses talking to a custom endpoint.
 * Keeps the endpoint's real API key out of the child process environment/config,
 * normalizes OpenAI/Anthropic paths and auth headers (including keyless servers),
 * strips OpenRouter-style reasoning_details when requested, and bridges Codex's
 * OpenAI Responses requests to OpenAI Chat Completions endpoints.
 */
export async function startCustomEndpointProxy({
  protocol,
  baseUrl,
  authHeader = "",
  apiKey = "",
  stripReasoningDetails = false,
  translateResponses = false,
  signal = null,
  onCall = null,
} = {}) {
  const token = `cora-${randomBytes(18).toString("hex")}`;
  const cleanBase = normalizeBaseUrl(baseUrl);
  const authHeaders = buildAuthHeaders(protocol, authHeader, apiKey);

  const authorize = (req) => {
    const auth = String(req.headers.authorization || "");
    const xKey = String(req.headers["x-api-key"] || "");
    return auth === `Bearer ${token}` || xKey === token;
  };

  const resolveUpstreamUrl = (rawUrl) => {
    const parsed = new URL(rawUrl || "/", "http://127.0.0.1");
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    if (protocol === "anthropic") {
      if (pathname === "/messages" || pathname === "/v1/messages") return anthropicUrl(cleanBase, "/messages");
      if (pathname === "/models" || pathname === "/v1/models") return anthropicUrl(cleanBase, "/models");
      if (pathname.startsWith("/v1/")) return anthropicUrl(cleanBase, pathname.slice(3));
      return anthropicUrl(cleanBase, pathname);
    }
    if (pathname === "/chat/completions" || pathname === "/v1/chat/completions") return openaiUrl(cleanBase, "/chat/completions");
    if (pathname === "/models" || pathname === "/v1/models") return openaiUrl(cleanBase, "/models");
    const suffix = /\/v\d+$/i.test(cleanBase) ? pathname.replace(/^\/v\d+(?=\/|$)/i, "") : pathname;
    return `${cleanBase}${suffix || ""}${parsed.search}`;
  };

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && (parsed.pathname === "/" || parsed.pathname === "/api/hello")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    if (!authorize(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unauthorized proxy request" } }));
      return;
    }
    const controller = new AbortController();
    let clientClosed = false;
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    res.on("close", () => {
      if (!res.writableEnded) {
        clientClosed = true;
        controller.abort();
      }
    });
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      let body = chunks.length ? Buffer.concat(chunks) : undefined;
      const forwardHeaders = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        const lower = key.toLowerCase();
        if (PROXY_SKIP_REQ_HEADERS.has(lower)) continue;
        forwardHeaders[key] = Array.isArray(value) ? value.join(", ") : value;
      }
      for (const [key, value] of Object.entries(authHeaders)) {
        if (key.toLowerCase() === "anthropic-version" && forwardHeaders["anthropic-version"]) continue;
        forwardHeaders[key] = value;
      }

      if (translateResponses && protocol === "openai" && req.method === "POST" && /^\/(?:v1\/)?responses\/?$/.test(parsed.pathname)) {
        const reqJson = JSON.parse(body ? body.toString("utf8") : "{}");
        const { chat: chatBody, namespacedTools } = responsesRequestToChatBody(reqJson);
        const meter = typeof onCall === "function" ? createHttpStreamMeter({ protocol: "openai", startedAt: Date.now(), requestModel: chatBody.model || "" }) : null;
        let upstreamRes;
        try {
          upstreamRes = await fetch(openaiUrl(cleanBase, "/chat/completions"), {
            method: "POST",
            headers: { ...forwardHeaders, "content-type": "application/json" },
            body: JSON.stringify(chatBody),
            signal: controller.signal,
          });
        } catch (err) {
          if (meter) { try { onCall(meter.finish({ httpStatus: 502, error: err?.message || "upstream error", aborted: controller.signal.aborted })); } catch {} }
          throw err;
        }
        const upstreamText = await upstreamRes.text();
        if (!upstreamRes.ok) {
          if (meter) {
            meter.onResponse(upstreamRes.status, upstreamRes.headers.get("content-type") || "application/json");
            meter.push(upstreamText);
            try { onCall(meter.finish({ httpStatus: upstreamRes.status })); } catch {}
          }
          res.writeHead(upstreamRes.status, { "Content-Type": upstreamRes.headers.get("content-type") || "application/json" });
          res.end(upstreamText);
          return;
        }
        let chatData;
        try { chatData = JSON.parse(upstreamText); }
        catch {
          if (meter) { try { onCall(meter.finish({ httpStatus: 502, error: "upstream returned non-JSON chat completion" })); } catch {} }
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "upstream returned non-JSON chat completion" } }));
          return;
        }
        if (meter) {
          meter.ingestJson(chatData);
          try { onCall(meter.finish({ httpStatus: upstreamRes.status })); } catch {}
        }
        writeResponsesSseFromChat(res, chatData, chatBody.model, namespacedTools);
        return;
      }

      const contentType = String(req.headers["content-type"] || "");
      if (stripReasoningDetails && protocol === "openai" && body && /application\/json/i.test(contentType)) {
        try {
          const parsedBody = JSON.parse(body.toString("utf8"));
          const cleaned = stripChatReasoningDetails(parsedBody);
          if (cleaned !== parsedBody) body = Buffer.from(JSON.stringify(cleaned));
        } catch {}
      }

      const targetUrl = resolveUpstreamUrl(req.url);
      const meter = typeof onCall === "function" && isCompletionRequest(req.method, parsed.pathname)
        ? createHttpStreamMeter({ protocol, startedAt: Date.now(), requestModel: extractRequestModel(body) })
        : null;
      let upstreamStatus = 0;
      let recorded = false;
      const emitMetric = (extra = {}) => {
        if (!meter || recorded) return;
        recorded = true;
        try { onCall(meter.finish({ httpStatus: upstreamStatus, ...extra })); } catch {}
      };
      try {
        const upstreamRes = await fetch(targetUrl, {
          method: req.method,
          headers: forwardHeaders,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
          signal: controller.signal,
        });
        upstreamStatus = upstreamRes.status;
        meter?.onResponse(upstreamRes.status, upstreamRes.headers.get("content-type") || "");
        const resHeaders = {};
        upstreamRes.headers.forEach((value, key) => {
          if (!PROXY_SKIP_RES_HEADERS.has(key.toLowerCase())) resHeaders[key] = value;
        });
        res.writeHead(upstreamRes.status, resHeaders);
        if (!upstreamRes.body) {
          res.end();
          emitMetric();
          return;
        }
        for await (const chunk of upstreamRes.body) {
          meter?.push(chunk);
          res.write(chunk);
        }
        res.end();
        emitMetric();
      } catch (err) {
        const completedBeforeClientClose = Boolean(
          clientClosed
          && !signal?.aborted
          && upstreamStatus >= 200 && upstreamStatus < 300
          && meter?.isComplete?.(),
        );
        if (completedBeforeClientClose) {
          emitMetric({ httpStatus: upstreamStatus });
        } else {
          emitMetric({ httpStatus: upstreamStatus || 502, error: err?.message || "custom endpoint proxy error", aborted: controller.signal.aborted });
        }
        throw err;
      }
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(error?.message || "custom endpoint proxy error") } }));
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}
