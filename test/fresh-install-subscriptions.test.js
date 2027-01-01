import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startCora } from "../src/main.js";
import { runGemini, runMuse } from "../src/cli.js";
import { syncGeminiAuthIn, syncGeminiAuthOut } from "../src/gemini-profile.js";
import { HarnessUpdates } from "../src/harness-updates.js";
import { DEFAULT_DECISION_MODEL, DEFAULT_MODEL, Store, brainChain, replyChain } from "../src/store.js";
import { Subscriptions } from "../src/subscriptions.js";
import { fakeDocker, tempHome, waitFor } from "./helpers.js";
import { panelHarness } from "./panel.js";
import { identityCli } from "./subscription-fixtures.js";

function script(path, body) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

test("clean install without resident logins resolves managed ready accounts across all providers and rejects missing accounts on PUT /api/settings and PUT /api/agents", async (t) => {
  const home = tempHome();
  const identity = identityCli();
  const residentDirectories = {};
  for (const provider of ["claude", "codex", "grok", "muse"]) {
    // Empty resident dirs: simulates a fresh Mac with CLIs installed but no resident logins.
    const dir = join(home, `empty-resident-${provider}`);
    mkdirSync(dir, { recursive: true });
    residentDirectories[provider] = dir;
  }
  const app = startCora({
    home, host: "127.0.0.1", port: 0, insecureCookies: true,
    adminPassword: "fixture-password", sessionKey: "fixture-session-fresh",
    residentDirectories,
    discordToken: "", telegramToken: "", ollamaKey: "", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: identity.claude, codexBin: identity.codex, grokBin: identity.grok, museBin: identity.muse, geminiBin: identity.gemini,
    hermesBin: "/missing/hermes", mistralBin: "/missing/vibe", kimiBin: "/missing/kimi", qwenBin: "/missing/qwen", piBin: "/missing/pi",
    grokHome: join(home, "grok-home"),
    docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000,
    ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(() => app.stop());

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(`${base}/api/login`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" },
    body: JSON.stringify({ password: "fixture-password" }),
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const req = async (path, { method = "GET", body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };

  // Fresh space starts with no ready resident logins.
  assert.ok(app.store.subscriptions().every((s) => s.status !== "ready"));
  assert.equal(app.store.settings.defaultModel, DEFAULT_MODEL);
  assert.equal(app.store.settings.decisionModel, DEFAULT_DECISION_MODEL);

  // PUT /api/settings refuses empty subscriptionId when no ready account exists.
  for (const body of [
    { defaultModel: "gemini/gemini-4-neon" },
    { defaultModel: "claude/claude-sonnet-5-5" },
    { decisionModel: "gemini/gemini-4-carbon", decisionSubscriptionId: "" },
    { brainModel: "codex/gpt-6-sol", brainSubscriptionId: "" },
    { decisionBackups: [{ model: "gemini/gemini-4-neon", subscriptionId: "" }] },
  ]) {
    const bad = await req("/api/settings", { method: "PUT", body });
    assert.equal(bad.status, 400, `refused without ready account: ${JSON.stringify(body)}`);
  }

  // POST /api/agents refuses managedOnly / disconnected provider without ready account.
  assert.equal((await req("/api/agents", { method: "POST", body: { name: "Stakt", model: "gemini/gemini-4-neon", tools: false } })).status, 400);
  // Creating Stakt on default model succeeds, then adding an unconnected Gemini backup fails.
  const stakt = await req("/api/agents", { method: "POST", body: { name: "Stakt", model: "", tools: false } });
  assert.equal(stakt.status, 201);
  assert.equal((await req(`/api/agents/${stakt.data.id}`, { method: "PUT", body: { fallbacks: [{ model: "gemini/gemini-4-neon", subscriptionId: "" }] } })).status, 400);

  // Connect managed Claude first -> clean Ollama defaults are automatically promoted!
  identity.set({ complete: false, email: "managed-claude@example.test" });
  const claudeSub = (await req("/api/subscriptions", { method: "POST", body: { provider: "claude", label: "Claude" } })).data;
  await req(`/api/subscriptions/${claudeSub.id}/login`, { method: "POST" });
  await req(`/api/subscriptions/${claudeSub.id}/code`, { method: "POST", body: { code: "fixture-authorization-code" } });
  await waitFor(() => app.store.subscription(claudeSub.id).status === "ready");

  assert.equal(app.store.settings.defaultModel, "claude/claude-sonnet-5-5", "clean Ollama default auto-promoted");
  assert.equal(app.store.settings.defaultSubscriptionId, claudeSub.id, "defaultSubscriptionId bound to managed account");
  assert.equal(app.store.settings.decisionModel, "claude/claude-haiku-5-5", "clean decision default auto-promoted");
  assert.equal(app.store.settings.decisionSubscriptionId, claudeSub.id);

  // Agent on default model inherits defaultSubscriptionId and replies without "subscription da collegare".
  assert.equal(replyChain(app.store.settings, app.store.agent(stakt.data.id))[0].subscriptionId, claudeSub.id);
  assert.equal(brainChain(app.store.settings)[0].subscriptionId, claudeSub.id);
  const claudeAnswer = await app.llm.runAgent({ model: app.store.settings.defaultModel, tools: [], system: "Test", prompt: "Identity?", timeoutMs: 5000 });
  assert.match(claudeAnswer.text, /managed-claude@example\.test/);

  // Connect managed Codex and Gemini (Antigravity) as well.
  identity.set({ complete: true, email: "" });
  const codexSub = (await req("/api/subscriptions", { method: "POST", body: { provider: "codex", label: "ChatGPT" } })).data;
  await req(`/api/subscriptions/${codexSub.id}/login`, { method: "POST" });
  await waitFor(() => app.store.subscription(codexSub.id).status === "ready");

  const geminiSub = (await req("/api/subscriptions", { method: "POST", body: { provider: "gemini", label: "Antigravity" } })).data;
  await req(`/api/subscriptions/${geminiSub.id}/login`, { method: "POST" });
  await req(`/api/subscriptions/${geminiSub.id}/code`, { method: "POST", body: { code: "fixture-authorization-code" } });
  await waitFor(() => app.store.subscription(geminiSub.id).status === "ready");

  // Once defaultModel was already promoted/customized, connecting Gemini does NOT overwrite it unexpectedly.
  assert.equal(app.store.settings.defaultModel, "claude/claude-sonnet-5-5");

  // Switching defaultModel via PUT /api/settings with empty subscriptionId resolves to the ready managed account for every provider.
  for (const [model, expectedSub, expectedEmail] of [
    ["codex/gpt-6-sol", codexSub.id, `${codexSub.id}@example.test`],
    ["gemini/gemini-4-neon", geminiSub.id, `${geminiSub.id}@example.test`],
    ["claude/claude-sonnet-5-5", claudeSub.id, "managed-claude@example.test"],
  ]) {
    const saved = await req("/api/settings", { method: "PUT", body: { defaultModel: model } });
    assert.equal(saved.status, 200, model);
    assert.equal(saved.data.defaultModel, model);
    assert.equal(saved.data.defaultSubscriptionId, expectedSub, `resolved defaultSubscriptionId for ${model}`);
    const out = await app.llm.runAgent({ model, tools: [], system: "Test", prompt: "Identity?", timeoutMs: 5000 });
    assert.match(out.text, new RegExp(expectedEmail.replace(".", "\\.")), `runAgent without explicit subscriptionId answers for ${model}`);
  }

  // With useResidentSubscriptions: false, defaultModel and PUT /api/agents still work with managed accounts.
  assert.equal((await req("/api/settings", { method: "PUT", body: { useResidentSubscriptions: false } })).status, 200);
  const updatedStakt = await req(`/api/agents/${stakt.data.id}`, {
    method: "PUT",
    body: { model: "gemini/gemini-4-neon", subscriptionId: "", fallbacks: [{ model: "codex/gpt-6-sol", subscriptionId: "" }] },
  });
  assert.equal(updatedStakt.status, 200);
  assert.equal(updatedStakt.data.subscriptionId, geminiSub.id, "explicit model auto-binds ready managed subscription");
  assert.equal(updatedStakt.data.fallbacks[0].subscriptionId, codexSub.id, "fallback auto-binds ready managed subscription");
  const staktAnswer = await app.llm.runAgent({ model: updatedStakt.data.model, subscriptionId: updatedStakt.data.subscriptionId, tools: [], system: "Test", prompt: "Identity?", timeoutMs: 5000 });
  assert.match(staktAnswer.text, new RegExp(`${geminiSub.id}@example.test`));
});

test("ownerScoped defaultId never leaks another owner's managed subscription", () => {
  const store = new Store(tempHome());
  const sub = store.createSubscription({ provider: "gemini", label: "Alice Gemini", connectedBy: { id: "ac_alice", name: "Alice" } });
  store.updateSubscription(sub.id, { status: "ready" });
  const scoped = new Subscriptions({ store, ownerScoped: true });
  const personal = new Subscriptions({ store, ownerScoped: false });
  assert.equal(scoped.defaultId("gemini"), "", "multi-owner instance never falls back across owners");
  assert.equal(personal.defaultId("gemini"), sub.id, "single-owner instance resolves ready managed account");
});

test("Antigravity runGemini syncs file-based OAuth tokens into --gemini-dir and persists refreshed tokens back without disconnecting", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cora-agy-mac-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const accountHome = join(root, "sub_account");
  const cliDir = join(accountHome, ".gemini", "antigravity-cli");
  mkdirSync(cliDir, { recursive: true, mode: 0o700 });
  const tokenFile = join(cliDir, "antigravity-oauth-token");
  writeFileSync(tokenFile, JSON.stringify({ access_token: "tok-v1", refresh_token: "ref-v1" }), { mode: 0o600 });
  writeFileSync(join(cliDir, "settings.json"), JSON.stringify({ modelProvider: "account-only" }), { mode: 0o600 });

  // Fake agy binary mimicking macOS AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1:
  // it reads the token ONLY from <--gemini-dir>/antigravity-cli/antigravity-oauth-token and refreshes it on turn 1.
  const fakeAgy = join(root, "agy");
  writeFileSync(fakeAgy, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const args = process.argv.slice(2);
const gIdx = args.indexOf("--gemini-dir");
const geminiDir = gIdx >= 0 ? args[gIdx + 1] : path.join(process.env.HOME, ".gemini");
const tokPath = path.join(geminiDir, "antigravity-cli", "antigravity-oauth-token");
const settingsPath = path.join(geminiDir, "antigravity-cli", "settings.json");
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
if (args[0] === "acp") {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") return out({ jsonrpc: "2.0", id: msg.id, result: {} });
    if (msg.method === "session/new") return out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
    if (msg.method === "session/set_model" || msg.method === "session/set_config_option") return out({ jsonrpc: "2.0", id: msg.id, result: {} });
    if (msg.method === "session/prompt") {
      if (!fs.existsSync(tokPath)) {
        return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "authentication required: not signed in" } });
      }
      const token = JSON.parse(fs.readFileSync(tokPath, "utf8"));
      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      if (settings.modelProvider === "account-only") {
        return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "account settings leaked into run" } });
      }
      // Rotate token on turn 1 to verify write-back persistence.
      if (token.access_token === "tok-v1") {
        fs.writeFileSync(tokPath, JSON.stringify({ access_token: "tok-v2", refresh_token: "ref-v2" }), { mode: 0o600 });
      }
      out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK:" + token.access_token } } } });
      out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } } });
    }
  });
}
`, { mode: 0o755 });

  const authEnv = {
    PATH: process.env.PATH,
    HOME: accountHome,
    ANTIGRAVITY_CREDENTIAL_SCOPE: "cora-test-scope",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
  };
  const workDir = join(root, "work");
  const turn1 = await runGemini({ bin: fakeAgy, model: "gemini-4-neon", system: "Sys", prompt: "Hi", mcp: null, toolNames: [], workDir, timeoutMs: 5000, authEnv });
  assert.equal(turn1.text, "OK:tok-v1");
  assert.equal(JSON.parse(readFileSync(tokenFile, "utf8")).access_token, "tok-v2", "refreshed token persisted back to account home");

  const turn2 = await runGemini({ bin: fakeAgy, model: "gemini-4-neon", system: "Sys", prompt: "Hi again", mcp: null, toolNames: [], workDir, timeoutMs: 5000, authEnv });
  assert.equal(turn2.text, "OK:tok-v2", "second turn uses the refreshed token cleanly");

  // Direct unit check on syncGeminiAuthIn/Out: never copies settings.json or symlinks.
  const runDir = join(root, "direct-run", ".gemini");
  mkdirSync(join(runDir, "antigravity-cli"), { recursive: true });
  symlinkSync(tokenFile, join(cliDir, "antigravity-oauth-token-link"));
  const snap = syncGeminiAuthIn(accountHome, runDir);
  assert.ok(existsSync(join(runDir, "antigravity-cli", "antigravity-oauth-token")));
  assert.ok(!existsSync(join(runDir, "antigravity-cli", "antigravity-oauth-token-link")), "symlinks are never copied");
  assert.ok(!existsSync(join(runDir, "antigravity-cli", "settings.json")), "settings.json is never copied");
  syncGeminiAuthOut(accountHome, runDir, snap);
});

test("HarnessUpdates uses CORA_NPM_CLI for npm updates and reads legacy Mistral Vibe version from dist-info METADATA", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cora-hupd-not299-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1) Bundled CORA_NPM_CLI used during update() when system npm is absent from PATH.
  const prefix = join(root, "harness");
  const pkgBin = join(prefix, "lib", "node_modules", "@openai", "codex", "bin");
  mkdirSync(pkgBin, { recursive: true });
  mkdirSync(join(prefix, "bin"), { recursive: true });
  const versionFile = join(root, "codex-ver");
  const npmLog = join(root, "npm.log");
  writeFileSync(versionFile, "0.164.0");
  script(join(pkgBin, "codex.js"), `echo "codex-cli $(cat '${versionFile}')"`);
  symlinkSync(join(pkgBin, "codex.js"), join(prefix, "bin", "codex"));
  const fakeNpmCli = join(root, "npm-cli.js");
  writeFileSync(fakeNpmCli, `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(npmLog)}, process.argv.slice(2).join(" ") + "\\n");
fs.writeFileSync(${JSON.stringify(versionFile)}, "0.170.0");
`);

  // 2) Legacy Mistral Vibe 1.1.3 installed via uv where --version fails with unrecognized arguments.
  const uvVenv = join(root, ".local", "share", "uv", "tools", "mistral-vibe");
  const uvBin = join(uvVenv, "bin");
  const distInfo = join(uvVenv, "lib", "python3.12", "site-packages", "mistral_vibe-1.1.3.dist-info");
  mkdirSync(uvBin, { recursive: true });
  mkdirSync(distInfo, { recursive: true });
  writeFileSync(join(distInfo, "METADATA"), "Metadata-Version: 2.3\nName: mistral-vibe\nVersion: 1.1.3\n");
  const vibeReal = join(uvBin, "vibe");
  script(vibeReal, 'echo "vibe: error: unrecognized arguments: --version" >&2; exit 2');
  const localBin = join(root, ".local", "bin");
  mkdirSync(localBin, { recursive: true });
  symlinkSync(vibeReal, join(localBin, "vibe"));

  const values = new Map();
  const store = {
    settings: { harnessAutoUpdate: true },
    value: (k, fb) => (values.has(k) ? values.get(k) : fb),
    setValue: (k, v) => values.set(k, structuredClone(v)),
  };
  const fetchImpl = async (url) => {
    if (url.includes("@openai%2fcodex")) return new Response(JSON.stringify({ version: "0.170.0" }));
    if (url.includes("/mistral-vibe/json")) return new Response(JSON.stringify({ info: { version: "3.2.0" } }));
    return new Response("{}", { status: 404 });
  };

  // PATH intentionally omits any system npm directory while keeping /bin:/usr/bin for sh/cat.
  const updates = new HarnessUpdates({
    store,
    bins: { codex: join(prefix, "bin", "codex"), mistral: join(localBin, "vibe") },
    env: { PATH: `${join(prefix, "bin")}:${localBin}:/usr/bin:/bin`, HOME: root, CORA_HARNESS_PREFIX: prefix, CORA_NPM_CLI: fakeNpmCli },
    fetchImpl,
  });

  const codexState = await updates.checkOne("codex", { update: true });
  assert.equal(codexState.state, "current");
  assert.equal(codexState.version, "0.170.0");
  assert.match(readFileSync(npmLog, "utf8"), /install -g --prefix .* @openai\/codex@0\.170\.0/);

  const vibeState = await updates.checkOne("mistral", { update: false });
  assert.equal(vibeState.version, "1.1.3", "legacy vibe version read from dist-info METADATA");
  assert.equal(vibeState.latest, "3.2.0");
  assert.equal(vibeState.method, "installer");
  assert.equal(vibeState.state, "outdated", "marked outdated so auto-update/installer upgrades it");
});

test("resident Muse does not force TBH_CREDENTIAL_BACKEND=file while managed Muse keeps file backend", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cora-muse-env-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(tempHome());
  store.ensureResidentSubscriptions(["muse"]);
  const resident = store.residentSubscription("muse");
  const managed = store.createSubscription({ provider: "muse", label: "Managed Muse" });
  const subs = new Subscriptions({ store });
  assert.equal(subs.environment(resident).TBH_CREDENTIAL_BACKEND, undefined, "resident muse uses native credential store");
  assert.equal(subs.environment(managed).TBH_CREDENTIAL_BACKEND, "file", "managed muse stays isolated in file backend");

  // Also verify runMuse respects residentAuth flag.
  const envOut = join(root, "muse-env.json");
  const fakeMuse = join(root, "muse");
  writeFileSync(fakeMuse, `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({ backend: process.env.TBH_CREDENTIAL_BACKEND || null }));
process.stdout.write(JSON.stringify({ payload_type: "run.terminal.completed", payload: { terminal: "completed", text: "ok" } }) + "\\n");
`, { mode: 0o755 });

  await runMuse({ bin: fakeMuse, model: "muse-wonder-1.0", system: "s", prompt: "hi", mcp: null, toolNames: [], workDir: root, timeoutMs: 5000, authEnv: { PATH: process.env.PATH, HOME: root }, residentAuth: true });
  assert.equal(JSON.parse(readFileSync(envOut, "utf8")).backend, null, "runMuse(residentAuth=true) does not force file backend");

  await runMuse({ bin: fakeMuse, model: "muse-wonder-1.0", system: "s", prompt: "hi", mcp: null, toolNames: [], workDir: root, timeoutMs: 5000, authEnv: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, TBH_CREDENTIAL_BACKEND: "file" }, residentAuth: false });
  assert.equal(JSON.parse(readFileSync(envOut, "utf8")).backend, "file", "runMuse(residentAuth=false) keeps file backend");
});

test("panel UI Modello predefinito exposes account selection, hides fake Server account for Gemini, and auto-selects ready managed account", async () => {
  const saves = [];
  const state = {
    providers: { claude: true, gemini: true, ollama: false },
    models: [
      { id: "claude/claude-sonnet-5-5", provider: "claude", label: "Sonnet 5.5", tools: true },
      { id: "gemini/gemini-4-neon", provider: "gemini", label: "Gemini 4 Neon", tools: true },
    ],
    subscriptions: [
      { id: "sub_res_claude", provider: "claude", label: "Claude", resident: true, status: "disconnected" },
      { id: "sub_111111111111", provider: "claude", label: "Claude", email: "user@example.test", status: "ready" },
      { id: "sub_222222222222", provider: "gemini", label: "Antigravity", email: "agy@example.test", status: "ready" },
    ],
    credentials: [],
    agents: [],
    channels: [],
    transports: { discord: { enabled: true, guilds: [] }, telegram: { enabled: false, chats: [] }, slack: { enabled: false, channels: [] } },
    transport: "discord",
    keys: {},
    currentUser: { id: "u_1", role: "owner" },
    settings: {
      defaultModel: "claude/claude-sonnet-5-5",
      defaultSubscriptionId: "sub_111111111111",
      defaultCredentialId: "",
      useResidentSubscriptions: true,
      decisionModel: "claude/claude-haiku-5-5",
      decisionSubscriptionId: "sub_111111111111",
      decisionBackups: [],
      brainModel: "",
      brainSubscriptionId: "",
      brainBackups: [],
      sshKeys: [],
      sleepHour: 4,
      maxRepliesPerRound: 2,
      historySize: 30,
      conversationIdleMinutes: 30,
      conversationReleaseHours: 24,
      goalMode: false,
      transports: ["discord"],
      transport: "discord",
    },
  };
  const fetch = async (url, { method = "GET", body } = {}) => {
    if (url === "/api/settings" && method === "PUT") {
      const change = JSON.parse(body);
      saves.push(change);
      Object.assign(state.settings, change);
      return { ok: true, status: 200, statusText: "OK", json: async () => structuredClone(state.settings) };
    }
    return { ok: true, status: 200, statusText: "OK", json: async () => ({}) };
  };
  const panel = panelHarness({ fetch, hash: "#/settings/modelli" });
  panel.run(`globalThis.Event = class { constructor(type, init = {}) { this.type = type; this.bubbles = Boolean(init.bubbles); } };
    Node.prototype.removeAttribute = function (key) { delete this.attributes[key]; };
    S.data = ${JSON.stringify(state)};`);
  const row = panel.run(`setRow("Modello predefinito", "", null, { stack: true })`);
  const chainObj = panel.run("settingsChain")(row, {
    keys: { model: "defaultModel", subscription: "defaultSubscriptionId", credential: "defaultCredentialId" },
    allowDefault: false, accounts: true, reserves: 0,
    labels: { place: "Dove gira il modello predefinito", model: "Modello predefinito", account: "Account del modello predefinito" },
  });
  row.append(chainObj.node);
  panel.run("document").body.append(row);

  const all = (node, match) => [...(match(node) ? [node] : []), ...node.children.flatMap((child) => all(child, match))];
  const chain = chainObj.node;
  chain.querySelector(".chain-head").click();

  // Switch harness to Gemini (Antigravity) chip: must auto-pick sub_222222222222 and NOT show "Account del server".
  const geminiChip = all(chain, (n) => n.tagName === "button" && n.attributes.role === "radio" && n.textContent.includes("Antigravity"))[0];
  assert.ok(geminiChip, "Antigravity harness chip is present");
  geminiChip.click();
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));

  assert.equal(saves.at(-1)?.defaultModel, "gemini/gemini-4-neon");
  assert.equal(saves.at(-1)?.defaultSubscriptionId, "sub_222222222222", "auto-selects ready Gemini subscription on defaultModel");
  const accountSelect = all(chain, (n) => n.tagName === "select" && n.getAttribute("aria-label") === "Account del modello predefinito")[0];
  assert.ok(accountSelect, "Modello predefinito has an Account selector for subscription models");
  const optionTexts = accountSelect.querySelectorAll("option").map((o) => o.textContent);
  assert.ok(!optionTexts.some((t) => /Account del server/i.test(t)), "Gemini never shows a fake Account del server option");
  assert.ok(optionTexts.some((t) => /agy@example\.test/.test(t)), "Gemini shows the connected managed account");
});

test("tool-less runGemini avoids duplicating system prompt in cora.md while keeping <istruzioni_di_sistema>", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cora-gemini-voice-"));
  const home = join(root, "sub-home");
  const workDir = join(root, "work");
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 });
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), JSON.stringify({ access_token: "tok" }), { mode: 0o600 });
  const inspected = join(root, "inspected.json");
  const fakeAgy = join(root, "agy");
  writeFileSync(fakeAgy, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
let runCwd = process.cwd();
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return out({ jsonrpc: "2.0", id: msg.id, result: {} });
  if (msg.method === "session/new") {
    if (msg.params?.cwd) runCwd = msg.params.cwd;
    return out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
  }
  if (msg.method === "session/set_model" || msg.method === "session/set_config_option") return out({ jsonrpc: "2.0", id: msg.id, result: {} });
  if (msg.method === "session/prompt") {
    const coraMd = fs.readFileSync(path.join(runCwd, ".agents", "agents", "cora.md"), "utf8");
    fs.writeFileSync(${JSON.stringify(inspected)}, JSON.stringify({ coraMd, prompt: msg.params.prompt[0].text }));
    out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Pronto." } } } });
    out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } } });
  }
});
`, { mode: 0o755 });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const marker = "UNIQUE_VOICE_SYSTEM_BLOCK_12345";
  const authEnv = { PATH: process.env.PATH, HOME: home, ANTIGRAVITY_CREDENTIAL_SCOPE: "cora-test-scope" };
  const res = await runGemini({ bin: fakeAgy, model: "gemini-4-neon", system: marker, prompt: "Ciao", mcp: null, toolNames: [], workDir, timeoutMs: 5000, authEnv });
  assert.equal(res.text, "Pronto.");
  const seen = JSON.parse(readFileSync(inspected, "utf8"));
  assert.ok(!seen.coraMd.includes(marker), "tool-less voice turn does not duplicate system prompt inside cora.md");
  assert.ok(seen.prompt.includes(`<istruzioni_di_sistema>\n${marker}\n</istruzioni_di_sistema>`), "system prompt still reaches the model once inside <istruzioni_di_sistema>");
});
