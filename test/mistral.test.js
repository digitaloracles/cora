import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mistralConfig, mistralFailure, runMistral } from "../src/cli.js";
import { HARNESSES, subscriptionProviderOf } from "../src/harnesses.js";
import { HERMES_KEY_PROVIDERS, hermesKeyBackend, mistralKeyModels } from "../src/hermes-keys.js";
import { startCora } from "../src/main.js";
import { mistralAccount, mistralCatalogModels, mistralKey, mistralPlan, mistralSaveKey, mistralUsage } from "../src/mistral-auth.js";
import { subscriptionEnvironment } from "../src/subscriptions.js";
import { removeTree } from "../src/remove-tree.js";
import { fakeDocker, tempHome, waitFor } from "./helpers.js";

const KEY = "fixture-mistral-key-0123456789";

function script(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, `#!${process.execPath}\n${body}`);
  chmodSync(path, 0o755);
  return path;
}

/**
 * A stand-in `vibe` in headless mode: it records what it was started with, leaves a read-only
 * folder in its home (as Vibe's plugin cache does), streams history entries as they complete
 * and writes the report Vibe leaves in --output-dir on every exit.
 */
function fakeVibe(dir, seen) {
  return script(dir, "vibe", `
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
const flag = (name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : ""; };
const home = process.env.VIBE_HOME;
const prompt = fs.readFileSync(flag("--prompt-file"), "utf8");
const envFile = path.join(home, ".env");
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args, prompt, system: fs.readFileSync(flag("--system-prompt-file"), "utf8"),
  config: fs.readFileSync(path.join(home, "config.toml"), "utf8"), envLink: fs.lstatSync(envFile).isSymbolicLink() ? fs.readlinkSync(envFile) : "",
  key: fs.readFileSync(envFile, "utf8"), home: process.env.HOME, vibeHome: home, cwd: process.cwd(), keyring: process.env.PYTHON_KEYRING_BACKEND || "", leakedKey: process.env.MISTRAL_API_KEY || "" }));
const locked = path.join(home, "logs", "session", "plugins", "blobs", "ab");
fs.mkdirSync(locked, { recursive: true });
fs.writeFileSync(path.join(locked, "blob"), "x");
fs.chmodSync(locked, 0o555);
const out = flag("--output-dir");
const report = (outcome, error, code) => fs.writeFileSync(path.join(out, "export.json"), JSON.stringify({ outcome, stop_reason: null, error, usage: { input_tokens: 1200, output_tokens: 34, cached_input_tokens: 800, total_tokens: 1234 }, exit_code: code, vibe_version: "3.2.0" }));
const entry = (id, fields) => process.stdout.write(JSON.stringify({ id, sessionId: "s1", turnId: "t1", generationStatus: "completed", outcome: { type: "committed" }, ...fields }) + "\\n");
if (prompt === "BADKEY") { report("config_error", { message: "Invalid API key (from env var MISTRAL_API_KEY). Please check your API key and try again.", code: "invalid_api_key" }, 1); process.stderr.write("Error: Invalid API key\\n"); process.exit(1); }
if (prompt === "LIMIT") { report("infrastructure_failure", { message: 'API error occurred: Status 429. Body: {"message":"Requests rate limit exceeded"}', code: "rate_limit" }, 2); process.exit(2); }
entry("user-1", { type: "message", role: "user", content: [{ type: "text", text: prompt }] });
entry("reasoning-1", { type: "reasoning", text: "Cerco lo strumento giusto." });
entry("assistant-1", { type: "message", role: "assistant", content: [{ type: "text", text: "Uso say." }] });
entry("effect-1", { type: "effect", title: "mcp_cora.say", detail: { toolName: "mcp_cora.say", input: { text: "ciao" } }, state: { status: "completed" } });
entry("draft-1", { type: "message", role: "assistant", content: [{ type: "text", text: "bozza scartata" }], outcome: { type: "discarded" } });
entry("assistant-2", { type: "message", role: "assistant", content: [{ type: "text", text: "Ciao da Mistral" }] });
report("finished", null, 0);
`);
}

/** Mistral's console and API as Vibe reaches them: sign-in, who a key is, its budget, the Vibe catalog and the API's models. */
function mistralApi({ keys = [KEY] } = {}) {
  const calls = [];
  let polls = 0;
  const fetchImpl = async (url, init = {}) => {
    const { host, pathname, search } = new URL(url);
    const auth = String(init.headers?.Authorization || "");
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push({ host, pathname, search, auth, body });
    const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    const known = keys.some((key) => auth === `Bearer ${key}`);
    if (host === "console.mistral.ai" && pathname === "/api/vibe/sign-in") {
      return json(200, { process_id: "fixture-process-1", sign_in_url: "https://console.mistral.ai/vibe/sign-in?complete_token=fixture-complete", poll_url: "https://console.mistral.ai/api/vibe/sign-in/fixture-process-1", expires_at: new Date(Date.now() + 600000).toISOString() });
    }
    if (host === "console.mistral.ai" && pathname === "/api/vibe/sign-in/fixture-process-1") {
      polls += 1;
      return json(200, polls < 2 ? { status: "pending" } : { status: "completed", exchange_token: "fixture-exchange" });
    }
    if (host === "console.mistral.ai" && pathname === "/api/vibe/sign-in/fixture-process-1/exchange") {
      return body.exchange_token === "fixture-exchange" && body.code_verifier ? json(200, { api_key: KEY }) : json(400, {});
    }
    if (!known) return json(401, { detail: "Unauthorized" });
    if (host === "console.mistral.ai" && pathname === "/api/vibe/whoami") return json(200, { plan_type: "CHAT", plan_name: "INDIVIDUAL" });
    if (host === "api.mistral.ai" && pathname === "/v1/billing/budget") return json(200, { vibe_budget: { initial_budget: 100, usage_percentage: 25, reset_at: "2027-01-01T00:00:00Z" } });
    if (host === "api.mistral.ai" && pathname === "/v1/model-catalog") return json(200, { models: [
      { id: "mistral-medium-latest", label: "Mistral Medium 3.5", parameters: { reasoning: ["none", "high"] }, capabilities: { function_calling: true, vision: true }, requires: null, provider: null },
      { id: "mistral-large-4-0", label: "Mistral Large 4", parameters: { reasoning: ["low", "medium", "high"] }, capabilities: { function_calling: true, vision: true }, requires: null, provider: null },
      { id: "zai-glm-5-3-flash-vibe-free", label: "GLM 5.3 Flash", parameters: { reasoning: ["low", "high", "max"] }, capabilities: { function_calling: true }, requires: { kind: "higher_plan" }, provider: null },
    ] });
    if (host === "api.mistral.ai" && pathname === "/v1/models") return json(200, { object: "list", data: [] });
    return json(404, {});
  };
  return { fetchImpl, calls };
}

test("Mistral Vibe is a subscription harness whose accounts are API keys, and Mistral a keyed end for Hermes only", () => {
  assert.equal(HARNESSES.mistral.product, "Mistral Vibe");
  assert.equal(HARNESSES.mistral.homeVar, "VIBE_HOME");
  assert.equal(HARNESSES.mistral.keyLogin, true);
  assert.deepEqual(HARNESSES.mistral.loginHosts, ["console.mistral.ai"]);
  assert.equal(subscriptionProviderOf("mistral/mistral-medium-latest"), "mistral");
  assert.ok(HERMES_KEY_PROVIDERS.includes("mistral"));
  assert.equal(hermesKeyBackend("hermes/mistral/mistral-large-latest"), "mistral");
  assert.equal(hermesKeyBackend("pi/mistral/mistral-large-latest"), "", "Pi does not run on a Mistral key");
  assert.equal(subscriptionProviderOf("hermes/mistral/mistral-large-latest"), "", "Hermes on Mistral needs a key, not an account");
  const env = subscriptionEnvironment("mistral", "/accounts/one", { PATH: "/bin", MISTRAL_API_KEY: "host-key", HOME: "/home/x" });
  assert.equal(env.VIBE_HOME, "/accounts/one");
  assert.equal(env.MISTRAL_API_KEY, undefined, "the host's key never reaches an account's run");
  assert.equal(env.PYTHON_KEYRING_BACKEND, "keyring.backends.null.Keyring");
});

test("a Vibe run's settings let through only Cora's tools, over stdio, with Vibe's updates, telemetry and extras off", () => {
  const config = mistralConfig({ mcp: { url: "http://127.0.0.1:9", token: "run-token" }, toolNames: ["say"], timeoutMs: 900000 });
  for (const line of ['enabled_tools = ["cora_*"]', "enable_mcp = true", "enable_telemetry = false", "enable_update_checks = false", "enable_auto_update = false",
    "enable_connectors = false", "enable_subagents = false", "enable_background_processes = false", 'disabled_skills = ["*"]', "include_project_context = false", "include_commit_signature = false",
    'transport = "stdio"', 'CORA_BRIDGE_URL = "http://127.0.0.1:9"', 'CORA_BRIDGE_TOKEN = "run-token"', "tool_timeout_sec = 900", "api_retry_max_elapsed_time = 30"]) {
    assert.ok(config.includes(line), line);
  }
  // Top-level settings come before the first table, or TOML would file them under it.
  assert.ok(config.indexOf('enabled_tools = ["cora_*"]') < config.indexOf("[session_logging]"));
  const bare = mistralConfig({ mcp: null, toolNames: [] });
  assert.ok(bare.includes("enable_mcp = false"));
  assert.ok(!bare.includes("[[mcp_servers]]"));
  assert.ok(bare.includes('enabled_tools = ["cora_*"]'), "without Cora's tools no tool is let through at all");
});

test("Mistral's Vibe catalog and API list become Cora's models, with each one's thinking levels", () => {
  const models = mistralCatalogModels({ models: [
    { id: "mistral-medium-latest", label: "Mistral Medium 3.5", parameters: { reasoning: ["none", "high"] }, capabilities: { function_calling: true, vision: true }, requires: null, provider: null },
    { id: "zai-glm-5-3", label: "GLM 5.3", parameters: { reasoning: ["low", "high", "max"] }, capabilities: { function_calling: true, vision: false }, requires: null, provider: null },
    { id: "zai-glm-5-3-flash-vibe-free", label: "GLM Flash", parameters: { reasoning: ["low"] }, capabilities: { function_calling: true }, requires: { kind: "higher_plan" } },
    { id: "no-tools", label: "No tools", parameters: {}, capabilities: { function_calling: false } },
    { id: "elsewhere", label: "Elsewhere", parameters: {}, capabilities: { function_calling: true }, provider: "llamacpp" },
  ] });
  assert.deepEqual(models, [
    { name: "mistral-medium-latest", label: "Mistral Medium 3.5", vision: true, efforts: ["off", "high"], defaultEffort: "high" },
    { name: "zai-glm-5-3", label: "GLM 5.3", vision: false, efforts: ["low", "high", "max"], defaultEffort: "high" },
  ]);
  const keyed = mistralKeyModels({ data: [
    { id: "mistral-large-4", name: "mistral-large-4", aliases: ["mistral-large-4-0", "mistral-large-latest"], capabilities: { completion_chat: true, function_calling: true, vision: true }, max_context_length: 1048576 },
    { id: "mistral-large-latest", name: "mistral-large-4", aliases: ["mistral-large-4", "mistral-large-4-0"], capabilities: { completion_chat: true, function_calling: true, vision: true }, max_context_length: 1048576 },
    { id: "codestral-2508", name: "codestral-2508", aliases: ["codestral-latest", "mistral-code-latest"], capabilities: { completion_chat: true, function_calling: true }, max_context_length: 256000 },
    { id: "voxtral-small-latest", name: "Voxtral Small", aliases: [], capabilities: { completion_chat: true, function_calling: true }, max_context_length: 32768 },
    { id: "mistral-embed", name: "mistral-embed", capabilities: { completion_chat: false, function_calling: false } },
    { id: "old-model", name: "old-model", capabilities: { completion_chat: true, function_calling: true }, deprecation: "2026-01-01" },
  ] }, { minContext: 64000 });
  assert.deepEqual(keyed.map((model) => model.name), ["codestral-latest", "mistral-large-latest"]);
  assert.equal(mistralPlan({ plan_type: "CHAT", plan_name: "INDIVIDUAL" }), "Le Chat Pro");
  assert.equal(mistralPlan({ plan_type: "API", plan_name: "FREE" }), "API Free");
});

test("a Vibe turn runs headless with Cora's prompt, the account's key linked in, an empty home and the level it was given", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cora-mistral-run-"));
  const seen = join(dir, "seen.json");
  const bin = fakeVibe(dir, seen);
  const account = join(dir, "account");
  mistralSaveKey(account, KEY);
  const steps = [];
  const work = join(dir, "work");
  const result = await runMistral({ bin, model: "mistral-medium-latest", system: "Sei Cora.", prompt: "Ciao", mcp: { url: "http://127.0.0.1:9", token: "fixture-token" }, toolNames: ["say"],
    workDir: work, timeoutMs: 15000, effort: "high", onStep: (step) => steps.push(step), authEnv: { PATH: process.env.PATH, ...subscriptionEnvironment("mistral", account) } });
  assert.equal(result.text, "Ciao da Mistral");
  assert.deepEqual(result.usage, { in: 1200, out: 34 });
  assert.deepEqual(steps, [{ type: "thinking", text: "Cerco lo strumento giusto." }, { type: "text", text: "Uso say." }], "the words before a tool are reasoning, a discarded draft is nothing");
  const run = JSON.parse(readFileSync(seen, "utf8"));
  assert.equal(run.prompt, "Ciao");
  assert.ok(run.system.startsWith("Sei Cora."));
  assert.ok(run.system.includes("tools.mcp_cora.<tool>(args)"));
  for (const flag of ["--output", "--model", "--thinking", "--auto-approve", "--output-dir", "--prompt-file", "--system-prompt-file"]) assert.ok(run.args.includes(flag), flag);
  assert.equal(run.args[run.args.indexOf("--model") + 1], "mistral-medium-latest");
  assert.equal(run.args[run.args.indexOf("--thinking") + 1], "high");
  assert.equal(run.args[run.args.indexOf("--output") + 1], "streaming");
  assert.equal(run.envLink, join(account, ".env"), "the account's key is linked, never copied");
  assert.equal(run.key.trim(), `MISTRAL_API_KEY='${KEY}'`);
  assert.equal(run.leakedKey, "");
  assert.equal(run.keyring, "keyring.backends.null.Keyring");
  assert.notEqual(run.vibeHome, account, "each turn has a Vibe home of its own");
  assert.ok(run.home.startsWith(work) && run.cwd.startsWith(work));
  assert.deepEqual(readdirSync(work), [], "the turn's folder is gone, read-only cache included");
  assert.equal(mistralKey(account), KEY, "the account's key outlives the turn");

  await assert.rejects(runMistral({ bin, model: "mistral-medium-latest", system: "S", prompt: "BADKEY", mcp: null, toolNames: [], workDir: work, timeoutMs: 15000, authEnv: subscriptionEnvironment("mistral", account) }),
    /^Error: mistral: not signed in, collega la subscription \(Invalid API key/);
  await assert.rejects(runMistral({ bin, model: "mistral-medium-latest", system: "S", prompt: "LIMIT", mcp: null, toolNames: [], workDir: work, timeoutMs: 15000, authEnv: subscriptionEnvironment("mistral", account) }),
    /^Error: mistral: API error occurred: Status 429/);
  await assert.rejects(runMistral({ bin, model: "mistral-medium-latest", system: "S", prompt: "P", mcp: null, toolNames: [], workDir: work, timeoutMs: 15000, authEnv: subscriptionEnvironment("mistral", join(dir, "nobody")) }),
    /not signed in/);
  const thinking = JSON.parse(readFileSync(seen, "utf8"));
  assert.ok(!thinking.args.includes("--thinking"), "no level, no --thinking");
  assert.match(mistralFailure({ error: { code: "usage_limit", message: "Status 402" } }, { stderr: "", code: 2 }), /usage limit/);
});

test("removing a run's folder makes read-only folders writable first and never follows a link", () => {
  const dir = mkdtempSync(join(tmpdir(), "cora-remove-tree-"));
  const keep = join(dir, "keep");
  mkdirSync(keep);
  writeFileSync(join(keep, "file"), "kept");
  const tree = join(dir, "tree");
  mkdirSync(join(tree, "a", "b"), { recursive: true });
  writeFileSync(join(tree, "a", "b", "f"), "x");
  chmodSync(join(tree, "a", "b"), 0o555);
  chmodSync(join(tree, "a"), 0o555);
  symlinkSync(keep, join(tree, "link"));
  removeTree(tree);
  assert.equal(existsSync(tree), false);
  assert.equal(readFileSync(join(keep, "file"), "utf8"), "kept");
});

/** Mistral's API as Hermes reaches it with a key: the model list answers only the keys it knows. */
async function mistralKeyApi() {
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    const known = ["Bearer sk-mistral-SPACE", "Bearer sk-mistral-MINE"].includes(String(req.headers.authorization || ""));
    res.writeHead(known ? 200 : 401, { "Content-Type": "application/json" });
    res.end(JSON.stringify(known && req.url === "/v1/models" ? { object: "list", data: [
      { id: "mistral-large-4", name: "mistral-large-4", aliases: ["mistral-large-latest"], capabilities: { completion_chat: true, function_calling: true, vision: true }, max_context_length: 1048576 },
      { id: "mistral-large-latest", name: "mistral-large-4", aliases: ["mistral-large-4"], capabilities: { completion_chat: true, function_calling: true, vision: true }, max_context_length: 1048576 },
      { id: "mistral-embed", name: "mistral-embed", capabilities: { completion_chat: false, function_calling: false } },
    ] } : { detail: "Unauthorized" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, end: { baseUrl: `${url}/v1`, modelsUrl: `${url}/v1/models` }, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("a Mistral account connects with a key or the browser sign-in, shows its plan and budget, lists Vibe's models and runs an agent; Hermes runs Mistral on a space or personal key", async (t) => {
  const home = tempHome();
  const bins = mkdtempSync(join(tmpdir(), "cora-mistral-bins-"));
  const seen = join(bins, "seen.json");
  const vibe = fakeVibe(bins, seen);
  const hermes = script(bins, "hermes", "process.exit(0);");
  const api = mistralApi();
  const keyed = await mistralKeyApi();
  t.after(() => keyed.close());
  const vault = {};
  const app = startCora({ home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-session",
    discordToken: "", telegramToken: "", ollamaKey: "", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", grokBin: "/missing/grok", museBin: "/missing/muse", geminiBin: "/missing/agy", piBin: "/missing/pi", kimiBin: "/missing/kimi", qwenBin: "/missing/qwen",
    hermesBin: hermes, hermesBaseUrl: "http://127.0.0.1:1/v1", hermesEnds: { mistral: keyed.end }, mistralKey: "",
    mistralBin: vibe, kimiFetch: api.fetchImpl, residentDirectories: { mistral: join(home, "no-resident-vibe") }, botTokenFor: () => "",
    storeSecret: async (name, value) => { vault[name] = value; },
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
  assert.equal((await request("/api/state")).data.providers.mistral, true);
  // Before any account, the two models Vibe ships with, as Claude and Codex offer theirs: an agent's chip picks one at once.
  const shipped = (await app.llm.listModels({ fresh: true })).filter((model) => model.provider === "mistral");
  assert.deepEqual(shipped.map(({ id, label, vision, efforts, defaultEffort }) => ({ id, label, vision, efforts, defaultEffort })), [
    { id: "mistral/mistral-large-4-0", label: "Mistral Large 4", vision: true, efforts: ["low", "medium", "high"], defaultEffort: "high" },
    { id: "mistral/mistral-medium-latest", label: "Mistral Medium 3.5", vision: true, efforts: ["off", "high"], defaultEffort: "high" },
  ]);

  // With a key: Mistral checks it first; a refused one is never kept.
  const created = await request("/api/subscriptions", { method: "POST", body: { provider: "mistral", label: "Mistral" } });
  assert.equal(created.status, 201);
  assert.equal((await request("/api/subscriptions")).data.find((item) => item.id === created.data.id).keyLogin, true);
  const refused = await request(`/api/subscriptions/${created.data.id}/key`, { method: "POST", body: { key: "not-a-real-mistral-key" } });
  assert.equal(refused.status, 400);
  assert.equal(refused.data.error, "Mistral non accetta questa chiave");
  const profile = join(home, "subscriptions", created.data.id);
  assert.equal(mistralKey(profile), "");
  const keyedIn = await request(`/api/subscriptions/${created.data.id}/key`, { method: "POST", body: { key: KEY } });
  assert.equal(keyedIn.status, 200);
  assert.equal(keyedIn.data.status, "ready");
  assert.equal(keyedIn.data.plan, "Le Chat Pro");
  assert.equal(mistralKey(profile), KEY, "the key is where Vibe reads it");
  assert.equal(JSON.stringify((await request("/api/subscriptions")).data).includes(KEY), false, "the key never comes back");
  assert.deepEqual(await mistralAccount(profile, { fetchImpl: api.fetchImpl }), { email: "", plan: "Le Chat Pro" });
  const budget = await mistralUsage(profile, { kind: "chat", fetchImpl: api.fetchImpl });
  assert.equal(budget.windows[0].usedPercent, 25);

  const models = (await app.llm.listModels({ fresh: true })).filter((model) => model.provider === "mistral");
  assert.deepEqual(models.map(({ id, efforts, defaultEffort }) => ({ id, efforts, defaultEffort })), [
    { id: "mistral/mistral-medium-latest", efforts: ["off", "high"], defaultEffort: "high" },
    { id: "mistral/mistral-large-4-0", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  ]);
  const result = await app.llm.runAgent({ model: "mistral/mistral-large-4-0", subscriptionId: created.data.id, tools: [], system: "S", prompt: "P", effort: "max", timeoutMs: 15000 });
  assert.equal(result.text, "Ciao da Mistral");
  const run = JSON.parse(readFileSync(seen, "utf8"));
  assert.equal(run.args[run.args.indexOf("--thinking") + 1], "high", "max moves to the highest level the model has");
  assert.equal(run.envLink, join(profile, ".env"));

  // With the browser: the console's own sign-in, confirmed there, gives the account a key.
  const second = await request("/api/subscriptions", { method: "POST", body: { provider: "mistral", label: "Mistral 2" } });
  const started = await request(`/api/subscriptions/${second.data.id}/login`, { method: "POST" });
  assert.equal(started.data.login.url, "https://console.mistral.ai/vibe/sign-in?complete_token=fixture-complete");
  await waitFor(() => app.store.subscription(second.data.id).status === "ready", { timeout: 20000, what: "Mistral sign-in ready" });
  assert.equal(mistralKey(join(home, "subscriptions", second.data.id)), KEY);
  const exchange = api.calls.find((call) => call.pathname.endsWith("/exchange"));
  assert.ok(exchange.body.code_verifier && exchange.body.exchange_token === "fixture-exchange", "the PKCE verifier stays with Cora until the exchange");

  // Hermes on Mistral: the space key is checked before it is kept, then lists the models it can run.
  assert.equal((await request("/api/providers/mistral/key", { method: "PUT", body: { key: "sk-mistral-WRONG" } })).status, 400);
  assert.equal(vault.CORA_MISTRAL_API_KEY, undefined);
  assert.equal((await request("/api/providers/mistral/key", { method: "PUT", body: { key: "sk-mistral-SPACE" } })).status, 200);
  assert.equal(vault.CORA_MISTRAL_API_KEY, "sk-mistral-SPACE");
  const state = (await request("/api/state")).data;
  assert.equal(state.keys.mistral, true);
  const hermesMistral = (await app.llm.listModels({ fresh: true })).filter((model) => model.id.startsWith("hermes/mistral/")).map((model) => model.id);
  assert.deepEqual(hermesMistral, ["hermes/mistral/mistral-large-latest"]);
  assert.deepEqual(app.llm.hermesRunTarget("mistral/mistral-large-latest"), { baseUrl: keyed.end.baseUrl, key: "sk-mistral-SPACE", model: "mistral-large-latest", home: `${app.llm.hermes.home}-mistral` });
  const own = await request("/api/credentials", { method: "POST", body: { provider: "mistral", secret: "sk-mistral-MINE" } });
  assert.equal(own.status, 201);
  assert.equal(own.data.label, "Mistral");
  assert.deepEqual(own.data.models.map((model) => model.name), ["mistral-large-latest"]);
  assert.equal(app.llm.hermesRunTarget("mistral/mistral-large-latest", "", own.data.id).key, "sk-mistral-MINE");
});
