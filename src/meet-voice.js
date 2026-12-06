import { EventEmitter } from "node:events";
import { peakOf } from "./discord-voice.js";

export const FRAME_AUDIO_IN = 0x01;
export const FRAME_EVENT = 0x02;
export const FRAME_AUDIO_OUT = 0x11;
export const FRAME_AUDIO_END = 0x12;
export const FRAME_AUDIO_STOP = 0x13;
export const FRAME_CONTROL = 0x14;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export const MEET_VIDEO_MODES = ["off", "rings", "avatar", "custom"];
export const MEET_VIDEO_FITS = ["cover", "contain"];
export const MEET_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const MEET_VIDEO_MAX_BYTES = 25 * 1024 * 1024;

const VAD_PEAK = 220;
const VAD_TAIL_MS = 1000;
const CAPTION_FRESH_MS = 12000;
export const MEET_SPEAKER_ID = "meet:room";

/**
 * Magic-byte detection for custom Meet camera media.
 * Allows PNG, JPEG, WebP (<=5 MB) and MP4, WebM (<=25 MB); never SVG or active content.
 */
export function detectMeetMediaMime(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (buf.length < 12) return "";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (buf.subarray(4, 8).toString("ascii") === "ftyp") return "video/mp4";
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "video/webm";
  return "";
}

export function encodeFrame(type, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload), "utf8");
  const head = Buffer.allocUnsafe(5);
  head[0] = type;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

export function createFrameParser(onFrame, onError = () => {}) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    while (buf.length >= 5) {
      const type = buf[0];
      const len = buf.readUInt32BE(1);
      if (len > MAX_FRAME_BYTES) {
        buf = Buffer.alloc(0);
        onError(new Error("Meet bridge frame exceeds limit"));
        return;
      }
      if (buf.length < 5 + len) return;
      const payload = buf.subarray(5, 5 + len);
      buf = buf.subarray(5 + len);
      onFrame(type, payload);
    }
  };
}

/**
 * VoiceLink-compatible live transport for a Google Meet session.
 * Bridges 48 kHz mono remote audio in, 24 kHz mono TTS audio out, live captions
 * for speaker resolution, and hot mic/camera/visual-state controls over boxes.meetBridge.
 */
export class MeetVoiceLink extends EventEmitter {
  constructor({ boxes, seatId, sessionId, agentId, selfName = "", language = "it", muted = false, log = () => {}, now = Date.now }) {
    super();
    this.boxes = boxes;
    this.seatId = seatId;
    this.sessionId = sessionId;
    this.agentId = agentId;
    this.selfName = String(selfName || "").trim();
    this.language = language;
    this.muted = Boolean(muted);
    this.log = log;
    this.now = now;
    this.bridge = null;
    this.opened = false;
    this.closed = false;
    this.utteranceSeq = 0;
    this.playing = null;
    this.voiced = false;
    this.lastVoiceAt = 0;
    this.participants = [];
    this.lastCaption = null;
    this.lastVisualState = "";
    this.micOn = false;
    this.camOn = false;
    this.videoMode = "off";
    // Minimal VoiceCalls client surface so people(call) sees live Meet participants.
    this.client = {
      user: { id: `meet-agent:${agentId}` },
      voiceMembers: () => this.participants.map((name) => ({ userId: `meet-person:${name.toLowerCase()}`, name })),
    };
  }

  get userId() {
    return this.client.user.id;
  }

  /** Best current human speaker name from live captions, else sole participant, else fallback. */
  speakerName() {
    if (this.lastCaption?.speaker && this.now() - this.lastCaption.at <= CAPTION_FRESH_MS) {
      return this.lastCaption.speaker;
    }
    if (this.participants.length === 1) return this.participants[0];
    return this.language === "en" ? "Participant" : "Partecipante";
  }

  async open() {
    if (this.opened) return this;
    if (this.closed) throw new Error("Meet voice link is closed");
    if (typeof this.boxes?.meetBridge !== "function") throw new Error("Meet live bridge unavailable");
    const bridge = this.boxes.meetBridge(this.seatId, this.sessionId);
    this.bridge = bridge;
    this.opened = true;
    const parse = createFrameParser(
      (type, payload) => this.handleFrame(type, payload),
      (error) => this.log(`meet bridge parse: ${error.message}`),
    );
    bridge.stdout.on("data", parse);
    bridge.stdin.on("error", () => {});
    bridge.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) this.log(`meet bridge: ${text.slice(0, 200)}`);
    });
    const onDone = (reason) => {
      if (!this.closed) this.close(reason);
    };
    bridge.child?.once("close", (code) => onDone(code === 0 ? "bridge-ended" : `bridge-exit-${code ?? "err"}`));
    bridge.child?.once("error", (error) => {
      this.log(`meet bridge error: ${error.message}`);
      onDone("bridge-error");
    });
    return this;
  }

  handleFrame(type, payload) {
    if (this.closed) return;
    if (type === FRAME_AUDIO_IN) {
      this.handleAudio(payload);
      return;
    }
    if (type === FRAME_EVENT) {
      let event;
      try { event = JSON.parse(payload.toString("utf8")); } catch { return; }
      this.handleEvent(event);
    }
  }

  handleAudio(pcm) {
    if (!pcm?.length || this.muted) return;
    const now = this.now();
    const loudest = peakOf(pcm);
    if (loudest >= VAD_PEAK) {
      if (!this.voiced) {
        this.voiced = true;
        this.emit("speaking", MEET_SPEAKER_ID);
      }
      this.lastVoiceAt = now;
      this.emit("audio", MEET_SPEAKER_ID, pcm);
    } else if (this.voiced) {
      if (now - this.lastVoiceAt < VAD_TAIL_MS) {
        this.emit("audio", MEET_SPEAKER_ID, pcm);
      } else {
        this.voiced = false;
        this.emit("quiet", MEET_SPEAKER_ID);
      }
    }
  }

  handleEvent(event) {
    if (!event || typeof event !== "object") return;
    if (event.type === "caption") {
      const speaker = String(event.speaker || "").trim();
      if (speaker && speaker.toLowerCase() !== this.selfName.toLowerCase() && !/^(you|tu)$/i.test(speaker)) {
        this.lastCaption = { speaker, text: String(event.text || ""), at: this.now() };
      }
      this.emit("caption", event);
      return;
    }
    if (event.type === "state" || event.type === "ready") {
      if (Array.isArray(event.names)) {
        this.participants = event.names.filter((name) => name && name.toLowerCase() !== this.selfName.toLowerCase());
      }
      if (typeof event.micOn === "boolean") this.micOn = event.micOn;
      if (typeof event.camOn === "boolean") this.camOn = event.camOn;
      if (typeof event.videoMode === "string") this.videoMode = event.videoMode;
      this.emit(event.type, event);
      return;
    }
    if (event.type === "playback_done") {
      if (this.playing && this.playing.id === event.id) {
        this.playing.finish(event.how || "played");
      }
      return;
    }
    if (event.type === "error") {
      this.log(`meet live: ${event.message || "error"}`);
    }
  }

  writeFrame(type, payload) {
    if (this.closed || !this.bridge?.stdin?.writable) return false;
    try {
      this.bridge.stdin.write(encodeFrame(type, payload));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Streams 24 kHz mono PCM to the Meet container's isolated virtual microphone (cora_mic).
   * Matches Discord VoiceLink.speak() contract: { write, end, stop, done }.
   */
  speak() {
    if (this.closed || !this.bridge) throw new Error("Meet voice link is not open");
    this.playing?.stop();
    const id = ++this.utteranceSeq;
    let settle;
    const done = new Promise((resolve) => { settle = resolve; });
    let stopped = false;
    let wrote = false;
    let settled = false;
    let guard = null;
    const finish = (how) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      if (this.playing === speech) this.playing = null;
      settle(how);
    };
    const speech = {
      id,
      finish,
      write: (pcm) => {
        if (stopped || settled || !pcm?.length) return;
        wrote = true;
        const body = Buffer.allocUnsafe(4 + pcm.length);
        body.writeUInt32BE(id, 0);
        Buffer.from(pcm).copy(body, 4);
        if (!this.writeFrame(FRAME_AUDIO_OUT, body)) finish("stopped");
      },
      end: () => {
        if (stopped || settled) return;
        if (!wrote) return finish("empty");
        this.writeFrame(FRAME_AUDIO_END, { id });
        guard = setTimeout(() => finish("played"), 30000);
        guard.unref?.();
      },
      stop: () => {
        if (stopped || settled) return;
        stopped = true;
        this.writeFrame(FRAME_AUDIO_STOP, { id });
        finish("stopped");
      },
      done,
    };
    this.playing = speech;
    return speech;
  }

  get speaking() {
    return Boolean(this.playing);
  }

  setMic(enabled) {
    this.muted = !enabled;
    if (this.muted) {
      this.voiced = false;
      this.playing?.stop();
    }
    this.writeFrame(FRAME_CONTROL, { type: "mic", enabled: Boolean(enabled) });
  }

  setVideo(config) {
    if (typeof config?.mode === "string") this.videoMode = config.mode;
    this.writeFrame(FRAME_CONTROL, { type: "video", ...config });
  }

  setVisualState(state) {
    if (state === this.lastVisualState) return;
    this.lastVisualState = state;
    this.writeFrame(FRAME_CONTROL, { type: "visual_state", state });
  }

  requestLeave() {
    this.writeFrame(FRAME_CONTROL, { type: "leave" });
  }

  close(reason = "left") {
    if (this.closed) return;
    this.closed = true;
    this.voiced = false;
    this.playing?.finish("stopped");
    this.playing = null;
    try { this.bridge?.close?.(); } catch {}
    this.bridge = null;
    this.emit("closed", reason);
  }
}
