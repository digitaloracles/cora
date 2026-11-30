import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { qwenModelValue, qwenSettings, runQwen } from "../src/cli.js";
import { HARNESSES, subscriptionProviderOf } from "../src/harnesses.js";
import { startCora } from "../src/main.js";
import { qwenAccessToken, qwenAccount, qwenSaveLogin, qwenSignedIn } from "../src/qwen-auth.js";
import { clampEffort, qwenEfforts } from "../src/reasoning.js";
import { fakeDocker, tempHome, waitFor } from "./helpers.js";

function script(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, `#!${process.execPath}\n${body}`);
  chmodSync(path, 0o755);
  return path;
}

/**
 * A stand-in `qwen --acp`: an account's session offers two models, each with the reasoning
 * levels Qwen Code declares for it, and a turn records what it was given.
 */
function fakeQwen(dir, seen) {
  return script(dir, "qwen", `
const fs = require("node:fs"), path = require("node:path");
const seen = ${JSON.stringify(seen)};
const MODELS = {
  "qwen4-max(qwen-subscription)": { name: "Qwen4 Max", reasoning: { values: ["none", "low", "high", "xhigh"], current: "high" } },
  "qwen3.7-plus(qwen-subscription)": { name: "Qwen3.7 Plus (qwen-subscription)", reasoning: { values: ["none", "default"], current: "default" } },
};
let model = "qwen4-max(qwen-subscription)", effort = "", buffer = "";
const signedIn = () => { try { return Boolean(JSON.parse(fs.readFileSync(path.join(process.env.QWEN_HOME, "subscription_credentials.json"), "utf8")).tokens); } catch { return false; } };
const options = () => [
  { id: "model", category: "model", type: "select", currentValue: model, options: Object.entries(MODELS).map(([value, item]) => ({ value, name: item.name })) },
  { id: "reasoning_effort", category: "thought_level", type: "select", currentValue: effort || MODELS[model].reasoning.current, options: MODELS[model].reasoning.values.map((value) => ({ value, name: value })) },
];
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\\n")) >= 0) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    const { id, method, params } = message;
    if (method === "initialize") send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentInfo: { name: "qwen-code", version: "0.29.1" } } });
    else if (method === "session/new") {
      if (!signedIn()) send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required: Use /auth to sign in or configure a model first." } });
      else send({ jsonrpc: "2.0", id, result: { sessionId: "s1", configOptions: options() } });
    } else if (method === "session/set_config_option") {
      if (params.configId === "model" && MODELS[params.value]) { model = params.value; effort = ""; }
      else if (params.configId === "reasoning_effort" && MODELS[model].reasoning.values.includes(params.value)) effort = params.value;
      else { send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: Unknown " + params.configId + ": " + params.value } }); continue; }
      send({ jsonrpc: "2.0", id, result: { configOptions: options() } });
    } else if (method === "session/prompt") {
      const settings = JSON.parse(fs.readFileSync(process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH, "utf8"));
      fs.writeFileSync(seen, JSON.stringify({ args: process.argv.slice(2), model, effort, prompt: params.prompt[0].text, system: fs.readFileSync(process.env.QWEN_SYSTEM_MD, "utf8"),
        settings, home: process.env.HOME, qwenHome: process.env.QWEN_HOME, cwd: process.cwd() }));
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Penso " } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "alla risposta." } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Ciao da " } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Qwen" } } } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    } else if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown" } });
  }
});
`);
}

/** The subscription's sign-in service: a device code, one pending poll, then tokens; who the account is; refreshes. */
function qwenApi({ refresh = "ok" } = {}) {
  const calls = [];
  let polls = 0, issued = 1;
  const fetchImpl = async (url, init = {}) => {
    const { host, pathname } = new URL(url);
    const body = new URLSearchParams(String(init.body || ""));
    calls.push({ host, pathname, grant: body.get("grant_type") || "", client: body.get("client_id") || "", auth: String(init.headers?.Authorization || "") });
    const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (host !== "auth.qwen.ai") return json(404, {});
    if (pathname === "/api/oauth/device/code") return json(200, { device_code: "fixture-device", user_code: "TEST-ONLY", verification_uri: "https://chat.qwen.ai/device", verification_uri_complete: "https://chat.qwen.ai/device?user_code=TEST-ONLY", expires_in: 600, interval: 0.02 });
    if (pathname === "/api/oauth/token" && body.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code") {
      polls += 1;
      if (polls < 2) return json(400, { error: "authorization_pending" });
      return json(200, { access_token: "fixture-access-1", refresh_token: "fixture-refresh-1", token_type: "Bearer", expires_in: 3600, scope: "model:invoke profile:read" });
    }
    if (pathname === "/api/oauth/token" && body.get("grant_type") === "refresh_token") {
      if (refresh !== "ok") return json(400, { error: "invalid_grant" });
      issued += 1;
      return json(200, { access_token: `fixture-access-${issued}`, refresh_token: `fixture-refresh-${issued}`, token_type: "Bearer", expires_in: 3600, scope: "model:invoke profile:read" });
    }
    if (pathname === "/api/oauth/userinfo") {
      if (!/^Bearer fixture-access-\d+$/.test(String(init.headers?.Authorization || ""))) return json(401, { error: "unauthorized" });
      return json(200, { sub: "u1", name: "Owner", email: "owner@example.test", member_type: "pro" });
    }
    return json(404, {});
  };
  return { fetchImpl, calls };
}

test("Qwen Code is a subscription harness of its own, signed in on chat.qwen.ai", () => {
  assert.equal(HARNESSES.qwen.product, "Qwen Code");
  assert.equal(HARNESSES.qwen.homeVar, "QWEN_HOME");
  assert.deepEqual(HARNESSES.qwen.loginHosts, ["chat.qwen.ai"]);
  assert.equal(subscriptionProviderOf("qwen/qwen4-max"), "qwen");
});

test("a Qwen run's settings turn every Qwen tool off and declare Cora's tools up front", () => {
  const settings = qwenSettings({ mcp: { url: "http://127.0.0.1:1", token: "fixture-token" }, toolNames: ["say", "remember"] });
  for (const name of ["run_shell_command", "read_file", "write_file", "edit", "web_fetch", "agent", "skill", "tool_search", "tool_call", "save_memory"]) {
    assert.ok(settings.tools.disabled.includes(name), `${name} is off`);
  }
  assert.equal(settings.tools.toolSearch.enabled, false, "no tool hides behind tool_search");
  assert.deepEqual(settings.mcpServers.cora.includeTools, ["say", "remember"]);
  assert.equal(settings.mcpServers.cora.alwaysLoadTools, true);
  assert.equal(settings.mcpServers.cora.env.CORA_BRIDGE_TOKEN, "fixture-token");
  assert.deepEqual(settings.mcp.allowed, ["cora"], "no other MCP server loads");
  assert.equal(settings.telemetry.enabled, false);
  assert.deepEqual(qwenSettings({}).mcpServers, {}, "a turn without tools gets no server");
});

test("a Qwen session's model and reasoning options become Cora's ids and levels", () => {
  const option = { id: "model", options: [{ value: "qwen4-max(qwen-subscription)" }, { value: "glm-5.3(qwen-subscription)" }] };
  assert.equal(qwenModelValue(option, "qwen4-max"), "qwen4-max(qwen-subscription)");
  assert.equal(qwenModelValue(option, "qwen4"), "");
  assert.deepEqual(qwenEfforts({ id: "reasoning_effort", currentValue: "high", options: [{ value: "none" }, { value: "low" }, { value: "high" }, { value: "xhigh" }] }),
    { efforts: ["none", "low", "high", "xhigh"], defaultEffort: "high" });
  assert.deepEqual(qwenEfforts({ id: "reasoning_effort", currentValue: "default", options: [{ options: [{ value: "none" }, { value: "default" }] }] }), { efforts: ["none"] }, "a model that only turns thinking on or off");
  assert.deepEqual(qwenEfforts(undefined), { efforts: [] }, "a model with no reasoning option");
  assert.equal(clampEffort(["none", "low", "high", "xhigh"], "max"), "xhigh");
  assert.equal(clampEffort(["none", "low", "high", "xhigh"], "off"), "none");
});

test("Qwen's token is refreshed under the CLI's lock in the CLI's file, and a revoked one signs the account out", async () => {
  const home = mkdtempSync(join(tmpdir(), "cora-qwen-"));
  const api = qwenApi();
  await qwenSaveLogin(home, { access_token: "fixture-access-1", refresh_token: "fixture-refresh-1", expires_in: 30, scope: "model:invoke profile:read" });
  const saved = JSON.parse(readFileSync(join(home, "subscription_credentials.json"), "utf8"));
  assert.equal(saved.baseUrl, "https://auth.qwen.ai");
  assert.equal(saved.clientId, "qwen-code-cli");
  assert.equal(saved.tokens.token_type, "Bearer");
  assert.ok(saved.tokens.expiresAt > Date.now() && saved.tokens.expiresAt < Date.now() + 60000, "expiresAt in milliseconds, as the CLI reads it");
  assert.equal(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).security.auth.selectedType, "qwen-subscription");
  assert.equal(qwenSignedIn(home), true);
  const tokens = await Promise.all([1, 2, 3].map(() => qwenAccessToken(home, { fetchImpl: api.fetchImpl })));
  assert.deepEqual(new Set(tokens), new Set(["fixture-access-2"]), "parallel callers share one refresh");
  assert.equal(api.calls.filter((call) => call.grant === "refresh_token").length, 1);
  assert.equal(api.calls.find((call) => call.grant === "refresh_token").client, "qwen-code-cli");
  assert.equal(JSON.parse(readFileSync(join(home, "subscription_credentials.json"), "utf8")).tokens.refresh_token, "fixture-refresh-2");
  assert.ok(!existsSync(join(home, "subscription_credentials.json.lock")), "the lock is released");
  assert.deepEqual(await qwenAccount(home, { fetchImpl: api.fetchImpl }), { email: "owner@example.test", plan: "pro" });

  const revoked = mkdtempSync(join(tmpdir(), "cora-qwen-"));
  await qwenSaveLogin(revoked, { access_token: "fixture-access-1", refresh_token: "fixture-refresh-1", expires_in: 1 });
  await assert.rejects(qwenAccessToken(revoked, { fetchImpl: qwenApi({ refresh: "revoked" }).fetchImpl }), { code: "QWEN_AUTH" });
  assert.equal(qwenSignedIn(revoked), false, "signed out, as the CLI leaves it");
});

test("Qwen Code runs over ACP with Cora's prompt, settings and an empty home, on the model and level it was given", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cora-qwen-run-"));
  const seen = join(dir, "seen.json");
  const bin = fakeQwen(dir, seen);
  const account = join(dir, "account");
  await qwenSaveLogin(account, { access_token: "fixture-access-1", refresh_token: "fixture-refresh-1", expires_in: 3600 });
  const steps = [];
  const result = await runQwen({ bin, model: "qwen4-max", system: "Sei Cora.", prompt: "Ciao", mcp: { url: "http://127.0.0.1:9", token: "fixture-token" }, toolNames: ["say"],
    workDir: join(dir, "work"), timeoutMs: 15000, onStep: (step) => steps.push(step), effort: "xhigh", authEnv: { PATH: process.env.PATH, QWEN_HOME: account } });
  assert.equal(result.text, "Ciao da Qwen");
  assert.deepEqual(steps, [{ type: "thinking", text: "Penso alla risposta." }]);
  const run = JSON.parse(readFileSync(seen, "utf8"));
  assert.deepEqual(run.args, ["--acp"]);
  assert.equal(run.model, "qwen4-max(qwen-subscription)");
  assert.equal(run.effort, "xhigh");
  assert.equal(run.prompt, "Ciao");
  assert.equal(run.system, "Sei Cora.", "Cora's prompt replaces Qwen's");
  assert.equal(run.qwenHome, account, "the account's login");
  assert.notEqual(run.home, process.env.HOME, "the owner's home stays out");
  assert.deepEqual(run.settings.mcpServers.cora.includeTools, ["say"]);
  assert.ok(!existsSync(run.cwd), "the run's folder is gone");

  // A level the model lacks never reaches the session; the account must be signed in.
  await runQwen({ bin, model: "qwen3.7-plus", system: "S", prompt: "P", mcp: null, toolNames: [], workDir: join(dir, "work"), timeoutMs: 15000, effort: "high", authEnv: { PATH: process.env.PATH, QWEN_HOME: account } });
  assert.equal(JSON.parse(readFileSync(seen, "utf8")).effort, "");
  await assert.rejects(runQwen({ bin, model: "qwen4-max", system: "S", prompt: "P", mcp: null, toolNames: [], workDir: join(dir, "work"), timeoutMs: 15000, authEnv: { PATH: process.env.PATH, QWEN_HOME: join(dir, "nobody") } }),
    /qwen: not signed in/);
  await assert.rejects(runQwen({ bin, model: "qwen9", system: "S", prompt: "P", mcp: null, toolNames: [], workDir: join(dir, "work"), timeoutMs: 15000, authEnv: { PATH: process.env.PATH, QWEN_HOME: account } }),
    /not offered by this account/);
});

test("a Qwen account signs in with chat.qwen.ai's device code, says who it is, lists its models with their levels and runs an agent", async (t) => {
  const home = tempHome();
  const bins = mkdtempSync(join(tmpdir(), "cora-qwen-bins-"));
  const seen = join(bins, "seen.json");
  const qwen = fakeQwen(bins, seen);
  const api = qwenApi();
  const app = startCora({ home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-session",
    discordToken: "", telegramToken: "", ollamaKey: "", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", grokBin: "/missing/grok", museBin: "/missing/muse", geminiBin: "/missing/agy", piBin: "/missing/pi", kimiBin: "/missing/kimi", hermesBin: "/missing/hermes",
    qwenBin: qwen, kimiFetch: api.fetchImpl, residentDirectories: { qwen: join(home, "no-resident-qwen") }, botTokenFor: () => "",
    docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys" });
  await app.ready;
  t.after(() => app.stop());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ password: "fixture-password" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const request = async (path, { method = "GET", body } = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  assert.equal((await request("/api/state")).data.providers.qwen, true);
  const created = await request("/api/subscriptions", { method: "POST", body: { provider: "qwen", label: "Qwen" } });
  assert.equal(created.status, 201);
  const started = await request(`/api/subscriptions/${created.data.id}/login`, { method: "POST" });
  assert.equal(started.data.login.url, "https://chat.qwen.ai/authorize?user_code=TEST-ONLY&client=cli&entry=qwen_code&paywallScene=cli");
  assert.equal(started.data.login.userCode, "TEST-ONLY");
  assert.equal(started.data.login.manualCode, false);
  await waitFor(() => app.store.subscription(created.data.id).status === "ready", { what: "Qwen account ready" });
  assert.equal(app.store.subscription(created.data.id).email, "owner@example.test");
  assert.equal(app.store.subscription(created.data.id).plan, "pro");
  const profile = join(home, "subscriptions", created.data.id);
  assert.equal(JSON.parse(readFileSync(join(profile, "subscription_credentials.json"), "utf8")).tokens.access_token, "fixture-access-1", "the login is where the CLI reads it");
  assert.ok(api.calls.some((call) => call.pathname === "/api/oauth/token" && call.grant.endsWith("device_code")));

  const models = (await app.llm.listModels({ fresh: true })).filter((model) => model.provider === "qwen");
  assert.deepEqual(models.map(({ id, label, efforts, defaultEffort }) => ({ id, label, efforts, defaultEffort })), [
    { id: "qwen/qwen4-max", label: "Qwen4 Max", efforts: ["none", "low", "high", "xhigh"], defaultEffort: "high" },
    { id: "qwen/qwen3.7-plus", label: "Qwen3.7 Plus", efforts: ["none"], defaultEffort: undefined },
  ]);

  const result = await app.llm.runAgent({ model: "qwen/qwen4-max", subscriptionId: created.data.id, tools: [], system: "S", prompt: "P", effort: "max", timeoutMs: 15000 });
  assert.equal(result.text, "Ciao da Qwen");
  const run = JSON.parse(readFileSync(seen, "utf8"));
  assert.equal(run.effort, "xhigh", "max moves to the highest level qwen4-max has");
  assert.equal(run.qwenHome, profile);
  const usage = await request(`/api/subscriptions/${created.data.id}/usage`).catch(() => null);
  assert.ok(!usage || usage.status !== 500);
});
