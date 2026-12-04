import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store.js";
import { Traces } from "../src/traces.js";
import { tempHome } from "./helpers.js";

test("one open plan per agent in a thread, revision protection and ordered completion survive restart", () => {
  const home = tempHome();
  let store = new Store(home);
  const agent = store.createAgent({ name: "Pilot" });
  const other = store.createAgent({ name: "Crew" });
  const channel = "800000000000000051";
  const plans = store.plans;
  let plan = plans.create(channel, agent.id, { name: "Delivery", items: ["Verify", "Send", "Check receipt"] });
  const original = plan;
  assert.throws(() => plans.create(channel, agent.id, { name: "Duplicate", items: ["Check"] }), { status: 409 });
  assert.throws(() => plans.change(channel, other.id, "advance", { ...plan, step: 1 }), { status: 404 });
  assert.throws(() => plans.change("800000000000000052", agent.id, "advance", { ...plan, step: 1 }), { status: 404 });
  assert.throws(() => plans.change(channel, agent.id, "advance", { ...plan, step: 2 }), /only step 1/);
  plan = plans.change(channel, agent.id, "advance", { ...plan, step: 1 });
  assert.throws(() => plans.change(channel, agent.id, "advance", { ...original, step: 1 }), { status: 409 });
  plan = plans.change(channel, agent.id, "update", { ...plan, remaining: ["Check receipt", "Send"], blocked_reason: "Wait for receipt" });
  assert.equal(plan.status, "blocked");
  assert.equal(plan.next, null);
  assert.deepEqual(plan.items.map(({ id }) => id), [original.items[0].id, original.items[2].id, original.items[1].id]);
  assert.throws(() => plans.change(channel, agent.id, "advance", { ...plan, step: 2 }), /clear the blocker/);
  // Recreate the legacy index to exercise migration with an existing blocked plan.
  store.db.exec(`CREATE UNIQUE INDEX thread_plans_open ON thread_plans(channel_id)
    WHERE status IN ('active', 'blocked'); DROP INDEX thread_plans_open_by_agent; ALTER TABLE thread_plans DROP COLUMN dependencies;`);
  store.close();
  store = new Store(home);
  assert.deepEqual(store.plans.open(channel, agent.id), plan);
  assert.throws(() => store.plans.create(channel, agent.id, { name: "Duplicate", items: ["Check"] }), { status: 409 });
  const parallel = store.plans.create(channel, other.id, { name: "Independent", items: ["Check", "Report"] });
  assert.equal(store.plans.list(channel).length, 2);
  const progressed = store.plans.change(channel, other.id, "advance", { ...parallel, step: 1 });
  assert.equal(progressed.next, 2);
  assert.deepEqual(store.plans.open(channel, agent.id), plan);
  store.close();
  store = new Store(home);
  assert.deepEqual(store.plans.open(channel, other.id), progressed);
  plan = store.plans.change(channel, agent.id, "update", { ...plan, blocked_reason: "" });
  plan = store.plans.change(channel, agent.id, "advance", { ...plan, step: 2 });
  plan = store.plans.change(channel, agent.id, "advance", { ...plan, step: 3 });
  assert.equal(plan.status, "completed");
  assert.equal(plan.next, null);
  assert.equal(store.plans.open(channel, agent.id), null);
  assert.deepEqual(store.plans.open(channel, other.id), progressed);
  const fresh = store.plans.create(channel, agent.id, { name: "Next plan", items: ["Publish"] });
  store.plans.change(channel, agent.id, "advance", { ...fresh, step: 1 });
  const next = store.plans.create("800000000000000052", other.id, { name: "Another thread", items: ["Draft"] });
  const closed = store.plans.change(next.channelId, other.id, "close", next);
  assert.equal(closed.status, "closed");
  assert.equal(closed.done, 0);
  assert.deepEqual(store.plans.list(channel, [agent.id]).map(({ id }) => id).sort(), [plan.id, fresh.id].sort());
  assert.deepEqual(store.plans.list(channel, []), []);
  store.close();
});

test("task reasoning survives trace rewrites, the rolling trace buffer and plan revisions", () => {
  const store = new Store(tempHome());
  const agent = store.createAgent({ name: "Pilot" });
  const thread = "800000000000000051";
  const plan = store.plans.create(thread, agent.id, { name: "Audit", items: ["Old checklist step", "Review"] });
  const task = plan.items[0];
  const traces = new Traces({ store });
  const trace = traces.start({ agentId: agent.id, channelId: thread, kind: "chat" });
  trace.planTask = { planId: plan.id, taskId: task.id, text: task.text };
  for (let i = 0; i < 310; i++) trace.add({ type: "thinking", text: "Reasoning " + i });
  trace.planTask = null;
  trace.add({ type: "thinking", text: "Unrelated note" });
  trace.finish({ status: "done" });
  store.plans.change(thread, agent.id, "update", { ...plan, remaining: ["New checklist step", "Review"] });
  assert.equal(store.plans.tasks([plan.id])[0].count, 310);
  assert.equal(store.plans.traceTasks([trace.id])[0].taskId, task.id);
  let events = store.plans.reasoning(plan.id, task.id);
  assert.equal(events.length, 100);
  assert.equal(events[0].step.text, "Reasoning 309");
  for (let i = 0; i < 3; i++) events = store.plans.reasoning(plan.id, task.id, events.at(-1).seq);
  assert.equal(events.at(-1).step.text, "Reasoning 0");
  assert.ok(!store.trace(trace.id).steps.some((step) => step.text === "Reasoning 0"));
  store.close();
});

test("plans across threads: every open plan, and the finished ones newest first with a stable cursor", () => {
  const store = new Store(tempHome());
  const agent = store.createAgent({ name: "Pilot" });
  const other = store.createAgent({ name: "Crew" });
  const changes = [];
  store.plans.onChange = (plan) => changes.push([plan.id, plan.status]);
  const open = store.plans.create("800000000000000061", agent.id, { name: "Open", items: ["One", "Two"] });
  const blocked = store.plans.change("800000000000000061", agent.id, "update", { ...open, blocked_reason: "Wait" });
  const foreign = store.plans.create("800000000000000062", other.id, { name: "Foreign", items: ["One"] });
  const finished = [];
  for (let i = 0; i < 5; i++) {
    const channel = String(800000000000000070 + i);
    const plan = store.plans.create(channel, agent.id, { name: "Done " + i, items: ["Only"] });
    finished.push(i % 2 ? store.plans.change(channel, agent.id, "close", plan) : store.plans.change(channel, agent.id, "advance", { ...plan, step: 1 }));
  }
  assert.deepEqual(store.plans.recent({ open: true }).map(({ id }) => id).sort(), [blocked.id, foreign.id].sort());
  assert.deepEqual(store.plans.recent({ open: true, agentIds: [agent.id] }).map(({ id, status, channelId }) => [id, status, channelId]), [[open.id, "blocked", "800000000000000061"]]);
  const newest = [...finished].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)).map(({ id }) => id);
  const first = store.plans.recent({ open: false, limit: 2 });
  assert.deepEqual(first.map(({ id }) => id), newest.slice(0, 2));
  const rest = store.plans.recent({ open: false, limit: 10, before: `${first.at(-1).updatedAt}|${first.at(-1).id}` });
  assert.deepEqual(rest.map(({ id }) => id), newest.slice(2));
  assert.deepEqual(store.plans.recent({ open: false, agentIds: [other.id] }), []);
  assert.ok(changes.some(([id, status]) => id === blocked.id && status === "blocked"));
  assert.equal(changes.filter(([, status]) => status === "completed" || status === "closed").length, 5);
  store.close();
});

test("dependencies gate only the affected work, reject cycles, and preserve one assignment", () => {
  const home = tempHome();
  let store = new Store(home);
  const producer = store.createAgent({ name: "Producer" });
  const consumer = store.createAgent({ name: "Consumer" });
  const reviewer = store.createAgent({ name: "Reviewer" });
  const channel = "800000000000000084";
  const advance = (plan, step) => store.plans.change(channel, plan.agentId, "advance", { ...plan, step });
  const update = (plan, delta) => store.plans.change(channel, plan.agentId, "update", { ...plan, ...delta });
  let source = store.plans.create(channel, producer.id, { name: "Area API", items: ["Build schema", "Deploy API"] });
  const [schema, deploy] = source.items;
  assert.throws(() => store.plans.create(channel, consumer.id, { name: "Duplicate", items: ["build   schema"] }), /repeats a task/);
  let client = store.plans.create(channel, consumer.id, {
    name: "Area picker", items: ["Draw form", "Wire API"],
    dependencies: [{ step: 2, plan_id: source.id, task_id: schema.id }],
  });
  let review = store.plans.create(channel, reviewer.id, {
    name: "Review", items: ["Run acceptance checks"], dependencies: [{ plan_id: source.id }, { plan_id: client.id }],
  });
  assert.equal(client.next, 1);
  assert.equal(review.next, null);
  client = advance(client, 1);
  assert.equal(client.next, null);
  assert.deepEqual(client.waitingOn, [{ itemId: client.items[1].id, planId: source.id, taskId: schema.id, status: "waiting" }]);
  assert.throws(() => advance(client, 2), /waiting for a plan dependency/);
  assert.throws(() => store.plans.change(channel, consumer.id, "resume", client), /waiting for a plan dependency/);
  assert.throws(() => update(source, { dependencies: [{ plan_id: client.id }] }), /would create a cycle/);
  assert.throws(() => update(source, { remaining: ["Deploy API"] }), /required by another open plan/);
  // The later API step can wait for the picker because the picker only needs the earlier schema.
  source = update(source, { dependencies: [{ step: 2, plan_id: client.id, task_id: client.items[1].id }] });
  source = advance(source, 1);
  assert.equal(source.next, null);
  store.close();
  store = new Store(home);
  client = store.plans.open(channel, consumer.id);
  assert.equal(client.next, 2);
  client = advance(client, 2);
  assert.equal(client.status, "completed");
  assert.equal(store.plans.open(channel, producer.id).next, 2);
  review = store.plans.open(channel, reviewer.id);
  assert.deepEqual(review.waitingOn.map(({ planId }) => planId), [source.id]);
  const completedSource = advance(store.plans.open(channel, producer.id), 2);
  assert.equal(completedSource.items[1].id, deploy.id);
  review = store.plans.open(channel, reviewer.id);
  assert.equal(review.next, 1);
  assert.equal(advance(review, 1).status, "completed");
  store.close();
});

test("closed prerequisites require an explicit change unless the required step was completed", () => {
  const store = new Store(tempHome());
  const producer = store.createAgent({ name: "Producer" });
  const consumer = store.createAgent({ name: "Consumer" });
  const channel = "800000000000000084";
  let source = store.plans.create(channel, producer.id, { name: "Source", items: ["Publish file", "Report result"] });
  source = store.plans.change(channel, producer.id, "advance", { ...source, step: 1 });
  const client = store.plans.create(channel, consumer.id, {
    name: "Client", items: ["Validate file", "Verify report"],
    dependencies: [{ step: 1, plan_id: source.id, task_id: source.items[0].id }, { step: 2, plan_id: source.id }],
  });
  store.plans.change(channel, producer.id, "close", source);
  let current = store.plans.open(channel, consumer.id);
  assert.equal(current.next, 1);
  current = store.plans.change(channel, consumer.id, "advance", { ...current, step: 1 });
  assert.equal(current.next, null);
  assert.equal(current.waitingOn[0].status, "unavailable");
  current = store.plans.change(channel, consumer.id, "update", { ...current, dependencies: [] });
  assert.equal(current.next, 2);
  assert.deepEqual(current.dependencies, [client.dependencies[0]]);
  store.close();
});

test("a plan step keeps a compact row per turn step and reads the whole step from its turn", async () => {
  const store = new Store(tempHome());
  const agent = store.createAgent({ name: "Pilot" });
  const thread = "800000000000000091";
  const plan = store.plans.create(thread, agent.id, { name: "Slim", items: ["Measure", "Report"] });
  const task = plan.items[0];
  const traces = new Traces({ store });
  const trace = traces.start({ agentId: agent.id, channelId: thread, kind: "chat" });
  const command = "cd ~/work && " + "ls -la ".repeat(200);
  const result = "row\n".repeat(2500);
  trace.add({ type: "note", text: "Before the plan" });
  trace.planTask = { planId: plan.id, taskId: task.id, text: task.text };
  trace.add({ type: "tool", name: "shell", args: { command, timeout_seconds: 120 }, result, ok: true, ms: 12, image: false });
  trace.add({ type: "thinking", text: "Long thought. ".repeat(300) });
  const saved = store.db.prepare("SELECT step, step_index FROM thread_plan_reasoning WHERE trace_id = ? ORDER BY seq").all(trace.id);
  assert.deepEqual(saved.map(({ step_index }) => step_index), [1, 2]);
  const [tool, thought] = saved.map(({ step }) => JSON.parse(step));
  assert.ok(saved.every(({ step }) => step.length < 1400), "rows keep a preview, not the payload");
  assert.equal(tool.planTask, undefined);
  assert.deepEqual([tool.name, tool.ok, tool.ms, tool.args.timeout_seconds], ["shell", true, 12, 120]);
  assert.equal(tool.args.command.slice(0, 90), command.slice(0, 90));
  assert.match(tool.result, /… \[\+\d+ caratteri\]$/);
  assert.match(thought.text, /… \[\+\d+ caratteri\]$/);
  // While the turn runs, the panel reads the steps from it; once it ends, from the saved turn.
  for (const live of [traces.live, null]) {
    if (!live) trace.finish({ status: "done" });
    const events = store.plans.reasoning(plan.id, task.id, Number.MAX_SAFE_INTEGER, live);
    assert.deepEqual(events.map(({ step }) => step.type), ["thinking", "tool"]);
    assert.equal(events[1].step.result, result);
    assert.equal(events[1].step.args.command, command);
    assert.equal(events[0].step.text, "Long thought. ".repeat(300));
    assert.deepEqual(events[1].step.planTask, { planId: plan.id, taskId: task.id, text: task.text });
    assert.ok(events.every((event) => event.startedAt === trace.startedAt));
  }
  // The turn only keeps its latest 300 steps: a step it lets go stays whole in its row.
  const long = traces.start({ agentId: agent.id, channelId: thread, kind: "chat" });
  long.planTask = { planId: plan.id, taskId: task.id, text: task.text };
  const first = "First result ".repeat(100);
  long.add({ type: "tool", name: "recall", args: { query: "storage" }, result: first, ok: true, ms: 3 });
  for (let i = 0; i < 300; i++) long.add({ type: "thinking", text: "Step " + i });
  long.finish({ status: "done" });
  const kept = store.db.prepare("SELECT step, step_index FROM thread_plan_reasoning WHERE trace_id = ? ORDER BY seq LIMIT 1").get(long.id);
  assert.equal(kept.step_index, -1);
  assert.equal(JSON.parse(kept.step).result, first);
  const all = [];
  for (let page = store.plans.reasoning(plan.id, task.id); page.length; page = store.plans.reasoning(plan.id, task.id, page.at(-1).seq)) all.push(...page);
  assert.equal(all.length, 303);
  assert.equal(all.find((event) => event.traceId === long.id && event.step.type === "tool").step.result, first);
  assert.equal(all.find((event) => event.traceId === long.id && event.step.text === "Step 299").step.text, "Step 299");
  assert.equal(store.plans.tasks([plan.id])[0].count, 303);
  // A deleted turn takes its reasoning: the retention policy and a deleted agent.
  store.setValue("storagePolicy", { turns: 50 });
  for (let i = 0; i < 50; i++) {
    store.saveTrace({ id: `tr_newer${i}`, agentId: agent.id, kind: "chat", startedAt: new Date(Date.parse(long.startedAt) + (i + 1) * 1000).toISOString(), endedAt: null, status: "running", steps: [], tools: [] });
  }
  store.pruneTraces(agent.id);
  assert.equal(store.trace(trace.id), null);
  assert.equal(store.trace(long.id), null);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM thread_plan_reasoning").get().n, 0);
  const other = store.createAgent({ name: "Crew" });
  const otherPlan = store.plans.create(thread, other.id, { name: "Crew plan", items: ["Only"] });
  const crew = traces.start({ agentId: other.id, channelId: thread, kind: "chat" });
  crew.planTask = { planId: otherPlan.id, taskId: otherPlan.items[0].id, text: "Only" };
  crew.add({ type: "thinking", text: "Crew work" });
  crew.finish({ status: "done" });
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM thread_plan_reasoning").get().n, 1);
  store.deleteAgent(other.id);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM thread_plan_reasoning").get().n, 0);
  store.close();
});

test("the database cleanup removes orphan reasoning and compacts old whole rows only when the turn holds the same step", async () => {
  const home = tempHome();
  let store = new Store(home);
  const agent = store.createAgent({ name: "Pilot" });
  const thread = "800000000000000092";
  const plan = store.plans.create(thread, agent.id, { name: "Legacy", items: ["Old work"] });
  const task = { planId: plan.id, taskId: plan.items[0].id, text: plan.items[0].text };
  const at = Date.UTC(2026, 10, 20, 9);
  const big = "payload ".repeat(1000);
  const steps = [
    { at, type: "note", text: "Dropped long ago" },
    { at: at + 1, type: "tool", name: "shell", args: { command: "du -sh ~/.cora" }, result: big, ok: true, ms: 40, image: false, planTask: task },
    { at: at + 2, type: "thinking", text: "Same moment, twice", planTask: task },
    { at: at + 2, type: "thinking", text: "Same moment, twice", planTask: task },
    { at: at + 3, type: "tool", name: "recall", args: { query: "x" }, result: "edited later", ok: true, ms: 1, planTask: task },
  ];
  // A turn written before compact rows: it kept its last four steps, the reasoning rows carry whole copies.
  store.saveTrace({ id: "tr_legacy", agentId: agent.id, kind: "chat", channelId: thread, startedAt: new Date(at).toISOString(), endedAt: new Date(at + 9).toISOString(), status: "done", steps: steps.slice(1), dropped: 1, tools: [] });
  const legacy = (traceId, step) => store.db.prepare("INSERT INTO thread_plan_reasoning (plan_id, task_id, task_text, trace_id, step) VALUES (?, ?, ?, ?, ?)")
    .run(task.planId, task.taskId, task.text, traceId, JSON.stringify(step));
  legacy("tr_legacy", { at: at - 5, type: "thinking", text: "Only here now", planTask: task });
  legacy("tr_legacy", steps[1]);
  legacy("tr_legacy", steps[2]);
  legacy("tr_legacy", { ...steps[4], result: "what the row saw" });
  legacy("tr_gone", { at, type: "thinking", text: "Its turn was deleted", planTask: task });
  legacy("tr_gone", { at: at + 1, type: "tool", name: "shell", args: {}, result: big, ok: true, ms: 1, planTask: task });
  const before = store.plans.reasoning(plan.id, task.taskId).map(({ step }) => step);
  const rows = () => store.db.prepare("SELECT trace_id AS traceId, step_index AS stepIndex, length(step) AS size FROM thread_plan_reasoning ORDER BY seq").all();
  const preview = await store.plans.tidy({ preview: true });
  assert.deepEqual([preview.orphans.rows, preview.compacted.rows, preview.whole, preview.preview], [2, 1, 3, true]);
  assert.ok(preview.orphans.bytes > big.length && preview.compacted.bytes > big.length - 1000);
  assert.equal(rows().length, 6);
  assert.ok(rows().every(({ stepIndex }) => stepIndex === null));
  const done = await store.plans.tidy();
  assert.deepEqual([done.orphans.rows, done.compacted.rows, done.whole], [2, 1, 3]);
  assert.deepEqual(rows().map(({ traceId, stepIndex }) => [traceId, stepIndex]), [["tr_legacy", -1], ["tr_legacy", 1], ["tr_legacy", -1], ["tr_legacy", -1]]);
  assert.ok(rows()[1].size < 1000);
  // What the panel shows does not change, except the rows of the deleted turn.
  const after = store.plans.reasoning(plan.id, task.taskId).map(({ step }) => step);
  assert.deepEqual(after, before.slice(2));
  store.close();
  store = new Store(home);
  const again = await store.plans.tidy();
  assert.deepEqual([again.orphans.rows, again.compacted.rows, again.whole], [0, 0, 0]);
  assert.deepEqual(store.plans.reasoning(plan.id, task.taskId).map(({ step }) => step), before.slice(2));
  store.close();
});

test("an old database gains step positions on start, and the cleanup pages through its rows, a turn split across pages included", async () => {
  const home = tempHome();
  let store = new Store(home);
  const agent = store.createAgent({ name: "Pilot" });
  const thread = "800000000000000095";
  const plan = store.plans.create(thread, agent.id, { name: "Old space", items: ["Long work"] });
  const task = { planId: plan.id, taskId: plan.items[0].id, text: plan.items[0].text };
  // The table as it was before step positions.
  store.db.exec("DROP INDEX thread_plan_whole_reasoning; ALTER TABLE thread_plan_reasoning DROP COLUMN step_index");
  const start = Date.UTC(2026, 10, 22, 8);
  for (const [t, count] of [["tr_pageone", 280], ["tr_pagetwo", 290]]) {
    const steps = Array.from({ length: count }, (_, i) => ({ at: start + i, type: "tool", name: "shell", args: { command: `echo ${t} ${i}` }, result: `${t} ${i} `.repeat(40), ok: true, ms: 1, planTask: task }));
    store.saveTrace({ id: t, agentId: agent.id, kind: "chat", channelId: thread, startedAt: new Date(start).toISOString(), endedAt: new Date(start + count).toISOString(), status: "done", steps, tools: ["shell"] });
    const insert = store.db.prepare("INSERT INTO thread_plan_reasoning (plan_id, task_id, task_text, trace_id, step) VALUES (?, ?, ?, ?, ?)");
    for (const step of steps) insert.run(task.planId, task.taskId, task.text, t, JSON.stringify(step));
  }
  const all = () => {
    const events = [];
    for (let page = store.plans.reasoning(plan.id, task.taskId); page.length; page = store.plans.reasoning(plan.id, task.taskId, page.at(-1).seq)) events.push(...page);
    return events.map(({ traceId, step }) => [traceId, step]);
  };
  store.close();
  store = new Store(home);
  assert.ok(store.db.prepare("PRAGMA index_list(thread_plan_reasoning)").all().some(({ name, partial }) => name === "thread_plan_whole_reasoning" && partial === 1));
  const before = all();
  assert.equal(before.length, 570);
  const done = await store.plans.tidy();
  assert.deepEqual([done.orphans.rows, done.compacted.rows, done.whole], [0, 570, 0]);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM thread_plan_reasoning WHERE step_index IS NULL").get().n, 0);
  const steps = store.db.prepare("SELECT trace_id AS traceId, step_index AS stepIndex FROM thread_plan_reasoning ORDER BY seq").all();
  assert.deepEqual(steps.slice(278, 282).map(({ traceId, stepIndex }) => [traceId, stepIndex]), [["tr_pageone", 278], ["tr_pageone", 279], ["tr_pagetwo", 0], ["tr_pagetwo", 1]]);
  assert.deepEqual(all(), before);
  store.close();
});
