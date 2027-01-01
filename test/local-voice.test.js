import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { WebSocketServer } from "ws";
import { LocalVoice, localVoiceFor, normalizeLocalVoiceUrl } from "../src/local-voice.js";
import { VoiceCalls } from "../src/voice-calls.js";
import { Store } from "../src/store.js";
import { startCora } from "../src/main.js";
import { fakeDocker, tempHome } from "./helpers.js";

function makeFakeGateway({ token = "secret-local-token", voices = null, failHttp = false } = {}) {
  const catalog = voices || [
    { id: "it_male", name: "Marco (IT)", gender: "male", languages: ["it", "en"], description: "Voce maschile italiana nativa" },
    { id: "casual_male", name: "Casual Male", gender: "male", languages: ["it", "en"], description: "Voce maschile informale" },
    { id: "it_female", name: "Giulia (IT)", gender: "female", languages: ["it", "en"], description: "Voce femminile italiana nativa" },
  ];
  const calls = { health: 0, voices: 0, transcribe: 0, synthesize: 0, sttWs: 0, ttsWs: 0, lastTtsStart: null, lastSttConfig: null, lastSynthBody: null };
  const server = createServer(async (req, res) => {
    const authOk = !token || req.headers.authorization === `Bearer ${token}`;
    if (req.url === "/health") {
      calls.health += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, status: "healthy", tts_kind: "voxtral", tts_model: "mlx-community/Voxtral-4B-TTS-2603-mlx-4bit", stt_model: "mlx-community/cohere-transcribe-2.0-nano-8bit", sample_rate: 24000, voices_count: catalog.length, mlx_active_mb: 2940 }));
    }
    if (!authOk) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ detail: "Unauthorized" }));
    }
    if (failHttp) {
      res.writeHead(503, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ detail: "Server busy" }));
    }
    if (req.url === "/v1/health") {
      calls.health += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, status: "healthy", tts_kind: "voxtral", tts_model: "mlx-community/Voxtral-4B-TTS-2603-mlx-4bit", stt_model: "mlx-community/cohere-transcribe-2.0-nano-8bit", sample_rate: 24000, voices_count: catalog.length, mlx_active_mb: 2940 }));
    }
    if (req.url === "/v1/voices") {
      calls.voices += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ configured: true, provider: "local", languages: ["it", "en"], voices: catalog }));
    }
    if (req.url === "/v1/stt/transcribe" && req.method === "POST") {
      calls.transcribe += 1;
      for await (const _chunk of req) {}
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ text: "Ciao dal microfono locale.", language: "it", duration_s: 1.4, elapsed_s: 0.05 }));
    }
    if (req.url === "/v1/tts/synthesize" && req.method === "POST") {
      calls.synthesize += 1;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      calls.lastSynthBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const fakeMp3 = Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00"), Buffer.alloc(512, 0x55)]);
      res.writeHead(200, { "Content-Type": "audio/mpeg" });
      return res.end(fakeMp3);
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url === "/v1/stt/stream") {
        calls.sttWs += 1;
        let audioBytes = 0;
        ws.on("message", (data, isBinary) => {
          if (isBinary) {
            audioBytes += data.length;
            if (audioBytes >= 1920) {
              ws.send(JSON.stringify({ type: "speech_start" }));
            }
            return;
          }
          const msg = JSON.parse(data.toString("utf8"));
          if (msg.type === "config") {
            calls.lastSttConfig = msg;
            ws.send(JSON.stringify({ type: "session_started", request_id: "lvs-test-1" }));
          } else if (msg.type === "finalize") {
            ws.send(JSON.stringify({ type: "eager_end_of_turn", text: "Ciao Radix, dimmi lo stato." }));
            ws.send(JSON.stringify({ type: "committed", text: "Ciao Radix, dimmi lo stato.", user_turn: true, language: "it" }));
          } else if (msg.type === "audio_done") {
            ws.send(JSON.stringify({ type: "session_done", request_id: "lvs-test-1" }));
            ws.close(1000);
          }
        });
        return;
      }
      if (req.url === "/v1/tts/stream") {
        calls.ttsWs += 1;
        let text = "";
        ws.on("message", (data) => {
          const msg = JSON.parse(data.toString("utf8"));
          if (msg.type === "start") {
            calls.lastTtsStart = msg;
            ws.send(JSON.stringify({ type: "ready", sample_rate: msg.sample_rate || 24000, voice: msg.voice || "it_male" }));
          } else if (msg.type === "text") {
            text += msg.text || "";
          } else if (msg.type === "flush" || msg.type === "end") {
            if (text) {
              ws.send(Buffer.alloc(960, 0x11), { binary: true });
              text = "";
            }
            if (msg.type === "end") {
              ws.send(JSON.stringify({ type: "finish", reason: "stop" }));
              ws.close(1000);
            }
          }
        });
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        calls,
        close: () => new Promise((done) => { wss.close(); server.close(done); }),
      });
    });
  });
}

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), "cora-local-voice-"));
  const store = new Store(join(dir, "cora.db"));
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("LocalVoice validates URLs, seals API keys at rest, and hides key hints from non-owners", () => {
  assert.equal(normalizeLocalVoiceUrl("https://mac.tailf55be0.ts.net:8890/"), "https://mac.tailf55be0.ts.net:8890");
  assert.throws(() => normalizeLocalVoiceUrl("ftp://mac.local:8890"), /http:\/\/ o https:\/\//);
  assert.throws(() => normalizeLocalVoiceUrl("https://user:pass@mac.local:8890"), /credenziali/);

  const { store, cleanup } = makeTempStore();
  try {
    const lv = new LocalVoice({ store, sealKey: "test-seal-secret-key" });
    const saved = lv.save({ enabled: true, url: "https://mac.tailf55be0.ts.net:8890/", apiKey: "my-super-secret-token-9988", fallback: false });
    assert.equal(saved.active, true);
    assert.equal(saved.hasKey, true);
    assert.ok(saved.keyHint && !saved.keyHint.includes("super-secret"));
    assert.equal(lv.view({ owner: false }).keyHint, undefined);

    const raw = store.value("localVoice", null);
    assert.equal(JSON.stringify(raw).includes("my-super-secret-token-9988"), false);
    assert.equal(lv.resolved().key, "my-super-secret-token-9988");

    // Keeping key when apiKey is omitted, then clearing it explicitly
    lv.save({ enabled: true, url: "https://mac.tailf55be0.ts.net:8890" });
    assert.equal(lv.resolved().key, "my-super-secret-token-9988");
    lv.save({ clearKey: true });
    assert.equal(lv.resolved().key, "");
    assert.equal(lv.view({ owner: true }).hasKey, false);
  } finally {
    cleanup();
  }
});

test("LocalVoice probe, voices, transcribe, synthesize, and WebSocket STT/TTS streams work end-to-end", async () => {
  const gw = await makeFakeGateway({ token: "tok-123456" });
  const { store, cleanup } = makeTempStore();
  try {
    const lv = new LocalVoice({ store, sealKey: "seal-abc" });
    // Wrong token is refused cleanly
    const bad = await lv.probe({ url: gw.url, apiKey: "wrong" });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 401);

    lv.save({ enabled: true, url: gw.url, apiKey: "tok-123456", fallback: false });
    const ok = await lv.probe();
    assert.equal(ok.ok, true);
    assert.equal(ok.voicesCount, 3);
    assert.equal(ok.ttsKind, "voxtral");
    assert.equal(lv.view({ owner: true }).status, "ready");

    const voices = await lv.voices();
    assert.equal(voices.length, 3);
    assert.equal(voices[0].id, "it_male");

    const heard = await lv.transcribe(Buffer.from("OggS-fake-audio"), { filename: "note.ogg", languages: ["it"] });
    assert.equal(heard.text, "Ciao dal microfono locale.");
    assert.equal(heard.language, "it");

    const mp3 = await lv.synthesize("Ciao **Sebastiano**!", { voice: "it_male", language: "it", format: "mp3" });
    assert.ok(mp3.length > 100);
    assert.equal(gw.calls.lastSynthBody.text, "Ciao Sebastiano!");

    // Streaming TTS over WebSocket
    const tts = lv.openTts({ voice: "it_male", language: "it", sampleRate: 24000, speed: 1 });
    const pcmChunks = [];
    tts.on("audio", (chunk) => pcmChunks.push(chunk));
    await tts.ready;
    tts.sendText("Pronto sul Mac mini.");
    tts.flush();
    await tts.end();
    assert.equal(Buffer.concat(pcmChunks).length, 960);
    assert.equal(gw.calls.lastTtsStart.voice, "it_male");

    // Streaming STT over WebSocket
    const stt = lv.openStt({ sampleRate: 48000, language: "it" });
    const events = [];
    stt.on("speech_start", () => events.push("speech_start"));
    stt.on("eager_end_of_turn", (e) => events.push(`eager:${e.text}`));
    stt.on("committed", (e) => events.push(`committed:${e.text}`));
    await stt.ready;
    stt.sendAudio(Buffer.alloc(1920, 0x22));
    stt.finalize();
    await stt.end();
    assert.deepEqual(events, ["speech_start", "eager:Ciao Radix, dimmi lo stato.", "committed:Ciao Radix, dimmi lo stato."]);
    assert.equal(gw.calls.lastSttConfig.language, "it");
  } finally {
    cleanup();
    await gw.close();
  }
});

test("localVoiceFor stays on native language voices instead of spilling onto foreign accents", () => {
  const catalog = [
    { id: "it_male", name: "Marco", gender: "male", languages: ["it", "en"], description: "" },
    { id: "casual_male", name: "Casual Male", gender: "male", languages: ["it", "en"], description: "" },
    { id: "de_male", name: "Lukas", gender: "male", languages: ["de", "en"], description: "" },
    { id: "fr_male", name: "Lucas", gender: "male", languages: ["fr", "en"], description: "" },
    { id: "it_female", name: "Giulia", gender: "female", languages: ["it", "en"], description: "" },
    { id: "de_female", name: "Hannah", gender: "female", languages: ["de", "en"], description: "" },
  ];
  const agents = [
    { id: "ag_1", name: "Radix", gender: "male", voice: "it_male", createdAt: "2026-01-01T00:00:00Z" },
    { id: "ag_2", name: "Buzz", gender: "male", voice: "", createdAt: "2026-01-02T00:00:00Z" },
    { id: "ag_3", name: "Fab", gender: "male", voice: "", createdAt: "2026-01-03T00:00:00Z" },
    { id: "ag_4", name: "Ada", gender: "female", voice: "", createdAt: "2026-01-04T00:00:00Z" },
    { id: "ag_5", name: "Dobi", gender: "female", voice: "", createdAt: "2026-01-05T00:00:00Z" },
    { id: "ag_6", name: "Custom", gender: "male", voice: "casual_male", createdAt: "2026-01-06T00:00:00Z" },
  ];
  // With a single native Italian voice per gender, every automatic Italian agent stays native
  assert.equal(localVoiceFor(agents[0], agents, catalog, "it"), "it_male");
  assert.equal(localVoiceFor(agents[1], agents, catalog, "it"), "it_male");
  assert.equal(localVoiceFor(agents[2], agents, catalog, "it"), "it_male");
  assert.equal(localVoiceFor(agents[3], agents, catalog, "it"), "it_female");
  assert.equal(localVoiceFor(agents[4], agents, catalog, "it"), "it_female");
  // Explicit user-chosen voice is always respected
  assert.equal(localVoiceFor(agents[5], agents, catalog, "it"), "casual_male");

  // When multiple native voices exist, they are distributed without duplicates first
  const twoNative = [...catalog, { id: "it_male_2", name: "Luca", gender: "male", languages: ["it"], description: "" }];
  assert.equal(localVoiceFor(agents[1], agents, twoNative, "it"), "it_male_2");

  // When no native prefix exists (e.g. English), only language-compatible voices are picked
  const enAgents = [
    { id: "en_1", name: "A", gender: "male", voice: "", createdAt: "2026-01-01T00:00:00Z" },
    { id: "en_2", name: "B", gender: "male", voice: "", createdAt: "2026-01-02T00:00:00Z" },
  ];
  const enCatalog = [
    { id: "casual_male", name: "Casual Male", gender: "male", languages: ["en", "it"], description: "" },
    { id: "pt_male", name: "Tiago", gender: "male", languages: ["pt", "es"], description: "" },
  ];
  assert.equal(localVoiceFor(enAgents[0], enAgents, enCatalog, "en"), "casual_male");
  assert.equal(localVoiceFor(enAgents[1], enAgents, enCatalog, "en"), "casual_male");
});

test("VoiceCalls runs live calls and voice messages on LocalVoice without Fish/Soniox keys, uses effort=none on custom models, and enforces strict zero-cost fallback policy", async () => {
  const gw = await makeFakeGateway({ token: "tok-live" });
  const { store, cleanup } = makeTempStore();
  try {
    const lv = new LocalVoice({ store, sealKey: "seal-live" });
    lv.save({ enabled: true, url: gw.url, apiKey: "tok-live", fallback: false });
    store.updateSettings({ voiceModel: "custom/ep_0123456789ab/Muse-Glimmer-1.5-30B-QAD-INT4-MLX-4bit" });
    const agent = store.createAgent({ name: "Radix", gender: "male", role: "Custode", model: "ollama/deepseek-v4.1-flash" });

    const llmCalls = [];
    const llm = {
      isAgentic: () => false,
      async chat(options) {
        llmCalls.push(options);
        return { text: "Tutto pronto sul Mac mini a costo zero." };
      },
    };
    const fakeFish = { enabled: false, calls: 0, transcribe: async () => { fakeFish.calls += 1; return { text: "fish", language: "it" }; } };
    const fakeVoice = { enabled: false };

    class FakeLink extends EventEmitter {
      constructor({ client }) {
        super();
        this.client = client;
        this.played = [];
      }
      async open() {}
      speak() {
        const chunks = [];
        let finish;
        const done = new Promise((r) => { finish = r; });
        return {
          write: (pcm) => chunks.push(pcm),
          end: () => { this.played.push(Buffer.concat(chunks)); finish("played"); },
          stop: () => finish("stopped"),
          done,
        };
      }
      close() {}
    }

    const client = {
      user: { id: "bot-radix" },
      channelInfo: () => ({ id: "vc-1", type: 2, guildId: "g-1", name: "Cora voice" }),
      voiceMembers: () => [{ userId: "seb-1", name: "Seb" }],
    };
    let createdLink = null;
    const calls = new VoiceCalls({
      store,
      bots: { client: () => client },
      llm,
      fish: fakeFish,
      voice: fakeVoice,
      localVoice: lv,
      makeLink: (opts) => { createdLink = new FakeLink(opts); return createdLink; },
    });

    assert.equal(calls.enabled, true);
    assert.equal(calls.speaks, true);
    assert.equal(calls.speechProvider, "local");
    assert.equal(calls.sttProvider, "local");
    assert.equal(calls.voiceModel(agent), "custom/ep_0123456789ab/Muse-Glimmer-1.5-30B-QAD-INT4-MLX-4bit");
    assert.equal(calls.voiceEffort(calls.voiceModel(agent)), "none");
    assert.equal(calls.voiceEffort("ollama/deepseek-v4.1-flash"), "low");

    // Async voice message transcribe + speech through local gateway
    const heard = await calls.transcribe(Buffer.from("OggS-test"), { filename: "msg.ogg", languages: ["it"] });
    assert.equal(heard.text, "Ciao dal microfono locale.");
    const pcm = await calls.speech(agent, "Ciao Seb!", "it");
    assert.equal(pcm.length, 960);

    // Live call join + turn with local STT, custom LLM effort=none, and local TTS
    await calls.join(agent, { channelId: "vc-1", requesterId: "seb-1" });
    const loudPcm = Buffer.alloc(1920);
    for (let i = 0; i < loudPcm.length; i += 2) loudPcm.writeInt16LE(12000, i);
    createdLink.emit("audio", "seb-1", loudPcm);
    await new Promise((r) => setTimeout(r, 40));
    const callObj = calls.calls.get("vc-1");
    const speaker = callObj.speakers.get("seb-1");
    assert.ok(speaker);
    await speaker.stt.ready;
    speaker.stt.finalize();

    // Wait for LLM + TTS playback to complete
    const deadline = Date.now() + 3000;
    while (!createdLink.played.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.equal(createdLink.played.length, 1);
    assert.equal(createdLink.played[0].length, 960);
    assert.equal(llmCalls.length, 1);
    assert.equal(llmCalls[0].effort, "none");
    assert.equal(gw.calls.sttWs, 1);
    assert.equal(gw.calls.ttsWs, 2);

    await calls.leave(agent);
    calls.stop();
  } finally {
    cleanup();
    await gw.close();
  }
});

test("VoiceCalls strict local-only refuses fallback when fallback=false and falls back only when fallback=true", async () => {
  const broken = await makeFakeGateway({ token: "tok", failHttp: true });
  const { store, cleanup } = makeTempStore();
  try {
    const lv = new LocalVoice({ store, sealKey: "seal-fb" });
    lv.save({ enabled: true, url: broken.url, apiKey: "tok", fallback: false });
    const fakeFish = { enabled: true, calls: 0, async transcribe() { this.calls += 1; return { text: "from-fish", language: "it" }; } };
    const calls = new VoiceCalls({ store, bots: {}, llm: {}, fish: fakeFish, voice: { enabled: false }, localVoice: lv });

    // Strict zero-cost: must fail without touching Fish
    await assert.rejects(() => calls.transcribe(Buffer.from("abc"), { filename: "a.ogg" }), /503/);
    assert.equal(fakeFish.calls, 0);

    // Explicit fallback enabled: falls back to Fish
    lv.save({ fallback: true });
    const res = await calls.transcribe(Buffer.from("abc"), { filename: "a.ogg" });
    assert.equal(res.text, "from-fish");
    assert.equal(fakeFish.calls, 1);
    calls.stop();
  } finally {
    cleanup();
    await broken.close();
  }
});

test("Cora Web API configures, probes, persists, lists voices, and previews MP3 over LocalVoice without Fish/Soniox keys", async (t) => {
  const gw = await makeFakeGateway({ token: "web-secret-99" });
  t.after(() => gw.close());
  const app = startCora({
    home: tempHome(),
    host: "127.0.0.1",
    port: 0,
    insecureCookies: true,
    adminPassword: "fixture-password",
    sessionKey: "local-voice-web-session",
    discordToken: "",
    telegramToken: "",
    ollamaKey: "",
    orcaKey: "",
    sonioxKey: "",
    fishKey: "",
    cloudUrl: "",
    cloudKey: "",
    cloudSpace: "",
    claudeBin: "/missing/claude",
    codexBin: "/missing/codex",
    hermesBin: "/missing/hermes",
    botTokenFor: () => "",
    docker: fakeDocker().path,
    startBoxes: false,
    schedulerTickMs: 3600000,
    ownerInstructions: "/missing/instructions",
    sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(() => app.stop());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Cora": "1" },
    body: JSON.stringify({ password: "fixture-password" }),
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const req = async (path, { method = "GET", body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const ct = res.headers.get("content-type") || "";
    return { status: res.status, ct, data: ct.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };

  // Initially no voice provider configured
  assert.equal((await req("/api/voices")).data.configured, false);
  assert.equal((await req("/api/state")).data.localVoice.active, false);

  // Probe with bad token returns ok:false status:401
  const badProbe = await req("/api/voice/local/probe", { method: "POST", body: { url: gw.url, apiKey: "wrong" } });
  assert.equal(badProbe.status, 200);
  assert.equal(badProbe.data.ok, false);
  assert.equal(badProbe.data.status, 401);

  // Save + enable local voice with voiceModel and voiceEffort
  const saved = await req("/api/voice/local", {
    method: "PUT",
    body: { enabled: true, url: gw.url, apiKey: "web-secret-99", fallback: false, voiceEffort: "none" },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.localVoice.active, true);
  assert.equal(saved.data.localVoice.hasKey, true);
  assert.equal(saved.data.settings.voiceEffort, "none");

  // Probe using stored encrypted token
  const okProbe = await req("/api/voice/local/probe", { method: "POST", body: {} });
  assert.equal(okProbe.status, 200);
  assert.equal(okProbe.data.ok, true);
  assert.equal(okProbe.data.voicesCount, 3);

  // /api/voices now lists local voices, and /api/voices/preview returns MP3
  const voices = await req("/api/voices");
  assert.equal(voices.status, 200);
  assert.equal(voices.data.configured, true);
  assert.equal(voices.data.provider, "local");
  assert.deepEqual(voices.data.voices.map((v) => v.id), ["it_male", "casual_male", "it_female"]);

  const preview = await req("/api/voices/preview", { method: "POST", body: { voice: "it_male", language: "it" } });
  assert.equal(preview.status, 200);
  assert.ok(preview.ct.includes("audio/mpeg"));
  assert.ok(preview.data.length > 200);

  const htmlRes = await fetch(`${base}/`, { headers: { Cookie: cookie } });
  assert.match(htmlRes.headers.get("content-security-policy") || "", /media-src 'self' blob:/);
});

test("VoiceCalls Automatico uses each agent's own model, fast-paths CLI-wrapped custom endpoints, and resolves subscriptions/credentials per provider", async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const subGemini = store.updateSubscription(store.createSubscription({ provider: "gemini", label: "Gemini" }).id, { status: "ready" });
    const subClaude = store.updateSubscription(store.createSubscription({ provider: "claude", label: "Claude" }).id, { status: "ready" });
    const subCodex = store.updateSubscription(store.createSubscription({ provider: "codex", label: "Codex" }).id, { status: "ready" });
    store.saveCredential({ id: "key_aaaaaaaaaaaa", provider: "martllm", label: "MartLLM", sealed: { iv: "a", tag: "b", data: "c" } });

    // Even when defaultModel is non-agentic (ollama), Automatico keeps every agent on its own brain
    store.updateSettings({
      defaultModel: "ollama/qwen3:8b",
      defaultSubscriptionId: "",
      voiceModel: "",
      voiceEffort: "",
    });

    const radix = store.createAgent({ name: "Radix", gender: "male", role: "Custode", model: "gemini/gemini-4-neon", subscriptionId: subGemini.id });
    const buzz = store.createAgent({ name: "Buzz", gender: "male", role: "Custode", model: "claude/claude-opus-5-6", subscriptionId: subClaude.id });
    const locki = store.createAgent({ name: "Locki", gender: "male", role: "Custode", model: "pi/custom/ep_5f28d61f2482/seudonym/Muse-Glimmer-1.5-30B-QAD-INT4-MLX-4bit" });
    const dora = store.createAgent({ name: "Dora", gender: "female", role: "Custode", model: "" });

    const runCalls = [];
    const chatCalls = [];
    const llm = {
      isAgentic: (model) => /^(claude|codex|gemini|grok|muse|kimi|qwen|mistral|hermes|deepseek|pi)\//.test(String(model || "")),
      async runAgent(opts) { runCalls.push(opts); return { text: "ok-cli" }; },
      async chat(opts) { chatCalls.push(opts); return { text: "ok-http" }; },
    };
    const calls = new VoiceCalls({ store, bots: { client: () => null }, llm, fish: { enabled: false }, voice: { enabled: false } });

    // 1. Automatico: Radix uses Gemini + its own sub; Buzz uses Claude + its own sub
    assert.equal(calls.voiceModel(radix), "gemini/gemini-4-neon");
    assert.equal(calls.voiceEffort("gemini/gemini-4-neon"), "low");
    await calls.think(radix, { system: "sys", prompt: "ciao" }, new AbortController().signal);
    assert.equal(runCalls.at(-1).model, "gemini/gemini-4-neon");
    assert.equal(runCalls.at(-1).subscriptionId, subGemini.id);
    assert.equal(runCalls.at(-1).effort, "low");

    assert.equal(calls.voiceModel(buzz), "claude/claude-opus-5-6");
    await calls.think(buzz, { system: "sys", prompt: "ciao" }, new AbortController().signal);
    assert.equal(runCalls.at(-1).model, "claude/claude-opus-5-6");
    assert.equal(runCalls.at(-1).subscriptionId, subClaude.id);
    assert.equal(runCalls.at(-1).effort, "low");

    // 2. Locki (pi/custom/ep_...): fast-paths to direct HTTP custom/ep_... with effort=none
    assert.equal(calls.voiceModel(locki), "pi/custom/ep_5f28d61f2482/seudonym/Muse-Glimmer-1.5-30B-QAD-INT4-MLX-4bit");
    assert.equal(calls.voiceEffort(locki.model), "none");
    await calls.think(locki, { system: "sys", prompt: "ciao" }, new AbortController().signal);
    assert.equal(chatCalls.at(-1).model, "custom/ep_5f28d61f2482/seudonym/Muse-Glimmer-1.5-30B-QAD-INT4-MLX-4bit");
    assert.equal(chatCalls.at(-1).effort, "none");

    // 3. Agent without own model inherits defaultModel + defaultSubscriptionId
    store.updateSettings({ defaultModel: "codex/gpt-6.2-sol", defaultSubscriptionId: subCodex.id });
    await calls.think(dora, { system: "sys", prompt: "ciao" }, new AbortController().signal);
    assert.equal(runCalls.at(-1).model, "codex/gpt-6.2-sol");
    assert.equal(runCalls.at(-1).subscriptionId, subCodex.id);

    // 4. Global CLI voiceModel override: Buzz (Claude) NEVER passes its Claude sub to Gemini; uses voiceSubscriptionId
    store.updateSettings({ voiceModel: "gemini/gemini-4-hydrogen", voiceSubscriptionId: subGemini.id });
    await calls.think(buzz, { system: "sys", prompt: "ciao" }, new AbortController().signal);
    assert.equal(runCalls.at(-1).model, "gemini/gemini-4-hydrogen");
    assert.equal(runCalls.at(-1).subscriptionId, subGemini.id);

    // 5. Global CLI voiceModel without voiceSubscriptionId: never leaks Buzz's Claude sub to Gemini
    store.updateSettings({ voiceModel: "gemini/gemini-4-hydrogen", voiceSubscriptionId: "" });
    await calls.think(buzz, { system: "sys", prompt: "ciao" }, new AbortController().signal);
    assert.equal(runCalls.at(-1).model, "gemini/gemini-4-hydrogen");
    assert.equal(runCalls.at(-1).subscriptionId, undefined);
    // While Radix (already on Gemini) can still reuse its compatible ready Gemini sub
    await calls.think(radix, { system: "sys", prompt: "ciao" }, new AbortController().signal);
    assert.equal(runCalls.at(-1).subscriptionId, subGemini.id);
    calls.stop();
  } finally {
    cleanup();
  }
});

test("PUT /api/voice/local validates voiceSubscriptionId and clears it when switching back to Automatico", async (t) => {
  const gw = await makeFakeGateway({ token: "tok-sub" });
  t.after(() => gw.close());
  const app = startCora({
    home: tempHome(),
    host: "127.0.0.1",
    port: 0,
    insecureCookies: true,
    adminPassword: "pw",
    sessionKey: "sk-sub",
    discordToken: "",
    telegramToken: "",
    ollamaKey: "",
    orcaKey: "",
    sonioxKey: "",
    fishKey: "",
    cloudUrl: "",
    cloudKey: "",
    cloudSpace: "",
    ownerMemory: true,
    claudeBin: "/missing/claude",
    codexBin: "/missing/codex",
    hermesBin: "/missing/hermes",
    botTokenFor: () => "",
    docker: fakeDocker().path,
    startBoxes: false,
    schedulerTickMs: 3600000,
    ownerInstructions: "/missing/instructions",
    sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(() => app.stop());
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const subGemini = app.store.updateSubscription(app.store.createSubscription({ provider: "gemini", label: "Gemini" }).id, { status: "ready" });
  const subClaude = app.store.updateSubscription(app.store.createSubscription({ provider: "claude", label: "Claude" }).id, { status: "ready" });

  const login = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Cora": "1" },
    body: JSON.stringify({ password: "pw" }),
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const putLocal = async (body) => {
    const res = await fetch(`${base}/api/voice/local`, {
      method: "PUT",
      headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };

  // Mismatched provider subscription is rejected
  const bad = await putLocal({
    enabled: true, url: gw.url, apiKey: "tok-sub", fallback: false,
    voiceModel: "gemini/gemini-4-hydrogen", voiceSubscriptionId: subClaude.id, voiceEffort: "",
  });
  assert.equal(bad.status, 400);

  // Matching provider subscription succeeds
  const ok = await putLocal({
    enabled: true, url: gw.url, apiKey: "tok-sub", fallback: false,
    voiceModel: "gemini/gemini-4-hydrogen", voiceSubscriptionId: subGemini.id, voiceEffort: "",
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.settings.voiceModel, "gemini/gemini-4-hydrogen");
  assert.equal(ok.data.settings.voiceSubscriptionId, subGemini.id);

  // Deleting subscription clears settings.voiceSubscriptionId
  app.store.deleteSubscription(subGemini.id);
  assert.equal(app.store.settings.voiceSubscriptionId, "");

  // Switching back to Automatico clears voiceModel and voiceSubscriptionId
  const auto = await putLocal({
    enabled: true, url: gw.url, fallback: false,
    voiceModel: "", voiceSubscriptionId: "", voiceEffort: "",
  });
  assert.equal(auto.status, 200);
  assert.equal(auto.data.settings.voiceModel, "");
  assert.equal(auto.data.settings.voiceSubscriptionId, "");
});
