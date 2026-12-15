import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { knowledgeWorld } from "./knowledge-fixtures.js";
import { fakeDocker } from "./helpers.js";
import { executeTool } from "../src/tools.js";

const level = (path, suffix = "") => `/api/artifacts/level${suffix}?${new URLSearchParams({ path })}`;

test("artifact level publication follows nearest owner rules for existing and future folders and actual agent pushes", async (t) => {
  const docker = fakeDocker();
  const f = await knowledgeWorld({ docker: docker.path }); t.after(f.close);
  const make = async (actor, path) => {
    const r = await f.request(actor, "/api/artifacts/folders", { method: "POST", body: { path } });
    assert.equal(r.status, 201, JSON.stringify(r.data)); return r.data;
  };
  const set = async (actor, path, policy) => f.request(actor, level(path, "/settings"), { method: "PUT", body: { policy } });
  const view = async (folder) => (await f.request(f.alice, `/api/artifacts/folders/${folder.id}`)).data.folder;
  const a = await make(f.alice, "crm/acme/reports");
  const sibling = await make(f.alice, "crmx/docs");
  const other = await make(f.bob, "crm/bob/docs");
  const agent = f.app.store.createAgent({ name: "Policy writer", model: "ollama/test-model", brainOwnerId: f.alice.user.id, tools: true });
  const desktop = join(docker.desktop(agent.id), "work", "proof"); mkdirSync(desktop, { recursive: true });
  let n = 0;
  const push = async (folder) => {
    writeFileSync(join(desktop, "proof.txt"), `Synthetic policy evidence ${++n}`);
    return f.app.artifacts.push({ agent, folder: folder.path, path: "/home/agent/work/proof", message: `Policy check ${n}` });
  };
  const pending = await push(a); assert.equal(pending.commit.status, "proposed");
  assert.equal((await set(f.alice, "crm", "direct")).status, 200);
  assert.equal((await view(a)).policy, "direct"); assert.equal((await view(a)).policyLevel, "crm");
  assert.equal((await push(a)).commit.status, "published", "the effective rule controls a real desktop upload");
  assert.equal(f.app.store.artifactCommit(pending.commit.id).status, "superseded", "a rule change does not publish an earlier proposal");
  const later = await make(f.alice, "crm/later/docs"); assert.equal(later.policy, "direct");
  assert.equal((await view(sibling)).policy, "review", "prefix matching respects the slash boundary");
  assert.equal((await f.request(f.bob, `/api/artifacts/folders/${other.id}`)).data.folder.policy, "review", "another owner's folders stay unchanged");
  assert.equal((await set(f.alice, "crm/acme", "review")).status, 200);
  assert.equal((await view(a)).policyLevel, "crm/acme"); assert.equal((await push(a)).commit.status, "proposed");
  assert.equal((await set(f.alice, "crm/acme", null)).status, 200);
  assert.equal((await view(a)).policyLevel, "crm");
  await f.request(f.alice, `/api/artifacts/folders/${a.id}`, { method: "PUT", body: { policy: "review" } });
  assert.equal((await view(a)).policyOverride, true); assert.equal((await push(a)).commit.status, "proposed");
  await f.request(f.alice, `/api/artifacts/folders/${a.id}`, { method: "PUT", body: { policy: null } });
  assert.equal((await view(a)).policyOverride, false); assert.equal((await push(a)).commit.status, "published");
  assert.ok(f.app.artifacts.foldersFor(agent).find((item) => item.folder === a.path).publishing.includes("at once"));
  const nextAgent = f.app.store.createAgent({ name: "Not a writer", model: "ollama/test-model", brainOwnerId: f.alice.user.id, tools: true });
  await f.request(f.alice, `/api/artifacts/folders/${a.id}`, { method: "PUT", body: { writers: [agent.id] } });
  await assert.rejects(f.app.artifacts.push({ agent: nextAgent, folder: a.path, path: "/home/agent/work/proof" }), /may not push/);
  assert.equal((await set(f.alice, "crm", null)).status, 200);
  assert.equal((await view(a)).policy, "review"); assert.equal((await view(later)).policy, "review");
});

test("artifact level policy changes enforce ownership and validation without granting agent or team access", async (t) => {
  const f = await knowledgeWorld(); t.after(f.close);
  const folder = (await f.request(f.alice, "/api/artifacts/folders", { method: "POST", body: { path: "clienti/acme/docs" } })).data;
  const set = (actor, body) => f.request(actor, level("clienti", "/settings"), { method: "PUT", body });
  await f.request(f.alice, level("clienti", "/access"), { method: "PUT", body: { default: "none", users: { [f.bob.user.id]: "write" } } });
  assert.equal((await set(f.bob, { policy: "direct" })).status, 403, "a team writer is not the owner");
  await f.request(f.alice, `/api/artifacts/folders/${folder.id}`, { method: "PUT", body: { reviewers: [f.bob.user.id] } });
  assert.equal((await set(f.bob, { policy: "direct" })).status, 403, "a reviewer is not the owner");
  for (const body of [{}, { policy: "yes" }, { policy: false }, { policy: {} }]) assert.equal((await set(f.alice, body)).status, 400);
  assert.equal((await f.request(f.alice, level("clienti"))).data.settings.policy, null);
  assert.equal((await f.request(f.alice, level("clienti/acme/docs", "/settings"), { method: "PUT", body: { policy: "direct" } })).status, 404);
  assert.equal((await set(f.alice, { policy: "direct" })).status, 200);
  assert.equal((await f.request(f.admin, `/api/artifacts/folders/${folder.id}`)).status, 403, "publication is separate from access");
  const reloaded = await f.request(f.alice, level("clienti"));
  assert.deepEqual(reloaded.data.settings, { policy: "direct", effective: "direct", level: "clienti" });
});


test("artifact level rules do not bypass encrypted or sealed folder workflows", async (t) => {
  const docker = fakeDocker();
  const f = await knowledgeWorld({ docker: docker.path }); t.after(f.close);
  const encrypted = f.app.artifacts.createFolder({ path: "clients/private/encrypted", createdBy: { kind: "user", id: f.alice.user.id } });
  f.app.store.setValue(`encryptedFolder:${encrypted.id}`, true);
  const sealed = f.app.store.createAgent({ name: "Sealed policy agent", model: "ollama/test-model", brainOwnerId: f.alice.user.id, sealed: true, tools: true });
  const folder = f.app.artifacts.createFolder({ path: "clients/sealed/report", createdBy: { kind: "agent", id: sealed.id } });
  assert.equal(folder.sealedAgentId, sealed.id);
  const saved = await f.request(f.alice, level("clients", "/settings"), { method: "PUT", body: { policy: "direct" } });
  assert.equal(saved.status, 200);
  assert.equal(f.app.artifacts.folderView(encrypted).policy, "review");
  assert.equal(f.app.artifacts.folderView(encrypted).policyLevel, "");
  assert.equal(f.app.artifacts.folderView(folder).policy, "review");
  const path = join(docker.desktop(sealed.id), "work", "proof"); mkdirSync(path, { recursive: true }); writeFileSync(join(path, "report.txt"), "Synthetic sealed report");
  const result = await f.app.artifacts.push({ agent: sealed, folder: folder.path, path: "/home/agent/work/proof" });
  assert.equal(result.commit.status, "proposed", "a parent rule never publishes a sealed payload");
  await assert.rejects(f.app.artifacts.push({ agent: sealed, folder: encrypted.path, path: "/home/agent/work/proof" }), /cifrat|encrypted/i);
});


test("artifact folder creation honors explicit choices and preserves legacy direct publication once", async (t) => {
  const f = await knowledgeWorld(); t.after(f.close);
  const make = async (path, policy) => {
    const r = await f.request(f.alice, "/api/artifacts/folders", { method: "POST", body: { path, ...(policy === undefined ? {} : { policy }) } });
    assert.equal(r.status, 201, JSON.stringify(r.data)); return r.data;
  };
  const legacy = await make("crm/legacy/direct", "direct");
  const record = f.app.store.artifactFolder(legacy.id); delete record.policyOverride;
  f.app.store.writeArtifactFolder(record); f.app.store.setValue("artifactPublicationPolicyVersion", 0);
  f.app.artifacts.migratePublicationPolicies();
  assert.deepEqual(f.app.store.artifactFolder(legacy.id), { ...record, policyOverride: true });
  f.app.store.setValue("artifactLevelPolicies", { crm: { [f.alice.user.id]: { policy: "review" } } });
  const direct = await make("crm/new/direct", "direct");
  assert.equal(direct.policy, "direct"); assert.equal(direct.policyOverride, true);
  assert.equal(f.app.artifacts.folderView(f.app.store.artifactFolder(legacy.id)).policy, "direct", "a pre-existing owner choice survives parent review");
  f.app.store.setValue("artifactLevelPolicies", { crm: { [f.alice.user.id]: { policy: "direct" } } });
  const review = await make("crm/new/review", "review");
  assert.equal(review.policy, "review"); assert.equal(review.policyOverride, true);
  const inherit = await make("crm/new/inherit", null);
  assert.equal(inherit.policy, "direct"); assert.equal(inherit.policyOverride, false);
  const implicit = await make("crm/new/default"); assert.equal(implicit.policy, "direct"); assert.equal(implicit.policyOverride, false);
  await f.request(f.alice, `/api/artifacts/folders/${legacy.id}`, { method: "PUT", body: { policy: null } });
  f.app.artifacts.migratePublicationPolicies();
  assert.equal(f.app.store.artifactFolder(legacy.id).policyOverride, false, "rerunning startup never restores a deliberately cleared override");
});

test("where every owner keeps their own, an agent makes a folder publish at once only for the person who owns it", async (t) => {
  const docker = fakeDocker();
  const f = await knowledgeWorld({ docker: docker.path }); t.after(f.close);
  const channelId = "1577720302320750733";
  const agent = f.app.store.createAgent({ name: "Fab", model: "ollama/test-model", brainOwnerId: f.alice.user.id, ownerId: "discord:111", tools: true });
  f.app.store.createAgent({ name: "Bob helper", model: "ollama/test-model", brainOwnerId: f.bob.user.id, ownerId: "discord:222", tools: true });
  const alice = { kind: "owner", id: "111", name: "alice" }, bob = { kind: "owner", id: "222", name: "bob" };
  const guest = { kind: "authorized", id: "333", name: "guest" }, stranger = { kind: "owner", id: "999", name: "stranger" };
  const desktop = join(docker.desktop(agent.id), "work", "site"); mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, "index.html"), "<h1>Synthetic site</h1>");
  const push = (folder, requester, create) => f.app.artifacts.push({ agent, folder, path: "/home/agent/work/site", message: "site", requester, channelId, create });
  const update = (folder, requester, args = { policy: "direct" }) => executeTool({ name: "artifact_folder_update", args: { folder, ...args } }, { agent, store: f.app.store, artifacts: f.app.artifacts, knowledge: f.app.knowledge, requester, channelId });
  const policy = (folder) => f.app.store.artifactFolderByPath(folder)?.policy;

  for (const someone of [bob, guest, stranger]) await assert.rejects(push("progetti/prova", someone, { description: "Prova", kind: "site", policy: "direct" }), /only the owner of this folder decides/, someone.name);
  assert.equal(f.app.store.artifactFolderByPath("progetti/prova"), null, "a refused folder is not left behind half made");
  const made = await push("progetti/prova", alice, { description: "Prova", kind: "site", policy: "direct" });
  assert.equal(made.commit.status, "published", "its owner asked from her chat: the first push is live");
  assert.equal(policy("progetti/prova"), "direct");
  assert.match(f.app.artifacts.pushReceipt(made), /^PUBLISHED.*\nnew folder progetti\/prova: every agent may push to it; pushes are published at once\./);

  const later = await push("progetti/altra", alice, { description: "Altra" });
  assert.equal(later.commit.status, "proposed");
  await f.request(f.alice, `/api/artifacts/folders/${later.folder.id}`, { method: "PUT", body: { reviewers: [f.bob.user.id] } });
  for (const someone of [bob, guest, stranger, { kind: "owner", id: f.bob.user.id, name: "bob" }]) assert.match((await update("progetti/altra", someone)).text, /^error: only the owner of this folder decides/, `${someone.name} ${someone.id}`);
  assert.equal(policy("progetti/altra"), "review", "another owner, a reviewer or a guest leave it under review");
  assert.equal((await update("progetti/altra", bob, { title: "Altra di Alice" })).text, "progetti/altra updated. Who may push: all agents. Publishing: each push waits for a reviewer. Title: Altra di Alice.", "who may push and the title still change for whoever may ask");
  assert.equal((await update("progetti/altra", alice)).text, "progetti/altra updated. Who may push: all agents. Publishing: published at once. Title: Altra di Alice.");
  assert.equal(policy("progetti/altra"), "direct");
  assert.match(f.app.store.recentActivity(20).map((item) => item.text).join("\n"), /Fab ha cambiato progetti\/altra per alice: si pubblica subito/);
  assert.equal((await update("progetti/altra", { kind: "owner", id: f.alice.user.id, name: "alice" }, { policy: "review" })).text, "progetti/altra updated. Who may push: all agents. Publishing: each push waits for a reviewer. Title: Altra di Alice.", "from the panel chat, the owner is the member talking");
  assert.equal(policy("progetti/altra"), "review");
});

test("inherited direct level policy keeps /api/artifacts reviews empty across repeated pulls/pushes and real multi-agent conflicts", async (t) => {
  const docker = fakeDocker();
  const f = await knowledgeWorld({ docker: docker.path }); t.after(f.close);
  const folder = (await f.request(f.alice, "/api/artifacts/folders", { method: "POST", body: { path: "crm/acme/leads" } })).data;
  assert.equal((await f.request(f.alice, level("crm", "/settings"), { method: "PUT", body: { policy: "direct" } })).status, 200);
  const a1 = f.app.store.createAgent({ name: "Lead writer 1", model: "ollama/test-model", brainOwnerId: f.alice.user.id, tools: true });
  const a2 = f.app.store.createAgent({ name: "Lead writer 2", model: "ollama/test-model", brainOwnerId: f.alice.user.id, tools: true });

  const seed = join(docker.desktop(a1.id), "work", "seed"); mkdirSync(seed, { recursive: true });
  writeFileSync(join(seed, "leads.csv"), "id,name\n1,Alpha\n");
  const c0 = await f.app.artifacts.push({ agent: a1, folder: folder.path, path: "/home/agent/work/seed", message: "seed" });
  assert.equal(c0.commit.status, "published");

  await f.app.artifacts.pull({ agent: a1, folder: folder.path });
  const pulled = join(docker.desktop(a1.id), "work", "artifacts", "crm", "acme", "leads");
  writeFileSync(join(pulled, "leads.csv"), "id,name\n1,Alpha\n2,Beta\n");
  const c1 = await f.app.artifacts.push({ agent: a1, folder: folder.path, path: "/home/agent/work/artifacts/crm/acme/leads", message: "add Beta" });
  assert.equal(c1.commit.status, "published");

  writeFileSync(join(pulled, "leads.csv"), "id,name\n1,Alpha\n2,Beta\n3,Gamma\n");
  const c2 = await f.app.artifacts.push({ agent: a1, folder: folder.path, path: "/home/agent/work/artifacts/crm/acme/leads", message: "add Gamma" });
  assert.equal(c2.commit.status, "published");

  const other = join(docker.desktop(a2.id), "work", "other"); mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "leads.csv"), "id,name\n1,Alpha\n2,Beta\n3,Gamma\n4,Delta\n");
  const c3 = await f.app.artifacts.push({ agent: a2, folder: folder.path, path: "/home/agent/work/other", message: "add Delta by a2" });
  assert.equal(c3.commit.status, "published");

  writeFileSync(join(pulled, "leads.csv"), "id,name\n1,Alpha\n2,Beta\n3,Gamma\n5,Epsilon\n");
  const clash = await f.app.artifacts.push({ agent: a1, folder: folder.path, path: "/home/agent/work/artifacts/crm/acme/leads", message: "stale push by a1" });
  assert.equal(clash.commit.status, "conflict");
  assert.equal(clash.persisted, false);

  const overview = await f.request(f.alice, "/api/artifacts");
  assert.equal(overview.status, 200);
  assert.deepEqual(overview.data.reviews, []);
  const info = await f.request(f.alice, `/api/artifacts/folders/${folder.id}`);
  assert.equal(info.status, 200);
  assert.equal(info.data.folder.conflicts, 0);
  assert.equal(info.data.folder.pending, 0);
  assert.equal(info.data.folder.head, c3.commit.id);
});
