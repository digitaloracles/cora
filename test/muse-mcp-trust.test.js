import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ToolBridge } from "../src/bridge.js";
import { MCP_SCRIPT, runMuse } from "../src/cli.js";
import { fakeCli } from "./helpers.js";

test("runMuse passes --trust-workspace with mcpServers.cora so MCP starts in an isolated workDir", async (t) => {
  const cli = fakeCli();
  const bridge = new ToolBridge();
  await bridge.start();
  const workDir = mkdtempSync(join(tmpdir(), "cora-muse-trust-"));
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
  const result = await runMuse({
    bin: cli.muse,
    model: "muse-wonder-1.0",
    system: "System prompt",
    prompt: "Chiama ping_cora",
    mcp: run,
    toolNames: ["ping_cora"],
    workDir,
    timeoutMs: 10000,
    authEnv: { PATH: process.env.PATH, HOME: workDir, XDG_CONFIG_HOME: workDir },
  });

  assert.equal(result.text, "Fatto. [pong:ok]");
  assert.deepEqual(executed, [{ name: "ping_cora", args: { msg: "ok" } }]);
  const call = cli.calls().find((item) => item.flavor === "muse");
  assert.ok(call, "expected a muse invocation");
  assert.equal(call.argv[0], "exec");
  assert.ok(call.argv.includes("--trust-workspace"), "must trust isolated workDir so Muse starts mcpServers.cora");
  const mcpArg = call.argv.find((arg) => arg.startsWith("mcpServers.cora="));
  assert.ok(mcpArg, "expected -c mcpServers.cora= argument");
  assert.match(mcpArg, /"CORA_BRIDGE_TOKEN":"\$\{CORA_BRIDGE_TOKEN\}"/, "bridge token stays in env");
  assert.deepEqual(call.tools, ["ping_cora"]);
});

test("runMuse omits --trust-workspace and mcpServers.cora when tools are disabled", async (t) => {
  const cli = fakeCli();
  const workDir = mkdtempSync(join(tmpdir(), "cora-muse-notools-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  cli.set({ reply: "Solo testo." });
  const noMcp = await runMuse({
    bin: cli.muse,
    model: "muse-spark-1.3",
    system: "System prompt",
    prompt: "Rispondi",
    mcp: null,
    toolNames: [],
    workDir,
    timeoutMs: 10000,
    authEnv: { PATH: process.env.PATH, HOME: workDir, XDG_CONFIG_HOME: workDir },
  });
  assert.equal(noMcp.text, "Solo testo.");

  cli.set({ reply: "Senza nomi." });
  const emptyNames = await runMuse({
    bin: cli.muse,
    model: "muse-spark-1.3",
    system: "System prompt",
    prompt: "Rispondi",
    mcp: { url: "http://127.0.0.1:9999", token: "unused" },
    toolNames: [],
    workDir,
    timeoutMs: 10000,
    authEnv: { PATH: process.env.PATH, HOME: workDir, XDG_CONFIG_HOME: workDir },
  });
  assert.equal(emptyNames.text, "Senza nomi.");

  const calls = cli.calls().filter((item) => item.flavor === "muse");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.argv.includes("--trust-workspace"), false, "no --trust-workspace without MCP tools");
    assert.equal(call.argv.some((arg) => arg.startsWith("mcpServers.cora=")), false, "no mcpServers.cora without MCP tools");
  }
});

test("fakeCli muse skips MCP without --trust-workspace, matching real Muse Code", async (t) => {
  const cli = fakeCli();
  const bridge = new ToolBridge();
  await bridge.start();
  const workDir = mkdtempSync(join(tmpdir(), "cora-muse-untrusted-"));
  t.after(async () => {
    await bridge.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  const executed = [];
  const run = bridge.register({
    tools: [{ name: "ping_cora", description: "Ping Cora", parameters: { type: "object", properties: {} } }],
    execute: async (name) => {
      executed.push(name);
      return { text: "pong" };
    },
  });
  t.after(run.dispose);

  cli.set({ tool: "ping_cora", args: {}, reply: "No tools." });
  const server = { command: process.execPath, args: [MCP_SCRIPT], env: { CORA_BRIDGE_URL: "${CORA_BRIDGE_URL}", CORA_BRIDGE_TOKEN: "${CORA_BRIDGE_TOKEN}" } };
  execFileSync(cli.muse, ["exec", "-c", `mcpServers.cora=${JSON.stringify(server)}`], {
    cwd: workDir,
    env: { ...process.env, CORA_BRIDGE_URL: run.url, CORA_BRIDGE_TOKEN: run.token },
  });

  assert.deepEqual(executed, [], "untrusted workspace must not launch MCP tools");
  const call = cli.calls().find((item) => item.flavor === "muse");
  assert.equal(call.tools, null);
});
