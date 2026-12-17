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

test("Immutable commit audit log (task_commits): full lifecycle, deleted task retention, activity log, REST, agent task_log and Panel /mcp", async (t) => {
  const f = await knowledgeWorld();
  t.after(f.close);

  const logged = [];
  f.app.store.tasks.setLogger((entry) => logged.push(entry));

  const aliceAgent = (await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "AuditBot", model: "ollama/test", tools: true, enabled: true } })).data;
  const proj = (await f.request(f.alice, "/api/tasks/projects", {
    method: "POST",
    body: { key: "AUD", name: "Audit Project", defaultAccess: "none", agents: ["*"] },
  })).data;

  // Create two tasks + perform move, edit, comment, relation, plan lifecycle, and deletion
  const t1 = (await f.request(f.alice, "/api/tasks", {
    method: "POST",
    body: { project: "AUD", title: "Track every mutation", state: "Backlog", priority: "low" },
  })).data;
  const t2 = (await f.request(f.alice, "/api/tasks", {
    method: "POST",
    body: { project: "AUD", title: "Deleted later", state: "Todo" },
  })).data;

  const agentObj = f.app.store.agent(aliceAgent.id);
  const ctx = { agent: agentObj, store: f.app.store, channelId: "thr-aud-1", canManagePlan: true, requester: { kind: "owner", id: f.alice.user.id }, knowledge: f.app.brain.knowledge };

  // Update with thread_id: "current" + priority
  await executeTool({ name: "task_update", args: { task: t1.key, priority: "high", thread_id: "current" } }, ctx);
  // No-op update must not create a duplicate commit
  const commitsBeforeNoop = f.app.store.tasks.listTaskCommits(t1.key, f.alice.user).length;
  await executeTool({ name: "task_update", args: { task: t1.key, priority: "high" } }, ctx);
  assert.equal(f.app.store.tasks.listTaskCommits(t1.key, f.alice.user).length, commitsBeforeNoop);

  // Plan start (auto Backlog -> In Progress) + advance to completion
  const plan = JSON.parse((await executeTool({ name: "thread_plan_create", args: { name: "Audit Plan", items: ["Only step"] } }, ctx)).text);
  await executeTool({ name: "thread_plan_advance", args: { id: plan.id, revision: plan.revision, step: 1 } }, ctx);

  // Comment, relation, and explicit move to In Review
  await executeTool({ name: "task_comment", args: { task: t1.key, body: "Verified commit chain." } }, ctx);
  await executeTool({ name: "task_relate", args: { task: t1.key, relation: "blocks", other: t2.key } }, ctx);
  await executeTool({ name: "task_update", args: { task: t1.key, state: "In Review" } }, ctx);

  // Delete t2: immutable history must survive deletion!
  await executeTool({ name: "task_delete", args: { task: t2.key } }, ctx);

  // Inspect commits via agent task_log (task & project)
  const t1Log = JSON.parse((await executeTool({ name: "task_log", args: { task: t1.key } }, ctx)).text);
  const actions = t1Log.map((c) => c.action);
  assert.ok(actions.includes("task.created"));
  assert.ok(actions.includes("task.updated"));
  assert.ok(actions.includes("plan.started"));
  assert.ok(actions.includes("plan.completed"));
  assert.ok(actions.includes("comment.added"));
  assert.ok(actions.includes("relation.added"));
  assert.ok(actions.includes("task.moved"));
  assert.match(t1Log[0].id, /^tcm_[a-f0-9]{12}$/);
  // Verify parent commit chain links sequentially
  for (let i = 0; i < t1Log.length - 1; i++) {
    assert.equal(t1Log[i].parentCommitId, t1Log[i + 1].id);
  }

  // Deleted task history still readable via task_log & REST
  const t2Log = JSON.parse((await executeTool({ name: "task_log", args: { task: t2.key } }, ctx)).text);
  assert.equal(t2Log[0].action, "task.deleted");
  assert.equal(t2Log[0].snapshot.title, "Deleted later");

  const projLog = JSON.parse((await executeTool({ name: "task_log", args: { project: "AUD", task_key: t2.key } }, ctx)).text);
  assert.equal(projLog.length, 2);

  // REST + multi-owner isolation: Alice reads commits, Bob gets 404
  const aliceCommits = await f.request(f.alice, `/api/tasks/${t1.key}/commits`);
  assert.equal(aliceCommits.status, 200);
  assert.equal(aliceCommits.data.commits.length, t1Log.length);
  assert.equal((await f.request(f.bob, `/api/tasks/${t1.key}/commits`)).status, 404);
  assert.equal((await f.request(f.bob, `/api/tasks/projects/${proj.id}/commits`)).status, 404);

  // Panel /mcp commit tools work with read-only token
  const readToken = (await f.request(f.alice, "/api/mcp/tokens", { method: "POST", body: { name: "Audit RO", readOnly: true } })).data;
  const mcpCall = async (name, args) => {
    const resp = await fetch(`${f.base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${readToken.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    return resp.json();
  };
  const mcpTaskCommits = await mcpCall("cora_task_commits_list", { task_id: t1.key });
  assert.equal(mcpTaskCommits.result.structuredContent.status, 200);
  assert.equal(mcpTaskCommits.result.structuredContent.data.commits.length, t1Log.length);
  const mcpProjCommits = await mcpCall("cora_task_project_commits_list", { project_id: "AUD", taskKey: t2.key });
  assert.equal(mcpProjCommits.result.structuredContent.status, 200);
  assert.equal(mcpProjCommits.result.structuredContent.data.commits.length, 2);

  // Global activity logger received commit entries
  assert.ok(logged.length >= t1Log.length + 2);
  assert.ok(logged.every((entry) => entry.type === "task"));
});

test("Agents know how to use Cora Tasks across chat & routines, keep Linear optional, see [Task del thread], and can create projects on authorized request", async (t) => {
  const f = await knowledgeWorld();
  t.after(f.close);

  const worker = (await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "Worker", model: "ollama/test", tools: false, enabled: true } })).data;
  const sealed = (await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "SealedWorker", model: "ollama/test", tools: true, enabled: true, sealed: true } })).data;
  const workerObj = f.app.store.agent(worker.id);
  const sealedObj = f.app.store.agent(sealed.id);

  // 1. Agent creates a project on explicit owner request; routine & unauthorized turns cannot
  const chatCtx = { agent: workerObj, store: f.app.store, channelId: "1582683975019794502", canManagePlan: true, requester: { kind: "owner", id: f.alice.user.id }, knowledge: f.app.brain.knowledge };
  const createdProj = JSON.parse((await executeTool({ name: "task_project_create", args: { key: "OPS", name: "Operations" } }, chatCtx)).text);
  assert.equal(createdProj.key, "OPS");
  assert.equal(createdProj.canWrite, true);

  const routineDenied = (await executeTool({ name: "task_project_create", args: { key: "NOPE", name: "Routine" } }, { ...chatCtx, routine: true, requester: null })).text;
  assert.match(routineDenied, /error:/);

  const emailDenied = (await executeTool({ name: "task_create", args: { project: "OPS", title: "From email" } }, { ...chatCtx, emailInvocation: { id: "em-1" } })).text;
  assert.match(emailDenied, /error:/);

  // Sealed agent creating its own project stays isolated to [sealed.id]
  const sealedProj = JSON.parse((await executeTool({ name: "task_project_create", args: { key: "SLD", name: "Sealed Board", agents: ["*"] } }, {
    agent: sealedObj, store: f.app.store, channelId: "thr-sld", canManagePlan: true, requester: { kind: "owner", id: f.alice.user.id }, knowledge: f.app.brain.knowledge,
  })).text);
  assert.deepEqual(sealedProj.agents, [sealedObj.id]);

  // 2. Agent creates a task bound to current thread and routine can still read/comment on it
  const opsTask = JSON.parse((await executeTool({ name: "task_create", args: { project: "OPS", title: "Nightly check", thread_id: "current" } }, chatCtx)).text);
  assert.equal(opsTask.threadId, "1582683975019794502");
  const routineComment = JSON.parse((await executeTool({ name: "task_comment", args: { task: "OPS-1", body: "Routine check green." } }, {
    agent: workerObj, store: f.app.store, channelId: "1582683975019794502", routine: true, requester: null, knowledge: f.app.brain.knowledge,
  })).text);
  assert.equal(routineComment.body, "Routine check green.");

  // 3. Linear coexistence: creating a thread plan without task_id works freely (no Cora Task required)
  const linearPlan = JSON.parse((await executeTool({ name: "thread_plan_create", args: { name: "MTRO-1570 rollout", items: ["Verify", "Deploy"] } }, {
    agent: workerObj, store: f.app.store, channelId: "thr-mtro-linear", canManagePlan: true, requester: { kind: "owner", id: f.alice.user.id }, knowledge: f.app.brain.knowledge,
  })).text);
  assert.equal(linearPlan.taskId, undefined);

  // 4. Inspect real system prompt + tool list + [Task del thread] context via Brain.tasksPrompt & live turn
  const taskActor = { kind: "agent", id: workerObj.id, name: workerObj.name, agent: workerObj, user: f.alice.user };
  const promptText = f.app.brain.tasksPrompt(workerObj, taskActor);
  assert.match(promptText, /## Tasks/);
  assert.match(promptText, /non è obbligatorio/i);
  assert.match(promptText, /Linear/);
  assert.match(promptText, /OPS \(Operations\)/);
  assert.match(promptText, /task_create/);
  assert.match(promptText, /task_log/);
  assert.match(promptText, /Non passare mai chiavi Linear o Asana in task_id/);

  // Real LLM turn in linked thread verifies tools exposure (chat + routine) and [Task del thread] injection
  const seen = [];
  f.state.answer = (body) => {
    seen.push(body);
    return { content: "OK" };
  };
  await f.app.brain.chatTurn({
    agent: workerObj,
    history: [{ kind: "owner", author: "Alice", authorId: f.alice.user.id, content: "Stato del task?", at: new Date().toISOString() }],
    channel: { id: "1582683975019794502", name: "OPS thread" },
    forced: true,
    computer: false,
    authorized: true,
    requestAuthorized: true,
  });
  assert.ok(seen.length >= 1);
  const chatTurnBody = seen.at(-1);
  const chatSys = chatTurnBody.messages.find((m) => m.role === "system")?.content || "";
  const chatUser = chatTurnBody.messages.find((m) => m.role === "user")?.content || "";
  const chatToolNames = (chatTurnBody.tools || []).map((t) => t.function.name);
  assert.match(chatSys, /## Tasks/);
  assert.match(chatSys, /OPS \(Operations\)/);
  assert.match(chatUser, /\[Task del thread\]/);
  assert.match(chatUser, /OPS-1/);
  for (const name of ["task_projects", "task_project_create", "task_list", "task_get", "task_create", "task_update", "task_comment", "task_relate", "task_log", "task_delete"]) {
    assert.ok(chatToolNames.includes(name), `chat turn missing tool ${name}`);
  }

  // Routine turn receives task_* tools (except task_project_create) + ## Tasks
  const beforeRoutine = seen.length;
  const createdRoutine = f.app.store.createRoutine(workerObj.id, { name: "Check OPS", schedule: "0 9 * * *", prompt: "Check OPS-1", channelId: "1582683975019794502", enabled: true });
  await f.app.brain.routineTurn({
    agent: workerObj,
    routine: createdRoutine,
    history: [],
    channel: { id: "1582683975019794502", name: "OPS thread" },
  });
  assert.equal(seen.length, beforeRoutine + 1, "routine turn must reach the model");
  const routineBody = seen.at(-1);
  const routineSys = routineBody.messages.find((m) => m.role === "system")?.content || "";
  assert.match(routineSys, /## Tasks/);
  const routineToolNames = (routineBody.tools || []).map((t) => t.function.name);
  assert.ok(routineToolNames.includes("task_list"));
  assert.ok(routineToolNames.includes("task_comment"));
  assert.ok(routineToolNames.includes("task_log"));
  assert.ok(!routineToolNames.includes("task_project_create"), "routine turn must not expose task_project_create");
});

test("board scrollbar metrics and background pan target detection", async () => {
  const { computeBoardScrollbarMetrics, isBoardPanTarget, TASKS_EXTRA_I18N } = await import("../web/tasks.js");

  // Non-scrollable board hides the scrollbar
  const fits = computeBoardScrollbarMetrics({ scrollWidth: 900, clientWidth: 1100, scrollLeft: 0, trackWidth: 1080 });
  assert.equal(fits.scrollable, false);
  assert.equal(fits.maxScroll, 0);
  assert.equal(fits.thumbWidth, 0);

  // Scrollable board calculates proportional thumb width & offset accurately
  const start = computeBoardScrollbarMetrics({ scrollWidth: 1738, clientWidth: 1100, scrollLeft: 0, trackWidth: 1000 });
  assert.equal(start.scrollable, true);
  assert.equal(start.maxScroll, 638);
  assert.equal(start.thumbWidth, 633);
  assert.equal(start.thumbOffset, 0);
  assert.equal(start.percent, 0);

  const mid = computeBoardScrollbarMetrics({ scrollWidth: 1738, clientWidth: 1100, scrollLeft: 319, trackWidth: 1000 });
  assert.equal(mid.percent, 50);
  assert.equal(mid.thumbOffset, Math.round((1000 - 633) * 0.5));

  const end = computeBoardScrollbarMetrics({ scrollWidth: 1738, clientWidth: 1100, scrollLeft: 9999, trackWidth: 1000 });
  assert.equal(end.percent, 100);
  assert.equal(end.thumbOffset, 1000 - 633);

  // Very wide boards enforce minimum thumb width
  const huge = computeBoardScrollbarMetrics({ scrollWidth: 20000, clientWidth: 400, scrollLeft: 1000, trackWidth: 380, minThumbWidth: 44 });
  assert.equal(huge.scrollable, true);
  assert.equal(huge.thumbWidth, 44);

  // Pan target guard: empty board/column areas pan; cards, headers, and interactive controls do not
  const makeTarget = (matchedSelectors = []) => ({
    closest(sel) {
      const parts = sel.split(",").map((s) => s.trim());
      return parts.some((p) => matchedSelectors.includes(p)) ? {} : null;
    },
  });
  assert.equal(isBoardPanTarget(makeTarget([])), true);
  assert.equal(isBoardPanTarget(makeTarget([".task-card"])), false);
  assert.equal(isBoardPanTarget(makeTarget([".task-col-head"])), false);
  assert.equal(isBoardPanTarget(makeTarget(["button"])), false);
  assert.equal(isBoardPanTarget(makeTarget(["a"])), false);
  assert.equal(isBoardPanTarget(makeTarget(["[draggable='true']"])), false);
  assert.equal(isBoardPanTarget(null), false);

  // Multilingual aria-label present in ES/DE and EN
  assert.ok(TASKS_EXTRA_I18N.es["Scorri la bacheca orizzontalmente"]);
  assert.ok(TASKS_EXTRA_I18N.de["Scorri la bacheca orizzontalmente"]);
});


test("column scrollbar pan guard, vertical drag auto-scroll, and task detail sections", async () => {
  const {
    isPointerOnVerticalScrollbar,
    computeColumnDragScrollDelta,
    TASK_DETAIL_SECTIONS,
    resolveTaskDetailSection,
    TASKS_EXTRA_I18N,
  } = await import("../web/tasks.js");

  // Non-scrollable column body never blocks panning
  const shortCol = {
    scrollHeight: 200,
    clientHeight: 400,
    offsetWidth: 266,
    clientWidth: 266,
    getBoundingClientRect: () => ({ left: 100, right: 366 }),
  };
  assert.equal(isPointerOnVerticalScrollbar(shortCol, 362), false);

  // Vertically scrollable column with classic scrollbar blocks pan on right edge, allows interior
  const classicCol = {
    scrollHeight: 1200,
    clientHeight: 500,
    offsetWidth: 266,
    clientWidth: 258,
    getBoundingClientRect: () => ({ left: 100, right: 366 }),
  };
  assert.equal(isPointerOnVerticalScrollbar(classicCol, 362), true);
  assert.equal(isPointerOnVerticalScrollbar(classicCol, 353), true);
  assert.equal(isPointerOnVerticalScrollbar(classicCol, 220), false);
  assert.equal(isPointerOnVerticalScrollbar(classicCol, 370), false);

  // Overlay scrollbar (offsetWidth === clientWidth) still guards the rightmost 14px hit zone
  const overlayCol = {
    scrollHeight: 1200,
    clientHeight: 500,
    offsetWidth: 266,
    clientWidth: 266,
    getBoundingClientRect: () => ({ left: 100, right: 366 }),
  };
  assert.equal(isPointerOnVerticalScrollbar(overlayCol, 358), true);
  assert.equal(isPointerOnVerticalScrollbar(overlayCol, 340), false);
  assert.equal(isPointerOnVerticalScrollbar(null, 358), false);

  // Vertical drag-over auto-scroll inside a tall column
  assert.equal(computeColumnDragScrollDelta({ clientY: 110, rectTop: 100, rectBottom: 600, scrollHeight: 1200, clientHeight: 500 }), -12);
  assert.equal(computeColumnDragScrollDelta({ clientY: 580, rectTop: 100, rectBottom: 600, scrollHeight: 1200, clientHeight: 500 }), 12);
  assert.equal(computeColumnDragScrollDelta({ clientY: 350, rectTop: 100, rectBottom: 600, scrollHeight: 1200, clientHeight: 500 }), 0);
  assert.equal(computeColumnDragScrollDelta({ clientY: 110, rectTop: 100, rectBottom: 600, scrollHeight: 400, clientHeight: 500 }), 0);
  assert.equal(computeColumnDragScrollDelta({ clientY: 50, rectTop: 100, rectBottom: 600, scrollHeight: 1200, clientHeight: 500 }), 0);

  // Task detail section sidebar resolution & multilingual labels
  assert.deepEqual(TASK_DETAIL_SECTIONS, ["descrizione", "piani", "subtask", "relazioni", "commenti", "commit"]);
  assert.equal(resolveTaskDetailSection(""), "descrizione");
  assert.equal(resolveTaskDetailSection("unknown"), "descrizione");
  assert.equal(resolveTaskDetailSection("piani"), "piani");
  assert.equal(resolveTaskDetailSection("COMMIT"), "commit");
  assert.equal(resolveTaskDetailSection("commenti"), "commenti");
  for (const lang of ["es", "de"]) {
    assert.ok(TASKS_EXTRA_I18N[lang]["Descrizione"]);
    assert.ok(TASKS_EXTRA_I18N[lang]["Testo e specifiche"]);
    assert.ok(TASKS_EXTRA_I18N[lang]["1 piano"]);
    assert.ok(TASKS_EXTRA_I18N[lang]["1 commento"]);
  }
});
