import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";
import { TG_GROUP, TG_OWNER, TG_STRANGER } from "./helpers.js";

test("each chat person has one role with an agent: owner, work, talk only or none, set from its Authorizations", async (t) => {
  const f = await knowledgeWorld(); t.after(f.close);
  f.app.store.updateSettings({ transport: "telegram", transports: ["telegram"], telegramChatIds: [TG_GROUP] });
  const nico = (await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "Nico", tools: false, channelIds: ["tg:" + TG_GROUP] } })).data;
  const contact = "telegram:" + TG_STRANGER, channelId = "tg:" + TG_GROUP;
  const message = { id: "role-contact", kind: "human", authorId: TG_STRANGER, authorName: "Virginia Test", content: "Nico, ci sei?", at: Date.now() };
  f.app.store.appendArchive(channelId, message);
  const path = "/api/agents/" + nico.id + "/permissions";
  const agent = () => f.app.store.agent(nico.id);
  const state = f.app.orchestrator.state(channelId);
  const roleOf = async () => (await f.request(f.alice, path)).data.people.find((person) => person.id === contact).role;
  const setRole = (role) => f.request(f.alice, path, { method: "PUT", body: { id: contact, role } });

  assert.equal(await roleOf(), "none");
  assert.equal(f.app.knowledge.acceptsMessage(agent(), message, channelId), false, "on a shared space nobody else is answered");

  const talk = await setRole("talk");
  assert.equal(talk.status, 200);
  assert.equal(talk.data.people.find((person) => person.id === contact).role, "talk");
  assert.equal(f.app.store.mayTalkToAgent(contact, nico.id), true);
  assert.equal(f.app.store.hasAgentPermission(contact, nico.id), false);
  assert.equal(f.app.knowledge.acceptsMessage(agent(), message, channelId), true, "talk only: the agent answers");
  assert.equal(f.app.orchestrator.authorized(message, agent(), state), false, "talk only: no work on its computer");
  assert.equal(f.app.knowledge.ownsMessage(agent(), { ...message, channelId }), true, "what they say is part of the conversation the agent sees");

  assert.equal((await setRole("work")).status, 200);
  assert.equal(await roleOf(), "work");
  assert.equal(f.app.orchestrator.authorized(message, agent(), state), true);
  assert.equal(f.app.store.settings.permissions.find((grant) => grant.id === contact).talk, undefined, "work replaces talk only");

  assert.equal((await setRole("owner")).status, 200);
  assert.equal(await roleOf(), "owner");
  assert.deepEqual(f.app.store.agentOwnerChats(agent()), [contact]);
  assert.equal(f.app.store.hasAgentPermission(contact, nico.id), false, "an owner needs no grant");
  assert.equal(f.app.orchestrator.authorized(message, agent(), state), true);
  assert.equal(f.app.knowledge.acceptsMessage(agent(), message, channelId), true);

  // An owner in the chats is changed like anyone else.
  assert.equal((await setRole("talk")).status, 200);
  assert.equal(await roleOf(), "talk");
  assert.deepEqual(f.app.store.agentOwnerChats(agent()), []);
  assert.equal(agent().ownerId, "");
  assert.equal(f.app.orchestrator.authorized(message, agent(), state), false);

  assert.equal((await setRole("none")).status, 200);
  assert.equal(await roleOf(), "none");
  assert.equal(f.app.knowledge.acceptsMessage(agent(), message, channelId), false);
  assert.deepEqual(f.app.store.settings.permissions, []);

  // The older switch still works, and a wrong role or person is refused with nothing changed.
  assert.equal((await f.request(f.alice, path, { method: "PUT", body: { id: contact, allowed: true } })).status, 200);
  assert.equal(await roleOf(), "work");
  assert.equal((await setRole("admin")).status, 400);
  assert.equal((await f.request(f.alice, path, { method: "PUT", body: { id: "telegram:987654321", role: "talk" } })).status, 400);
  assert.equal((await f.request(f.bob, path, { method: "PUT", body: { id: contact, role: "owner" } })).status, 403);
  assert.equal(await roleOf(), "work");

  // A talk-only grant survives a restart and a space-wide rewrite of the permissions that does not mention it.
  assert.equal((await setRole("talk")).status, 200);
  const reopened = new Store(f.app.store.home);
  try { assert.equal(reopened.mayTalkToAgent(contact, nico.id), true); } finally { reopened.close(); }
  assert.equal((await f.request(f.admin, "/api/permissions", { method: "PUT", body: { grants: [] } })).status, 200);
  assert.equal(f.app.store.mayTalkToAgent(contact, nico.id), true);

  // The owner of the space answers for their own agent: that role is not changed here.
  f.app.store.updateSettings({ telegramOwnerIds: [TG_OWNER] });
  f.app.store.appendArchive(channelId, { id: "space-owner", kind: "owner", authorId: TG_OWNER, authorName: "Space Owner", content: "Ciao", at: Date.now() });
  const own = (await f.request(f.admin, "/api/agents", { method: "POST", body: { name: "Own agent", tools: false, channelIds: [channelId] } })).data;
  const ownPath = "/api/agents/" + own.id + "/permissions";
  const spaceOwner = (await f.request(f.admin, ownPath)).data.people.find((person) => person.id === "telegram:" + TG_OWNER);
  assert.equal(spaceOwner.role, "owner"); assert.equal(spaceOwner.locked, true);
  assert.equal((await f.request(f.admin, ownPath, { method: "PUT", body: { id: "telegram:" + TG_OWNER, role: "none" } })).status, 409);
});
