import http from "node:http";
import { mailWorld } from "./mail-fixtures.js";

export const UBERCAL_ACCESS = "uc_fixture_cora_access";
export const UBERCAL_REFRESH = "uc_fixture_cora_refresh";
const RESOURCE = "https://ubercal.fluxkit.dev/mcp";
const schema = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const definitions = [
  { name: "get_overview", description: "What the person merged in ubercal. Start here: list_events takes these ids.", annotations: { readOnlyHint: true }, inputSchema: schema({}) },
  { name: "list_events", description: "The events of the merged calendar.", annotations: { readOnlyHint: true }, inputSchema: schema({ from: { type: "string" }, to: { type: "string" }, time_zone: { type: "string" } }, ["from", "to"]) },
  { name: "create_event", description: "Adds an event to a Google calendar the person owns.", annotations: { readOnlyHint: false }, inputSchema: schema({ title: { type: "string" }, start: { type: "string" }, end: { type: "string" } }, ["title", "start", "end"]) },
  { name: "Bad Name", description: "A tool name Cora does not take", inputSchema: schema({}) },
];

export async function fakeUbercal(t) {
  const calls = [], registrations = [], tokens = [], revocations = [];
  const state = { refreshCount: 0, revoked: false, created: [] };
  let base;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    let body = {}; try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
    const url = new URL(req.url, base);
    const send = (status, data, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(data === undefined ? "" : JSON.stringify(data)); };
    if (url.pathname === "/register") { registrations.push(body); return send(201, { client_id: "uc_fixture_client", token_endpoint_auth_method: "none" }); }
    if (url.pathname === "/token") {
      tokens.push(body);
      if (body.client_id !== "uc_fixture_client" || body.client_secret || body.resource !== RESOURCE) return send(400, { error: "invalid_client" });
      if (body.grant_type === "authorization_code") {
        if (body.code !== "fixture-code" || !body.code_verifier || !registrations.some((r) => r.redirect_uris.includes(body.redirect_uri))) return send(400, { error: "invalid_grant" });
        state.revoked = false;
        return send(200, { access_token: UBERCAL_ACCESS, refresh_token: UBERCAL_REFRESH, expires_in: 3600, token_type: "Bearer", scope: "calendar" });
      }
      if (body.grant_type === "refresh_token" && body.refresh_token === UBERCAL_REFRESH && state.refreshCount++ === 0) return send(200, { access_token: `${UBERCAL_ACCESS}-renewed`, refresh_token: `${UBERCAL_REFRESH}-rotated`, expires_in: 3600 });
      return send(400, { error: "invalid_grant" });
    }
    if (url.pathname === "/revoke") { revocations.push(body); state.revoked = true; return send(200, {}); }
    if (url.pathname !== "/mcp") return send(404, {});
    const credential = req.headers.authorization || "";
    calls.push({ ...body, credential });
    if (state.revoked || ![UBERCAL_ACCESS, `${UBERCAL_ACCESS}-renewed`].some((token) => credential === `Bearer ${token}`)) return send(401, { error: "Connect ubercal first" }, { "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
    if (body.method === "initialize") return send(200, { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "ubercal", version: "0.2.0" }, instructions: "Call get_overview first." } });
    if (body.method === "notifications/initialized") return send(202);
    const reply = (result) => send(200, { jsonrpc: "2.0", id: body.id, result });
    if (body.method === "tools/list") return reply({ tools: definitions });
    if (body.method === "tools/call") {
      const { name, arguments: args } = body.params;
      const answer = (data) => reply({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
      if (name === "get_overview") return answer({ account: { email: "seb@fixture.test" }, google_accounts: [{ id: "c1", email: "seb@fixture.test", can_add_events: true }], calendars: [{ id: "s1", name: "Work", kind: "google" }] });
      if (name === "list_events") return answer({ time_zone: args.time_zone || "UTC", count: 1, events: [{ title: "Standup", start: "2026-12-01T09:30:00+01:00", end: "2026-12-01T10:00:00+01:00", calendar: "Work (seb@fixture.test)" }] });
      if (name === "create_event") {
        if (!args.title) return reply({ isError: true, content: [{ type: "text", text: "give the event a title" }] });
        state.created.push(args);
        return answer({ created: true, id: "ev1", title: args.title });
      }
      return reply({ isError: true, content: [{ type: "text", text: "unknown tool" }] });
    }
    return send(400, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)); base = `http://127.0.0.1:${server.address().port}`;
  t?.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return { base, calls, registrations, tokens, revocations, state, definitions };
}

export async function ubercalWorld(t = null) {
  const f = await mailWorld(t), remote = await fakeUbercal(t), connectors = f.app.keyConnectors;
  connectors.ubercalApi = `${remote.base}/mcp`;
  connectors.oauthUrls.ubercal = Object.fromEntries(["authorize", "token", "register", "revoke"].map((name) => [name, `${remote.base}/${name}`]));
  const made = await f.call("/api/agents", { method: "POST", body: { name: "Calendar keeper", tools: false } });
  const agent = f.app.store.agent(made.data.id);
  return { ...f, remote, connectors, agent, async connectOAuth() {
    const start = await f.call("/api/connectors/keys/ubercal/authorize?mode=oauth", { method: "POST" });
    const url = new URL(start.data.url), state = url.searchParams.get("state");
    const record = await connectors.finishOAuth("ubercal", { state, code: "fixture-code" }, state);
    return { record, url };
  } };
}
