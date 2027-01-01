import { spawn } from "node:child_process";
import { noteChildPid } from "./thread-sessions.js";
import { processesWithEnv, stopProcesses } from "./process-scan.js";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { connectorForTool } from "./connectors/index.js";
import { geminiCoraCall, geminiHooks, geminiMediaRead, geminiSettings, syncGeminiAuthIn, syncGeminiAuthOut } from "./gemini-profile.js";
import { mistralCheckKey, mistralKey } from "./mistral-auth.js";
import { removeTree } from "./remove-tree.js";
import { codexCredentialStore } from "./harnesses.js";
import { deepSeekUsage, emptyMeter, mergeMeter } from "./usage.js";
import { extractCostUsd } from "./llm-telemetry.js";

export const MCP_SCRIPT = fileURLToPath(new URL("./mcp-server.js", import.meta.url));
const SECRET_ENV = ["DISCORD_BOT_TOKEN", "TELEGRAM_BOT_TOKEN", "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "OLLAMA_API_KEY", "ORCAROUTER_API_KEY", "TYPESAFE_API_KEY", "SONIOX_API_KEY", "FISH_AUDIO_API_KEY", "LOCAL_VOICE_API_KEY", "DEEPSEEK_API_KEY", "MARTLLM_API_KEY", "MISTRAL_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "CORA_ADMIN_PASSWORD", "CORA_SESSION_KEY", "CORA_VAULT_KEY", "CORA_MAIL_REGISTRATION_TOKEN", "VAPID_KEY", "BRAIN_DATABASE_URL", "CORA_BRAIN_DATABASE_URL", "CORO_BRAIN_DATABASE_URL"];
const CODEX_CORA_INSTRUCTIONS = [
  "You are running inside Cora. Codex's read-only sandbox protects the local CLI host; its native shell, filesystem editing and browser tools are disabled.",
  "The mcp__cora tools are provided by Cora separately. When available, mcp__cora.shell executes on the agent's own Linux desktop, where files can be written and authorized remote connectors can be called. The local host sandbox does not make those connectors read-only.",
  "Use only the tools exposed for this turn. Follow the owner's actual request or scheduled task, including any read-only limit, recipient, account and confirmation requirements. Tool availability alone is not authorization for unrelated writes.",
  "For an already authorized action, inspect the connector's actual schema and results. Do not invent a missing write permission from the CLI sandbox. Respect real permission denials and report their evidence; never bypass them or change the host sandbox.",
].join("\n");
const CODEX_DISABLED_FEATURES = [
  "shell_tool", "unified_exec", "apps", "browser_use", "browser_use_external", "computer_use",
  "tool_suggest", "view_image", "memories", "sleep_tool", "multi_agent",
];

/** Cora's environment without its secrets: what an agent's CLI starts with. */
export function childEnv() {
  const env = { ...process.env };
  // OTEL_* is Cora's own exporter (its headers may hold a collector key): the CLIs never inherit it.
  for (const name of Object.keys(env)) if (SECRET_ENV.includes(name) || /^COR[AO]_(BOT|TG_BOT|SK_BOT|SK_APP|GH_KEY|MAIL_ACCOUNT|GOOGLE|KNOWLEDGE)_/.test(name) || name.startsWith("OTEL_")) delete env[name];
  return env;
}

const CUSTOM_STRIP_ENV = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"];

/** Environment for custom-endpoint CLI turns: prevents ambient OpenAI/Anthropic host variables from overriding Cora's loopback proxy. */
export function customChildEnv() {
  const env = childEnv();
  for (const name of CUSTOM_STRIP_ENV) delete env[name];
  return env;
}

function run(bin, args, { input, cwd, timeoutMs, onLine, env = {}, authEnv, signal, interactive }) {
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    const tracked = Boolean(noteChildPid.getStore());
    const child = spawn(bin, args, { cwd, env: { ...(authEnv || childEnv()), ...env }, stdio: ["pipe", "pipe", "pipe"], detached: tracked });
    if (tracked) noteChildPid.getStore()(child.pid);
    const stdout = [];
    const stderr = [];
    let partial = "";
    const io = {
      write(message) { if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`); },
      close() { child.stdin.end(); },
    };
    const lines = (chunk, end = false) => {
      if (!onLine) return;
      partial += chunk;
      const parts = partial.split("\n");
      partial = end ? "" : parts.pop();
      for (const line of parts) {
        if (!line.trim()) continue;
        try { onLine(line, io); } catch {}
      }
    };
    let timedOut = false;
    let killTimer;
    const terminate = () => {
      if (tracked) {
        try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
      } else child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (tracked) {
          try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
        } else child.kill("SIGKILL");
      }, 5000);
      killTimer.unref();
    };
    signal?.addEventListener("abort", terminate, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout.push(chunk);
      lines(String(chunk));
    });
    child.stderr.on("data", (chunk) => { if (stderr.length < 200) stderr.push(chunk); });
    child.on("error", (error) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", terminate);
      resolve({ code: -1, stdout: "", stderr: error.message, timedOut });
    });
    child.on("close", (code, exitSignal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", terminate);
      lines("", true);
      resolve({ code, signal: exitSignal, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), timedOut });
    });
    child.stdin.on("error", () => {});
    if (interactive) interactive(io);
    else child.stdin.end(input);
  });
}

function cliFailure(message, out) {
  return Object.assign(new Error(message), { code: "HARNESS_FAILURE", exitCode: out.code, signal: out.signal || "", timedOut: out.timedOut });
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

/**
 * Text the model writes between tool calls is part of its reasoning; the last
 * text is the answer itself. Hold each text until something follows it.
 */
function textSteps(onStep) {
  let pending = "";
  return {
    text(value) {
      if (pending) onStep?.({ type: "text", text: pending });
      pending = value;
    },
    flush() {
      if (pending) onStep?.({ type: "text", text: pending });
      pending = "";
    },
    finish(answer) {
      if (pending && pending.trim() !== String(answer || "").trim()) onStep?.({ type: "text", text: pending });
      pending = "";
    },
  };
}

/** Antigravity drops the largest MCP tools past about 63 KB of schemas: stay under it. */
const GEMINI_TOOLS_BUDGET = 60000;

// Antigravity's thought_level values; which of them a model has, its catalog says (Cora clamps before the run).
const GEMINI_THOUGHT_LEVELS = new Set(["low", "medium", "high", "xhigh"]);

/**
 * Antigravity over ACP: the only mode that streams its thoughts. Each run gets its own
 * --gemini-dir, so the Cora MCP server and the permissions belong to this run alone.
 */
export async function runGemini({ bin, model, system, prompt, mcp, toolNames, workDir, timeoutMs, onStep, effort = "", authEnv, signal }) {
  if (!authEnv?.HOME || !authEnv.ANTIGRAVITY_CREDENTIAL_SCOPE) throw new Error("subscription da collegare");
  const directory = join(workDir, `gemini-${randomBytes(6).toString("hex")}`);
  const agents = join(directory, ".agents", "agents");
  const geminiDir = join(directory, ".gemini");
  for (const dir of [agents, join(geminiDir, "config"), join(geminiDir, "antigravity-cli")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const authSnapshot = syncGeminiAuthIn(authEnv.HOME, geminiDir);
  const tools = mcp && toolNames.length ? toolNames : [];
  // An image from a Cora tool reaches the model only as a file there, opened with read_file.
  const brain = tools.length ? join(geminiDir, "antigravity-cli", "brain") : "";
  const agentBody = tools.length ? system : "Follow the instructions in <istruzioni_di_sistema> inside the prompt. Reply directly without tools.";
  writeFileSync(join(agents, "cora.md"), `---\nname: cora\ndescription: Cora agent with Cora MCP tools only\nmainAgent: true\nsubagent: false\ntools: [${brain ? "read_file" : ""}]\ncommandExecutionPolicy: off\n---\n${agentBody}\n`, { mode: 0o600 });
  if (brain) writeFileSync(join(directory, ".agents", "hooks.json"), JSON.stringify(geminiHooks(brain)), { mode: 0o600 });
  writeFileSync(join(geminiDir, "config", "mcp_config.json"), JSON.stringify({ mcpServers: tools.length ? {
    cora: { command: process.execPath, args: [MCP_SCRIPT], env: { CORA_BRIDGE_URL: mcp.url, CORA_BRIDGE_TOKEN: mcp.token, CORA_TOOLS_BUDGET: String(GEMINI_TOOLS_BUDGET),
      CORA_TOOLS_CORE: tools.filter((name) => !connectorForTool(name)).join(",") }, enabledTools: tools,
      tools: Object.fromEntries(tools.map((name) => [name, { eager: true }])) },
  } : {} }), { mode: 0o600 });
  writeFileSync(join(geminiDir, "antigravity-cli", "settings.json"), JSON.stringify(geminiSettings(tools)), { mode: 0o600 });
  const args = ["acp", "--agent", "cora", "--disable-telemetry", "--gemini-dir", geminiDir];
  const text = `<istruzioni_di_sistema>\n${system}\n</istruzioni_di_sistema>\n\n${prompt}`;
  const texts = textSteps(onStep);
  const pending = new Map();
  const approved = new Set();
  let nextId = 0;
  let fragment = "";
  let thought = "";
  let result = null;
  let failure = "";
  const flushThought = () => {
    if (thought.trim()) onStep?.({ type: "thinking", text: thought.trim() });
    thought = "";
  };
  const request = (io, method, params, then) => {
    nextId += 1;
    pending.set(nextId, then);
    io.write({ jsonrpc: "2.0", id: nextId, method, params });
  };
  const fail = (io, error) => {
    failure = String(error?.message || error || "");
    io.close();
  };
  const start = (io) => request(io, "initialize", { protocolVersion: 1, clientCapabilities: {} }, (error) => {
    if (error) return fail(io, error);
    request(io, "session/new", { cwd: directory, mcpServers: [] }, (error, session) => {
      if (error) return fail(io, error);
      const sessionId = session.sessionId;
      const ask = () => request(io, "session/prompt", { sessionId, prompt: [{ type: "text", text }] }, (error, done) => {
        if (error) return fail(io, error);
        result = done || {};
        io.close();
      });
      request(io, "session/set_model", { sessionId, modelId: model }, (error) => {
        if (error) return fail(io, error);
        if (!GEMINI_THOUGHT_LEVELS.has(effort)) return ask();
        request(io, "session/set_config_option", { sessionId, configId: "thought_level", value: effort }, () => ask());
      });
    });
  });
  const onLine = (line, io) => {
    const message = JSON.parse(line);
    if (message.method === "session/update") {
      const update = message.params?.update || {};
      // A read Cora did not allow means Antigravity skipped the hook: the run stops there.
      if (update.status === "completed" && (update.kind === "read" || update.name === "read_file") && !approved.has(update.toolCallId)) {
        fail(io, new Error("Antigravity ha letto un file senza chiedere a Cora"));
        return;
      }
      const chunk = String(update.content?.text || "");
      if (update.sessionUpdate === "agent_thought_chunk") thought += chunk;
      else if (update.sessionUpdate === "agent_message_chunk") {
        flushThought();
        fragment += chunk;
      } else if (update.sessionUpdate === "tool_call") {
        flushThought();
        if (fragment) { texts.text(fragment); fragment = ""; }
        texts.flush();
      }
      return;
    }
    if (message.method === "session/request_permission") {
      const call = message.params?.toolCall || {};
      const ours = geminiCoraCall(call) || geminiMediaRead(call, brain);
      if (ours) approved.add(call.toolCallId);
      const options = message.params?.options || [];
      const option = options.find((item) => String(item.kind).startsWith(ours ? "allow_once" : "reject")) || options.find((item) => String(item.kind).startsWith(ours ? "allow" : "reject"));
      io.write({ jsonrpc: "2.0", id: message.id, result: { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } } });
      return;
    }
    if (message.method && message.id !== undefined) {
      io.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not supported by Cora" } });
      return;
    }
    const then = pending.get(message.id);
    if (!then) return;
    pending.delete(message.id);
    then(message.error || null, message.result);
  };
  try {
    const out = await run(bin, args, { cwd: directory, timeoutMs, onLine, authEnv, signal, interactive: start });
    signal?.throwIfAborted();
    if (out.timedOut) throw cliFailure(`gemini: no answer within ${Math.round(timeoutMs / 1000)}s`, out);
    flushThought();
    const answer = fragment.trim();
    const warning = /^\u26a0\ufe0f?\s*/.test(answer) ? answer.replace(/^\u26a0\ufe0f?\s*/, "") : "";
    const problem = failure || warning;
    if (!result || problem || !["end_turn", "max_tokens"].includes(result.stopReason)) {
      if (/authentication required|authentication failed|not signed in|not logged in/i.test(`${problem} ${out.stderr}`)) throw new Error("gemini: not signed in, collega la subscription");
      const error = new Error(`gemini: ${String(problem || "Antigravity non ha completato la richiesta").slice(0, 240)}`);
      if (/individual quota reached|usage limit reached/i.test(problem)) Object.assign(error, { code: "GEMINI_QUOTA_EXHAUSTED", model });
      throw error;
    }
    texts.finish(answer);
    const usage = result.usage || {};
    return { text: answer, usage: {
      in: (Number(usage.inputTokens) || 0) + (Number(usage.cachedReadTokens) || 0),
      out: Number(usage.outputTokens) || 0,
    }, telemetry: {
      cacheRead: Number(usage.cachedReadTokens) || 0,
      reasoningTokens: Number(usage.thoughtTokens || usage.reasoningTokens) || 0,
    } };
  } finally {
    try { syncGeminiAuthOut(authEnv.HOME, geminiDir, authSnapshot); } finally { rmSync(directory, { recursive: true, force: true }); }
  }
}

/** Qwen Code's own tools, every one off: an agent works with Cora's tools only. */
const QWEN_BUILTIN_TOOLS = [
  "exec", "edit", "write_file", "read_file", "zoom_image", "grep_search", "glob", "run_shell_command", "todo_write",
  "save_memory", "manage_memory", "search_memory", "agent", "skill", "exit_plan_mode", "enter_plan_mode", "web_fetch",
  "web_search", "image_gen", "list_directory", "lsp", "ask_user_question", "cron_create", "cron_list", "cron_delete",
  "autofix_pr", "loop_wakeup", "create_sub_session", "list_agents", "task_stop", "task_create", "task_update", "task_list",
  "team_create", "team_delete", "team_plan_approval", "request_shutdown", "send_message", "monitor", "notebook_edit",
  "tool_call", "tool_search", "read_mcp_resource", "advisor", "enter_worktree", "exit_worktree", "workflow", "artifact",
  "record_artifact", "record_source", "report_findings", "get_goal", "update_goal", "propose_goal", "display_image",
  "omni_downsample_image", "omni_downscale_video", "omni_downsample_audio", "omni_extract_keyframes", "omni_extract_audio",
  "omni_clip_video", "omni_convert_image", "omni_transcribe_audio", "omni_clip_image", "omni_clip_audio", "omni_caption_image",
  "omni_caption_audio", "omni_ocr_image", "omni_understand_video_segments", "omni_recall_media_memory",
];

/** The levels a Qwen Code session takes in its reasoning_effort option; Cora's "off" is its "none". */
const QWEN_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

/**
 * The settings of one Qwen Code run, given as the system settings, which win over the
 * account's: Cora's MCP server with every tool declared up front (no tool search), the CLI's
 * own tools, memory, skills and telemetry off.
 */
export function qwenSettings({ mcp = null, toolNames = [], customEndpoint = null } = {}) {
  const tools = Boolean(mcp && toolNames.length);
  const custom = customEndpoint ? (() => {
    const proto = customEndpoint.protocol === "anthropic" ? "anthropic" : "openai";
    const baseUrl = proto === "anthropic" ? String(customEndpoint.baseUrl).replace(/\/v1\/?$/, "") : `${String(customEndpoint.baseUrl).replace(/\/+$/, "")}/v1`;
    return {
      security: { auth: { selectedType: proto } },
      model: { name: customEndpoint.model, baseUrl },
      modelProviders: {
        [proto]: [{
          id: customEndpoint.model,
          name: customEndpoint.model,
          baseUrl,
          envKey: "CORA_CUSTOM_KEY",
          ...(customEndpoint.context > 0 ? { contextWindowSize: customEndpoint.context } : {}),
        }],
      },
    };
  })() : {};
  return {
    general: { enableAutoUpdate: false, chatRecording: false },
    privacy: { usageStatisticsEnabled: false },
    telemetry: { enabled: false },
    memory: { enableAutoSkill: false },
    tools: { disabled: QWEN_BUILTIN_TOOLS, toolSearch: { enabled: false } },
    ...custom,
    mcpServers: tools ? {
      cora: { command: process.execPath, args: [MCP_SCRIPT], env: { CORA_BRIDGE_URL: mcp.url, CORA_BRIDGE_TOKEN: mcp.token }, includeTools: toolNames, trust: true, alwaysLoadTools: true },
    } : {},
    mcp: { allowed: ["cora"] },
  };
}

/** Qwen's API refuses a request that declares more than 128 tools, with only "Internal error" to show for it. */
export const QWEN_MAX_TOOLS = 128;

/**
 * The tools a Qwen turn declares: all of them when they fit, otherwise Cora's own first and then
 * the connectors' in their order, up to the cap; `left` are the ones that did not fit.
 */
export function qwenTools(toolNames = [], max = QWEN_MAX_TOOLS) {
  const names = [...new Set(toolNames)];
  if (names.length <= max) return { names, left: [] };
  const core = names.filter((name) => !connectorForTool(name));
  const keep = new Set([...core.slice(0, max), ...names.filter((name) => connectorForTool(name)).slice(0, Math.max(0, max - core.length))]);
  return { names: names.filter((name) => keep.has(name)), left: names.filter((name) => !keep.has(name)) };
}

/** A session's option values, flat: the model ids and the reasoning levels it offers. */
const optionValues = (option) => (option?.options || []).flatMap((choice) => ("value" in choice ? [choice.value] : (choice.options || []).map((nested) => nested.value)));

/** The session's value for a model id: Qwen Code names each one with its route, `qwen4-max(qwen-subscription)`. */
export function qwenModelValue(option, model) {
  const values = optionValues(option);
  return values.find((value) => value === model) || values.find((value) => String(value).replace(/\([^()]*\)$/, "") === model) || "";
}

/**
 * The plan and the reset Qwen Code reports when a turn is refused because the subscription's
 * credits are used up (HTTP 402 insufficient_quota, passed on in the ACP error's data).
 */
export function qwenQuotaOf(value) {
  if (!value || typeof value !== "object" || value.type !== "subscription_quota") return null;
  const resetAt = Number.isInteger(value.resetAt) && value.resetAt > 0 && value.resetAt < 8.64e12 ? value.resetAt : null;
  return { memberType: typeof value.memberType === "string" ? value.memberType.slice(0, 40) : "", resetsAt: resetAt ? new Date(resetAt * 1000).toISOString() : null };
}

/**
 * Qwen Code over ACP, the way its IDEs drive it: the session says which models and which
 * reasoning levels it has, and the turn streams its thoughts. Each run has a folder of its
 * own with Cora's system prompt (QWEN_SYSTEM_MD) and settings; the account's home stays the
 * login's, and an empty HOME keeps the owner's ~/.agents and ~/.qwen out.
 */
export async function runQwen({ bin, model, system, prompt, mcp, toolNames, workDir, timeoutMs, onStep, effort = "", authEnv, residentAuth = false, customEndpoint = null, signal }) {
  if (!customEndpoint && (!authEnv || (!authEnv.QWEN_HOME && !residentAuth))) throw new Error("subscription da collegare");
  const directory = join(workDir, `qwen-${randomBytes(6).toString("hex")}`);
  const home = join(directory, "home");
  const qwenHome = customEndpoint ? join(directory, "qwen-home") : "";
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (qwenHome) mkdirSync(qwenHome, { recursive: true, mode: 0o700 });
  const systemFile = join(directory, "system.md");
  const settingsFile = join(directory, "settings.json");
  const tools = qwenTools(mcp ? toolNames : []);
  const missing = tools.left.length ? `\n\n## Strumenti non disponibili in questo turno\nQwen accetta al massimo ${QWEN_MAX_TOOLS} strumenti per richiesta: in questo turno non hai ${tools.left.join(", ")}. Se ti servono, dillo a chi te lo chiede.` : "";
  writeFileSync(systemFile, `${system}${missing}`, { mode: 0o600 });
  writeFileSync(settingsFile, JSON.stringify(qwenSettings({ mcp, toolNames: tools.names, customEndpoint })), { mode: 0o600 });
  const env = {
    HOME: home,
    ...(customEndpoint ? { QWEN_HOME: qwenHome, CORA_CUSTOM_KEY: customEndpoint.apiKey } : authEnv.QWEN_HOME ? {} : { QWEN_HOME: join(homedir(), ".qwen") }),
    QWEN_SYSTEM_MD: systemFile, QWEN_CODE_SYSTEM_SETTINGS_PATH: settingsFile,
  };
  const level = effort === "off" ? "none" : effort;
  const texts = textSteps(onStep);
  const pending = new Map();
  let nextId = 0;
  let fragment = "";
  let thought = "";
  let result = null;
  let failure = "";
  let quota = null;
  const flushThought = () => {
    if (thought.trim()) onStep?.({ type: "thinking", text: thought.trim() });
    thought = "";
  };
  const request = (io, method, params, then) => {
    nextId += 1;
    pending.set(nextId, then);
    io.write({ jsonrpc: "2.0", id: nextId, method, params });
  };
  const fail = (io, error) => {
    // A failed request reaches ACP as "Internal error", with the API's own words in data.details.
    const details = typeof error?.data?.details === "string" ? error.data.details.trim() : "";
    failure = [String(error?.message || error || ""), details && !String(error?.message || "").includes(details) ? details : ""].filter(Boolean).join(": ");
    quota = qwenQuotaOf(error?.data?.subscriptionQuota) || quota;
    io.close();
  };
  const start = (io) => request(io, "initialize", { protocolVersion: 1, clientCapabilities: {} }, (error) => {
    if (error) return fail(io, error);
    request(io, "session/new", { cwd: directory, mcpServers: [] }, (error, session) => {
      if (error) return fail(io, error);
      const sessionId = session.sessionId;
      const ask = () => request(io, "session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }, (error, done) => {
        if (error) return fail(io, error);
        result = done || {};
        io.close();
      });
      const reason = (options) => {
        const option = (options || []).find((item) => item.id === "reasoning_effort");
        if (!QWEN_EFFORTS.has(level) || !optionValues(option).includes(level)) return ask();
        request(io, "session/set_config_option", { sessionId, configId: "reasoning_effort", value: level }, (error) => (error ? fail(io, error) : ask()));
      };
      const modelOption = (session.configOptions || []).find((item) => item.id === "model");
      if (customEndpoint && !modelOption) return reason(session.configOptions);
      const targetModel = customEndpoint ? customEndpoint.model : model;
      const value = qwenModelValue(modelOption, targetModel);
      if (!value) return fail(io, new Error(`model ${targetModel} is not offered by this ${customEndpoint ? "endpoint" : "account"}`));
      if (value === modelOption.currentValue) return reason(session.configOptions);
      request(io, "session/set_config_option", { sessionId, configId: "model", value }, (error, changed) => (error ? fail(io, error) : reason(changed?.configOptions)));
    });
  });
  const onLine = (line, io) => {
    const message = JSON.parse(line);
    if (message.method === "session/update") {
      const update = message.params?.update || {};
      const chunk = String(update.content?.text || "");
      if (update.sessionUpdate === "agent_thought_chunk") thought += chunk;
      else if (update.sessionUpdate === "agent_message_chunk") {
        flushThought();
        fragment += chunk;
      } else if (update.sessionUpdate === "tool_call") {
        flushThought();
        if (fragment) { texts.text(fragment); fragment = ""; }
        texts.flush();
      }
      return;
    }
    if (message.method === "session/request_permission") {
      // Only Cora's own tools are ever let through.
      const call = message.params?.toolCall || {};
      const ours = /^mcp__cora__/.test(String(call._meta?.toolName || call.rawInput?.name || "")) || /\(cora MCP Server\)/.test(String(call.title || ""));
      const options = message.params?.options || [];
      const option = options.find((item) => String(item.kind).startsWith(ours ? "allow_once" : "reject")) || options.find((item) => String(item.kind).startsWith(ours ? "allow" : "reject"));
      io.write({ jsonrpc: "2.0", id: message.id, result: { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } } });
      return;
    }
    if (message.method && message.id !== undefined) {
      io.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not supported by Cora" } });
      return;
    }
    const then = pending.get(message.id);
    if (!then) return;
    pending.delete(message.id);
    then(message.error || null, message.result);
  };
  try {
    const cli = nodeCli(bin);
    const out = await run(cli.command, [...cli.args, "--acp"], { cwd: directory, timeoutMs, onLine, env, authEnv: customEndpoint ? customChildEnv() : authEnv, signal, interactive: start });
    signal?.throwIfAborted();
    if (out.timedOut) throw cliFailure(`qwen: no answer within ${Math.round(timeoutMs / 1000)}s`, out);
    flushThought();
    const answer = fragment.trim();
    if (!result || failure || !["end_turn", "max_tokens"].includes(result.stopReason)) {
      if (/authentication required|use \/auth|not signed in|invalid qwen subscription credentials/i.test(`${failure} ${out.stderr}`)) throw new Error("qwen: not signed in, collega la subscription");
      if (quota) throw Object.assign(new Error(`qwen: ${String(failure || "subscription credits used up").slice(0, 240)}`), { code: "QWEN_QUOTA_EXHAUSTED", quota });
      throw cliFailure(`qwen: ${String(failure || out.stderr.trim().split("\n").filter(Boolean).pop() || "Qwen Code non ha completato la richiesta").slice(0, 240)}`, out);
    }
    texts.finish(answer);
    const usage = result.usage || result._meta?.usage || {};
    return { text: answer, usage: {
      in: (Number(usage.inputTokens) || 0) + (Number(usage.cachedReadTokens) || 0),
      out: Number(usage.outputTokens) || 0,
    }, telemetry: {
      cacheRead: Number(usage.cachedReadTokens) || 0,
    } };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

/** The levels Mistral Vibe's --thinking takes; which of them a model has, its catalog says (Cora clamps before the run). */
const MISTRAL_THINKING = new Set(["off", "low", "medium", "high", "xhigh", "max"]);
// Vibe retries a refused request for five minutes: a plan that ran out reaches Cora's next model sooner.
const MISTRAL_RETRY_SECONDS = 30;

const MISTRAL_CORA_INSTRUCTIONS = [
  "## Cora's tools in Mistral Vibe",
  "Cora's tools are the `mcp_cora` group: call them in `run_typescript` as `tools.mcp_cora.<tool>(args)`, reading a tool's details with `search_tool_functions` first when you are unsure of its arguments. Vibe's own file, shell and skill tools are switched off in this turn: use Cora's.",
].join("\n");

/**
 * The settings of one Mistral Vibe run ($VIBE_HOME/config.toml). Only Cora's tools are let
 * through (`enabled_tools`): under the auto-approve policy a tool that is not let through is
 * refused, so Vibe's own file, shell, process and skill tools never run, and its TypeScript
 * sandbox has no file system, process or network of its own. Cora's MCP server runs over stdio:
 * Vibe 3.2 sometimes hangs closing an HTTP MCP session at startup. Updates, telemetry,
 * connectors, subagents, project context and the commit signature are off.
 */
export function mistralConfig({ mcp = null, toolNames = [], timeoutMs = 600000, customEndpoint = null } = {}) {
  const tools = Boolean(mcp && toolNames.length);
  const lines = [
    ...(customEndpoint ? ['active_model = "cora-custom"'] : []),
    "include_project_context = false",
    "include_commit_signature = false",
    "enable_update_checks = false",
    "enable_auto_update = false",
    "enable_telemetry = false",
    "enable_notifications = false",
    "enable_connectors = false",
    "enable_subagents = false",
    "enable_background_processes = false",
    // Vibe looks for its own skills too: Cora's skills reach the agent as Cora's tools.
    'disabled_skills = ["*"]',
    `enable_mcp = ${tools}`,
    'outside_workdir = "deny"',
    'enabled_tools = ["cora_*"]',
    `api_retry_max_elapsed_time = ${MISTRAL_RETRY_SECONDS}`,
    "",
    "[session_logging]",
    "generate_titles = false",
    "",
    "[experiments]",
    "enable = false",
  ];
  if (customEndpoint) {
    const proto = customEndpoint.protocol === "anthropic" ? "anthropic" : "openai";
    const apiBase = proto === "anthropic"
      ? String(customEndpoint.baseUrl).replace(/\/v1\/?$/, "")
      : `${String(customEndpoint.baseUrl).replace(/\/+$/, "")}/v1`;
    lines.push(
      "",
      "[[providers]]",
      'name = "cora-custom"',
      `api_base = ${tomlString(apiBase)}`,
      'api_key_env_var = "CORA_CUSTOM_KEY"',
      'backend = "generic"',
      `api_style = ${tomlString(proto)}`,
      "",
      "[[models]]",
      `name = ${tomlString(customEndpoint.model)}`,
      'provider = "cora-custom"',
      'alias = "cora-custom"',
    );
  }
  if (tools) {
    lines.push(
      "",
      "[[mcp_servers]]",
      'name = "cora"',
      'transport = "stdio"',
      `command = ${tomlString(process.execPath)}`,
      `args = [${tomlString(MCP_SCRIPT)}]`,
      "startup_timeout_sec = 60",
      `tool_timeout_sec = ${Math.max(60, Math.ceil(timeoutMs / 1000))}`,
      "",
      "[mcp_servers.env]",
      `CORA_BRIDGE_URL = ${tomlString(mcp.url)}`,
      `CORA_BRIDGE_TOKEN = ${tomlString(mcp.token)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Why a Vibe run stopped, from the report it writes on every exit (`export.json`): its outcome,
 * the error's code and words, and the tokens it used.
 */
export function mistralReport(directory) {
  try {
    const report = JSON.parse(readFileSync(join(directory, "export.json"), "utf8"));
    return report && typeof report === "object" ? report : null;
  } catch { return null; }
}

/** The words of a failed Vibe run, in a form Cora's chain reads: a refused key is an account to sign in again. */
export function mistralFailure(report, out) {
  const code = String(report?.error?.code || "");
  const message = String(report?.error?.message || "").trim() || out.stderr.trim().split("\n").filter((line) => line && !/^Settings in your config/.test(line)).pop() || `exit ${out.code}`;
  if (code === "invalid_api_key" || code === "model_unauthorized") return `mistral: not signed in, collega la subscription (${message.slice(0, 200)})`;
  if (code === "usage_limit") return `mistral: usage limit reached (${message.slice(0, 200)})`;
  return `mistral: ${message.slice(0, 240)}`;
}

/**
 * One agent turn on Mistral Vibe, one-shot in headless mode (`vibe --prompt-file … --output
 * streaming`). Each turn has a Vibe home of its own, gone when the turn ends: its config.toml,
 * Cora's system prompt in place of Vibe's use-case instructions, and the account's key linked
 * from the account's home (`.env`, where Vibe keeps it). An empty HOME keeps the owner's ~/.vibe,
 * ~/.agents and skills out. The stream gives Vibe's history entries as each one completes:
 * reasoning, tool effects and messages; the report it leaves in --output-dir gives the usage and,
 * on a failure, why.
 */
export async function runMistral({ bin, model, system, prompt, mcp, toolNames, workDir, timeoutMs, onStep, effort = "", authEnv, residentAuth = false, customEndpoint = null, signal }) {
  if (!customEndpoint && (!authEnv || (!authEnv.VIBE_HOME && !residentAuth))) throw new Error("subscription da collegare");
  const account = customEndpoint ? "" : authEnv.VIBE_HOME || join(homedir(), ".vibe");
  if (!customEndpoint && !mistralKey(account)) throw new Error("mistral: not signed in, collega la subscription");
  const directory = join(workDir, `mistral-${randomBytes(6).toString("hex")}`);
  const home = join(directory, "home");
  const vibeHome = join(directory, "vibe");
  const cwd = join(directory, "work");
  const outDir = join(directory, "out");
  for (const folder of [home, vibeHome, cwd, outDir]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!customEndpoint) symlinkSync(join(account, ".env"), join(vibeHome, ".env"));
  writeFileSync(join(vibeHome, "config.toml"), mistralConfig({ mcp, toolNames, timeoutMs, customEndpoint }), { mode: 0o600 });
  const tools = Boolean(mcp && toolNames.length);
  writeFileSync(join(directory, "system.md"), tools ? `${system}\n\n${MISTRAL_CORA_INSTRUCTIONS}` : system, { mode: 0o600 });
  writeFileSync(join(directory, "prompt.md"), prompt, { mode: 0o600 });
  const args = [
    "--prompt-file", join(directory, "prompt.md"), "--output", "streaming",
    "--system-prompt-file", join(directory, "system.md"), "--model", customEndpoint ? "cora-custom" : model,
    "--auto-approve", "--output-dir", outDir,
    ...(MISTRAL_THINKING.has(effort) ? ["--thinking", effort] : []),
  ];
  const env = {
    HOME: home, VIBE_HOME: vibeHome,
    PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
    VIBE_ENABLE_TELEMETRY: "false", VIBE_ENABLE_UPDATE_CHECKS: "false", VIBE_ENABLE_AUTO_UPDATE: "false",
    ...(customEndpoint ? { CORA_CUSTOM_KEY: customEndpoint.apiKey } : {}),
  };
  const texts = textSteps(onStep);
  let answer = null;
  const onLine = (line) => {
    const entry = JSON.parse(line);
    if (!entry || typeof entry !== "object" || (entry.outcome && entry.outcome.type !== "committed")) return;
    if (entry.type === "reasoning") {
      const text = String(entry.text || "").trim();
      if (text) onStep?.({ type: "thinking", text });
    } else if (entry.type === "effect") {
      // What it wrote before reaching for a tool was its reasoning, not the answer.
      if (answer !== null) { texts.text(answer); answer = null; }
      texts.flush();
    } else if (entry.type === "message" && entry.role === "assistant") {
      const text = (Array.isArray(entry.content) ? entry.content : []).filter((part) => part?.type === "text").map((part) => String(part.text || "")).join("");
      if (!text.trim()) return;
      if (answer !== null) texts.text(answer);
      answer = text;
    }
  };
  try {
    const out = await run(bin, args, { cwd, timeoutMs, onLine, env, authEnv: customEndpoint ? customChildEnv() : authEnv, signal });
    signal?.throwIfAborted();
    if (out.timedOut) throw cliFailure(`mistral: no answer within ${Math.round(timeoutMs / 1000)}s`, out);
    const report = mistralReport(outDir);
    if (out.code !== 0 || (report && report.outcome !== "finished")) {
      let words = mistralFailure(report, out);
      if (/unrecognized arguments:.*--(?:prompt-file|system-prompt-file|output-dir)/i.test(`${words} ${out.stderr}`)) {
        words = "mistral: versione di Mistral Vibe troppo vecchia per Cora; aggiornala da Impostazioni → Harness";
      }
      // A refused key shows as "Unknown model": without the account's catalog Vibe knows only its built-in models.
      if (!customEndpoint && report?.outcome === "usage_error" && /unknown model/i.test(words)) {
        const refused = await mistralCheckKey(mistralKey(account)).then(() => false, (error) => error.code === "MISTRAL_AUTH");
        if (refused) words = "mistral: not signed in, collega la subscription (Mistral non accetta la chiave dell'account)";
      }
      throw cliFailure(words, out);
    }
    if (answer === null) throw cliFailure("mistral: returned no content", out);
    texts.finish(answer);
    const usage = report?.usage || {};
    return {
      text: answer.trim(),
      usage: { in: Number(usage.input_tokens) || 0, out: Number(usage.output_tokens) || 0 },
      telemetry: { cacheRead: Number(usage.cache_read_tokens || usage.cached_tokens) || 0 },
    };
  } finally {
    // The account's key is a link: removing the run's home leaves the account's file in place.
    removeTree(directory);
  }
}

function loopbackNoProxy(base = {}) {
  const existing = String(base.NO_PROXY || base.no_proxy || "").split(",").map((item) => item.trim()).filter(Boolean);
  for (const host of ["127.0.0.1", "localhost"]) if (!existing.includes(host)) existing.push(host);
  const value = existing.join(",");
  return { NO_PROXY: value, no_proxy: value };
}

const CLAUDE_MCP_ENV = {
  ENABLE_TOOL_SEARCH: "false",
  MCP_CONNECTION_NONBLOCKING: "false",
};

/**
 * Claude Code's MCP config for a turn: Streamable HTTP against Cora's loopback ToolBridge by
 * default (no Node subprocess spawning, token resolved from CORA_BRIDGE_TOKEN), with stdio as
 * an explicit fallback if a CLI cannot attach over HTTP. `alwaysLoad: true` tells Claude Code
 * to block startup until "cora" connects and never defer its tools behind tool search.
 */
export function claudeMcpConfig(mcp, transport = "http") {
  if (transport === "stdio") {
    return {
      mcpServers: {
        cora: {
          command: process.execPath,
          args: [MCP_SCRIPT],
          env: { CORA_BRIDGE_URL: mcp.url, CORA_BRIDGE_TOKEN: mcp.token },
          alwaysLoad: true,
        },
      },
    };
  }
  return {
    mcpServers: {
      cora: {
        type: "http",
        url: `${mcp.url}/mcp`,
        headers: { Authorization: "Bearer ${CORA_BRIDGE_TOKEN}" },
        alwaysLoad: true,
      },
    },
  };
}

/** One agent turn on Claude Code with the owner's subscription; cora's tools arrive over MCP. */
export async function runClaude({ bin, model, system, prompt, mcp, toolNames = [], workDir, timeoutMs, onStep, effort = "", goal = "", authEnv, residentAuth = false, customEndpoint = null, signal }) {
  if (!customEndpoint && (!authEnv || (!authEnv.CLAUDE_CONFIG_DIR && !residentAuth))) throw new Error("subscription da collegare");
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const id = randomBytes(6).toString("hex");
  const mcpFile = join(workDir, `mcp-${id}.json`);
  const customDir = customEndpoint ? join(workDir, `claude-custom-${id}`) : "";
  const customHome = customDir ? join(customDir, "home") : "";
  const customCfg = customDir ? join(customDir, "config") : "";
  if (customDir) {
    mkdirSync(customHome, { recursive: true, mode: 0o700 });
    mkdirSync(customCfg, { recursive: true, mode: 0o700 });
  }
  const effectiveModel = customEndpoint ? customEndpoint.model : model;
  const expectMcp = Boolean(mcp && toolNames.length);
  // The owner's own hooks stay out: the Cora harness runs doc's checks itself, for every model.
  // Thinking arrives empty unless the session asks for summaries with --thinking-display.
  // When Cora tools are expected, disable tool search and non-blocking MCP startup in both
  // --settings and env so Claude Code waits for "cora" before system/init even if user settings
  // or a server rollout enables deferred loading (fixes status: "pending" + tools: []).
  const claudeSettings = expectMcp ? { disableAllHooks: true, env: CLAUDE_MCP_ENV } : { disableAllHooks: true };
  const baseArgs = ["-p", ...(customEndpoint ? ["--bare"] : []), "--output-format", "stream-json", "--verbose", ...(effort ? ["--effort", effort] : []), "--model", effectiveModel, "--system-prompt", system, "--tools", "", "--no-session-persistence", "--thinking-display", "summarized", "--strict-mcp-config", "--settings", JSON.stringify(claudeSettings)];
  // Claude Code has a goal mode of its own: `/goal <condition>` makes it check after each
  // turn whether the condition holds and go back to work until it does, inside one session.
  // Sent as two streamed messages, the goal first, so the task keeps all its context.
  if (goal) baseArgs.push("--input-format", "stream-json");
  const message = (text) => `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } })}\n`;
  const input = goal ? `${message(`/goal ${goal}`)}${message(prompt)}` : prompt;
  const args = expectMcp ? [...baseArgs, "--mcp-config", mcpFile, "--allowedTools", toolNames.map((name) => `mcp__cora__${name}`).join(",")] : baseArgs;
  let customAuthEnv;
  if (customEndpoint) {
    customAuthEnv = customChildEnv();
    customAuthEnv.HOME = customHome;
    customAuthEnv.CLAUDE_CONFIG_DIR = customCfg;
    customAuthEnv.ANTHROPIC_BASE_URL = String(customEndpoint.baseUrl).replace(/\/v1\/?$/, "");
    customAuthEnv.ANTHROPIC_API_KEY = customEndpoint.apiKey;
  }
  const effectiveAuthEnv = customEndpoint ? customAuthEnv : authEnv;
  const deadline = Date.now() + timeoutMs;
  const transports = expectMcp ? ["http", "stdio"] : [""];
  try {
    for (let index = 0; index < transports.length; index++) {
      const transport = transports[index];
      const hasFallback = index < transports.length - 1;
      if (expectMcp) writeFileSync(mcpFile, JSON.stringify(claudeMcpConfig(mcp, transport)), { mode: 0o600 });
      const attemptController = new AbortController();
      const onOuterAbort = () => attemptController.abort(signal.reason);
      signal?.addEventListener("abort", onOuterAbort, { once: true });
      const stream = messageStream(onStep, {
        expectMcp,
        onMcpFailure: () => { if (!attemptController.signal.aborted) attemptController.abort(); },
      });
      const env = {
        ...loopbackNoProxy(effectiveAuthEnv || childEnv()),
        ...(expectMcp ? CLAUDE_MCP_ENV : {}),
        ...(expectMcp && transport === "http" ? { CORA_BRIDGE_TOKEN: mcp.token } : {}),
      };
      const remaining = Math.max(5000, deadline - Date.now());
      let out;
      try {
        out = await run(bin, args, { input, cwd: workDir, timeoutMs: remaining, onLine: stream.onLine, env, authEnv: effectiveAuthEnv, signal: attemptController.signal });
      } finally {
        signal?.removeEventListener("abort", onOuterAbort);
      }
      signal?.throwIfAborted();
      if (out.timedOut) throw cliFailure(`claude: no answer within ${Math.round(timeoutMs / 1000)}s`, out);
      try {
        return stream.answer("claude", out);
      } catch (error) {
        if (error.code === "MCP_UNAVAILABLE" && hasFallback && !signal?.aborted && deadline - Date.now() > 10000) {
          onStep?.({ type: "note", text: `${error.message} (via ${transport}); retrying over ${transports[index + 1]}` });
          continue;
        }
        if (error.code === "MCP_UNAVAILABLE") onStep?.({ type: "note", text: `${error.message} (via ${transport})` });
        throw error;
      }
    }
  } finally {
    rmSync(mcpFile, { force: true });
    if (customDir) rmSync(customDir, { recursive: true, force: true });
  }
}

/**
 * Claude Code's stream-json, which Grok Build speaks too: thinking, text and
 * tool use as they come, then one result with the answer and the tokens.
 */
function messageStream(onStep, { expectMcp = false, onMcpFailure = null } = {}) {
  let data = null;
  let initSeen = false;
  let mcpOk = !expectMcp;
  let mcpFailure = "";
  let assistantSteps = 0;
  let upstreamModel = "";
  const texts = textSteps(onStep);
  const failMcp = (reason) => {
    if (mcpFailure) return;
    mcpFailure = reason;
    mcpOk = false;
    onMcpFailure?.(reason);
  };
  return {
    onLine(line) {
      const event = JSON.parse(line);
      if (event.type === "system" && event.subtype === "init" && expectMcp) {
        initSeen = true;
        const servers = Array.isArray(event.mcp_servers) ? event.mcp_servers : null;
        const cora = servers?.find((entry) => entry?.name === "cora");
        const tools = Array.isArray(event.tools) ? event.tools : null;
        const coraTools = tools ? tools.filter((name) => String(name || "").startsWith("mcp__cora__")) : null;
        if (servers && !cora) failMcp('claude: MCP server "cora" missing from system/init');
        else if (cora && cora.status !== "connected") failMcp(`claude: MCP server "cora" not connected (status: ${cora.status || "unknown"})`);
        else if (coraTools && coraTools.length === 0) failMcp('claude: MCP server "cora" exposed 0 tools (tools: [])');
        else if (!servers && !coraTools) failMcp('claude: system/init did not report MCP server "cora" or its tools');
        else mcpOk = true;
        return;
      }
      if (event.type === "result") data = event;
      if (event.type !== "assistant") return;
      assistantSteps += 1;
      if (typeof event.message?.model === "string" && event.message.model) upstreamModel = event.message.model;
      for (const block of event.message?.content || []) {
        if (block.type === "thinking" || block.type === "redacted_thinking") {
          texts.flush();
          onStep?.(block.thinking?.trim() ? { type: "thinking", text: block.thinking } : { type: "thinking", hidden: true });
        } else if (block.type === "text" && block.text?.trim()) {
          texts.text(block.text);
        } else if (block.type === "tool_use") {
          texts.flush();
        }
      }
    },
    answer(name, out) {
      if (data?.is_error) {
        // The CLI says why in `errors`; subtype alone ("error_during_execution") hides it.
        const why = Array.isArray(data.errors) ? data.errors.join(" ").trim() : "";
        throw new Error(`${name}: ${String(why || data.result || data.subtype || "error").slice(0, 240)}`);
      }
      if (expectMcp && !mcpOk) {
        if (!initSeen && !mcpFailure && out.code !== 0 && String(out.stderr || "").trim()) {
          throw cliFailure(`${name}: ${out.stderr.trim().slice(-240)}`, out);
        }
        const why = mcpFailure || (initSeen ? `${name}: MCP server "cora" did not attach tools` : `${name}: missing system/init MCP handshake`);
        throw Object.assign(cliFailure(why, out), { code: "MCP_UNAVAILABLE" });
      }
      if (!data) throw cliFailure(`${name}: ${(out.stderr || out.stdout).trim().slice(-240) || `exit ${out.code}`}`, out);
      texts.finish(data.result);
      const used = data.usage || {};
      const modelKeys = data.modelUsage && typeof data.modelUsage === "object" ? Object.keys(data.modelUsage) : [];
      return {
        text: String(data.result || ""),
        // Cached input was still read for this turn: it counts as what the turn cost.
        usage: {
          in: (Number(used.input_tokens) || 0) + (Number(used.cache_read_input_tokens) || 0) + (Number(used.cache_creation_input_tokens) || 0),
          out: Number(used.output_tokens) || 0,
        },
        telemetry: {
          durationApiMs: Number(data.duration_api_ms) > 0 ? Number(data.duration_api_ms) : null,
          durationMs: Number(data.duration_ms) > 0 ? Number(data.duration_ms) : null,
          costUsd: typeof data.total_cost_usd === "number" && Number.isFinite(data.total_cost_usd) ? data.total_cost_usd : null,
          cacheRead: Number(used.cache_read_input_tokens) || 0,
          llmSteps: assistantSteps || Number(data.num_turns) || 1,
          upstreamModel: upstreamModel || modelKeys[0] || "",
        },
      };
    },
  };
}

/**
 * Hermes' config for Cora's runs, in a home of its own: the model through an
 * OpenAI-style endpoint (a local Ollama by default) and Cora's MCP server,
 * whose session arrives per run through ${...} placeholders Hermes fills in
 * from the environment. Runs in parallel share it.
 */
export function hermesConfig({ baseUrl, model, keyed = false, vision = false, apiMode = "" }) {
  return [
    "# Written by Cora: Hermes runs Cora's agents with Cora's tools only.",
    "model:",
    "  provider: cora-endpoint",
    `  base_url: ${JSON.stringify(baseUrl)}`,
    ...(apiMode ? [`  api_mode: ${JSON.stringify(apiMode)}`] : []),
    `  default: ${JSON.stringify(model)}`,
    `  supports_vision: ${Boolean(vision)}`,
    "providers:",
    "  cora-endpoint:",
    `    api: ${JSON.stringify(baseUrl)}`,
    `    base_url: ${JSON.stringify(baseUrl)}`,
    ...(apiMode ? [`    api_mode: ${JSON.stringify(apiMode)}`] : []),
    // The key never lands in the file: Hermes expands the variable the run gives it.
    ...(keyed ? ["    api_key: \"${CORA_ENDPOINT_KEY}\""] : []),
    `    default_model: ${JSON.stringify(model)}`,
    "plugins:",
    "  enabled:",
    "    - cora-tools",
    // Hermes otherwise hides every plugin tool behind tool_call, whose calls
    // are JSON inside a string: smaller models break the escaping and no tool runs.
    "tools:",
    "  tool_search:",
    "    enabled: \"off\"",
    "",
  ].join("\n");
}

/** Hermes' own banner when the model answered with nothing at all. */
const NO_REPLY = /^\s*\W{0,4}No reply\b/i;

/**
 * Hermes keeps each step of a session in its state.db as it goes: the thoughts, the
 * text between tool calls and the calls. One-shot mode prints only the answer, so Cora
 * follows the session there: found by the prompt it was given, then by the id Hermes
 * reports at the end.
 */
function hermesSteps({ home, input, since, onStep }) {
  const texts = textSteps(onStep);
  let db = null;
  let sessionId = "";
  let lastId = 0;
  const open = () => {
    if (db) return db;
    const file = join(home, "state.db");
    if (!existsSync(file)) return null;
    try { db = new DatabaseSync(file, { readOnly: true }); } catch { db = null; }
    return db;
  };
  const read = (id = "") => {
    if (!onStep) return;
    const handle = open();
    if (!handle) return;
    try {
      if (!sessionId) {
        sessionId = id || handle.prepare("SELECT m.session_id AS id FROM sessions s JOIN messages m ON m.session_id = s.id WHERE s.started_at >= ? AND m.role = 'user' AND m.content = ? ORDER BY s.started_at DESC LIMIT 1").get(since, input)?.id || "";
      }
      if (!sessionId) return;
      const rows = handle.prepare("SELECT id, role, content, reasoning, reasoning_content, tool_calls FROM messages WHERE session_id = ? AND id > ? ORDER BY id").all(sessionId, lastId);
      for (const row of rows) {
        lastId = row.id;
        if (row.role !== "assistant") continue;
        const thought = String(row.reasoning || row.reasoning_content || "").trim();
        if (thought) {
          texts.flush();
          onStep({ type: "thinking", text: thought });
        }
        if (String(row.content || "").trim()) texts.text(String(row.content));
        if (row.tool_calls && row.tool_calls !== "[]") texts.flush();
      }
    } catch {}
  };
  return {
    read,
    answer(id = "") {
      const handle = open();
      if (!handle) return "";
      try {
        const session = id || sessionId || handle.prepare("SELECT m.session_id AS id FROM sessions s JOIN messages m ON m.session_id = s.id WHERE s.started_at >= ? AND m.role = 'user' AND m.content = ? ORDER BY s.started_at DESC LIMIT 1").get(since, input)?.id;
        if (!session) return "";
        const row = handle.prepare("SELECT role, content, tool_calls FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT 1").get(session);
        return row?.role === "assistant" && (!row.tool_calls || ["[]", "null"].includes(row.tool_calls)) ? String(row.content || "").trim() : "";
      } catch { return ""; }
    },
    finish(id, answer) {
      read(id);
      texts.finish(answer);
      try { db?.close(); } catch {}
      db = null;
    },
  };
}

/**
 * One agent turn on Hermes Agent, one-shot: only Cora's tools (the cora
 * toolset: no terminal, files or computer use on the host), no personal rules
 * or memory of the owner's Hermes, the answer on stdout. Its thoughts and steps
 * come from the session it records.
 *
 * Since 0.23 a one-shot run goes through a gateway that Hermes starts for its home and leaves
 * running, with the environment of the turn that started it: a later turn on the same home would
 * call Cora's tools with that first turn's token. So `home` holds the configuration and each turn
 * runs on a copy of it of its own, whose gateway (and lock root) ends with the turn.
 */
// Hermes' --reasoning levels; its "none" is Pi's and dsh's "off".
const HERMES_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

export async function runHermes({ bin, model, system, prompt, mcp, toolNames, workDir, timeoutMs, home, baseUrl, apiKey = "", vision = false, apiMode = "", custom = false, effort = "", onStep, beforeTool, signal }) {
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const configFile = join(home, "config.yaml");
  const plugin = join(home, "plugins", "cora-tools");
  mkdirSync(plugin, { recursive: true, mode: 0o700 });
  for (const file of ["plugin.yaml", "__init__.py"]) {
    const source = fileURLToPath(new URL(`./hermes-cora/${file}`, import.meta.url));
    const target = join(plugin, file);
    if (existsSync(target) && readFileSync(target, "utf8") === readFileSync(source, "utf8")) continue;
    const temporary = `${target}.${randomBytes(6).toString("hex")}`;
    copyFileSync(source, temporary);
    renameSync(temporary, target);
  }
  const config = hermesConfig({ baseUrl, model, keyed: Boolean(apiKey), vision, apiMode });
  let current = "";
  try { current = readFileSync(configFile, "utf8"); } catch {}
  // Only the default model changes between runs, and -m overrides it: rewrite when anything else differs.
  const settled = (text) => text.replace(/^\s+default(_model)?:.*$/gm, "");
  if (settled(current) !== settled(config)) writeFileSync(configFile, config, { mode: 0o600 });
  const tools = mcp && toolNames.length;
  const turnHome = hermesTurnHome(home);
  const input = `${system}\n\n---\n\n${prompt}`;
  const usageFile = join(workDir, `hermes-usage-${randomBytes(6).toString("hex")}.json`);
  // In one-shot mode an MCP server's toolset is named after the server, and -t is the complete list.
  let streamed = Buffer.byteLength(input, "utf8") >= 64 * 1024;
  const level = effort === "off" ? "none" : effort;
  const reasoning = HERMES_EFFORTS.has(level) ? ["--reasoning", level] : [];
  const args = () => streamed
    ? ["chat", "--query-file", "-", "--quiet", "--oneshot", "-m", model, "--provider", "cora-endpoint", ...reasoning, "--ignore-rules", "-t", tools ? "cora" : "clarify"]
    : ["-z", input, "-m", model, "--provider", "cora-endpoint", ...reasoning, "--ignore-rules", "-t", tools ? "cora" : "clarify", "--usage-file", usageFile];
  const env = { HERMES_HOME: turnHome, HERMES_GATEWAY_LOCK_DIR: join(turnHome, "gateway-locks"), CORA_MODEL_VISION: vision ? "1" : "0", ...(apiKey ? { CORA_ENDPOINT_KEY: apiKey } : {}), ...(tools ? { CORA_BRIDGE_URL: mcp.url, CORA_BRIDGE_TOKEN: mcp.token } : {}) };
  const steps = hermesSteps({ home: turnHome, input, since: Date.now() / 1000 - 5, onStep });
  const poll = onStep ? setInterval(() => steps.read(), 1000) : null;
  poll?.unref?.();
  // Hermes records the turn that calls a tool before running it: its thought comes before the tool.
  if (beforeTool) beforeTool.run = () => steps.read();
  try {
    const launch = () => run(bin, args(), { input: streamed ? input : undefined, cwd: workDir, timeoutMs, env, authEnv: custom ? customChildEnv() : undefined, signal });
    let out;
    try { out = await launch(); }
    catch (error) {
      if (error.code !== "E2BIG" || streamed) throw error;
      streamed = true;
      onStep?.({ type: "note", text: "Hermes: argomenti troppo grandi; riparto passando il contesto su stdin." });
      out = await launch();
    }
    if (!streamed && out.code === -1 && /^spawn E2BIG$/.test(out.stderr.trim())) {
      streamed = true;
      onStep?.({ type: "note", text: "Hermes: argomenti troppo grandi; riparto passando il contesto su stdin." });
      out = await launch();
    }
    clearInterval(poll);
    signal?.throwIfAborted();
    if (out.timedOut) throw cliFailure(`hermes: no answer within ${Math.round(timeoutMs / 1000)}s`, out);
    const sessionId = streamed ? out.stderr.match(/^session_id:\s*(\S+)\s*$/m)?.[1] || "" : "";
    const text = streamed && out.code === 0 ? steps.answer(sessionId) : out.stdout.trim();
    if (out.code !== 0 || /^hermes -z: agent failed/m.test(text) || /^hermes -z: agent failed/m.test(out.stderr)) {
      throw cliFailure(`hermes: ${(out.stderr || text).trim().slice(-240) || `exit ${out.code}`}`, out);
    }
    let report = {};
    try { report = JSON.parse(readFileSync(usageFile, "utf8")); } catch {}
    // A provider's refusal (no credits, a bad key) comes back as the answer with exit 0:
    // the report carries the real reason, and it is never said in the agent's name.
    if (report.failed === true) throw new Error(`hermes: ${String(report.failure || text || `${model} failed`).slice(-240)}`);
    // The runtime's own bootstrap (its Python environment) is not the model's answer.
    if (/^ermes runtime|Installing Python dependencies/i.test(text)) {
      throw new Error("hermes: runtime failed to start (its Python environment did not come up)");
    }
    // Hermes exits 0 and prints a banner when the model gave it nothing: that is a
    // failed turn, never something to say in the agent's name.
    if (!text || NO_REPLY.test(text)) throw new Error(`hermes: ${model} returned no content`);
    steps.finish(report.session_id || sessionId, text);
    const ru = report.usage && typeof report.usage === "object" ? report.usage : report;
    const hIn = Number(ru.prompt_tokens ?? ru.input_tokens) || 0;
    const hOut = Number(ru.completion_tokens ?? ru.output_tokens) || 0;
    const hermesUsage = (hIn || hOut) ? { in: hIn, out: hOut } : undefined;
    return hermesUsage ? { text, usage: hermesUsage } : { text };
  } finally {
    clearInterval(poll);
    if (beforeTool) beforeTool.run = null;
    steps.finish("", "");
    rmSync(usageFile, { force: true });
    await endHermesTurn(turnHome);
  }
}

/** A turn's own home: the configuration, Cora's plugin and the catalogs Hermes keeps, copied from `home`. */
function hermesTurnHome(home) {
  const turns = join(home, "turns");
  mkdirSync(turns, { recursive: true, mode: 0o700 });
  // A turn Cora could not close (it stopped halfway) is cleared the next day.
  for (const entry of readdirSync(turns)) {
    const started = parseInt(entry.split("-")[0], 36);
    if (Number.isFinite(started) && Date.now() - started > 24 * 3600 * 1000) {
      try { rmSync(join(turns, entry), { recursive: true, force: true }); } catch {}
    }
  }
  const turnHome = join(turns, `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`);
  mkdirSync(join(turnHome, "plugins", "cora-tools"), { recursive: true, mode: 0o700 });
  for (const file of ["plugin.yaml", "__init__.py"]) copyFileSync(join(home, "plugins", "cora-tools", file), join(turnHome, "plugins", "cora-tools", file));
  for (const file of readdirSync(home)) {
    if (file === "config.yaml" || /_cache\.(json|yaml|etag)$/.test(file)) {
      try { copyFileSync(join(home, file), join(turnHome, file)); } catch {}
    }
  }
  return turnHome;
}

/** Stops what the turn left running from its home (its gateway) and removes the home. */
async function endHermesTurn(turnHome) {
  try { await stopProcesses(processesWithEnv("HERMES_HOME", (value) => value === turnHome)); } catch {}
  try { rmSync(turnHome, { recursive: true, force: true }); } catch {}
}

/**
 * The rows of dsh's headless profile Cora switches off: every tool that acts on this
 * machine (the agent works on its own computer through Cora's tools), the owner's
 * instructions and skills dsh would read from disk, dsh's own goal tools (Cora checks
 * the work itself), the extra call that titles a session, and the session files.
 */
export const DSH_OFF = [
  "tool-bash", "tool-pwsh", "tool-jobs", "tool-fs", "tool-fs-search", "tool-web", "tool-workflow", "tool-working-directory",
  "tool-subagent", "tool-subagent-fork", "tool-subagent-control", "tool-subagent-list-agents", "tool-skill", "skill-filesystem",
  "agent-instructions", "tool-goal", "mcp-resources", "session-title-llm",
  "session-persistence-jsonl", "session-projection-cache", "session-checkpoint-policy",
];
// DeepSeek's own levels, as dsh's catalog names them: "" leaves dsh's default.
const DSH_EFFORTS = new Set(["off", "low", "high", "max"]);

/** The route dsh knows each provider besides DeepSeek by: Mistral is one pi-ai ships, the others are declared here. */
export const DSH_ROUTES = { ollama: "cora-ollama-cloud", martllm: "cora-martllm", orcarouter: "cora-orcarouter", mistral: "mistral", custom: "cora-custom" };

/**
 * A provider besides DeepSeek as a route of dsh's pi-ai adapter: its endpoint, the key read from
 * the environment (never written in the file), and the model with the context it holds. Mistral
 * keeps pi-ai's own protocol for it; the others speak OpenAI's Chat Completions.
 */
export function dshRouteLines({ place, label, baseUrl, model, vision = false, context = 0, protocol = "openai" }) {
  const window = context > 0 ? context : 131072;
  const protocolLines = place === "mistral"
    ? [`        baseURL: ${JSON.stringify(String(baseUrl).replace(/\/v1\/?$/, ""))}`]
    : protocol === "anthropic"
      ? [
        "        api: anthropic-messages",
        `        baseURL: ${JSON.stringify(String(baseUrl).replace(/\/v1\/?$/, ""))}`,
      ]
      : [
        "        api: openai-completions",
        `        baseURL: ${JSON.stringify(baseUrl)}`,
        "        compat:",
        "          supportsStore: false",
        "          maxTokensField: max_tokens",
      ];
  return [
    "- id: llm-pi-ai",
    "  config:",
    "    providers:",
    `      ${DSH_ROUTES[place]}:`,
    `        displayName: ${JSON.stringify(label)}`,
    "        apiKeyEnv: CORA_DSH_KEY",
    ...protocolLines,
    "        models:",
    `          - id: ${JSON.stringify(model)}`,
    `            contextWindow: ${window}`,
    `            maxTokens: ${Math.min(32768, Math.floor(window / 4))}`,
    `            input: [${vision ? "text, image" : "text"}]`,
  ];
}

/**
 * The overlay one dsh run boots with, on top of its headless profile. The system
 * prompt travels with the task instead: dsh reads {{…}} in its own prompt as
 * variables, and the owner's instructions may hold any text. With a `route` the
 * model runs on that provider instead of DeepSeek's API, at the level the provider decides.
 */
export function dshPatch({ model, effort = "", mcp = false, workDir, route = null }) {
  const lines = [
    ...(route ? dshRouteLines(route) : []),
    "- id: agent-default-model",
    "  config:",
    `    provider: ${route ? DSH_ROUTES[route.place] : "deepseek-official"}`,
    `    model: ${JSON.stringify(route ? route.model : model)}`,
    ...(!route && DSH_EFFORTS.has(effort) ? [`    reasoningEffort: ${effort}`] : []),
    "- id: system-prompt",
    "  config:",
    "    personaPrefix: You are an agent of Cora, running on the {{model}} model through DeepSeek Harness.",
    "- id: session-telemetry-otel",
    "  config:",
    "    mode: DISABLED",
    ...DSH_OFF.flatMap((id) => [`- id: ${id}`, "  disabled: true"]),
  ];
  if (mcp) {
    lines.push(
      "- insert:",
      "    - id: mcp-cora",
      "      name: '@deepseek-ai/dsh-mcp-client'",
      "      config:",
      "        serverName: cora",
      "        transport: stdio",
      `        command: ${JSON.stringify(process.execPath)}`,
      `        args: [${JSON.stringify(MCP_SCRIPT)}]`,
      "        env:",
      "          CORA_BRIDGE_URL: !!js process.env.CORA_BRIDGE_URL",
      "          CORA_BRIDGE_TOKEN: !!js process.env.CORA_BRIDGE_TOKEN",
      `        cwd: ${JSON.stringify(workDir)}`,
      "        toolCallTimeoutMs: 3600000",
      "        failOnStartupError: true",
    );
  }
  return `${lines.join("\n")}\n`;
}

const DSH_PROXY_SKIP_REQ_HEADERS = new Set(["host", "connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "te", "proxy-connection", "accept-encoding"]);
const DSH_PROXY_SKIP_RES_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding"]);

/**
 * Strip OpenRouter-style `reasoning_details` replay fields from outbound OpenAI Chat Completions
 * messages. `@earendil-works/pi-ai` preserves streamed `reasoning_details` and replays them
 * unconditionally, which strict OpenAI-compatible gateways such as MartLLM reject with HTTP 400.
 */
export function stripReasoningDetails(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return body;
  let changed = false;
  const messages = body.messages.map((message) => {
    if (!message || typeof message !== "object" || !Object.prototype.hasOwnProperty.call(message, "reasoning_details")) return message;
    changed = true;
    const { reasoning_details: _, ...rest } = message;
    return rest;
  });
  return changed ? { ...body, messages } : body;
}

/**
 * Loopback proxy for dsh OpenAI-compatible routes (`martllm`, `ollama`, `orcarouter`):
 * forwards requests and streaming SSE responses transparently while stripping unsupported
 * `messages[].reasoning_details` fields from JSON request bodies.
 */
export async function startDshRouteProxy(upstreamBaseUrl, { signal } = {}) {
  const upstream = new URL(upstreamBaseUrl);
  const basePath = upstream.pathname.replace(/\/+$/, "");
  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    try {
      const reqPath = String(req.url || "/").replace(/^\/+/, "/");
      const target = new URL(reqPath, upstream.origin);
      if (target.origin !== upstream.origin) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid proxy path" } }));
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      let body = Buffer.concat(chunks);
      const method = String(req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD" && body.length > 0) {
        try {
          const parsed = JSON.parse(body.toString("utf8"));
          const cleaned = stripReasoningDetails(parsed);
          if (cleaned !== parsed) body = Buffer.from(JSON.stringify(cleaned), "utf8");
        } catch {}
      }
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined || DSH_PROXY_SKIP_REQ_HEADERS.has(key.toLowerCase())) continue;
        headers[key] = Array.isArray(value) ? value.join(", ") : value;
      }
      const upstreamRes = await fetch(target, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : body,
        redirect: "manual",
        signal: controller.signal,
      });
      const outHeaders = {};
      upstreamRes.headers.forEach((value, key) => {
        if (!DSH_PROXY_SKIP_RES_HEADERS.has(key.toLowerCase())) outHeaders[key] = value;
      });
      res.writeHead(upstreamRes.status, outHeaders);
      res.flushHeaders?.();
      if (upstreamRes.body) {
        for await (const chunk of upstreamRes.body) {
          if (res.writableEnded || res.destroyed) break;
          if (!res.write(chunk)) await once(res, "drain", { signal: controller.signal });
        }
      }
      if (!res.writableEnded) res.end();
    } catch (error) {
      if (controller.signal.aborted && (res.destroyed || res.writableEnded)) return;
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(error?.message || "upstream proxy error") } }));
      } else {
        res.destroy();
      }
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address();
  const close = () => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
  return { url: `http://127.0.0.1:${port}${basePath}`, close };
}

/** dsh is a Node program: it runs on Cora's own Node, whatever `node` the PATH would pick. */
function dshScript(bin) {
  const found = bin.includes("/") ? bin : (process.env.PATH || "").split(":").map((dir) => join(dir, bin)).find((path) => path && existsSync(path));
  if (!found || !existsSync(found)) throw new Error("deepseek: dsh non è installato su questa macchina");
  return realpathSync(found);
}

/**
 * One agent turn on DeepSeek Harness (dsh), headless, with a DeepSeek key, or with a
 * `route` to another provider and that provider's key: Cora's tools arrive over MCP and
 * dsh's own are off. `home` is Cora's own DSH_HOME, never the owner's, and nothing is
 * sent to DeepSeek's telemetry. The key reaches only this child, through its environment.
 */
export async function runDeepSeek({ bin, model, system, prompt, mcp, toolNames, workDir, timeoutMs, onStep, onUsage, onCall = null, effort = "", home, apiKey, route = null, signal }) {
  if (!apiKey) throw new Error(`deepseek: la chiave ${route?.label || "DeepSeek"} non è collegata`);
  signal?.throwIfAborted();
  const script = dshScript(bin);
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const tools = Boolean(mcp && toolNames.length);
  const patchFile = join(workDir, `dsh-${randomBytes(6).toString("hex")}.yml`);
  const proxy = route && route.place !== "mistral" && !route.proxied ? await startDshRouteProxy(route.baseUrl, { signal }) : null;
  const effectiveRoute = proxy ? { ...route, baseUrl: proxy.url } : route;
  try {
    writeFileSync(patchFile, dshPatch({ model, effort, mcp: tools, workDir, route: effectiveRoute }), { mode: 0o600 });
  } catch (error) {
    await proxy?.close();
    throw error;
  }
  const env = {
    DSH_HOME: home, ...(route ? { CORA_DSH_KEY: apiKey } : { DEEPSEEK_API_KEY: apiKey }), DSH_TELEMETRY_MODE: "DISABLED", DSH_PERMISSION_MODE: "read-only",
    ...(tools ? { CORA_BRIDGE_URL: mcp.url, CORA_BRIDGE_TOKEN: mcp.token } : {}),
  };
  const input = `<istruzioni_di_sistema>\n${system}\n</istruzioni_di_sistema>\n\n${prompt}`;
  const texts = textSteps(onStep);
  const used = { in: 0, out: 0, meter: emptyMeter() };
  const started = new Map();
  const completed = new Set();
  let final = null;
  let failure = "";
  const onLine = (line) => {
    const event = JSON.parse(line);
    // DeepSeek often skips thinking on a plain step after a tool: the block arrives with no
    // text at all, which is no thought rather than a hidden one.
    if (event.type === "thinking") {
      if (!String(event.text || "").trim()) return;
      texts.flush();
      onStep?.({ type: "thinking", text: event.text });
    } else if (event.type === "text" && String(event.text || "").trim()) texts.text(event.text);
    else if (event.type === "tool_call") texts.flush();
    else if (event.type === "status" && event.phase === "step_start") started.set(`${event.turn}:${event.step}`, Date.now());
    else if (event.type === "status" && event.phase === "step_end") {
      const key = `${event.turn}:${event.step}`;
      if (completed.has(key)) return;
      completed.add(key);
      const stepEndedAt = Date.now();
      const stepStartedAt = started.get(key) ?? stepEndedAt;
      const usage = deepSeekUsage(model, event.usage, { startedAt: stepStartedAt, endedAt: stepEndedAt });
      used.in += usage.in;
      used.out += usage.out;
      mergeMeter(used.meter, usage.meter);
      onUsage?.(usage);
      if (typeof onCall === "function") {
        const stepDurationMs = Math.max(0, stepEndedAt - stepStartedAt);
        const stepTokS = usage.out > 0 && stepDurationMs >= 50 ? Math.round((usage.out / (stepDurationMs / 1000)) * 100) / 100 : null;
        try {
          onCall({
            callKind: "step",
            startedAt: stepStartedAt,
            endedAt: stepEndedAt,
            durationMs: stepDurationMs,
            genMs: stepDurationMs,
            tokensIn: usage.in,
            tokensOut: usage.out,
            tokensCached: Number(event.usage?.cacheReadTokens) || 0,
            tokensReasoning: Number(event.usage?.reasoningTokens) || 0,
            tokSGen: stepTokS,
            tokSSource: stepTokS ? "http_measured" : "none",
            costUsd: extractCostUsd(usage),
            status: "ok",
          });
        } catch {}
      }
    } else if (event.type === "status" && event.phase === "turn_end" && event.reason?.kind === "error") failure = String(event.reason.error?.message || "error");
    else if (event.type === "error") failure = String(event.message || "error");
    else if (event.type === "final") final = event;
  };
  try {
    const out = await run(process.execPath, [script, "--profile", "headless", "--patch", patchFile, "--json", "-"], { input, cwd: workDir, timeoutMs, onLine, env, authEnv: route?.place === "custom" ? customChildEnv() : undefined, signal });
    signal?.throwIfAborted();
    if (out.timedOut) throw cliFailure(`deepseek: no answer within ${Math.round(timeoutMs / 1000)}s`, out);
    const text = String(final?.text || "");
    if (out.code !== 0 || !final) throw cliFailure(`deepseek: ${(failure || out.stderr.replace(/^dsh: /gm, "") || `exit ${out.code}`).trim().slice(-240)}`, out);
    if (!text.trim()) throw new Error(`deepseek: ${model} returned no content`);
    texts.finish(text);
    return { text, usage: used, usageStreamed: Boolean(onUsage) };
  } finally {
    rmSync(patchFile, { force: true });
    await proxy?.close();
  }
}

/** One agent turn on the Codex CLI with the owner's ChatGPT subscription; its own shell and browser tools are off. */
export async function runCodex({ bin, model, system, prompt, mcp, toolNames, workDir, timeoutMs, onStep, effort = "", authEnv, residentAuth = false, customEndpoint = null, signal }) {
  if (!customEndpoint && (!authEnv || (!authEnv.CODEX_HOME && !residentAuth))) throw new Error("subscription da collegare");
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const id = randomBytes(6).toString("hex");
  const outFile = join(workDir, `codex-${id}.txt`);
  const customDir = customEndpoint ? join(workDir, `codex-custom-${id}`) : "";
  const customHome = customDir ? join(customDir, "home") : "";
  const codexHome = customDir ? join(customDir, "codex-home") : "";
  if (customDir) {
    mkdirSync(customHome, { recursive: true, mode: 0o700 });
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  }
  const effectiveModel = customEndpoint ? customEndpoint.model : model;
  const customProviderConfig = customEndpoint
    ? `model_providers.cora_custom={ name = "Cora custom", base_url = ${tomlString(`${String(customEndpoint.baseUrl).replace(/\/+$/, "")}/v1`)}, wire_api = "responses", env_key = "CORA_CUSTOM_KEY", requires_openai_auth = false }`
    : "";
  const args = [
    "exec", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--color", "never",
    "-s", "read-only", "-C", workDir, "-m", effectiveModel, "-o", outFile, "--json",
    "-c", "approval_policy=\"never\"", "-c", "model_reasoning_summary=\"detailed\"",
    "-c", `developer_instructions=${tomlString(CODEX_CORA_INSTRUCTIONS)}`,
    ...(customEndpoint
      ? ["-c", 'model_provider="cora_custom"', "-c", customProviderConfig]
      : ["-c", codexCredentialStore(residentAuth), "-c", 'forced_login_method="chatgpt"']),
    ...(effort ? ["-c", `model_reasoning_effort=${tomlString(effort)}`] : []),
  ];
  for (const feature of CODEX_DISABLED_FEATURES) args.push("--disable", feature);
  if (mcp && toolNames.length) {
    args.push(
      "-c", `mcp_servers.cora.command=${tomlString(process.execPath)}`,
      "-c", `mcp_servers.cora.args=[${tomlString(MCP_SCRIPT)}]`,
      "-c", `mcp_servers.cora.env={ CORA_BRIDGE_URL = ${tomlString(mcp.url)}, CORA_BRIDGE_TOKEN = ${tomlString(mcp.token)} }`,
      "-c", "mcp_servers.cora.default_tools_approval_mode=\"approve\"",
    );
  }
  args.push("-");
  const input = `<istruzioni_di_sistema>\n${system}\n</istruzioni_di_sistema>\n\n${prompt}`;
  const texts = textSteps(onStep);
  let failure = "";
  // The last thing the agent actually said: if the CLI dies after saying it, that answer is not lost.
  let said = "";
  const used = { in: 0, out: 0 };
  const codexTel = { cacheRead: 0, reasoningTokens: 0, llmSteps: 0 };
  const onLine = (line) => {
    const event = JSON.parse(line);
    if (event.type === "turn.completed" && event.usage) {
      codexTel.llmSteps += 1;
      used.in += Number(event.usage.input_tokens) || 0;
      used.out += (Number(event.usage.output_tokens) || 0) + (Number(event.usage.reasoning_output_tokens) || 0);
      codexTel.cacheRead += Number(event.usage.cached_input_tokens) || 0;
      codexTel.reasoningTokens += Number(event.usage.reasoning_output_tokens) || 0;
    }
    if (event.type === "error" || event.type === "turn.failed") failure = String(event.message || event.error?.message || failure);
    if (event.type !== "item.completed") return;
    const item = event.item || {};
    if (item.type === "reasoning" && item.text?.trim()) {
      texts.flush();
      onStep?.({ type: "thinking", text: item.text });
    } else if (item.type === "agent_message" && item.text?.trim()) {
      said = item.text;
      texts.text(item.text);
    } else if (item.type === "mcp_tool_call") {
      texts.flush();
    }
  };
  try {
    const env = customEndpoint ? { HOME: customHome, CODEX_HOME: codexHome, CORA_CUSTOM_KEY: customEndpoint.apiKey } : {};
    const out = await run(bin, args, { input, cwd: workDir, timeoutMs, onLine, env, authEnv: customEndpoint ? customChildEnv() : authEnv, signal });
    signal?.throwIfAborted();
    if (out.timedOut) throw cliFailure(`codex: no answer within ${Math.round(timeoutMs / 1000)}s`, out);
    let text = "";
    try { text = readFileSync(outFile, "utf8"); } catch {}
    // A CLI that exits badly after the agent has answered still has an answer to give.
    if (out.code !== 0 && !text.trim() && said.trim()) text = said;
    // stdout is the event stream: dumping its last lines reports JSON, not a reason.
    if (out.code !== 0 && !text.trim()) throw cliFailure(`codex: ${(failure || out.stderr).trim().split("\n").slice(-3).join(" ").slice(0, 240) || `exited with ${out.code} and said nothing`}`, out);
    texts.finish(text);
    return { text, usage: used, telemetry: codexTel };
  } finally {
    rmSync(outFile, { force: true });
    if (customDir) rmSync(customDir, { recursive: true, force: true });
  }
}

/** The owner's Claude Code and Cursor setup Grok would otherwise bring along: agents, hooks, MCP servers, rules, skills. */
const GROK_IMPORTS = ["CLAUDE", "CURSOR"].flatMap((source) => ["AGENTS", "HOOKS", "MCPS", "RULES", "SKILLS"].map((kind) => `GROK_${source}_${kind}_ENABLED`));

/**
 * Grok's config for Cora's runs: only Cora's MCP server, whose session arrives
 * per run through ${...} placeholders Grok fills in from the environment, so
 * runs in parallel share it.
 */
export function grokConfig({ customEndpoint = null } = {}) {
  const lines = [
    "# Written by Cora: Grok Build runs Cora's agents with Cora's tools only.",
    "[mcp_servers.cora]",
    `command = ${tomlString(process.execPath)}`,
    `args = [${tomlString(MCP_SCRIPT)}]`,
    'env = { CORA_BRIDGE_URL = "${CORA_BRIDGE_URL}", CORA_BRIDGE_TOKEN = "${CORA_BRIDGE_TOKEN}" }',
  ];
  if (customEndpoint) {
    const apiBackend = customEndpoint.protocol === "anthropic" ? "messages" : "chat_completions";
    const baseUrl = `${String(customEndpoint.baseUrl).replace(/\/+$/, "")}/v1`;
    lines.push(
      "",
      "[model.cora-custom]",
      `model = ${tomlString(customEndpoint.model)}`,
      `base_url = ${tomlString(baseUrl)}`,
      `api_backend = ${tomlString(apiBackend)}`,
      'env_key = "CORA_CUSTOM_KEY"',
      ...(customEndpoint.context > 0 ? [`context_window = ${Math.floor(customEndpoint.context)}`] : []),
    );
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * mise's own folders, as the owner's HOME would give them. On Omarchy `grok` is a
 * mise wrapper (`mise x npm:@xai-official/grok -- grok`): with the empty HOME a turn
 * runs in, mise would look for its tools there and refuse to start.
 */
function miseFolders() {
  const under = (variable, fallback) => join(process.env[variable] || join(homedir(), fallback), "mise");
  return {
    MISE_CONFIG_DIR: process.env.MISE_CONFIG_DIR || under("XDG_CONFIG_HOME", ".config"),
    MISE_DATA_DIR: process.env.MISE_DATA_DIR || under("XDG_DATA_HOME", ".local/share"),
    MISE_STATE_DIR: process.env.MISE_STATE_DIR || under("XDG_STATE_HOME", ".local/state"),
    MISE_CACHE_DIR: process.env.MISE_CACHE_DIR || under("XDG_CACHE_HOME", ".cache"),
  };
}

/**
 * One agent turn on Grok Build. Grok has no per-run MCP flag and keeps every session
 * on disk, prompts and a search index included, so each turn gets a Grok home of its
 * own that is gone when the turn ends: Cora's MCP server in its config.toml, the
 * account's login read where it lives (GROK_AUTH_PATH), so turns on one account run
 * side by side and the machine's own login works without a copy. An empty HOME and
 * the import switches keep the owner's Claude and Cursor setup out, and search_tool
 * and use_tool are its only tools: through them the model reaches Cora's and nothing
 * else. `home` keeps what Grok last said it can run, for the model list.
 */
export async function runGrok({ bin, model, system, prompt, mcp, toolNames, workDir, timeoutMs, onStep, effort = "", authEnv, residentAuth = false, home, customEndpoint = null, signal }) {
  if (!customEndpoint && (!authEnv || (!authEnv.GROK_HOME && !residentAuth))) throw new Error("subscription da collegare");
  const id = randomBytes(6).toString("hex");
  const runHome = join(workDir, `grok-${id}`);
  const auth = customEndpoint ? join(runHome, "no-auth.json") : join(authEnv.GROK_HOME || join(homedir(), ".grok"), "auth.json");
  const empty = join(runHome, "home");
  mkdirSync(empty, { recursive: true, mode: 0o700 });
  writeFileSync(join(runHome, "config.toml"), grokConfig({ customEndpoint }), { mode: 0o600 });
  const promptFile = join(runHome, "prompt.md");
  writeFileSync(promptFile, prompt, { mode: 0o600 });
  const args = [
    "--prompt-file", promptFile, "--output-format", "streaming-messages-json", "-m", customEndpoint ? "cora-custom" : model,
    "--system-prompt-override", system, "--tools", "search_tool,use_tool", "--always-approve",
    "--no-auto-update", "--no-memory", "--no-subagents", "--disable-web-search",
    ...(effort ? ["--effort", effort] : []),
  ];
  const tools = mcp && toolNames.length;
  const env = {
    HOME: empty, GROK_HOME: runHome, GROK_AUTH_PATH: auth, GROK_DISABLE_AUTOUPDATER: "1", GROK_MEMORY: "0", ...miseFolders(),
    ...Object.fromEntries(GROK_IMPORTS.map((name) => [name, "0"])),
    ...(customEndpoint ? { CORA_CUSTOM_KEY: customEndpoint.apiKey } : {}),
    CORA_BRIDGE_URL: tools ? mcp.url : "", CORA_BRIDGE_TOKEN: tools ? mcp.token : "",
  };
  const stream = messageStream(onStep);
  try {
    const out = await run(bin, args, { cwd: workDir, timeoutMs, onLine: stream.onLine, env, authEnv: customEndpoint ? customChildEnv() : authEnv, signal });
    signal?.throwIfAborted();
    if (out.timedOut) throw cliFailure(`grok: no answer within ${Math.round(timeoutMs / 1000)}s`, out);
    return stream.answer("grok", out);
  } finally {
    if (home && !customEndpoint) {
      try {
        mkdirSync(home, { recursive: true, mode: 0o700 });
        copyFileSync(join(runHome, "models_cache.json"), join(home, "models_cache.json"));
      } catch {}
    }
    rmSync(runHome, { recursive: true, force: true });
  }
}

/** Muse Code with nothing of its own: no built-in tools, rules from other agents, reminder agents, web or session log. */
const MUSE_FLAGS = [
  "--json", "--preset", "empty", "--no-foreign-personal-context", "--disable-reminders", "--disable-request-user-input",
  "--disable-web-tools", "--no-session-log", "--approval-mode", "never",
  // Meta trains on a subscriber's turns unless told not to.
  "--contributor-mode", "off",
];

/**
 * One agent turn on Muse Code, one-shot. Cora's system prompt replaces Muse's own,
 * and its MCP server is handed over for this run only, so the account's settings
 * never change. Credentials stay in a file: on a Mac a service cannot always
 * reach the Keychain, and on Linux the file is all there is.
 */
export async function runMuse({ bin, model, system, prompt, mcp, toolNames, workDir, timeoutMs, onStep, effort = "", authEnv, residentAuth = false, signal }) {
  if (!authEnv || (!authEnv.XDG_CONFIG_HOME && !residentAuth)) throw new Error("subscription da collegare");
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const id = randomBytes(6).toString("hex");
  const promptFile = join(workDir, `muse-${id}.md`);
  writeFileSync(promptFile, prompt, { mode: 0o600 });
  const tools = mcp && toolNames.length;
  const server = { command: process.execPath, args: [MCP_SCRIPT], env: { CORA_BRIDGE_URL: "${CORA_BRIDGE_URL}", CORA_BRIDGE_TOKEN: "${CORA_BRIDGE_TOKEN}" } };
  const args = [
    "exec", ...MUSE_FLAGS, "--model", model, ...(effort ? ["--reasoning-effort", effort] : []),
    "-c", `run.system_prompt=${JSON.stringify(system)}`,
    ...(tools ? ["--trust-workspace", "-c", `mcpServers.cora=${JSON.stringify(server)}`] : []),
    "--prompt-file", promptFile,
  ];
  const env = { MUSE_NO_AUTO_UPDATE: "1", ...(residentAuth ? {} : { TBH_CREDENTIAL_BACKEND: "file" }), ...(tools ? { CORA_BRIDGE_URL: mcp.url, CORA_BRIDGE_TOKEN: mcp.token } : {}) };
  const texts = textSteps(onStep);
  let said = "";
  let answer = null;
  let failure = "";
  const used = { in: 0, out: 0 };
  const museTel = { cacheRead: 0, reasoningTokens: 0 };
  const onLine = (line) => {
    const event = JSON.parse(line);
    const payload = event.payload || {};
    const type = String(event.payload_type || "");
    if (type === "run.output.delta") said += payload.text || "";
    else if (type === "task.lifecycle.proposed" && String(payload.event?.task_kind || "").startsWith("tool.")) {
      // What it wrote before reaching for a tool was its reasoning, not the answer.
      if (said.trim()) texts.text(said);
      said = "";
      texts.flush();
    } else if (type === "task.lifecycle.failed") failure = String(payload.event?.reason || failure);
    else if (type === "run.usage") {
      for (const item of payload.models || []) {
        used.in += Number(item.input_tokens) || 0;
        used.out += (Number(item.output_tokens) || 0) + (Number(item.reasoning_tokens) || 0);
        museTel.reasoningTokens += Number(item.reasoning_tokens) || 0;
        museTel.cacheRead += Number(item.cache_read_tokens || item.cached_tokens) || 0;
      }
    } else if (type.startsWith("run.terminal.")) {
      if (payload.terminal === "completed") answer = String(payload.text ?? said);
      else failure = String(payload.reason || payload.terminal || failure);
    }
  };
  try {
    const out = await run(bin, args, { cwd: workDir, timeoutMs, onLine, env, authEnv, signal });
    signal?.throwIfAborted();
    if (out.timedOut) throw cliFailure(`muse: no answer within ${Math.round(timeoutMs / 1000)}s`, out);
    // stdout is the event stream; the reason a run stopped is its last line on stderr.
    if (answer === null) throw cliFailure(`muse: ${(failure || out.stderr.trim().split("\n").pop() || "").slice(0, 240) || `exit ${out.code}`}`, out);
    texts.finish(answer);
    return { text: answer, usage: used, telemetry: museTel };
  } finally {
    rmSync(promptFile, { force: true });
  }
}

/**
 * How to start a CLI that npm installed as a Node script (Kimi Code, Pi): with Cora's own Node,
 * as dsh is. A service's PATH may hold an older Node than the one the script needs, and
 * `#!/usr/bin/env node` would pick that one. Anything else (a native build) starts as it is.
 */
export function nodeCli(bin) {
  const found = String(bin).includes("/") ? bin : (process.env.PATH || "").split(":").map((dir) => dir && join(dir, bin)).find((path) => path && existsSync(path));
  if (!found) return { command: bin, args: [] };
  let real = found;
  try { real = realpathSync(found); } catch {}
  return /\.(c|m)?js$/.test(real) ? { command: process.execPath, args: [real] } : { command: found, args: [] };
}

/** The variables Kimi Code fills into an agent file's body: Cora's own text must never be rewritten by them. */
const KIMI_TEMPLATE_VARS = /\$\{(skills|agents_md|cwd|cwd_listing|os|shell|now|additional_dirs_info|base_prompt|plugin_sections|windows_notes|additional_dirs_section|skills_section)\}/g;
// Linux refuses a single argument over 128 KiB: a longer request goes into the agent file instead.
const KIMI_ARG_LIMIT = 96 * 1024;

/** What is linked from the account's Kimi home into a run's own: the login, its refresh lock, the device and the models. */
const KIMI_SHARED = ["credentials", "oauth", "device_id", "config.toml"];

/**
 * The agent file a Kimi Code run starts with: Cora's system prompt is the whole prompt
 * (no Kimi default, workspace AGENTS.md or skills), and the only tools are Cora's.
 */
export function kimiAgentFile({ system, tools = true, request = "" }) {
  const escape = (text) => String(text).replace(KIMI_TEMPLATE_VARS, (match) => `$⁠${match.slice(1)}`);
  return [
    "---",
    "name: cora",
    "description: Agente di Cora con i soli strumenti di Cora",
    `tools: ${tools ? '["mcp__cora__*"]' : "[]"}`,
    "subagents: []",
    "---",
    "",
    escape(system),
    ...(request ? ["", "<richiesta_corrente>", escape(request), "</richiesta_corrente>"] : []),
    "",
  ].join("\n");
}

/**
 * Cora's tools for a Kimi Code turn: the bridge's own MCP endpoint over HTTP, its key the run's
 * token from the environment. A stdio server raced Kimi Code 2.6's first step (the turn often
 * started before the server's tools were attached); an HTTP server is there before Kimi asks.
 */
export function kimiMcpConfig(url) {
  return `${JSON.stringify({ mcpServers: { cora: { url: `${url}/mcp`, bearerTokenEnvVar: "CORA_BRIDGE_TOKEN", startupTimeoutMs: 60000 } } }, null, 2)}\n`;
}

/**
 * How many tools Kimi Code gave the model on a turn's first step, from the session log it keeps
 * in the run's home ("llm config … toolCount=N"); null when it wrote none.
 */
export function kimiFirstStepTools(runHome) {
  const sessions = join(runHome, "sessions");
  let text = "";
  try {
    for (const workspace of readdirSync(sessions)) {
      for (const session of readdirSync(join(sessions, workspace))) {
        try { text += readFileSync(join(sessions, workspace, session, "logs", "kimi-code.log"), "utf8"); } catch {}
      }
    }
  } catch { return null; }
  const first = text.match(/llm config\s+turnStep=\d+\.1\b[^\n]*?\btoolCount=(\d+)/);
  return first ? Number(first[1]) : null;
}

/**
 * The failure Kimi Code wrote in its own session log. Its last stderr line is only
 * "See log: /…", which hides the reason (a 429, a quota, a dead model) from Cora's chain.
 */
export function kimiLastFailure(runHome) {
  const sessions = join(runHome, "sessions");
  let text = "";
  try {
    for (const workspace of readdirSync(sessions)) for (const session of readdirSync(join(sessions, workspace))) {
      try { text += readFileSync(join(sessions, workspace, session, "logs", "kimi-code.log"), "utf8"); } catch {}
    }
  } catch { return ""; }
  const line = text.split("\n").filter((item) => /\bllm request failed\b|\bERROR\b/.test(item)).pop() || "";
  return line.replace(/^\S+\s+/, "").trim();
}

// Kimi Code 2.6 sometimes starts a turn before it has attached a user-level MCP server's
// tools (its session baseline is frozen without them): such a turn ran with no tool at all,
// so it is started again, in a new home, before its answer counts.
const KIMI_TOOL_ATTEMPTS = 3;

/**
 * One agent turn on Kimi Code, one-shot in print mode. Each turn gets a Kimi home of its own,
 * gone when the turn ends, with Cora's MCP server in its mcp.json; the account's login, its
 * refresh lock, device id and model aliases are linked from the account's home, so a refreshed
 * token is the account's for every later turn and parallel turns refresh under the same lock.
 * An empty HOME keeps the owner's ~/.agents (instructions, skills, agents) out.
 */
const KIMI_EFFORTS = new Set(["low", "medium", "high", "max"]);

export function kimiCustomConfig({ protocol, baseUrl, model, context = 0, vision = false }) {
  const type = protocol === "anthropic" ? "anthropic" : "openai";
  const endpointUrl = type === "anthropic"
    ? String(baseUrl).replace(/\/v1\/?$/, "")
    : `${String(baseUrl).replace(/\/+$/, "")}/v1`;
  const caps = vision ? '["tool_use", "image_in"]' : '["tool_use"]';
  return [
    'default_model = "cora-custom"',
    "",
    "[providers.cora-custom]",
    `type = ${tomlString(type)}`,
    `base_url = ${tomlString(endpointUrl)}`,
    'api_key_env = "CORA_CUSTOM_KEY"',
    "",
    "[models.cora-custom]",
    'provider = "cora-custom"',
    `model = ${tomlString(model)}`,
    `max_context_size = ${context > 0 ? Math.floor(context) : 131072}`,
    `capabilities = ${caps}`,
    "",
  ].join("\n");
}

export async function runKimi({ bin, model, system, prompt, mcp, toolNames, workDir, timeoutMs, onStep, effort = "", authEnv, residentAuth = false, customEndpoint = null, signal }) {
  if (!customEndpoint && (!authEnv || (!authEnv.KIMI_CODE_HOME && !residentAuth))) throw new Error("subscription da collegare");
  const tools = Boolean(mcp && toolNames.length);
  for (let attempt = 1; ; attempt += 1) {
    const result = await kimiAttempt({ bin, model, system, prompt, mcp, tools, workDir, timeoutMs, onStep, effort, authEnv, customEndpoint, signal });
    if (!tools || result.toolCount !== 0) return { text: result.text, usage: { in: 0, out: 0 } };
    if (attempt >= KIMI_TOOL_ATTEMPTS) throw new Error("kimi: Cora's tools did not load in Kimi Code");
    onStep?.({ type: "note", text: "Kimi Code è partito senza gli strumenti di Cora: riparto il turno." });
  }
}

async function kimiAttempt({ bin, model, system, prompt, mcp, tools, workDir, timeoutMs, onStep, effort = "", authEnv, customEndpoint = null, signal }) {
  const id = randomBytes(6).toString("hex");
  const runHome = join(workDir, `kimi-${id}`);
  const empty = join(runHome, "home");
  const skills = join(runHome, "skills-none");
  mkdirSync(empty, { recursive: true, mode: 0o700 });
  mkdirSync(skills, { recursive: true, mode: 0o700 });
  if (customEndpoint) {
    writeFileSync(join(runHome, "config.toml"), kimiCustomConfig(customEndpoint), { mode: 0o600 });
  } else {
    const account = authEnv.KIMI_CODE_HOME || join(homedir(), ".kimi-code");
    mkdirSync(join(account, "oauth"), { recursive: true, mode: 0o700 });
    for (const name of KIMI_SHARED) if (existsSync(join(account, name))) symlinkSync(join(account, name), join(runHome, name));
  }
  if (tools) writeFileSync(join(runHome, "mcp.json"), kimiMcpConfig(mcp.url), { mode: 0o600 });
  const inline = Buffer.byteLength(prompt, "utf8") <= KIMI_ARG_LIMIT;
  const agentFile = join(runHome, "cora-agent.md");
  writeFileSync(agentFile, kimiAgentFile({ system, tools, request: inline ? "" : prompt }), { mode: 0o600 });
  const request = inline ? prompt : "Esegui la richiesta corrente riportata alla fine delle tue istruzioni, in <richiesta_corrente>.";
  const args = ["-p", request, "--output-format", "stream-json", "-m", customEndpoint ? "cora-custom" : `kimi-code/${model}`, "--agent-file", agentFile, "--skills-dir", skills];
  const env = {
    HOME: empty, KIMI_CODE_HOME: runHome, KIMI_DISABLE_TELEMETRY: "1", KIMI_CODE_NO_AUTO_UPDATE: "1",
    KIMI_CODE_WATCH: "0", KIMI_CODE_BUILTIN_PRODUCT_SKILLS: "0", KIMI_CODE_GLOBAL_SEARCH: "0",
    CORA_BRIDGE_URL: tools ? mcp.url : "", CORA_BRIDGE_TOKEN: tools ? mcp.token : "",
    ...(customEndpoint ? { CORA_CUSTOM_KEY: customEndpoint.apiKey } : {}),
    // Kimi Code reads the level from its environment; which ones a model has, /models says.
    ...(KIMI_EFFORTS.has(effort) ? { KIMI_MODEL_THINKING_EFFORT: effort } : {}),
  };
  // Steps wait until the attempt is known to have had its tools: a toolless attempt's words are dropped.
  const held = [];
  const texts = textSteps((step) => held.push(step));
  let answer = null;
  let failure = "";
  const onLine = (line) => {
    const message = JSON.parse(line);
    if (message.type === "error") { failure = String(message.message || message.code || "error"); return; }
    if (message.role !== "assistant") return;
    const text = typeof message.content === "string" ? message.content : "";
    if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
      // What it wrote before reaching for a tool was its reasoning, not the answer.
      if (text.trim()) texts.text(text);
      texts.flush();
      for (const step of held.splice(0)) onStep?.(step);
      answer = null;
    } else if (text.trim()) {
      if (answer !== null) texts.text(answer);
      answer = text;
    }
  };
  try {
    const cli = nodeCli(bin);
    const out = await run(cli.command, [...cli.args, ...args], { cwd: workDir, timeoutMs, onLine, env, authEnv: customEndpoint ? customChildEnv() : authEnv, signal });
    signal?.throwIfAborted();
    const toolCount = tools ? kimiFirstStepTools(runHome) : null;
    if (toolCount === 0 && !out.timedOut) return { text: "", toolCount };
    if (out.timedOut) throw cliFailure(`kimi: no answer within ${Math.round(timeoutMs / 1000)}s`, out);
    if (out.code !== 0 || failure) {
      const reported = failure || out.stderr.trim().split("\n").filter(Boolean).pop() || `exit ${out.code}`;
      const reason = kimiLastFailure(runHome) || reported;
      throw cliFailure(`kimi: ${reason.slice(0, 240)}`, out);
    }
    if (answer === null) throw cliFailure("kimi: returned no content", out);
    // A model that writes its tool call out as text instead of calling it said nothing usable: a retry, not an answer.
    if (/<\|open\|>\s*tools?\b/.test(answer)) throw cliFailure("kimi: returned no content (a tool call came back as text)", out);
    texts.finish(answer);
    for (const step of held.splice(0)) onStep?.(step);
    return { text: answer.trim(), toolCount };
  } finally {
    // Links are removed as links: the account's own files stay.
    rmSync(runHome, { recursive: true, force: true });
  }
}

/** Pi's thinking levels for Cora's efforts. */
const PI_THINKING = { off: "off", none: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };

/**
 * Pi's agent dir for one run: Cora's MCP server with its tools declared to the model, no
 * code mode, and the endpoint the model is reached through. Ollama Cloud is an
 * OpenAI-compatible endpoint Pi has no provider for; Kimi's subscription goes through
 * Cora's relay, which adds the account's token.
 */
export function piFiles({ backend, model, tools = true, bridgeUrl = "", relayUrl = "", ollamaUrl = "https://ollama.com/v1", orcaUrl = "https://api.orcarouter.ai/v1", vision = false, contextWindow = 0, customEndpoint = null }) {
  // Cora's tools over HTTP from the run's own bridge, as for Kimi Code: no server process to start, its key from the environment.
  const mcp = tools ? { autoEnableCodemode: false, mcpServers: { cora: { url: `${bridgeUrl}/mcp`, headers: { Authorization: "Bearer ${CORA_BRIDGE_TOKEN}" }, exposure: "direct", timeout: 3600 } } } : { autoEnableCodemode: false, mcpServers: {} };
  const providers = {};
  if (backend === "ollama") {
    providers.ollama = { baseUrl: ollamaUrl, api: "openai-completions", apiKey: "${CORA_PI_KEY}", models: [{ id: model, name: model, input: vision ? ["text", "image"] : ["text"], reasoning: true, contextWindow: 131072, maxTokens: 32768 }] };
  }
  // This machine's Ollama: the same OpenAI-compatible endpoint on its own address, holding what the model really holds.
  if (backend === "local") {
    const window = contextWindow > 0 ? contextWindow : 131072;
    providers["ollama-local"] = { baseUrl: ollamaUrl, api: "openai-completions", apiKey: "${CORA_PI_KEY}", models: [{ id: model, name: model, input: vision ? ["text", "image"] : ["text"], reasoning: true, contextWindow: window, maxTokens: Math.min(32768, Math.floor(window / 2)) }] };
  }
  if (backend === "orcarouter") {
    const window = contextWindow > 0 ? contextWindow : 131072;
    providers["cora-orcarouter"] = {
      baseUrl: String(orcaUrl || "https://api.orcarouter.ai/v1").replace(/\/+$/, ""),
      api: "openai-completions",
      apiKey: "${CORA_PI_KEY}",
      models: [{ id: model, name: model, input: vision ? ["text", "image"] : ["text"], reasoning: true, contextWindow: window, maxTokens: Math.min(32768, Math.floor(window / 2)) }],
    };
  }
  if (backend === "custom" && customEndpoint) {
    const window = contextWindow > 0 ? contextWindow : (customEndpoint.context > 0 ? customEndpoint.context : 131072);
    const isAnthropic = customEndpoint.protocol === "anthropic";
    providers["cora-custom"] = {
      baseUrl: isAnthropic ? String(customEndpoint.baseUrl).replace(/\/v1\/?$/, "") : `${String(customEndpoint.baseUrl).replace(/\/+$/, "")}/v1`,
      api: isAnthropic ? "anthropic-messages" : "openai-completions",
      apiKey: "${CORA_PI_KEY}",
      models: [{ id: model, name: model, input: vision ? ["text", "image"] : ["text"], reasoning: true, contextWindow: window, maxTokens: Math.min(32768, Math.floor(window / 2)) }],
    };
  }
  if (backend === "kimi") providers["kimi-coding"] = { baseUrl: `${relayUrl}/v1` };
  return { "mcp.json": mcp, "models.json": { providers }, "settings.json": { quietStartup: true, telemetry: false } };
}

/** The provider Pi knows each Cora end by. */
const PI_PROVIDERS = { deepseek: "deepseek", ollama: "ollama", local: "ollama-local", orcarouter: "cora-orcarouter", kimi: "kimi-coding", anthropic: "anthropic", "openai-codex": "openai-codex", custom: "cora-custom" };
/** The services a Pi account signs in to itself: their login lives in the account's auth.json. */
const PI_ACCOUNT_SERVICES = ["anthropic", "openai-codex"];

/**
 * One agent turn on Pi, over its RPC mode: the prompt goes on stdin, so no length limit,
 * and the events give its thoughts, text and usage. Pi gets an agent dir of its own for the
 * run (never the owner's ~/.pi), no session, extensions, skills, templates or context files,
 * and only Cora's tools. The key reaches only this child.
 */
export async function runPi({ bin, model, system, prompt, mcp, toolNames, workDir, timeoutMs, onStep, onUsage, onCall = null, effort = "", apiKey = "", relay = null, agentDir: accountDir = "", vision = false, ollamaUrl, orcaUrl = "https://api.orcarouter.ai/v1", contextWindow = 0, customEndpoint = null, signal }) {
  const slash = String(model).indexOf("/");
  const backend = slash > 0 ? model.slice(0, slash) : "";
  const name = slash > 0 ? model.slice(slash + 1) : "";
  if (!PI_PROVIDERS[backend] || !name) throw new Error(`pi: modello non valido (${model})`);
  const signedIn = PI_ACCOUNT_SERVICES.includes(backend);
  if (backend === "kimi" ? !relay?.url : signedIn ? !accountDir || !existsSync(join(accountDir, "auth.json")) : !apiKey) {
    throw new Error(backend === "kimi" || signedIn ? "subscription da collegare" : "chiave API non trovata");
  }
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const id = randomBytes(6).toString("hex");
  const runHome = join(workDir, `pi-${id}`);
  const agentDir = join(runHome, "agent");
  const empty = join(runHome, "home");
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  mkdirSync(empty, { recursive: true, mode: 0o700 });
  const tools = Boolean(mcp && toolNames.length);
  for (const [file, value] of Object.entries(piFiles({ backend, model: name, tools, bridgeUrl: tools ? mcp.url : "", relayUrl: relay?.url || "", ollamaUrl, orcaUrl, vision, contextWindow, customEndpoint }))) {
    writeFileSync(join(agentDir, file), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  }
  // The account's login is linked, not copied: Pi refreshes it in place under a lock on the real file.
  if (signedIn) symlinkSync(join(accountDir, "auth.json"), join(agentDir, "auth.json"));
  const systemFile = join(runHome, "system.md");
  writeFileSync(systemFile, system, { mode: 0o600 });
  const args = [
    "--mode", "rpc", "--no-session", "--no-extensions", ...(tools ? ["-e", "builtin:mcp"] : []), "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
    "--no-approve", "--offline", "--system-prompt", systemFile, "--provider", PI_PROVIDERS[backend], "--model", name,
    ...(tools ? ["--tools", "mcp__cora__*"] : ["--no-tools"]),
    ...(PI_THINKING[effort] ? ["--thinking", PI_THINKING[effort]] : []),
  ];
  const key = backend === "kimi" ? relay.token : apiKey;
  const env = {
    HOME: empty, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0",
    ...(signedIn ? {} : backend === "deepseek" ? { DEEPSEEK_API_KEY: key } : backend === "kimi" ? { KIMI_API_KEY: key } : { CORA_PI_KEY: key }),
    CORA_BRIDGE_URL: tools ? mcp.url : "", CORA_BRIDGE_TOKEN: tools ? mcp.token : "",
  };
  const texts = textSteps(onStep);
  const used = { in: 0, out: 0 };
  let answer = "";
  let failure = "";
  let settled = false;
  let accepted = false;
  let stepStartedAt = Date.now();
  const onLine = (line, io) => {
    const event = JSON.parse(line);
    if (event.type === "response" && event.command === "prompt") {
      if (!event.success) { failure = String(event.error || "prompt refused"); io.close(); }
      else if (event.data?.disposition === "handled") { failure = "prompt handled without a run"; io.close(); }
      else accepted = true;
      return;
    }
    if (event.type === "message_start" && event.message?.role === "assistant") {
      stepStartedAt = Date.now();
      return;
    }
    if (event.type === "tool_execution_end") {
      stepStartedAt = Date.now();
      return;
    }
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const message = event.message;
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const block of blocks) {
        if (block.type === "thinking" && String(block.thinking || "").trim()) { texts.flush(); onStep?.({ type: "thinking", text: String(block.thinking) }); }
      }
      const text = blocks.filter((block) => block.type === "text").map((block) => block.text || "").join("").trim();
      const calls = blocks.some((block) => block.type === "toolCall");
      if (calls) { if (text) texts.text(text); texts.flush(); answer = ""; }
      else if (text) { if (answer) texts.text(answer); answer = text; }
      if (message.stopReason === "error" || message.stopReason === "aborted") failure = String(message.errorMessage || message.stopReason);
      else if (!calls && message.stopReason !== "toolUse") failure = "";
      const usage = message.usage || {};
      const step = { in: (Number(usage.input) || 0) + (Number(usage.cacheRead) || 0) + (Number(usage.cacheWrite) || 0), out: Number(usage.output) || 0 };
      used.in += step.in;
      used.out += step.out;
      const stepEndedAt = Date.now();
      if (typeof onCall === "function") {
        const stepDurationMs = Math.max(0, stepEndedAt - stepStartedAt);
        const stepTokS = step.out > 0 && stepDurationMs >= 50 ? Math.round((step.out / (stepDurationMs / 1000)) * 100) / 100 : null;
        const failedStep = message.stopReason === "error" || message.stopReason === "aborted";
        try {
          onCall({
            callKind: "step",
            startedAt: stepStartedAt,
            endedAt: stepEndedAt,
            durationMs: stepDurationMs,
            genMs: stepDurationMs,
            tokensIn: step.in,
            tokensOut: step.out,
            tokensCached: Number(usage.cacheRead) || 0,
            tokSGen: stepTokS,
            tokSSource: stepTokS ? "http_measured" : "none",
            status: failedStep ? (message.stopReason === "aborted" ? "aborted" : "error") : "ok",
            error: failedStep ? String(message.errorMessage || message.stopReason || "") : "",
          });
        } catch {}
      }
      stepStartedAt = stepEndedAt;
    }
    if (event.type === "agent_settled") { settled = true; io.close(); }
  };
  try {
    const cli = nodeCli(bin);
    const out = await run(cli.command, [...cli.args, ...args], {
      cwd: workDir, timeoutMs, onLine, env, authEnv: customEndpoint ? customChildEnv() : undefined, signal,
      interactive: (io) => io.write({ id: "cora-prompt", type: "prompt", message: prompt }),
    });
    signal?.throwIfAborted();
    if (out.timedOut) throw cliFailure(`pi: no answer within ${Math.round(timeoutMs / 1000)}s`, out);
    if (failure) throw cliFailure(`pi: ${failure.slice(0, 240)}`, out);
    if (!accepted || !settled) throw cliFailure(`pi: ${(out.stderr.trim().split("\n").filter(Boolean).pop() || `exit ${out.code}`).slice(0, 240)}`, out);
    if (!answer) throw cliFailure("pi: returned no content", out);
    texts.finish(answer);
    return { text: answer, usage: used };
  } finally {
    rmSync(runHome, { recursive: true, force: true });
  }
}
