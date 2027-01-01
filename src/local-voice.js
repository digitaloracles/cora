import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { keyHint } from "./key-hint.js";
import { ValidationError } from "./store.js";
import { VOICE_LANGUAGES, speakable } from "./voice.js";

const LOCAL_VOICE_AAD = "cora.local.voice.v1";
const AUDIO_FILE_LIMIT = 25 * 1024 * 1024;
const FRAME_LIMIT = 2 * 1024 * 1024;
const CATALOG_MS = 5 * 60 * 1000;
const STT_RATES = new Set([8000, 12000, 16000, 22050, 24000, 32000, 44100, 48000]);
const TTS_RATES = new Set([16000, 22050, 24000, 44100, 48000]);
const LOCAL_PREFERRED = ["it_male", "casual_male", "neutral_male", "it_female", "casual_female", "neutral_female", "cheerful_female", "ryan", "aiden", "eric", "dylan", "serena", "vivian"];

export class LocalVoiceError extends Error {
  constructor(message, { code = "local_voice_error", status = 0, requestId = "", recoverable = false } = {}) {
    super(message);
    this.name = "LocalVoiceError";
    this.code = code;
    this.status = status;
    this.requestId = requestId;
    this.recoverable = recoverable;
  }
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

function sealValue(key, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(LOCAL_VOICE_AAD));
  const data = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function unsealValue(key, sealed) {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
  decipher.setAAD(Buffer.from(LOCAL_VOICE_AAD));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]).toString("utf8");
}

export function normalizeLocalVoiceUrl(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new ValidationError("URL del server vocale non valido (usa http:// o https://)");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new ValidationError("URL del server vocale non valido: usa http:// o https://");
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError("Non inserire credenziali nell'URL del server vocale");
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function toWsUrl(baseUrl, path) {
  const clean = normalizeLocalVoiceUrl(baseUrl);
  const wsBase = clean.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  return `${wsBase}${path}`;
}

function normalizeVoiceEntry(item) {
  const id = String(item?.id || "").trim();
  if (!id) return null;
  const gender = ["male", "female"].includes(String(item?.gender || "").toLowerCase())
    ? String(item.gender).toLowerCase()
    : "";
  const languages = Array.isArray(item?.languages)
    ? item.languages.map((code) => String(code || "").toLowerCase().split("-")[0]).filter((code) => VOICE_LANGUAGES.includes(code))
    : [];
  return {
    id,
    name: String(item?.name || id).trim().slice(0, 80),
    gender,
    languages: languages.length ? [...new Set(languages)] : [...VOICE_LANGUAGES],
    description: String(item?.description || "").trim().slice(0, 240),
  };
}

/**
 * Picks a deterministic voice from the local gateway catalog for an agent:
 * its own configured voice if present in the catalog, else gender-matched native voices for the
 * language (never spilling onto foreign-accent voices when native voices exist).
 */
export function localVoiceFor(agent, agents = [], catalog = [], language = "it") {
  const voices = Array.isArray(catalog) ? catalog : [];
  if (!voices.length) return String(agent?.voice || "").trim() || (agent?.gender === "female" ? "it_female" : "it_male");
  const ids = new Set(voices.map((item) => item.id));
  if (agent?.voice && ids.has(agent.voice)) return agent.voice;

  const lang = String(language || "it").toLowerCase().split("-")[0] || "it";
  const rank = (item) => {
    const native = item.id.startsWith(`${lang}_`) ? 0 : item.languages.includes(lang) ? 1 : 2;
    const pref = LOCAL_PREFERRED.indexOf(item.id);
    return native * 100 + (pref >= 0 ? pref : 50);
  };
  const poolFor = (gender) => {
    const own = gender ? voices.filter((item) => item.gender === gender) : voices;
    const base = own.length ? own : voices;
    const native = base.filter((item) => item.id.startsWith(`${lang}_`));
    const langMatch = base.filter((item) => item.languages.includes(lang));
    const eligible = native.length ? native : langMatch.length ? langMatch : base;
    return [...eligible].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
  };

  const counts = new Map();
  for (const other of agents) {
    if (!other || other.id === agent?.id) continue;
    if (other.voice && ids.has(other.voice)) counts.set(other.voice, (counts.get(other.voice) || 0) + 1);
  }
  const pickFrom = (pool) => {
    const unused = pool.find((item) => !counts.get(item.id));
    if (unused) return unused;
    return [...pool].sort((a, b) => (counts.get(a.id) || 0) - (counts.get(b.id) || 0) || rank(a) - rank(b) || a.id.localeCompare(b.id))[0];
  };
  const ordered = [...agents].filter(Boolean).sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.id || "").localeCompare(String(b.id || "")));
  const targetId = agent?.id;
  for (const entry of ordered) {
    if (entry.voice && ids.has(entry.voice)) continue;
    const pool = poolFor(entry.gender);
    const chosen = pickFrom(pool) || pool[0];
    if (entry.id === targetId) return chosen?.id || voices[0].id;
    if (chosen) counts.set(chosen.id, (counts.get(chosen.id) || 0) + 1);
  }
  const pool = poolFor(agent?.gender);
  return (pickFrom(pool) || pool[0] || voices[0]).id;
}

class LocalVoiceSession extends EventEmitter {
  constructor({ url, key = "", kind, start, socketFactory, connectTimeoutMs, finishTimeoutMs, keepaliveMs, maxBufferedBytes, signal }) {
    super();
    this.kind = kind;
    this.state = "connecting";
    this.requestId = "";
    this.speaking = false;
    this.finishTimeoutMs = finishTimeoutMs;
    this.maxBufferedBytes = maxBufferedBytes;
    this._ready = deferred();
    this._done = deferred();
    this.ready = this._ready.promise;
    this.done = this._done.promise;
    this.signal = signal;
    this.abortListener = () => this.abort();
    if (signal?.aborted) {
      this.fail(new LocalVoiceError("Local voice session cancelled", { code: "aborted" }));
      return;
    }
    signal?.addEventListener("abort", this.abortListener, { once: true });
    try {
      const headers = key ? { Authorization: `Bearer ${key}` } : {};
      this.socket = socketFactory(url, { headers, maxPayload: FRAME_LIMIT, handshakeTimeout: connectTimeoutMs });
      this.timer = setTimeout(() => this.fail(new LocalVoiceError("Local voice session start timed out", { code: "start_timeout" })), connectTimeoutMs);
      this.timer.unref?.();
      this.socket.on("unexpected-response", (_request, response) => {
        const status = Number(response.statusCode) || 0;
        response.resume();
        this.fail(new LocalVoiceError(`Local voice WebSocket refused (${status})`, { code: "upgrade_refused", status }));
      });
      this.socket.on("error", () => this.fail(new LocalVoiceError("Local voice WebSocket connection failed", { code: "connection_error" })));
      this.socket.on("open", () => {
        if (this.state !== "connecting") return;
        try {
          this.sendJson(start, true);
          if (kind === "stt") {
            this.keepalive = setInterval(() => {
              if (this.state !== "ready") return;
              try { this.sendJson({ type: "keepalive" }); } catch (error) { this.fail(error); }
            }, keepaliveMs);
            this.keepalive.unref?.();
          }
        } catch (error) {
          this.fail(error);
        }
      });
      this.socket.on("message", (data, isBinary) => this.handleMessage(data, isBinary));
      this.socket.on("close", (code) => {
        if (["done", "failed"].includes(this.state)) return;
        this.fail(new LocalVoiceError(`Local voice session closed (${Number(code) || 0})`, { code: code === 4401 ? "unauthorized" : "unexpected_close", status: code === 4401 ? 401 : 0, requestId: this.requestId }));
      });
    } catch {
      this.fail(new LocalVoiceError("Local voice WebSocket could not start", { code: "connection_error" }));
    }
  }

  started() {
    if (this.state !== "connecting") return;
    clearTimeout(this.timer);
    this.state = "ready";
    this._ready.resolve(this);
    this.emit("ready");
  }

  sendJson(message, starting = false) {
    if ((!starting && this.state !== "ready") || this.socket?.readyState !== WebSocket.OPEN) {
      throw new LocalVoiceError("Local voice session is not writable", { code: "not_ready" });
    }
    const text = JSON.stringify(message);
    if (Buffer.byteLength(text) > FRAME_LIMIT) throw new LocalVoiceError("Local voice message exceeds frame limit", { code: "frame_limit" });
    if (this.socket.bufferedAmount > this.maxBufferedBytes) throw new LocalVoiceError("Local voice transport is congested", { code: "backpressure" });
    this.socket.send(text, (error) => {
      if (error) this.fail(new LocalVoiceError("Local voice message could not be sent", { code: "send_error" }));
    });
  }

  sendBinary(bytes) {
    if (this.state !== "ready" || this.socket?.readyState !== WebSocket.OPEN) {
      throw new LocalVoiceError("Local voice session is not writable", { code: "not_ready" });
    }
    if (bytes.byteLength > FRAME_LIMIT) throw new LocalVoiceError("Local voice audio chunk exceeds frame limit", { code: "frame_limit" });
    if (this.socket.bufferedAmount + bytes.byteLength > this.maxBufferedBytes) {
      throw new LocalVoiceError("Local voice audio transport is congested", { code: "backpressure" });
    }
    this.socket.send(bytes, { binary: true }, (error) => {
      if (error) this.fail(new LocalVoiceError("Local voice audio could not be sent", { code: "send_error" }));
    });
  }

  handleMessage(data, isBinary) {
    if (["done", "failed"].includes(this.state)) return;
    if (isBinary) {
      if (this.kind === "tts") this.emit("audio", Buffer.from(data));
      return;
    }
    let event;
    try {
      event = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
    } catch {
      this.fail(new LocalVoiceError("Local voice sent invalid JSON", { code: "invalid_frame", requestId: this.requestId }));
      return;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) return;
    const type = String(event.type || event.event || "");
    if (type === "error") {
      const error = new LocalVoiceError(String(event.message || "Local voice provider error").slice(0, 200), {
        code: typeof event.error_type === "string" ? event.error_type : typeof event.code === "string" ? event.code : "provider_error",
        status: Number(event.status) || 0,
        requestId: this.requestId,
        recoverable: event.recoverable === true,
      });
      if (error.recoverable) this.emit("providerError", error);
      else this.fail(error);
      return;
    }
    if (this.kind === "stt") {
      if (type === "session_started") {
        if (typeof event.request_id === "string") this.requestId = event.request_id.slice(0, 200);
        this.started();
      } else if (this.state === "connecting") {
        this.fail(new LocalVoiceError("Local voice STT event before session start", { code: "invalid_frame" }));
        return;
      }
      this.emit("event", event);
      if (type) this.emit(type, event);
      if (type === "session_done") this.complete(event);
      return;
    }
    if (type === "ready") {
      this.started();
    } else if (type === "finish") {
      if (event.reason && event.reason !== "stop") {
        this.fail(new LocalVoiceError("Local voice synthesis failed", { code: "synthesis_error" }));
        return;
      }
      this.complete(event);
    }
    this.emit("event", event);
  }

  sendAudio(bytes) {
    if (this.kind !== "stt") throw new TypeError("Audio input requires STT");
    if (!(bytes instanceof Uint8Array)) throw new TypeError("Audio must be PCM bytes");
    if (!bytes.byteLength) return;
    this.sendBinary(bytes);
  }

  setAgentSpeaking(speaking) {
    if (this.kind !== "stt" || typeof speaking !== "boolean") throw new TypeError("STT speaking must be boolean");
    if (this.speaking === speaking) return;
    this.sendJson({ type: "agent_speaking", speaking });
    this.speaking = speaking;
  }

  addContext(items = [], { resetHistory = false } = {}) {
    if (this.kind !== "stt") throw new TypeError("Context requires STT");
    this.sendJson({ type: "context_add", items, reset_history: Boolean(resetHistory) });
  }

  finalize() {
    if (this.kind !== "stt") throw new TypeError("Finalize requires STT");
    this.sendJson({ type: "finalize" });
  }

  sendText(text) {
    if (this.kind !== "tts" || typeof text !== "string") throw new TypeError("TTS text must be a string");
    if (text) this.sendJson({ type: "text", text });
  }

  flush() {
    if (this.kind !== "tts") throw new TypeError("Flush requires TTS");
    this.sendJson({ type: "flush" });
  }

  end() {
    if (["ending", "done", "failed"].includes(this.state)) return this.done;
    this.sendJson(this.kind === "stt" ? { type: "audio_done" } : { type: "end" });
    this.state = "ending";
    clearInterval(this.keepalive);
    this.timer = setTimeout(() => this.fail(new LocalVoiceError("Local voice session did not finish", { code: "finish_timeout" })), this.finishTimeoutMs);
    this.timer.unref?.();
    return this.done;
  }

  complete(event) {
    if (["done", "failed"].includes(this.state)) return;
    this.state = "done";
    this.cleanup();
    this._done.resolve(event);
    try { this.socket.close(1000); } catch {}
    this.emit("finish", event);
  }

  fail(error) {
    if (["done", "failed"].includes(this.state)) return;
    this.state = "failed";
    this.cleanup();
    this._ready.reject(error);
    this._done.reject(error);
    try { this.socket?.terminate(); } catch {}
    this.emit("failure", error);
    if (this.listenerCount("error")) this.emit("error", error);
  }

  abort() { this.fail(new LocalVoiceError("Local voice session cancelled", { code: "aborted" })); }
  close() { this.abort(); }

  cleanup() {
    clearTimeout(this.timer);
    clearInterval(this.keepalive);
    this.signal?.removeEventListener("abort", this.abortListener);
  }
}

export class LocalVoice {
  constructor({
    store = null,
    sealKey = "",
    envUrl = "",
    envKey = "",
    vaultKeyFor = null,
    fetchImpl = fetch,
    socketFactory = (url, options) => new WebSocket(url, options),
    connectTimeoutMs = 15000,
    finishTimeoutMs = 45000,
    keepaliveMs = 10000,
    maxBufferedBytes = FRAME_LIMIT * 2,
    fileTimeoutMs = 120000,
  } = {}) {
    this.store = store;
    this.sealKey = sealKey ? Buffer.from(hkdfSync("sha256", Buffer.from(String(sealKey)), Buffer.alloc(0), Buffer.from("cora local voice v1"), 32)) : null;
    this.envUrl = envUrl ? normalizeLocalVoiceUrl(envUrl) : "";
    this.envKey = String(envKey || "").trim();
    this.vaultKeyFor = vaultKeyFor;
    this.fetch = fetchImpl;
    this.socketFactory = socketFactory;
    this.connectTimeoutMs = connectTimeoutMs;
    this.finishTimeoutMs = finishTimeoutMs;
    this.keepaliveMs = keepaliveMs;
    this.maxBufferedBytes = maxBufferedBytes;
    this.fileTimeoutMs = fileTimeoutMs;
    this.catalog = { at: 0, voices: [] };
  }

  stored() {
    const saved = this.store?.value?.("localVoice", null);
    if (saved && typeof saved === "object") return saved;
    if (this.envUrl) {
      return { enabled: true, url: this.envUrl, fallback: false, env: true };
    }
    return { enabled: false, url: "", fallback: false };
  }

  unsealKey(record) {
    if (record?.sealed && this.sealKey) {
      try { return unsealValue(this.sealKey, record.sealed); } catch { return ""; }
    }
    return "";
  }

  resolved(record = this.stored()) {
    const url = record?.url ? String(record.url).trim() : this.envUrl;
    const key = this.unsealKey(record) || this.envKey || (typeof this.vaultKeyFor === "function" ? String(this.vaultKeyFor() || "").trim() : "");
    const enabled = Boolean(record?.enabled);
    const fallback = Boolean(record?.fallback);
    const configured = Boolean(url);
    return {
      url,
      key,
      enabled,
      configured,
      active: enabled && configured,
      fallback,
      hasKey: Boolean(key),
      keyHint: key ? keyHint(key) : "",
      lastProbe: record?.lastProbe || null,
    };
  }

  get configured() { return this.resolved().configured; }
  get active() { return this.resolved().active; }
  get enabled() { return this.active; }
  get fallback() { return this.resolved().fallback; }

  view({ owner = false } = {}) {
    const cur = this.resolved();
    const probe = cur.lastProbe || null;
    return {
      enabled: cur.enabled,
      configured: cur.configured,
      active: cur.active,
      url: cur.url,
      hasKey: cur.hasKey,
      ...(owner ? { keyHint: cur.keyHint } : {}),
      fallback: cur.fallback,
      status: probe?.ok === true ? "ready" : probe?.ok === false ? "error" : cur.configured ? "unverified" : "unconfigured",
      ttsModel: probe?.ttsModel || "",
      sttModel: probe?.sttModel || "",
      ttsKind: probe?.ttsKind || "",
      voicesCount: Number(probe?.voicesCount) || 0,
      mlxActiveMb: Number(probe?.mlxActiveMb) || 0,
      lastError: probe?.error || "",
      checkedAt: probe?.checkedAt || "",
    };
  }

  save(input = {}) {
    const prev = this.store?.value?.("localVoice", null) || {};
    const url = input.url !== undefined ? normalizeLocalVoiceUrl(input.url) : (prev.url || this.envUrl || "");
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : Boolean(prev.enabled);
    const fallback = input.fallback !== undefined ? Boolean(input.fallback) : Boolean(prev.fallback);
    if (enabled && !url) throw new ValidationError("Inserisci l'URL del server vocale locale prima di attivarlo");

    let sealed = prev.sealed || null;
    if (input.clearKey === true) {
      sealed = null;
    } else if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      if (!this.sealKey) throw new ValidationError("Impossibile cifrare la chiave su questa istanza");
      sealed = sealValue(this.sealKey, input.apiKey.trim());
    }

    const next = {
      enabled,
      url,
      fallback,
      ...(sealed ? { sealed } : {}),
      lastProbe: url === prev.url ? (prev.lastProbe || null) : null,
      updatedAt: new Date().toISOString(),
    };
    this.store?.setValue?.("localVoice", next);
    this.catalog = { at: 0, voices: [] };
    return this.view({ owner: true });
  }

  headers(key) {
    return key ? { Authorization: `Bearer ${key}` } : {};
  }

  async probe(input = {}) {
    const cur = this.resolved();
    const url = input.url !== undefined ? normalizeLocalVoiceUrl(input.url) : cur.url;
    if (!url) throw new ValidationError("Inserisci l'URL del server vocale locale");
    const key = input.clearKey === true
      ? ""
      : typeof input.apiKey === "string" && input.apiKey.trim()
        ? input.apiKey.trim()
        : cur.key;
    const headers = this.headers(key);
    const startedAt = Date.now();
    let healthRes;
    try {
      healthRes = await this.fetch(`${url}/v1/health`, { headers, signal: AbortSignal.timeout(10000) });
      if (healthRes.status === 404) {
        healthRes = await this.fetch(`${url}/health`, { headers, signal: AbortSignal.timeout(10000) });
      }
    } catch (error) {
      const msg = error?.name === "TimeoutError" ? "Server vocale locale troppo lento (timeout)" : "Server vocale locale non raggiungibile";
      return this.recordProbeIfSame(url, { ok: false, error: msg, checkedAt: new Date().toISOString() });
    }
    if (healthRes.status === 401 || healthRes.status === 403) {
      return this.recordProbeIfSame(url, { ok: false, status: healthRes.status, error: "Token API rifiutato dal server vocale locale", checkedAt: new Date().toISOString() });
    }
    const health = await healthRes.json().catch(() => null);
    if (!healthRes.ok || !health) {
      return this.recordProbeIfSame(url, { ok: false, status: healthRes.status, error: `Risposta HTTP ${healthRes.status} da /health`, checkedAt: new Date().toISOString() });
    }
    if (health.ok === false) {
      return this.recordProbeIfSame(url, { ok: false, status: 503, error: `Server vocale non ancora pronto (${health.status || "starting"})`, checkedAt: new Date().toISOString() });
    }

    let voices = [];
    try {
      const vRes = await this.fetch(`${url}/v1/voices`, { headers, signal: AbortSignal.timeout(10000) });
      if (vRes.status === 401 || vRes.status === 403) {
        return this.recordProbeIfSame(url, { ok: false, status: vRes.status, error: "Token API rifiutato su /v1/voices", checkedAt: new Date().toISOString() });
      }
      if (!vRes.ok) {
        return this.recordProbeIfSame(url, { ok: false, status: vRes.status, error: `Errore HTTP ${vRes.status} su /v1/voices`, checkedAt: new Date().toISOString() });
      }
      const vJson = await vRes.json().catch(() => ({}));
      voices = (Array.isArray(vJson.voices) ? vJson.voices : []).map(normalizeVoiceEntry).filter(Boolean);
    } catch {
      return this.recordProbeIfSame(url, { ok: false, error: "Errore nella lettura del catalogo voci (/v1/voices)", checkedAt: new Date().toISOString() });
    }

    const result = {
      ok: true,
      status: 200,
      latencyMs: Date.now() - startedAt,
      ttsModel: String(health.tts_model || ""),
      sttModel: String(health.stt_model || ""),
      ttsKind: String(health.tts_kind || ""),
      sampleRate: Number(health.sample_rate) || 24000,
      voicesCount: voices.length || Number(health.voices_count) || 0,
      mlxActiveMb: Number(health.mlx_active_mb) || 0,
      error: "",
      checkedAt: new Date().toISOString(),
    };
    if (url === cur.url) {
      this.catalog = { at: Date.now(), voices };
    }
    this.recordProbeIfSame(url, result);
    return { ...result, voices };
  }

  recordProbeIfSame(url, probe) {
    const saved = this.store?.value?.("localVoice", null);
    if (saved && saved.url === url) {
      this.store.setValue("localVoice", { ...saved, lastProbe: probe });
    }
    return probe;
  }

  async voices({ fresh = false } = {}) {
    const cur = this.resolved();
    if (!cur.configured) throw new LocalVoiceError("Voce locale non configurata", { code: "not_configured" });
    if (!fresh && this.catalog.voices.length && Date.now() - this.catalog.at < CATALOG_MS) return this.catalog.voices;
    let res;
    try {
      res = await this.fetch(`${cur.url}/v1/voices`, { headers: this.headers(cur.key), signal: AbortSignal.timeout(15000) });
    } catch (error) {
      throw new LocalVoiceError(error?.name === "TimeoutError" ? "Server vocale locale troppo lento" : "Server vocale locale non raggiungibile", { code: error?.name === "TimeoutError" ? "timeout" : "connection_error" });
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new LocalVoiceError(`Voce locale ${res.status}${body?.detail ? `: ${String(body.detail).slice(0, 160)}` : ""}`, { code: "provider_error", status: res.status });
    const list = (Array.isArray(body?.voices) ? body.voices : []).map(normalizeVoiceEntry).filter(Boolean);
    this.catalog = { at: Date.now(), voices: list };
    return list;
  }

  async transcribe(bytes, { filename = "voice.ogg", languages = [] } = {}) {
    const cur = this.resolved();
    if (!cur.configured) throw new LocalVoiceError("Voce locale non configurata", { code: "not_configured" });
    if (!bytes?.length) throw new LocalVoiceError("audio vuoto", { code: "empty_audio" });
    if (bytes.length > AUDIO_FILE_LIMIT) throw new LocalVoiceError("audio troppo lungo", { code: "too_large" });
    const form = new FormData();
    form.append("file", new Blob([bytes]), String(filename).replace(/[^\w.-]/g, "_").slice(-80) || "voice.ogg");
    const hints = [...new Set((languages || []).filter(Boolean))];
    form.append("language", hints.length === 1 ? hints[0] : "auto");
    let res;
    try {
      res = await this.fetch(`${cur.url}/v1/stt/transcribe`, {
        method: "POST",
        headers: this.headers(cur.key),
        body: form,
        signal: AbortSignal.timeout(this.fileTimeoutMs),
      });
    } catch (error) {
      throw new LocalVoiceError(error?.name === "TimeoutError" ? "trascrizione locale troppo lenta" : "Server vocale locale non raggiungibile", { code: error?.name === "TimeoutError" ? "timeout" : "connection_error" });
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new LocalVoiceError(`Voce locale ${res.status}${body?.detail ? `: ${String(body.detail).slice(0, 160)}` : ""}`, { code: "provider_error", status: res.status });
    const code = String(body?.language || "").toLowerCase();
    return {
      text: String(body?.text || "").replace(/\s+/g, " ").trim(),
      language: /^[a-z]{2,3}$/.test(code) ? code : "",
    };
  }

  async synthesize(text, { voice = "", language = "it", format = "mp3", speed = 1 } = {}) {
    const cur = this.resolved();
    if (!cur.configured) throw new LocalVoiceError("Voce locale non configurata", { code: "not_configured" });
    const spoken = speakable(text);
    if (!spoken) throw new LocalVoiceError("niente da dire", { code: "empty_text" });
    let res;
    try {
      res = await this.fetch(`${cur.url}/v1/tts/synthesize`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.headers(cur.key) },
        body: JSON.stringify({ text: spoken, voice: String(voice || ""), language: language || "it", format, sample_rate: 24000, speed }),
        signal: AbortSignal.timeout(this.fileTimeoutMs),
      });
    } catch (error) {
      throw new LocalVoiceError(error?.name === "TimeoutError" ? "sintesi locale troppo lenta" : "Server vocale locale non raggiungibile", { code: error?.name === "TimeoutError" ? "timeout" : "connection_error" });
    }
    if (!res.ok) {
      const detail = await res.json().then((b) => b?.detail || b?.error || "").catch(() => "");
      throw new LocalVoiceError(`Voce locale ${res.status}${detail ? `: ${String(detail).slice(0, 160)}` : ""}`, { code: "provider_error", status: res.status });
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length < 100) throw new LocalVoiceError("audio vuoto dal server vocale locale", { code: "empty_audio" });
    return bytes;
  }

  openStt({ sampleRate = 48000, language = "auto", history = [], terms = [], reference = "", signal } = {}) {
    const cur = this.resolved();
    if (!cur.configured) throw new LocalVoiceError("Voce locale non configurata", { code: "not_configured" });
    if (!STT_RATES.has(sampleRate)) throw new TypeError("Unsupported local voice PCM sample rate");
    return new LocalVoiceSession({
      url: toWsUrl(cur.url, "/v1/stt/stream"),
      key: cur.key,
      kind: "stt",
      start: {
        type: "config",
        audio: { format: "pcm_s16le", sample_rate: sampleRate, channels: 1 },
        language: language || "auto",
        turn_detection: { eager: true },
        context: { history, terms },
        ...(reference ? { client_reference_id: String(reference).slice(0, 256) } : {}),
      },
      socketFactory: this.socketFactory,
      connectTimeoutMs: this.connectTimeoutMs,
      finishTimeoutMs: this.finishTimeoutMs,
      keepaliveMs: this.keepaliveMs,
      maxBufferedBytes: this.maxBufferedBytes,
      signal,
    });
  }

  openTts({ voice = "", language = "it", sampleRate = 24000, speed = 1, signal } = {}) {
    const cur = this.resolved();
    if (!cur.configured) throw new LocalVoiceError("Voce locale non configurata", { code: "not_configured" });
    if (!TTS_RATES.has(sampleRate)) throw new TypeError("Unsupported local voice TTS sample rate");
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw new TypeError("Invalid local voice speaking speed");
    return new LocalVoiceSession({
      url: toWsUrl(cur.url, "/v1/tts/stream"),
      key: cur.key,
      kind: "tts",
      start: {
        type: "start",
        voice: String(voice || ""),
        language: language || "it",
        sample_rate: sampleRate,
        speed,
      },
      socketFactory: this.socketFactory,
      connectTimeoutMs: this.connectTimeoutMs,
      finishTimeoutMs: this.finishTimeoutMs,
      keepaliveMs: this.keepaliveMs,
      maxBufferedBytes: this.maxBufferedBytes,
      signal,
    });
  }
}
