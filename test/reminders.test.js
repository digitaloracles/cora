import assert from "node:assert/strict";
import { test } from "node:test";
import { startCora } from "../src/main.js";
import { Scheduler } from "../src/scheduler.js";
import { Store } from "../src/store.js";
import { Traces } from "../src/traces.js";
import { executeTool } from "../src/tools.js";
import { fakeDocker, fakeOllama, tempHome, waitFor } from "./helpers.js";

async function fixture(t, { home = tempHome(), reply, judge } = {}) {
  const control = { reply: reply || (() => ({ content: "Controllo completato." })), judge: judge || (() => JSON.stringify({ met: true, reason: "Risultato confermato dagli strumenti." })) };
  const ollama = await fakeOllama((body) => /^Giudichi se/.test(body.messages[0]?.content || "")
    ? { content: control.judge(body) } : control.reply(body));
  const app = startCora({ home, host: "127.0.0.1", port: 0, adminPassword: "fixture-password", sessionKey: "fixture-session", insecureCookies: true,
    useResidentSubscriptions: false, cloudUrl: "", cloudKey: "", cloudSpace: "", discordToken: "", telegramToken: "", botTokenFor: () => "",
    ollamaUrl: ollama.url, ollamaKey: "fixture-key", orcaKey: "", claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes",
    ownerInstructions: "/missing/AGENTS.md", sshAuthorizedKeys: "/missing/keys", docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000 });
  await app.ready;
  app.store.updateSettings({ defaultModel: "ollama/test-model", maxAgentTurns: 0 });
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await app.stop(); await ollama.close(); } };
  t.after(stop);
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(base + "/api/login", { method: "POST", headers: { "X-Cora": "1", "Content-Type": "application/json" }, body: JSON.stringify({ password: "fixture-password" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const request = async (path, { method = "GET", body, auth = true, csrf = true } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(auth ? { Cookie: cookie } : {}), ...(csrf ? { "X-Cora": "1" } : {}), "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  const agent = app.store.createAgent({ name: "Rina", model: "ollama/test-model", tools: false, chattiness: 0 });
  const create = async (extra = {}) => {
    const result = await request(`/api/agents/${agent.id}/routines`, { method: "POST", body: { kind: "reminder", name: "Consegna", runAt: "2050-02-03T09:30:00+01:00", channelId: `web-${agent.id}`, prompt: "Controlla la ricevuta e riporta il risultato.", ...extra } });
    assert.equal(result.status, 201);
    return result.data;
  };
  return { app, home, agent, create, request, control, stop };
}

test("a reminder runs once, checks real evidence even with goal mode off, and persists in the archive", async (t) => {
  const f = await fixture(t);
  let steps = 0;
  f.control.reply = () => ++steps === 1 ? { tool_calls: [{ function: { name: "remember", arguments: { fact: "Ricevuta ORBIT controllata: esito positivo." } } }] } : { content: "Ricevuta ORBIT verificata." };
  f.control.judge = (body) => {
    assert.match(body.messages[1].content, /remember[\s\S]*Ricevuta ORBIT controllata/);
    assert.match(body.messages[1].content, /Messaggio finale effettivamente consegnato/);
    return JSON.stringify({ met: true, reason: "Ricevuta confermata." });
  };
  const reminder = await f.create();
  assert.equal(f.app.store.settings.goalMode, false);
  assert.equal((await f.request(`/api/routines/${reminder.id}/run`, { method: "POST" })).status, 202);
  await waitFor(() => f.app.store.routine(reminder.id, { archived: true }).archiveReason === "completed");
  assert.equal((await f.request(`/api/routines/${reminder.id}/run`, { method: "POST" })).status, 404);
  assert.equal((await f.app.orchestrator.runRoutine(reminder)).status, "archived");
  f.app.scheduler.tick(new Date("2051-01-01T09:00:00Z"));
  assert.equal(steps, 2);
  const history = (await f.request(`/api/routines/history?agentId=${f.agent.id}`)).data;
  assert.equal(history.total, 1);
  assert.equal(history.items[0].status, "completed");
  assert.equal(history.items[0].verification.met, true);
  assert.ok(history.items[0].traceId);
  assert.ok(history.items[0].verification.traceId);
  await f.stop();
  const reopened = new Store(f.home);
  try { assert.equal(reopened.routines().length, 0); assert.equal(reopened.routineArchive().total, 1); assert.equal(reopened.routineHistory().items[0].output, "Ricevuta ORBIT verificata."); }
  finally { reopened.close(); }
});

test("an unsuccessful reminder remains open, never automatically repeats, and a manual retry retains both attempts", async (t) => {
  const f = await fixture(t, { judge: () => JSON.stringify({ met: false, reason: "La ricevuta non c'è." }) });
  const reminder = await f.create({ runAt: "2020-01-01T09:00:00Z" });
  assert.equal((await f.app.orchestrator.runRoutine(reminder)).status, "unverified");
  assert.ok(f.app.store.routine(reminder.id));
  for (let minute = 0; minute < 3; minute++) f.app.scheduler.tick(new Date(`2050-02-03T10:0${minute}:00Z`));
  assert.equal(f.app.store.routineHistory().total, 1);
  f.control.judge = () => JSON.stringify({ met: true, reason: "Ricevuta presente." });
  assert.equal((await f.app.orchestrator.runRoutine(reminder, { manual: true })).status, "completed");
  assert.deepEqual(f.app.store.routineHistory().items.map((run) => run.status), ["completed", "unverified"]);
});

test("a missing verifier, invalid verdict or owner dependency never becomes a successful reminder", async (t) => {
  const f = await fixture(t);
  for (const output of ["not JSON", JSON.stringify({ met: true, blocked: true, reason: "Verdetto contraddittorio." }), JSON.stringify({ met: false, blocked: true, reason: "Serve un permesso." })]) {
    f.control.judge = () => output;
    const reminder = await f.create({ name: output.slice(0, 12) });
    assert.equal((await f.app.orchestrator.runRoutine(reminder)).status, "blocked");
    assert.equal(f.app.store.routine(reminder.id).archivedAt, null);
  }
  const reminder = await f.create({ name: "Provider offline" });
  const chat = f.app.llm.chat.bind(f.app.llm);
  f.app.llm.chat = (options) => /^Giudichi se/.test(options.messages[0]?.content || "") ? Promise.reject(new Error("fixture verifier unavailable")) : chat(options);
  assert.equal((await f.app.orchestrator.runRoutine(reminder)).status, "blocked");
  assert.equal(f.app.store.routineArchive().total, 0);
});

test("busy threads defer reminders without consuming them, then overdue reminders execute exactly once", async (t) => {
  const f = await fixture(t);
  const reminder = await f.create({ runAt: "2020-01-01T09:00:00Z" });
  f.app.orchestrator.threadWork.set(reminder.channelId, f.agent.id);
  f.app.scheduler.tick(new Date("2050-01-01T12:01:00Z"));
  assert.equal(f.app.store.routine(reminder.id).lastStatus, "skipped");
  assert.equal(f.app.store.routineHistory().items[0].status, "skipped");
  f.app.orchestrator.threadWork.delete(reminder.channelId);
  f.app.scheduler.tick(new Date("2050-01-01T12:02:00Z"));
  f.app.scheduler.tick(new Date("2050-01-01T12:03:00Z"));
  await waitFor(() => f.app.store.routine(reminder.id, { archived: true }).archiveReason === "completed");
  assert.deepEqual(f.app.store.routineHistory().items.map((run) => run.status), ["completed", "skipped"]);
});

test("archiving during execution cancels stale tools and preserves the task and its stopped attempt", async (t) => {
  const f = await fixture(t);
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  f.control.reply = async () => { entered.resolve(); await gate.promise; return { tool_calls: [{ function: { name: "remember", arguments: { fact: "STALE ACTION" } } }] }; };
  const reminder = await f.create();
  const pending = f.app.orchestrator.runRoutine(reminder);
  await entered.promise;
  await f.request(`/api/routines/${reminder.id}`, { method: "DELETE" });
  gate.resolve();
  assert.equal((await pending).status, "stopped");
  assert.equal(f.app.store.routineArchive().items[0].archiveReason, "cancelled");
  assert.equal(f.app.store.routineHistory().items[0].status, "stopped");
  assert.ok(!f.app.store.memories(f.agent.id).some((item) => item.text === "STALE ACTION"));
});

test("agents can create reminders and search only their own persisted executions without computer access", async (t) => {
  const f = await fixture(t);
  const ctx = { agent: f.agent, store: f.app.store, channelId: `web-${f.agent.id}`, channelLabel: (id) => id, formatWhen: (date) => new Date(date).toISOString() };
  assert.match((await executeTool({ name: "set_reminder", args: { name: "Richiamo", run_at: "2050-02-03T09:00:00Z", prompt: "Ricordami ORBIT." } }, ctx)).text, /created/);
  const reminder = f.app.store.routines(f.agent.id)[0];
  await f.app.orchestrator.runRoutine(reminder);
  const other = f.app.store.createAgent({ name: "Altro" });
  const foreign = f.app.store.createRoutine(other.id, { kind: "reminder", name: "PRIVATE OTHER", runAt: "2050-01-01T00:00:00Z", prompt: "Private", channelId: "web" });
  f.app.store.recordRoutineRun(foreign.id, "error", "PRIVATE OTHER");
  const history = await executeTool({ name: "routine_history", args: { query: "Richiamo", agentId: other.id } }, ctx);
  assert.equal(JSON.parse(history.text).total, 1);
  assert.ok(!history.text.includes("PRIVATE OTHER"));
  assert.equal(JSON.parse((await executeTool({ name: "routine_history", args: { archived: true } }, ctx)).text).items[0].archiveReason, "completed");
  assert.equal((await executeTool({ name: "set_reminder", args: { id: foreign.id, enabled: false } }, ctx)).text.startsWith("error:"), true);
});

test("an agent reads a long routine whole before changing it, and an earlier run gives back the prompt it replaced", async (t) => {
  const f = await fixture(t);
  const ctx = { agent: f.agent, store: f.app.store, channelId: `web-${f.agent.id}`, channelLabel: (id) => id, formatWhen: (date) => new Date(date).toISOString() };
  const rules = Array.from({ length: 30 }, (_, index) => `Regola ${index + 1}: controlla Instagram e TikTok per la fascia ${index + 1}.`).join("\n");
  const prompt = `${rules}\nPubblica anche su X ogni fascia.\nULTIMA RIGA OPERATIVA: niente Dossier.`;
  assert.ok(prompt.length > 1500);
  assert.match((await executeTool({ name: "set_routine", args: { name: "Giro AW", schedule: "0 3 * * *", prompt } }, ctx)).text, /created/);
  const routine = f.app.store.routines(f.agent.id)[0];
  const listed = (await executeTool({ name: "list_routines", args: {} }, ctx)).text;
  assert.doesNotMatch(listed, /ULTIMA RIGA OPERATIVA/);
  assert.match(listed, new RegExp(`\\(\\+${prompt.length - 300} characters: list_routines with id "${routine.id}" shows all of it\\)`));
  const whole = (await executeTool({ name: "list_routines", args: { id: routine.id } }, ctx)).text;
  assert.ok(whole.endsWith(prompt), "the whole prompt, to the last line");
  assert.match(whole, new RegExp(`prompt \\(${prompt.length} characters, complete\\)`));
  await f.app.orchestrator.runRoutine(routine);
  // The precise edit the owner asked for: one line out, every other line kept.
  const edited = prompt.replace("Pubblica anche su X ogni fascia.\n", "");
  assert.match((await executeTool({ name: "set_routine", args: { id: routine.id, prompt: edited } }, ctx)).text, /updated/);
  assert.equal(f.app.store.routine(routine.id).prompt, edited);
  const past = JSON.parse((await executeTool({ name: "routine_history", args: { routine_id: routine.id, full: true } }, ctx)).text);
  assert.equal(past.items.length, 1);
  assert.equal(past.items[0].prompt, prompt, "the run kept the prompt it ran with, whole");
  const short = JSON.parse((await executeTool({ name: "routine_history", args: { routine_id: routine.id } }, ctx)).text);
  assert.match(short.items[0].prompt, /… \(\+\d+ characters: ask again with full\)$/);
  const other = f.app.store.createAgent({ name: "Altro" });
  const foreign = f.app.store.createRoutine(other.id, { name: "PRIVATE OTHER", schedule: "0 9 * * *", prompt: "Private", channelId: "web" });
  assert.equal((await executeTool({ name: "list_routines", args: { id: foreign.id } }, ctx)).text, "error: you have no routine with that id");
  assert.equal(JSON.parse((await executeTool({ name: "routine_history", args: { routine_id: foreign.id, full: true } }, ctx)).text).total, 0);
});

test("archive API enforces auth and CSRF, validates exact dates, paginates and retains results after agent removal", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request("/api/routines/history", { auth: false })).status, 401);
  assert.equal((await f.request("/api/routines/archive", { auth: false })).status, 401);
  const path = `/api/agents/${f.agent.id}/routines`;
  const body = { kind: "reminder", name: "Bad", prompt: "Check", channelId: "web", runAt: "tomorrow" };
  assert.equal((await f.request(path, { method: "POST", body, csrf: false })).status, 403);
  for (const runAt of ["tomorrow", "2050-01-01T12:00", "2050-13-01T12:00:00Z", "2050-02-31T12:00:00Z", "2050-01-01T24:00:00Z"]) assert.equal((await f.request(path, { method: "POST", body: { ...body, runAt } })).status, 400);
  for (let index = 0; index < 3; index++) {
    const routine = await f.create({ kind: "routine", name: "Legacy " + index, schedule: "0 9 * * *" });
    await f.app.orchestrator.runRoutine(routine);
    await f.request(`/api/routines/${routine.id}`, { method: "DELETE" });
  }
  const page = (await f.request("/api/routines/history?kind=routine&limit=2&offset=1&query=Legacy")).data;
  assert.equal(page.total, 3); assert.equal(page.items.length, 2);
  f.app.store.deleteAgent(f.agent.id);
  assert.equal(f.app.store.routineHistory().total, 3);
  assert.equal(f.app.store.routineArchive().total, 3);
  assert.equal(f.app.store.routineArchive().items[0].agentName, "Rina");
});

test("restart resumes a persisted reminder from its evidence rather than firing a fresh occurrence", async (t) => {
  const home = tempHome(), seed = new Store(home);
  const agent = seed.createAgent({ name: "Ripresa", tools: false, model: "ollama/test-model" });
  seed.updateSettings({ defaultModel: "ollama/test-model", maxAgentTurns: 0 });
  const reminder = seed.createRoutine(agent.id, { kind: "reminder", name: "Già spedito", runAt: "2020-01-01T00:00:00Z", prompt: "Controlla la ricevuta, non spedire due volte.", channelId: `web-${agent.id}` });
  const run = seed.beginRoutineRun(reminder);
  const traces = new Traces({ store: seed });
  const trace = traces.start({ agentId: agent.id, kind: "reminder", channelId: reminder.channelId, model: agent.model, prompt: `[Attività programmata: ${reminder.id}]\nCompito:\nControlla la ricevuta.` });
  trace.add({ type: "tool", name: "say", args: { text: "Spedito" }, result: "RECEIPT_42 already sent", ok: true });
  seed.saveTrace(trace); seed.attachRoutineTrace(run.id, trace.id); seed.close();
  let resumed = false;
  const f = await fixture(t, { home, reply: (body) => { assert.match(body.messages[1].content, /Cora si è riavviata[\s\S]*RECEIPT_42 already sent/); resumed = true; return { content: "Ricevuta presente, nessuna nuova spedizione." }; } });
  await waitFor(() => f.app.store.routine(reminder.id, { archived: true }).archiveReason === "completed");
  assert.ok(resumed);
  assert.equal(f.app.store.routineHistory({ agentId: agent.id }).total, 1);
  assert.equal(f.app.store.routineHistory({ agentId: agent.id }).items[0].id, run.id);
});

test("concurrent manual requests share one attempt and rescheduling cannot archive or consume the new occurrence", async (t) => {
  const f = await fixture(t);
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  f.control.reply = async () => { entered.resolve(); await gate.promise; return { content: "Old invocation." }; };
  const reminder = await f.create();
  await Promise.all([1, 2].map(() => f.request(`/api/routines/${reminder.id}/run`, { method: "POST" })));
  await entered.promise;
  assert.equal(f.app.store.pendingRoutineRuns().length, 1);
  await f.request(`/api/routines/${reminder.id}`, { method: "PUT", body: { runAt: "2055-01-01T10:00:00Z" } });
  gate.resolve();
  await waitFor(() => !f.app.orchestrator.threadWork.has(reminder.channelId));
  assert.equal(f.app.store.routine(reminder.id).runAt, "2055-01-01T10:00:00.000Z");
  assert.equal(f.app.store.routine(reminder.id).lastStatus, null);
  assert.equal(f.app.store.routineArchive().total, 0);
  f.control.reply = () => ({ content: "New invocation verified." });
  assert.equal((await f.app.orchestrator.runRoutine(reminder, { manual: true })).status, "completed");
  assert.deepEqual(f.app.store.routineHistory().items.map((run) => run.status), ["completed", "stopped"]);
});

test("a stop written while offline prevents scheduler recovery of an interrupted reminder", async (t) => {
  const home = tempHome(), seed = new Store(home);
  const agent = seed.createAgent({ name: "Ripresa", tools: false, model: "ollama/test-model" });
  const reminder = seed.createRoutine(agent.id, { kind: "reminder", name: "Stop offline", runAt: "2020-01-01T00:00:00Z", prompt: "Check receipt.", channelId: `web-${agent.id}` });
  const run = seed.beginRoutineRun(reminder);
  const trace = new Traces({ store: seed }).start({ agentId: agent.id, kind: "reminder", channelId: reminder.channelId, prompt: `[Attività programmata: ${reminder.id}]` });
  seed.attachRoutineTrace(run.id, trace.id);
  seed.appendArchive(reminder.channelId, { id: "offline-stop", at: Date.now() + 10, authorName: "Owner", kind: "owner", content: "@Ripresa, fermati" });
  seed.close();
  let calls = 0;
  const f = await fixture(t, { home, reply: () => { calls++; return { content: "Should never run." }; } });
  assert.equal(calls, 0);
  assert.equal(f.app.store.routine(reminder.id).enabled, false);
  assert.equal(f.app.store.routineHistory({ agentId: agent.id }).items[0].status, "stopped");
});

test("existing routine traces and last results migrate once without inventing a success verification", () => {
  const home = tempHome(), seed = new Store(home);
  const agent = seed.createAgent({ name: "Legacy" });
  const traced = seed.createRoutine(agent.id, { name: "Old trace", schedule: "0 9 * * *", channelId: "web", prompt: "Old task" });
  const fallback = seed.createRoutine(agent.id, { name: "Old last result", schedule: "0 9 * * *", channelId: "web", prompt: "Another old task" });
  Object.assign(fallback, { lastRunAt: "2026-01-01T00:00:00Z", lastStatus: "posted", lastOutput: "Saved last result." }); seed.writeRoutine(fallback);
  const trace = new Traces({ store: seed }).start({ agentId: agent.id, kind: "routine", channelId: "web", prompt: `È il momento della tua routine "${traced.name}".\n\nCompito:\nOld task\n\n` });
  trace.finish({ status: "done", output: "Saved trace result." }); seed.setValue("routineHistoryImported", false); seed.close();
  for (let reopen = 0; reopen < 2; reopen++) {
    const store = new Store(home);
    try { const history = store.routineHistory(); assert.equal(history.total, 2); assert.ok(history.items.every((run) => run.historical && run.verification === null)); assert.ok(history.items.some((run) => run.output === "Saved last result.")); }
    finally { store.close(); }
  }
});


test("archived results survive trace retention without exposing broken reasoning links", async (t) => {
  const f = await fixture(t);
  const reminder = await f.create();
  await f.app.orchestrator.runRoutine(reminder);
  const original = f.app.store.routineHistory().items[0];
  assert.equal(original.traceAvailable, true);
  assert.equal(original.verificationAvailable, true);
  f.app.store.stmt("DELETE FROM traces WHERE id = ? OR id = ?").run(original.traceId, original.verification.traceId);
  const history = (await f.request("/api/routines/history")).data.items[0];
  assert.equal(history.traceAvailable, false);
  assert.equal(history.verificationAvailable, false);
  assert.equal(history.output, original.output);
  assert.equal(history.verification.met, true);
});


test("an interrupted reminder on an inactive transport records one failure and requires an explicit retry", async (t) => {
  const home = tempHome(), seed = new Store(home);
  seed.updateSettings({ transport: "telegram" });
  const agent = seed.createAgent({ name: "Ripresa", tools: false, model: "ollama/test-model" });
  const reminder = seed.createRoutine(agent.id, { kind: "reminder", name: "Inactive transport", runAt: "2020-01-01T00:00:00Z", prompt: "Check receipt.", channelId: "123456789012345678" });
  const run = seed.beginRoutineRun(reminder);
  const trace = new Traces({ store: seed }).start({ agentId: agent.id, kind: "reminder", channelId: reminder.channelId, prompt: `[Attività programmata: ${reminder.id}]` });
  seed.attachRoutineTrace(run.id, trace.id); seed.close();
  const f = await fixture(t, { home });
  assert.equal(f.app.store.pendingRoutineRuns().length, 0);
  assert.equal(f.app.store.routine(reminder.id).lastStatus, "error");
  f.app.scheduler.tick(new Date("2050-01-01T12:01:00Z"));
  assert.equal(f.app.store.routineHistory({ agentId: agent.id }).total, 1);
});

test("legacy Meet setup reminders cannot operate the shared Google account", async (t) => {
  const f = await fixture(t);
  const agent = f.app.store.createAgent({ name: "Mira", model: "ollama/test-model", tools: true, enabled: true, chattiness: 0 });
  f.app.meet.save(agent.id, { enabled: true });
  const offered = [];
  f.control.reply = (body) => { offered.push((body.tools || []).map((tool) => tool.function?.name || tool.name)); return { content: "Fatto." }; };
  const make = async (channelId) => (await f.request(`/api/agents/${agent.id}/routines`, { method: "POST", body: { kind: "reminder", name: "Google Meet", runAt: "2050-02-03T09:30:00+01:00", channelId, prompt: "Collega il tuo account Google al browser Meet." } })).data;
  const other = await make(`web-${agent.id}`);
  await f.app.orchestrator.runRoutine(other);
  const setup = await make(`web-${agent.id}`);
  f.app.meet.save(agent.id, { setupRoutineId: setup.id });
  await f.app.orchestrator.runRoutine(setup);
  assert.equal(offered.length, 2);
  assert.ok(offered[0].length > 0 && !offered[0].includes("meet_setup"), "another reminder does not get meet_setup");
  assert.ok(!offered[1].includes("meet_setup"), "legacy reminders cannot start an individual Google login");
  assert.ok(!offered[1].includes("meet_join") && !offered[1].includes("meet_leave"), "joining a call stays a chat request");
});

test("a routine that already started in a minute does not start again in it after a restart", async (t) => {
  const f = await fixture(t);
  const routine = f.app.store.createRoutine(f.agent.id, { name: "Al quarto d'ora", schedule: "15 * 4 3 *", channelId: `web-${f.agent.id}`, prompt: "Riferisci." });
  const minute = new Date("2050-03-04T06:15:00Z");
  f.app.scheduler.tick(minute);
  await waitFor(() => f.app.store.routineHistory({ routineId: routine.id }).items[0]?.endedAt);
  // A restart: a new scheduler on the same database, with nothing in memory.
  const started = [];
  const restarted = new Scheduler({ store: f.app.store, orchestrator: { runRoutine: async (item) => { started.push(item.id); return { status: "completed" }; } }, timezone: f.app.scheduler.timezone, tickMs: 3600000, log: () => {} });
  restarted.tick(minute);
  restarted.tick(new Date("2050-03-04T06:15:40Z"));
  assert.deepEqual(started, [], "the run of that minute is not started again");
  restarted.tick(new Date("2050-03-04T06:16:00Z"));
  restarted.tick(new Date("2050-03-04T07:15:00Z"));
  assert.deepEqual(started, [routine.id], "the next run starts as usual");
  assert.equal(f.app.store.routineHistory({ routineId: routine.id }).total, 1);
});

test("an interrupted routine run that cannot resume is closed, and the routine starts again at its next time", async (t) => {
  const home = tempHome(), seed = new Store(home);
  const agent = seed.createAgent({ name: "Ripresa", tools: false, model: "ollama/test-model" });
  // Cut before its turn began: the run never got a trace.
  const untraced = seed.createRoutine(agent.id, { name: "Senza traccia", schedule: "10 * 4 3 *", channelId: `web-${agent.id}`, prompt: "Riferisci." });
  const lost = seed.beginRoutineRun(untraced);
  // Cut with a trace, but the routine was changed afterwards.
  const other = seed.createAgent({ name: "Seconda", tools: false, model: "ollama/test-model" });
  const edited = seed.createRoutine(other.id, { name: "Cambiata", schedule: "10 * 4 3 *", channelId: `web-${other.id}`, prompt: "Riferisci anche tu." });
  const stale = seed.beginRoutineRun(edited);
  const trace = new Traces({ store: seed }).start({ agentId: other.id, kind: "routine", channelId: edited.channelId, prompt: `[Attività programmata: ${edited.id}]` });
  seed.attachRoutineTrace(stale.id, trace.id);
  seed.writeRoutineRun({ ...seed.routineRun(stale.id), routineUpdatedAt: "2020-01-01T00:00:00.000Z" });
  seed.close();
  const f = await fixture(t, { home, reply: () => ({ content: "Fatto." }) });
  f.app.scheduler.tick(new Date("2050-03-04T06:10:00Z"));
  for (const routine of [untraced, edited]) {
    await waitFor(() => f.app.store.routineHistory({ routineId: routine.id }).items.find((run) => run.status === "posted"), { what: `${routine.name} running at its time` });
  }
  for (const [routine, run] of [[untraced, lost], [edited, stale]]) {
    const runs = f.app.store.routineHistory({ routineId: routine.id }).items;
    assert.equal(runs.length, 2);
    const closed = runs.find((item) => item.id === run.id);
    assert.equal(closed.status, "interrupted");
    assert.ok(closed.endedAt, "the interrupted run is closed");
    assert.match(closed.output, /prossimo orario/);
  }
  assert.equal(f.app.store.pendingRoutineRuns().length, 0);
});


test("NOT-300: self-rescheduling a reminder after ask_owner preserves the owner's mid-turn answer and keeps the rescheduled reminder active", async (t) => {
  const f = await fixture(t);
  f.app.store.updateSettings({ decisionModel: "ollama/test-model", decisionBackups: [], goalMode: true });
  const channelId = `web-${f.agent.id}`;
  const state = f.app.orchestrator.state(channelId);
  const askedGate = Promise.withResolvers();
  const replyQueued = Promise.withResolvers();
  let turnSteps = 0;
  let sawOwnerChoiceInTool = false;

  f.control.reply = async (body) => {
    const messages = body.messages || [];
    const sys = String(messages[0]?.content || "");
    if (/^Scrivi la condizione di completamento/.test(sys)) return { content: "Conferma la scelta del proprietario." };
    if (/^Valuti l'intenzione/.test(sys)) return { content: JSON.stringify({ intent: "update", reply: "" }) };

    turnSteps += 1;
    const allToolText = messages.filter((m) => m.role === "tool").map((m) => String(m.content || "")).join("\n");
    if (allToolText.includes("Pubblica ora senza N/M")) sawOwnerChoiceInTool = true;

    if (turnSteps === 1) {
      return { tool_calls: [{ function: { name: "ask_owner", arguments: { question: "Come chiudo REF-285?", choices: ["Pubblica ora senza N/M", "Aspetta N/M"] } } }] };
    }
    if (turnSteps === 2) {
      askedGate.resolve();
      await replyQueued.promise;
      const current = f.app.store.routines(f.agent.id)[0];
      return { tool_calls: [{ function: { name: "set_reminder", arguments: { id: current.id, run_at: "2055-06-01T18:20:00Z", prompt: "Controllo spostato." } } }] };
    }
    return { content: "Ricevuto: pubblico subito senza N/M come scelto." };
  };

  const reminder = await f.create({ prompt: "Controlla REF-285 e chiedi se serve." });
  const pending = f.app.orchestrator.runRoutine(reminder);
  await askedGate.promise;

  // Owner clicks the ask_owner choice while the reminder turn is still active.
  const ownerMsg = { id: "msg_owner_choice_1", authorId: "owner_1", authorName: "sebnotseb", kind: "owner", content: "Pubblica ora senza N/M", at: Date.now(), addressed: [f.agent.id] };
  state.history.push(ownerMsg);
  state.humanQueue.set(ownerMsg.id, ownerMsg);
  replyQueued.resolve();

  const res = await pending;
  assert.equal(res.status, "posted", "self-reschedule must not self-abort the turn as stopped");
  assert.equal(sawOwnerChoiceInTool, true, "owner choice reached the agent instead of being swallowed");
  const after = f.app.store.routine(reminder.id);
  assert.ok(after && !after.archivedAt, "self-rescheduled reminder must stay active and not be archived as completed");
  assert.equal(Date.parse(after.runAt), Date.parse("2055-06-01T18:20:00Z"));
  assert.equal(state.humanQueue.has(ownerMsg.id), false, "owner choice was actually answered and acknowledged");
});

test("NOT-300: externally halting a reminder after ask_owner does NOT acknowledge the unanswered owner choice so it stays queued", async (t) => {
  const f = await fixture(t);
  f.app.store.updateSettings({ decisionModel: "ollama/test-model", decisionBackups: [], goalMode: false });
  const channelId = `web-${f.agent.id}`;
  const state = f.app.orchestrator.state(channelId);
  const askedGate = Promise.withResolvers();
  const haltGate = Promise.withResolvers();
  let step = 0;

  f.control.reply = async (body) => {
    const messages = body.messages || [];
    const sys = String(messages[0]?.content || "");
    if (/^Scrivi la condizione di completamento/.test(sys)) return { content: "NESSUNO" };
    if (/^Valuti l'intenzione/.test(sys)) return { content: JSON.stringify({ intent: "update", reply: "" }) };

    step += 1;
    if (step === 1) {
      return { tool_calls: [{ function: { name: "ask_owner", arguments: { question: "Confermi?", choices: ["Sì", "No"] } } }] };
    }
    askedGate.resolve();
    await haltGate.promise;
    return { tool_calls: [{ function: { name: "list_routines", arguments: {} } }] };
  };

  const reminder = await f.create({ prompt: "Chiedi conferma." });
  const pending = f.app.orchestrator.runRoutine(reminder);
  await askedGate.promise;

  // Owner replies, then an external PUT modifies the reminder causing external halt.
  const ownerMsg = { id: "msg_owner_choice_ext", authorId: "owner_1", authorName: "sebnotseb", kind: "owner", content: "Sì", at: Date.now(), addressed: [f.agent.id] };
  state.history.push(ownerMsg);
  state.humanQueue.set(ownerMsg.id, ownerMsg);
  await f.request(`/api/routines/${reminder.id}`, { method: "PUT", body: { runAt: "2056-01-01T00:00:00Z" } });
  haltGate.resolve();

  const res = await pending;
  assert.equal(res.status, "stopped", "external edit still halts the old invocation");
  assert.equal(state.humanQueue.has(ownerMsg.id), true, "unanswered owner choice must NOT be acknowledged when a turn is halted");
});
