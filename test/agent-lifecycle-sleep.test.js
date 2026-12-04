import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { startCora } from "../src/main.js";
import { DEFAULT_SLEEP_CONCURRENCY, Scheduler } from "../src/scheduler.js";
import { Store } from "../src/store.js";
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
