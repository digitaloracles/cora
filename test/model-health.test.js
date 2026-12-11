import assert from "node:assert/strict";
import { test } from "node:test";
import { assessProgress } from "../src/agent-progress.js";
import { Brain } from "../src/brain.js";
import { Librarian } from "../src/librarian.js";
import {
  MAX_RESET_COOLDOWN_MS,
  MODEL_COOLDOWN_MS,
  ModelHealth,
  classifyModelFailure,
  parseModelResetAt,
} from "../src/model-health.js";

test("parses resetsAt from Muse 429 message, structured quota metadata, and retry-after", () => {
  const now = Date.parse("2026-12-04T08:00:00Z");
  const museError = new Error("muse: API error 429 [request_id=abc]: Subscription quota exhausted. Your usage window resets at 2026-12-07T00:00:00Z. (rate_limit_error)");
  assert.equal(classifyModelFailure(museError), "rate_limit");
  assert.equal(parseModelResetAt(museError, now), Date.parse("2026-12-07T00:00:00Z"));

  const qwenError = Object.assign(new Error("qwen: subscription credits used up"), {
    code: "QWEN_QUOTA_EXHAUSTED",
    quota: { resetsAt: "2026-12-04T08:05:00Z" },
  });
  assert.equal(classifyModelFailure(qwenError), "rate_limit");
  assert.equal(parseModelResetAt(qwenError, now), Date.parse("2026-12-04T08:05:00Z"));

  const retryError = new Error("429 too many requests (retry-after: 90s)");
  assert.equal(parseModelResetAt(retryError, now), now + 90_000);

  const farFuture = new Error("429 quota exhausted, resets at 2099-01-01T00:00:00Z");
  assert.equal(parseModelResetAt(farFuture, now), now + MAX_RESET_COOLDOWN_MS);
});

test("timeout classification cools timed-out models without false positives on timeout-free errors", () => {
  const health = new ModelHealth();
  const now = Date.parse("2026-12-04T08:00:00Z");
  assert.equal(classifyModelFailure(new Error("timeout-free failure")), "error");
  assert.equal(classifyModelFailure(new Error("muse: no answer within 20s")), "timeout");
  assert.equal(classifyModelFailure(Object.assign(new Error("aborted"), { name: "TimeoutError" })), "timeout");

  const primary = { model: "muse/muse-spark-1.3", subscriptionId: "", credentialId: "" };
  const sibling = { model: "muse/muse-wonder-1.0", subscriptionId: "", credentialId: "" };
  const backup = { model: "deepseek/deepseek-flash", subscriptionId: "", credentialId: "" };

  const { status, until } = health.noteFailure(primary, new Error("muse: no answer within 20s"), { timedOut: true, now });
  assert.equal(status, "timeout");
  assert.equal(until, now + MODEL_COOLDOWN_MS.timeout);
  assert.equal(health.isCooling(primary, now + 1000), true);
  assert.equal(health.isCooling(sibling, now + 1000), false, "timeout cools only the timed-out model, not another model on the same provider");
  assert.deepEqual(health.order([primary, backup], now + 1000).map((e) => e.model), ["deepseek/deepseek-flash", "muse/muse-spark-1.3"]);
  assert.deepEqual(health.order([primary, backup], now + MODEL_COOLDOWN_MS.timeout + 1).map((e) => e.model), ["muse/muse-spark-1.3", "deepseek/deepseek-flash"]);
});

test("Muse 429 quota exhaustion on librarian immediately cools disengagement, progress review, harness recovery, and sleep until resetsAt", async () => {
  const health = new ModelHealth();
  const resetIso = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
  const calls = [];
  const settings = {
    language: "it",
    decisionModel: "muse/muse-spark-1.3",
    decisionBackups: [{ model: "deepseek/deepseek-flash", subscriptionId: "", credentialId: "" }],
    brainModel: "muse/muse-wonder-1.0",
    brainBackups: [{ model: "deepseek/deepseek-flash", subscriptionId: "", credentialId: "" }],
  };
  const llm = {
    isAgentic: (model) => model.startsWith("muse/"),
    runAgent: async ({ model }) => {
      calls.push(model);
      if (model.startsWith("muse/")) {
        throw new Error(`muse: API error 429 [request_id=r1]: Subscription quota exhausted. Your usage window resets at ${resetIso}. (rate_limit_error)`);
      }
      throw new Error(`unexpected agentic ${model}`);
    },
    chat: async ({ model, messages }) => {
      calls.push(model);
      const sys = String(messages[0]?.content || "");
      if (sys.startsWith("Valuti il disingaggio")) return { text: '{"leave":[]}' };
      if (sys.startsWith("Valuti l'intenzione")) return { text: '{"intent":"continue","reply":""}' };
      if (sys.startsWith("Scrivi la condizione")) return { text: "Compito verificato." };
      if (sys.startsWith("Giudichi se un compito")) return { text: '{"met":true,"blocked":false,"reason":"OK"}' };
      if (sys.startsWith("Controlli un agente mentre lavora")) return { text: '{"blocked":false,"reason":""}' };
      if (sys.startsWith("Decidi come consegnare")) return { text: '{"mode":"voice","evidence":""}' };
      if (sys.includes("Valuti i progressi")) return { text: '{"loop":false,"reason":"Avanza.","evidence":[]}' };
      if (sys.includes("sostituire un harness")) return { text: '{"restart":false,"reason":"Non serve."}' };
      if (sys.includes("consolidamento della memoria")) return { text: '{"core":"","add":[],"update":[],"remove":[],"diary":"ok"}' };
      return { text: '{"pages":[]}' };
    },
  };

  // 1. Librarian hits Muse 429 once and falls back to deepseek-flash.
  const librarian = new Librarian({
    brain: {}, store: { settings }, llm, modelHealth: health,
    notify: async () => {}, messageOwner: async () => true,
  });
  const libOut = await librarian.think("Test prompt");
  assert.equal(libOut.text, '{"pages":[]}');
  assert.deepEqual(calls, ["muse/muse-wonder-1.0", "deepseek/deepseek-flash"]);
  calls.length = 0;

  // 2. Disengagement immediately skips muse/muse-spark-1.3 (same exhausted Muse subscription) with zero 429 and zero timeout.
  const brain = Object.assign(Object.create(Brain.prototype), {
    store: { settings: { ...settings, goalMode: true }, markSlept() {}, agent() { return null; } },
    timezone: "Europe/Rome",
    llm,
    modelHealth: health,
    log: () => {},
  });
  const leave = await brain.disengagement({ message: "continua pure", agents: [{ id: "ag_1", name: "Radix" }] });
  assert.deepEqual(leave, []);
  assert.deepEqual(calls, ["deepseek/deepseek-flash"], "disengagement jumps straight to healthy backup");
  calls.length = 0;

  const evalRes = await brain.evaluateMessage({ goal: "G", request: "R", messages: "ok", work: "", progress: "" });
  assert.equal(evalRes.intent, "continue");
  assert.deepEqual(calls, ["deepseek/deepseek-flash"], "evaluateMessage jumps straight to healthy backup");
  calls.length = 0;

  const goalRes = await brain.goalFor("Controlla il deploy");
  assert.equal(goalRes.goal, "Compito verificato.");
  assert.deepEqual(calls, ["deepseek/deepseek-flash"], "goalFor jumps straight to healthy backup");
  calls.length = 0;

  const checkRes = await brain.goalCheck("Compito verificato.", { answer: "Fatto", work: "ok" });
  assert.equal(checkRes.met, true);
  assert.deepEqual(calls, ["deepseek/deepseek-flash"], "goalCheck jumps straight to healthy backup");
  calls.length = 0;

  const blockRes = await brain.workBlockCheck("Compito verificato.", { answer: "In corso", work: "ok" });
  assert.equal(blockRes.blocked, false);
  assert.deepEqual(calls, ["deepseek/deepseek-flash"], "workBlockCheck jumps straight to healthy backup");
  calls.length = 0;

  const voiceMode = await brain.voiceReplyMode("Controlla il deploy");
  assert.equal(voiceMode, "voice");
  assert.deepEqual(calls, ["deepseek/deepseek-flash"], "voiceReplyMode jumps straight to healthy backup");
  calls.length = 0;

  // 3. Progress review immediately skips muse/muse-spark-1.3.
  const verdict = await assessProgress({
    llm, settings, health,
    agent: { id: "ag_1", name: "Radix" },
    channelId: "ch_1",
    request: "Verify fix",
    windows: [{ id: "w1", steps: [] }, { id: "w2", steps: [] }],
  });
  assert.equal(verdict.available, true);
  assert.equal(verdict.model, "deepseek/deepseek-flash");
  assert.deepEqual(calls, ["deepseek/deepseek-flash"], "progress judge jumps straight to healthy backup");
  calls.length = 0;

  // 4. Harness recovery immediately skips muse/muse-spark-1.3.
  const recovery = await brain.harnessRecovery({
    agent: { id: "ag_1", name: "Radix" },
    error: new Error("exit 1"),
    trace: { channelId: "ch_1", kind: "chat", prompt: "test", steps: [] },
  });
  assert.equal(recovery.model, "deepseek/deepseek-flash");
  assert.deepEqual(calls, ["deepseek/deepseek-flash"], "harness recovery jumps straight to healthy backup");
  calls.length = 0;

  // 5. Subsequent librarian batch also skips muse/muse-wonder-1.0.
  await librarian.think("Second batch");
  assert.deepEqual(calls, ["deepseek/deepseek-flash"], "next librarian batch skips exhausted Muse");
  calls.length = 0;

  // 6. Sleep for an agent on muse/muse-spark-1.3 skips straight to deepseek/deepseek-flash.
  const sleepEntries = health.order([
    { model: "muse/muse-spark-1.3", subscriptionId: "", credentialId: "" },
    ...settings.brainBackups,
  ]);
  assert.deepEqual(sleepEntries.map((e) => e.model), ["deepseek/deepseek-flash", "muse/muse-spark-1.3"]);

  // 7. After resetsAt passes, Muse returns to primary automatically.
  const afterReset = Date.parse(resetIso) + 1000;
  assert.equal(health.isCooling({ model: "muse/muse-spark-1.3", subscriptionId: "", credentialId: "" }, afterReset), false);
  assert.equal(health.isCooling({ model: "muse/muse-wonder-1.0", subscriptionId: "", credentialId: "" }, afterReset), false);
});

test("separate subscriptions are isolated and a timeout in assessProgress cools the primary for disengagement too", async () => {
  const health = new ModelHealth();
  const subA = { model: "muse/muse-spark-1.3", subscriptionId: "sub_a", credentialId: "" };
  const subB = { model: "muse/muse-spark-1.3", subscriptionId: "sub_b", credentialId: "" };
  health.noteFailure(subA, new Error("muse: API error 429: Subscription quota exhausted. Your usage window resets at 2026-12-07T00:00:00Z."), { now: Date.parse("2026-12-04T08:00:00Z") });
  assert.equal(health.isCooling(subA, Date.parse("2026-12-04T09:00:00Z")), true);
  assert.equal(health.isCooling(subB, Date.parse("2026-12-04T09:00:00Z")), false, "different subscription stays healthy");

  health.clearAccount("muse", "sub_a", "");
  assert.equal(health.isCooling(subA, Date.parse("2026-12-04T09:00:00Z")), false, "reconnecting clears account cooldown");

  // Timeout during progress review immediately cools that model for disengagement as well.
  const calls = [];
  const settings = {
    language: "it",
    decisionModel: "ollama/slow-primary",
    decisionBackups: [{ model: "ollama/fast-backup", subscriptionId: "", credentialId: "" }],
  };
  const llm = {
    isAgentic: () => false,
    chat: async ({ model, signal, messages }) => {
      calls.push(model);
      if (model === "ollama/slow-primary") {
        await new Promise((_, reject) => {
          const keepAlive = setTimeout(() => {}, 250);
          signal.addEventListener("abort", () => {
            clearTimeout(keepAlive);
            reject(signal.reason || Object.assign(new Error("timed out"), { name: "TimeoutError" }));
          }, { once: true });
        });
      }
      const sys = String(messages[0]?.content || "");
      if (sys.startsWith("Valuti il disingaggio")) return { text: '{"leave":[]}' };
      return { text: '{"loop":false,"reason":"ok","evidence":[]}' };
    },
  };
  const v = await assessProgress({
    llm, settings, health, timeoutMs: 25,
    agent: { id: "ag_1", name: "Radix" }, channelId: "ch_1", request: "work",
    windows: [{ id: "w1", steps: [] }, { id: "w2", steps: [] }],
  });
  assert.equal(v.available, true);
  assert.equal(v.attempts[0].status, "timeout");
  assert.deepEqual(calls, ["ollama/slow-primary", "ollama/fast-backup"]);
  calls.length = 0;

  const brain = Object.assign(Object.create(Brain.prototype), { store: { settings }, llm, modelHealth: health, log: () => {} });
  await brain.disengagement({ message: "ok vai", agents: [{ id: "ag_1", name: "Radix" }] });
  assert.deepEqual(calls, ["ollama/fast-backup"], "disengagement skips timed-out primary immediately");
});


test("NOT-300: ModelHealth distinguishes soft vs hard cooling, orders soft before hard, and runnable() skips hard-cooling entries", () => {
  const health = new ModelHealth();
  const now = Date.parse("2026-12-11T16:00:00Z");
  const muse = { model: "muse/muse-ember-1.1", subscriptionId: "", credentialId: "" };
  const deepseek = { model: "deepseek/deepseek-flash", subscriptionId: "", credentialId: "" };
  const qwen = { model: "qwen/qwen3.8-flash", subscriptionId: "", credentialId: "" };

  health.noteFailure(muse, new Error("muse: API error 429: Subscription quota exhausted. Your usage window resets at 2026-12-14T00:00:00Z."), { now });
  health.noteFailure(qwen, new Error("subscription da collegare"), { now });
  health.noteFailure(deepseek, new Error("The operation was aborted due to timeout"), { timedOut: true, now: now + 1000 });

  assert.equal(health.isHardCooling(muse, now + 5000), true, "explicit future resetsAt is hard cooling");
  assert.equal(health.isHardCooling(qwen, now + 5000), true, "authentication failure is hard cooling");
  assert.equal(health.isHardCooling(deepseek, now + 5000), false, "timeout is soft cooling");

  // Even when all entries are cooling, order() places soft-cooling (timeout) ahead of hard-cooling (auth/quota reset).
  assert.deepEqual(
    health.order([muse, deepseek, qwen], now + 5000).map((e) => e.model),
    ["deepseek/deepseek-flash", "qwen/qwen3.8-flash", "muse/muse-ember-1.1"],
  );
  // runnable() skips hard-cooling entries so decisionChain does not spam 429/auth errors on every timeout.
  assert.deepEqual(
    health.runnable([muse, deepseek, qwen], now + 5000).map((e) => e.model),
    ["deepseek/deepseek-flash"],
  );

  health.clearAccount("qwen", "", "");
  assert.equal(health.isHardCooling(qwen, now + 5000), false, "clearAccount clears hard cooling");
  assert.deepEqual(
    health.runnable([muse, deepseek, qwen], now + 5000).map((e) => e.model),
    ["qwen/qwen3.8-flash", "deepseek/deepseek-flash"],
  );
});
