import assert from "node:assert/strict";
import { test } from "node:test";
import { executeTool } from "../src/tools.js";
import { mailWorld } from "./mail-fixtures.js";

const key = "test-juice-credential";
const actions = ["get_account", "list_models", "create_generation", "wait_for_generation", "get_generation", "get_generation_html",
  "get_generation_download_url", "list_generations", "share_generation", "get_generation_share", "unshare_generation", "cancel_generation", "delete_generation"];
const html = "\n<!doctype html><p>Arancia 🍊</p>" + " ".repeat(45000) + "\n";
const route = "/api/connectors/keys/juice";

test("Juice verifies the key, scopes its tools, forwards actions and saves complete HTML", async (t) => {
  const f = await mailWorld(t);
  const k = f.app.keyConnectors;
  const calls = [];
  let refuseCreate = false;
  k.fetch = async (url, options) => {
    assert.equal(url, "https://api.tryjuice.ai/mcp");
    const { method, id, params } = JSON.parse(options.body);
    const ok = (result) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return ok({ protocolVersion: "2025-06-18", capabilities: {} });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (options.headers.Authorization !== `Bearer ${key}`) return Response.json({}, { status: 401 });
    if (method === "tools/list") {
      const first = !params.cursor;
      if (!first) assert.equal(params.cursor, "second");
      const names = first ? actions.slice(0, 6) : [...actions.slice(6), "unreviewed_action"];
      return ok({ tools: names.map((name) => ({ name, inputSchema: { type: "object", properties: { id: { type: "string" } } } })),
        ...(first ? { nextCursor: "second" } : {}) });
    }
    assert.equal(method, "tools/call");
    calls.push(params);
    if (params.name === "get_account") return ok({ structuredContent: { auth: { id: "owner", name: "Studio" }, enabled: true } });
    if (params.name === "get_generation_html") return ok({ content: [{ type: "text", text: html }] });
    if (refuseCreate && params.name === "create_generation") return ok({ isError: true, content: [{ type: "text", text: "INSUFFICIENT_FUNDS" }] });
    return ok({ structuredContent: { received: params.arguments, echo: key } });
  };
  const make = async (token) => f.call(route, { method: "POST", body: { mode: "key", token } });
  const grant = async (agents) => f.call(route, { method: "PUT", body: { agents } });
  const agent = (await f.call("/api/agents", { method: "POST", body: { name: "Designer", tools: false } })).data;
  assert.equal((await make("incorrect")).status, 400);
  assert.equal(f.app.store.vaultSecret("CORA_JUICE_TOKEN"), null);
  const connected = await make(key);
  assert.equal(connected.status, 200);
  assert.equal(connected.data.record.account, "Studio");
  assert.ok(!JSON.stringify(connected.data).includes(key));
  assert.deepEqual(k.toolsFor(agent), []);
  const run = (name, args = {}, options) => k.runTool(agent, `juice_${name}`, args, options);
  assert.match((await run("create_generation")).text, /not authorised/);
  assert.equal((await grant([agent.id])).status, 200);
  assert.deepEqual(k.toolsFor(agent).map((tool) => tool.name), actions.map((name) => `juice_${name}`));
  const modelCall = { name: "juice_list_models", args: {} };
  const ctx = { agent, store: f.app.store, connectors: k };
  assert.match((await executeTool(modelCall, ctx)).text, /authorized request/);
  assert.match((await executeTool(modelCall, { ...ctx, requester: { kind: "owner" } })).text, /received/);
  let saved;
  for (const name of actions) {
    const args = name === "create_generation" ? { prompt: "Citrus stand", idempotency_key: "citrus-test" } : { id: "gen_test" };
    const result = await run(name, args, { writeFile: async (path, bytes) => { saved = { path, bytes }; } });
    assert.ok(!result.text.startsWith("error:"), result.text);
    assert.ok(!result.text.includes(key));
    assert.deepEqual(calls.at(-1), { name, arguments: args });
  }
  assert.match(saved.path, /^\/home\/agent\/work\/juice\/design-[a-f0-9-]+\.html$/);
  assert.deepEqual(saved.bytes, Buffer.from(html));
  assert.match((await run("get_generation_html", { id: "gen_test" })).text, /juice_get_generation_download_url/);
  refuseCreate = true;
  const before = calls.length;
  assert.match((await run("create_generation", { prompt: "Citrus stand" })).text, /INSUFFICIENT_FUNDS/);
  assert.equal(calls.length, before + 1);
  assert.equal((await grant([])).status, 200);
  assert.match((await run("list_models")).text, /not authorised/);
  assert.equal(calls.length, before + 1);
  assert.equal((await f.call(route, { method: "DELETE" })).status, 200);
  assert.equal(f.app.store.vaultSecret("CORA_JUICE_TOKEN"), null);
  assert.deepEqual(k.toolsFor(agent), []);
});
