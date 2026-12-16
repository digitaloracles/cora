import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store.js";
import { executeTool } from "../src/tools.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";
import { tempHome } from "./helpers.js";

test("Tasks store: projects, configurable states, tasks, subtasks, relations, comments and persistence across restart", () => {
  const home = tempHome();
  let store = new Store(home);
  const owner = store.registerPanelUser({ id: "u-owner", name: "Seb", email: "seb@test.local", emailVerified: true, role: "owner", source: "local" });
  const agent = store.createAgent({ name: "Radix", color: "#264cd6" });

  const project = store.tasks.createProject({ key: "cora", name: "Cora Server", description: "Core server", color: "#264cd6" }, owner);
  assert.equal(project.key, "CORA");
  assert.equal(project.states.length, 6);
  assert.deepEqual(project.states.map((s) => s.name), ["Backlog", "Todo", "In Progress", "In Review", "Done", "Canceled"]);

  // Duplicate key rejected
  assert.throws(() => store.tasks.createProject({ key: "CORA", name: "Dup" }, owner), { status: 409 });

  // Create tasks with monotonic keys
  const t1 = store.tasks.createTask({ project: "CORA", title: "Implement Tasks schema", priority: "high", labels: ["backend", "db", "Backend"], assignee: agent.id, dueDate: "2026-12-20" }, owner);
  assert.equal(t1.key, "CORA-1");
  assert.equal(t1.state.name, "Todo");
  assert.equal(t1.priority, 2);
  assert.deepEqual(t1.labels, ["backend", "db"]);
  assert.equal(t1.assigneeKind, "agent");
  assert.equal(t1.assigneeId, agent.id);

  const t2 = store.tasks.createTask({ project: "CORA", title: "Kanban drag & drop", state: "Backlog", priority: "urgent" }, owner);
  assert.equal(t2.key, "CORA-2");
  assert.equal(t2.state.name, "Backlog");

  // Subtask + cycle rejection
  const sub = store.tasks.createTask({ project: "CORA", title: "Add migration test", parentId: t1.key }, owner);
  assert.equal(sub.key, "CORA-3");
  assert.equal(sub.parentId, t1.id);
  assert.throws(() => store.tasks.updateTask(t1.id, { parentId: sub.id }, owner), /Ciclo/);

  // Kanban ordering with beforeTaskId
  const todoState = project.states.find((s) => s.name === "Todo");
  const moved = store.tasks.updateTask(t2.id, { stateId: todoState.id, beforeTaskId: t1.id }, owner);
  assert.ok(moved.position < t1.position);

  // Relations (blocks <-> blocked_by inverse & related deduplication)
  store.tasks.addRelation(t1.key, t2.key, "blocks", owner);
  const t2Detail = store.tasks.getTask(t2.key, owner);
  assert.equal(t2Detail.relations.length, 1);
  assert.equal(t2Detail.relations[0].type, "blocked_by");
  assert.equal(t2Detail.relations[0].task.key, "CORA-1");

  store.tasks.addRelation(t1.key, sub.key, "related", owner);
  store.tasks.addRelation(sub.key, t1.key, "related", owner); // idempotent
  assert.equal(store.tasks.getTask(t1.key, owner).relations.filter((r) => r.type === "related").length, 1);

  // Comments
  const c1 = store.tasks.addComment(t1.key, "Schema verified in SQLite.", owner);
  const c1Upd = store.tasks.updateComment(t1.key, c1.id, "Schema verified in SQLite (WAL).", owner);
  assert.equal(c1Upd.body, "Schema verified in SQLite (WAL).");

  // Configurable states: refuse deleting state with tasks, allow adding/renaming/reordering
  const withoutTodo = project.states.filter((s) => s.id !== todoState.id);
  assert.throws(() => store.tasks.updateProject(project.id, { states: withoutTodo }, owner), { status: 409 });
  const withQa = [...project.states, { name: "QA", category: "review", color: "#7c3aed" }];
  const updatedProj = store.tasks.updateProject(project.id, { states: withQa }, owner);
  assert.equal(updatedProj.states.length, 7);
  assert.equal(updatedProj.states.at(-1).name, "QA");

  // Persistence across DB restart
  store.close();
  store = new Store(home);
  const reloaded = store.tasks.getTask("CORA-1", owner);
  assert.equal(reloaded.title, "Implement Tasks schema");
  assert.equal(reloaded.subtasks.length, 1);
  assert.equal(reloaded.comments.length, 1);
  assert.equal(reloaded.relations.length, 2);
  store.close();
});

test("Tasks <-> ThreadPlans native integration: auto In Progress, thread auto-link, explicit closure and clean detach", async () => {
  const home = tempHome();
  const store = new Store(home);
  const owner = store.registerPanelUser({ id: "u-owner", name: "Seb", email: "seb@test.local", emailVerified: true, role: "owner", source: "local" });
  const agent = store.createAgent({ name: "Radix", color: "#264cd6" });
  store.tasks.createProject({ key: "NOT", name: "Notseb" }, owner);

  const backlogTask = store.tasks.createTask({ project: "NOT", title: "Build Kanban", state: "Backlog" }, owner);
  const threadTask = store.tasks.createTask({ project: "NOT", title: "Wire SSE", state: "Todo", threadId: "thr-200" }, owner);

  // 1. Agent creates plan with explicit task_id -> moves Backlog task to In Progress automatically!
  const ctx1 = { agent, store, channelId: "thr-100", canManagePlan: true, requester: { kind: "owner", id: owner.id } };
  const planRes1 = JSON.parse((await executeTool({ name: "thread_plan_create", args: { name: "Build Kanban", items: ["Schema", "UI"], task_id: "NOT-1" } }, ctx1)).text);
  assert.equal(planRes1.taskId, backlogTask.id);
  assert.equal(store.tasks.getTask("NOT-1", owner).state.name, "In Progress");

  // 2. Completing the plan must NOT auto-move to In Review or Done (closures remain explicit)
  const step1 = JSON.parse((await executeTool({ name: "thread_plan_advance", args: { id: planRes1.id, revision: planRes1.revision, step: 1 } }, ctx1)).text);
  const step2 = JSON.parse((await executeTool({ name: "thread_plan_advance", args: { id: step1.id, revision: step1.revision, step: 2 } }, ctx1)).text);
  assert.equal(step2.status, "completed");
  assert.equal(store.tasks.getTask("NOT-1", owner).state.name, "In Progress");
  assert.equal(store.tasks.getTask("NOT-1", owner).plans[0].status, "completed");

  // 3. Agent creates plan WITHOUT task_id inside a thread linked to NOT-2 -> auto-links and moves Todo -> In Progress!
  const ctx2 = { agent, store, channelId: "thr-200", canManagePlan: true, requester: { kind: "owner", id: owner.id } };
  const planRes2 = JSON.parse((await executeTool({ name: "thread_plan_create", args: { name: "SSE Live", items: ["Emit", "Verify"] } }, ctx2)).text);
  assert.equal(planRes2.taskId, threadTask.id);
  assert.equal(store.tasks.getTask("NOT-2", owner).state.name, "In Progress");

  // 4. thread_plan_list includes taskKey & taskTitle
  const listed = JSON.parse((await executeTool({ name: "thread_plan_list", args: {} }, ctx2)).text);
  assert.equal(listed[0].taskKey, "NOT-2");
  assert.equal(listed[0].taskTitle, "Wire SSE");

  // 5. Native agent task_* tools work end-to-end
  const projList = JSON.parse((await executeTool({ name: "task_projects", args: {} }, ctx2)).text);
  assert.equal(projList.length, 1);
  const createdByAgent = JSON.parse((await executeTool({ name: "task_create", args: { project: "NOT", title: "Agent task", priority: "medium", labels: ["auto"] } }, ctx2)).text);
  assert.equal(createdByAgent.key, "NOT-3");
  await executeTool({ name: "task_comment", args: { task: "NOT-3", body: "Created via agent tool" } }, ctx2);
  await executeTool({ name: "task_update", args: { task: "NOT-3", state: "In Review" } }, ctx2);
  const readByAgent = JSON.parse((await executeTool({ name: "task_get", args: { task: "NOT-3" } }, ctx2)).text);
  assert.equal(readByAgent.state.name, "In Review");
  assert.equal(readByAgent.comments.length, 1);

  // 6. Deleting task cleanly detaches linked thread_plans without deleting the plan
  store.tasks.deleteTask("NOT-2", owner);
  assert.equal(store.plans.byId(planRes2.id).taskId, undefined);
  store.close();
});

test("Multi-owner permissions, sealed agents, REST API, in-app thread creation and Panel /mcp tools", async (t) => {
  const f = await knowledgeWorld();
  t.after(f.close);

  // Create Alice's normal agent and sealed agent
  const aliceAgent = (await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "Nova", model: "ollama/test", tools: true, enabled: true } })).data;
  const sealedAgent = (await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "VaultBot", model: "ollama/test", tools: true, enabled: true, sealed: true } })).data;

  // Alice creates a private project (defaultAccess: none, agents: ["*"])
  const projRes = await f.request(f.alice, "/api/tasks/projects", {
    method: "POST",
    body: { key: "ALC", name: "Alice Project", defaultAccess: "none", agents: ["*"] },
  });
  assert.equal(projRes.status, 201);
  const proj = projRes.data;

  // Bob cannot see Alice's private project
  const bobProjs = await f.request(f.bob, "/api/tasks/projects");
  assert.equal(bobProjs.status, 200);
  assert.equal(bobProjs.data.projects.length, 0);

  // Sealed agent cannot access project under ["*"], normal agent of Alice can
  const normalActor = { kind: "agent", id: aliceAgent.id, name: aliceAgent.name, agent: f.app.store.agent(aliceAgent.id) };
  const sealedActor = { kind: "agent", id: sealedAgent.id, name: sealedAgent.name, agent: f.app.store.agent(sealedAgent.id) };
  assert.equal(f.app.store.tasks.listProjects(normalActor).length, 1);
  assert.equal(f.app.store.tasks.listProjects(sealedActor).length, 0);

  // Alice grants Bob read-only access and explicitly adds sealedAgent
  const updRes = await f.request(f.alice, `/api/tasks/projects/${proj.id}`, {
    method: "PUT",
    body: { members: [{ userId: f.bob.user.id, role: "read" }], agents: [aliceAgent.id, sealedAgent.id] },
  });
  assert.equal(updRes.status, 200);
  assert.equal(f.app.store.tasks.listProjects(sealedActor).length, 1);

  // Alice creates a task via REST
  const tRes = await f.request(f.alice, "/api/tasks", {
    method: "POST",
    body: { project: "ALC", title: "Ship Tasks v1", description: "## Specs\nReady", priority: "high", labels: ["v1"] },
  });
  assert.equal(tRes.status, 201);
  const task = tRes.data;
  assert.equal(task.key, "ALC-1");

  // Bob can read ALC-1 but cannot write or comment
  assert.equal((await f.request(f.bob, `/api/tasks/${task.key}`)).status, 200);
  assert.equal((await f.request(f.bob, `/api/tasks/${task.key}`, { method: "PUT", body: { title: "Hijack" } })).status, 403);
  assert.equal((await f.request(f.bob, `/api/tasks/${task.key}/comments`, { method: "POST", body: { body: "Nope" } })).status, 403);

  // Alice opens an in-app Cora thread directly from the task and creates a plan on it
  const thrRes = await f.request(f.alice, `/api/tasks/${task.key}/thread`, {
    method: "POST",
    body: { create: true, agentIds: [aliceAgent.id] },
  });
  assert.equal(thrRes.status, 200);
  assert.match(thrRes.data.threadId, /^web-t-[a-f0-9]{12}$/);

  const planCreate = await f.request(f.alice, `/api/tasks/${task.key}/plans`, {
    method: "POST",
    body: { create: true, agentId: aliceAgent.id, name: "Delivery", items: ["Code", "Test"] },
  });
  assert.equal(planCreate.status, 201);
  assert.equal(planCreate.data.task.state.name, "In Progress");
  assert.equal(planCreate.data.task.plans.length, 1);

  // Bidirectional check: /api/plans and /api/threads/:id include the linked task!
  const plansIdx = await f.request(f.alice, "/api/plans?status=open");
  assert.equal(plansIdx.status, 200);
  const foundPlan = plansIdx.data.plans.find((p) => p.id === planCreate.data.plan.id);
  assert.equal(foundPlan?.task?.key, "ALC-1");

  const threadDetail = await f.request(f.alice, `/api/threads/${encodeURIComponent(thrRes.data.threadId)}`);
  assert.equal(threadDetail.status, 200);
  assert.equal(threadDetail.data.tasks[0]?.key, "ALC-1");
  assert.equal(threadDetail.data.plans[0]?.task?.key, "ALC-1");

  // Panel /mcp tools end-to-end (write + read-only token check)
  const mcpToken = (await f.request(f.alice, "/api/mcp/tokens", { method: "POST", body: { name: "Tasks MCP" } })).data;
  const readToken = (await f.request(f.alice, "/api/mcp/tokens", { method: "POST", body: { name: "Tasks RO", readOnly: true } })).data;
  const mcpCall = async (token, name, args = {}) => {
    const resp = await fetch(`${f.base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    return (await resp.json());
  };

  const mcpCreated = await mcpCall(mcpToken, "cora_task_create", { project: "ALC", title: "Created via /mcp", priority: "low" });
  assert.equal(mcpCreated.result.structuredContent.status, 201);
  assert.equal(mcpCreated.result.structuredContent.data.key, "ALC-2");

  const mcpComment = await mcpCall(mcpToken, "cora_task_comment_add", { task_id: "ALC-2", body: "MCP comment" });
  assert.equal(mcpComment.result.structuredContent.status, 201);

  const mcpList = await mcpCall(readToken, "cora_tasks_list", { project: "ALC" });
  assert.equal(mcpList.result.structuredContent.status, 200);
  assert.equal(mcpList.result.structuredContent.data.tasks.length, 2);

  const mcpDenied = await mcpCall(readToken, "cora_task_create", { project: "ALC", title: "Blocked" });
  assert.ok(mcpDenied.error, "read-only token must refuse cora_task_create");

  // /api/state exposes tasks summary
  const stateRes = await f.request(f.alice, "/api/state");
  assert.equal(stateRes.data.tasks.projects, 1);
  assert.equal(stateRes.data.tasks.open, 2);
  assert.equal(stateRes.data.tasks.inProgress, 1);
});
