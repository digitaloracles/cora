import assert from "node:assert/strict";
import { test } from "node:test";
import { tregWorld, TREG_KEY, TREG_ORGLESS_KEY, TREG_ACCESS, TREG_REFRESH } from "./treg-fixtures.js";
import { connectorCatalog, connectorForTool } from "../src/connectors/index.js";

const connect = (f, token) => f.call("/api/connectors/keys/treg", { method: "POST", body: { mode: "key", token } });
const grant = (f, agents) => f.call("/api/connectors/keys/treg", { method: "PUT", body: { agents } });

test("Treg validates an API key via balance before the vault and rejects invalid or org-less tokens", async (t) => {
  const f = await tregWorld(t);
  const card = connectorCatalog({ origin: "https://cora.test" }).find((item) => item.id === "treg");
  assert.equal(card.name, "Treg");
  assert.equal(card.secret, "CORA_TREG_TOKEN");
  assert.equal(card.icon, "tool");
  assert.ok(card.oauth);
  assert.deepEqual(card.modes.map((mode) => mode.id), ["oauth", "key"]);
  assert.equal(card.modes[1].rows[0].field.placeholder, "treg_…");

  for (const token of ["not-a-key", "treg_wrong_key", TREG_ORGLESS_KEY]) {
    const refused = await connect(f, token);
    assert.equal(refused.status, 400, token);
    assert.match(refused.data.error, /Treg non ha confermato la chiave/);
  }
  assert.equal(f.app.store.vaultSecret("CORA_TREG_TOKEN"), null, "a refused key never reaches the vault");
  assert.ok(f.remote.calls.some((call) => call.method === "tools/call" && call.params?.name === "balance"), "balance checked invalid keys even after tools/list returned 200");

  const made = await connect(f, TREG_KEY);
  assert.equal(made.status, 200);
  assert.doesNotMatch(JSON.stringify(made.data), new RegExp(TREG_KEY));
  assert.ok(f.app.store.vaultSecret("CORA_TREG_TOKEN"));
  const listed = (await f.call("/api/connectors")).data.keyConnectors.find((item) => item.service === "treg");
  assert.equal(listed.status, "connected");
  assert.equal(listed.mode, "key");
  assert.equal(listed.workspace, "Turing Labs");
  assert.equal(listed.account, "owner@fixture.test");
  assert.equal(listed.remoteTools, undefined);
  assert.ok(f.remote.calls.every((call) => call.session === undefined), "a stateless server gets no session header");
  assert.equal((await f.call("/api/connectors/keys/treg/authorize?mode=oauth", { method: "POST" })).status >= 400, true, "a connected key is disconnected before an account sign-in");
});

test("Treg signs in with a dynamically registered public client, PKCE, MCP resource and team balance identity", async (t) => {
  const f = await tregWorld(t);
  const { record, url } = await f.connectOAuth();
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("resource"), "https://treg.to/mcp/");
  assert.equal(url.searchParams.get("scope"), "treg:catalog treg:call treg:read");
  assert.equal(f.remote.registrations.length, 1);
  assert.equal(f.remote.registrations[0].token_endpoint_auth_method, "none");
  assert.deepEqual(f.remote.registrations[0].redirect_uris, [url.searchParams.get("redirect_uri")]);
  assert.ok(f.remote.tokens[0].code_verifier);
  assert.equal(f.remote.tokens[0].client_secret, undefined);
  assert.equal(record.status, "connected");
  assert.equal(record.mode, "oauth");
  assert.equal(record.account, "owner@fixture.test");
  assert.equal(record.workspace, "Turing Labs");
  assert.equal(record.remoteTools.length, 13, "both catalog pages are read");
  const listed = JSON.stringify((await f.call("/api/connectors")).data);
  for (const secret of [TREG_ACCESS, TREG_REFRESH]) assert.ok(!listed.includes(secret));
  assert.equal((await connect(f, TREG_KEY)).status, 409, "an account sign-in is disconnected before a key");
});

test("Treg tools reach only authorised agents, guide :free and caps, save large outputs and audio, and never leak the credential", async (t) => {
  const f = await tregWorld(t);
  await connect(f, TREG_KEY);
  assert.deepEqual(f.connectors.toolsFor(f.agent), []);
  assert.match((await f.connectors.runTool(f.agent, "treg_catalog_search", { query: "email" })).text, /not authorised/);
  await grant(f, [f.agent.id]);
  const tools = f.connectors.toolsFor(f.agent);
  assert.deepEqual(tools.map((tool) => tool.name), f.remote.definitions.map((tool) => `treg_${tool.name}`));
  assert.equal(connectorForTool("treg_call").id, "treg");
  const named = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(named.treg_call.parameters, f.remote.definitions[2].inputSchema);
  assert.equal(named.treg_catalog_search.parameters.outputSchema, undefined);
  assert.match(named.treg_catalog_search.description, /^Treg, with the connected team's balance and tools\. /);
  assert.match(named.treg_catalog_search.description, /How Treg works \(tools here carry the treg_ prefix\): Start with catalog_search/);
  assert.doesNotMatch(named.treg_catalog_get.description, /How Treg works/);
  assert.match(named.treg_call.description, /:free/);
  assert.match(named.treg_call.description, /max_cost_usd/);
  assert.match(named.treg_call.description, /\/home\/agent\/work\/treg\//);
  assert.match(named.treg_call_media.description, /audio\/\*/);
  assert.match(named.treg_call_result.description, /Free recovery/);
  assert.match(named.treg_feedback.description, /Omit secrets/);
  assert.doesNotMatch(named.treg_balance.description, /max_cost_usd|Omit secrets/);

  const found = await f.connectors.runTool(f.agent, "treg_catalog_search", { query: "work email", free: true });
  assert.match(found.text, /treg\.people\.email\.find/);
  assert.doesNotMatch(found.text, new RegExp(TREG_KEY));
  assert.match(found.text, /\[key\]/);

  const called = JSON.parse((await f.connectors.runTool(f.agent, "treg_call", { endpoint_id: "treg.people.email.find:free", params: { domain: "example.com" } })).text);
  assert.equal(called.status, 200);
  assert.equal(called.cost_usd, 0);
  assert.deepEqual(f.remote.calls.filter((call) => call.method === "tools/call").at(-1).params, { name: "call", arguments: { endpoint_id: "treg.people.email.find:free", params: { domain: "example.com" } } });

  const written = [];
  const long = await f.connectors.runTool(f.agent, "treg_call", { endpoint_id: "treg.big.result" }, { writeFile: async (path, bytes) => written.push({ path, bytes }) });
  assert.match(long.text, /full_answer/);
  assert.match(long.text, /"call_id":"call_big_1"/);
  assert.match(written[0].path, /^\/home\/agent\/work\/treg\/call-\d+\.json$/);
  assert.equal(JSON.parse(written[0].bytes.toString()).body.items.length, 400);

  const media = JSON.parse((await f.connectors.runTool(f.agent, "treg_call_media", { endpoint_id: "fishaudio.tts", body: { text: "hello" } }, { writeFile: async (path, bytes) => written.push({ path, bytes }) })).text);
  assert.equal(media.call_id, "call_media_1");
  assert.match(media.audio[0], /^\/home\/agent\/work\/treg\/call_media-\d+-1\.mpeg$/);
  assert.equal(written[1].bytes.toString(), "ID3fixture-audio-bytes");

  assert.match((await f.connectors.runTool(f.agent, "treg_unknown", {})).text, /unavailable on the connected team/);
  await grant(f, []);
  assert.match((await f.connectors.runTool(f.agent, "treg_catalog_search", { query: "x" })).text, /not authorised/);
});

test("Treg renews tokens once, turns soft/HTTP refusals into clear errors, and revokes on disconnect", async (t) => {
  const f = await tregWorld(t);
  await f.connectOAuth();
  await grant(f, [f.agent.id]);
  f.connectors.access.get("CORA_TREG_TOKEN").expires_at = 0;
  const answers = await Promise.all([1, 2, 3].map(() => f.connectors.runTool(f.agent, "treg_balance", {})));
  assert.ok(answers.every((answer) => !answer.text.startsWith("error:")), answers.map((a) => a.text).join("\n"));
  assert.equal(f.remote.state.refreshCount, 1);

  for (const [status, words] of [
    [402, /top up at https:\/\/treg\.to\/app and do not retry automatically/],
    [429, /rate limit reached.*do not retry automatically/],
  ]) {
    f.remote.state.refuse = status;
    const before = f.remote.calls.filter((call) => call.method === "tools/call").length;
    assert.match((await f.connectors.runTool(f.agent, "treg_call", { endpoint_id: "treg.web.search", max_cost_usd: 0.01 })).text, words);
    assert.equal(f.remote.calls.filter((call) => call.method === "tools/call").length - before, 1);
  }
  f.remote.state.refuse = 0;

  f.remote.state.softAuthError = true;
  const revokedReply = (await f.connectors.runTool(f.agent, "treg_call", { endpoint_id: "treg.web.search" })).text;
  assert.match(revokedReply, /Treg refused the credential \(revoked or expired\): the owner reconnects it in Connettori/);
  assert.doesNotMatch(revokedReply, /treg mcp install/, "CLI hints are suppressed in favour of Connettori guidance");
  f.remote.state.softAuthError = false;

  f.remote.state.revokeStatus = 503;
  const pending = await f.call("/api/connectors/keys/treg", { method: "DELETE" });
  assert.equal(pending.status, 200);
  assert.equal(pending.data.revocationPending, true);
  assert.deepEqual(f.connectors.toolsFor(f.agent), [], "agent access is removed immediately even when revocation is pending");

  f.remote.state.revokeStatus = 200;
  const gone = await f.call("/api/connectors/keys/treg", { method: "DELETE" });
  assert.equal(gone.status, 200);
  assert.equal(f.remote.revocations.at(-1).token, `${TREG_REFRESH}-rotated`);
  assert.equal(f.app.store.vaultSecret("CORA_TREG_TOKEN"), null);
  assert.equal(f.app.store.vaultSecret("CORA_TREG_TOKEN_CLIENT_ID"), null);
  assert.deepEqual(f.connectors.toolsFor(f.agent), []);
  assert.match((await f.connectors.runTool(f.agent, "treg_balance", {})).text, /not connected/);
});
