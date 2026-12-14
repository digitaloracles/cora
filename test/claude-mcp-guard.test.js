import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { modelFailed, rawToolCallLeak } from "../src/brain.js";
import { ToolBridge } from "../src/bridge.js";
import { MCP_SCRIPT, claudeMcpConfig, runClaude } from "../src/cli.js";
import { startCora } from "../src/main.js";
import { Store } from "../src/store.js";
import { CHANNEL, OWNER, fakeCli, fakeDocker, fakeOllama, tempHome } from "./helpers.js";

test("claudeMcpConfig builds Streamable HTTP with env-expanded bearer token by default and stdio on fallback", () => {
  const mcp = { url: "http://127.0.0.1:41234", token: "secret-run-token-xyz" };
  const httpConfig = claudeMcpConfig(mcp, "http");
  assert.equal(httpConfig.mcpServers.cora.type, "http");
  assert.equal(httpConfig.mcpServers.cora.url, "http://127.0.0.1:41234/mcp");
  assert.equal(httpConfig.mcpServers.cora.headers.Authorization, "Bearer ${CORA_BRIDGE_TOKEN}");
  assert.equal(httpConfig.mcpServers.cora.alwaysLoad, true);
  assert.ok(!JSON.stringify(httpConfig).includes("secret-run-token-xyz"), "run token never lands in HTTP mcp-config file");

  const stdioConfig = claudeMcpConfig(mcp, "stdio");
  assert.equal(stdioConfig.mcpServers.cora.command, process.execPath);
  assert.deepEqual(stdioConfig.mcpServers.cora.args, [MCP_SCRIPT]);
  assert.equal(stdioConfig.mcpServers.cora.env.CORA_BRIDGE_URL, mcp.url);
  assert.equal(stdioConfig.mcpServers.cora.env.CORA_BRIDGE_TOKEN, mcp.token);
  assert.equal(stdioConfig.mcpServers.cora.alwaysLoad, true);
});

test("rawToolCallLeak catches leaked <invoke> / <function_calls> markup without false positives on code spans or prose", () => {
  const staktLeak = [
    '<invoke name="say">',
    '<parameter name="text">Ricevuto, la clono e guardo il sistema di generazione immagini.',
    "</parameter>",
    "</invoke>",
    '<invoke name="shell">',
    '<parameter name="command">git clone https://github.com/org/repo.git</parameter>',
    "</invoke>",
    "as",
    '<invoke name="secret_list">',
    "</invoke>",
  ].join("\n");
  assert.equal(rawToolCallLeak(staktLeak), true);
  assert.equal(rawToolCallLeak('<invoke name="secret_list">\n</invoke>'), true);
  assert.equal(rawToolCallLeak('<invoke name="shell"><parameter name="command">ls -la'), true, "truncated invoke with parameter");
  assert.equal(rawToolCallLeak('<antml:function_calls><antml:invoke name="say"><antml:parameter name="text">hi</antml:parameter></antml:invoke></antml:function_calls>'), true);

  assert.equal(rawToolCallLeak('Il bug emette `<invoke name="say"><parameter name="text">ciao</parameter></invoke>` in chat.'), false, "inline code span");
  assert.equal(rawToolCallLeak('Esempio:\n```xml\n<invoke name="shell">\n<parameter name="command">ls</parameter>\n</invoke>\n```\nTutto ok.'), false, "fenced code block");
  assert.equal(rawToolCallLeak('````xml\n<invoke name="say"></invoke>\n````'), false, "4-backtick code block");
  assert.equal(rawToolCallLeak('Quando MCP manca il modello emette il tag <invoke name="say"> come testo.'), false, "unclosed prose mention without parameters");
  assert.equal(rawToolCallLeak("Tutto risolto, PR unita su main."), false);
});

test("modelFailed treats MCP_UNAVAILABLE and RAW_TOOL_CALL_LEAK as fallback-eligible model failures", () => {
  assert.equal(modelFailed(Object.assign(new Error("mcp failed"), { code: "MCP_UNAVAILABLE" })), true);
  assert.equal(modelFailed(Object.assign(new Error("leaked xml"), { code: "RAW_TOOL_CALL_LEAK" })), true);
});

test("runClaude uses Streamable HTTP first, verifies system/init, sets loopback NO_PROXY, and cleans up mcp config", async (t) => {
  const cli = fakeCli();
  const bridge = new ToolBridge();
  await bridge.start();
  const workDir = mkdtempSync(join(tmpdir(), "cora-claude-http-"));
  t.after(async () => {
    await bridge.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  const executed = [];
  const run = bridge.register({
    tools: [{ name: "ping_cora", description: "Ping Cora", parameters: { type: "object", properties: { msg: { type: "string" } } } }],
    execute: async (name, args) => {
      executed.push({ name, args });
      return { text: `pong:${args.msg || ""}` };
    },
  });
  t.after(run.dispose);

  cli.set({ tool: "ping_cora", args: { msg: "ok" }, reply: "Fatto." });
  const result = await runClaude({
    bin: cli.claude,
    model: "claude-sonnet-5-5",
    system: "System prompt",
    prompt: "Chiama ping_cora",
    mcp: run,
    toolNames: ["ping_cora"],
    workDir,
    timeoutMs: 10000,
    authEnv: { ...process.env, CLAUDE_CONFIG_DIR: workDir, NO_PROXY: "internal.local", ENABLE_TOOL_SEARCH: "true", MCP_CONNECTION_NONBLOCKING: "1" },
  });

  assert.equal(result.text, "Fatto. [pong:ok]");
  assert.deepEqual(executed, [{ name: "ping_cora", args: { msg: "ok" } }]);
  const calls = cli.calls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].claudeMcp.type, "http");
  assert.equal(calls[0].claudeMcp.url, `${run.url}/mcp`);
  assert.equal(calls[0].claudeMcp.headers.Authorization, "Bearer ${CORA_BRIDGE_TOKEN}");
  assert.equal(calls[0].claudeMcp.alwaysLoad, true);
  assert.equal(calls[0].env.ENABLE_TOOL_SEARCH, "false");
  assert.equal(calls[0].env.MCP_CONNECTION_NONBLOCKING, "false");
  assert.deepEqual(JSON.parse(calls[0].argv[calls[0].argv.indexOf("--settings") + 1]), {
    disableAllHooks: true,
    env: { ENABLE_TOOL_SEARCH: "false", MCP_CONNECTION_NONBLOCKING: "false" },
  });
  assert.ok(calls[0].noProxy.includes("127.0.0.1") && calls[0].noProxy.includes("localhost") && calls[0].noProxy.includes("internal.local"));
  assert.deepEqual(readdirSync(workDir).filter((name) => name.startsWith("mcp-")), []);
});

test("runClaude aborts early on failed/pending HTTP system/init and recovers over stdio fallback", async (t) => {
  const cli = fakeCli();
  const bridge = new ToolBridge();
  await bridge.start();
  const workDir = mkdtempSync(join(tmpdir(), "cora-claude-fallback-"));
  t.after(async () => {
    await bridge.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  const run = bridge.register({
    tools: [{ name: "ping_cora", description: "Ping Cora", parameters: { type: "object", properties: {} } }],
    execute: async () => ({ text: "stdio-ok" }),
  });
  t.after(run.dispose);

  const notes = [];
  cli.set({
    runs: [
      { mcpStatus: "failed", initTools: [], hangAfterInit: 8000, reply: '<invoke name="ping_cora"></invoke>' },
      { mcpStatus: "connected", tool: "ping_cora", args: {}, reply: "Recuperato." },
    ],
  });

  const started = Date.now();
  const result = await runClaude({
    bin: cli.claude,
    model: "claude-sonnet-5-5",
    system: "System prompt",
    prompt: "Chiama ping_cora",
    mcp: run,
    toolNames: ["ping_cora"],
    workDir,
    timeoutMs: 15000,
    onStep: (step) => { if (step.type === "note") notes.push(step.text); },
    authEnv: { ...process.env, CLAUDE_CONFIG_DIR: workDir },
  });

  const elapsed = Date.now() - started;
  assert.ok(elapsed < 4000, `expected early abort before 8s hang, took ${elapsed}ms`);
  assert.equal(result.text, "Recuperato. [stdio-ok]");
  const calls = cli.calls();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].claudeMcp.type, "http");
  assert.equal(calls[1].claudeMcp.command, process.execPath);
  assert.deepEqual(calls[1].claudeMcp.args, [MCP_SCRIPT]);
  assert.ok(notes.some((text) => /not connected.*http.*retrying over stdio/i.test(text)), `missing retry note: ${notes.join(" | ")}`);
});

test("runClaude rejects with MCP_UNAVAILABLE when MCP never attaches tools (pending / failed / tools: [] / missing init)", async (t) => {
  const cli = fakeCli();
  const bridge = new ToolBridge();
  await bridge.start();
  const workDir = mkdtempSync(join(tmpdir(), "cora-claude-fail-"));
  t.after(async () => {
    await bridge.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  const run = bridge.register({
    tools: [{ name: "say", description: "Say", parameters: { type: "object", properties: {} } }],
    execute: async () => ({ text: "ok" }),
  });
  t.after(run.dispose);

  for (const scenario of [
    { label: "pending", control: { mcpStatus: "pending", initTools: [], reply: '<invoke name="say"></invoke>' }, match: /not connected \(status: pending\)/ },
    { label: "empty-tools", control: { mcpStatus: "connected", initTools: [], reply: '<invoke name="say"></invoke>' }, match: /exposed 0 tools/ },
    { label: "missing-server", control: { initMcpServers: [], initTools: [], reply: "done?" }, match: /missing from system\/init/ },
    { label: "missing-init", control: { omitInit: true, reply: "done?" }, match: /missing system\/init MCP handshake/ },
  ]) {
    cli.set(scenario.control);
    await assert.rejects(
      runClaude({
        bin: cli.claude,
        model: "claude-sonnet-5-5",
        system: "System",
        prompt: "Test",
        mcp: run,
        toolNames: ["say"],
        workDir,
        timeoutMs: 10000,
        authEnv: { ...process.env, CLAUDE_CONFIG_DIR: workDir },
      }),
      (error) => error.code === "MCP_UNAVAILABLE" && scenario.match.test(error.message),
      scenario.label,
    );
  }
});

test("runClaude preserves real CLI auth errors and works without MCP when toolNames is empty", async (t) => {
  const cli = fakeCli();
  const bridge = new ToolBridge();
  await bridge.start();
  const workDir = mkdtempSync(join(tmpdir(), "cora-claude-auth-"));
  t.after(async () => {
    await bridge.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  const run = bridge.register({ tools: [{ name: "say", description: "Say", parameters: { type: "object", properties: {} } }], execute: async () => ({ text: "ok" }) });
  t.after(run.dispose);

  cli.set({ claudeError: "Not logged in · Please run /login" });
  await assert.rejects(
    runClaude({ bin: cli.claude, model: "claude-sonnet-5-5", system: "System", prompt: "Hi", mcp: run, toolNames: ["say"], workDir, timeoutMs: 10000, authEnv: { ...process.env, CLAUDE_CONFIG_DIR: workDir } }),
    /Not logged in/,
  );

  cli.set({ reply: "Solo testo." });
  const plain = await runClaude({ bin: cli.claude, model: "claude-sonnet-5-5", system: "System", prompt: "Hi", mcp: null, toolNames: [], workDir, timeoutMs: 10000, authEnv: { ...process.env, CLAUDE_CONFIG_DIR: workDir } });
  assert.equal(plain.text, "Solo testo.");
});

test("Brain blocks raw <invoke> leaks, retries once cleanly, and falls back to backup on persistent leak or MCP_UNAVAILABLE", async (t) => {
  const cli = fakeCli();
  const ollama = await fakeOllama(async (body) => {
    const system = String(body.messages[0]?.content || "");
    if (!/^Sei Stakt\./.test(system)) return { content: /^Giudichi/.test(system) ? JSON.stringify({ met: true, reason: "" }) : "NESSUNO" };
    return { content: "Risposta dalla riserva: MCP ok." };
  });
  const home = tempHome();
  const seed = new Store(home);
  seed.updateSettings({ ownerIds: [OWNER], brainBackups: [{ model: "ollama/backup-model" }], decisionBackups: [{ model: "ollama/test-model" }] });
  seed.close();

  const app = startCora({
    home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-claude-mcp",
    discordToken: "", telegramToken: "", ollamaUrl: ollama.url, ollamaKey: "test-ollama-key", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: cli.claude, codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse", botTokenFor: () => "",
    docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(async () => {
    await app.stop();
    await ollama.close();
  });

  const sub = app.store.createSubscription({ provider: "claude", label: "Claude Test" });
  app.store.updateSubscription(sub.id, { status: "ready" });
  const agent = app.store.createAgent({ name: "Stakt", model: "claude/claude-sonnet-5-5", subscriptionId: sub.id, tools: false });
  const channel = { id: CHANNEL, name: "general", guildName: "test", platform: "web" };
  const leaked = '<invoke name="say">\n<parameter name="text">Clono la repo.</parameter>\n</invoke>\n<invoke name="secret_list">\n</invoke>';

  // Case A: leaks once, then recovers on Cora's rewrite prompt without re-injecting the raw XML.
  cli.set({
    from: 0,
    runs: [
      { reply: leaked },
      { reply: "Controllo la repository adesso." },
    ],
  });
  const recovered = await app.brain.loop({ agent, mode: "direct", channel, user: "La repository è https://github.com/org/repo.git", computer: false, maxSteps: 4, deadline: Date.now() + 120000 });
  assert.equal(recovered.text, "Controllo la repository adesso.");
  const callsAfterA = cli.calls().filter((item) => item.flavor === "claude");
  assert.equal(callsAfterA.length, 2);
  assert.doesNotMatch(callsAfterA[1].stdin, /<invoke name="say">/, "raw leaked XML is not re-injected into retry prompt");

  // Case B: persistent <invoke> leak never publishes as done; primary trace fails as error and backup answers.
  cli.set({ reply: leaked });
  const fallbackLeak = await app.brain.loop({ agent, mode: "direct", channel, user: "Clona https://github.com/org/repo.git", computer: false, maxSteps: 4, deadline: Date.now() + 120000 });
  assert.equal(fallbackLeak.text, "Risposta dalla riserva: MCP ok.");
  assert.doesNotMatch(fallbackLeak.text, /<invoke\b/);

  // Case C: MCP fails on both http and stdio; primary fails with MCP_UNAVAILABLE (error trace, never done) and backup answers.
  cli.set({ mcpStatus: "failed", initTools: [], reply: leaked });
  const fallbackMcp = await app.brain.loop({ agent, mode: "direct", channel, user: "Apri https://github.com/org/repo.git", computer: false, maxSteps: 4, deadline: Date.now() + 120000 });
  assert.equal(fallbackMcp.text, "Risposta dalla riserva: MCP ok.");

  const traces = app.store.traces(agent.id, 10);
  const errored = traces.filter((item) => item.status === "error");
  assert.ok(errored.length >= 2, `expected error traces for persistent leak and MCP failure, got ${JSON.stringify(traces.map((x) => ({ status: x.status, error: x.error })))}`);
  assert.ok(errored.some((item) => /raw tool-call XML/i.test(item.error || "")));
  assert.ok(errored.some((item) => /MCP server "cora" not connected/i.test(item.error || "")));
});

test("ToolBridge swallows client-aborted POST /mcp requests without unhandled rejections", async (t) => {
  const bridge = new ToolBridge();
  await bridge.start();
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  t.after(async () => {
    process.off("unhandledRejection", onUnhandled);
    await bridge.stop();
  });
  const run = bridge.register({
    tools: [{ name: "say", description: "Say", parameters: { type: "object", properties: {} } }],
    execute: async () => ({ text: "ok" }),
  });
  t.after(run.dispose);
  await new Promise((resolve) => {
    const req = http.request(`${run.url}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${run.token}`, "Content-Type": "application/json", "Content-Length": "1000" },
    });
    req.on("error", () => resolve());
    req.write("{\"jsonrpc\":\"2.0\"");
    setTimeout(() => req.destroy(), 20);
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(unhandled, []);
});
