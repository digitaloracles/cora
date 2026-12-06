import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Brain } from "../src/brain.js";
import { startCora } from "../src/main.js";
import { Memory, parseJsonObject } from "../src/memory.js";
import { ModelHealth } from "../src/model-health.js";
import { DEFAULT_SLEEP_CONCURRENCY, Scheduler } from "../src/scheduler.js";
import { Store } from "../src/store.js";
import { Traces } from "../src/traces.js";
import { fakeDocker, fakeOllama, tempHome, waitFor } from "./helpers.js";

test("disabling an agent or turning off its desktop stops its running container via PUT /api/agents/:id", async (t) => {
  const docker = fakeDocker();
  const ollama = await fakeOllama(async () => ({ content: "PASS" }));
  const home = tempHome();
  const app = startCora({
    home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-disable-box",
    discordToken: "", telegramToken: "", ollamaUrl: ollama.url, ollamaKey: "test-key", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse", botTokenFor: () => "",
    brainDatabaseUrl: "", brainEmbedUrl: "", docker: docker.path, startBoxes: false, schedulerTickMs: 3600000,
    ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(async () => {
    await app.stop();
    await ollama.close();
  });

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(base + "/api/login", { method: "POST", headers: { "X-Cora": "1", "Content-Type": "application/json" }, body: JSON.stringify({ password: "fixture-password" }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const agent = app.store.createAgent({ name: "Cross Analyst", model: "ollama/test-model", enabled: true, tools: true });

  const calls = () => {
    try { return readFileSync(docker.log, "utf8").trim().split("\n").filter(Boolean); }
    catch { return []; }
  };

  // Disable the agent via PUT /api/agents/:id -> should inspect & stop its running container.
  const disableRes = await fetch(`${base}/api/agents/${agent.id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Cora": "1", Cookie: cookie },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disableRes.status, 200);
  assert.equal((await disableRes.json()).enabled, false);
  await waitFor(() => calls().some((line) => line.startsWith(`stop -t 5 cora-box-${agent.id}`)), { what: "docker stop on agent disable" });

  // Re-enable, then switch off desktop tools -> should also stop the running container.
  const enableRes = await fetch(`${base}/api/agents/${agent.id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Cora": "1", Cookie: cookie },
    body: JSON.stringify({ enabled: true, tools: true }),
  });
  assert.equal(enableRes.status, 200);
  const stopsBefore = calls().filter((line) => line.startsWith(`stop -t 5 cora-box-${agent.id}`)).length;

  const noToolsRes = await fetch(`${base}/api/agents/${agent.id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Cora": "1", Cookie: cookie },
    body: JSON.stringify({ tools: false }),
  });
  assert.equal(noToolsRes.status, 200);
  await waitFor(
    () => calls().filter((line) => line.startsWith(`stop -t 5 cora-box-${agent.id}`)).length > stopsBefore,
    { what: "docker stop when tools are turned off" },
  );
});

test("startup stops any running container belonging to a disabled agent when startBoxes is active", async (t) => {
  const docker = fakeDocker();
  const ollama = await fakeOllama(async () => ({ content: "PASS" }));
  const home = tempHome();
  const seed = new Store(home);
  const disabled = seed.createAgent({ name: "Dormant", model: "ollama/test-model", enabled: false, tools: true });
  seed.close();

  const app = startCora({
    home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-boot-stop",
    discordToken: "", telegramToken: "", ollamaUrl: ollama.url, ollamaKey: "test-key", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse", botTokenFor: () => "",
    brainDatabaseUrl: "", brainEmbedUrl: "", docker: docker.path, startBoxes: true, schedulerTickMs: 3600000,
    ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(async () => {
    await app.stop();
    await ollama.close();
  });

  const calls = () => {
    try { return readFileSync(docker.log, "utf8").trim().split("\n").filter(Boolean); }
    catch { return []; }
  };
  await waitFor(() => calls().some((line) => line.startsWith(`stop -t 5 cora-box-${disabled.id}`)), { what: "docker stop on startup for disabled agent" });
});

test("nightly sleep runs with bounded concurrency (default 2), handles errors without stalling the queue, and stays idempotent per day", async (t) => {
  const store = new Store(tempHome());
  t.after(() => store.close());
  store.updateSettings({ sleepHour: 4 });

  const agents = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"].map((name) =>
    store.createAgent({ name, model: "ollama/test-model", enabled: true })
  );
  const disabled = store.createAgent({ name: "Off", model: "ollama/test-model", enabled: false });

  let inFlight = 0;
  let maxInFlight = 0;
  const started = [];
  const gates = new Map();
  const errors = [];

  const brain = {
    sleep: (agent) => {
      started.push(agent.id);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve, reject) => {
        gates.set(agent.id, {
          ok: () => { inFlight -= 1; resolve({ status: "done" }); },
          fail: (err) => { inFlight -= 1; reject(err); },
        });
      });
    },
  };

  const scheduler = new Scheduler({
    store,
    orchestrator: { threadWork: { has: () => false }, sessions: { blocking: () => null } },
    brain,
    timezone: "UTC",
    tickMs: 60000,
    log: (entry) => { if (entry.type === "error") errors.push(entry); },
  });
  assert.equal(scheduler.sleepConcurrency, DEFAULT_SLEEP_CONCURRENCY);

  const fourAm = new Date("2026-12-04T04:00:00Z");
  scheduler.tick(fourAm);

  // Only 2 agents start immediately; the disabled agent is never queued.
  assert.equal(maxInFlight, 2);
  assert.equal(inFlight, 2);
  assert.deepEqual(started, [agents[0].id, agents[1].id]);
  assert.ok(!started.includes(disabled.id));

  // A second tick in the same minute does not double-enqueue or exceed concurrency.
  scheduler.tick(new Date("2026-12-04T04:00:30Z"));
  assert.equal(inFlight, 2);
  assert.equal(started.length, 2);

  // Fail agent 0 -> queue continues smoothly and starts agent 2.
  gates.get(agents[0].id).fail(new Error("sleep boom"));
  await waitFor(() => started.includes(agents[2].id), { what: "third agent starts after first fails" });
  assert.equal(maxInFlight, 2);
  assert.equal(errors.length, 1);

  // Disable agent 3 while waiting in queue -> skipped when its turn arrives.
  store.updateAgent(agents[3].id, { enabled: false });

  // Finish agents 1 and 2 -> agent 3 is skipped, agent 4 starts and finishes.
  gates.get(agents[1].id).ok();
  gates.get(agents[2].id).ok();
  await waitFor(() => started.includes(agents[4].id), { what: "fifth agent starts skipping disabled fourth" });
  gates.get(agents[4].id).ok();
  await waitFor(() => inFlight === 0, { what: "all sleep runs finish" });

  assert.equal(maxInFlight, 2, "concurrency never exceeded 2");
  assert.deepEqual(started, [agents[0].id, agents[1].id, agents[2].id, agents[4].id]);

  // Another tick on the same day at 04:00 does not re-run already-slept agents.
  scheduler.tick(new Date("2026-12-04T04:00:45Z"));
  assert.equal(started.length, 4, "idempotent within the same day");
  scheduler.stop();
});

test("parseJsonObject tolerates trailing commas, fenced JSON blocks, and raw control chars without altering string contents (NOT-238)", () => {
  const trailingObjectComma = `{
  "core": "keep ,} and ,] literally",
  "diary": "Done.",
}`;
  assert.throws(() => JSON.parse(trailingObjectComma), /Expected double-quoted property name in JSON/);
  assert.equal(parseJsonObject(trailingObjectComma).diary, "Done.");

  const trailingComma = `{
  "core": "keep ,} and ,] literally",
  "add": [
    {"text": "fact one", "shared": false},
  ],
  "update": [],
  "remove": ["mem_1",],
  "diary": "Done.",
}`;
  assert.throws(() => JSON.parse(trailingComma), /Unexpected token/);
  const parsed = parseJsonObject(trailingComma);
  assert.equal(parsed.core, "keep ,} and ,] literally");
  assert.deepEqual(parsed.add, [{ text: "fact one", shared: false }]);
  assert.deepEqual(parsed.remove, ["mem_1"]);
  assert.equal(parsed.diary, "Done.");

  const fencedWithExtraBraces = `Here is the consolidation:\n\`\`\`json\n{"core": "line1\nline2", "add": [], "update": [], "remove": [], "diary": "ok",}\n\`\`\`\nNote: {ignore this}`;
  const fromFence = parseJsonObject(fencedWithExtraBraces);
  assert.equal(fromFence.core, "line1\nline2");
  assert.equal(fromFence.diary, "ok");

  assert.throws(() => parseJsonObject("plain text without object"), /no JSON object/);
  assert.throws(() => parseJsonObject('{"core": "broken" "diary": "nope"}'));
});

test("brain.sleep repairs trailing-comma JSON, retries once on broken JSON, falls back to brainBackups, and keeps output on error traces (NOT-238)", async (t) => {
  const makeFixture = (responses, { backups = [] } = {}) => {
    const store = new Store(tempHome());
    t.after(() => store.close());
    store.updateSettings({ brainBackups: backups });
    const agent = store.createAgent({ name: "Neo", model: "deepseek/martllm/deepseek/deepseek-v4-1-flash-1017-uncensored", enabled: true });
    const traces = new Traces({ store });
    const memory = new Memory(store);
    const modelHealth = new ModelHealth();
    const calls = [];
    const logs = [];
    const llm = {
      isAgentic: () => true,
      runAgent: async ({ model, prompt }) => {
        calls.push({ model, prompt });
        const next = responses.shift();
        if (!next) throw new Error("unexpected call");
        if (next instanceof Error) throw next;
        return typeof next === "string" ? { text: next } : next;
      },
    };
    const brain = new Brain({ store, llm, memory, traces, modelHealth, timezone: "Europe/Rome", log: (entry) => logs.push(entry) });
    return { store, agent, traces, modelHealth, calls, logs, brain };
  };

  // A. Trailing comma (the exact Neo failure) parses cleanly on the first attempt without retry.
  {
    const f = makeFixture([`{"core": "Nuova scheda", "add": [{"text": "Fatto A", "shared": false},], "update": [], "remove": [], "diary": "Notte ok.",}`]);
    const out = await f.brain.sleep(f.agent, { force: true });
    assert.equal(out.status, "done");
    assert.equal(out.added, 1);
    assert.equal(out.core, true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.store.agent(f.agent.id).core, "Nuova scheda");
  }

  // B. Unrecoverable JSON on first answer triggers one repair retry on the same model and succeeds.
  {
    const f = makeFixture([
      '{"core": "broken "quote" here", "diary": "bad"}',
      '{"core": "Scheda riparata", "add": [], "update": [], "remove": [], "diary": "Riparata."}',
    ]);
    const out = await f.brain.sleep(f.agent, { force: true });
    assert.equal(out.status, "done");
    assert.equal(out.core, true);
    assert.equal(f.calls.length, 2);
    assert.match(f.calls[1].prompt, /La tua risposta precedente non era JSON valido/);
    assert.equal(f.store.agent(f.agent.id).core, "Scheda riparata");
    const summary = f.store.traces(f.agent.id, 10).find((tr) => tr.kind === "sleep");
    const saved = f.store.trace(summary.id);
    assert.equal(saved.status, "done");
    assert.ok(saved.steps.some((step) => step.type === "note" && /JSON valido/.test(step.text)));
  }

  // C. Persistent invalid JSON saves output on the error trace, does not cool the primary model, and falls back to brainBackups.
  {
    const broken1 = '{"core": "bad "1""}';
    const broken2 = '{"core": "still bad "2""}';
    const f = makeFixture(
      [
        broken1,
        broken2,
        '{"core": "Scheda da riserva", "add": [{"text": "Salvato dal backup", "shared": false}], "update": [], "remove": [], "diary": "Riserva ok."}',
      ],
      { backups: [{ model: "deepseek/deepseek-flash", subscriptionId: "", credentialId: "" }] },
    );
    const out = await f.brain.sleep(f.agent, { force: true });
    assert.equal(out.status, "done");
    assert.equal(out.added, 1);
    assert.equal(f.calls.map((c) => c.model).length, 3);
    assert.deepEqual(f.calls.map((c) => c.model), [
      "deepseek/martllm/deepseek/deepseek-v4-1-flash-1017-uncensored",
      "deepseek/martllm/deepseek/deepseek-v4-1-flash-1017-uncensored",
      "deepseek/deepseek-flash",
    ]);
    assert.equal(f.modelHealth.isCooling({ model: f.agent.model, subscriptionId: "", credentialId: "" }), false, "invalid JSON does not trigger quota/auth cooldown");
    const sleepTraces = f.store.traces(f.agent.id, 10).filter((tr) => tr.kind === "sleep");
    const errTrace = sleepTraces.find((tr) => tr.status === "error");
    assert.ok(errTrace, "failed primary sleep trace is stored");
    assert.equal(errTrace.output, broken2, "failed sleep trace preserves raw output for debugging");
    assert.ok(f.logs.some((entry) => entry.type === "sleep" && /modello di riserva deepseek\/deepseek-flash/.test(entry.text)));
  }
});
