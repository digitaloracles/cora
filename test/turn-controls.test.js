import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Brain } from "../src/brain.js";
import { ToolBridge } from "../src/bridge.js";
import { ModelHealth } from "../src/model-health.js";
import { Store } from "../src/store.js";
import { noteChildPid, recoverHarness } from "../src/thread-sessions.js";
import { Traces } from "../src/traces.js";
import { tempHome } from "./helpers.js";

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

function mockDecisionBrain({ settings = {}, health = new ModelHealth(), onCall, logs = [] } = {}) {
  const fullSettings = {
    goalMode: true,
    defaultModel: "ollama/missing-default:1017",
    decisionModel: "muse/muse-ember-1.1",
    decisionSubscriptionId: "sub_primary",
    decisionCredentialId: "",
    decisionBackups: [
      { model: "deepseek/deepseek-flash", subscriptionId: "", credentialId: "cr_ds" },
      { model: "ollama/local-backup", subscriptionId: "", credentialId: "" },
    ],
    ...settings,
  };
  const llm = {
    isAgentic: (model) => !String(model).startsWith("ollama/"),
    runAgent: async (options) => onCall("runAgent", options),
    chat: async (options) => onCall("chat", options),
  };
  return Object.assign(Object.create(Brain.prototype), {
    store: { settings: fullSettings },
    llm,
    timezone: "Europe/Rome",
    modelHealth: health,
    log: (entry) => logs.push(entry),
  });
}

test("evaluateMessage, goalFor, goalCheck, workBlockCheck and voiceReplyMode use decisionChain (including agentic models), never defaultModel, and share modelHealth", async () => {
  const calls = [];
  const logs = [];
  const health = new ModelHealth();
  const resetIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const brain = mockDecisionBrain({
    health,
    logs,
    onCall: async (kind, options) => {
      calls.push({ kind, model: options.model, subscriptionId: options.subscriptionId, credentialId: options.credentialId, tools: options.tools });
      assert.notEqual(options.model, "ollama/missing-default:1017", "broken defaultModel must never be called");
      if (options.model === "muse/muse-ember-1.1") {
        throw new Error(`muse: API error 429: Subscription quota exhausted. Your usage window resets at ${resetIso}.`);
      }
      const sys = kind === "runAgent" ? options.system : options.messages[0].content;
      if (sys.startsWith("Valuti l'intenzione")) return { text: JSON.stringify({ intent: "stop", reply: "" }), usage: { in: 10, out: 5 } };
      if (sys.startsWith("Scrivi la condizione")) return { text: "Il deploy su staging è verificato.", usage: { in: 12, out: 8 } };
      if (sys.startsWith("Giudichi se un compito")) return { text: JSON.stringify({ met: true, blocked: false, reason: "Verificato." }), usage: { in: 15, out: 6 } };
      if (sys.startsWith("Controlli un agente mentre lavora")) return { text: JSON.stringify({ blocked: true, reason: "Manca la chiave API." }), usage: { in: 11, out: 6 } };
      if (sys.startsWith("Decidi come consegnare")) return { text: JSON.stringify({ mode: "text", evidence: "rispondimi per iscritto" }), usage: { in: 9, out: 4 } };
      throw new Error("unexpected prompt");
    },
  });

  // 1. First call hits Muse 429 -> logs error, cools Muse, falls back to agentic deepseek backup.
  const evalResult = await brain.evaluateMessage({ goal: "Deploy", request: "Deploy", messages: "seb: fermo stop", work: "", progress: "", agentId: "ag_1", channelId: "ch_1" });
  assert.equal(evalResult.intent, "stop");
  assert.deepEqual(calls.map((c) => [c.kind, c.model, c.credentialId]), [
    ["runAgent", "muse/muse-ember-1.1", ""],
    ["runAgent", "deepseek/deepseek-flash", "cr_ds"],
  ]);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].type, "error");
  assert.match(logs[0].text, /valutazione messaggio: muse\/muse-ember-1\.1:/);
  calls.length = 0;

  // 2. Subsequent controls skip cooled Muse immediately and run on agentic deepseek backup.
  const goal = await brain.goalFor("Verifica lo staging", "", "", { agentId: "ag_1", channelId: "ch_1" });
  assert.equal(goal.goal, "Il deploy su staging è verificato.");
  assert.deepEqual(calls.map((c) => [c.kind, c.model]), [["runAgent", "deepseek/deepseek-flash"]]);
  calls.length = 0;

  const check = await brain.goalCheck(goal.goal, { answer: "Fatto", work: "curl 200", agentId: "ag_1", channelId: "ch_1" });
  assert.equal(check.met, true);
  assert.equal(check.blocked, false);
  assert.deepEqual(calls.map((c) => c.model), ["deepseek/deepseek-flash"]);
  calls.length = 0;

  const block = await brain.workBlockCheck(goal.goal, { answer: "Serve chiave", work: "401", agentId: "ag_1", channelId: "ch_1" });
  assert.equal(block.blocked, true);
  assert.match(block.reason, /chiave API/);
  assert.deepEqual(calls.map((c) => c.model), ["deepseek/deepseek-flash"]);
  calls.length = 0;

  const mode = await brain.voiceReplyMode("Controlla lo staging e rispondimi per iscritto", { channelId: "ch_1" });
  assert.equal(mode, "text");
  assert.deepEqual(calls.map((c) => c.model), ["deepseek/deepseek-flash"]);
});

test("malformed outputs fall back across decisionChain, goalFor accepts NESSUNO without fallback, and strict goalCheck tries agent model before decisionChain", async () => {
  const calls = [];
  const logs = [];
  const brain = mockDecisionBrain({
    logs,
    onCall: async (kind, options) => {
      calls.push(options.model);
      const sys = kind === "runAgent" ? options.system : options.messages[0].content;
      if (sys.startsWith("Valuti l'intenzione")) {
        if (options.model === "muse/muse-ember-1.1") return { text: "not json" };
        if (options.model === "deepseek/deepseek-flash") return { text: JSON.stringify({ intent: "nonsense" }) };
        return { text: JSON.stringify({ intent: "status", reply: "In corso." }) };
      }
      if (sys.startsWith("Scrivi la condizione")) {
        if (options.model === "muse/muse-ember-1.1") return { text: "NESSUNO" };
        throw new Error("should not call backup after NESSUNO");
      }
      if (sys.startsWith("Giudichi se un compito")) {
        if (options.model === "codex/gpt-6.1-sol") throw new Error("Your workspace is out of credits");
        if (options.model === "muse/muse-ember-1.1") return { text: JSON.stringify({ met: "yes" }) };
        return { text: JSON.stringify({ met: true, blocked: false, reason: "Backup verified." }) };
      }
      throw new Error("unexpected");
    },
  });

  const evalRes = await brain.evaluateMessage({ goal: "X", request: "X", messages: "stato?", work: "", progress: "" });
  assert.equal(evalRes.intent, "status");
  assert.equal(evalRes.reply, "In corso.");
  assert.deepEqual(calls, ["muse/muse-ember-1.1", "deepseek/deepseek-flash", "ollama/local-backup"]);
  assert.equal(logs.length, 2);
  calls.length = 0;

  const chatGoal = await brain.goalFor("ciao come va?");
  assert.equal(chatGoal.goal, "");
  assert.deepEqual(calls, ["muse/muse-ember-1.1"], "NESSUNO is authoritative and does not trigger fallback");
  calls.length = 0;

  const strict = await brain.goalCheck("Verifica reminder", {
    answer: "Fatto",
    work: "ok",
    strict: true,
    agent: { id: "ag_nico", model: "codex/gpt-6.1-sol", subscriptionId: "sub_codex", credentialId: "", ollamaHost: "" },
  });
  assert.equal(strict.met, true);
  assert.equal(strict.reason, "Backup verified.");
  assert.deepEqual(calls, ["codex/gpt-6.1-sol", "muse/muse-ember-1.1", "deepseek/deepseek-flash"]);
});

test("agentic decision calls isolate recoverHarness and noteChildPid, and external abort cancels without cooling or falling back", async () => {
  let observedRecover = "unset";
  let observedPid = "unset";
  const calls = [];
  const logs = [];
  const health = new ModelHealth();
  const brain = mockDecisionBrain({
    health,
    logs,
    onCall: async (kind, options) => {
      calls.push(options.model);
      observedRecover = recoverHarness.getStore();
      observedPid = noteChildPid.getStore();
      if (options.model === "muse/muse-ember-1.1" && options.prompt.includes("ABORT_ME")) {
        await new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason || new Error("aborted")), { once: true });
        });
      }
      return { text: JSON.stringify({ intent: "continue", reply: "" }) };
    },
  });

  await recoverHarness.run(() => true, () => noteChildPid.run(() => {}, async () => {
    const res = await brain.evaluateMessage({ goal: "G", request: "R", messages: "ok", work: "", progress: "" });
    assert.equal(res.intent, "continue");
  }));
  assert.equal(observedRecover, null, "recoverHarness is cleared inside decision calls");
  assert.equal(observedPid, null, "noteChildPid is cleared inside decision calls");
  calls.length = 0;

  const controller = new AbortController();
  const pending = brain.evaluateMessage({ goal: "G", request: "R", messages: "ABORT_ME", work: "", progress: "" }, controller.signal);
  setTimeout(() => controller.abort(), 15);
  const aborted = await pending;
  assert.equal(aborted.intent, "continue");
  assert.equal(aborted.failed, false);
  assert.deepEqual(calls, ["muse/muse-ember-1.1"], "external abort stops immediately without calling backups");
  assert.equal(logs.length, 0, "external abort does not log a provider failure");
  assert.equal(health.isCooling({ model: "muse/muse-ember-1.1", subscriptionId: "sub_primary", credentialId: "" }), false);
});

test("real Brain.loop: broken defaultModel still honors stop via decisionChain, records unavailable evaluator clearly, and prepends in-flight messages ahead of 30KB tool output", async (t) => {
  const home = tempHome();
  const store = new Store(home);
  const traces = new Traces({ store });
  t.after(() => store.close());

  store.updateSettings({
    goalMode: true,
    defaultModel: "ollama/missing-default:1017",
    decisionModel: "muse/muse-ember-1.1",
    decisionBackups: [{ model: "deepseek/deepseek-flash", subscriptionId: "", credentialId: "" }],
  });
  const agent = store.createAgent({ name: "Nico", model: "ollama/worker-model", tools: true, chattiness: 0 });
  const bigBody = "line-of-test-output-0123456789abcdef\n".repeat(800);
  assert.ok(bigBody.length > 28000);

  let failAllDeciders = false;
  let deciderIntent = "update";
  const logs = [];
  const llm = {
    capabilities: () => ({ tools: true, vision: false }),
    compactAt: async () => 500000,
    isAgentic: (model) => !String(model).startsWith("ollama/"),
    runAgent: async ({ model, system }) => {
      if (failAllDeciders) throw new Error("all decision models offline");
      if (model === "muse/muse-ember-1.1") throw new Error("muse 503 unavailable");
      if (system.startsWith("Scrivi la condizione")) return { text: "Verifica ACD-73 senza duplicare lavoro." };
      if (system.startsWith("Valuti l'intenzione")) return { text: JSON.stringify({ intent: deciderIntent, reply: "" }) };
      if (system.startsWith("Giudichi se un compito")) return { text: JSON.stringify({ met: true, blocked: false, reason: "OK" }) };
      throw new Error(`unexpected agentic prompt on ${model}`);
    },
    chat: async ({ model, messages }) => {
      assert.equal(model, "ollama/worker-model", "defaultModel must never be used for decisions");
      const last = messages[messages.length - 1];
      if (last.role !== "tool") {
        return { text: "", toolCalls: [{ id: "tc_1", name: "shell", args: { command: "npm test" } }] };
      }
      return { text: "Fatto", toolCalls: [] };
    },
  };

  let shellReturned = "";
  const inboxQueue = [];
  const boxes = {
    ensure: async () => {},
    shell: async () => {
      inboxQueue.push(
        { id: "m1", at: Date.now(), kind: "owner", authorName: "sebnotseb", content: "@Nico ma l'avevamo già fatta questa" },
        { id: "m2", at: Date.now() + 1, kind: "owner", authorName: "sebnotseb", content: "https://discord.com/channels/1521874685690642564/1579758739718803548" },
        { id: "m3", at: Date.now() + 2, kind: "owner", authorName: "sebnotseb", content: "guarda qui" },
      );
      return { code: 0, output: bigBody };
    },
  };
  const origChat = llm.chat;
  llm.chat = async (opts) => {
    const last = opts.messages[opts.messages.length - 1];
    if (last.role === "tool") shellReturned = String(last.content);
    return origChat(opts);
  };

  const brain = new Brain({ store, llm, boxes, timezone: "Europe/Rome", log: (e) => logs.push(e), traces, modelHealth: new ModelHealth() });
  const result = await brain.loop({
    agent,
    mode: "chat",
    channel: { id: "ch_acd73", name: "ACD-73", place: "test" },
    user: "@Nico lavora a ACD-73",
    computer: true,
    task: true,
    goalRequest: "@Nico lavora a ACD-73",
    inbox: () => inboxQueue.splice(0),
    maxSteps: 6,
    deadline: Date.now() + 20000,
    images: [],
  });

  // 1. Goal was created via agentic decision backup despite broken defaultModel.
  const trace = traces.get(result.traceId);
  assert.equal(trace.goal, "Verifica ACD-73 senza duplicare lavoro.");
  // 2. In-flight messages + link appear at the VERY START before the 28KB+ shell output.
  assert.match(shellReturned, /^\[Nel frattempo nella chat\]/);
  const truncatedByGrok = shellReturned.slice(0, 19500);
  assert.ok(truncatedByGrok.includes("ma l'avevamo già fatta questa"), "first owner message survives 19.5KB tail truncation");
  assert.ok(truncatedByGrok.includes("1579758739718803548"), "Discord thread link survives 19.5KB tail truncation");
  assert.ok(truncatedByGrok.includes("guarda qui"), "follow-up message survives 19.5KB tail truncation");
  assert.ok(shellReturned.indexOf("[Nel frattempo nella chat]") < shellReturned.indexOf("[exit 0]"));
  // Trace still keeps raw tool output clean.
  const toolStep = trace.steps.find((s) => s.type === "tool" && s.name === "shell");
  assert.ok(toolStep.ok);
  assert.ok(toolStep.result.startsWith("[exit 0]"));

  // 3. Stop during work aborts via decisionChain even with broken defaultModel.
  deciderIntent = "stop";
  const stopQueue = [];
  boxes.shell = async () => {
    stopQueue.push({ id: "m_stop", at: Date.now(), kind: "owner", authorName: "sebnotseb", content: "fermo, basta così" });
    await new Promise((r) => setTimeout(r, 150));
    return { code: 0, output: "done" };
  };
  const stopped = await brain.loop({
    agent,
    mode: "chat",
    channel: { id: "ch_stop", name: "ACD-73", place: "test" },
    user: "@Nico lavora",
    computer: true,
    task: true,
    goalRequest: "@Nico lavora",
    inbox: () => stopQueue.splice(0),
    maxSteps: 6,
    deadline: Date.now() + 20000,
    images: [],
  });
  assert.equal(stopped.stopped, true, "owner stop aborts turn through decisionChain");

  // 4. Total evaluator failure logs errors and records unavailability in trace (never fake 'continue').
  failAllDeciders = true;
  const failQueue = [];
  boxes.shell = async () => {
    failQueue.push({ id: "m_fail", at: Date.now(), kind: "owner", authorName: "sebnotseb", content: "fermo" });
    return { code: 0, output: "short output" };
  };
  const degraded = await brain.loop({
    agent,
    mode: "chat",
    channel: { id: "ch_fail", name: "ACD-73", place: "test" },
    user: "@Nico lavora",
    computer: true,
    task: true,
    goalRequest: "@Nico lavora",
    inbox: () => failQueue.splice(0),
    maxSteps: 6,
    deadline: Date.now() + 20000,
    images: [],
  });
  const degradedTrace = traces.get(degraded.traceId);
  assert.ok(
    degradedTrace.steps.some((s) => s.type === "note" && /Valutazione messaggio non disponibile/.test(s.text)),
    "trace records evaluator unavailability explicitly instead of faking a continue verdict",
  );
  assert.ok(logs.some((e) => e.type === "error" && /valutazione messaggio:/.test(e.text)));
});

test("ToolBridge (/tools/call and /mcp) and mcp-server preserve explicit isError when notices are prepended to tool output", async (t) => {
  const bridge = new ToolBridge();
  const url = await bridge.start();
  t.after(() => bridge.stop());

  const run = bridge.register({
    tools: [
      { name: "fail_tool", description: "fails", parameters: { type: "object", properties: {} } },
      { name: "ok_tool", description: "succeeds", parameters: { type: "object", properties: {} } },
    ],
    execute: async (name) => {
      if (name === "fail_tool") {
        return { text: "[Nel frattempo nella chat]\n[09:25] seb: guarda qui\n\nerror: permission denied", isError: true };
      }
      return { text: "error: quoted in owner message\n\n[exit 0]\nall green", isError: false };
    },
  });
  t.after(() => run.dispose());

  // 1. /tools/call preserves boolean isError
  const callFail = await fetch(`${url}/tools/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${run.token}` },
    body: JSON.stringify({ name: "fail_tool", arguments: {} }),
  }).then((r) => r.json());
  assert.equal(callFail.isError, true);
  assert.match(callFail.text, /^\[Nel frattempo nella chat\]/);

  const callOk = await fetch(`${url}/tools/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${run.token}` },
    body: JSON.stringify({ name: "ok_tool", arguments: {} }),
  }).then((r) => r.json());
  assert.equal(callOk.isError, false);

  // 2. /mcp Streamable HTTP preserves explicit isError
  const mcpCall = async (name) => fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${run.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
  }).then((r) => r.json());

  const mcpFail = await mcpCall("fail_tool");
  assert.equal(mcpFail.result.isError, true, "/mcp keeps isError:true even when text begins with prepended notice");
  const mcpOk = await mcpCall("ok_tool");
  assert.equal(mcpOk.result.isError, false, "/mcp keeps isError:false even when prepended text starts with 'error:'");

  // 3. src/mcp-server.js stdio JSON-RPC preserves explicit isError
  const child = spawn(process.execPath, [join(SRC_DIR, "mcp-server.js")], {
    env: { ...process.env, CORA_BRIDGE_URL: url, CORA_BRIDGE_TOKEN: run.token },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  let buffer = "";
  const replies = [];
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) replies.push(JSON.parse(line));
    }
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fail_tool", arguments: {} } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ok_tool", arguments: {} } }) + "\n");
  const deadline = Date.now() + 5000;
  while (replies.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.equal(replies.length, 2);
  assert.equal(replies.find((r) => r.id === 1).result.isError, true, "mcp-server preserves isError:true");
  assert.equal(replies.find((r) => r.id === 2).result.isError, false, "mcp-server preserves isError:false");
});

test("Brain.loop tool failure with prepended in-flight notice keeps isError:true across runAgent execute bridge", async (t) => {
  const home = tempHome();
  const store = new Store(home);
  const traces = new Traces({ store });
  t.after(() => store.close());

  store.updateSettings({
    goalMode: false,
    defaultModel: "ollama/missing-default:1017",
    decisionModel: "ollama/decider",
    decisionBackups: [],
  });
  const agent = store.createAgent({ name: "Nico", model: "deepseek/deepseek-flash", tools: true, chattiness: 0 });
  const inboxQueue = [];
  let executedOutput = null;
  const llm = {
    capabilities: () => ({ tools: true, vision: false }),
    compactAt: async () => 500000,
    isAgentic: (model) => !String(model).startsWith("ollama/"),
    chat: async ({ model, messages }) => {
      assert.equal(model, "ollama/decider");
      if (messages[0].content.startsWith("Valuti l'intenzione")) return { text: JSON.stringify({ intent: "update", reply: "" }) };
      throw new Error("unexpected chat");
    },
    runAgent: async ({ model, execute }) => {
      assert.equal(model, "deepseek/deepseek-flash");
      inboxQueue.push({ id: "m_err", at: Date.now(), kind: "owner", authorName: "sebnotseb", content: "fermati sul DB e controlla il link" });
      executedOutput = await execute("shell", { command: "broken" });
      return { text: "Errore gestito." };
    },
  };
  const boxes = {
    ensure: async () => {},
    shell: async () => { throw new Error("permission denied on host"); },
  };
  const brain = new Brain({ store, llm, boxes, timezone: "Europe/Rome", log: () => {}, traces, modelHealth: new ModelHealth() });
  const res = await brain.loop({
    agent,
    mode: "chat",
    channel: { id: "ch_err", name: "ACD-73", place: "test" },
    user: "Controlla",
    computer: true,
    task: true,
    goalRequest: "Controlla",
    inbox: () => inboxQueue.splice(0),
    maxSteps: 4,
    deadline: Date.now() + 20000,
    images: [],
  });
  assert.equal(res.text, "Errore gestito.");
  assert.equal(executedOutput.isError, true, "prepended notice preserves isError:true for failed tool");
  assert.match(executedOutput.text, /^\[Nel frattempo nella chat\][\s\S]*fermati sul DB e controlla il link[\s\S]*error: permission denied on host/);
});
