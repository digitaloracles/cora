import http from "node:http";
import { mailWorld } from "./mail-fixtures.js";

export const MONID_KEY = "monid_live_fixture_cora_key";
export const MONID_ACCESS = "monid_fixture_cora_access";
export const MONID_REFRESH = "monid_fixture_cora_refresh";
const RESOURCE = "https://mcp.monid.ai/v1";
const schema = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const idToken = () => ["e30", Buffer.from(JSON.stringify({ email: "owner@fixture.test", sub: "user_fixture", org_id: "org_fixture" })).toString("base64url"), "sig"].join(".");
const read = { readOnlyHint: true, destructiveHint: false };
const definitions = [
  { name: "monid_discover", description: "Search for data endpoints. Free.", annotations: read, inputSchema: schema({ query: { type: "string" }, limit: { type: "integer" } }, ["query"]), outputSchema: { type: "object" } },
  { name: "monid_inspect", description: "Get endpoint input schema and pricing. Call this before every monid_run.", annotations: read, inputSchema: schema({ provider: { type: "string" }, endpoint: { type: "string" } }, ["provider", "endpoint"]) },
  { name: "monid_run", description: "Execute a data endpoint.", annotations: { readOnlyHint: false, destructiveHint: false }, inputSchema: schema({ provider: { type: "string" }, endpoint: { type: "string" }, maxCost: { type: "number" }, input: { type: "object" } }, ["provider", "endpoint"]) },
  { name: "monid_get_run", description: "Get run status and output.", annotations: read, inputSchema: schema({ runId: { type: "string" } }, ["runId"]) },
  { name: "monid_stop_run", description: "Stop a running job.", annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: schema({ runId: { type: "string" } }, ["runId"]) },
  { name: "monid_topup", description: "Create a one-time checkout link to fund the wallet.", annotations: { readOnlyHint: false, destructiveHint: false }, inputSchema: schema({ amount: { type: "number" } }, ["amount"]) },
  { name: "monid_list_workspaces", description: "List workspaces you belong to.", annotations: read, inputSchema: schema({}) },
  { name: "monid_balance", description: "Check wallet balance.", annotations: read, inputSchema: schema({}) },
];
const INSTRUCTIONS = "Use monid_discover every time you need external data. Workflow: discover → inspect → run (→ poll if async).";

export async function fakeMonid(t) {
  const calls = [], registrations = [], tokens = [], revocations = [];
  const state = { refuse: 0, refreshCount: 0, revoked: false };
  let base;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    let body = {}; try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
    const url = new URL(req.url, base);
    const send = (status, data, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(data === undefined ? "" : JSON.stringify(data)); };
    if (url.pathname === "/register") { registrations.push(body); return send(201, { client_id: "fixture-monid-client", token_endpoint_auth_method: "none" }); }
    if (url.pathname === "/token") {
      tokens.push(body);
      if (body.client_id !== "fixture-monid-client" || body.client_secret || body.resource !== RESOURCE) return send(400, { error: "invalid_client" });
      if (body.grant_type === "authorization_code") {
        if (body.code !== "fixture-code" || !body.code_verifier || !registrations.some((r) => r.redirect_uris.includes(body.redirect_uri))) return send(400, { error: "invalid_grant" });
        state.revoked = false;
        return send(200, { access_token: MONID_ACCESS, refresh_token: MONID_REFRESH, expires_in: 3600, token_type: "Bearer", id_token: idToken() });
      }
      if (body.grant_type === "refresh_token" && body.refresh_token === MONID_REFRESH && state.refreshCount++ === 0) return send(200, { access_token: `${MONID_ACCESS}-renewed`, refresh_token: `${MONID_REFRESH}-rotated`, expires_in: 3600 });
      return send(400, { error: "invalid_grant" });
    }
    if (url.pathname === "/revoke") { revocations.push(body); if (body.client_id !== "fixture-monid-client") return send(401, { error: "invalid_client" }); state.revoked = true; return send(200, {}); }
    if (url.pathname !== "/v1") return send(404, {});
    const credential = req.headers.authorization || "";
    calls.push({ ...body, credential, session: req.headers["mcp-session-id"] });
    const valid = [MONID_KEY, MONID_ACCESS, `${MONID_ACCESS}-renewed`].some((token) => credential === `Bearer ${token}`);
    if (!valid || (state.revoked && credential !== `Bearer ${MONID_KEY}`)) return send(401, { error: "Unauthorized", code: 401, errorCode: "UNAUTHENTICATED" }, { "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/v1"` });
    if (state.refuse && body.method === "tools/call" && body.params?.name === "monid_run") return send(state.refuse, { message: "fixture refusal" });
    // Monid's server is stateless and answers every request as one SSE event.
    const event = (result) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(`event: message\ndata: ${JSON.stringify({ result, jsonrpc: "2.0", id: body.id })}\n\n`); };
    if (body.method === "initialize") return event({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "monid", version: "2.5.0" }, instructions: INSTRUCTIONS });
    if (body.method === "notifications/initialized") return send(202);
    if (body.method === "tools/list") return event(body.params?.cursor ? { tools: definitions.slice(4) } : { tools: definitions.slice(0, 4), nextCursor: "page-2" });
    if (body.method === "tools/call") {
      const { name, arguments: args } = body.params;
      const structured = (data) => event({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
      if (!definitions.some((tool) => tool.name === name)) return event({ isError: true, content: [{ type: "text", text: "Unknown tool" }] });
      if (name === "monid_list_workspaces") return structured({ workspaces: [{ workspaceId: "org_fixture", slug: "fixture-workspace-1792509113940081846" }] });
      if (name === "monid_discover") return structured({ results: [{ provider: "api.fixture.test", endpoint: "/search", price: { type: "PER_CALL", amount: { value: 0.01, currency: "USD" } } }], query: args.query, echo: credential });
      if (name === "monid_run") return structured({ runId: "run_1", status: "RUNNING", provider: args.provider, endpoint: args.endpoint });
      if (name === "monid_get_run") return structured({ runId: args.runId, status: "COMPLETED", output: { items: Array.from({ length: 400 }, (_, i) => ({ id: i, text: "x".repeat(100) })) }, cost: { value: 0.01, currency: "USD" } });
      return structured({ name, args });
    }
    return send(400, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)); base = `http://127.0.0.1:${server.address().port}`;
  t?.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return { base, calls, registrations, tokens, revocations, state, definitions };
}

export async function monidWorld(t = null) {
  const f = await mailWorld(t), remote = await fakeMonid(t), connectors = f.app.keyConnectors;
  connectors.monidApi = `${remote.base}/v1`;
  connectors.oauthUrls.monid = Object.fromEntries(["authorize", "token", "register", "revoke"].map((name) => [name, `${remote.base}/${name}`]));
  const made = await f.call("/api/agents", { method: "POST", body: { name: "Monid researcher", tools: false } });
  const agent = f.app.store.agent(made.data.id);
  return { ...f, remote, connectors, agent, async connectOAuth() {
    const start = await f.call("/api/connectors/keys/monid/authorize?mode=oauth", { method: "POST" });
    const url = new URL(start.data.url), state = url.searchParams.get("state");
    const record = await connectors.finishOAuth("monid", { state, code: "fixture-code" }, state);
    return { record, url };
  } };
}
