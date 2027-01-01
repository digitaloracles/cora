import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { runProcess } from "./box.js";

/**
 * Soniox: how agents hear voice messages (speech to text) and how they answer in a voice
 * of their own (text to speech). Voice messages get voice-only answers unless asked otherwise.
 * One key per instance; without it agents see a voice message as an attachment, as before.
 */
export const VOICE_LANGUAGES = ["it", "en", "es", "fr", "de", "pt"];
export const AUDIO_LIMIT_BYTES = 25 * 1024 * 1024;

export function writtenReplyEvidence(content, evidence) {
  if (typeof evidence !== "string" || !evidence.trim() || evidence.length > 500 || !String(content || "").includes(evidence)) return false;
  return /\b(?:testo|text|texto|texte|written|schriftlich|scritt[oa]|iscritto|escrit[oa]|ecrit(?:e)?)\b/iu.test(evidence.normalize("NFD").replace(/\p{M}/gu, ""));
}
export function asksForWrittenReply(content) {
  const request = String(content || "")
    .replace(/^\(in risposta a [\s\S]+?"\)\s*/i, "")
    .replace(/^@[^\s,:]+[, :]*\s*/u, "")
    .trim();
  const bare = /^(?:scrivi|scrivimi|write back|reply in writing)[.!\s]*$/iu;
  const repeated = /^scrivi[\s,!]+(?:[^\s,.!?]+[\s,!]+){0,2}scrivi[.!\s]*$/iu;
  const format = /^(?:rispondi(?:mi)?|scrivi(?:mi)?)\s+(?:solo\s+)?(?:per iscritto|in (?:forma scritta|testo)|scritto)(?=\s|[!.,:]|$)/iu;
  return bare.test(request) || repeated.test(request) || format.test(request);
}

const STT_MODEL = "stt-async-v5";
const TTS_MODEL = "tts-rt-v2";
const SPEECH_LIMIT = 1200;
const CATALOG_MS = 60 * 60 * 1000;
const TTS_WS_URL = "wss://tts-rt.soniox.com/tts-websocket";
// Soniox's real-time speed range: outside it a stream is refused.
export const SONIOX_SPEED = { min: 0.7, max: 1.3 };
// The Italian voices agents take in a call when nobody chose one, the measured ones first (Seb, 30/11: back to Soniox).
export const SONIOX_PREFERRED = ["Riccardo", "Massimo", "Giulio", "Alessandro", "Davide", "Marco", "Giulia", "Valeria"];

// Soniox's voices speak every language but say their accent only in words: the language a voice sounds native in.
const ACCENTS = [
  ["it", /\bItalian\b/i],
  ["es", /\b(Spanish|Mexican|Argentin\w*|Colombian|Castilian|Latin American|Chilean|Peruvian)\b/i],
  ["fr", /\b(French|Parisian|Qu[ée]b[ée]c\w*)\b/i],
  ["de", /\b(German|Austrian|Bavarian)\b/i],
  ["pt", /\b(Portuguese|Brazilian|Lisbon)\b/i],
  ["en", /\b(English|American|British|Australian|Irish|Scottish|Canadian|Southern|Texan|Californian|London|Cockney)\b/i],
];

export function accentOf(description) {
  return ACCENTS.find(([, words]) => words.test(String(description || "")))?.[0] || "";
}

export class VoiceError extends Error {
  constructor(message, { code = "voice_error", status = 0 } = {}) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/**
 * One real-time speech stream on Soniox: text in, 16-bit mono PCM out as it is made.
 * The same shape as a Fish speech session (ready, sendText, flush, end, abort, "audio"),
 * so a call speaks through either. One WebSocket per stream: a reply opens it and closes it.
 */
export class SonioxSpeech extends EventEmitter {
  constructor({ key, url = TTS_WS_URL, model = TTS_MODEL, voice, language = "it", sampleRate = 24000, speed = 1, immediate = false, socketFactory = (address, options) => new WebSocket(address, options), connectTimeoutMs = 15000, finishTimeoutMs = 60000, signal } = {}) {
    super();
    this.state = "connecting";
    this.streamId = `cora-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.pending = "";
    this.immediate = Boolean(immediate);
    this.finishTimeoutMs = finishTimeoutMs;
    this._ready = deferred();
    this._done = deferred();
    this.ready = this._ready.promise;
    this.done = this._done.promise;
    this.signal = signal;
    this.abortListener = () => this.abort();
    if (signal?.aborted) { this.fail(new VoiceError("Soniox speech cancelled", { code: "aborted" })); return; }
    signal?.addEventListener("abort", this.abortListener, { once: true });
    const rate = Math.min(SONIOX_SPEED.max, Math.max(SONIOX_SPEED.min, Number(speed) || 1));
    const config = { stream_id: this.streamId, model, language: language || "it", voice, audio_format: "pcm_s16le", sample_rate: sampleRate, ...(rate !== 1 ? { speed: rate } : {}) };
    try {
      this.socket = socketFactory(url, { headers: { Authorization: `Bearer ${key}` }, handshakeTimeout: connectTimeoutMs });
      this.timer = setTimeout(() => this.fail(new VoiceError("Soniox speech start timed out", { code: "start_timeout" })), connectTimeoutMs);
      this.timer.unref?.();
      this.socket.on("unexpected-response", (_request, response) => {
        const status = Number(response.statusCode) || 0;
        response.resume();
        this.fail(new VoiceError(`Soniox WebSocket refused (${status})`, { code: "upgrade_refused", status }));
      });
      this.socket.on("error", () => this.fail(new VoiceError("Soniox WebSocket connection failed", { code: "connection_error" })));
      this.socket.on("open", () => {
        if (this.state !== "connecting") return;
        try {
          this.socket.send(JSON.stringify(config));
          clearTimeout(this.timer);
          this.state = "ready";
          this._ready.resolve(this);
          this.emit("ready");
        } catch { this.fail(new VoiceError("Soniox speech could not start", { code: "connection_error" })); }
      });
      this.socket.on("message", (bytes) => this.message(bytes));
      this.socket.on("close", (code) => {
        if (["done", "failed"].includes(this.state)) return;
        this.fail(new VoiceError(`Soniox speech closed before completion (${Number(code) || 0})`, { code: "unexpected_close" }));
      });
    } catch {
      this.fail(new VoiceError("Soniox WebSocket could not start", { code: "connection_error" }));
    }
  }

  message(bytes) {
    if (["done", "failed"].includes(this.state)) return;
    let event;
    try { event = JSON.parse(String(bytes)); } catch { this.fail(new VoiceError("Soniox sent an invalid message", { code: "invalid_frame" })); return; }
    if (!event || typeof event !== "object") return;
    if (event.stream_id && event.stream_id !== this.streamId) return;
    if (event.error_code || event.error_type) {
      const code = typeof event.error_type === "string" && /^[a-z_]{1,80}$/.test(event.error_type) ? event.error_type : "provider_error";
      this.fail(new VoiceError(`Soniox speech failed (${code})`, { code, status: Number(event.error_code) || 0 }));
      return;
    }
    if (typeof event.audio === "string" && event.audio) this.emit("audio", Buffer.from(event.audio, "base64"));
    if (event.terminated) this.complete(event);
  }

  send(message) {
    if (this.state !== "ready" || this.socket?.readyState !== WebSocket.OPEN) throw new VoiceError("Soniox speech is not writable", { code: "not_ready" });
    this.socket.send(JSON.stringify({ stream_id: this.streamId, ...message }));
  }

  /** Text is held back by one chunk unless immediate streaming mode is enabled. */
  sendText(text) {
    if (typeof text !== "string") throw new TypeError("Speech text must be a string");
    if (!text) return;
    if (this.immediate) {
      this.send({ text, text_end: false });
      return;
    }
    if (this.pending) this.send({ text: this.pending, text_end: false });
    this.pending = text;
  }

  flush() {}

  end() {
    if (["ending", "done", "failed"].includes(this.state)) return this.done;
    this.send({ text: this.pending, text_end: true });
    this.pending = "";
    this.state = "ending";
    this.timer = setTimeout(() => this.fail(new VoiceError("Soniox speech did not finish", { code: "finish_timeout" })), this.finishTimeoutMs);
    this.timer.unref?.();
    return this.done;
  }

  complete(event) {
    if (["done", "failed"].includes(this.state)) return;
    this.state = "done";
    this.cleanup();
    this._done.resolve(event);
    this.socket?.close(1000);
    this.emit("finish", event);
  }

  fail(error) {
    if (["done", "failed"].includes(this.state)) return;
    const live = this.state === "ready" || this.state === "ending";
    this.state = "failed";
    this.cleanup();
    this._ready.reject(error);
    this._done.reject(error);
    if (live && error.code === "aborted" && this.socket?.readyState === WebSocket.OPEN) {
      try { this.socket.send(JSON.stringify({ stream_id: this.streamId, cancel: true })); } catch {}
    }
    this.socket?.terminate?.();
    this.emit("failure", error);
    if (this.listenerCount("error")) this.emit("error", error);
  }

  abort() { this.fail(new VoiceError("Soniox speech cancelled", { code: "aborted" })); }
  close() { this.abort(); }

  cleanup() {
    clearTimeout(this.timer);
    this.signal?.removeEventListener("abort", this.abortListener);
  }
}

const SONIOX_POOL_KEEPALIVE_MS = 25000;
const SONIOX_POOL_MAX_STREAMS = 5;

class SonioxPooledSpeech extends EventEmitter {
  constructor({ pool, streamId, config, finishTimeoutMs = 60000, signal } = {}) {
    super();
    this.pool = pool;
    this.streamId = streamId;
    this.config = config;
    this.state = "connecting";
    this.finishTimeoutMs = finishTimeoutMs;
    this.timer = null;
    this._ready = deferred();
    this._done = deferred();
    this.ready = this._ready.promise;
    this.done = this._done.promise;
    this.signal = signal;
    this.abortListener = () => this.abort();
    if (signal?.aborted) {
      this.fail(new VoiceError("Soniox speech cancelled", { code: "aborted" }));
      return;
    }
    signal?.addEventListener("abort", this.abortListener, { once: true });
  }

  markReady() {
    if (this.state !== "connecting") return;
    this.state = "ready";
    this._ready.resolve(this);
    this.emit("ready");
  }

  sendText(text) {
    if (typeof text !== "string") throw new TypeError("Speech text must be a string");
    if (!text) return;
    if (this.state !== "ready") throw new VoiceError("Soniox speech is not writable", { code: "not_ready" });
    this.pool.sendRaw({ stream_id: this.streamId, text, text_end: false });
  }

  flush() {}

  end() {
    if (["ending", "done", "failed"].includes(this.state)) return this.done;
    if (this.state !== "ready") {
      this.fail(new VoiceError("Soniox speech is not writable", { code: "not_ready" }));
      return this.done;
    }
    this.pool.sendRaw({ stream_id: this.streamId, text: "", text_end: true });
    this.state = "ending";
    this.timer = setTimeout(() => this.fail(new VoiceError("Soniox speech did not finish", { code: "finish_timeout" })), this.finishTimeoutMs);
    this.timer.unref?.();
    return this.done;
  }

  complete(event) {
    if (["done", "failed"].includes(this.state)) return;
    this.state = "done";
    this.cleanup();
    this.pool.release(this.streamId);
    this._done.resolve(event);
    this.emit("finish", event);
  }

  fail(error, { notifyServer = true } = {}) {
    if (["done", "failed"].includes(this.state)) return;
    const live = this.state === "ready" || this.state === "ending";
    this.state = "failed";
    this.cleanup();
    this.pool.release(this.streamId);
    this._ready.reject(error);
    this._done.reject(error);
    if (notifyServer && live && error.code === "aborted") {
      this.pool.cancelStream(this.streamId);
    }
    this.emit("failure", error);
    if (this.listenerCount("error")) this.emit("error", error);
  }

  abort() { this.fail(new VoiceError("Soniox speech cancelled", { code: "aborted" })); }
  close() { this.abort(); }

  cleanup() {
    clearTimeout(this.timer);
    this.timer = null;
    this.signal?.removeEventListener("abort", this.abortListener);
  }
}

/**
 * Persistent multi-stream Soniox TTS WebSocket pool for live calls: keeps one authenticated
 * socket warm with keep_alive between turns so each spoken turn starts with 0 ms handshake
 * and streams text incrementally while the LLM is still generating.
 */
export class SonioxTtsPool {
  constructor({ key, url = TTS_WS_URL, model = TTS_MODEL, socketFactory = (address, options) => new WebSocket(address, options), connectTimeoutMs = 15000, finishTimeoutMs = 60000, keepaliveMs = SONIOX_POOL_KEEPALIVE_MS } = {}) {
    this.key = key;
    this.url = url;
    this.model = model;
    this.socketFactory = socketFactory;
    this.connectTimeoutMs = connectTimeoutMs;
    this.finishTimeoutMs = finishTimeoutMs;
    this.keepaliveMs = keepaliveMs;
    this.socket = null;
    this.socketState = "idle";
    this.connectTimer = null;
    this.keepaliveTimer = null;
    this.streams = new Map();
    this.waiters = [];
    this.seq = 0;
    this.closed = false;
  }

  get open() {
    return this.socketState === "open" && this.socket?.readyState === WebSocket.OPEN;
  }

  warm() {
    if (this.closed || !this.key) return;
    if (this.socket && (this.socketState === "connecting" || this.open)) return;
    this.connect();
  }

  connect() {
    if (this.closed) return;
    this.clearSocketTimers();
    this.socketState = "connecting";
    let socket;
    try {
      socket = this.socketFactory(this.url, { headers: { Authorization: `Bearer ${this.key}` }, handshakeTimeout: this.connectTimeoutMs });
    } catch {
      this.dropSocket(new VoiceError("Soniox WebSocket could not start", { code: "connection_error" }));
      return;
    }
    this.socket = socket;
    this.connectTimer = setTimeout(() => {
      if (this.socket === socket && this.socketState === "connecting") {
        this.dropSocket(new VoiceError("Soniox speech start timed out", { code: "start_timeout" }));
      }
    }, this.connectTimeoutMs);
    this.connectTimer.unref?.();

    socket.on("unexpected-response", (_request, response) => {
      if (this.socket !== socket) return;
      const status = Number(response.statusCode) || 0;
      response.resume();
      this.dropSocket(new VoiceError(`Soniox WebSocket refused (${status})`, { code: "upgrade_refused", status }));
    });
    socket.on("error", () => {
      if (this.socket !== socket) return;
      this.dropSocket(new VoiceError("Soniox WebSocket connection failed", { code: "connection_error" }));
    });
    socket.on("open", () => {
      if (this.socket !== socket || this.closed) return;
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.socketState = "open";
      this.startKeepalive();
      const pending = this.waiters.splice(0);
      for (const stream of pending) {
        if (stream.state !== "connecting") continue;
        try {
          socket.send(JSON.stringify(stream.config));
          stream.markReady();
        } catch {
          stream.fail(new VoiceError("Soniox speech could not start", { code: "connection_error" }), { notifyServer: false });
        }
      }
    });
    socket.on("message", (bytes) => {
      if (this.socket !== socket) return;
      this.onMessage(bytes);
    });
    socket.on("close", (code) => {
      if (this.socket !== socket) return;
      this.dropSocket(new VoiceError(`Soniox speech closed before completion (${Number(code) || 0})`, { code: "unexpected_close" }), { terminate: false });
    });
  }

  startKeepalive() {
    clearInterval(this.keepaliveTimer);
    if (!this.keepaliveMs || this.keepaliveMs <= 0) return;
    this.keepaliveTimer = setInterval(() => {
      if (this.closed || !this.open) return;
      try { this.socket.send(JSON.stringify({ keep_alive: true })); } catch {}
    }, this.keepaliveMs);
    this.keepaliveTimer.unref?.();
  }

  clearSocketTimers() {
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
    clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
  }

  sendRaw(payload) {
    if (!this.open) throw new VoiceError("Soniox speech is not writable", { code: "not_ready" });
    this.socket.send(JSON.stringify(payload));
  }

  cancelStream(streamId) {
    if (!this.open) return;
    try { this.socket.send(JSON.stringify({ stream_id: streamId, cancel: true })); } catch {}
  }

  release(streamId) {
    this.streams.delete(streamId);
  }

  onMessage(bytes) {
    let event;
    try { event = JSON.parse(String(bytes)); } catch { return; }
    if (!event || typeof event !== "object") return;
    const streamId = event.stream_id;
    if (!streamId) {
      if (event.error_code || event.error_type) {
        const code = typeof event.error_type === "string" && /^[a-z_]{1,80}$/.test(event.error_type) ? event.error_type : "provider_error";
        this.dropSocket(new VoiceError(`Soniox speech failed (${code})`, { code, status: Number(event.error_code) || 0 }));
      }
      return;
    }
    const stream = this.streams.get(streamId);
    if (!stream) return;
    if (event.error_code || event.error_type) {
      const code = typeof event.error_type === "string" && /^[a-z_]{1,80}$/.test(event.error_type) ? event.error_type : "provider_error";
      stream.fail(new VoiceError(`Soniox speech failed (${code})`, { code, status: Number(event.error_code) || 0 }), { notifyServer: false });
      return;
    }
    if (typeof event.audio === "string" && event.audio) stream.emit("audio", Buffer.from(event.audio, "base64"));
    if (event.terminated) stream.complete(event);
  }

  dropSocket(error, { terminate = true } = {}) {
    this.clearSocketTimers();
    const socket = this.socket;
    this.socket = null;
    this.socketState = "idle";
    if (terminate && socket) {
      try { socket.terminate?.(); } catch {}
    }
    const active = [...this.streams.values()];
    const waiters = this.waiters.splice(0);
    this.streams.clear();
    const seen = new Set();
    for (const stream of [...active, ...waiters]) {
      if (seen.has(stream)) continue;
      seen.add(stream);
      stream.fail(error, { notifyServer: false });
    }
  }

  openStream({ voice, language = "it", sampleRate = 24000, speed = 1, signal } = {}) {
    if (this.closed) throw new VoiceError("Soniox pool is closed", { code: "closed" });
    if (!this.key) throw new VoiceError("Soniox non è configurato");
    if (!voice) throw new VoiceError("nessuna voce scelta");
    if (this.streams.size >= SONIOX_POOL_MAX_STREAMS) {
      return new SonioxSpeech({
        key: this.key, url: this.url, model: this.model, voice, language, sampleRate, speed,
        immediate: true, socketFactory: this.socketFactory, connectTimeoutMs: this.connectTimeoutMs,
        finishTimeoutMs: this.finishTimeoutMs, signal,
      });
    }
    this.seq += 1;
    const streamId = `cora-p-${Date.now().toString(36)}-${this.seq}`;
    const rate = Math.min(SONIOX_SPEED.max, Math.max(SONIOX_SPEED.min, Number(speed) || 1));
    const config = {
      stream_id: streamId,
      model: this.model,
      language: language || "it",
      voice,
      audio_format: "pcm_s16le",
      sample_rate: sampleRate,
      ...(rate !== 1 ? { speed: rate } : {}),
    };
    const stream = new SonioxPooledSpeech({ pool: this, streamId, config, finishTimeoutMs: this.finishTimeoutMs, signal });
    if (stream.state === "failed") return stream;
    this.streams.set(streamId, stream);
    if (this.open) {
      try {
        this.socket.send(JSON.stringify(config));
        stream.markReady();
      } catch {
        this.dropSocket(new VoiceError("Soniox speech could not start", { code: "connection_error" }));
      }
      return stream;
    }
    this.waiters.push(stream);
    if (!this.socket || this.socketState === "idle") this.connect();
    return stream;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const socket = this.socket;
    this.dropSocket(new VoiceError("Soniox pool closed", { code: "aborted" }), { terminate: false });
    if (socket) {
      try { socket.close(1000); } catch {}
      try { socket.terminate?.(); } catch {}
    }
  }
}

/** What a voice says of a written reply: no markdown, no code, no raw links or mentions. */
export function speakable(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<?https?:\/\/[^\s>]+>?/g, " ")
    .replace(/<[@#][!&]?\d+>/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/[*_~>|]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function speechParts(text) {
  const parts = [];
  let rest = speakable(text);
  while (rest.length > SPEECH_LIMIT) {
    const boundary = rest.lastIndexOf(" ", SPEECH_LIMIT);
    const end = boundary > SPEECH_LIMIT / 2 ? boundary : SPEECH_LIMIT;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Length and a 0–255 loudness outline of a 16-bit PCM WAV, the shape Discord draws on a voice message. */
export function pcmWav(pcm, sampleRate = 24000) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function wavShape(wav, points = 128) {
  if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF") return { duration: 0, waveform: Buffer.alloc(0) };
  let offset = 12, rate = 24000, channels = 1, bits = 16, data = null;
  while (offset + 8 <= wav.length) {
    const id = wav.toString("ascii", offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    if (id === "fmt ") { channels = wav.readUInt16LE(offset + 10); rate = wav.readUInt32LE(offset + 12); bits = wav.readUInt16LE(offset + 22); }
    if (id === "data") { data = wav.subarray(offset + 8, Math.min(wav.length, offset + 8 + size)); break; }
    offset += 8 + size + (size % 2);
  }
  if (!data || bits !== 16) return { duration: 0, waveform: Buffer.alloc(0) };
  const samples = Math.floor(data.length / 2 / channels);
  const duration = samples / rate;
  const waveform = Buffer.alloc(Math.min(points, Math.max(1, samples)));
  const step = Math.max(1, Math.floor(samples / waveform.length));
  let peak = 1;
  const levels = [];
  for (let point = 0; point < waveform.length; point++) {
    let sum = 0;
    for (let index = point * step; index < Math.min(samples, (point + 1) * step); index++) {
      const value = data.readInt16LE(index * 2 * channels);
      sum += value * value;
    }
    const level = Math.sqrt(sum / step);
    levels.push(level);
    peak = Math.max(peak, level);
  }
  for (let point = 0; point < waveform.length; point++) waveform[point] = Math.round((levels[point] / peak) * 255);
  return { duration, waveform };
}

export class Voice {
  constructor({ key = "", api = "https://api.soniox.com", ttsUrl = "https://tts-rt.soniox.com/tts", ttsWsUrl = TTS_WS_URL, ffmpeg = "ffmpeg", timeoutMs = 120000 } = {}) {
    this.key = key;
    this.ttsWsUrl = ttsWsUrl;
    this.api = api.replace(/\/$/, "");
    this.ttsUrl = ttsUrl;
    this.ffmpeg = ffmpeg;
    this.timeoutMs = timeoutMs;
    this.catalog = null;
    this.encoder = null;
  }

  get enabled() { return Boolean(this.key); }

  setKey(key) {
    this.key = String(key || "");
    this.catalog = null;
  }

  async request(url, init = {}, key = this.key) {
    if (!key) throw new VoiceError("Soniox non è configurato");
    const response = await fetch(url, { ...init, headers: { Authorization: `Bearer ${key}`, ...(init.headers || {}) }, signal: AbortSignal.timeout(init.timeoutMs || 30000) });
    if (!response.ok) {
      let message = "";
      try { message = (await response.json()).message || ""; } catch {}
      throw new VoiceError(`Soniox ${response.status}${message ? `: ${String(message).slice(0, 200)}` : ""}`);
    }
    return response;
  }

  /** Whether a key opens Soniox, before it is stored. */
  async check(key) {
    await this.request(`${this.api}/v1/models`, {}, String(key || ""));
    return true;
  }

  /** Soniox's voices, cached for an hour: id, gender, languages, a line about each. */
  async voices() {
    if (this.catalog && Date.now() - this.catalog.at < CATALOG_MS) return this.catalog.voices;
    const { models = [] } = await (await this.request(`${this.api}/v1/tts-models`)).json();
    const model = models.find((item) => item.id === TTS_MODEL) || models[0] || { voices: [] };
    const voices = (model.voices || []).map((voice) => {
      const accent = accentOf(voice.description);
      return { id: String(voice.id), gender: String(voice.gender || "").toLowerCase(), languages: voice.languages?.length ? voice.languages : accent ? [accent] : [], description: String(voice.description || "").slice(0, 200) };
    });
    this.catalog = { at: Date.now(), voices };
    return voices;
  }

  /** A real-time speech stream in a Soniox voice, for calls: 24 kHz mono PCM as it is made. */
  openTts({ voice, language = "it", sampleRate = 24000, speed = 1, immediate = false, signal, socketFactory } = {}) {
    if (!this.key) throw new VoiceError("Soniox non è configurato");
    if (!voice) throw new VoiceError("nessuna voce scelta");
    return new SonioxSpeech({ key: this.key, url: this.ttsWsUrl, voice, language, sampleRate, speed, immediate, signal, ...(socketFactory ? { socketFactory } : {}) });
  }

  /** Persistent multi-stream Soniox WebSocket pool for low-latency live voice calls. */
  openTtsPool({ socketFactory, connectTimeoutMs, finishTimeoutMs, keepaliveMs } = {}) {
    if (!this.key) throw new VoiceError("Soniox non è configurato");
    return new SonioxTtsPool({
      key: this.key,
      url: this.ttsWsUrl,
      ...(socketFactory ? { socketFactory } : {}),
      ...(connectTimeoutMs ? { connectTimeoutMs } : {}),
      ...(finishTimeoutMs ? { finishTimeoutMs } : {}),
      ...(keepaliveMs !== undefined ? { keepaliveMs } : {}),
    });
  }

  /**
   * The agent's chosen voice, or one that fits it: of its gender when it has one
   * (a neutral agent takes any), native in that language or with no accent of its
   * own, the native ones first. The panel offers the voices in the same order.
   */
  async voiceFor(agent, language) {
    if (agent.voice) return agent.voice;
    const voices = await this.voices();
    const own = ["male", "female"].includes(agent.gender) ? voices.filter((voice) => voice.gender === agent.gender) : voices;
    const native = own.filter((voice) => !voice.languages.length || voice.languages.includes(language));
    const pool = native.length ? native : own.length ? own : voices;
    return (pool.find((voice) => voice.languages.includes(language)) || pool[0])?.id || "";
  }

  /**
   * A voice message as text, with the language it was spoken in: upload, transcribe,
   * read, then delete both on Soniox.
   */
  transcribe(bytes, options = {}) {
    return this.transcribeAudio(bytes, options);
  }

  transcribeCall(bytes, options = {}) {
    return this.transcribeAudio(bytes, { filename: "call.webm", reference: "cora-call", timeoutMs: 45 * 60000, pollMs: 3000, ...options }, true);
  }

  async transcribeAudio(bytes, { filename = "voice.ogg", languages = [], reference = "cora", timeoutMs = this.timeoutMs, pollMs = 700 }, call = false) {
    if (!bytes?.length) throw new VoiceError("audio vuoto");
    if (!call && bytes.length > AUDIO_LIMIT_BYTES) throw new VoiceError("audio troppo lungo");
    const form = new FormData();
    form.append("file", new Blob([bytes]), filename.replace(/[^\w.-]/g, "_").slice(-80) || "voice.ogg");
    const file = await (await this.request(`${this.api}/v1/files`, { method: "POST", body: form, timeoutMs: call ? 600000 : 60000 })).json();
    let transcription = null;
    try {
      const hints = [...new Set(languages.filter(Boolean))];
      transcription = await (await this.request(`${this.api}/v1/transcriptions`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: STT_MODEL, file_id: file.id, ...(hints.length ? { language_hints: hints } : {}), enable_language_identification: true, ...(call ? { enable_speaker_diarization: true } : {}), client_reference_id: String(reference).slice(0, 200) }),
      })).json();
      const deadline = Date.now() + timeoutMs;
      let state = transcription;
      while (state.status !== "completed") {
        if (state.status === "error") throw new VoiceError(`trascrizione non riuscita${state.error_message ? `: ${state.error_message}` : ""}`);
        if (Date.now() > deadline) throw new VoiceError("trascrizione troppo lenta");
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        state = await (await this.request(`${this.api}/v1/transcriptions/${transcription.id}`)).json();
      }
      const transcript = await (await this.request(`${this.api}/v1/transcriptions/${transcription.id}/transcript`, { timeoutMs: call ? 120000 : 30000 })).json();
      // Each token carries the language it was heard in: the one spoken most is the message's.
      const spoken = new Map();
      for (const token of transcript.tokens || []) if (token.language) spoken.set(token.language, (spoken.get(token.language) || 0) + String(token.text || "").length);
      const language = [...spoken].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
      return { text: String(transcript.text || "").trim(), language, ...(call ? { tokens: transcript.tokens || [] } : {}) };
    } finally {
      if (transcription?.id) this.request(`${this.api}/v1/transcriptions/${transcription.id}`, { method: "DELETE" }).catch(() => {});
      this.request(`${this.api}/v1/files/${file.id}`, { method: "DELETE" }).catch(() => {});
    }
  }

  async synthesize(text, { voice, language, format = "wav" }) {
    const spoken = speakable(text);
    if (!spoken) throw new VoiceError("niente da dire");
    if (!voice) throw new VoiceError("nessuna voce scelta");
    const response = await this.request(this.ttsUrl, {
      method: "POST", headers: { "Content-Type": "application/json" }, timeoutMs: 120000,
      body: JSON.stringify({ model: TTS_MODEL, language: language || "en", voice, audio_format: format, speed: 1.2, ...(format === "wav" ? { sample_rate: 24000 } : {}), text: spoken }),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length < 200) throw new VoiceError("audio vuoto da Soniox");
    return bytes;
  }

  async hasEncoder() {
    if (this.encoder === null) this.encoder = (await runProcess(this.ffmpeg, ["-hide_banner", "-version"], { timeoutMs: 10000 })).code === 0;
    return this.encoder;
  }

  async encode(wav, args) {
    const result = await runProcess(this.ffmpeg, ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", ...args, "pipe:1"], { input: wav, timeoutMs: 60000 });
    if (result.code !== 0 || !result.stdout.length) throw new VoiceError(`ffmpeg: ${String(result.stderr).slice(0, 200)}`);
    return result.stdout;
  }

  /**
   * A reply in the agent's voice: Ogg/Opus for Discord and Telegram voice notes, MP3 for the rest,
   * with its length and loudness outline. Soniox's own Opus carries a wrong length, so it is encoded here;
   * without ffmpeg the voice still arrives, as an MP3 from Soniox.
   */
  async voiceNote(text, { voice, language }) {
    if (!(await this.hasEncoder())) {
      const mp3 = await this.synthesize(text, { voice, language, format: "mp3" });
      return { mp3, ogg: null, duration: 0, waveform: Buffer.alloc(0) };
    }
    return this.noteFromWav(await this.synthesize(text, { voice, language, format: "wav" }));
  }

  /** A voice note from speech already made elsewhere (the call's voice): 16-bit mono PCM. */
  async noteFromPcm(pcm, sampleRate = 24000) {
    if (!(await this.hasEncoder())) throw new VoiceError("ffmpeg non disponibile");
    return this.noteFromWav(pcmWav(pcm, sampleRate));
  }

  async noteFromWav(wav) {
    const { duration, waveform } = wavShape(wav);
    const [ogg, mp3] = await Promise.all([
      this.encode(wav, ["-c:a", "libopus", "-b:a", "32k", "-ar", "48000", "-ac", "1", "-f", "ogg"]),
      this.encode(wav, ["-c:a", "libmp3lame", "-b:a", "96k", "-f", "mp3"]),
    ]);
    return { ogg, mp3, duration, waveform };
  }
}
