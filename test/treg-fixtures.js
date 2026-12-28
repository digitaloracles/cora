import http from "node:http";
import { mailWorld } from "./mail-fixtures.js";

export const TREG_KEY = "treg_fixture_team_key_cora";
export const TREG_ORGLESS_KEY = "treg_fixture_orgless_personal_key";
export const TREG_ACCESS = "treg_fixture_cora_access";
export const TREG_REFRESH = "treg_fixture_cora_refresh";
const RESOURCE = "https://treg.to/mcp/";
const schema = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const read = { readOnlyHint: true, destructiveHint: false };

const definitions = [
  { name: "catalog_search", description: "Search 4,600+ API endpoints by task.", annotations: read, inputSchema: schema({ query: { type: "string" }, free: { type: "boolean" }, limit: { type: "integer" } }, ["query"]), outputSchema: { type: "object" } },
  { name: "catalog_get", description: "One endpoint in full: inputs, pricing and providers.", annotations: read, inputSchema: schema({ endpoint_id: { type: "string" } }, ["endpoint_id"]) },
  { name: "call", description: "Call a catalog endpoint or team tool through treg.", annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: schema({ endpoint_id: { type: "string" }, params: { type: "object" }, max_cost_usd: { type: "number" } }, ["endpoint_id"]) },
  { name: "call_media", description: "Use only for endpoints that return raw audio/* bytes directly.", annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: schema({ endpoint_id: { type: "string" }, body: { type: "object" } }, ["endpoint_id", "body"]) },
  { name: "call_result", description: "Recover a stored call answer.", annotations: read, inputSchema: schema({ call_id: { type: "string" } }) },
  { name: "task_status", description: "Check an async task once.", annotations: { readOnlyHint: false, destructiveHint: false }, inputSchema: schema({ call_id: { type: "string" } }, ["call_id"]) },
  { name: "balance", description: "The team's prepaid balance in USD.", annotations: read, inputSchema: schema({}) },
  { name: "my_tools", description: "List tools registered by this team.", annotations: read, inputSchema: schema({}) },
  { name: "resources_list", description: "List durable resources created for the current team.", annotations: read, inputSchema: schema({ provider: { type: "string" }, kind: { type: "string" } }) },
  { name: "catalog_request", description: "File a tool request when catalog_search comes up empty.", annotations: { readOnlyHint: false, destructiveHint: false }, inputSchema: schema({ capability: { type: "string" } }, ["capability"]) },
  { name: "feedback", description: "Share problems or suggestions about treg.", annotations: { readOnlyHint: false, destructiveHint: false }, inputSchema: schema({ category: { type: "string" }, message: { type: "string" } }, ["category", "message"]) },
  { name: "review", description: "Rate a catalog call.", annotations: { readOnlyHint: false, destructiveHint: false }, inputSchema: schema({ call_id: { type: "string" }, usefulness: { type: "string" } }, ["call_id", "usefulness"]) },
  { name: "mark", description: "Mark rows wrong or confirmed right.", annotations: { readOnlyHint: false, destructiveHint: false }, inputSchema: schema({ call_id: { type: "string" }, basis: { type: "string" }, items: { type: "array" } }, ["call_id", "basis", "items"]) },
];

const INSTRUCTIONS = "Start with catalog_search and describe what you want to do. Tell the human the price or cap before any call over $0.01 or a batch loop.";

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if ((req.headers["content-type"] || "").includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(raw));
  return raw ? JSON.parse(raw) : {};
}

export async function fakeTreg(t = null) {
  const calls = [], registrations = [], tokens = [], revocations = [];
  const state = { refreshCount: 0, revoked: false, refuse: 0, revokeStatus: 200, softAuthError: false };
  let base = "";
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1"), body = await readBody(req);
    const send = (status, data, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(data === undefined ? "" : JSON.stringify(data)); };
    if (url.pathname === "/register") { registrations.push(body); return send(201, { client_id: "fixture-treg-client", token_endpoint_auth_method: "none" }); }
    if (url.pathname === "/token") {
      tokens.push(body);
      if (body.client_id !== "fixture-treg-client" || body.client_secret || body.resource !== RESOURCE) return send(400, { error: "invalid_client" });
      if (body.grant_type === "authorization_code") {
        if (body.code !== "fixture-code" || !body.code_verifier || !registrations.some((r) => r.redirect_uris.includes(body.redirect_uri))) return send(400, { error: "invalid_grant" });
        state.revoked = false;
        return send(200, { access_token: TREG_ACCESS, refresh_token: TREG_REFRESH, expires_in: 3600, token_type: "Bearer", scope: "treg:catalog treg:call treg:read" });
      }
      if (body.grant_type === "refresh_token" && body.refresh_token === TREG_REFRESH && state.refreshCount++ === 0) return send(200, { access_token: `${TREG_ACCESS}-renewed`, refresh_token: `${TREG_REFRESH}-rotated`, expires_in: 3600, token_type: "Bearer" });
      return send(400, { error: "invalid_grant" });
    }
    if (url.pathname === "/revoke") {
      revocations.push(body);
      if (state.revokeStatus !== 200) return send(state.revokeStatus, { error: "unavailable" });
      state.revoked = true;
      return send(200, { ok: true });
    }
    if (url.pathname !== "/mcp/") return send(404, {});
    const credential = req.headers.authorization || "";
    calls.push({ ...body, credential, session: req.headers["mcp-session-id"] });
    if (!credential.startsWith("Bearer ") || !credential.slice(7).trim()) {
      return send(401, { error: "unauthorized", error_description: "this MCP server needs a treg grant", resource_metadata: `${base}/.well-known/oauth-protected-resource` });
    }
    const token = credential.slice(7).trim();
    const validTeam = [TREG_KEY, TREG_ACCESS, `${TREG_ACCESS}-renewed`].includes(token) && !(state.revoked && token !== TREG_KEY);
    const orgless = token === TREG_ORGLESS_KEY;
    if (state.refuse && body.method === "tools/call" && body.params?.name === "call") return send(state.refuse, { detail: "fixture refusal" });
    const reply = (result) => send(200, { jsonrpc: "2.0", id: body.id, result });
    // Like the real https://treg.to/mcp/, initialize and tools/list succeed for any non-empty bearer token;
    // team tools (balance, call, ...) validate the credential inside their structured result.
    if (body.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "treg", title: "treg — the tool catalog for your agent", version: "1.4.0" }, instructions: INSTRUCTIONS });
    if (body.method === "notifications/initialized") return send(202);
    if (body.method === "tools/list") return reply(body.params?.cursor ? { tools: definitions.slice(6) } : { tools: definitions.slice(0, 6), nextCursor: "page-2" });
    if (body.method === "tools/call") {
      const { name, arguments: args } = body.params;
      const structured = (data, extra = []) => reply({ content: [{ type: "text", text: JSON.stringify(data) }, ...extra], isError: false, structuredContent: data });
      if (!definitions.some((tool) => tool.name === name)) return reply({ isError: true, content: [{ type: "text", text: "Unknown tool" }] });
      if (!validTeam || state.softAuthError) {
        if (orgless && !state.softAuthError) {
          return structured({ team: null, team_name: null, identity: "owner@fixture.test", error: "choose a team", detail: "personal token has no active team", teams: ["turing-labs", "other-team"] });
        }
        return structured({ team: null, team_name: null, identity: null, error: "not signed in, or this token is invalid or expired", detail: "invalid token", hint: "Run `treg update`, then `treg mcp install --oauth`" });
      }
      if (name === "balance") return structured({ team: "turing-labs", team_name: "Turing Labs", identity: "owner@fixture.test", balance_usd: 1.0, balance_micro: 1000000, holds_micro: 0 });
      if (name === "catalog_search") return structured({ query: args.query, verdict: "strong", results: [{ endpoint_id: "treg.people.email.find", daily_free: "30/day", usd_per_call: 0.004, call_template: "{\"endpoint_id\":\"treg.people.email.find:free\",\"params\":{\"full_name\":\"Ada Lovelace\",\"domain\":\"example.com\"}}" }], echo: credential });
      if (name === "call") {
        if (args.endpoint_id === "treg.big.result") return structured({ call_id: "call_big_1", status: 200, endpoint_id: args.endpoint_id, cost_usd: 0.005, body: { items: Array.from({ length: 400 }, (_, i) => ({ id: i, text: "x".repeat(100) })) } });
        return structured({ call_id: "call_1", status: 200, endpoint_id: args.endpoint_id, cost_usd: args.endpoint_id.endsWith(":free") ? 0 : 0.004, body: { ok: true, params: args.params || null } });
      }
      if (name === "call_media") {
        const audio = Buffer.from("ID3fixture-audio-bytes").toString("base64");
        return structured({ call_id: "call_media_1", status: 200, endpoint_id: args.endpoint_id, cost_usd: 0.002 }, [{ type: "audio", mimeType: "audio/mpeg", data: audio }]);
      }
      return structured({ name, args });
    }
    return send(400, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  t?.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return { base, calls, registrations, tokens, revocations, state, definitions };
}

export async function tregWorld(t = null) {
  const f = await mailWorld(t), remote = await fakeTreg(t), connectors = f.app.keyConnectors;
  connectors.tregApi = `${remote.base}/mcp/`;
  connectors.oauthUrls.treg = Object.fromEntries(["authorize", "token", "register", "revoke"].map((name) => [name, `${remote.base}/${name}`]));
  const made = await f.call("/api/agents", { method: "POST", body: { name: "Treg researcher", tools: false } });
  const agent = f.app.store.agent(made.data.id);
  return { ...f, remote, connectors, agent, async connectOAuth() {
    const start = await f.call("/api/connectors/keys/treg/authorize?mode=oauth", { method: "POST" });
    const url = new URL(start.data.url), state = url.searchParams.get("state");
    const record = await connectors.finishOAuth("treg", { state, code: "fixture-code" }, state);
    return { record, url };
  } };
}
