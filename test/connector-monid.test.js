import assert from "node:assert/strict";
import { test } from "node:test";
import { monidWorld, MONID_KEY, MONID_ACCESS, MONID_REFRESH } from "./monid-fixtures.js";
import { connectorCatalog, connectorForTool } from "../src/connectors/index.js";

const connect = (f, token) => f.call("/api/connectors/keys/monid", { method: "POST", body: { mode: "key", token } });
const grant = (f, agents) => f.call("/api/connectors/keys/monid", { method: "PUT", body: { agents } });

test("Monid checks an API key on its MCP server before the vault and shows the workspace", async (t) => {
  const f = await monidWorld(t);
  const card = connectorCatalog({ origin: "https://cora.test" }).find((item) => item.id === "monid");
  assert.equal(card.name, "Monid"); assert.equal(card.secret, "CORA_MONID_TOKEN"); assert.ok(card.oauth);
  assert.deepEqual(card.modes.map((mode) => mode.id), ["oauth", "key"]);
  assert.equal(card.modes[1].rows[0].field.placeholder, "monid_live_…");
  for (const token of ["not-a-key", "monid_live_wrong"]) {
    const refused = await connect(f, token);
    assert.equal(refused.status, 400, token);
    assert.match(refused.data.error, /Monid non ha confermato la chiave/);
  }
  assert.equal(f.app.store.vaultSecret("CORA_MONID_TOKEN"), null);
  const made = await connect(f, MONID_KEY);
  assert.equal(made.status, 200);
  assert.doesNotMatch(JSON.stringify(made.data), new RegExp(MONID_KEY));
  assert.ok(f.app.store.vaultSecret("CORA_MONID_TOKEN"));
  const listed = (await f.call("/api/connectors")).data.keyConnectors.find((item) => item.service === "monid");
  assert.equal(listed.status, "connected"); assert.equal(listed.mode, "key");
  assert.equal(listed.workspace, "fixture-workspace", "the slug loses Monid's long number");
  assert.equal(listed.remoteTools, undefined);
  assert.ok(f.remote.calls.every((call) => call.session === undefined), "a stateless server gets no session header");
  assert.equal((await f.call("/api/connectors/keys/monid/authorize?mode=oauth", { method: "POST" })).status >= 400, true, "a connected key is disconnected before an account sign-in");
});

test("Monid signs in with a dynamically registered public client, PKCE, the MCP resource and the account's e-mail", async (t) => {
  const f = await monidWorld(t);
  const { record, url } = await f.connectOAuth();
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("resource"), "https://mcp.monid.ai/v1");
  assert.equal(url.searchParams.get("scope"), "openid profile email offline_access user:org:read");
  assert.equal(f.remote.registrations.length, 1);
  assert.equal(f.remote.registrations[0].token_endpoint_auth_method, "none");
  assert.deepEqual(f.remote.registrations[0].redirect_uris, [url.searchParams.get("redirect_uri")]);
  assert.ok(f.remote.tokens[0].code_verifier); assert.equal(f.remote.tokens[0].client_secret, undefined);
  assert.equal(record.status, "connected"); assert.equal(record.mode, "oauth");
  assert.equal(record.account, "owner@fixture.test"); assert.equal(record.workspace, "fixture-workspace");
  assert.equal(record.remoteTools.length, 8, "both catalog pages are read");
  const listed = JSON.stringify((await f.call("/api/connectors")).data);
  for (const secret of [MONID_ACCESS, MONID_REFRESH]) assert.ok(!listed.includes(secret));
  assert.equal((await connect(f, MONID_KEY)).status, 409, "an account sign-in is disconnected before a key");
});

test("Monid tools reach only authorised agents, say who pays and never show the credential", async (t) => {
  const f = await monidWorld(t);
  await connect(f, MONID_KEY);
  assert.deepEqual(f.connectors.toolsFor(f.agent), []);
  assert.match((await f.connectors.runTool(f.agent, "monid_discover", { query: "x" })).text, /not authorised/);
  await grant(f, [f.agent.id]);
  const tools = f.connectors.toolsFor(f.agent);
  assert.deepEqual(tools.map((tool) => tool.name), f.remote.definitions.map((tool) => tool.name));
  assert.equal(connectorForTool("monid_run").id, "monid");
  const named = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(named.monid_run.parameters, f.remote.definitions[2].inputSchema);
  assert.equal(named.monid_discover.parameters.outputSchema, undefined);
  assert.match(named.monid_discover.description, /^Monid, with the connected workspace's balance\. /);
  assert.match(named.monid_discover.description, /How Monid works: Use monid_discover every time/);
  assert.doesNotMatch(named.monid_inspect.description, /How Monid works/);
  assert.match(named.monid_run.description, /Spends the connected workspace's Monid balance: inspect first, pass maxCost/);
  assert.match(named.monid_run.description, /\/home\/agent\/work\/monid\//);
  assert.match(named.monid_topup.description, /give it to the owner and never pay yourself/);
  assert.match(named.monid_stop_run.description, /explicit user request/);
  assert.doesNotMatch(named.monid_balance.description, /explicit user request|Spends/);
  const found = await f.connectors.runTool(f.agent, "monid_discover", { query: "google search", limit: 2 });
  assert.match(found.text, /api\.fixture\.test/);
  assert.doesNotMatch(found.text, new RegExp(MONID_KEY)); assert.match(found.text, /\[key\]/);
  const run = JSON.parse((await f.connectors.runTool(f.agent, "monid_run", { provider: "api.fixture.test", endpoint: "/search", maxCost: 0.05, input: { body: { q: "cora" } } })).text);
  assert.deepEqual(run, { runId: "run_1", status: "RUNNING", provider: "api.fixture.test", endpoint: "/search" });
  assert.deepEqual(f.remote.calls.filter((call) => call.method === "tools/call").at(-1).params, { name: "monid_run", arguments: { provider: "api.fixture.test", endpoint: "/search", maxCost: 0.05, input: { body: { q: "cora" } } } });
  const written = [];
  const long = await f.connectors.runTool(f.agent, "monid_get_run", { runId: "run_1" }, { writeFile: async (path, bytes) => written.push({ path, bytes }) });
  assert.match(long.text, /full_answer/); assert.match(long.text, /"status":"COMPLETED"/);
  assert.match(written[0].path, /^\/home\/agent\/work\/monid\/get_run-\d+\.json$/);
  assert.equal(JSON.parse(written[0].bytes.toString()).output.items.length, 400);
  assert.match((await f.connectors.runTool(f.agent, "monid_unknown", {})).text, /unavailable on the connected workspace/);
  await grant(f, []);
  assert.match((await f.connectors.runTool(f.agent, "monid_discover", { query: "x" })).text, /not authorised/);
});

test("Monid renews the token once, reports balance and rate refusals once and revokes the grant on disconnect", async (t) => {
  const f = await monidWorld(t); await f.connectOAuth();
  await grant(f, [f.agent.id]);
  f.connectors.access.get("CORA_MONID_TOKEN").expires_at = 0;
  const answers = await Promise.all([1, 2, 3].map(() => f.connectors.runTool(f.agent, "monid_balance", {})));
  assert.ok(answers.every((answer) => !answer.text.startsWith("error:")), answers.map((a) => a.text).join("\n"));
  assert.equal(f.remote.state.refreshCount, 1);
  for (const [status, words] of [[402, /top up at https:\/\/app\.monid\.ai\/wallet and do not retry automatically/], [429, /rate limit reached.*do not retry automatically/]]) {
    f.remote.state.refuse = status;
    const before = f.remote.calls.filter((call) => call.method === "tools/call").length;
    assert.match((await f.connectors.runTool(f.agent, "monid_run", { provider: "p", endpoint: "/e" })).text, words);
    assert.equal(f.remote.calls.filter((call) => call.method === "tools/call").length - before, 1);
  }
  f.remote.state.refuse = 0;
  const gone = await f.call("/api/connectors/keys/monid", { method: "DELETE" });
  assert.equal(gone.status, 200);
  assert.equal(f.remote.revocations.at(-1).token, `${MONID_REFRESH}-rotated`);
  assert.equal(f.remote.revocations.at(-1).client_id, "fixture-monid-client");
  assert.equal(f.app.store.vaultSecret("CORA_MONID_TOKEN"), null);
  assert.equal(f.app.store.vaultSecret("CORA_MONID_TOKEN_CLIENT_ID"), null);
  assert.deepEqual(f.connectors.toolsFor(f.agent), []);
  assert.match((await f.connectors.runTool(f.agent, "monid_balance", {})).text, /not connected/);
});
