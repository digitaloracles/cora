import assert from "node:assert/strict";
import { test } from "node:test";
import { Brain } from "../src/brain.js";
import { Orchestrator } from "../src/orchestrator.js";
import { Store } from "../src/store.js";
import { ThreadSessions } from "../src/thread-sessions.js";
import { Traces } from "../src/traces.js";
import { tempHome } from "./helpers.js";

function makeStore() {
  return new Store(tempHome());
}

test("NOT-203 part 1: failed forced turn acknowledges triggering and delivered steering messages without 300ms redelivery", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const agent = store.createAgent({ name: "Ada", model: "ollama/test-model", tools: false });
  const posted = [];
  let turnCalls = 0;
  let scheduled = [];

  const brain = {
    knowledge: null,
    settleChannel: async () => false,
    clearProgressPause: () => {},
    agentLanguage: () => "it",
    chatTurn: async ({ replyTo, inbox }) => {
      turnCalls += 1;
      // Simulate steering message M2 arriving mid-turn, read by inbox and delivered before crash.
      const fresh = inbox ? inbox() : [];
      const deliveredIds = fresh.map((item) => item.id);
      const err = new Error("provider 500 boom");
      err.traceId = "tr_fail_1";
      err.handledMessageIds = deliveredIds;
      err.answeredMessageIds = [];
      throw err;
    },
  };

  const orchestrator = new Orchestrator({
    store,
    discord: { send: async () => ({ id: "d1" }), typing: async () => {} },
    brain,
    channels: { info: () => ({ id: "ch_1", name: "cora", transport: "discord" }), isActive: () => true },
    log: () => {},
  });
  orchestrator.postAs = async (_agent, _state, text, _file, traceId) => {
    posted.push({ text, traceId });
    return { id: `out_${posted.length}` };
  };
  orchestrator.schedule = (state, ms) => { scheduled.push({ channelId: state.id, ms }); };
  orchestrator.agentsFor = () => [agent];
  orchestrator.turnChannel = (id) => ({ id, name: "cora" });
  orchestrator.showWorking = () => ({ stop() {} });

  const state = orchestrator.state("ch_1");
  const m1 = { id: "m1", at: Date.now() - 5000, authorId: "u1", authorName: "Seb", kind: "owner", content: "@Ada controlla", addressed: [agent.id], handledBy: [] };
  const m2 = { id: "m2", at: Date.now() - 1000, authorId: "u1", authorName: "Seb", kind: "owner", content: "Vai unisci", addressed: [agent.id], handledBy: [] };
  state.history.push(m1);
  state.humanQueue.set(m1.id, m1);

  // Inject m2 into state.history + state.humanQueue right when chatTurn runs (before inbox() is polled).
  const origChatTurn = brain.chatTurn;
  brain.chatTurn = async (opts) => {
    state.history.push(m2);
    state.humanQueue.set(m2.id, m2);
    return origChatTurn(opts);
  };

  await orchestrator.round(state);

  assert.equal(turnCalls, 1);
  assert.equal(posted.length, 1);
  assert.match(posted[0].text, /non riesco a rispondere: provider 500 boom/);
  assert.equal(posted[0].traceId, "tr_fail_1");
  assert.equal(state.humanQueue.size, 0, "both triggering m1 and delivered steering m2 are removed from humanQueue");
  assert.equal(scheduled.filter((s) => s.ms === 300).length, 0, "no 300ms immediate retry scheduled after forced error");
});

test("NOT-203 part 1b: Brain loopOn attaches deliveredMessageIds on throw and sayTracked acknowledges immediately", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const traces = new Traces({ store });
  const agent = store.createAgent({ name: "Ada", model: "ollama/test-model", tools: true });
  const acked = [];
  let inboxDelivered = false;
  let stepCount = 0;

  const llm = {
    capabilities: async () => ({ tools: true, vision: false }),
    isAgentic: () => false,
    compactAt: () => 100000,
    chat: async ({ messages }) => {
      const sys = String(messages[0]?.content || "");
      if (sys.includes("intenzione")) return { text: '{"intent":"continue"}' };
      stepCount += 1;
      if (stepCount === 1) {
        return { text: "", toolCalls: [{ id: "tc1", name: "recall", args: { query: "test" } }] };
      }
      throw new Error("model crashed after receiving steering");
    },
  };

  const brain = new Brain({ store, llm, boxes: {}, timezone: "Europe/Rome", log: () => {}, traces });
  brain.evaluateMessage = async () => ({ intent: "continue", usage: null });

  const steeringMsg = { id: "msg_steer_1", at: Date.now(), authorId: "u1", authorName: "Seb", kind: "owner", content: "Vai unisci" };
  let thrown = null;
  try {
    await brain.loop({
      agent,
      mode: "chat",
      channel: { id: "ch_2", name: "cora" },
      user: "Test request",
      computer: false,
      maxSteps: 4,
      deadline: Date.now() + 60_000,
      images: [],
      inbox: () => {
        if (inboxDelivered || stepCount < 1) return [];
        inboxDelivered = true;
        return [steeringMsg];
      },
      onMessageHandled: (ids) => acked.push(...ids),
    });
  } catch (error) {
    thrown = error;
  }

  assert.ok(thrown, "loop threw the model crash");
  assert.ok(thrown.traceId, "error carries traceId");
  assert.deepEqual(thrown.handledMessageIds, ["msg_steer_1"], "error carries delivered steering message id so orchestrator marks it handled");
  assert.deepEqual(acked, []);

  // Also verify sayTracked immediately acknowledges delivered steering messages mid-turn before any crash.
  const ackedWithSay = [];
  let sayStep = 0;
  let sayInboxDelivered = false;
  const llmSay = {
    capabilities: async () => ({ tools: true, vision: false }),
    isAgentic: () => false,
    compactAt: () => 100000,
    chat: async () => {
      sayStep += 1;
      if (sayStep === 1) return { text: "", toolCalls: [{ id: "tc_s1", name: "recall", args: { query: "status" } }] };
      if (sayStep === 2) return { text: "", toolCalls: [{ id: "tc_s2", name: "say", args: { text: "Ricevuto, aggiorno." } }] };
      throw new Error("crash after say");
    },
  };
  const brainSay = new Brain({ store, llm: llmSay, boxes: {}, timezone: "Europe/Rome", log: () => {}, traces });
  brainSay.evaluateMessage = async () => ({ intent: "continue", usage: null });
  let errAfterSay = null;
  try {
    await brainSay.loop({
      agent,
      mode: "chat",
      channel: { id: "ch_2b", name: "cora" },
      user: "Test say ack",
      computer: false,
      maxSteps: 5,
      deadline: Date.now() + 60_000,
      images: [],
      say: async () => ({ channel_id: "ch_2b", message_ids: ["out_1"] }),
      inbox: () => {
        if (sayInboxDelivered || sayStep < 1) return [];
        sayInboxDelivered = true;
        return [{ id: "msg_steer_say", at: Date.now(), authorId: "u1", authorName: "Seb", kind: "owner", content: "Vai unisci ora" }];
      },
      onMessageHandled: (ids) => ackedWithSay.push(...ids),
    });
  } catch (error) {
    errAfterSay = error;
  }
  assert.ok(errAfterSay, "loop threw after say");
  assert.deepEqual(ackedWithSay, ["msg_steer_say"], "sayTracked acknowledged delivered steering message immediately");
  assert.deepEqual(errAfterSay.answeredMessageIds, ["msg_steer_say"]);
  assert.deepEqual(errAfterSay.handledMessageIds, ["msg_steer_say"]);
});

test("NOT-203 part 1c: postAs failure still acknowledges handledMessageIds instead of looping every 300ms", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const agent = store.createAgent({ name: "Ada", model: "ollama/test-model", tools: false });
  const scheduled = [];

  const brain = {
    knowledge: null,
    settleChannel: async () => false,
    clearProgressPause: () => {},
    agentLanguage: () => "it",
    chatTurn: async () => ({ text: "Fatto", traceId: "tr_ok", handledMessageIds: ["m_post_fail"] }),
  };

  const orchestrator = new Orchestrator({
    store,
    discord: { send: async () => ({ id: "d1" }), typing: async () => {} },
    brain,
    channels: { info: () => ({ id: "ch_pf", name: "cora", transport: "discord" }), isActive: () => true },
    log: () => {},
  });
  orchestrator.postAs = async () => { throw new Error("Discord 500"); };
  orchestrator.schedule = (state, ms) => { scheduled.push({ channelId: state.id, ms }); };
  orchestrator.agentsFor = () => [agent];
  orchestrator.turnChannel = (id) => ({ id, name: "cora" });
  orchestrator.showWorking = () => ({ stop() {} });

  const state = orchestrator.state("ch_pf");
  const m = { id: "m_post_fail", at: Date.now(), authorId: "u1", authorName: "Seb", kind: "owner", content: "@Ada prova", addressed: [agent.id], handledBy: [] };
  state.history.push(m);
  state.humanQueue.set(m.id, m);

  await orchestrator.round(state);
  assert.equal(state.humanQueue.size, 0, "message is acknowledged even when postAs fails");
  assert.equal(scheduled.filter((s) => s.ms === 300).length, 0, "no 300ms retry loop after post failure");
});

test("NOT-203 part 2: store.setValue(key, null) deletes rows, boot cleans legacy tombstones, and engagements omit null channels", async () => {
  const home = tempHome();
  const store1 = new Store(home);
  store1.setValue("agentProgressPause:ch1:ag1", { message: "paused" });
  assert.deepEqual(store1.value("agentProgressPause:ch1:ag1", null), { message: "paused" });
  store1.setValue("agentProgressPause:ch1:ag1", null);
  assert.equal(store1.value("agentProgressPause:ch1:ag1", null), null);
  assert.equal(
    store1.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = ?").get("value:agentProgressPause:ch1:ag1").n,
    0,
    "setting null deletes the settings row instead of storing literal 'null'"
  );

  // Seed legacy tombstones and null engagements directly to test startup cleanup.
  store1.db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)").run("value:agentProgressPause:legacy:ag1", "null");
  store1.db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)").run("value:agentProgressJudgeMisses:legacy:ag1", "null");
  store1.setValue("conversationEngagements", {
    ch_live: { ids: ["ag_1"], turn: ["ag_1"], at: Date.now(), remindedAt: 0, owner: true },
    ch_dead_null: null,
    ch_dead_empty: { ids: [], turn: [], at: Date.now() },
  });
  store1.close();

  const store2 = new Store(home);
  try {
    assert.equal(
      store2.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'value:%' AND value = 'null'").get().n,
      0,
      "startup deletes legacy 'null' tombstones"
    );

    const orchestrator = new Orchestrator({
      store: store2,
      discord: {},
      brain: { knowledge: null },
      channels: { info: () => ({ id: "ch_live", name: "cora", transport: "discord" }), isActive: () => true },
      log: () => {},
    });
    assert.deepEqual(Object.keys(orchestrator.engagements), ["ch_live"], "startup prunes null and empty engagements");
    assert.deepEqual(Object.keys(store2.value("conversationEngagements", {})), ["ch_live"], "pruned engagements are persisted");

    // Disengaging removes the channel key cleanly instead of writing null.
    orchestrator.saveEngagement("ch_live", null);
    assert.deepEqual(orchestrator.engagements, {});
    assert.deepEqual(store2.value("conversationEngagements", {}), {});
  } finally {
    store2.close();
  }
});

test("NOT-203 part 3: session links trace_id at trace open (survives killed reap) and boot sets ended_at on interrupted traces", async () => {
  const home = tempHome();
  const store1 = new Store(home);
  const traces = new Traces({ store: store1 });
  const agent = store1.createAgent({ name: "Radix", model: "ollama/test-model", tools: false });

  let openedTraceId = "";
  let releaseTurn;
  const turnStarted = new Promise((resolve) => { releaseTurn = resolve; });
  let finishTurn;
  const holdTurn = new Promise((resolve) => { finishTurn = resolve; });

  const llm = {
    capabilities: async () => ({ tools: false, vision: false }),
    isAgentic: () => false,
    compactAt: () => 100000,
    chat: async () => {
      releaseTurn();
      await holdTurn;
      return { text: "done", toolCalls: [] };
    },
  };
  const brain = new Brain({ store: store1, llm, boxes: {}, timezone: "Europe/Rome", log: () => {}, traces });
  const orchestrator = new Orchestrator({
    store: store1,
    discord: {},
    brain,
    channels: { info: () => ({ id: "ch_trace", name: "cora", transport: "discord" }), isActive: () => true },
    log: () => {},
  });

  const runningPromise = orchestrator.withSession(agent, "ch_trace", "chat", () => brain.loop({
    agent,
    mode: "chat",
    channel: { id: "ch_trace", name: "cora" },
    user: "Long running turn",
    computer: false,
    maxSteps: 2,
    deadline: Date.now() + 60_000,
    images: [],
    onTrace: (id) => { openedTraceId = id; },
  }));

  await turnStarted;
  assert.ok(openedTraceId, "trace started");

  const active = store1.activeThreadSession(agent.id, "ch_trace");
  assert.ok(active, "session is active");
  assert.equal(active.traceId, openedTraceId, "active session already links trace_id before the turn ends");

  // Simulate process restart/crash while turn is still running: reap kills session and Store boot interrupts running trace.
  const store2 = new Store(home);
  try {
    const sessionsAfterBoot = new ThreadSessions(store2);
    sessionsAfterBoot.reap();

    const killed = store2.threadSession(active.id);
    assert.equal(killed.status, "killed");
    assert.equal(killed.traceId, openedTraceId, "killed session retains its trace_id after restart");

    const interrupted = store2.trace(openedTraceId);
    assert.equal(interrupted.status, "interrupted");
    assert.ok(interrupted.endedAt, "boot recovery sets ended_at on traces marked interrupted");
    assert.ok(Number.isFinite(Date.parse(interrupted.endedAt)), "ended_at is a valid ISO timestamp");
  } finally {
    finishTurn();
    await runningPromise.catch(() => {});
    store2.close();
    store1.close();
  }
});
