// The agent's seat in a Google Meet call, run on its own desktop with nothing but Node:
// a Chromium of its own (its Google session lives in that profile), driven over the
// debugging port. It can attend silently or speak live through an isolated virtual
// microphone, display a customizable software camera (reactive rings, agent avatar,
// or custom image/video), stream audio/captions/controls over live.sock, and record
// the call for transcription.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createConnection, createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.CORA_MEET_CDP_PORT || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const HOME = process.env.CORA_MEET_HOME || join(homedir(), ".cora-meet");
const PROFILE = join(HOME, "chromium");
const pulseSocket = join(HOME, "audio.sock");
const audioEnv = { ...process.env, PULSE_SERVER: "unix:" + pulseSocket, PULSE_SINK: "cora_meet", PULSE_SOURCE: "cora_mic_in" };
const BINARY = process.env.CORA_MEET_CHROMIUM || (existsSync("/usr/lib/chromium/chromium") ? "/usr/lib/chromium/chromium" : "chromium");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const FRAME_AUDIO_IN = 0x01;
const FRAME_EVENT = 0x02;
const FRAME_AUDIO_OUT = 0x11;
const FRAME_AUDIO_END = 0x12;
const FRAME_AUDIO_STOP = 0x13;
const FRAME_CONTROL = 0x14;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;

function encodeFrame(type, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload), "utf8");
  const head = Buffer.allocUnsafe(5);
  head[0] = type;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

function createFrameParser(onFrame, onError = () => {}) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    while (buf.length >= 5) {
      const type = buf[0];
      const len = buf.readUInt32BE(1);
      if (len > MAX_FRAME_BYTES) {
        buf = Buffer.alloc(0);
        onError(new Error("frame exceeds limit"));
        return;
      }
      if (buf.length < 5 + len) return;
      const payload = buf.subarray(5, 5 + len);
      buf = buf.subarray(5 + len);
      onFrame(type, payload);
    }
  };
}

function pcmRms(pcm) {
  let sum = 0;
  const samples = Math.floor(pcm.length / 2);
  if (!samples) return 0;
  for (let i = 0; i < samples; i += 1) {
    const s = pcm.readInt16LE(i * 2);
    sum += s * s;
  }
  return Math.min(1, Math.sqrt(sum / samples) / 8500);
}

async function version() {
  try {
    const response = await fetch(`${BASE}/json/version`, { signal: AbortSignal.timeout(3000) });
    return response.ok ? await response.json() : null;
  } catch { return null; }
}

/**
 * Isolated PulseAudio server for Meet:
 * - cora_meet (default sink): receives remote Meet playback; cora_meet.monitor captures ONLY others.
 * - cora_mic + cora_mic_in (default source): receives agent TTS via pacat; exposed to Chromium as a real mic.
 */
function ensureAudio() {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  let running = true;
  try {
    execFileSync("pactl", ["info"], { env: audioEnv, stdio: "ignore", timeout: 3000 });
  } catch {
    running = false;
  }
  if (!running) {
    if (!existsSync("/usr/bin/pulseaudio")) throw new Error("Aggiorna il desktop dell’agente per abilitare l’audio Meet.");
    execFileSync("pulseaudio", [
      "-n", "--daemonize=yes", "--use-pid-file=no", "--exit-idle-time=-1",
      "--load=module-null-sink sink_name=cora_meet rate=48000 channels=2 sink_properties=device.description=Cora_Meet_Out",
      "--load=module-null-sink sink_name=cora_mic rate=48000 channels=2 sink_properties=device.description=Cora_Mic_Sink",
      "--load=module-remap-source master=cora_mic.monitor source_name=cora_mic_in source_properties=device.description=Cora_Microphone",
      "--load=module-native-protocol-unix socket=" + pulseSocket,
    ], { stdio: "ignore", timeout: 10000 });
  } else {
    const sinks = execFileSync("pactl", ["list", "short", "sinks"], { env: audioEnv, encoding: "utf8", timeout: 3000 });
    const sources = execFileSync("pactl", ["list", "short", "sources"], { env: audioEnv, encoding: "utf8", timeout: 3000 });
    if (!/\bcora_meet\b/.test(sinks)) {
      execFileSync("pactl", ["load-module", "module-null-sink", "sink_name=cora_meet", "rate=48000", "channels=2", "sink_properties=device.description=Cora_Meet_Out"], { env: audioEnv, stdio: "ignore", timeout: 5000 });
    }
    if (!/\bcora_mic\b/.test(sinks)) {
      execFileSync("pactl", ["load-module", "module-null-sink", "sink_name=cora_mic", "rate=48000", "channels=2", "sink_properties=device.description=Cora_Mic_Sink"], { env: audioEnv, stdio: "ignore", timeout: 5000 });
    }
    if (!/\bcora_mic_in\b/.test(sources)) {
      execFileSync("pactl", ["load-module", "module-remap-source", "master=cora_mic.monitor", "source_name=cora_mic_in", "source_properties=device.description=Cora_Microphone"], { env: audioEnv, stdio: "ignore", timeout: 5000 });
    }
  }
  execFileSync("pactl", ["set-default-sink", "cora_meet"], { env: audioEnv, stdio: "ignore", timeout: 3000 });
  execFileSync("pactl", ["set-default-source", "cora_mic_in"], { env: audioEnv, stdio: "ignore", timeout: 3000 });
}

/** The Meet Chromium, started on the desktop the owner watches when it is not already there. */
async function browser() {
  let info = await version();
  ensureAudio();
  if (info) return info;
  if (!existsSync(join(PROFILE, "Default", "Preferences"))) {
    // A profile that never offers to keep the password someone types on the agent's desktop.
    mkdirSync(join(PROFILE, "Default"), { recursive: true });
    writeFileSync(join(PROFILE, "Default", "Preferences"), JSON.stringify({ credentials_enable_service: false, credentials_enable_autosignin: false, profile: { password_manager_enabled: false } }));
  }
  // A desktop that was just created may not have its screen yet, and Chromium started before it exits at once.
  const display = process.env.DISPLAY || ":1";
  const screen = `/tmp/.X11-unix/X${display.replace(/^[^:]*:/, "").split(".")[0]}`;
  for (let attempt = 0; attempt < 60 && !existsSync(screen); attempt++) await sleep(500);
  const launch = () => {
    for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) rmSync(join(PROFILE, lock), { force: true });
    const child = spawn(BINARY, [
      `--user-data-dir=${PROFILE}`, `--remote-debugging-port=${PORT}`, "--remote-debugging-address=127.0.0.1",
      "--ozone-platform=x11", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
      "--password-store=basic", "--test-type", "--autoplay-policy=no-user-gesture-required", "--lang=en-US",
      "--window-size=1100,720", "--window-position=40,40", "about:blank",
    ], { detached: true, stdio: "ignore", env: { ...audioEnv, DISPLAY: display, LANGUAGE: "en_US" } });
    child.unref();
    return child;
  };
  let child = launch(), relaunches = 0;
  for (let attempt = 0; attempt < 60; attempt++) {
    await sleep(500);
    info = await version();
    if (info) return info;
    if (child.exitCode !== null && relaunches < 3 && existsSync(screen)) { relaunches++; child = launch(); }
  }
  throw new Error("the Meet browser did not start");
}

/** One socket to the browser; every page is a session on it. */
async function connect() {
  const info = await browser();
  const socket = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("cannot reach the Meet browser")), { once: true });
  });
  let seq = 0;
  const pending = new Map();
  const listeners = new Set();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.id && pending.has(message.id)) {
      const wait = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) wait.reject(new Error(message.error.message || "browser error"));
      else wait.resolve(message.result);
    } else if (message.method) {
      for (const listener of listeners) listener(message);
    }
  });
  socket.addEventListener("close", () => {
    for (const wait of pending.values()) wait.reject(new Error("Meet browser closed"));
    pending.clear();
  });
  return {
    send(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        if (socket.readyState !== WebSocket.OPEN) return reject(new Error("Meet browser closed"));
        const id = ++seq;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    get open() { return socket.readyState === WebSocket.OPEN; },
    close() { try { socket.close(); } catch {} },
  };
}

async function openPage(cdp, url, { background = false } = {}) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", background });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const page = {
    targetId, sessionId,
    send: (method, params) => cdp.send(method, params, sessionId),
    async evaluate(expression) {
      const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || "the page refused the script");
      return result.result?.value;
    },
    close: () => cdp.send("Target.closeTarget", { targetId }).catch(() => {}),
  };
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  if (url) await page.send("Page.navigate", { url });
  return page;
}

/** Which Google account this profile is signed in with: read from Google's own account page. */
async function account(cdp) {
  const page = await openPage(cdp, "https://myaccount.google.com/?hl=en", { background: true });
  try {
    for (let attempt = 0; attempt < 30; attempt++) {
      await sleep(700);
      const seen = await page.evaluate(`(() => {
        if (document.readyState === "loading") return null;
        if (location.hostname === "accounts.google.com" || /^www\\.google\\.com$/.test(location.hostname)) return { email: "", name: "" };
        if (location.hostname !== "myaccount.google.com") return null;
        const labelled = [...document.querySelectorAll("a[aria-label], button[aria-label]")].map((node) => node.getAttribute("aria-label")).find((label) => /[^\\s(]+@[^\\s)]+/.test(label || ""));
        if (!labelled) return document.readyState === "complete" && document.querySelector('a[href*="ServiceLogin"], a[href*="signin"]') ? { email: "", name: "" } : null;
        const email = /[^\\s(]+@[^\\s)]+/.exec(labelled)[0];
        const name = (/:\\s*(.+?)\\s*\\(/.exec(labelled) || [])[1] || "";
        return { email, name };
      })()`).catch(() => null);
      if (seen) return seen;
    }
    return { email: "", name: "", unknown: true };
  } finally { await page.close(); }
}

/**
 * Local loopback media server for the session's avatar and custom camera video/image.
 * Supports HTTP Range requests so Chromium loops MP4/WebM smoothly, plus CORS/PNA headers
 * for https://meet.google.com.
 */
async function startMediaServer(dir, token) {
  const server = createHttpServer((req, res) => {
    const origin = String(req.headers.origin || "");
    const allowedOrigin = origin === "https://meet.google.com" || /^https?:\/\/127\.0\.0\.1(?::\d+)?$/.test(origin) ? origin : "https://meet.google.com";
    const headers = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Private-Network": "true",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Range",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Cache-Control": "no-store",
      Vary: "Origin",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, headers);
      return res.end();
    }
    if (!["GET", "HEAD"].includes(req.method || "")) {
      res.writeHead(405, headers);
      return res.end();
    }
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    const match = /^\/([a-f0-9]{32})\/(avatar|custom)$/.exec(pathname);
    if (!match || match[1] !== token) {
      res.writeHead(404, headers);
      return res.end();
    }
    const kind = match[2];
    const binPath = join(dir, `${kind}.bin`);
    const metaPath = join(dir, `${kind}.json`);
    if (!existsSync(binPath) || !existsSync(metaPath)) {
      res.writeHead(404, headers);
      return res.end();
    }
    let meta;
    try { meta = JSON.parse(readFileSync(metaPath, "utf8")); } catch { meta = { mime: "application/octet-stream" }; }
    const stat = statSync(binPath);
    const size = stat.size;
    const mime = String(meta.mime || "application/octet-stream");
    const range = String(req.headers.range || "");
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!m) {
        res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` });
        return res.end();
      }
      const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2] || 0));
      const end = m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
        res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` });
        return res.end();
      }
      res.writeHead(206, {
        ...headers,
        "Content-Type": mime,
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": end - start + 1,
      });
      if (req.method === "HEAD") return res.end();
      createReadStream(binPath, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...headers, "Content-Type": mime, "Accept-Ranges": "bytes", "Content-Length": size });
    if (req.method === "HEAD") return res.end();
    createReadStream(binPath).pipe(res);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}/${token}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * Software virtual camera injected before page scripts run.
 * Pure Canvas 2D + MediaElement APIs (100% Trusted Types compliant).
 * Drives a 1280x720 25fps MediaStreamTrack hot-swappable between off / rings / avatar / custom.
 */
function cameraInitScript(initialConfig) {
  return `(() => {
    if (window.__coraCamera) return;
    const W = 1280, H = 720;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");

    const cfg = Object.assign({
      mode: "off",
      fit: "cover",
      label: "Cora",
      accent: "#264cd6",
      language: "it",
      avatarUrl: "",
      mediaUrl: "",
      mediaMime: "",
      mediaVersion: 0,
    }, ${JSON.stringify(initialConfig)});

    let visualState = "idle";
    let targetLevel = 0;
    let smoothLevel = 0;
    let avatarImg = null;
    let avatarSrc = "";
    let customImg = null;
    let customVideo = null;
    let customSrc = "";
    let customReady = false;
    const startedAt = performance.now();

    function hexRgb(hex) {
      const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
      if (!m) return [38, 76, 214];
      const v = m[1];
      return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
    }

    function rgba(rgb, a) {
      return "rgba(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + "," + a + ")";
    }

    function stateMeta() {
      const en = cfg.language === "en";
      if (visualState === "speaking") return { text: en ? "Speaking" : "Parla", rgb: [143, 166, 255] };
      if (visualState === "working") return { text: en ? "Working" : "Al lavoro", rgb: [242, 169, 59] };
      if (visualState === "listening") return { text: en ? "Listening" : "In ascolto", rgb: [46, 157, 90] };
      return { text: en ? "In call" : "In riunione", rgb: [143, 166, 255] };
    }

    function syncAssets() {
      if (cfg.avatarUrl && cfg.avatarUrl !== avatarSrc) {
        avatarSrc = cfg.avatarUrl;
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => { avatarImg = img; };
        img.src = avatarSrc;
      }
      const wantedMedia = cfg.mode === "custom" && cfg.mediaUrl ? cfg.mediaUrl + "?v=" + (cfg.mediaVersion || 0) : "";
      if (wantedMedia !== customSrc) {
        customSrc = wantedMedia;
        customReady = false;
        if (customVideo) {
          try { customVideo.pause(); customVideo.removeAttribute("src"); customVideo.load(); } catch {}
          customVideo = null;
        }
        customImg = null;
        if (wantedMedia) {
          if (String(cfg.mediaMime || "").startsWith("video/")) {
            const v = document.createElement("video");
            v.crossOrigin = "anonymous";
            v.muted = true;
            v.loop = true;
            v.playsInline = true;
            v.preload = "auto";
            v.onloadeddata = () => { customReady = true; v.play().catch(() => {}); };
            v.src = wantedMedia;
            v.play().catch(() => {});
            customVideo = v;
          } else {
            const img = new Image();
            img.crossOrigin = "anonymous";
            img.onload = () => { customImg = img; customReady = true; };
            img.src = wantedMedia;
          }
        }
      }
    }

    function drawCoverOrContain(source, sw, sh, fit) {
      if (!sw || !sh) return;
      const scale = fit === "contain" ? Math.min(W / sw, H / sh) : Math.max(W / sw, H / sh);
      const dw = sw * scale;
      const dh = sh * scale;
      ctx.drawImage(source, (W - dw) / 2, (H - dh) / 2, dw, dh);
    }

    function drawNameplate(meta, minimal) {
      const padX = 20, padY = 12;
      ctx.save();
      ctx.font = "600 22px system-ui, -apple-system, sans-serif";
      const label = minimal ? meta.text : String(cfg.label || "Cora").slice(0, 40);
      const sub = minimal ? "" : ("  ·  " + meta.text);
      const w1 = ctx.measureText(label).width;
      ctx.font = "500 18px system-ui, -apple-system, sans-serif";
      const w2 = sub ? ctx.measureText(sub).width : 0;
      const boxW = Math.ceil(w1 + w2 + padX * 2 + 22);
      const boxH = 44;
      const x = 34, y = H - boxH - 32;
      ctx.fillStyle = "rgba(11, 16, 39, 0.72)";
      ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(x, y, boxW, boxH, 22);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = rgba(meta.rgb, 0.95);
      ctx.beginPath();
      ctx.arc(x + 20, y + boxH / 2, 5.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.textBaseline = "middle";
      ctx.fillStyle = "#fbfaf6";
      ctx.font = "600 20px system-ui, -apple-system, sans-serif";
      ctx.fillText(label, x + 36, y + boxH / 2 + 0.5);
      if (sub) {
        ctx.fillStyle = "rgba(220, 228, 255, 0.78)";
        ctx.font = "500 17px system-ui, -apple-system, sans-serif";
        ctx.fillText(sub, x + 36 + w1, y + boxH / 2 + 0.5);
      }
      ctx.restore();
    }

    function drawBackdrop(accentRgb, t) {
      ctx.fillStyle = "#0b1027";
      ctx.fillRect(0, 0, W, H);
      const breath = 0.5 + 0.5 * Math.sin(t * 1.1);
      const glow = ctx.createRadialGradient(W / 2, H / 2, 20, W / 2, H / 2, 520);
      glow.addColorStop(0, rgba(accentRgb, 0.22 + smoothLevel * 0.2 + breath * 0.04));
      glow.addColorStop(0.55, rgba(accentRgb, 0.06));
      glow.addColorStop(1, "rgba(11, 16, 39, 0)");
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, W, H);
    }

    function drawRings(t, meta) {
      const accent = hexRgb(cfg.accent);
      const activeRgb = visualState === "working" ? [242, 169, 59] : visualState === "listening" ? [46, 157, 90] : accent;
      drawBackdrop(activeRgb, t);
      const cx = W / 2, cy = H / 2 - 12;
      const energy = visualState === "speaking" ? Math.max(smoothLevel, 0.22 + 0.16 * Math.sin(t * 7.5)) : visualState === "listening" ? 0.14 + 0.06 * Math.sin(t * 3.2) : 0.04 * Math.sin(t * 1.4);

      // Concentric orbital rings
      const radii = [92, 146, 206, 272];
      radii.forEach((baseR, idx) => {
        const pulse = baseR + energy * (18 + idx * 11) * Math.sin(t * (2.2 + idx * 0.5) - idx * 0.9);
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, pulse, 0, Math.PI * 2);
        ctx.strokeStyle = rgba(idx < 2 ? [143, 166, 255] : activeRgb, Math.max(0.12, 0.58 - idx * 0.12 + energy * 0.22));
        ctx.lineWidth = idx === 0 ? 3.5 : 2;
        ctx.stroke();
        ctx.restore();
      });

      // Acoustic ticks around the primary ring when speaking, or orbital sweep when working
      if (visualState === "working") {
        ctx.save();
        ctx.strokeStyle = "rgba(242, 169, 59, 0.92)";
        ctx.lineWidth = 4;
        ctx.lineCap = "round";
        const a0 = t * 2.4;
        ctx.beginPath();
        ctx.arc(cx, cy, 146, a0, a0 + Math.PI * 0.65);
        ctx.stroke();
        ctx.restore();
      } else {
        const bars = 36;
        ctx.save();
        ctx.strokeStyle = rgba([191, 206, 255], 0.35 + energy * 0.55);
        ctx.lineWidth = 3;
        ctx.lineCap = "round";
        for (let i = 0; i < bars; i += 1) {
          const angle = (i / bars) * Math.PI * 2 + t * 0.25;
          const wave = Math.abs(Math.sin(i * 0.9 + t * 6.2));
          const len = 6 + energy * 34 * (0.35 + 0.65 * wave);
          const r0 = 96;
          ctx.beginPath();
          ctx.moveTo(cx + Math.cos(angle) * r0, cy + Math.sin(angle) * r0);
          ctx.lineTo(cx + Math.cos(angle) * (r0 + len), cy + Math.sin(angle) * (r0 + len));
          ctx.stroke();
        }
        ctx.restore();
      }

      // Center core emblem
      ctx.save();
      const coreGrad = ctx.createRadialGradient(cx, cy, 6, cx, cy, 74);
      coreGrad.addColorStop(0, rgba([251, 250, 246], 0.95));
      coreGrad.addColorStop(0.45, rgba([143, 166, 255], 0.55 + energy * 0.3));
      coreGrad.addColorStop(1, rgba(activeRgb, 0.15));
      ctx.fillStyle = coreGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, 62 + energy * 12, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      drawNameplate(meta, false);
    }

    function drawAvatar(t, meta) {
      const accent = hexRgb(cfg.accent);
      const ringRgb = visualState === "working" ? [242, 169, 59] : visualState === "listening" ? [46, 157, 90] : [143, 166, 255];
      drawBackdrop(accent, t);
      const cx = W / 2, cy = H / 2 - 24;
      const r = 132;
      const energy = visualState === "speaking" ? Math.max(smoothLevel, 0.2 + 0.14 * Math.sin(t * 7)) : visualState === "listening" ? 0.12 : 0.03;

      // Outer reactive halo rings
      for (let i = 1; i <= 3; i += 1) {
        const hr = r + 14 * i + energy * (16 * i);
        ctx.beginPath();
        ctx.arc(cx, cy, hr, 0, Math.PI * 2);
        ctx.strokeStyle = rgba(ringRgb, Math.max(0.08, 0.5 - i * 0.13 + energy * 0.25));
        ctx.lineWidth = i === 1 ? 3.5 : 2;
        ctx.stroke();
      }

      if (visualState === "working") {
        ctx.save();
        ctx.strokeStyle = "rgba(242, 169, 59, 0.95)";
        ctx.lineWidth = 4.5;
        ctx.lineCap = "round";
        const a0 = t * 2.5;
        ctx.beginPath();
        ctx.arc(cx, cy, r + 14, a0, a0 + Math.PI * 0.65);
        ctx.stroke();
        ctx.restore();
      }

      // Clipped avatar circle
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.closePath();
      ctx.clip();
      if (avatarImg && avatarImg.naturalWidth > 0) {
        const scale = Math.max((r * 2) / avatarImg.naturalWidth, (r * 2) / avatarImg.naturalHeight);
        const dw = avatarImg.naturalWidth * scale;
        const dh = avatarImg.naturalHeight * scale;
        ctx.drawImage(avatarImg, cx - dw / 2, cy - dh / 2, dw, dh);
      } else {
        ctx.fillStyle = "#121a3a";
        ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
        ctx.fillStyle = "#fbfaf6";
        ctx.font = "700 84px system-ui, -apple-system, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(cfg.label || "C").slice(0, 1).toUpperCase(), cx, cy + 4);
      }
      ctx.restore();

      // Subtle rim
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
      ctx.lineWidth = 2.5;
      ctx.stroke();

      // Name & status under avatar
      ctx.save();
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#fbfaf6";
      ctx.font = "600 30px system-ui, -apple-system, sans-serif";
      ctx.fillText(String(cfg.label || "Cora").slice(0, 40), cx, cy + r + 52);
      ctx.fillStyle = rgba(meta.rgb, 0.9);
      ctx.font = "500 18px system-ui, -apple-system, sans-serif";
      ctx.fillText(meta.text, cx, cy + r + 84);
      ctx.restore();
    }

    function drawCustom(t, meta) {
      ctx.fillStyle = "#0b1027";
      ctx.fillRect(0, 0, W, H);
      if (customVideo && customVideo.readyState >= 2 && customVideo.videoWidth > 0) {
        if (customVideo.paused) customVideo.play().catch(() => {});
        drawCoverOrContain(customVideo, customVideo.videoWidth, customVideo.videoHeight, cfg.fit);
      } else if (customImg && customImg.naturalWidth > 0) {
        drawCoverOrContain(customImg, customImg.naturalWidth, customImg.naturalHeight, cfg.fit);
      } else {
        drawRings(t, meta);
        return;
      }
      if (visualState === "speaking" || visualState === "working") {
        drawNameplate(meta, true);
      }
    }

    function draw() {
      smoothLevel += (targetLevel - smoothLevel) * 0.28;
      if (visualState !== "speaking") targetLevel *= 0.85;
      const t = (performance.now() - startedAt) / 1000;
      const meta = stateMeta();
      if (cfg.mode === "rings") drawRings(t, meta);
      else if (cfg.mode === "avatar") drawAvatar(t, meta);
      else if (cfg.mode === "custom") drawCustom(t, meta);
      else {
        ctx.fillStyle = "#0b1027";
        ctx.fillRect(0, 0, W, H);
      }
    }

    syncAssets();
    draw();
    setInterval(draw, 40);

    let capture = null;
    const makeVideoTrack = () => {
      if (!capture) capture = canvas.captureStream(25);
      const base = capture.getVideoTracks()[0];
      const track = base.clone();
      const origSettings = typeof track.getSettings === "function" ? track.getSettings.bind(track) : () => ({});
      track.getSettings = () => ({ ...origSettings(), width: W, height: H, frameRate: 25, aspectRatio: W / H, deviceId: "cora-virtual-camera" });
      if (typeof track.getCapabilities === "function") {
        const origCaps = track.getCapabilities.bind(track);
        track.getCapabilities = () => ({ ...origCaps(), width: { min: 320, max: W }, height: { min: 180, max: H }, frameRate: { min: 1, max: 30 }, deviceId: "cora-virtual-camera" });
      }
      return track;
    };

    const md = navigator.mediaDevices;
    if (md) {
      const origEnum = md.enumerateDevices.bind(md);
      const origGum = md.getUserMedia.bind(md);
      md.enumerateDevices = async () => {
        const list = await origEnum();
        if (list.some((d) => d.kind === "videoinput")) return list;
        return [...list, {
          deviceId: "cora-virtual-camera",
          kind: "videoinput",
          label: "Cora Camera",
          groupId: "cora-virtual-group",
          toJSON() { return { deviceId: this.deviceId, kind: this.kind, label: this.label, groupId: this.groupId }; },
        }];
      };
      md.getUserMedia = async (constraints) => {
        if (!constraints || !constraints.video) return origGum(constraints);
        const tracks = [];
        if (constraints.audio) {
          const audioStream = await origGum({ audio: constraints.audio, video: false });
          tracks.push(...audioStream.getAudioTracks());
        }
        tracks.push(makeVideoTrack());
        return new MediaStream(tracks);
      };
    }

    window.__coraCamera = {
      setConfig(next) {
        Object.assign(cfg, next || {});
        syncAssets();
        return { mode: cfg.mode, fit: cfg.fit, mediaVersion: cfg.mediaVersion };
      },
      setState(next) {
        if (["idle", "listening", "speaking", "working"].includes(next)) {
          visualState = next;
          if (next !== "speaking") targetLevel = 0;
        }
        return visualState;
      },
      setLevel(v) {
        const n = Number(v);
        if (Number.isFinite(n)) targetLevel = Math.max(0, Math.min(1, n));
      },
      info() {
        return { mode: cfg.mode, fit: cfg.fit, state: visualState, width: W, height: H, customReady };
      },
    };
  })();`;
}

const MEET_URL = /^https:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[\w-]+)(?:[?#].*)?$/i;

// Captions carry the participant name. Audio comes only from this browser's isolated output.
const READ_CAPTIONS = `(() => {
  const started = Date.now();
  const tell = (message) => window.__coraMeet(JSON.stringify(message));
  const said = new WeakMap();
  let nextBlock = 0;
  setInterval(() => {
    const region = document.querySelector('[role="region"][aria-label*="aption" i], [role="region"][aria-label*="ottotitol" i]');
    if (!region) return;
    for (const picture of region.querySelectorAll("img")) {
      const block = picture.parentElement?.parentElement;
      if (!block) continue;
      const lines = block.innerText.split("\\n").map((line) => line.trim()).filter(Boolean);
      if (lines.length < 2) continue;
      const text = lines.slice(1).join(" ");
      const previous = said.get(block);
      if (previous?.text === text && previous.speaker === lines[0]) continue;
      const id = previous?.speaker === lines[0] ? previous.id : ++nextBlock;
      said.set(block, { id, speaker: lines[0], text });
      tell({ kind: "caption", block: id, at: (Date.now() - started) / 1000, speaker: lines[0].slice(0, 120), text: text.slice(-8000) });
    }
  }, 700);
  return true;
})()`;

const LOOK = `(() => {
  const text = document.body ? document.body.innerText : "";
  const labels = [...document.querySelectorAll("button, [role=button]")].map((node) => (node.getAttribute("aria-label") || "") + "\\n" + (node.innerText || "")).join("\\n");
  const tiles = [...document.querySelectorAll("[data-participant-id]")];
  return {
    url: location.href,
    // The waiting room has the hang-up button too: only the call itself offers captions, reactions and a raised hand.
    inCall: /Leave call|Abbandona (la )?chiamata|Esci dalla chiamata/i.test(labels) && /captions|Raise hand|Send a reaction|sottotitoli|Alza la mano|Invia una reazione/i.test(labels),
    waiting: /Leave call|Abbandona (la )?chiamata|Esci dalla chiamata/i.test(labels) || /Asking to be let in|Asking to join|let you in soon|let you in shortly|attesa che qualcuno|Chiedi di partecipare in corso/i.test(text),
    signIn: location.hostname === "accounts.google.com" || /Sign in|Accedi/i.test(labels) && !/Ask to join|Join now|Chiedi di partecipare|Partecipa ora/i.test(labels),
    missing: /Check your meeting code|Invalid video call name|Controlla il codice della riunione|Couldn't find the meeting/i.test(text),
    refused: /You can't join this video call|Non puoi partecipare|denied your request|rifiutato la tua richiesta|removed from the meeting|rimosso dalla riunione/i.test(text),
    ended: /You left the meeting|Return to home screen|Sei uscito dalla riunione|Torna alla schermata|The meeting has ended|La riunione è terminata/i.test(text),
    captions: /Turn off captions|Disattiva (i )?sottotitoli/i.test(labels),
    micOn: /^(Turn off microphone|Disattiva (il )?microfono)/im.test(labels),
    camOn: /^(Turn off camera|Disattiva (la )?(fotocamera|videocamera|video))/im.test(labels),
    people: tiles.length,
    names: [...new Set(tiles.map((tile) => {
      const label = (tile.getAttribute("aria-label") || "").trim();
      const first = (tile.innerText || "").split("\\n").map((line) => line.trim()).find((line) => line && line.length < 60 && !/^(More options|Altre opzioni|Pin|Fissa|You|Tu)$/i.test(line));
      return first || label;
    }).filter(Boolean))],
    sample: labels.split("\\n").map((line) => line.trim()).filter(Boolean).slice(0, 24),
  };
})()`;

const FIND = `(source) => {
  const match = new RegExp(source, "i");
  const visible = (node) => { const rect = node.getBoundingClientRect(); return rect.width > 4 && rect.height > 4 && getComputedStyle(node).visibility !== "hidden"; };
  for (const node of document.querySelectorAll("button, [role=button]")) {
    if (!visible(node)) continue;
    const label = (node.getAttribute("aria-label") || "").trim() || (node.innerText || "").trim();
    if (match.test(label)) return { node, label };
  }
  return null;
}`;

/** Real mouse click at the button's centre; Google Meet ignores synthetic DOM clicks on some controls. */
async function press(page, pattern) {
  const spot = await page.evaluate(`(() => {
    const found = (${FIND})(${JSON.stringify(pattern.source)});
    if (!found) return null;
    found.node.scrollIntoView({ block: "center" });
    const placed = found.node.getBoundingClientRect();
    const x = placed.left + placed.width / 2, y = placed.top + placed.height / 2;
    const top = document.elementFromPoint(x, y);
    if (!top || !(found.node === top || found.node.contains(top))) { found.node.click(); return { label: found.label, direct: true }; }
    return { x, y, label: found.label };
  })()`).catch(() => null);
  if (!spot) return "";
  if (!spot.direct) for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x: spot.x, y: spot.y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
  return spot.label;
}

async function has(page, pattern) {
  return Boolean(await page.evaluate(`Boolean((${FIND})(${JSON.stringify(pattern.source)}))`).catch(() => false));
}

const MIC_ON = /^(Turn off microphone|Disattiva (il )?microfono)/;
const MIC_OFF = /^(Turn on microphone|Attiva (il )?microfono)/;
const CAMERA_ON = /^(Turn off camera|Disattiva (la )?(fotocamera|videocamera|video))/;
const CAMERA_OFF = /^(Turn on camera|Attiva (la )?(fotocamera|videocamera|video))/;
const NO_DEVICES = /Continue without (microphone|camera|mic)|Continua senza (microfono|videocamera|fotocamera)/;
// Never "Switch here": that would take the call away from the same account on another device.
const JOIN = /^(Ask to join|Join now|Join anyway|Join here too|Join|Chiedi di partecipare|Partecipa ora|Partecipa comunque|Partecipa anche qui|Partecipa)$/;
const LEAVE = /Leave call|Abbandona (la )?chiamata|Esci dalla chiamata/;
// The same Google account already in the call from another device: the agent sits beside it.
const TAKE_OVER = /^(Switch here|Passa qui)/;
const OTHER_WAYS = /^(Other ways to join|Altri modi per partecipare)/;
const BESIDE = /^(Join here too|Partecipa anche (da )?qui)/;

/** Meet's captions say who is speaking; the `c` shortcut turns them on, and would turn them off again. */
async function captions(page) {
  if ((await page.evaluate(LOOK).catch(() => null))?.captions !== false) return;
  await page.evaluate("document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName) && document.activeElement.blur()").catch(() => {});
  for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "c", code: "KeyC", windowsVirtualKeyCode: 67, ...(type === "keyDown" ? { text: "c" } : {}) });
  await sleep(1500);
}

async function captionLanguage(page, language) {
  if (!language) return;
  await page.evaluate(`(() => {
    const combo = document.querySelector('[role="combobox"][aria-label="Meeting language"], [role="combobox"][aria-label="Lingua della riunione"]');
    const list = document.querySelector('[role="listbox"][aria-label="Meeting language"], [role="listbox"][aria-label="Lingua della riunione"]');
    const option = [...(list?.querySelectorAll('[role="option"][data-value]') || [])].find(n => n.dataset.value.toLowerCase().split("-")[0] === ${JSON.stringify(language)});
    if (!combo || !option || option.getAttribute("aria-selected") === "true") return;
    combo.click();
    option.click();
  })()`).catch(() => {});
}

/** Keeps Meet's mic and camera buttons aligned with the session's live settings. */
async function syncDevices(page, { wantMic = false, wantCam = false } = {}) {
  if (wantMic) {
    if (await has(page, MIC_OFF)) { await press(page, MIC_OFF); await sleep(600); }
  } else {
    if (await has(page, MIC_ON)) { await press(page, MIC_ON); await sleep(600); }
  }
  if (wantCam) {
    if (await has(page, CAMERA_OFF)) { await press(page, CAMERA_OFF); await sleep(600); }
  } else {
    if (await has(page, CAMERA_ON)) { await press(page, CAMERA_ON); await sleep(600); }
  }
}

async function run(dir) {
  const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  const statePath = join(dir, "state.json");
  const audioPath = join(dir, "audio.flac");
  const liveSockPath = join(dir, "live.sock");
  let wantMic = Boolean(config.speak);
  let videoCfg = {
    mode: config.video?.mode || "off",
    fit: config.video?.fit === "contain" ? "contain" : "cover",
    label: String(config.video?.label || config.agentName || "Cora").slice(0, 60),
    accent: String(config.video?.accent || "#264cd6"),
    language: String(config.language || "it"),
    mediaMime: String(config.video?.mediaMime || ""),
    mediaVersion: Number(config.video?.mediaVersion || 0),
    hasAvatar: Boolean(config.video?.hasAvatar),
    hasMedia: Boolean(config.video?.hasMedia),
  };
  let wantCam = videoCfg.mode !== "off";
  const liveCapable = Boolean(config.live || wantMic || wantCam);

  const state = {
    phase: "starting", reason: "", startedAt: Date.now(), joinedAt: 0, endedAt: 0, recordingAt: 0,
    audioBytes: 0, captions: 0, people: 0, names: [], account: "", micOn: false, camOn: false, videoMode: videoCfg.mode,
    pid: process.pid, beat: Date.now(),
  };
  const save = (change = {}) => {
    Object.assign(state, change, { beat: Date.now() });
    writeFileSync(`${statePath}.new`, JSON.stringify(state));
    renameSync(`${statePath}.new`, statePath);
  };
  const log = (line) => appendFileSync(join(dir, "log"), `${new Date().toISOString()} ${line}\n`);
  const stopAsked = () => existsSync(join(dir, "stop"));
  save();
  if (!MEET_URL.test(config.url)) return save({ phase: "failed", reason: "invalid-link", endedAt: Date.now() });

  let cdp, page, recorder, recorderDone, liveParec, mediaServer, liveServer, bridgeSocket = null;
  let playback = null;
  let lastLevelAt = 0;

  const sendToBridge = (type, payload) => {
    if (!bridgeSocket || bridgeSocket.destroyed || !bridgeSocket.writable) return;
    if (type === FRAME_AUDIO_IN && bridgeSocket.writableLength > 512 * 1024) return;
    try { bridgeSocket.write(encodeFrame(type, payload)); } catch {}
  };

  const setCameraLevel = (level) => {
    if (!page || !liveCapable) return;
    const now = Date.now();
    if (level > 0 && now - lastLevelAt < 65) return;
    lastLevelAt = now;
    page.evaluate(`window.__coraCamera?.setLevel(${Number(level.toFixed(3))})`).catch(() => {});
  };

  const stopPlayback = (reason = "stopped") => {
    if (!playback) return;
    const cur = playback;
    playback = null;
    cur.stopped = true;
    try { cur.proc.kill("SIGKILL"); } catch {}
    setCameraLevel(0);
    if (!cur.notified) {
      cur.notified = true;
      sendToBridge(FRAME_EVENT, { type: "playback_done", id: cur.id, how: reason });
    }
  };

  const ensurePlayback = (id) => {
    if (playback && playback.id === id) return playback;
    stopPlayback("stopped");
    const proc = spawn("pacat", ["--playback", "--device=cora_mic", "--format=s16le", "--channels=1", "--rate=24000", "--raw", "--latency-msec=20"], { env: audioEnv, stdio: ["pipe", "ignore", "ignore"] });
    const entry = { id, proc, stopped: false, notified: false };
    proc.stdin.on("error", () => {});
    proc.once("close", (code) => {
      if (playback === entry) playback = null;
      setCameraLevel(0);
      if (!entry.notified) {
        entry.notified = true;
        sendToBridge(FRAME_EVENT, { type: "playback_done", id, how: entry.stopped ? "stopped" : code === 0 ? "played" : "error" });
      }
    });
    proc.once("error", () => {
      if (playback === entry) playback = null;
      setCameraLevel(0);
      if (!entry.notified) {
        entry.notified = true;
        sendToBridge(FRAME_EVENT, { type: "playback_done", id, how: "error" });
      }
    });
    playback = entry;
    return entry;
  };

  const cameraConfigForPage = () => ({
    mode: videoCfg.mode,
    fit: videoCfg.fit,
    label: videoCfg.label,
    accent: videoCfg.accent,
    language: videoCfg.language,
    avatarUrl: mediaServer && (videoCfg.hasAvatar || existsSync(join(dir, "avatar.bin"))) ? `${mediaServer.baseUrl}/avatar` : "",
    mediaUrl: mediaServer && (videoCfg.hasMedia || existsSync(join(dir, "custom.bin"))) ? `${mediaServer.baseUrl}/custom` : "",
    mediaMime: videoCfg.mediaMime || (() => {
      try { return JSON.parse(readFileSync(join(dir, "custom.json"), "utf8")).mime || ""; } catch { return ""; }
    })(),
    mediaVersion: videoCfg.mediaVersion,
  });

  let controlChain = Promise.resolve();
  const handleControl = (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "leave") {
      writeFileSync(join(dir, "stop"), "");
      return;
    }
    if (msg.type === "visual_state") {
      if (page && liveCapable) page.evaluate(`window.__coraCamera?.setState(${JSON.stringify(String(msg.state || "idle"))})`).catch(() => {});
      return;
    }
    controlChain = controlChain.then(async () => {
      if (msg.type === "mic") {
        wantMic = Boolean(msg.enabled);
        if (!wantMic) stopPlayback("stopped");
        if (page) await syncDevices(page, { wantMic, wantCam }).catch(() => {});
        const seen = page ? await page.evaluate(LOOK).catch(() => null) : null;
        save({ micOn: seen ? Boolean(seen.micOn) : wantMic });
        sendToBridge(FRAME_EVENT, { type: "state", phase: state.phase, people: state.people, names: state.names, micOn: state.micOn, camOn: state.camOn, videoMode: videoCfg.mode });
      } else if (msg.type === "video") {
        if (typeof msg.mode === "string") videoCfg.mode = msg.mode;
        if (msg.fit === "cover" || msg.fit === "contain") videoCfg.fit = msg.fit;
        if (typeof msg.label === "string") videoCfg.label = msg.label.slice(0, 60);
        if (typeof msg.accent === "string") videoCfg.accent = msg.accent;
        if (typeof msg.mediaMime === "string") videoCfg.mediaMime = msg.mediaMime;
        if (msg.mediaVersion !== undefined) videoCfg.mediaVersion = Number(msg.mediaVersion) || 0;
        if (msg.hasAvatar !== undefined) videoCfg.hasAvatar = Boolean(msg.hasAvatar);
        if (msg.hasMedia !== undefined) videoCfg.hasMedia = Boolean(msg.hasMedia);
        wantCam = videoCfg.mode !== "off";
        if (page && liveCapable) {
          await page.evaluate(`window.__coraCamera?.setConfig(${JSON.stringify(cameraConfigForPage())})`).catch(() => {});
          await syncDevices(page, { wantMic, wantCam }).catch(() => {});
        }
        const seen = page ? await page.evaluate(LOOK).catch(() => null) : null;
        save({ camOn: seen ? Boolean(seen.camOn) : wantCam, videoMode: videoCfg.mode });
        sendToBridge(FRAME_EVENT, { type: "state", phase: state.phase, people: state.people, names: state.names, micOn: state.micOn, camOn: state.camOn, videoMode: videoCfg.mode });
      }
    }).catch((err) => log(`control error: ${err.message}`));
  };

  const finish = async (phase, reason) => {
    stopPlayback("stopped");
    if (liveParec) { try { liveParec.kill("SIGTERM"); } catch {} liveParec = null; }
    if (bridgeSocket) { try { bridgeSocket.end(); } catch {} bridgeSocket = null; }
    if (liveServer) { try { liveServer.close(); } catch {} liveServer = null; }
    rmSync(liveSockPath, { force: true });
    if (mediaServer) { await mediaServer.close().catch(() => {}); mediaServer = null; }
    if (recorder) { recorder.kill("SIGTERM"); await recorderDone; }
    if (page) {
      await press(page, LEAVE).catch(() => {});
      await sleep(800);
      await page.close();
    }
    if (cdp?.open) {
      // The browser goes away with the call: it comes back for the next one, with the same session.
      await cdp.send("Browser.close").catch(() => {});
    }
    save({ phase, reason, endedAt: Date.now(), audioBytes: existsSync(audioPath) ? statSync(audioPath).size : 0 });
    log(`${phase} ${reason}`);
  };

  try {
    if (liveCapable) {
      mediaServer = await startMediaServer(dir, randomBytes(16).toString("hex"));
      rmSync(liveSockPath, { force: true });
      liveServer = createNetServer((socket) => {
        if (bridgeSocket && bridgeSocket !== socket) {
          try { bridgeSocket.destroy(); } catch {}
        }
        bridgeSocket = socket;
        const parse = createFrameParser((type, payload) => {
          if (type === FRAME_AUDIO_OUT) {
            if (payload.length <= 4) return;
            const id = payload.readUInt32BE(0);
            const pcm = payload.subarray(4);
            if (!wantMic) return;
            const entry = ensurePlayback(id);
            if (!entry.stopped && entry.proc.stdin.writable) {
              entry.proc.stdin.write(pcm);
              setCameraLevel(pcmRms(pcm));
            }
          } else if (type === FRAME_AUDIO_END) {
            let id = 0;
            try { id = JSON.parse(payload.toString("utf8")).id || 0; } catch {}
            if (playback && playback.id === id) {
              try { playback.proc.stdin.end(); } catch {}
            } else {
              sendToBridge(FRAME_EVENT, { type: "playback_done", id, how: "empty" });
            }
          } else if (type === FRAME_AUDIO_STOP) {
            let id = 0;
            try { id = JSON.parse(payload.toString("utf8")).id || 0; } catch {}
            if (playback && (!id || playback.id === id)) stopPlayback("stopped");
            else sendToBridge(FRAME_EVENT, { type: "playback_done", id, how: "stopped" });
          } else if (type === FRAME_CONTROL) {
            try { handleControl(JSON.parse(payload.toString("utf8"))); } catch {}
          }
        }, (error) => log(`bridge parse error: ${error.message}`));
        socket.on("data", parse);
        socket.on("close", () => { if (bridgeSocket === socket) bridgeSocket = null; });
        socket.on("error", () => { if (bridgeSocket === socket) bridgeSocket = null; });
        sendToBridge(FRAME_EVENT, { type: "ready", phase: state.phase, people: state.people, names: state.names, micOn: state.micOn, camOn: state.camOn, videoMode: videoCfg.mode });
      });
      await new Promise((resolve, reject) => {
        liveServer.once("error", reject);
        liveServer.listen(liveSockPath, resolve);
      });
      try { chmodSync(liveSockPath, 0o600); } catch {}
    }

    cdp = await connect();
    const who = await account(cdp);
    if (!who.email || (config.account && who.email.toLowerCase() !== config.account.toLowerCase())) return finish("failed", "sign-in");
    save({ account: who.email });
    log(`account ${who.email ? "signed in" : "none"}`);

    await cdp.send("Browser.setPermission", { permission: { name: "microphone" }, setting: liveCapable ? "granted" : "denied", origin: "https://meet.google.com" });
    await cdp.send("Browser.setPermission", { permission: { name: "camera" }, setting: liveCapable ? "granted" : "denied", origin: "https://meet.google.com" });

    page = await openPage(cdp, "");
    if (liveCapable) {
      await page.send("Page.addScriptToEvaluateOnNewDocument", { source: cameraInitScript(cameraConfigForPage()) });
    }
    await page.send("Runtime.addBinding", { name: "__coraMeet" });
    cdp.on((event) => {
      if (event.sessionId !== page.sessionId || event.method !== "Runtime.bindingCalled" || event.params.name !== "__coraMeet") return;
      let message;
      try { message = JSON.parse(event.params.payload); } catch { return; }
      if (message.kind === "caption") {
        const entry = { block: message.block, at: message.at, speaker: message.speaker, text: message.text };
        appendFileSync(join(dir, "captions.jsonl"), `${JSON.stringify(entry)}\n`);
        state.captions += 1;
        sendToBridge(FRAME_EVENT, { type: "caption", ...entry });
      }
    });
    const link = new URL(config.url);
    link.searchParams.set("hl", "en");
    link.searchParams.set("authuser", config.account);
    await page.send("Page.navigate", { url: link.href });
    await page.send("Page.bringToFront").catch(() => {});

    // Before the door: align mic & camera with requested mode, then ask to come in.
    let asked = false, tries = 0;
    const doorBy = Date.now() + 240000;
    while (!asked && Date.now() < doorBy) {
      await sleep(1500);
      if (stopAsked()) return finish("ended", "stopped");
      const seen = await page.evaluate(LOOK).catch(() => null);
      if (!seen) continue;
      if (seen.signIn) return finish("failed", "sign-in");
      if (seen.missing) return finish("failed", "invalid-link");
      if (seen.refused) return finish("failed", "refused");
      if (seen.inCall || seen.waiting) { asked = true; break; }
      if (!liveCapable && await press(page, NO_DEVICES)) { await sleep(1200); continue; }
      const guest = await page.evaluate(`Boolean(document.querySelector('input[type="text"][aria-label*="name" i],input[type="text"][aria-label*="nome" i]'))`);
      if (guest) return finish("failed", "sign-in");
      const micMismatch = wantMic ? await has(page, MIC_OFF) : await has(page, MIC_ON);
      const camMismatch = wantCam ? await has(page, CAMERA_OFF) : await has(page, CAMERA_ON);
      if (tries < 4 && (micMismatch || camMismatch)) { tries += 1; await syncDevices(page, { wantMic, wantCam }); continue; }
      if (!(await has(page, JOIN)) && await has(page, TAKE_OVER) && await press(page, OTHER_WAYS)) { await sleep(1200); if (!(await has(page, BESIDE))) continue; }
      const door = await has(page, BESIDE) ? BESIDE : JOIN;
      if (await has(page, door)) {
        const pressed = await press(page, door);
        log(`door ${pressed}`);
        asked = Boolean(pressed);
        await sleep(2500);
      }
    }
    if (!asked) { log(`door not found: ${JSON.stringify((await page.evaluate(LOOK).catch(() => ({}))).sample || "")}`); return finish("failed", "no-door"); }
    save({ phase: "waiting" });
    sendToBridge(FRAME_EVENT, { type: "state", phase: "waiting", people: 0, names: [], micOn: false, camOn: false, videoMode: videoCfg.mode });
    const admitBy = Date.now() + Number(config.waitMinutes || 10) * 60000;
    let inside = false;
    while (Date.now() < admitBy) {
      if (stopAsked()) return finish("ended", "stopped");
      const seen = await page.evaluate(LOOK).catch(() => null);
      if (seen?.refused) return finish("failed", "refused");
      if (seen?.inCall) { inside = true; break; }
      save();
      await sleep(2000);
    }
    if (!inside) return finish("failed", "not-admitted");
    const joinedAt = Date.now();
    recorder = spawn("parec", ["--device=cora_meet.monitor", "--format=s16le", "--channels=1", "--rate=16000", "--file-format=flac", audioPath], { env: audioEnv, stdio: "ignore" });
    recorderDone = new Promise((resolve) => { recorder.once("close", resolve); recorder.once("error", resolve); });
    await sleep(400);
    if (recorder.exitCode !== null || !existsSync(audioPath)) throw new Error("Meet audio recorder did not start");

    if (liveCapable) {
      liveParec = spawn("parec", ["--device=cora_meet.monitor", "--format=s16le", "--channels=1", "--rate=48000", "--raw", "--latency-msec=20"], { env: audioEnv, stdio: ["ignore", "pipe", "ignore"] });
      liveParec.stdout.on("data", (chunk) => sendToBridge(FRAME_AUDIO_IN, chunk));
      liveParec.on("error", (err) => log(`live parec error: ${err.message}`));
    }

    await syncDevices(page, { wantMic, wantCam });
    const initialLook = await page.evaluate(LOOK).catch(() => null);
    save({ phase: "joined", joinedAt, recordingAt: joinedAt, audioFile: "audio.flac", micOn: Boolean(initialLook?.micOn), camOn: Boolean(initialLook?.camOn), videoMode: videoCfg.mode });
    sendToBridge(FRAME_EVENT, { type: "state", phase: "joined", people: initialLook?.people || 0, names: initialLook?.names || [], micOn: state.micOn, camOn: state.camOn, videoMode: videoCfg.mode });

    await page.evaluate(READ_CAPTIONS);
    log("joined");
    await press(page, /^(Got it|Dismiss|Ho capito|Ignora)$/).catch(() => {});
    await captions(page);
    await captionLanguage(page, config.language);
    const endBy = Date.now() + Number(config.maxMinutes || 240) * 60000;
    const aloneMs = Number(config.aloneSeconds || 90) * 1000;
    let aloneSince = 0, company = false, lost = 0, captionsAt = Date.now();
    while (true) {
      await sleep(2500);
      if (stopAsked()) return finish("ended", "stopped");
      if (Date.now() > endBy) return finish("ended", "too-long");
      const seen = await page.evaluate(LOOK).catch(() => null);
      if (!seen) { if (++lost > 5) return finish("ended", "page-lost"); continue; }
      lost = 0;
      if (recorder.exitCode !== null || recorder.signalCode) throw new Error("Meet audio recorder stopped");
      if (seen.ended || !seen.inCall) return finish("ended", "call-over");
      await syncDevices(page, { wantMic, wantCam });
      if (!seen.captions && Date.now() - captionsAt > 20000) { captionsAt = Date.now(); await captions(page); await captionLanguage(page, config.language); }
      const names = [...new Set([...state.names, ...seen.names])].slice(0, 200);
      save({ people: seen.people, names, micOn: Boolean(seen.micOn), camOn: Boolean(seen.camOn), videoMode: videoCfg.mode, audioBytes: existsSync(audioPath) ? statSync(audioPath).size : 0 });
      sendToBridge(FRAME_EVENT, { type: "state", phase: "joined", people: seen.people, names, micOn: state.micOn, camOn: state.camOn, videoMode: videoCfg.mode });
      if (seen.people > 1) { company = true; aloneSince = 0; continue; }
      aloneSince ||= Date.now();
      if (Date.now() - aloneSince > (company ? aloneMs : Number(config.waitMinutes || 10) * 60000)) return finish("ended", company ? "alone" : "nobody-came");
    }
  } catch (error) {
    log(`error ${error.message}`);
    await finish("failed", "error").catch(() => save({ phase: "failed", reason: "error", endedAt: Date.now() }));
  }
}

const [command, argument, extra] = process.argv.slice(2);
const sessionDir = (id) => {
  if (!/^ms_[a-f0-9]{12}$/.test(String(id))) throw new Error("unknown call");
  return join(HOME, "sessions", id);
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const commands = {
  async signin() {
    const cdp = await connect();
    const page = await openPage(cdp, "https://accounts.google.com/ServiceLogin?hl=en&continue=https://myaccount.google.com/");
    await page.send("Page.bringToFront").catch(() => {});
    cdp.close();
    return { opened: true };
  },
  async account() {
    const running = Boolean(await version());
    const cdp = await connect();
    const who = await account(cdp);
    // A browser started only to look is closed again: the session stays in the profile.
    if (!running && argument !== "keep") await cdp.send("Browser.close").catch(() => {});
    cdp.close();
    return who;
  },
  async signout() {
    const cdp = await connect();
    const page = await openPage(cdp, "https://accounts.google.com/Logout?hl=en", { background: true });
    await sleep(4000);
    await page.close();
    await cdp.send("Browser.close").catch(() => {});
    cdp.close();
    return { signedOut: true };
  },
  async quit() {
    if (!(await version())) return { running: false };
    const cdp = await connect();
    await cdp.send("Browser.close").catch(() => {});
    cdp.close();
    return { running: false };
  },
  /** The call runs on its own, apart from whoever started it: Cora may restart while the agent listens. */
  async start() {
    const dir = sessionDir(argument);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), Buffer.from(String(extra || ""), "base64").toString("utf8"));
    JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    const child = spawn(process.execPath, [process.argv[1], "run", argument], { detached: true, stdio: "ignore" });
    child.unref();
    return { started: true };
  },
  async run() {
    await run(sessionDir(argument));
    return null;
  },
  /** Full-duplex framed bridge between container stdin/stdout and the running call's live.sock. */
  async bridge() {
    const dir = sessionDir(argument);
    const sockPath = join(dir, "live.sock");
    const deadline = Date.now() + 20000;
    let socket = null;
    while (!socket && Date.now() < deadline) {
      if (existsSync(sockPath)) {
        try {
          socket = await new Promise((resolve, reject) => {
            const client = createConnection(sockPath);
            client.once("connect", () => resolve(client));
            client.once("error", reject);
          });
        } catch {
          socket = null;
        }
      }
      if (!socket) await sleep(200);
    }
    if (!socket) throw new Error("live bridge socket unavailable");
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
    await new Promise((resolve) => {
      let done = false;
      const finishBridge = () => { if (done) return; done = true; try { socket.destroy(); } catch {} resolve(); };
      socket.once("close", finishBridge);
      socket.once("error", finishBridge);
      process.stdin.once("end", finishBridge);
      process.stdin.once("close", finishBridge);
      process.stdout.once("error", finishBridge);
    });
    return null;
  },
  async state() {
    const path = join(sessionDir(argument), "state.json");
    if (!existsSync(path)) return { phase: "missing" };
    const state = JSON.parse(readFileSync(path, "utf8"));
    return { ...state, alive: alive(state.pid), now: Date.now() };
  },
  async stop() {
    writeFileSync(join(sessionDir(argument), "stop"), "");
    return { stopping: true };
  },
  async captions() {
    const path = join(sessionDir(argument), "captions.jsonl");
    return { captions: existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).slice(-20000).map((line) => JSON.parse(line)) : [] };
  },
  async clean() {
    rmSync(sessionDir(argument), { recursive: true, force: true });
    return { cleaned: true };
  },
};
if (!Object.hasOwn(commands, command)) {
  console.error(`usage: meet <${Object.keys(commands).join("|")}> [call]`);
  process.exit(2);
}
commands[command]().then(
  (result) => { if (result) console.log(JSON.stringify(result)); process.exit(0); },
  (error) => { console.error(error.message); process.exit(1); },
);
