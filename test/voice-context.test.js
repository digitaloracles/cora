import { test } from "node:test";
import assert from "node:assert/strict";
import { Brain } from "../src/brain.js";
import { Orchestrator } from "../src/orchestrator.js";
import { Meet } from "../src/meet.js";

const agent = { id: "ag_radix", name: "Radix" };

function brainFixture({ messages, plans = [], facts = [] }) {
  const brain = Object.create(Brain.prototype);
  brain.timezone = "Europe/Rome";
  brain.channelIdsFor = () => Object.keys(messages);
  brain.channelLabel = (id) => ({ otel: "Investigare opentelemetry", voice: "Cora Voice" })[id] || id;
  brain.memory = { relevant: (id, query) => facts.filter((fact) => query.includes(fact.word)) };
  brain.store = {
    diary: () => [],
    recentElsewhere: (agentId, ids) => ids.filter((id) => messages[id]?.length).map((id) => ({ channelId: id, messages: messages[id] })),
    plans: { recent: ({ agentIds }) => plans.filter((plan) => agentIds.includes(plan.agentId)) },
  };
  return brain;
}

test("voice context: the agent in a call sees its memories, its threads newest first with the last request, and its open plans", async () => {
  const now = Date.now();
  const brain = brainFixture({
    messages: {
      voice: [{ kind: "owner", authorName: "Seb", at: now - 60000, content: "procedi" }, { kind: "agent", agentId: agent.id, authorName: "Radix", at: now - 30000, content: "Scrivo il codice." }],
      otel: [{ kind: "owner", authorName: "Seb", at: now - 3600000, content: "investiga opentelemetry" }, { kind: "agent", agentId: agent.id, authorName: "Radix", at: now - 3500000, content: "NOT-115 su main: span invoke_agent ed execute_tool." }],
    },
    plans: [{ agentId: agent.id, channelId: "voice", name: "NOT-123 · voce", done: 1, items: [{ text: "leggere" }, { text: "contesto in chiamata" }], blockedReason: "" }],
    facts: [{ id: "mem_1", word: "OpenTelemetry", text: "NOT-115: OTel live verso Langfuse" }],
  });
  const text = await brain.callContext(agent, { query: "a che punto è OpenTelemetry" });
  assert.match(text, /Ti torna in mente:\n- \[mem_1\] NOT-115: OTel live verso Langfuse/);
  assert.match(text, /I tuoi thread delle ultime 24 ore, dal più recente:\n- «Investigare opentelemetry» [^\n]*Seb: «investiga opentelemetry»; tu: «NOT-115 su main: span invoke_agent ed execute_tool\.»\n- «Cora Voice»/);
  assert.match(text, /I tuoi piani aperti:\n- «Cora Voice» NOT-123 · voce: 1\/2, prossimo passo: contesto in chiamata/);
});

test("voice context: a part that fails leaves the others", async () => {
  const brain = brainFixture({ messages: { otel: [{ kind: "agent", agentId: agent.id, authorName: "Radix", at: Date.now(), content: "lavoro" }] } });
  brain.memory = { relevant: () => { throw new Error("db"); } };
  brain.log = () => {};
  assert.match(await brain.callContext(agent, { query: "x" }), /«Investigare opentelemetry»/);
});

function orchestratorFixture({ openThread }) {
  const orchestrator = Object.create(Orchestrator.prototype);
  const archived = [];
  const posted = [];
  orchestrator.brain = { timezone: "Europe/Rome" };
  orchestrator.store = { settings: { ownerIds: ["u-seb"] }, appendArchive: (channelId, item) => archived.push({ channelId, ...item }) };
  orchestrator.discord = { post: async (channelId, message) => { posted.push({ channelId, ...message }); return [{ id: "m" }]; } };
  orchestrator.log = () => {};
  orchestrator.isOwner = (id) => id === "u-seb";
  orchestrator.openThread = openThread;
  return { orchestrator, archived, posted };
}

test("voice transcript: a call opens a panel thread «🎙️ Vocale» for the owner with the agents of the call, never a Discord thread", async () => {
  const { orchestrator } = orchestratorFixture({ openThread: async () => { throw new Error("a Discord thread must not be opened"); } });
  const made = [];
  orchestrator.store.agent = (id) => (["ag_radix", "ag_buzz"].includes(id) ? { id } : null);
  orchestrator.store.panelUsers = () => [{ id: "u-member", role: "member" }, { id: "u-seb", role: "owner" }];
  orchestrator.appThreads = { create: (record) => { made.push(record); return { id: "web-t-000000000001" }; } };
  const id = await orchestrator.callTranscript({ agent, origin: "1575785973424328704", callChannelId: "1560000000000000000", callName: "Generale", startedAt: Date.parse("2026-11-27T10:00:00Z"), agentIds: ["ag_buzz", "ag_ghost"] });
  assert.equal(id, "web-t-000000000001");
  assert.deepEqual(made, [{ name: "🎙️ Vocale · Generale · 27/11, 11:00", agentIds: ["ag_radix", "ag_buzz"], ownerId: "u-seb", kind: "voice", origin: "1575785973424328704", callChannelId: "1560000000000000000" }]);
  orchestrator.appThreads = { create: () => { throw new Error("db"); } };
  assert.equal(await orchestrator.callTranscript({ agent, callName: "Generale" }), "", "no thread, no transcript: the call goes on");
});

test("voice transcript: in a panel thread each line appears live as said by that person or agent, and the end is a notice", async () => {
  const { orchestrator, archived, posted } = orchestratorFixture({ openThread: async () => ({ id: "t" }) });
  const room = "web-t-000000000001";
  const state = { id: room, history: [] };
  const pushed = [];
  const emitted = [];
  const notices = [];
  orchestrator.state = () => state;
  orchestrator.push = (where, item) => pushed.push([where.id, item]);
  orchestrator.emit = (event) => emitted.push(event);
  orchestrator.notice = async (channelId, text) => notices.push([channelId, text]);
  const at = Date.parse("2026-11-30T10:30:00Z");
  await orchestrator.writeTranscript(room, [
    { at, name: "Seb", userId: "u-seb", agentId: null, text: "Buzz, entra in chiamata." },
    { at: at + 2000, name: "Buzz", userId: null, agentId: "ag_buzz", text: "Sono entrato." },
  ], { ended: true, startedAt: at - 60000, endedAt: at + 60000 });
  assert.equal(posted.length, 0, "nothing goes to Discord");
  assert.deepEqual(archived.map((item) => [item.channelId, item.kind, item.authorName, item.content, item.passive, item.voice]), [
    [room, "owner", "Seb", "Buzz, entra in chiamata.", true, true],
    [room, "agent", "Buzz", "Sono entrato.", true, true],
  ]);
  assert.deepEqual(pushed.map(([id, item]) => [id, item.content]), [[room, "Buzz, entra in chiamata."], [room, "Sono entrato."]]);
  assert.deepEqual(emitted.map((event) => [event.type, event.room, event.item.authorName]), [["web-message", room, "Seb"], ["web-message", room, "Buzz"]]);
  assert.deepEqual(notices, [[room, "Fine della chiamata, 2 min. Restano solo le parole: l'audio non viene salvato."]]);
});

test("voice transcript: each line is posted with its time and kept in the archive as said by that person or agent; the end says no audio is kept", async () => {
  const { orchestrator, archived, posted } = orchestratorFixture({ openThread: async () => ({ id: "t" }) });
  const at = Date.parse("2026-11-27T09:08:19Z");
  await orchestrator.writeTranscript("t", [
    { at, name: "Seb", userId: "u-seb", agentId: null, text: "Radix, a che punto è OpenTelemetry?" },
    { at: at + 2000, name: "Radix", userId: null, agentId: "ag_radix", text: "NOT-115 è su main." },
    { at: at + 3000, name: "Seb", userId: "u-seb", agentId: null, text: "   " },
  ], { ended: true, startedAt: at - 120000, endedAt: at + 60000 });
  assert.equal(posted.length, 1, "one batch, one message");
  assert.equal(posted[0].content, "`10:08:19` **Seb**: Radix, a che punto è OpenTelemetry?\n`10:08:21` **Radix**: NOT-115 è su main.\n— Fine della chiamata, 3 min. Restano solo le parole: l'audio non viene salvato.");
  assert.deepEqual(archived.map((item) => [item.channelId, item.kind, item.authorName, item.agentId, item.content]), [
    ["t", "owner", "Seb", null, "Radix, a che punto è OpenTelemetry?"],
    ["t", "agent", "Radix", "ag_radix", "NOT-115 è su main."],
  ]);
  const long = Array.from({ length: 40 }, (_, index) => ({ at, name: "Seb", userId: "u-seb", text: `${index} ${"parola ".repeat(12)}` }));
  posted.length = 0;
  await orchestrator.writeTranscript("t", long);
  assert.ok(posted.length > 1 && posted.every((message) => message.content.length <= 1800), "long batches are split under Discord's limit");
});

test("meet: the meeting is written in a thread beside the conversation that sent the agent, with each turn's time", async () => {
  const calls = [];
  const meet = Object.create(Meet.prototype);
  meet.store = { settings: { language: "it" } };
  meet.log = () => {};
  meet.thread = async (options) => { calls.push(options); return "thread-meet"; };
  const session = { channelId: "1575785973424328704", recordingAt: 1000000, endedAt: 1600000 };
  await meet.writeThread(agent, session, [{ name: "Seb", start: 2.5, text: "Iniziamo." }, { name: "Alice", start: 10, text: "Ok." }]);
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0], agent: calls[0].agent.id }, { agent: agent.id, origin: session.channelId, callName: "Meet", startedAt: 1000000, endedAt: 1600000, lines: [{ at: 1002500, name: "Seb", text: "Iniziamo." }, { at: 1010000, name: "Alice", text: "Ok." }] });
  await meet.writeThread(agent, { ...session, channelId: "" }, [{ name: "Seb", start: 0, text: "x" }]);
  await meet.writeThread(agent, session, []);
  assert.equal(calls.length, 1, "nothing without a conversation or without words");
});

test("voice origin: the agent in a call reads the thread it was called from, its own answers included, without the lines of this call", () => {
  const now = Date.now();
  const thread = [
    { id: "m1", kind: "owner", authorName: "Seb", at: now - 600000, content: "Srls dal 1° gennaio o ditta + concordato?" },
    { id: "m2", kind: "agent", agentId: agent.id, authorName: "Radix", at: now - 500000, content: "Nel 2027 il forfettario non è possibile: incassi 2026 a 93,5k. " + "x".repeat(700) },
    { id: "m3", kind: "owner", authorName: "Seb", at: now - 400000, content: "[in chiamata «Cora voice»] di prima", passive: true, call: { id: "v1:1", name: "Cora voice" } },
    { id: "m4", kind: "owner", authorName: "Seb", at: now - 1000, content: "[in chiamata «Cora voice»] di adesso", passive: true, call: { id: "v1:2", name: "Cora voice" } },
    { id: "m5", kind: "human", authorName: "Altro", at: now - 900, content: "di un'altra memoria" },
  ];
  const brain = brainFixture({ messages: {} });
  const asked = [];
  brain.channelLabel = (id) => ({ fiscale: "Ricerca posizione fiscale sicura dal 2027" })[id] || id;
  brain.store.recentMessages = (channelId, limit) => { asked.push([channelId, limit]); return channelId === "fiscale" ? thread : []; };
  brain.knowledge = { assertCurrent: () => {}, ownsMessage: (who, message) => message.id !== "m5" };
  const text = brain.callOrigin(agent, "fiscale", { callId: "v1:2" });
  assert.deepEqual(asked, [["fiscale", 30]]);
  assert.match(text, /^«Ricerca posizione fiscale sicura dal 2027»:\n/);
  assert.match(text, /Seb ★: Srls dal 1° gennaio o ditta \+ concordato\?/);
  assert.match(text, /Tu \(Radix\): Nel 2027 il forfettario non è possibile: incassi 2026 a 93,5k\. x+…/, "its own answers, cut long");
  assert.match(text, /\[contesto passivo\]: \[in chiamata «Cora voice»\] di prima/, "an earlier call is part of the thread");
  assert.doesNotMatch(text, /di adesso/, "the call under way is in the call already");
  assert.doesNotMatch(text, /un'altra memoria/, "only what this agent's memory owns");
  assert.equal(brain.callOrigin(agent, ""), "");
  assert.equal(brain.callOrigin(agent, "vuoto"), "");
  assert.equal(brain.callOrigin({ ...agent, brainSource: "external" }, "fiscale"), "");
});

test("voice origin: the call's lines go to the threads it was called from as passive context, never posted; the end is one line with the transcript", async () => {
  const { orchestrator, archived, posted } = orchestratorFixture({ openThread: async () => ({ id: "t" }) });
  const states = new Map();
  const emitted = [];
  const notices = [];
  orchestrator.state = (id) => { if (!states.has(id)) states.set(id, { id, history: [], seen: new Set(), loaded: true }); return states.get(id); };
  orchestrator.push = (state, item) => { state.history.push(item); return true; };
  orchestrator.emit = (event) => emitted.push(event);
  orchestrator.notice = async (channelId, text) => notices.push([channelId, text]);
  orchestrator.instanceUrl = "https://notseb.usecora.space";
  const at = Date.parse("2026-12-01T10:59:00Z");
  const lines = [
    { at, name: "Seb", userId: "u-seb", agentId: null, text: "Primo, conviene il forfettario?" },
    { at: at + 3000, name: "Primo", userId: null, agentId: "ag_primo", text: "Nel thread ho scritto di no." },
    { at: at + 4000, name: "Seb", userId: "u-seb", agentId: null, text: "  " },
  ];
  const options = { callId: "v1:1", callName: "Cora voice", transcriptId: "web-t-a34f08b2ad1b", startedAt: at - 60000 };
  await orchestrator.mirrorCall(["1577253015289733140", "web-t-000000000009", "", "1577253015289733140"], lines, options);
  assert.equal(posted.length, 0, "nothing posted on Discord");
  assert.deepEqual(notices, [], "no notice before the end");
  assert.deepEqual(archived.map((item) => [item.channelId, item.kind, item.authorName, item.agentId, item.content, item.passive, item.call]), [
    ["1577253015289733140", "owner", "Seb", null, "[in chiamata «Cora voice»] Primo, conviene il forfettario?", true, { id: "v1:1", name: "Cora voice" }],
    ["1577253015289733140", "agent", "Primo", "ag_primo", "[in chiamata «Cora voice»] Nel thread ho scritto di no.", true, { id: "v1:1", name: "Cora voice" }],
    ["web-t-000000000009", "owner", "Seb", null, "[in chiamata «Cora voice»] Primo, conviene il forfettario?", true, { id: "v1:1", name: "Cora voice" }],
    ["web-t-000000000009", "agent", "Primo", "ag_primo", "[in chiamata «Cora voice»] Nel thread ho scritto di no.", true, { id: "v1:1", name: "Cora voice" }],
  ], "once per thread, blank lines left out");
  assert.equal(states.get("1577253015289733140").history.length, 2, "the written agent reads them at its next turn");
  assert.deepEqual(emitted.map((event) => event.room), ["web-t-000000000009", "web-t-000000000009"], "a panel thread shows them live");
  await orchestrator.mirrorCall(["1577253015289733140"], [], { ...options, ended: true, endedAt: at + 120000 });
  assert.deepEqual(notices, [["1577253015289733140", "🎙️ Fine della chiamata «Cora voice», 3 min. Quello che vi siete detti è nel contesto di questo thread per i suoi agenti. Trascrizione: <https://notseb.usecora.space/#/chat/web-t-a34f08b2ad1b>"]]);
  assert.equal(posted.length, 0);
});
