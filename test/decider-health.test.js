import assert from "node:assert/strict";
import { test } from "node:test";
import { Brain } from "../src/brain.js";
import { assessProgress } from "../src/agent-progress.js";
import { DECIDER_OPS, DeciderHealth, percentile } from "../src/decider-health.js";
import { startCora } from "../src/main.js";
import { ModelHealth } from "../src/model-health.js";
import { Store } from "../src/store.js";
import { Traces } from "../src/traces.js";
import { CHANNEL, GUILD, MAIN_TOKEN, OWNER, fakeDiscord, fakeDocker, fakeOllama, tempHome, waitFor } from "./helpers.js";

test("ModelHealth.inspect distinguishes ready, soft cooldown, hard blocked, and resets on success", () => {
  const health = new ModelHealth();
  const primary = { model: "gemini/gemini-2.5-flash", subscriptionId: "sub_g1", credentialId: "" };
  const backup = { model: "claude/claude-haiku-4-5", subscriptionId: "sub_c1", credentialId: "" };
  const t0 = 1_700_000_000_000;

  assert.equal(health.inspect(primary, t0).state, "ready");
  assert.equal(health.inspect(primary, t0).remainingMs, 0);

  // Timeout puts entry in soft cooldown (10 min).
  health.noteFailure(primary, new Error("timed out waiting for reply"), { timedOut: true, now: t0 });
  const cooling = health.inspect(primary, t0 + 1000);
  assert.equal(cooling.state, "cooldown");
  assert.equal(cooling.status, "timeout");
  assert.equal(cooling.remainingMs, 10 * 60 * 1000 - 1000);
  assert.match(cooling.reason, /timed out/);

  // After cooldown passes, it returns to ready automatically.
  assert.equal(health.inspect(primary, t0 + 10 * 60 * 1000 + 1).state, "ready");

  // Authentication error puts account in hard blocked state.
  health.noteFailure(backup, new Error("401 unauthorized: not logged in"), { now: t0 });
  const blocked = health.inspect(backup, t0 + 5000);
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.status, "authentication");
  assert.equal(blocked.scope, "account");
  assert.ok(blocked.remainingMs > 0);

  // Success clears cooldown/block.
  health.noteSuccess(backup);
  assert.equal(health.inspect(backup, t0 + 6000).state, "ready");
});

test("DeciderHealth records all 8 operations, tracks fallback/timeout/p95, and computes conversation health", async () => {
  const home = tempHome();
  const store = new Store(home);
  const modelHealth = new ModelHealth();
  const events = [];
  const deciderHealth = new DeciderHealth({ store, modelHealth, emit: (event) => events.push(event) });
  const traces = new Traces({ store, emit: () => {} });

  store.updateSettings({
    goalMode: true,
    decisionModel: "ollama/decider-primary",
    decisionBackups: [{ model: "ollama/decider-backup", subscriptionId: "", credentialId: "" }],
  });
  const agent = store.createAgent({ name: "Radix", model: "ollama/worker" });

  let primaryFailMode = null;
  let goalCheckCount = 0;
  const llm = {
    isAgentic: () => false,
    chat: async ({ model, messages }) => {
      const system = String(messages[0]?.content || "");
      await new Promise((r) => setTimeout(r, 8));
      if (model === "ollama/decider-primary" && primaryFailMode === "timeout") {
        const err = new Error("timed out");
        err.timedOut = true;
        throw err;
      }
      if (model === "ollama/decider-primary" && primaryFailMode === "error") {
        throw new Error("502 bad gateway");
      }
      if (/Scrivi la condizione di completamento/.test(system)) return { text: "Tab Salute verificato.", usage: { in: 10, out: 5 } };
      if (/Giudichi se un compito è finito/.test(system)) {
        goalCheckCount += 1;
        return { text: JSON.stringify(goalCheckCount === 1 ? { met: false, blocked: false, reason: "Manca il test." } : { met: true, blocked: false, reason: "Verificato." }), usage: { in: 12, out: 6 } };
      }
      if (/Valuti l'intenzione/.test(system)) return { text: JSON.stringify({ intent: "status", reply: "In corso." }), usage: { in: 10, out: 4 } };
      if (/Controlli un agente mentre lavora/.test(system)) return { text: JSON.stringify({ blocked: false, reason: "" }), usage: { in: 10, out: 4 } };
      if (/Valuti il disingaggio/.test(system)) return { text: JSON.stringify({ leave: [] }), usage: { in: 10, out: 4 } };
      if (/Decidi se sostituire un harness/.test(system)) return { text: JSON.stringify({ restart: true, reason: "Processo terminato per crash." }), usage: { in: 10, out: 4 } };
      if (/Decidi come consegnare la risposta a un messaggio vocale/.test(system)) return { text: JSON.stringify({ mode: "voice", evidence: "" }), usage: { in: 10, out: 4 } };
      if (/Valuti i progressi di UN SOLO agente/.test(system)) {
        return { text: JSON.stringify({ loop: true, reason: "Stesso errore ripetuto.", evidence: ["w1", "w2"] }), usage: { in: 10, out: 4 } };
      }
      return { text: "{}", usage: { in: 1, out: 1 } };
    },
  };

  const brain = new Brain({ store, llm, boxes: {}, timezone: "Europe/Rome", traces, modelHealth, deciderHealth });

  // Active turn trace to link calls to.
  const activeTrace = traces.start({ agentId: agent.id, kind: "chat", channelId: "ch_1", model: agent.model, prompt: "test", system: "sys" });
  activeTrace.goal = "Tab Salute verificato.";

  // 1. goalFor (initial, attached to trace after creation)
  const gf = await brain.goalFor("Crea tab Salute", "", "", { agentId: agent.id, channelId: "ch_1" });
  assert.equal(gf.goal, "Tab Salute verificato.");
  assert.ok(gf.decider?.callId);
  deciderHealth.attachTrace(gf.decider.callId, activeTrace.id);

  // 2. goalCheck #1 -> retry
  const gc1 = await brain.goalCheck(gf.goal, { answer: "Fatto", work: "", agentId: agent.id, channelId: "ch_1", traceId: activeTrace.id });
  assert.equal(gc1.met, false);
  assert.equal(gc1.decider.outcome, "ok");

  // 3. goalCheck #2 with primary timeout -> fallback to backup + primary enters cooldown
  primaryFailMode = "timeout";
  const gc2 = await brain.goalCheck(gf.goal, { answer: "Verificato", work: "tests ok", agentId: agent.id, channelId: "ch_1", traceId: activeTrace.id });
  assert.equal(gc2.met, true);
  assert.equal(gc2.decider.outcome, "fallback");
  assert.equal(gc2.decider.model, "ollama/decider-backup");

  // 4. evaluateMessage while primary is in cooldown -> primary skipped, backup serves as fallback
  primaryFailMode = null;
  const ev = await brain.evaluateMessage({ goal: gf.goal, request: "stato?", messages: "Seb: a che punto?", work: "", progress: "", agentId: agent.id, channelId: "ch_1", traceId: activeTrace.id });
  assert.equal(ev.intent, "status");
  assert.equal(ev.decider.outcome, "fallback");
  assert.equal(ev.decider.model, "ollama/decider-backup");

  // Restore primary health to test remaining operations on primary.
  modelHealth.noteSuccess({ model: "ollama/decider-primary", subscriptionId: "", credentialId: "" });

  // 5. workBlockCheck
  const wb = await brain.workBlockCheck(gf.goal, { answer: "", work: "ok", agentId: agent.id, channelId: "ch_1", traceId: activeTrace.id });
  assert.equal(wb.blocked, false);

  // 6. disengagement
  const dis = await brain.disengagement({ message: "continua pure", agents: [agent], channelId: "ch_1" });
  assert.deepEqual(dis, []);

  // 7. harnessRecovery
  const hr = await brain.harnessRecovery({ agent, error: new Error("SIGSEGV"), trace: { id: activeTrace.id, channelId: "ch_1", kind: "chat", steps: [] } });
  assert.equal(hr.restart, true);
  assert.equal(hr.decider.op, "harnessRecovery");

  // 8. voiceReplyMode
  const vm = await brain.voiceReplyMode("Dimmi come va", { channelId: "ch_1" });
  assert.equal(vm, "voice");

  // 9. assessProgress (loop detected + pause saved)
  const ap = await assessProgress({
    llm,
    settings: store.settings,
    agent,
    channelId: "ch_1",
    request: "Fix",
    windows: [{ id: "w1", steps: [] }, { id: "w2", steps: [] }],
    health: modelHealth,
    deciderHealth,
    traceId: activeTrace.id,
  });
  assert.equal(ap.loop, true);
  assert.ok(ap.decider?.callId);
  brain.saveProgressPause(agent, "ch_1", ap);

  // Put primary back in cooldown to check live state in snapshot.
  modelHealth.noteFailure({ model: "ollama/decider-primary", subscriptionId: "", credentialId: "" }, new Error("timed out"), { timedOut: true });

  const snap = deciderHealth.snapshot({ window: "24h", traces, brain });
  assert.equal(snap.summary.totalCalls, 9);
  assert.equal(snap.summary.fallbackCalls, 2);
  assert.equal(snap.summary.errorCalls, 0);
  assert.equal(snap.summary.timeoutCalls, 0);
  assert.equal(snap.summary.status, "degraded");
  assert.equal(snap.summary.chainReady, 1);
  assert.equal(snap.summary.chainTotal, 2);

  // Every single one of the 8 canonical operations is recorded!
  for (const op of DECIDER_OPS) {
    const row = snap.operations.find((item) => item.op === op);
    assert.ok(row && row.calls >= 1, `expected at least 1 call for ${op}`);
  }

  // Chain live state and per-model metrics
  const primaryRow = snap.chain.find((row) => row.model === "ollama/decider-primary");
  const backupRow = snap.chain.find((row) => row.model === "ollama/decider-backup");
  assert.equal(primaryRow.role, "primary");
  assert.equal(primaryRow.state, "cooldown");
  assert.equal(primaryRow.timeouts, 1);
  assert.ok(primaryRow.skipped >= 1);
  assert.equal(backupRow.role, "backup");
  assert.equal(backupRow.state, "ready");
  assert.equal(backupRow.fallbacksIn, 2);

  // Conversations metrics
  assert.equal(snap.conversations.activeTurns.length, 1);
  assert.equal(snap.conversations.activeTurns[0].traceId, activeTrace.id);
  assert.ok(snap.conversations.activeTurns[0].deciderCalls >= 6);
  assert.equal(snap.conversations.goalChecks.total, 2);
  assert.equal(snap.conversations.goalChecks.met, 1);
  assert.equal(snap.conversations.goalChecks.retries, 1);
  assert.equal(snap.conversations.goalChecks.turnsWithRetries, 1);
  assert.equal(snap.conversations.recoveries.total, 1);
  assert.equal(snap.conversations.recoveries.restarted, 1);
  assert.equal(snap.conversations.pauses.activeCount, 1);
  assert.equal(snap.conversations.pauses.windowCount, 1);
  assert.equal(events.filter((e) => e.type === "decider").length, 9);

  // Percentile edge checks
  assert.equal(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95), 100);
  assert.equal(percentile([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2000], 95), 1900);

  activeTrace.finish({ status: "done", output: "ok" });
  store.close();
});

test("GET /api/decider/health requires auth, returns live telemetry, and trace notes retain decider metadata", async (t) => {
  const discord = await fakeDiscord();
  const ollama = await fakeOllama(async (body) => {
    const system = String(body.messages[0]?.content || "");
    if (/^Scrivi la condizione di completamento/.test(system)) return { content: "Rispondere con lo stato." };
    if (/^Giudichi se un compito è finito/.test(system)) return { content: JSON.stringify({ met: true, blocked: false, reason: "Fatto." }) };
    if (/^Valuti il disingaggio/.test(system)) return { content: JSON.stringify({ leave: [] }) };
    return { content: "Tutto a posto." };
  });
  const home = tempHome();
  const seed = new Store(home);
  seed.updateSettings({
    guildIds: [GUILD],
    ownerIds: [OWNER],
    goalMode: true,
    decisionModel: "ollama/decider-live",
    decisionBackups: [{ model: "ollama/decider-reserve", subscriptionId: "", credentialId: "" }],
  });
  seed.createAgent({ name: "Radix", model: "ollama/worker-live", tools: true });
  seed.close();

  const app = startCora({
    home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-salute",
    discordToken: MAIN_TOKEN, discordApi: discord.url, ollamaUrl: ollama.url, ollamaKey: "test-ollama-key", orcaKey: "",
    cloudUrl: "https://usecora.test", cloudKey: "", cloudSpace: "acme",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse",
    botTokenFor: () => "", docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000,
    ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(async () => {
    await app.stop();
    await Promise.all([discord.close(), ollama.close()]);
  });
  await waitFor(() => app.discord.state === "ready", { what: "gateway ready" });
  const base = `http://127.0.0.1:${app.server.address().port}`;

  // Unauthenticated request is rejected.
  const unauth = await fetch(`${base}/api/decider/health`);
  assert.equal(unauth.status, 401);

  // Login as owner.
  const login = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Cora": "1" },
    body: JSON.stringify({ password: "fixture-password" }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];

  // Trigger a real turn in Discord so goalFor + goalCheck run.
  discord.say({ content: "@Radix controlla lo stato del server" });
  await waitFor(async () => {
    const res = await fetch(`${base}/api/decider/health?window=1h`, { headers: { cookie } });
    const data = await res.json();
    return data.recentCalls.some((c) => c.op === "goalFor" && c.traceId) && data.conversations.activeTurns.length === 0;
  }, { what: "decider goalFor + trace linked", timeout: 10000 });

  const healthRes = await fetch(`${base}/api/decider/health?window=1h`, { headers: { cookie } });
  assert.equal(healthRes.status, 200);
  const data = await healthRes.json();
  assert.equal(data.window, "1h");
  assert.equal(data.chain.length, 2);
  assert.equal(data.chain[0].model, "ollama/decider-live");
  assert.equal(data.chain[0].state, "ready");
  assert.ok(data.summary.totalCalls >= 1);
  assert.ok(data.recentCalls.some((c) => c.op === "goalFor" && c.traceId));

  // Verify trace detail contains decider metadata on the goal note.
  const goalCall = data.recentCalls.find((c) => c.op === "goalFor" && c.traceId);
  const traceRes = await fetch(`${base}/api/traces/${goalCall.traceId}`, { headers: { cookie } });
  assert.equal(traceRes.status, 200);
  const trace = await traceRes.json();
  const goalNote = trace.steps.find((step) => step.type === "note" && step.decider?.op === "goalFor");
  assert.ok(goalNote, "expected Obiettivo note to carry decider metadata");
  assert.equal(goalNote.decider.model, "ollama/decider-live");
  assert.equal(typeof goalNote.decider.elapsedMs, "number");
});
