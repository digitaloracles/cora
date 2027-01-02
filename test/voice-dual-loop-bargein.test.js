import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { VoiceCalls, classifyBargeIn } from "../src/voice-calls.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, label, timeout = 3000) {
  const limit = Date.now() + timeout;
  while (Date.now() < limit) {
    if (check()) return;
    await wait(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function speech16(amplitude = 8000, samples = 960) {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) pcm.writeInt16LE(i % 2 ? amplitude : -amplitude, i * 2);
  return pcm;
}

class FakeStt extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.ready = Promise.resolve(this);
    this.speakingFlags = [];
    this.context = [];
    this.ended = false;
  }
  sendAudio() {}
  setAgentSpeaking(v) { this.speakingFlags.push(v); }
  addContext(items) { this.context.push(...items); }
  finalize() {}
  async end() { this.ended = true; }
  abort() { this.ended = true; }
}

class FakeTts extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.ready = Promise.resolve(this);
    this.text = "";
    this.aborted = false;
  }
  sendText(t) { this.text += t; }
  flush() {
    if (this.aborted) return;
    this.emit("audio", Buffer.alloc(4800));
  }
  async end() {
    if (!this.aborted) this.emit("audio", Buffer.alloc(4800));
  }
  abort() { this.aborted = true; }
}

class FakeLink extends EventEmitter {
  constructor({ client }) {
    super();
    this.speeches = [];
    this.hold = false;
    this.client = client;
  }
  async open() { return this; }
  close(reason = "left") { this.emit("closed", reason); }
  speak() {
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    const entry = {
      bytes: 0,
      ended: false,
      stopped: false,
      done,
      finish: (how = "played") => finish(how),
      write: (pcm) => { entry.bytes += pcm.length; },
      end: () => {
        entry.ended = true;
        if (!this.hold) finish("played");
      },
      stop: () => {
        entry.stopped = true;
        finish("stopped");
      },
    };
    this.speeches.push(entry);
    return entry;
  }
}

const SEB = "u_seb";
const VOICE = "vc_cora_22";
const radix = { id: "ag_radix", name: "Radix", gender: "male", model: "ollama/fast", voiceLanguage: "it" };
const ada = { id: "ag_ada", name: "Ada", gender: "female", model: "ollama/fast", voiceLanguage: "it" };
const nico = { id: "ag_nico", name: "Nico", gender: "male", model: "ollama/fast", voiceLanguage: "it" };

function fakeClient(userId, members) {
  return {
    user: { id: userId, username: userId },
    channelInfo: (id) => (id === VOICE ? { id, name: "Cora voice", type: 2, guildId: "g1" } : null),
    voiceChannelOf: (user) => (members().some((m) => m.userId === user) ? { channelId: VOICE, guildId: "g1" } : null),
    voiceMembers: () => members(),
  };
}

function setup({ replies = {}, dispatch = null, now = Date.now, transcript = null } = {}) {
  const stts = [];
  const ttss = [];
  const links = [];
  const asked = [];
  const logs = [];
  const people = [{ userId: SEB, name: "Seb", bot: false }];
  let calls;
  const members = () => [...people, ...[...(calls?.calls?.values() || [])].flatMap((c) => [...c.members.values()].map((m) => ({ userId: m.userId, name: m.agent.name, bot: true })))];
  const clients = {
    [radix.id]: fakeClient("bot_radix", members),
    [ada.id]: fakeClient("bot_ada", members),
    [nico.id]: fakeClient("bot_nico", members),
  };
  const bots = { client: (id) => clients[id] || null };
  const fish = {
    enabled: true,
    openStt: (opts) => { const s = new FakeStt(opts); stts.push(s); return s; },
    openTts: (opts) => { const t = new FakeTts(opts); ttss.push(t); return t; },
  };
  const llm = {
    isAgentic: () => false,
    chat: async ({ messages, onDelta }) => {
      const system = messages[0].content;
      const prompt = messages[1].content;
      asked.push({ system, prompt });
      const who = [radix, ada, nico].find((a) => system.includes(`Sei ${a.name}.`) || system.includes(`You are ${a.name} `));
      const spec = replies[who?.name];
      const text = typeof spec === "function" ? await spec({ system, prompt }) : (spec || "Ok.");
      if (typeof onDelta === "function" && text) onDelta(text);
      return { text };
    },
  };
  const store = { settings: { language: "it" }, agents: () => [radix, ada, nico], agent: (id) => [radix, ada, nico].find((a) => a.id === id) };
  calls = new VoiceCalls({
    store, bots, llm, fish,
    log: (entry) => logs.push(entry),
    dispatch,
    now,
    transcript,
    makeLink: (options) => { const l = new FakeLink(options); links.push(l); return l; },
  });
  return { calls, stts, ttss, links, asked, logs };
}

test("classifyBargeIn: separates IT/EN backchannels, tentative mid-word partials, explicit interrupts, agent mentions, and question answers", () => {
  const agents = [radix, ada, nico];

  for (const text of ["Sì", "Sì, ok, perfetto, vai.", "Va bene, continua", "D'accordo", "Mm-hmm", "Perfetto, grazie mille", "Uh-huh, got it", "Yeah, go on", "Right, sure"]) {
    assert.equal(classifyBargeIn(text, { agents }).kind, "backchannel", `"${text}" should be backchannel`);
  }

  // Empirical tinyasr mid-word glitch ("penso" halfway through "perfetto")
  assert.equal(classifyBargeIn("Sì, ok, penso.", { agents }).kind, "tentative");

  for (const text of [
    "No, ascolta.",
    "No aspetta, fermati un attimo.",
    "Scusa.",
    "Stop",
    "Sì, ma dimmi una cosa",
    "Ok, un attimo",
    "Wait, hold on",
    "Excuse me",
    "Controllami lo stato di Refracto",
    "Come funziona?",
    "Va via",
    "Go check the server",
    "Got a question",
    "Sì ok perfetto vai continua ancora",
  ]) {
    assert.equal(classifyBargeIn(text, { agents }).kind, "interrupt", `"${text}" should be interrupt`);
  }

  assert.deepEqual(classifyBargeIn("Ok Nico", { agents }), { kind: "interrupt", reason: "named_agent" });
  assert.deepEqual(classifyBargeIn("Sì, perfetto", { agents, askedQuestion: true }), { kind: "interrupt", reason: "answer" });
  assert.equal(classifyBargeIn("   ... ", { agents }).kind, "unknown");
});

test("semantic barge-in: live backchannel partials and committed backchannel never cut active TTS or pollute history", async (t) => {
  const { calls, stts, ttss, links, logs } = setup({
    replies: { Radix: "Questa è una spiegazione dettagliata che non deve essere tagliata da un semplice cenno." },
  });
  t.after(() => calls.stop());
  await calls.join(radix, { channelId: VOICE });
  const [link] = links;
  link.hold = true;
  link.emit("audio", SEB, speech16(8000));
  await until(() => stts.length === 1, "Seb STT");
  const stt = stts[0];

  stt.emit("committed", { text: "Spiegami il piano.", user_turn: true });
  await until(() => link.speeches[0]?.ended, "Radix speaking");
  const call = calls.calls.get(VOICE);
  assert.equal(call.speaking?.name, "Radix");

  // User says "Sì, ok, perfetto, vai." over ~650ms (longer than acoustic BARGE_MS=350ms!)
  // including a brief tentative ASR hypothesis ("Sì, ok, penso.")
  stt.emit("speech_start");
  const talking = setInterval(() => link.emit("audio", SEB, speech16(8000)), 25);
  await wait(80);
  stt.emit("partial", { text: "Sì." });
  await wait(160);
  stt.emit("partial", { text: "Sì, ok." });
  await wait(180);
  stt.emit("partial", { text: "Sì, ok, penso." });
  await wait(140);
  stt.emit("partial", { text: "Sì, ok, perfetto, vai." });
  await wait(120);
  clearInterval(talking);

  assert.equal(link.speeches[0].stopped, false, "TTS must NOT be cut during backchannel partials");
  assert.equal(ttss[0].aborted, false, "TTS stream must remain alive");
  assert.equal(call.speaking?.name, "Radix");

  stt.emit("committed", { text: "Sì, ok, perfetto, vai.", user_turn: true });
  await wait(40);
  assert.equal(link.speeches[0].stopped, false, "committed backchannel must NOT cut active speech");
  assert.equal(call.history.length, 1, "backchannel does not pollute call history");
  assert.ok(logs.some((l) => l.text.includes("backchannel mentre Radix parla, continua")));

  link.hold = false;
  link.speeches[0].finish("played");
  await until(() => !call.speaking, "Radix finished cleanly");
  assert.equal(call.history.length, 2);
});

test("semantic barge-in: explicit interrupt partial cuts immediately (even pre-audio) and shares interrupted context with colleagues", async (t) => {
  let clock = 20000;
  let releaseThinking;
  const { calls, stts, links, asked, logs } = setup({
    now: () => clock,
    replies: {
      Radix: async ({ prompt }) => {
        const last = prompt.split("\n").filter((l) => l && !l.startsWith("La tua risposta")).at(-1) || "";
        if (last.startsWith("Ada:")) return "PASS";
        if (last.includes("primo tema")) return "Sto spiegando la prima parte della configurazione sul Mac mini in dettaglio.";
        if (last.includes("secondo tema")) {
          await new Promise((resolve) => { releaseThinking = resolve; });
          return "Questa risposta lenta non dovrebbe partire.";
        }
        return "Ricevuto.";
      },
      Ada: ({ prompt }) => {
        const last = prompt.split("\n").filter((l) => l && !l.startsWith("La tua risposta")).at(-1) || "";
        return last.startsWith("Seb:") ? "Eccomi Seb, procedo io senza ripetere." : "PASS";
      },
    },
  });
  t.after(() => calls.stop());
  await calls.join(radix, { channelId: VOICE });
  await calls.join(ada, { channelId: VOICE });
  const [link] = links;
  link.hold = true;
  link.emit("audio", SEB, speech16(8000));
  await until(() => stts.length === 1, "Seb STT");
  const stt = stts[0];
  const call = calls.calls.get(VOICE);

  // 1. Audible speech cut immediately (<100ms) on explicit semantic interrupt partial "No, aspetta."
  stt.emit("committed", { text: "Radix raccontami il primo tema.", user_turn: true });
  await until(() => link.speeches[0]?.ended, "Radix speaking");
  clock += 1800;
  stt.emit("speech_start");
  link.emit("audio", SEB, speech16(8000));
  const cutStart = Date.now();
  stt.emit("partial", { text: "No, aspetta." });
  assert.equal(link.speeches[0].stopped, true, "explicit semantic interrupt cuts immediately without waiting BARGE_MS");
  assert.ok(Date.now() - cutStart < 150);
  assert.ok(logs.some((l) => l.text.includes("(semantic:cue)")));
  assert.equal(call.history.length, 1, "interrupted speech is still not pushed as a completed turn");
  assert.equal(call.lastInterrupted?.name, "Radix");
  assert.ok(call.lastInterrupted?.spoken.length > 5);

  // Colleague Ada answers next turn and sees what Radix had already said before interruption
  link.hold = false;
  stt.emit("committed", { text: "Ada, intervieni tu adesso.", user_turn: true });
  await until(() => links[1].speeches.length >= 1, "Ada answered");
  const adaAsk = [...asked].reverse().find((a) => a.system.includes("Sei Ada."));
  assert.ok(adaAsk, "Ada was prompted");
  assert.match(adaAsk.system, /Radix è stato interrotto poco fa mentre diceva:/);

  // 2. Pre-audio thinking phase also aborts immediately on explicit semantic cue ("Stop")
  stt.emit("committed", { text: "Radix vai col secondo tema.", user_turn: true });
  await until(() => Boolean(call.thinking && releaseThinking), "Radix thinking");
  stt.emit("speech_start");
  link.emit("audio", SEB, speech16(8000));
  stt.emit("partial", { text: "Stop, lascia stare." });
  assert.equal(call.thinking?.controller.signal.aborted, true, "pre-audio thinking aborted immediately on explicit semantic cue");
  releaseThinking();
  await wait(30);
});

test("dual-loop Discord: LAVORO dispatches with announce+fromAgentId, waits while human speaks, delivers spoken update + transcript + prompt status", async (t) => {
  const dispatched = [];
  const transcriptLines = [];
  const { calls, stts, ttss, links, asked } = setup({
    dispatch: async (work) => { dispatched.push(work); return "thread_cora"; },
    transcript: {
      open: async () => "tr_1",
      write: async (_ch, lines) => { transcriptLines.push(...lines); },
    },
    replies: {
      Radix: ({ system, prompt }) => {
        if (system.includes("Summarize the update")) return "Refracto è online senza errori 503 nelle ultime ventiquattro ore.";
        if (prompt.includes("controlla Refracto")) return "Ci guardo subito mentre parliamo.\nLAVORO: controlla stato Refracto";
        return "Confermo, è tutto sano come appena verificato.";
      },
    },
  });
  t.after(() => calls.stop());
  await calls.join(radix, { channelId: VOICE, origin: "thread_cora" });
  const [link] = links;
  link.emit("audio", SEB, speech16(8000));
  await until(() => stts.length === 1, "Seb STT");
  const stt = stts[0];
  const call = calls.calls.get(VOICE);

  stt.emit("committed", { text: "Radix controlla Refracto per favore.", user_turn: true });
  await until(() => dispatched.length === 1 && link.speeches.length === 1, "ack spoken and work dispatched");
  assert.equal(dispatched[0].platform, "discord");
  assert.equal(dispatched[0].announce, true);
  assert.equal(dispatched[0].fromAgentId, radix.id);
  assert.ok(call.pendingWorks.has(dispatched[0].workId), "Discord call tracks pendingWorks");
  assert.equal(call.works[0].status, "running");

  // Simulate Seb actively talking when backend finishes -> announcement must NOT overlap human turn
  stt.emit("speech_start");
  await calls.workCompleted({
    callChannelId: VOICE,
    agentId: radix.id,
    fromAgentId: radix.id,
    workId: dispatched[0].workId,
    task: dispatched[0].task,
    status: "done",
    summary: "Verifica completata su Refracto production: 0 errori 503 nelle ultime 24 ore, cluster regolare, briefing mattutino consegnato in orario, nessun rallentamento sul feed e tutti i servizi attivi senza anomalie.",
  });
  assert.equal(call.pendingWorks.has(dispatched[0].workId), false, "pendingWorks cleared on completion");
  assert.equal(call.works[0].status, "done");
  await wait(80);
  assert.equal(link.speeches.length, 1, "announcement waits while human speaker is inTurn");

  // Human turn ends without new request -> queued backend announcement speaks right away
  stt.emit("committed", { text: "", user_turn: false });
  await until(() => link.speeches.length === 2 && !call.speaking, "backend update spoken once human finished");
  assert.match(ttss[1].text, /Refracto è online/);
  assert.equal(call.works[0].announced, true);
  assert.ok(stts[0].context.some((c) => c.role === "assistant" && c.text.includes("Refracto è online")), "announcement added to STT context");

  // Subsequent prompt sees [completato] status + summary
  stt.emit("committed", { text: "Quindi tutto ok?", user_turn: true });
  await until(() => link.speeches.length === 3, "follow-up answered");
  assert.match(asked.at(-1).system, /\[completato\] Radix, per Seb: controlla stato Refracto — Verifica completata su Refracto/);

  await calls.flushTranscript(call);
  assert.ok(transcriptLines.some((l) => l.name === "Radix" && l.text.includes("Refracto è online")), "announcement written to transcript");
});

test("dual-loop delegation: off-call colleague completion routes back to delegator, plus waiting/failed/stopped states", async (t) => {
  const dispatched = [];
  const { calls, stts, ttss, links } = setup({
    dispatch: async (work) => { dispatched.push(work); return "thread_cora"; },
    replies: {
      Radix: ({ system, prompt }) => {
        if (system.includes("colleague Nico completed")) return "Nico ha completato il controllo: tutto pronto su main.";
        if (system.includes("needs the user's decision")) return "Ho bisogno di una tua scelta in chat per proseguire.";
        if (system.includes("failed with an error")) return "Il controllo è fallito, trovi l'errore in chat.";
        const last = prompt.split("\n").filter((l) => l && !l.startsWith("La tua risposta")).at(-1) || "";
        if (last.includes("fai fare a Nico")) return "Glielo passo subito.\nLAVORO per Nico: controlla la PR su main";
        if (last.includes("avvia secondo")) return "Ci lavoro.\nLAVORO: secondo controllo";
        if (last.includes("avvia terzo")) return "Ci lavoro.\nLAVORO: terzo controllo";
        return "Ci lavoro.\nLAVORO: quarto controllo";
      },
    },
  });
  t.after(() => calls.stop());
  // Only Radix is in the call; Nico is NOT in the call
  await calls.join(radix, { channelId: VOICE });
  const [link] = links;
  link.emit("audio", SEB, speech16(8000));
  await until(() => stts.length === 1, "Seb STT");
  const stt = stts[0];
  const call = calls.calls.get(VOICE);

  // 1. Off-call colleague Nico finishes -> Radix (delegator) announces it aloud
  stt.emit("committed", { text: "Radix fai fare a Nico il controllo della PR.", user_turn: true });
  await until(() => dispatched.length === 1 && link.speeches.length === 1, "delegated to Nico");
  assert.equal(dispatched[0].agent.id, nico.id);
  assert.equal(dispatched[0].fromAgentId, radix.id);

  await calls.workCompleted({
    callChannelId: VOICE,
    agentId: nico.id,
    fromAgentId: radix.id,
    workId: dispatched[0].workId,
    task: dispatched[0].task,
    status: "done",
    summary: "PR verificata e tutti i test verdi.",
  });
  await until(() => link.speeches.length === 2, "delegator Radix announced Nico's completion");
  assert.match(ttss[1].text, /Nico ha completato/);

  // 2. waiting (ask_owner) -> announces decision needed in chat
  stt.emit("committed", { text: "Radix avvia secondo controllo.", user_turn: true });
  await until(() => dispatched.length === 2 && link.speeches.length === 3, "second work");
  await calls.workCompleted({
    callChannelId: VOICE,
    agentId: radix.id,
    workId: dispatched[1].workId,
    task: dispatched[1].task,
    status: "waiting",
    summary: "Scegli se vuoi riavviare adesso.",
  });
  await until(() => link.speeches.length === 4, "waiting announced");
  assert.match(ttss[3].text, /scelta in chat/);
  assert.equal(call.works[1].status, "waiting");

  // 3. failed -> announces concise error
  stt.emit("committed", { text: "Radix avvia terzo controllo.", user_turn: true });
  await until(() => dispatched.length === 3 && link.speeches.length === 5, "third work");
  await calls.workCompleted({
    callChannelId: VOICE,
    agentId: radix.id,
    workId: dispatched[2].workId,
    task: dispatched[2].task,
    status: "failed",
    summary: "Timeout connessione SSH",
  });
  await until(() => link.speeches.length === 6, "failure announced");
  assert.match(ttss[5].text, /fallito/);
  assert.equal(call.works[2].status, "failed");

  // 4. stopped -> cleans pendingWorks silently without speaking
  stt.emit("committed", { text: "Radix avvia quarto controllo.", user_turn: true });
  await until(() => dispatched.length === 4 && link.speeches.length === 7, "fourth work");
  await calls.workCompleted({
    callChannelId: VOICE,
    agentId: radix.id,
    workId: dispatched[3].workId,
    task: dispatched[3].task,
    status: "stopped",
    summary: "",
  });
  await wait(80);
  assert.equal(call.pendingWorks.has(dispatched[3].workId), false);
  assert.equal(call.works[3].status, "stopped");
  assert.equal(link.speeches.length, 7, "stopped work never triggers an announcement");
});

test("orchestrator.fromCall + store: persists callWork.fromAgentId and calls callVoice.workCompleted on Discord work completion", async (t) => {
  const f = await knowledgeWorld({ ownerIds: ["100000000000000001"] });
  t.after(f.close);
  const { store, orchestrator, channels, bots } = f.app;
  const worker = store.createAgent({ name: "Nico", brainOwnerId: f.alice.user.id, tools: false, enabled: true, model: "ollama/test-model" });
  const delegator = store.createAgent({ name: "Radix", brainOwnerId: f.alice.user.id, tools: false, enabled: true, model: "ollama/test-model" });
  const CH = "158800000000000001";
  store.updateSettings({
    permissions: [{ id: "discord:100000000000000001", name: "Seb", agents: [worker.id, delegator.id] }],
  });
  bots.canRead = async () => true;
  channels.isActive = () => true;
  channels.listFor = () => [{ id: CH, name: "cora", type: "channel", guildId: "g1" }];
  orchestrator.ensureHistory = async () => {};
  orchestrator.agentsFor = () => [worker, delegator];

  const completed = [];
  orchestrator.callVoice = {
    workCompleted: async (payload) => { completed.push(payload); },
  };
  orchestrator.postAs = async () => [];
  orchestrator.notice = async () => {};
  f.state.answer = () => ({ content: "Controllo completato su main, zero errori." });

  await orchestrator.fromCall({
    agent: worker,
    from: delegator,
    fromAgentId: delegator.id,
    channelId: CH,
    callChannelId: "vc_discord_99",
    speakerId: "100000000000000001",
    speakerName: "Seb",
    said: "Fai controllare a Nico lo stato di main",
    task: "Controlla stato di main",
    callName: "Cora voice",
    platform: "discord",
    announce: true,
    workId: "w_discord_1",
  });

  const state = orchestrator.state(CH);
  const msg = state.history.find((item) => item.callWork?.workId === "w_discord_1");
  assert.ok(msg, "callWork message ingested");
  assert.equal(msg.callWork.fromAgentId, delegator.id);
  const archived = store.archivedMessage(CH, msg.id);
  assert.equal(archived?.callWork?.fromAgentId, delegator.id, "fromAgentId persisted in archive");

  await until(() => completed.length === 1, "callVoice.workCompleted fired for Discord call");
  assert.equal(completed[0].callChannelId, "vc_discord_99");
  assert.equal(completed[0].agentId, worker.id);
  assert.equal(completed[0].fromAgentId, delegator.id);
  assert.equal(completed[0].workId, "w_discord_1");
  assert.equal(completed[0].status, "done");
  assert.match(completed[0].summary, /zero errori/);
});

test("dual-loop Discord: dispatch rejection clears pendingWorks, marks work failed, and notifies caller aloud", async (t) => {
  const { calls, stts, ttss, links } = setup({
    dispatch: async () => { throw new Error("canale non autorizzato"); },
    replies: {
      Radix: ({ system, prompt }) => {
        if (system.includes("failed with an error")) return "Non sono riuscito ad avviare il lavoro: canale non autorizzato.";
        const last = prompt.split("\n").filter((l) => l && !l.startsWith("La tua risposta")).at(-1) || "";
        if (last.includes("controlla")) return "Ci provo subito.\nLAVORO: controlla il canale protetto";
        return "Ok.";
      },
    },
  });
  t.after(() => calls.stop());
  await calls.join(radix, { channelId: VOICE });
  const [link] = links;
  link.emit("audio", SEB, speech16(8000));
  await until(() => stts.length === 1, "Seb STT");
  const stt = stts[0];
  const call = calls.calls.get(VOICE);

  stt.emit("committed", { text: "Radix controlla quel canale.", user_turn: true });
  await until(() => link.speeches.length === 2 && !call.speaking, "ack then dispatch-failure announcement");
  assert.equal(call.pendingWorks.size, 0, "pendingWorks cleared on dispatch failure");
  assert.equal(call.works[0].status, "failed");
  assert.match(ttss[1].text, /canale non autorizzato/);
});
