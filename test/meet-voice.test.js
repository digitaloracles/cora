import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  MeetVoiceLink,
  detectMeetMediaMime,
  encodeFrame,
  createFrameParser,
  FRAME_AUDIO_IN,
  FRAME_EVENT,
  FRAME_AUDIO_OUT,
  FRAME_AUDIO_END,
  FRAME_AUDIO_STOP,
  FRAME_CONTROL,
} from "../src/meet-voice.js";
import { mergeSpokenTurns } from "../src/meet.js";
import { VoiceCalls } from "../src/voice-calls.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";
import { privateRoom } from "../src/rooms.js";
import { drawAvatar } from "../src/avatar.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, timeout = 3000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${what}`);
    await wait(10);
  }
}

function pcmFrame(amplitude, samples = 960) {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) buf.writeInt16LE(i % 2 ? amplitude : -amplitude, i * 2);
  return buf;
}

function fakeBridgePair() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = new EventEmitter();
  const received = [];
  const parse = createFrameParser((type, payload) => received.push({ type, payload }));
  stdin.on("data", parse);
  let closed = false;
  const bridge = {
    stdin, stdout, stderr, child,
    close() {
      if (closed) return;
      closed = true;
      stdin.end();
      stdout.end();
      child.emit("close", 0);
    },
  };
  return {
    bridge,
    received,
    sendIn(type, payload) { stdout.write(encodeFrame(type, payload)); },
  };
}

class FakeStt extends EventEmitter {
  constructor() {
    super();
    this.audio = [];
    this.ready = Promise.resolve(this);
  }
  sendAudio(pcm) { this.audio.push(pcm.length); }
  setAgentSpeaking() {}
  addContext() {}
  finalize() {}
  end() { return Promise.resolve(); }
  abort() {}
}

class FakeTts extends EventEmitter {
  constructor() {
    super();
    this.text = "";
    this.ready = Promise.resolve(this);
  }
  sendText(t) { this.text += t; }
  flush() {}
  async end() {
    this.emit("audio", pcmFrame(3000, 480));
  }
  abort() {}
}

test("detectMeetMediaMime validates PNG, JPEG, WebP, MP4 and WebM by magic bytes and rejects SVG/HTML", () => {
  const png = drawAvatar({ seed: "meet", color: "#264cd6", size: 64 });
  assert.equal(detectMeetMediaMime(png), "image/png");
  assert.equal(detectMeetMediaMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), "image/jpeg");
  assert.equal(detectMeetMediaMime(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(4)])), "image/webp");
  assert.equal(detectMeetMediaMime(Buffer.concat([Buffer.alloc(4), Buffer.from("ftypisom"), Buffer.alloc(8)])), "video/mp4");
  assert.equal(detectMeetMediaMime(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0, 0, 0])), "video/webm");
  assert.equal(detectMeetMediaMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), "");
  assert.equal(detectMeetMediaMime(Buffer.from("<html><body>nope</body></html>")), "");
  assert.equal(detectMeetMediaMime(Buffer.from("short")), "");
});

test("MeetVoiceLink handles VAD silence gating, caption speaker resolution, playback framing and hot controls", async () => {
  const pair = fakeBridgePair();
  let clock = 10000;
  const link = new MeetVoiceLink({
    boxes: { meetBridge: () => pair.bridge },
    seatId: "meet_1", sessionId: "ms_001122334455", agentId: "ag_radix",
    selfName: "Cora Team", language: "it", now: () => clock,
  });
  await link.open();

  const heard = [];
  let quietCount = 0;
  link.on("audio", (id, pcm) => heard.push({ id, bytes: pcm.length }));
  link.on("quiet", () => { quietCount += 1; });

  // Pure silence does not trigger audio events
  pair.sendIn(FRAME_AUDIO_IN, pcmFrame(0));
  await wait(15);
  assert.equal(heard.length, 0);

  // Voiced audio opens stream, trailing quiet closes after 1000ms
  pair.sendIn(FRAME_AUDIO_IN, pcmFrame(2000));
  clock += 300;
  pair.sendIn(FRAME_AUDIO_IN, pcmFrame(0));
  clock += 900;
  pair.sendIn(FRAME_AUDIO_IN, pcmFrame(0));
  await wait(20);
  assert.equal(heard.length, 2);
  assert.equal(quietCount, 1);

  // Caption updates speaker name, ignoring self display name and "You"
  pair.sendIn(FRAME_EVENT, { type: "state", names: ["Cora Team", "Sebastiano"], micOn: true, camOn: true });
  pair.sendIn(FRAME_EVENT, { type: "caption", block: 1, at: 1, speaker: "Cora Team", text: "Ciao" });
  pair.sendIn(FRAME_EVENT, { type: "caption", block: 2, at: 2, speaker: "You", text: "Ciao" });
  await wait(15);
  assert.equal(link.speakerName(), "Sebastiano");

  pair.sendIn(FRAME_EVENT, { type: "caption", block: 3, at: 3, speaker: "Giovanni", text: "Controlla" });
  await wait(15);
  assert.equal(link.speakerName(), "Giovanni");

  // Playback sends AUDIO_OUT + AUDIO_END and settles on playback_done
  const speech = link.speak();
  speech.write(pcmFrame(1500, 240));
  speech.end();
  await until(() => pair.received.some((f) => f.type === FRAME_AUDIO_END), "audio end frame");
  const outFrame = pair.received.find((f) => f.type === FRAME_AUDIO_OUT);
  const endMsg = JSON.parse(pair.received.find((f) => f.type === FRAME_AUDIO_END).payload.toString("utf8"));
  assert.equal(outFrame.payload.readUInt32BE(0), endMsg.id);
  pair.sendIn(FRAME_EVENT, { type: "playback_done", id: endMsg.id, how: "played" });
  assert.equal(await speech.done, "played");

  // Stop sends AUDIO_STOP immediately
  const s2 = link.speak();
  s2.write(pcmFrame(1500, 240));
  s2.stop();
  assert.equal(await s2.done, "stopped");
  await until(() => pair.received.some((f) => f.type === FRAME_AUDIO_STOP), "audio stop frame");

  // Hot controls and deduplicated visual state
  link.setVisualState("speaking");
  link.setVisualState("speaking");
  link.setVideo({ mode: "avatar", fit: "cover" });
  link.setMic(false);
  await until(() => pair.received.filter((f) => f.type === FRAME_CONTROL).length === 3, "control frames");
  const controls = pair.received.filter((f) => f.type === FRAME_CONTROL).map((f) => JSON.parse(f.payload.toString("utf8")));
  assert.deepEqual(controls.map((c) => c.type), ["visual_state", "video", "mic"]);
  assert.equal(controls[2].enabled, false);
  link.close();
});

test("VoiceCalls Meet enforces per-meeting work toggle + speaker allowlist, respects group PASS, and announces completed work", async () => {
  const pair = fakeBridgePair();
  const link = new MeetVoiceLink({
    boxes: { meetBridge: () => pair.bridge },
    seatId: "meet_1", sessionId: "ms_aabbccddeeff", agentId: "ag_radix",
    selfName: "Cora Team", language: "it",
  });
  const stts = [];
  const ttsList = [];
  const dispatched = [];
  const spokenRecords = [];
  const visualStates = [];
  let leftRequested = false;
  let nextReply = "Ci lavoro.\nLAVORO: controlla lo stato di Refracto";

  const radix = { id: "ag_radix", name: "Radix", gender: "male", model: "ollama/fast", personality: "Custode." };
  const calls = new VoiceCalls({
    store: { agents: () => [radix], settings: { language: "it" } },
    bots: null,
    llm: {
      isAgentic: () => false,
      chat: async ({ messages }) => {
        if (messages[0].content.includes("Summarize the completed task")) return { text: "Controllo completato: Refracto è tutto verde." };
        return { text: nextReply };
      },
    },
    fish: { enabled: true, openStt: () => { const s = new FakeStt(); stts.push(s); return s; }, openTts: () => { const t = new FakeTts(); ttsList.push(t); return t; } },
    dispatch: async (work) => { dispatched.push(work); },
  });

  await calls.joinMeet(radix, {
    sessionId: "ms_aabbccddeeff", link, name: "https://meet.google.com/abc-defg-hij",
    origin: privateRoom(radix.id), work: false, allowedSpeakers: ["Sebastiano"],
    workAuthor: { userId: "u-owner", name: "Sebastiano", isOwner: true },
    onVisualState: (st) => visualStates.push(st),
    onSpoken: (turn) => spokenRecords.push(turn),
    onLeaveRequest: () => { leftRequested = true; },
  });

  // Auto-finish playback frames as played
  pair.bridge.stdin.on("data", createFrameParser((type, payload) => {
    if (type === FRAME_AUDIO_END) {
      const { id } = JSON.parse(payload.toString("utf8"));
      pair.sendIn(FRAME_EVENT, { type: "playback_done", id, how: "played" });
    }
  }));

  // 1. With work=false, LAVORO: must be blocked even from Sebastiano
  pair.sendIn(FRAME_EVENT, { type: "state", names: ["Cora Team", "Sebastiano"] });
  pair.sendIn(FRAME_EVENT, { type: "caption", block: 1, at: 1, speaker: "Sebastiano", text: "Controlla Refracto" });
  pair.sendIn(FRAME_AUDIO_IN, pcmFrame(2500));
  await until(() => stts.length === 1, "STT opened");
  stts[0].emit("committed", { text: "Controlla Refracto" });
  await until(() => spokenRecords.length === 1, "first reply spoken");
  assert.equal(dispatched.length, 0, "work=false must never dispatch LAVORO:");

  // 2. Turn work=true, but External Guest is NOT in allowedSpeakers -> still blocked
  calls.updateMeet("ms_aabbccddeeff", { work: true });
  pair.sendIn(FRAME_EVENT, { type: "caption", block: 2, at: 5, speaker: "External Guest", text: "Radix controlla il server" });
  stts[0].emit("committed", { text: "Radix controlla il server" });
  await until(() => spokenRecords.length === 2, "second reply spoken");
  assert.equal(dispatched.length, 0, "unauthorized speaker must not dispatch LAVORO:");

  // 3. Authorized speaker Sebastiano triggers LAVORO: -> dispatched with ownerAuthorized=true and announce=true
  pair.sendIn(FRAME_EVENT, { type: "caption", block: 3, at: 8, speaker: "Sebastiano", text: "Radix controlla Refracto" });
  stts[0].emit("committed", { text: "Radix controlla Refracto" });
  await until(() => dispatched.length === 1, "authorized work dispatched");
  assert.equal(dispatched[0].platform, "meet");
  assert.equal(dispatched[0].announce, true);
  assert.equal(dispatched[0].ownerAuthorized, true);
  assert.equal(dispatched[0].speakerName, "Sebastiano");
  await until(() => spokenRecords.length === 3, "ack spoken");

  // 4. Work completion announces a brief spoken update back in Meet
  await calls.workCompleted({
    callChannelId: "meet:ms_aabbccddeeff",
    agentId: radix.id,
    workId: dispatched[0].workId,
    task: dispatched[0].task,
    summary: "Tutti i servizi di Refracto sono online con 0 errori nelle ultime 24 ore, cluster e briefing regolari e nessun anomalia sui container in produzione.",
  });
  await until(() => spokenRecords.length === 4, "work completion announced aloud");
  assert.match(spokenRecords[3].text, /Refracto/);

  // 5. Group Meet (>1 human, agent not named): PASS stays silent without insisting
  pair.sendIn(FRAME_EVENT, { type: "state", names: ["Cora Team", "Sebastiano", "Giovanni"] });
  pair.sendIn(FRAME_EVENT, { type: "caption", block: 4, at: 12, speaker: "Giovanni", text: "Passiamo alla slide 3" });
  nextReply = "PASS";
  stts[0].emit("committed", { text: "Passiamo alla slide 3" });
  await wait(80);
  assert.equal(spokenRecords.length, 4, "agent stays quiet on group chatter when it replies PASS");

  // 6. Voice exit ("ESCI") triggers Meet onLeaveRequest
  nextReply = "Ciao a tutti.\nESCI";
  pair.sendIn(FRAME_EVENT, { type: "caption", block: 5, at: 15, speaker: "Sebastiano", text: "Radix puoi uscire" });
  stts[0].emit("committed", { text: "Radix puoi uscire" });
  await until(() => leftRequested, "onLeaveRequest triggered");
  assert.ok(visualStates.includes("speaking"));
  assert.ok(visualStates.includes("working"));
  calls.leaveMeet("ms_aabbccddeeff", radix.id, { closeLink: true });
});

test("Meet API: custom media upload/range/delete, live controls, orchestrator.fromCall web room, and merged spoken transcript", async (t) => {
  const f = await knowledgeWorld();
  t.after(f.close);
  const { meet, boxes, store, artifacts, orchestrator, googleConnector } = f.app;
  const voiceCalls = meet.voiceCalls;
  meet.stopCalendar();

  // Enable fake Fish STT/TTS on voiceCalls so live voice can be enabled
  const stts = [];
  voiceCalls.fish = { enabled: true, openStt: () => { const s = new FakeStt(); stts.push(s); return s; }, openTts: () => new FakeTts() };

  const agent = store.createAgent({ name: "Radix", brainOwnerId: f.alice.user.id, tools: true, enabled: true, model: "ollama/test-model" });
  const target = artifacts.createFolder({ path: "meetings/qa", createdBy: { kind: "user", id: f.alice.user.id } });
  store.setValue(googleConnector.meetIdentityKey(f.alice.user.id), { email: "shared@gmail.com", name: "Cora Team", subject: "qa" });

  const base = `/api/agents/${agent.id}/meet`;
  assert.equal((await f.request(f.alice, base, { method: "PUT", body: { enabled: true } })).status, 200);

  // Reject custom mode before uploading media
  assert.equal((await f.request(f.alice, base, { method: "PUT", body: { video: { mode: "custom" } } })).status, 400);

  // Reject SVG upload by magic bytes
  const svgRes = await f.request(f.alice, `${base}/media`, {
    method: "PUT",
    body: { data: Buffer.from("<svg></svg>").toString("base64"), filename: "evil.svg" },
  });
  assert.equal(svgRes.status, 400);

  // Upload valid PNG media and verify GET + Range 206
  const png = drawAvatar({ seed: "custom-meet", color: "#264cd6", size: 128 });
  const up = await f.request(f.alice, `${base}/media`, {
    method: "PUT",
    body: { data: png.toString("base64"), filename: "slide.png" },
  });
  assert.equal(up.status, 200);
  assert.equal(up.data.media.mime, "image/png");
  assert.equal(up.data.media.kind, "image");

  const fullMedia = await fetch(f.base + up.data.media.url, { headers: f.alice.headers });
  assert.equal(fullMedia.status, 200);
  assert.equal(fullMedia.headers.get("x-content-type-options"), "nosniff");
  assert.equal(Buffer.from(await fullMedia.arrayBuffer()).length, png.length);

  const bobMedia = await fetch(f.base + up.data.media.url, { headers: f.bob.headers });
  assert.equal(bobMedia.status, 403);

  const partialMedia = await fetch(f.base + up.data.media.url, { headers: { ...f.alice.headers, Range: "bytes=0-15" } });
  assert.equal(partialMedia.status, 206);
  assert.equal(Buffer.from(await partialMedia.arrayBuffer()).length, 16);

  // Set default video rings + live voice
  const cfgRes = await f.request(f.alice, base, { method: "PUT", body: { speak: true, work: true, allowedSpeakers: ["Sebastiano"], video: { mode: "rings", fit: "cover" } } });
  assert.equal(cfgRes.status, 200);
  assert.equal(cfgRes.data.speak, true);
  assert.equal(cfgRes.data.work, true);
  assert.deepEqual(cfgRes.data.allowedSpeakers, ["Sebastiano"]);
  assert.equal(cfgRes.data.video.mode, "rings");

  // Mock desktop container hooks
  const pushedMedia = [];
  const pair = fakeBridgePair();
  let startSettings = null;
  let state = { phase: "starting", alive: true };
  let transcriptBytes = null;
  boxes.ensure = async () => {};
  boxes.meetWriteMedia = async (_seat, _sid, kind, mime, bytes) => { pushedMedia.push({ kind, mime, bytes: bytes.length }); return { bytes: bytes.length }; };
  boxes.meetBridge = () => pair.bridge;
  boxes.meet = async (_seat, [cmd, , payload]) => {
    if (cmd === "account") return { email: "shared@gmail.com", name: "Cora Team" };
    if (cmd === "start") { startSettings = JSON.parse(Buffer.from(payload, "base64").toString("utf8")); return { started: true }; }
    if (cmd === "state") return state;
    if (cmd === "captions") return { captions: [{ at: 2, speaker: "Sebastiano", text: "Come sta il sistema?", block: 1 }] };
    return {};
  };
  boxes.writeFile = async (_agent, _path, bytes) => { transcriptBytes = bytes; };
  boxes.artifactManifest = async () => ({ root: "call", files: [{ path: "transcript.md", size: transcriptBytes.length, sha256: createHash("sha256").update(transcriptBytes).digest("hex") }], refused: [], skipped: [] });
  boxes.artifactSend = async (_agent, _root, _files, open) => { const w = open(0); w.write(transcriptBytes); w.end(); };

  const joined = await f.request(f.alice, `${base}/join`, {
    method: "POST",
    body: { link: "https://meet.google.com/abc-defg-hij", folder: target.path, speak: true, work: false, video: { mode: "rings", fit: "cover" }, live: true },
  });
  assert.equal(joined.status, 200);
  assert.equal(startSettings.live, true);
  assert.equal(startSettings.speak, true);
  assert.equal(startSettings.video.mode, "rings");
  assert.ok(pushedMedia.some((m) => m.kind === "avatar"));
  assert.ok(pushedMedia.some((m) => m.kind === "custom"));

  // Poll transitions to joined and attaches live bridge
  const joinedAt = Date.now();
  state = { phase: "joined", alive: true, joinedAt, recordingAt: joinedAt, people: 2, names: ["Cora Team", "Sebastiano"], micOn: true, camOn: true };
  await meet.poll();
  assert.ok(meet.links.size === 1, "live bridge attached on join");

  // Even if join started with work=false, initial authority is always human
  assert.equal(joined.data.active.workAuthority, "human");

  // Agent meet_control (without ownerPanel) turning work=true keeps authority at human
  const viaAgent = await meet.updateLive(agent, { work: true, allowedSpeakers: ["Sebastiano"] }, { id: f.alice.user.id, name: "Alice" });
  assert.equal(viaAgent.active.work, true);
  assert.equal(viaAgent.active.workAuthority, "human");

  // Hot-update camera to custom (contain) and turn work=true mid-call from owner's browser panel -> owner authority
  const hot = await f.request(f.alice, `${base}/live`, {
    method: "PATCH",
    body: { work: true, allowedSpeakers: ["Sebastiano"], video: { mode: "custom", fit: "contain" } },
  });
  assert.equal(hot.status, 200);
  assert.equal(hot.data.active.work, true);
  assert.equal(hot.data.active.workAuthority, "owner");
  assert.equal(hot.data.active.video.mode, "custom");
  assert.equal(hot.data.active.video.fit, "contain");
  await until(() => pair.received.some((f) => f.type === FRAME_CONTROL && JSON.parse(f.payload.toString("utf8")).mode === "custom"), "hot video control");

  // Verify orchestrator.fromCall supports Meet privateRoom target
  const fromTarget = await orchestrator.fromCall({
    agent, channelId: privateRoom(agent.id), callChannelId: `meet:${hot.data.active.id}`,
    speakerId: f.alice.user.id, speakerName: "Sebastiano", said: "Controlla lo stato", task: "Controlla lo stato del server",
    callName: "https://meet.google.com/abc-defg-hij", platform: "meet", announce: true, workId: "w_1", ownerAuthorized: true,
  });
  assert.equal(fromTarget, privateRoom(agent.id));
  const privMsg = orchestrator.state(privateRoom(agent.id)).history.find((item) => item.id?.startsWith("call_"));
  assert.equal(privMsg.kind, "owner");
  assert.equal(privMsg.callWork.workId, "w_1");

  // Record an agent spoken turn and end the call: verify merged chronological transcript
  meet.recordSpoken(agent.id, hot.data.active.id, { at: joinedAt + 6000, name: "Radix", text: "Tutto verde in produzione." });
  state = { ...state, phase: "ended", endedAt: joinedAt + 15000, reason: "stopped", audioBytes: 12000 };
  await meet.poll();
  assert.equal(meet.links.size, 0, "live bridge detached on finish");
  const md = transcriptBytes.toString("utf8");
  assert.match(md, /Sebastiano[\s\S]*Come sta il sistema\?[\s\S]*Radix[\s\S]*Tutto verde in produzione\./);

  // Delete custom media resets default mode if it was custom
  await f.request(f.alice, base, { method: "PUT", body: { video: { mode: "custom" } } });
  const del = await f.request(f.alice, `${base}/media`, { method: "DELETE" });
  assert.equal(del.status, 200);
  assert.equal(del.data.media, null);
  assert.equal(del.data.video.mode, "off");
});

test("mergeSpokenTurns interleaves human and agent spoken turns chronologically", () => {
  const rec = 1_000_000;
  const merged = mergeSpokenTurns(
    [{ name: "Seb", start: 1, text: "Ciao" }, { name: "Seb", start: 10, text: "Grazie" }],
    [{ at: rec + 4500, name: "Radix", text: "Eccomi" }],
    rec,
  );
  assert.deepEqual(merged.map((t) => [t.name, t.text]), [["Seb", "Ciao"], ["Radix", "Eccomi"], ["Seb", "Grazie"]]);
});

test("VoiceCalls Meet fails closed when allowedSpeakers is empty and restricts human-tier tasks (no computer, no delegation)", async () => {
  const pair = fakeBridgePair();
  const link = new MeetVoiceLink({
    boxes: { meetBridge: () => pair.bridge },
    seatId: "meet_fc", sessionId: "ms_112233445566", agentId: "ag_radix",
    selfName: "Cora Team", language: "it",
  });
  const stts = [];
  const dispatched = [];
  const spoken = [];
  const prompts = [];
  let nextReply = "Ci lavoro.\nLAVORO per Nico: controlla produzione";

  const radix = { id: "ag_radix", name: "Radix", gender: "male", model: "ollama/fast", personality: "Custode." };
  const nico = { id: "ag_nico", name: "Nico", gender: "male", model: "ollama/fast", personality: "Dev." };
  const calls = new VoiceCalls({
    store: { agents: () => [radix, nico], settings: { language: "it" } },
    bots: null,
    llm: {
      isAgentic: () => false,
      chat: async ({ messages }) => {
        prompts.push(messages[0].content);
        return { text: nextReply };
      },
    },
    fish: { enabled: true, openStt: () => { const s = new FakeStt(); stts.push(s); return s; }, openTts: () => new FakeTts() },
    dispatch: async (work) => { dispatched.push(work); },
  });

  pair.bridge.stdin.on("data", createFrameParser((type, payload) => {
    if (type === FRAME_AUDIO_END) {
      const { id } = JSON.parse(payload.toString("utf8"));
      pair.sendIn(FRAME_EVENT, { type: "playback_done", id, how: "played" });
    }
  }));

  // 1. work=true and owner workAuthor, BUT allowedSpeakers is empty -> fail-closed (nobody allowed)
  await calls.joinMeet(radix, {
    sessionId: "ms_112233445566", link, name: "https://meet.google.com/aaa-bbbb-ccc",
    origin: privateRoom(radix.id), work: true, allowedSpeakers: [],
    workAuthor: { userId: "u-owner", name: "Sebastiano", isOwner: true },
    onSpoken: (turn) => spoken.push(turn),
  });
  assert.equal(calls.speakerAllowed(calls.calls.get("meet:ms_112233445566"), "Sebastiano"), false);

  pair.sendIn(FRAME_EVENT, { type: "state", names: ["Cora Team", "Sebastiano"] });
  pair.sendIn(FRAME_EVENT, { type: "caption", block: 1, at: 1, speaker: "Sebastiano", text: "Radix controlla produzione" });
  pair.sendIn(FRAME_AUDIO_IN, pcmFrame(2500));
  await until(() => stts.length === 1, "STT opened");
  stts[0].emit("committed", { text: "Radix controlla produzione" });
  await until(() => spoken.length === 1, "reply spoken with empty allowlist");
  assert.equal(dispatched.length, 0, "empty allowedSpeakers must block LAVORO:");
  assert.doesNotMatch(prompts[0], /LAVORO:/, "prompt must not offer LAVORO: when allowlist is empty");

  // 2. Allow Sebastiano, but workAuthor.isOwner=false (default human tier):
  //    dispatches with ownerAuthorized=false, speakerId != owner userId, and refuses colleague delegation to Nico
  calls.updateMeet("ms_112233445566", {
    work: true,
    allowedSpeakers: ["Sebastiano"],
    workAuthor: { userId: "u-owner", name: "Sebastiano", isOwner: false },
  });
  pair.sendIn(FRAME_EVENT, { type: "caption", block: 2, at: 5, speaker: "Sebastiano", text: "Radix chiedi a Nico di controllare produzione" });
  stts[0].emit("committed", { text: "Radix chiedi a Nico di controllare produzione" });
  await until(() => dispatched.length === 1, "human-tier work dispatched");
  assert.equal(dispatched[0].ownerAuthorized, false);
  assert.equal(dispatched[0].agent.id, radix.id, "human-tier Meet task must not delegate to colleague Nico");
  assert.notEqual(dispatched[0].speakerId, "u-owner", "human-tier Meet task must not carry owner userId");
  assert.doesNotMatch(prompts[1], /LAVORO per Nome:/, "human-tier prompt must not advertise colleague delegation");

  calls.leaveMeet("ms_112233445566", radix.id, { closeLink: true });
});

test("Meet API: join starts at human authority, Panel MCP / meet_control cannot elevate or keep owner authority, and human Meet tasks stay unprivileged in orchestrator", async (t) => {
  const f = await knowledgeWorld();
  t.after(f.close);
  const { meet, boxes, store, artifacts, orchestrator, googleConnector } = f.app;
  const voiceCalls = meet.voiceCalls;
  meet.stopCalendar();
  voiceCalls.fish = { enabled: true, openStt: () => new FakeStt(), openTts: () => new FakeTts() };

  const agent = store.createAgent({ name: "Radix", brainOwnerId: f.alice.user.id, tools: true, enabled: true, model: "ollama/test-model" });
  const target = artifacts.createFolder({ path: "meetings/sec", createdBy: { kind: "user", id: f.alice.user.id } });
  store.setValue(googleConnector.meetIdentityKey(f.alice.user.id), { email: "shared@gmail.com", name: "Cora Team", subject: "sec" });

  const base = `/api/agents/${agent.id}/meet`;
  await f.request(f.alice, base, { method: "PUT", body: { enabled: true, speak: true, work: true, allowedSpeakers: ["Sebastiano"] } });

  const pair = fakeBridgePair();
  let state = { phase: "joined", alive: true, joinedAt: Date.now(), recordingAt: Date.now(), people: 2, names: ["Cora Team", "Sebastiano"], micOn: true, camOn: false };
  boxes.ensure = async () => {};
  boxes.meetBridge = () => pair.bridge;
  boxes.meet = async (_seat, [cmd]) => {
    if (cmd === "account") return { email: "shared@gmail.com", name: "Cora Team" };
    if (cmd === "start") return { started: true };
    if (cmd === "state") return state;
    return {};
  };

  // 1. Even joining from panel with work=true + allowedSpeakers starts at human authority
  const joined = await f.request(f.alice, `${base}/join`, {
    method: "POST",
    body: { link: "https://meet.google.com/xyz-abcd-efg", folder: target.path, speak: true, work: true, allowedSpeakers: ["Sebastiano"], live: true },
  });
  assert.equal(joined.status, 200);
  assert.equal(joined.data.active.work, true);
  assert.equal(joined.data.active.workAuthority, "human");
  await meet.poll();

  // 2. Owner live toggle in browser panel elevates to owner authority
  const liveOn = await f.request(f.alice, `${base}/live`, { method: "PATCH", body: { work: true } });
  assert.equal(liveOn.status, 200);
  assert.equal(liveOn.data.active.workAuthority, "owner");

  // 3. Owner updating allowedSpeakers from browser panel preserves owner authority
  const ownerList = await f.request(f.alice, `${base}/live`, { method: "PATCH", body: { allowedSpeakers: ["Sebastiano", "Elena"] } });
  assert.equal(ownerList.status, 200);
  assert.equal(ownerList.data.active.workAuthority, "owner");

  // 4. Non-panel update (agent meet_control / MCP) touching allowedSpeakers drops owner authority back to human
  const tampered = await meet.updateLive(agent, { allowedSpeakers: ["Attacker"] }, { id: f.alice.user.id, name: "Alice" });
  assert.equal(tampered.active.workAuthority, "human");

  // 5. Panel MCP call (actingUser) cannot elevate workAuthority to owner
  const tokenRes = await f.request(f.alice, "/api/mcp/tokens", { method: "POST", body: { name: "sec-test" } });
  assert.equal(tokenRes.status, 201);
  const mcpRes = await fetch(`${f.base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${tokenRes.data.token}` },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "cora_agent_meet_live", arguments: { agent_id: agent.id, work: true, allowedSpeakers: ["Sebastiano"] } },
    }),
  });
  assert.equal(mcpRes.status, 200);
  const afterMcp = await f.request(f.alice, base);
  assert.equal(afterMcp.data.active.work, true);
  assert.equal(afterMcp.data.active.workAuthority, "human");

  // 6. Turning speak=false resets work and owner authority
  await f.request(f.alice, `${base}/live`, { method: "PATCH", body: { work: true } });
  assert.equal((await f.request(f.alice, base)).data.active.workAuthority, "owner");
  const muted = await f.request(f.alice, `${base}/live`, { method: "PATCH", body: { speak: false } });
  assert.equal(muted.data.active.work, false);
  assert.equal(muted.data.active.workAuthority, "human");

  // 7. orchestrator.fromCall with ownerAuthorized=false creates a human unauthenticated item that cannot be elevated via permissions
  await orchestrator.fromCall({
    agent, channelId: privateRoom(agent.id), callChannelId: `meet:${joined.data.active.id}`,
    speakerId: "meet-speaker:sebastiano", speakerName: "Sebastiano", said: "Controlla", task: "Controlla stato",
    callName: "https://meet.google.com/xyz-abcd-efg", platform: "meet", announce: true, workId: "w_human", ownerAuthorized: false,
  });
  const roomState = orchestrator.state(privateRoom(agent.id));
  const msg = roomState.history.find((item) => item.callWork?.workId === "w_human");
  assert.equal(msg.kind, "human");
  assert.equal(msg.meetUnauthenticated, true);
  assert.equal(orchestrator.authorized(msg, agent, roomState), false);
  assert.equal(orchestrator.ownsAgent(msg, agent, roomState), false);

  meet.detachLive(meet.session(agent.id));
});

test("Meet restart recovery: interrupted human Meet task keeps archived unauthenticated marker and non-computer toolset after restart", async (t) => {
  const f = await knowledgeWorld({ ownerIds: ["100000000000000001"] });
  t.after(f.close);
  const { store, orchestrator, traces, bots, channels } = f.app;
  const CHANNEL = "800000000000009999";
  const GRANTED_DISCORD = "900000000000000099";
  const agent = store.createAgent({ name: "Radix", brainOwnerId: f.alice.user.id, tools: true, enabled: true, model: "ollama/test-model" });
  const colleague = store.createAgent({ name: "Pino", brainOwnerId: f.alice.user.id, tools: true, enabled: true, model: "ollama/test-model" });
  store.updateSettings({
    permissions: [{ id: `discord:${GRANTED_DISCORD}`, name: "Granted Guest", agents: [agent.id] }],
  });
  bots.canRead = async () => true;
  channels.isActive = () => true;
  channels.listFor = () => [{ id: CHANNEL, name: "meet-thread", type: "thread", parentId: "800000000000009900" }];
  orchestrator.ensureHistory = async () => {};
  orchestrator.postAs = async () => [];
  orchestrator.notice = async () => {};
  orchestrator.agentsFor = () => [agent, colleague];

  const privileged = ["shell", "computer", "git_commit", "artifact_push", "secret_import", "thread_plan_create", "meet_join", "app_browser"];
  const callsTools = [];
  const postCalls = [];
  orchestrator.postAs = async (who, st, text, _file, _tid, opts) => {
    postCalls.push({ agentId: who.id, channelId: st.id, text, delegationAuthorized: opts?.delegationAuthorized });
    return [];
  };
  f.state.answer = (body) => {
    if (!Array.isArray(body.tools) || !body.tools.length) return { content: "DONE" };
    callsTools.push(body.tools.map((tool) => tool.function.name));
    return { content: "@Pino verifica anche questo." };
  };

  // 1. Human-tier Meet task from a speaker whose Discord ID even has full agent permission
  const target = await orchestrator.fromCall({
    agent, channelId: CHANNEL, callChannelId: "meet:ms_restart_1",
    speakerId: GRANTED_DISCORD, speakerName: "Granted Guest", said: "Controlla i file",
    task: "Controlla i file", callName: "https://meet.google.com/rst-abcd-efg",
    platform: "meet", announce: true, workId: "w_restart_human", ownerAuthorized: false,
  });
  assert.equal(target, CHANNEL);
  const state = orchestrator.state(CHANNEL);
  const msg = state.history.find((item) => item.callWork?.workId === "w_restart_human");
  assert.ok(msg, "Meet message recorded in state history");
  await until(() => callsTools.length === 1 && !orchestrator.threadWork.has(CHANNEL, agent.id) && !state.working?.has(agent.id), "initial human Meet turn completed");
  const initialTools = callsTools[0];
  for (const name of privileged) assert.ok(!initialTools.includes(name), `initial human Meet turn must exclude ${name}`);

  // 2. Archive persists both meetUnauthenticated and callWork across restart
  const archived = store.archivedMessage(CHANNEL, msg.id);
  assert.equal(archived?.meetUnauthenticated, true, "meetUnauthenticated must persist in message archive");
  assert.equal(archived?.callWork?.platform, "meet", "callWork.platform must persist in message archive");
  assert.equal(archived?.callWork?.workId, "w_restart_human", "callWork.workId must persist in message archive");

  // 3. Simulate restart with empty in-memory history and resume the interrupted trace (saved requestOrigin)
  const initialTrace = store.traces(agent.id).find((entry) => entry.channelId === CHANNEL);
  assert.ok(initialTrace, "initial trace persisted");
  const fullTrace = store.trace(initialTrace.id);
  state.history = [];
  state.humanQueue.clear();
  state.focus = { ids: [agent.id, colleague.id], at: Date.now() };
  const originalSchedule = orchestrator.schedule;
  orchestrator.schedule = () => {};
  t.after(() => { orchestrator.schedule = originalSchedule; });

  await orchestrator.resumeTask(agent, { ...fullTrace, status: "interrupted" });
  const resumedTools = callsTools[1];
  assert.ok(resumedTools, "resumed turn reached model");
  assert.deepEqual(resumedTools, initialTools, `resumed human Meet task must keep exact non-computer toolset (${initialTools.length}), got ${resumedTools.length}`);
  for (const name of privileged) assert.ok(!resumedTools.includes(name), `resumed human Meet turn must exclude ${name}`);
  const resumedPosts = postCalls.filter((entry) => entry.channelId === CHANNEL && entry.text.includes("@Pino"));
  assert.ok(resumedPosts.length >= 1, "resumed turn posted final reply");
  assert.equal(resumedPosts.at(-1).delegationAuthorized, false, "resumed human Meet task must not grant colleague delegation");

  // 4. Legacy/archive-only trace (no trace.requestOrigin, only delivery replyTo.id) must also stay unprivileged via archived meetUnauthenticated
  state.history = [];
  state.humanQueue.clear();
  const legacyTrace = {
    id: "tr_meet_legacy_restart", agentId: agent.id, channelId: CHANNEL, kind: "chat",
    model: agent.model, startedAt: new Date().toISOString(), status: "interrupted",
    system: "", prompt: fullTrace.prompt, output: "", error: "", dropped: 0,
    requestOrigin: null,
    steps: [{ type: "note", text: "Reply", replyTo: { id: msg.id } }],
  };
  store.saveTrace(legacyTrace);
  await orchestrator.resumeTask(agent, store.trace(legacyTrace.id));
  const legacyResumedTools = callsTools[2];
  assert.ok(legacyResumedTools, "archive-recovered turn reached model");
  assert.deepEqual(legacyResumedTools, initialTools, `archive-recovered human Meet task must keep ${initialTools.length} tools, got ${legacyResumedTools.length}`);
  for (const name of privileged) assert.ok(!legacyResumedTools.includes(name), `archive-recovered human Meet turn must exclude ${name}`);

  // 5. Contrast: owner-authorized live Meet task in private web room preserves computer tools after restart
  const webRoom = privateRoom(agent.id);
  orchestrator.schedule = originalSchedule;
  await orchestrator.fromCall({
    agent, channelId: webRoom, callChannelId: "meet:ms_restart_2",
    speakerId: f.alice.user.id, speakerName: "Alice", said: "Esegui controllo completo",
    task: "Esegui controllo completo", callName: "https://meet.google.com/rst-abcd-efg",
    platform: "meet", announce: true, workId: "w_restart_owner", ownerAuthorized: true,
  });
  const webState = orchestrator.state(webRoom);
  await until(() => callsTools.length >= 4 && !orchestrator.threadWork.has(webRoom, agent.id) && !webState.working?.has(agent.id), "initial owner Meet turn completed");
  const ownerInitialTools = callsTools[3];
  assert.ok(ownerInitialTools.includes("shell"), "owner-authorized Meet task has shell");
  assert.ok(ownerInitialTools.includes("thread_plan_create"), "owner-authorized Meet task has thread_plan_create");

  const ownerTraceSummary = store.traces(agent.id).find((entry) => entry.channelId === webRoom);
  const ownerFullTrace = store.trace(ownerTraceSummary.id);
  webState.history = [];
  webState.humanQueue.clear();
  const beforeOwnerResume = callsTools.length;
  await orchestrator.resumeTask(agent, { ...ownerFullTrace, status: "interrupted" });
  assert.ok(callsTools.length > beforeOwnerResume, "owner resumed turn reached model");
  const ownerResumedTools = callsTools.at(-1);
  assert.ok(ownerResumedTools.includes("shell"), "resumed owner-authorized Meet task preserves shell");
  assert.ok(ownerResumedTools.includes("thread_plan_create"), "resumed owner-authorized Meet task preserves thread_plan_create");
  assert.ok(ownerResumedTools.length > initialTools.length, "owner resumed toolset is strictly wider than human Meet toolset");
  // Also verify readyPlanOrigin refuses archived meetUnauthenticated message
  assert.equal(orchestrator.readyPlanOrigin(state, { planReady: { requestId: msg.id } }, agent), null);
});
