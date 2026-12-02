import assert from "node:assert/strict";
import { test } from "node:test";
import { ubercalWorld, UBERCAL_ACCESS, UBERCAL_REFRESH } from "./ubercal-fixtures.js";
import { connectorCatalog, connectorForTool } from "../src/connectors/index.js";

const grant = (f, agents) => f.call("/api/connectors/keys/ubercal", { method: "PUT", body: { agents } });

test("Ubercal signs in with a dynamically registered public client, PKCE and the MCP resource, and names the account", async (t) => {
  const f = await ubercalWorld(t);
  const card = connectorCatalog({ origin: "https://cora.test" }).find((item) => item.id === "ubercal");
  assert.equal(card.secret, "CORA_UBERCAL_TOKEN"); assert.ok(card.oauth); assert.equal(card.redirect, "https://cora.test/connectors/oauth/ubercal/callback");
  assert.equal(card.name, "Ubercal");
  const key = await f.call("/api/connectors/keys/ubercal", { method: "POST", body: { mode: "key", token: "uc-key" } });
  assert.equal(key.status, 400, "there is no key: only the account sign-in");
  const { record, url } = await f.connectOAuth();
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("resource"), "https://ubercal.fluxkit.dev/mcp");
  assert.equal(url.searchParams.get("scope"), "calendar");
  assert.equal(f.remote.registrations[0].token_endpoint_auth_method, "none");
  assert.deepEqual(f.remote.registrations[0].redirect_uris, [url.searchParams.get("redirect_uri")]);
  assert.ok(f.remote.tokens[0].code_verifier); assert.equal(f.remote.tokens[0].client_secret, undefined);
  assert.equal(record.status, "connected"); assert.equal(record.account, "seb@fixture.test");
  assert.deepEqual(record.remoteTools.map((tool) => tool.name), ["get_overview", "list_events", "create_event"], "a name Cora cannot take is left out");
  const listed = JSON.stringify((await f.call("/api/connectors")).data);
  for (const secret of [UBERCAL_ACCESS, UBERCAL_REFRESH]) assert.ok(!listed.includes(secret));
});

test("Ubercal tools reach only authorised agents, carry Ubercal's schemas and never the token", async (t) => {
  const f = await ubercalWorld(t); await f.connectOAuth();
  assert.deepEqual(f.connectors.toolsFor(f.agent), []);
  assert.match((await f.connectors.runTool(f.agent, "ubercal_list_events", { from: "2026-12-01", to: "2026-12-02" })).text, /not authorised/);
  await grant(f, [f.agent.id]);
  const tools = f.connectors.toolsFor(f.agent);
  assert.deepEqual(tools.map((tool) => tool.name), ["ubercal_get_overview", "ubercal_list_events", "ubercal_create_event"]);
  for (const tool of tools) assert.equal(connectorForTool(tool.name).id, "ubercal");
  assert.match(tools[0].description, /seb@fixture\.test merged there/);
  assert.match(tools[0].description, /ubercal_list_events takes these ids/, "names inside descriptions are the agent's names");
  assert.match(tools[0].description, /How Ubercal works: Call ubercal_get_overview first\./);
  assert.deepEqual(tools[1].parameters.required, ["from", "to"]);
  const events = await f.connectors.runTool(f.agent, "ubercal_list_events", { from: "2026-12-01", to: "2026-12-02", time_zone: "Europe/Rome" });
  assert.match(events.text, /Standup/);
  assert.doesNotMatch(events.text, new RegExp(UBERCAL_ACCESS));
  const called = f.remote.calls.find((call) => call.params?.name === "list_events");
  assert.deepEqual(called.params.arguments, { from: "2026-12-01", to: "2026-12-02", time_zone: "Europe/Rome" });
  assert.equal(called.credential, `Bearer ${UBERCAL_ACCESS}`);
  assert.match((await f.connectors.runTool(f.agent, "ubercal_create_event", { title: "", start: "x", end: "y" })).text, /give the event a title/);
  assert.match((await f.connectors.runTool(f.agent, "ubercal_create_event", { title: "Review", start: "2026-12-03T15:00", end: "2026-12-03T15:30" })).text, /"created":true/);
  assert.deepEqual(f.remote.state.created, [{ title: "Review", start: "2026-12-03T15:00", end: "2026-12-03T15:30" }]);
  assert.match((await f.connectors.runTool(f.agent, "ubercal_delete_everything", {})).text, /unavailable/);
  await grant(f, []);
  assert.match((await f.connectors.runTool(f.agent, "ubercal_get_overview", {})).text, /not authorised/);
});

test("Ubercal renews the token once for parallel calls and revokes the grant on disconnect", async (t) => {
  const f = await ubercalWorld(t); await f.connectOAuth();
  await grant(f, [f.agent.id]);
  f.connectors.access.get("CORA_UBERCAL_TOKEN").expires_at = 0;
  const answers = await Promise.all([1, 2, 3].map(() => f.connectors.runTool(f.agent, "ubercal_get_overview", {})));
  assert.ok(answers.every((answer) => !answer.text.startsWith("error:")), answers.map((a) => a.text).join("\n"));
  assert.equal(f.remote.state.refreshCount, 1);
  const gone = await f.call("/api/connectors/keys/ubercal", { method: "DELETE" });
  assert.equal(gone.status, 200);
  assert.equal(f.remote.revocations.at(-1).token, `${UBERCAL_REFRESH}-rotated`);
  assert.equal(f.remote.revocations.at(-1).client_id, "uc_fixture_client");
  assert.equal(f.app.store.vaultSecret("CORA_UBERCAL_TOKEN"), null);
  assert.deepEqual(f.connectors.toolsFor(f.agent), []);
  assert.match((await f.connectors.runTool(f.agent, "ubercal_get_overview", {})).text, /not connected/);
});
