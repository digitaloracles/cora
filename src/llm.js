import { recoverHarness } from "./thread-sessions.js";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { freemem, homedir } from "node:os";
import { join } from "node:path";
import { runClaude, runCodex, runDeepSeek, runGemini, runGrok, runHermes, runKimi, runMistral, runMuse, runPi, runQwen } from "./cli.js";
import { isSubscriptionProvider, subscriptionProviderOf } from "./harnesses.js";
import { DEEPSEEK_CATALOG, DSH_PLACES, HERMES_ENDS, HERMES_KEY_LABELS, MISTRAL_CATALOG, dshPlace, hermesKeyBackend, hermesRemoteModel, mistralKeyModels, modelKeyBackend } from "./hermes-keys.js";
import { imageMime } from "./images.js";
import { LOCAL_CATALOG, machineInfo, ollamaBinary, runOllamaSetup, setupState } from "./ollama-setup.js";
import { CUSTOM_CLI_HARNESSES, CUSTOM_HARNESS_LABELS, anthropicUrl, defaultAuthHeader, harnessSupportsCustomProtocol, openaiUrl, parseCustomModelId, startCustomEndpointProxy } from "./custom-endpoints.js";
import { emptyMeter, routerUsage } from "./usage.js";
import { buildLlmCallRecord, computeCliTurnCall, createHttpStreamMeter, extractCostUsd, parseModelRoute } from "./llm-telemetry.js";
import { GENERIC_EFFORTS, PI_EFFORTS, clampEffort, claudeLabel, codexEfforts, geminiVariant, grokEfforts, mistralEfforts, normalizeClaudeModels } from "./reasoning.js";

const RESTART_NOTE = "[Cora] Your previous attempt at this turn was stopped halfway to update the harness you run on. Check what you already did (messages, files, tool results) before repeating any action, then continue from where you were.";
const REQUEST_TIMEOUT_MS = 240000;

/**
 * Failures worth trying again: a model at capacity, a rate limit, a connection
 * that broke, a CLI that answered nothing. Never a refusal or a bad request,
 * which would fail the same way for ever.
 */
const TRANSIENT = /\b(at capacity|capacity|rate.?limit|too many requests|429|50[0234]|overloaded|unavailable|temporar\w*|try again)\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|fetch failed|network|timed out|no answer within|returned no content|exited with \d+ and said nothing/i;
// The provider turned the request away before anything ran: trying again is free, even inside a recoverable harness turn.
const BUSY = /\b(at capacity|rate.?limit|too many requests|429|overloaded)\b/i;
const RETRIES = 2;
/** The largest context we ask a local model for: more is rarely worth the memory it eats. */
const MAX_CONTEXT = 32_768;
// Hermes refuses a model that holds less, and says so only once the turn is under way.
export const HERMES_MIN_CONTEXT = 64_000;
export const HERMES_TOO_SHORT = "troppo poco contesto per Hermes, che ne vuole almeno 64K";
const RETRY_WAIT_MS = 4000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The cards in this machine, asked of nvidia-smi. A host without one answers
 * nothing and that is a fact, not a failure: a Mac has no card to report here.
 */
const isLocalUrl = (value) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/i.test(String(value || ""));

// Keep the HTTP origin even when a provider's JSON body replaces the status in the message.
function modelHttpError(response, message) {
  const error = new Error(message);
  if (response.status === 404) error.code = "MODEL_HTTP_404";
  return error;
}

/** Ollama refuses a model it cannot read yet: that deserves the real sentence, not a number. */
function pullFailure(status, text) {
  if (status === 412 || /newer version of ollama/i.test(text)) return "questo modello richiede un Ollama più recente di quello installato";
  if (status === 404 || /not found|unknown model/i.test(text)) return "questo modello non esiste nella libreria di Ollama";
  if (/no space|disk/i.test(text)) return "spazio su disco finito";
  return String(text || `errore ${status}`).slice(0, 200);
}

/**
 * Install a model on one of this machine's Ollama servers. Ollama does the whole
 * setup itself; this only follows the download and says how far it got.
 */
export async function pullModel(url, name, onProgress = () => {}) {
  let response;
  try {
    response = await fetch(`${url}/api/pull`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: name, stream: true }),
    });
  } catch (error) {
    return { ok: false, error: `non raggiungo Ollama: ${error.message}` };
  }
  if (!response.ok || !response.body) return { ok: false, error: pullFailure(response.status, await response.text().catch(() => "")) };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let failure = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.error) failure = pullFailure(200, event.error);
      else onProgress({ status: String(event.status || ""), completed: Number(event.completed) || 0, total: Number(event.total) || 0 });
    }
  }
  return failure ? { ok: false, error: failure } : { ok: true };
}

export function graphicsCards({ bin = "nvidia-smi", timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, ["--query-gpu=index,uuid,name,memory.total,memory.used,utilization.gpu", "--format=csv,noheader,nounits"], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve([]);
      return;
    }
    let out = "";
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve([]); }, timeoutMs);
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("error", () => { clearTimeout(timer); resolve([]); });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(out.split("\n").map((line) => line.split(",").map((part) => part.trim())).filter((parts) => parts.length >= 6 && parts[2]).map((parts) => ({
        index: Number(parts[0]) || 0,
        uuid: parts[1],
        name: parts[2],
        memoryTotal: Number(parts[3]) || 0,
        memoryUsed: Number(parts[4]) || 0,
        load: Number(parts[5]) || 0,
      })));
    });
  });
}

const MiB = 1_048_576;

/** One read of a macOS tool: its text, or nothing when it is missing or slow. */
function readCommand(bin, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    try {
      execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 * MiB }, (error, stdout) => resolve(error ? "" : String(stdout)));
    } catch {
      resolve("");
    }
  });
}

/**
 * How much of the unified memory Metal lets the GPU take: the limit the owner set
 * with iogpu.wired_limit_mb, otherwise the share macOS grants by default (about
 * two thirds up to 32 GB, three quarters above), which is what Ollama plans with.
 */
export function metalBudgetMib(ramMib, wiredLimitMib = 0) {
  if (wiredLimitMib > 0) return Math.min(wiredLimitMib, ramMib);
  return Math.floor(ramMib * (ramMib > 32 * 1024 ? 0.75 : 2 / 3));
}

/** The pages macOS can hand over right now: free, plus the inactive and speculative it drops at once. */
export function availableFromVmStat(text) {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1]) || 16384;
  const pages = (label) => Number(new RegExp(`^Pages ${label}:\\s+(\\d+)`, "m").exec(text)?.[1]) || 0;
  if (!/Pages free:/.test(text)) return null;
  return (pages("free") + pages("inactive") + pages("speculative")) * pageSize;
}

/**
 * How much of the machine's own memory a model could take now, in MiB: what a machine with no card runs
 * its models in. On a Mac vm_stat counts the pages the system hands back at once, which free memory leaves out.
 */
export async function machineAvailable({ platform = process.platform, run = readCommand, free = freemem } = {}) {
  if (platform === "darwin") {
    const available = availableFromVmStat(await run("/usr/bin/vm_stat", []));
    if (available !== null) return Math.round(available / MiB);
  }
  return Math.round(free() / MiB);
}

/**
 * An Apple M chip seen as the card it is: its GPU runs the models through Metal on
 * the same memory as everything else, so what a model can use is the Metal share
 * of the RAM less what the rest of the Mac holds now.
 */
export async function appleSilicon({ platform = process.platform, arch = process.arch, run = readCommand } = {}) {
  if (platform !== "darwin" || arch !== "arm64") return [];
  const [sysctl, vmStat, profile, accelerator] = await Promise.all([
    run("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string", "hw.memsize"]),
    run("/usr/bin/vm_stat", []),
    run("/usr/sbin/system_profiler", ["SPDisplaysDataType", "-json"], 8000),
    run("/usr/sbin/ioreg", ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"]),
  ]);
  const [brand = "", memsize = ""] = sysctl.split("\n").map((line) => line.trim());
  const ramBytes = Number(memsize) || 0;
  if (!ramBytes) return [];
  const wiredLimit = Number((await run("/usr/sbin/sysctl", ["-n", "iogpu.wired_limit_mb"])).trim()) || 0;
  let gpu = null;
  try { gpu = (JSON.parse(profile).SPDisplaysDataType || []).find((item) => item.sppci_device_type === "spdisplays_gpu") || null; } catch {}
  const name = String(gpu?.sppci_model || brand || "Apple silicon").trim();
  const ramMib = Math.round(ramBytes / MiB);
  const budget = metalBudgetMib(ramMib, wiredLimit);
  const available = availableFromVmStat(vmStat);
  const freeMib = available === null ? budget : Math.min(budget, Math.round(available / MiB));
  return [{
    index: 0,
    uuid: "apple-silicon",
    name,
    memoryTotal: budget,
    memoryUsed: budget - freeMib,
    load: Number(/"Device Utilization %"=(\d+)/.exec(accelerator)?.[1]) || 0,
    unified: true,
    ram: ramMib,
    gpuCores: Number(gpu?.sppci_cores) || 0,
  }];
}

/** The cards that run local models here: NVIDIA ones, or the GPU of an Apple M chip. */
export async function localGraphics({ platform = process.platform, arch = process.arch } = {}) {
  if (platform === "darwin" && arch === "arm64") return appleSilicon({ platform, arch });
  return graphicsCards();
}

export const PROVIDERS = {
  claude: "Claude (abbonamento)",
  codex: "ChatGPT (abbonamento)",
  grok: "Grok (abbonamento)",
  muse: "Meta Muse (abbonamento)",
  gemini: "Gemini (abbonamento)",
  kimi: "Kimi (abbonamento)",
  qwen: "Qwen (abbonamento)",
  mistral: "Mistral (abbonamento o chiave)",
  ollama: "Ollama Cloud",
  orcarouter: "OrcaRouter",
  custom: "Endpoint custom",
  hermes: "Hermes Agent",
  deepseek: "DeepSeek Harness",
  pi: "Pi",
};

/** Routers that speak the OpenAI chat format: every model behind one key, run on the Cora harness. */
const ROUTERS = {
  orcarouter: { label: "OrcaRouter", auto: "orcarouter/auto" },
};

/** An Ollama name that answers from the cloud, not from this machine: name:cloud, name:tag-cloud. */
const CLOUD_NAME = /(^|[:-])cloud$/i;

/** What DeepSeek Harness's places besides DeepSeek are called on its models. */
const DSH_VIA = { ollama: "Ollama Cloud", martllm: "MartLLM", mistral: "Mistral", orcarouter: "OrcaRouter" };

/** Model families that take images, for routers whose model list does not say. */
const VISION = /(gpt-4o|gpt-4\.1|gpt-5|o3|o4|claude|gemini|grok-4|pixtral|vision|-vl|llava|qwen.*vl)/i;

// The models DeepSeek's API and dsh both answer as.
const DEEPSEEK_MODELS = DEEPSEEK_CATALOG;

/**
 * MartLLM's chat catalog, as Hermes sees it: every model that answers on /v1/chat/completions
 * and takes tools (an agent without tools can do nothing), with what it can do. Ids keep their
 * vendor (`deepseek/deepseek-v4.1-flash`). A model not on sale now stays in the list, marked.
 */
export function martllmChatModels(data) {
  return (Array.isArray(data?.data) ? data.data : [])
    .filter((model) => model?.id && (model.type || "chat") === "chat" && model.supports_tools !== false
      && (!Array.isArray(model.endpoints) || model.endpoints.includes("/v1/chat/completions")))
    .map((model) => ({
      name: String(model.id), label: String(model.display_name || model.id),
      tools: model.supports_tools !== false, vision: Boolean(model.supports_vision), reasoning: Boolean(model.supports_reasoning),
      available: model.available !== false,
      context: Number(model.context_length || model.top_provider?.context_length) || 0,
    }));
}

/** Why a MartLLM model cannot run an agent now, or "" when it can. */
export function martllmBlocked(model) {
  if (model.available === false) return MARTLLM_UNAVAILABLE;
  if (model.context && model.context < HERMES_MIN_CONTEXT) return HERMES_TOO_SHORT;
  return "";
}
const MARTLLM_UNAVAILABLE = "MartLLM non lo offre in questo momento";

// Claude Code 2.1 gives every one of them low…max, none switched off; its answer to initialize, when there is one, wins.
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_MODELS = [
  { name: "claude-opus-5-5", label: "Opus 5.5" },
  { name: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { name: "claude-haiku-5-5", label: "Haiku 5.5" },
  { name: "claude-fable-5-2", label: "Fable 5.2" },
  { name: "claude-fable-5-1", label: "Fable 5.1" },
].map((model) => ({ ...model, efforts: CLAUDE_EFFORTS }));

/** A catalog row's levels, carried as they are onto the model Cora lists. */
const effortFields = (model) => ({
  ...(Array.isArray(model?.efforts) ? { efforts: model.efforts } : {}),
  ...(model?.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
});

/**
 * The levels of the models whose harness reaches another's: Hermes and Pi take the levels of
 * the model behind them (DeepSeek's, Kimi's, Ollama's, a Claude or ChatGPT account's), the
 * routers the generic three when the model declares reasoning. Pi has no ultra, Hermes no off.
 */
export function deriveEfforts(models) {
  const byId = new Map(models.map((model) => [model.id, model]));
  const deepseek = new Map(DEEPSEEK_CATALOG.map((model) => [model.name, model]));
  const ollama = (name) => {
    const known = byId.get(`ollama/${name}`) || byId.get(`ollama/${name.replace(/[:-]cloud$/i, "")}`);
    return known ? (known.thinking ? GENERIC_EFFORTS : []) : GENERIC_EFFORTS;
  };
  for (const model of models) {
    if (Array.isArray(model.efforts)) continue;
    const { provider, name } = splitModel(model.id);
    let source;
    if (provider === "ollama") source = { efforts: model.thinking ? GENERIC_EFFORTS : [] };
    else if (ROUTERS[provider]) source = { efforts: model.reasoning ? GENERIC_EFFORTS : [] };
    else if (provider === "deepseek") source = deepseek.get(name);
    else if (provider === "hermes" || provider === "pi") {
      const slash = name.indexOf("/");
      const head = slash > 0 ? name.slice(0, slash) : "";
      const rest = slash > 0 ? name.slice(slash + 1) : name;
      if (head === "deepseek") source = deepseek.get(rest);
      else if (head === "kimi") source = byId.get(`kimi/${rest}`);
      else if (head === "anthropic") source = byId.get(`claude/${rest}`) || { efforts: CLAUDE_EFFORTS };
      else if (head === "openai-codex") source = byId.get(`codex/${rest}`);
      else if (ROUTERS[head]) source = byId.get(`${head}/${rest}`);
      // MartLLM says which models reason: those get the generic levels, the others none.
      else if (head === "martllm") source = { efforts: model.reasoning === false ? [] : GENERIC_EFFORTS };
      else source = { efforts: ollama(head === "ollama" ? rest : name) };
      if (source && provider === "pi" && Array.isArray(source.efforts)) source = { efforts: source.efforts.map((level) => (level === "none" ? "off" : level)).filter((level) => PI_EFFORTS.includes(level)), defaultEffort: source.defaultEffort };
      if (source && provider === "hermes" && Array.isArray(source.efforts)) source = { efforts: source.efforts.map((level) => (level === "off" ? "none" : level)), defaultEffort: source.defaultEffort };
    }
    if (!source || !Array.isArray(source.efforts)) continue;
    model.efforts = source.efforts;
    if (source.defaultEffort && source.efforts.includes(source.defaultEffort)) model.defaultEffort = source.defaultEffort;
  }
  return models;
}

/** What Grok runs when its own cache has not been written yet. */
const GROK_MODELS = [
  { id: "grok-4.7", label: "Grok 4.7" },
  { id: "grok-4.7-build-fast", label: "Grok 4.7 Build Fast" },
  { id: "grok-4.6", label: "Grok 4.6" },
];

/** Muse Code lists its models only inside a session: these are Meta's catalog ids. */
const MUSE_MODELS = [
  { name: "muse-wonder-1.0", label: "Muse Wonder 1.0" },
  { name: "muse-spark-1.3", label: "Muse Spark 1.3" },
];

/** What Kimi Code runs when the account has not listed its models yet: the alias its docs name. */
const KIMI_MODELS = [{ name: "kimi-for-coding", label: "Kimi for Coding", vision: true }];

/**
 * What Antigravity runs before an account lists its models: the Gemini 4 and Claude 5.5 models
 * its CLI ships with, as Cora groups a connected account's `agy models` (one model, its levels).
 */
const GEMINI_MODELS = [
  { name: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
  { name: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { name: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
  { name: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { name: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"], defaultEffort: "high" },
];

/**
 * What Qwen Code runs before an account lists its models: the Qwen Subscription's three, under the
 * ids and with the levels its ACP session gives them (`qwen3.8-max` is the CLI's own default there).
 */
const QWEN_MODELS = ["qwen4-max", "qwen3.8-max", "qwen3.8-flash"]
  .map((name) => ({ name, label: name, efforts: ["none", "low", "medium", "xhigh"], defaultEffort: "medium" }));

/** What Mistral Vibe runs before an account lists its catalog: the two models Vibe ships with, under the ids that catalog gives them. */
const MISTRAL_MODELS = [
  { name: "mistral-large-4-0", label: "Mistral Large 4", vision: true, ...mistralEfforts(["low", "medium", "high"]) },
  { name: "mistral-medium-latest", label: "Mistral Medium 3.5", vision: true, ...mistralEfforts(["off", "high"]) },
];

/** What each subscription CLI can do with a model; which models it runs, its provider says. */
const CLI_TRAITS = {
  claude: { vision: true, thinking: true },
  codex: { vision: true, thinking: true },
  grok: { vision: false, thinking: true },
  muse: { vision: false, thinking: false },
  kimi: { vision: true, thinking: true },
  qwen: { vision: false, thinking: true },
  // Vibe takes a text prompt: images reach the agent through its tools, as image parts of their results.
  mistral: { vision: false, thinking: true },
};

function callId() {
  return `call_${randomBytes(6).toString("hex")}`;
}

export function splitModel(model) {
  const value = String(model || "");
  const slash = value.indexOf("/");
  if (slash < 0) return { provider: "ollama", name: value };
  return { provider: value.slice(0, slash), name: value.slice(slash + 1) };
}

function parseArgs(value) {
  if (value && typeof value === "object") return value;
  try { return JSON.parse(value || "{}"); } catch { return { _raw: String(value) }; }
}

export function onPath(bin) {
  if (bin.includes("/")) return existsSync(bin);
  return (process.env.PATH || "").split(":").some((dir) => dir && existsSync(join(dir, bin)));
}

async function readOpenAiSse(response, { meter = null, onDelta = null } = {}) {
  meter?.onResponse(response.status, response.headers.get("content-type") || "");
  const reader = response.body?.getReader?.();
  if (!reader) return { text: "", thinking: "", usage: {}, streamError: "" };
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let thinking = "";
  let usage = {};
  let streamError = "";
  const handleLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line || !line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let obj;
    try { obj = JSON.parse(payload); } catch { return; }
    if (!obj || typeof obj !== "object") return;
    if (obj.error) {
      streamError = String(obj.error?.message || obj.error || "").slice(0, 200);
      return;
    }
    if (obj.usage && typeof obj.usage === "object") usage = { ...usage, ...obj.usage };
    const delta = obj.choices?.[0]?.delta;
    if (!delta || typeof delta !== "object") return;
    const reason = delta.reasoning_content || delta.reasoning;
    if (typeof reason === "string" && reason) thinking += reason;
    if (typeof delta.content === "string" && delta.content) {
      text += delta.content;
      onDelta?.(delta.content);
    }
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    meter?.push(value);
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      handleLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) handleLine(buffer);
  return { text, thinking, usage, streamError };
}

async function fetchRouterReceipt(router, requestId, { signal = null, timeoutMs = 2000 } = {}) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const receipt = await fetch(`${router.url}/generation?${new URLSearchParams({ id: requestId })}`, {
        headers: { Authorization: `Bearer ${router.key}` },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
      if (receipt.status === 404 && attempt < 2) { await wait(200 * (attempt + 1)); continue; }
      if (receipt.ok) return (await receipt.json())?.data?.total_cost ?? null;
    } catch {}
    break;
  }
  return null;
}

export class LLM {
  constructor({ ollamaUrl, ollamaKey, orcaUrl = "https://api.orcarouter.ai/v1", orcaKey = "", claudeBin = "claude", codexBin = "codex", grokBin = "grok", museBin = "muse", geminiBin = "agy", kimiBin = "kimi", qwenBin = "qwen", mistralBin = "vibe", piBin = "pi", grokHome = "", hermesBin = "hermes", hermesHome = "", hermesBaseUrl = "http://127.0.0.1:11434/v1", hermesEnds = null, deepseekBin = "dsh", deepseekKey = "", deepseekHome = "", martllmKey = "", mistralKey = "", cliWorkDir, bridge, codexModelsFile, subscriptions, library = null, customEndpoints = null, onLlmCall = null }) {
    this.hermes = { bin: hermesBin, home: hermesHome || join(homedir(), ".cora", "hermes-home"), baseUrl: String(hermesBaseUrl).replace(/\/$/, "") };
    const ollamaEnd = { ...HERMES_ENDS.ollama, ...(hermesEnds?.ollama || {}) };
    // A test (or a private endpoint) that only moves the catalog must check the key there too.
    // /api/tags stays public on ollama.com, so the check cannot be that request.
    if (hermesEnds?.ollama?.modelsUrl && !hermesEnds?.ollama?.authUrl) {
      ollamaEnd.authUrl = String(hermesEnds.ollama.modelsUrl).replace(/\/api\/tags(?=$|\?)/, "/api/me");
    }
    this.hermesEnds = {
      ollama: ollamaEnd,
      deepseek: { ...HERMES_ENDS.deepseek, ...(hermesEnds?.deepseek || {}) },
      martllm: { ...HERMES_ENDS.martllm, ...(hermesEnds?.martllm || {}) },
      mistral: { ...HERMES_ENDS.mistral, ...(hermesEnds?.mistral || {}) },
    };
    // MartLLM's space key: Hermes runs its models with it, or with a person's own key.
    this.martllmKey = martllmKey;
    // The space's Mistral API key: Hermes runs Mistral's models on it, unless the agent names a person's key.
    this.mistralKey = mistralKey;
    // A person's own keys, sealed. Empty until the process that owns them attaches them.
    this.credentials = null;
    this.customEndpoints = customEndpoints;
    // DeepSeek Harness runs on the instance's own DeepSeek key, in a DSH_HOME of Cora's.
    this.deepseek = { bin: deepseekBin, key: deepseekKey, home: deepseekHome || join(homedir(), ".cora", "dsh-home") };
    this.ollamaUrl = ollamaUrl;
    this.ollamaKey = ollamaKey;
    this.routers = { orcarouter: { url: String(orcaUrl).replace(/\/$/, ""), key: orcaKey } };
    this.routerErrors = {};
    this.claudeBin = claudeBin;
    this.codexBin = codexBin;
    this.grokBin = grokBin;
    this.museBin = museBin;
    this.geminiBin = geminiBin;
    this.kimiBin = kimiBin;
    this.qwenBin = qwenBin;
    this.mistralBin = mistralBin;
    this.piBin = piBin;
    // Grok's own home for the machine's login: Cora's MCP server lives in its config, never in the owner's.
    this.grokHome = grokHome || join(homedir(), ".cora", "grok-home");
    this.cliWorkDir = cliWorkDir;
    this.bridge = bridge;
    this.subscriptions = subscriptions;
    // The Ollama library, for the list of models to download on this machine.
    this.library = library;
    this.codexModelsFile = codexModelsFile || join(homedir(), ".codex", "models_cache.json");
    this.onLlmCall = typeof onLlmCall === "function" ? onLlmCall : null;
    this.cache = { at: 0, models: [] };
  }

  emitLlmCall(telemetry, model, metric, extra = {}) {
    if (!this.onLlmCall || !telemetry) return null;
    try {
      const route = parseModelRoute(model, { customEndpoints: this.customEndpoints, endpointName: extra.endpointName || telemetry.endpointName || "" });
      const record = buildLlmCallRecord({
        ...route,
        ...telemetry,
        model,
        ...(extra.endpointName ? { endpointName: extra.endpointName } : {}),
        ...(extra.callKind ? { callKind: extra.callKind } : {}),
      }, metric);
      this.onLlmCall(record);
      return record;
    } catch {
      return null;
    }
  }

  /** An Ollama on this machine or this network answers without a key: on-premise has its own GPU. */
  get localOllama() {
    return isLocalUrl(this.ollamaUrl);
  }

  /**
   * Default (primary + fast decision) models for a newly ready subscription provider,
   * using real cached/shipped IDs so a clean install never stays stuck on unconfigured Ollama defaults.
   */
  recommendedModelsFor(provider, service = "") {
    if (provider === "claude") {
      const live = normalizeClaudeModels(this.subscriptions?.cachedModels?.("claude") || []);
      const main = live.find((m) => /sonnet/i.test(m.name))?.name || live[0]?.name || "claude-sonnet-5-5";
      const fast = live.find((m) => /haiku/i.test(m.name))?.name || main;
      return { defaultModel: `claude/${main}`, decisionModel: `claude/${fast}` };
    }
    if (provider === "codex") {
      const models = this.codexModels();
      const first = models[0]?.name || "gpt-6-sol";
      const fast = models.find((m) => /luna|mini|fast|spark/i.test(m.name))?.name || first;
      return { defaultModel: `codex/${first}`, decisionModel: `codex/${fast}` };
    }
    if (provider === "gemini") return { defaultModel: "gemini/gemini-4-neon", decisionModel: "gemini/gemini-4-carbon" };
    if (provider === "grok") {
      const models = this.grokModels();
      const first = models[0]?.id || "grok-4.7";
      const fast = models.find((m) => /fast|mini/i.test(m.id))?.id || first;
      return { defaultModel: `grok/${first}`, decisionModel: `grok/${fast}` };
    }
    if (provider === "kimi") return { defaultModel: "kimi/kimi-for-coding", decisionModel: "kimi/kimi-for-coding" };
    if (provider === "qwen") return { defaultModel: "qwen/qwen3.8-max", decisionModel: "qwen/qwen3.8-flash" };
    if (provider === "mistral") return { defaultModel: "mistral/mistral-large-4-0", decisionModel: "mistral/mistral-medium-latest" };
    if (provider === "muse") return { defaultModel: "muse/muse-wonder-1.0", decisionModel: "muse/muse-spark-1.3" };
    if (provider === "pi") {
      if (service === "anthropic") return { defaultModel: "pi/anthropic/claude-sonnet-5-5", decisionModel: "pi/anthropic/claude-haiku-5-5" };
      if (service === "openai-codex") {
        const first = this.codexModels()[0]?.name || "gpt-6-sol";
        return { defaultModel: `pi/openai-codex/${first}`, decisionModel: `pi/openai-codex/${first}` };
      }
    }
    return null;
  }

  /**
   * The Ollama servers of this machine. Ollama decides which card it uses when
   * it starts (CUDA_VISIBLE_DEVICES), never per request, so one server per card
   * is how an agent is put on a card: its address is the choice.
   */
  ollamaHostList(extra = []) {
    const seen = new Map();
    const list = [];
    const hosts = [{ url: this.ollamaUrl, label: "", gpu: "" }, ...extra];
    // An install that talks to Ollama Cloud still has its own machine: a Mac, or one with Ollama on it.
    if (!hosts.some((host) => isLocalUrl(host?.url)) && this.machineCanRunModels()) hosts.push({ url: this.hermes.baseUrl.replace(/\/v1$/, ""), label: "", gpu: "" });
    for (const host of hosts) {
      const url = String(host?.url || "").replace(/\/$/, "");
      if (!url) continue;
      const known = seen.get(url);
      if (known) {
        // The same server can arrive first as this install's own, with no card, and then as a
        // card's from the settings: keep the label and GPU that say which card it runs on.
        if (!known.label) known.label = String(host?.label || "");
        if (!known.gpu) known.gpu = String(host?.gpu || "");
        continue;
      }
      const item = { url, label: String(host?.label || ""), gpu: String(host?.gpu || ""), local: isLocalUrl(url) };
      seen.set(url, item);
      list.push(item);
    }
    return list;
  }

  /** Whether this machine is one to run models on: an Apple M chip, or any with Ollama installed. */
  machineCanRunModels({ platform = process.platform, arch = process.arch, binary = ollamaBinary } = {}) {
    if (this.canRunModels !== undefined) return this.canRunModels;
    return (platform === "darwin" && arch === "arm64") || Boolean(binary({ platform }));
  }

  /** What one Ollama answers: which models it has, which are loaded, which version it speaks. */
  async ollamaReport(host) {
    const report = { ...host, reachable: false, version: "", models: [], loaded: [], cloud: { signedIn: false, signinUrl: "" } };
    const ask = async (path, timeoutMs = 5000) => {
      const response = await fetch(`${host.url}${path}`, { headers: this.ollamaHeaders(), signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) throw new Error(String(response.status));
      return response.json();
    };
    try {
      report.version = String((await ask("/api/version")).version || "");
      report.reachable = true;
    } catch {
      return report;
    }
    try {
      const tags = await ask("/api/tags", 8000);
      const listed = (tags.models || []).map((model) => ({
        name: model.name,
        size: Number(model.size) || 0,
        // A cloud model a local Ollama proxies names the cloud it answers from (remote_host), whatever its tag.
        remote: model.remote === true || Boolean(model.remote_host || model.remote_model) || CLOUD_NAME.test(model.name),
        caps: Array.isArray(model.capabilities) ? model.capabilities : null,
      }));
      // Older Ollama answers /api/tags without capabilities. Assuming tools there would
      // put an agent on a model that cannot call any: ask each model instead.
      const missing = listed.filter((model) => !model.caps && !model.remote);
      for (let index = 0; index < missing.length; index += 4) {
        await Promise.all(missing.slice(index, index + 4).map(async (model) => {
          model.caps = await this.modelCapabilities(host.url, model.name);
        }));
      }
      report.models = listed.map((model) => {
        const caps = model.caps || [];
        return {
          name: model.name, size: model.size, local: host.local && !model.remote,
          completion: !caps.length || caps.includes("completion"),
          tools: caps.includes("tools"), vision: caps.includes("vision"), thinking: caps.includes("thinking"),
        };
      });
      // How much each installed model holds: Hermes turns away one under 64K.
      await Promise.all(report.models.filter((model) => model.local).map(async (model) => {
        model.context = await this.contextLength(`ollama/${model.name}`, host.url);
      }));
    } catch {}
    try {
      const running = await ask("/api/ps");
      report.loaded = (running.models || []).map((model) => ({ name: model.name, size: Number(model.size) || 0, vram: Number(model.size_vram) || 0 }));
    } catch {}
    // A local Ollama lists the cloud models whether or not the machine may run them.
    // /api/me is the one cheap way to know: it answers the account, or a link to pair it.
    try {
      const response = await fetch(`${host.url}/api/me`, { method: "POST", headers: this.ollamaHeaders(), signal: AbortSignal.timeout(4000) });
      const data = await response.json().catch(() => ({}));
      report.cloud = response.ok
        ? { signedIn: true, signinUrl: "", name: String(data.name || data.user || "") }
        : { signedIn: false, signinUrl: typeof data.signin_url === "string" ? data.signin_url : "" };
    } catch {}
    if (this.ollamaKey) report.cloud = { ...report.cloud, signedIn: true };
    return report;
  }

  ollamaHeaders() {
    return this.ollamaKey ? { Authorization: `Bearer ${this.ollamaKey}` } : {};
  }

  /** Embedding vectors from an Ollama (`/api/embed`): the company brain's search by meaning. */
  async embed(model, texts, url) {
    const response = await fetch(`${String(url).replace(/\/$/, "")}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(isLocalUrl(url) ? {} : this.ollamaHeaders()) },
      body: JSON.stringify({ model, input: texts }),
      signal: AbortSignal.timeout(120000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw modelHttpError(response, `${model}: ${data.error || response.status}`);
    return data.embeddings;
  }

  providers() {
    return {
      claude: onPath(this.claudeBin),
      codex: onPath(this.codexBin),
      grok: onPath(this.grokBin),
      muse: onPath(this.museBin),
      gemini: onPath(this.geminiBin),
      kimi: onPath(this.kimiBin),
      qwen: onPath(this.qwenBin),
      mistral: onPath(this.mistralBin),
      pi: onPath(this.piBin),
      ollama: Boolean(this.ollamaKey) || this.localOllama,
      // An Ollama on this machine is not an Ollama Cloud account: it lists the cloud
      // models either way, and only a paired machine (or a key) can run them.
      ollamaLocal: this.localOllama,
      ollamaCloud: Boolean(this.ollamaKey) || Boolean(this.cloudAccount?.signedIn),
      orcarouter: Boolean(this.routers.orcarouter.key),
      custom: Boolean(this.customEndpoints?.records().length),
      hermes: onPath(this.hermes.bin),
      // dsh is the harness; which key it runs on is the agent's choice, its own or the space one.
      deepseek: onPath(this.deepseek.bin),
      deepseekInstalled: onPath(this.deepseek.bin),
    };
  }

  /**
   * What this machine has to run models with: the cards, what is loaded in them
   * right now, and which Ollama answers. An install with its own GPU should be
   * able to see it; a host without one simply reports none.
   */
  async hardware({ hosts = [] } = {}) {
    const list = this.ollamaHostList(hosts);
    const reports = await Promise.all(list.map((host) => this.ollamaReport(host)));
    const out = { gpus: list.some((host) => host.local) ? await localGraphics() : [], hosts: reports };
    // What the panel showed before this had several servers: the first local one.
    const first = reports.find((host) => host.local) || reports[0] || { url: "", local: false, reachable: false, version: "" };
    out.ollama = { url: first.url, local: Boolean(first.local), reachable: first.reachable, version: first.version };
    // Before Ollama answers the panel still shows the machine, and offers to install or start it.
    out.machine = machineInfo();
    // With no card a local model runs in the machine's memory: what is free of it says what fits.
    if (!out.gpus.length) out.machine.free = Math.min(out.machine.ram, await machineAvailable());
    out.ollama.setup = setupState({ url: first.url, reachable: first.reachable });
    out.loaded = first.loaded || [];
    out.cloud = first.cloud || { signedIn: false, signinUrl: "" };
    // Models to pick from instead of typing a name, from the Ollama library: the panel keeps those this machine can hold.
    out.catalog = first.local ? (this.library?.catalog() || LOCAL_CATALOG) : [];
    return out;
  }

  /** Install or start the Ollama of this machine (the panel's button), and wait until it answers. */
  setupOllama(options) {
    return runOllamaSetup(options);
  }

  /** What a model can actually do, straight from it, remembered for the session. */
  async modelCapabilities(url, name) {
    this.capsCache ||= new Map();
    const key = `${url}|${name}`;
    if (this.capsCache.has(key)) return this.capsCache.get(key);
    let caps = [];
    try {
      const response = await fetch(`${url}/api/show`, {
        method: "POST", headers: { "Content-Type": "application/json", ...this.ollamaHeaders() },
        body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(8000),
      });
      const data = await response.json();
      if (Array.isArray(data.capabilities)) caps = data.capabilities;
    } catch {}
    this.capsCache.set(key, caps);
    return caps;
  }

  /**
   * How much a model can hold. Ollama does not refuse a prompt that is too long:
   * it quietly drops the oldest part, so an agent would forget the beginning of
   * its own task without a word. Asking the model and saying so is the whole fix.
   */
  async contextLength(model, host = "") {
    const { provider, name } = splitModel(model);
    // MartLLM's catalog and custom endpoints say how much each of their models holds.
    if (provider !== "ollama") {
      const custom = parseCustomModelId(model);
      if (custom && this.customEndpoints) {
        const ep = this.customEndpoints.record(custom.endpointId);
        return Number(this.customEndpoints.modelsFor(ep).find((item) => item.id === custom.modelName)?.context) || 0;
      }
      if (modelKeyBackend(model) !== "martllm") return 0;
      return (await this.martllmCatalog()).find((item) => item.name === hermesRemoteModel(model))?.context || 0;
    }
    const url = host || this.ollamaUrl;
    this.contextCache ||= new Map();
    const key = `${url}|${name}`;
    if (this.contextCache.has(key)) return this.contextCache.get(key);
    let length = 0;
    try {
      const response = await fetch(`${url}/api/show`, {
        method: "POST", headers: { "Content-Type": "application/json", ...this.ollamaHeaders() },
        body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(8000),
      });
      const data = await response.json();
      const info = data.model_info || {};
      const found = Object.entries(info).find(([field]) => field.endsWith(".context_length"));
      length = Number(found?.[1]) || 0;
      // What the model was built with is a ceiling; the Modelfile may ask for less.
      const asked = Number(/num_ctx\s+(\d+)/.exec(String(data.parameters || ""))?.[1]) || 0;
      if (asked) length = asked;
    } catch {}
    this.contextCache.set(key, length);
    return length;
  }

  /** Past this much conversation an agent should write itself a summary: 70% of what it can hold. */
  async compactAt(model, host = "", fallback = 180_000) {
    const length = await this.contextLength(model, host);
    if (!length) return fallback;
    // Roughly three and a half characters to a token, and room left to answer.
    return Math.max(20_000, Math.round(length * 3.5 * 0.7));
  }

  /** The models of one of this machine's other Ollama servers, cached like the main list. */
  async hostModels(host, { fresh = false } = {}) {
    this.hostCache ||= new Map();
    const cached = this.hostCache.get(host);
    if (!fresh && cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.models;
    const report = await this.ollamaReport({ url: host, label: "", gpu: "", local: isLocalUrl(host) });
    const models = report.models.filter((model) => model.completion).map((model) => ({
      id: `ollama/${model.name}`, provider: "ollama", label: model.name,
      local: model.local, size: model.size, tools: model.tools, vision: model.vision, thinking: model.thinking,
    }));
    this.hostCache.set(host, { at: Date.now(), models });
    return models;
  }

  /** Harnesses with a goal mode of their own: Cora hands them the condition and lets them iterate. */
  hasGoalMode(model) {
    return splitModel(model).provider === "claude";
  }

  /** The CLIs run the whole tool loop themselves; Ollama and the routers go through the Cora harness. */
  isAgentic(model) {
    return isSubscriptionProvider(splitModel(model).provider) || ["hermes", "deepseek", "pi"].includes(splitModel(model).provider);
  }

  /** Whether a tool-less voice turn can run directly over HTTP streaming without spawning a CLI wrapper. */
  canDirectVoiceChat(model, { credentialId = "" } = {}) {
    if (!model) return false;
    if (!this.isAgentic(model)) return true;
    const { provider } = splitModel(model);
    if (provider === "deepseek" && dshPlace(model) === "deepseek") {
      return Boolean(credentialId ? this.credentials?.secret(credentialId) : this.deepseek?.key);
    }
    return false;
  }

  /** The space key of a keyed Hermes end: Ollama Cloud, DeepSeek or MartLLM. */
  spaceKey(backend) {
    if (backend === "ollama") return this.ollamaKey || "";
    if (backend === "deepseek") return this.deepseek?.key || "";
    if (backend === "martllm") return this.martllmKey || "";
    if (backend === "mistral") return this.mistralKey || "";
    return "";
  }

  /**
   * Models a person's key, or the space key, can actually run on Ollama Cloud, DeepSeek, MartLLM or Mistral;
   * on Mistral, with at least `minContext` tokens, Hermes's floor unless asked otherwise.
   * A refused key throws; the value itself never comes back.
   */
  async listHermesKeyModels(backend, apiKey, { minContext = HERMES_MIN_CONTEXT } = {}) {
    const end = this.hermesEnds[backend];
    if (!end || !apiKey) throw Object.assign(new Error("chiave API mancante"), { status: 400 });
    const name = HERMES_KEY_LABELS[backend] || backend;
    const silent = () => Object.assign(new Error(`${name} non risponde: riprova tra poco`), { status: 502 });
    const refused = () => Object.assign(new Error(`${name} non accetta questa chiave`), { status: 400 });
    // A public catalog says nothing about the key: Ollama Cloud and MartLLM check it on a request of their own.
    if (end.authUrl && backend !== "deepseek") {
      let auth;
      try {
        auth = await fetch(end.authUrl, { method: end.authMethod || "POST", headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000) });
      } catch {
        throw silent();
      }
      await auth.body?.cancel().catch(() => {});
      if (!auth.ok) throw refused();
    }
    let response;
    try {
      response = await fetch(end.modelsUrl, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000) });
    } catch {
      throw silent();
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw refused();
    }
    const data = await response.json().catch(() => ({}));
    if (backend === "martllm") return martllmChatModels(data);
    // Mistral lists every model with its capabilities: the chat models that call tools, one row each.
    if (backend === "mistral") return mistralKeyModels(data, { minContext }).map(({ name, label, vision, context }) => ({ name, label, vision, ...(context ? { context } : {}) }));
    if (backend === "deepseek") {
      const ids = (data.data || []).map((model) => model.id).filter(Boolean);
      const names = ids.length ? ids : DEEPSEEK_MODELS.map((model) => model.name);
      return names.map((name) => ({ name, label: DEEPSEEK_MODELS.find((model) => model.name === name)?.label || name }));
    }
    return (data.models || [])
      .filter((model) => model.name && !/^argo-/i.test(model.name))
      .map((model) => ({ name: model.name, label: model.name }));
  }

  /**
   * Where one Hermes turn actually talks. A keyed id (`ollama/`, `deepseek/` or `martllm/`)
   * uses that endpoint and either the person's key or the space key.
   * Anything else is unchanged: a router with the space key, or this machine's Ollama.
   */
  customRunTarget(model) {
    const parsed = parseCustomModelId(model);
    if (!parsed || parsed.harness === "custom") return null;
    const ep = this.customEndpoints?.record(parsed.endpointId);
    if (!ep) throw new Error("endpoint custom non trovato");
    if (!harnessSupportsCustomProtocol(parsed.harness, ep.protocol)) {
      const label = CUSTOM_HARNESS_LABELS[parsed.harness] || parsed.harness;
      const expected = ep.protocol === "openai" ? "Anthropic-compatibili" : "OpenAI-compatibili";
      throw new Error(`${ep.name}: ${label} supporta solo endpoint ${expected}`);
    }
    const meta = this.customEndpoints.modelsFor(ep).find((item) => item.id === parsed.modelName);
    return {
      harness: parsed.harness,
      endpointId: ep.id,
      endpointName: ep.name,
      protocol: ep.protocol,
      baseUrl: ep.baseUrl,
      authHeader: ep.authHeader || defaultAuthHeader(ep.protocol),
      apiKey: this.customEndpoints.secret(ep.id),
      model: parsed.modelName,
      vision: typeof meta?.vision === "boolean" ? meta.vision : ep.vision !== false,
      context: Number(meta?.context) || 0,
    };
  }

  hermesRunTarget(name, host = "", credentialId = "") {
    const custom = parseCustomModelId(`hermes/${name}`);
    if (custom) {
      const target = this.customRunTarget(`hermes/${name}`);
      return {
        baseUrl: target.baseUrl,
        key: target.apiKey,
        authHeader: target.authHeader,
        protocol: target.protocol,
        endpointName: target.endpointName,
        model: target.model,
        home: `${this.hermes.home}-custom-${target.endpointId}`,
        custom: true,
        context: target.context,
      };
    }
    const backend = hermesKeyBackend(`hermes/${name}`);
    if (!backend) return this.hermesEndpoint(name, host);
    const apiKey = credentialId ? (this.credentials?.secret(credentialId) || "") : this.spaceKey(backend);
    if (!apiKey) {
      throw new Error(credentialId ? "chiave API non trovata" : `manca la chiave ${HERMES_KEY_LABELS[backend] || backend} dello space`);
    }
    return {
      baseUrl: this.hermesEnds[backend].baseUrl,
      key: apiKey,
      model: hermesRemoteModel(`hermes/${name}`),
      home: `${this.hermes.home}-${backend}`,
    };
  }

  /**
   * Where a DeepSeek Harness model that is not on DeepSeek's API runs: the provider's endpoint,
   * the person's key or the space's for it (OrcaRouter: the space's router key), and what the
   * model holds, so dsh sizes its context and sends images only to a model that sees them.
   */
  async dshRoute(model, credentialId = "") {
    const place = dshPlace(model);
    const router = place === "orcarouter" ? this.routers.orcarouter : null;
    const end = router ? { baseUrl: router.url } : this.hermesEnds[place];
    if (!end) throw new Error(`deepseek: ${model} non ha un posto dove girare`);
    const label = DSH_VIA[place];
    const key = router ? router.key : credentialId ? (this.credentials?.secret(credentialId) || "") : this.spaceKey(place);
    if (!key) throw new Error(credentialId && !router ? "chiave API non trovata" : `manca la chiave ${label} dello space`);
    // A model only a person's key lists is not in the space's list: MartLLM's public catalog still says what it holds.
    const known = (await this.listModels().catch(() => [])).find((item) => item.id === model)
      || (place === "martllm" ? await this.capabilities(model).catch(() => null) : null);
    return { place, label, baseUrl: end.baseUrl, key, model: hermesRemoteModel(model), vision: Boolean(known?.vision), context: Number(known?.context) || 0 };
  }

  /** The space's own key for a keyed end: Ollama Cloud's, DeepSeek's or Mistral's. */
  /**
   * The endpoint behind a Hermes model. `<router>/<model>` runs on that router with its
   * key; anything else runs on Hermes' own endpoint, which is this machine's Ollama.
   */
  hermesEndpoint(name, host = "") {
    const slash = String(name).indexOf("/");
    const router = slash > 0 ? this.routers[name.slice(0, slash)] : null;
    // Each endpoint keeps its own Hermes home: runs in parallel share one config.yaml, and
    // two turns on two addresses must never rewrite each other's.
    if (router?.key) return { baseUrl: router.url, key: router.key, model: name.slice(slash + 1), home: `${this.hermes.home}-${name.slice(0, slash)}` };
    // An agent put on a card runs Hermes on that card's Ollama.
    const card = String(host || "").replace(/\/$/, "");
    if (card && `${card}/v1` !== this.hermes.baseUrl) {
      return { baseUrl: `${card}/v1`, key: "", model: String(name), home: `${this.hermes.home}-${card.replace(/^https?:\/\//, "").replace(/[^a-z0-9]+/gi, "-")}` };
    }
    return { baseUrl: this.hermes.baseUrl, key: "", model: String(name), home: this.hermes.home };
  }

  async listModels({ fresh = false, providers = null, host = "" } = {}) {
    if (host && host !== this.ollamaUrl) return this.hostModels(host, { fresh: Boolean(fresh || providers) });
    const refreshSet = Array.isArray(providers) && providers.length
      ? new Set(providers.map((item) => String(item || "").trim().toLowerCase()).filter(Boolean))
      : null;
    const forceRefresh = Boolean(fresh || refreshSet);
    // A connected or dropped account, or a changed custom endpoint, invalidates the cached list.
    const accounts = JSON.stringify([
      ...(this.subscriptions?.list().map(({ id, status }) => [id, status]) || []),
      ...(this.customEndpoints?.records().map(({ id, updatedAt }) => [id, updatedAt]) || []),
    ]);
    if (!forceRefresh && this.cache.accounts === accounts && Date.now() - this.cache.at < 5 * 60 * 1000 && this.cache.models.length) return this.cache.models;
    const available = this.providers();
    const models = [];
    // The subscription CLIs list what their provider serves today, through the account connected here;
    // what this machine knew before stays as the fallback while no account has answered.
    const fallback = {
      claude: () => CLAUDE_MODELS,
      codex: () => this.codexModels(),
      grok: () => this.grokModels().map((model) => ({ name: model.id, label: model.label, ...effortFields(model) })),
      muse: () => MUSE_MODELS,
      gemini: () => GEMINI_MODELS,
      kimi: () => KIMI_MODELS,
      qwen: () => QWEN_MODELS,
      mistral: () => MISTRAL_MODELS,
    };
    const catalogs = await Promise.all(Object.keys(fallback).map(async (provider) => {
      if (!available[provider]) return [provider, []];
      const providerFresh = Boolean(fresh || refreshSet?.has(provider));
      const live = await this.subscriptions?.models(provider, { fresh: providerFresh }).catch(() => []) || [];
      if (provider === "claude") {
        const clean = normalizeClaudeModels(live).map((model) => ({
          ...model,
          efforts: Array.isArray(model.efforts) ? model.efforts : CLAUDE_EFFORTS,
        }));
        return [provider, clean.length ? clean : fallback[provider]()];
      }
      return [provider, live.length ? live : fallback[provider]()];
    }));
    for (const [provider, listed] of catalogs) {
      for (const model of listed) {
        const traits = { ...(CLI_TRAITS[provider] || { vision: !/^gpt-oss-/i.test(model.name), thinking: true }), ...(typeof model.vision === "boolean" ? { vision: model.vision } : {}) };
        models.push({ ...(provider === "gemini" ? model : {}), id: `${provider}/${model.name}`, provider, label: model.label, tools: true, ...traits, ...effortFields(model) });
      }
    }
    if (available.deepseek) {
      for (const model of DEEPSEEK_MODELS) models.push({ id: `deepseek/${model.name}`, provider: "deepseek", label: model.label, tools: true, vision: model.vision, thinking: true });
    }
    if (available.ollama) {
      // One place decides what a model is and what it can do, asking the model when the
      // server does not say: a list that guesses "tools" puts an agent on a model that has none.
      const report = await this.ollamaReport({ url: this.ollamaUrl, label: "", gpu: "", local: this.localOllama });
      for (const model of report.models) {
        if (!model.completion) continue;
        const reachable = model.local || report.cloud.signedIn;
        models.push({
          id: `ollama/${model.name}`, provider: "ollama", label: model.name,
          local: model.local, size: model.size,
          tools: model.tools, vision: model.vision, thinking: model.thinking,
          ...(reachable ? {} : { usable: false, reason: "questa macchina non è collegata a Ollama Cloud" }),
        });
      }
      this.cloudAccount = report.cloud;
    }
    if (available.hermes) {
      // Hermes runs the models of its endpoint: by default the local Ollama, cloud models included.
      try {
        const root = this.hermes.baseUrl.replace(/\/v1$/, "");
        const response = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(5000) });
        const data = await response.json();
        // argo-* models belong to another project on this machine.
        const listed = (data.models || []).filter((model) => model.name && !/^argo-/i.test(model.name)
          && !(Array.isArray(model.capabilities) && !model.capabilities.includes("completion")));
        models.push(...await Promise.all(listed.map(async (model) => {
          const size = Number(model.size) || 0;
          const local = !CLOUD_NAME.test(model.name) && size > 0;
          const window = local ? await this.contextLength(`ollama/${model.name}`, root) : 0;
          const caps = Array.isArray(model.capabilities) ? model.capabilities : await this.modelCapabilities(root, model.name);
          return {
            id: `hermes/${model.name}`, provider: "hermes", label: model.name,
            local, size, ...(local ? {} : { via: PROVIDERS.ollama }),
            tools: true, vision: caps.includes("vision"), thinking: false,
            ...(window && window < HERMES_MIN_CONTEXT ? { usable: false, reason: HERMES_TOO_SHORT } : {}),
          };
        })));
      } catch {}
    }
    for (const [provider, router] of Object.entries(this.routers)) {
      if (!available[provider]) {
        delete this.routerErrors[provider];
        continue;
      }
      const ids = new Set();
      let data = null;
      let routerError = "";
      try {
        const response = await fetch(`${router.url}/models`, { headers: { Authorization: `Bearer ${router.key}` }, signal: AbortSignal.timeout(8000) });
        const parsed = await response.json().catch(() => ({}));
        if (response.ok && Array.isArray(parsed?.data)) {
          data = parsed;
        } else {
          const detail = parsed?.error?.message || parsed?.error || parsed?.message || "";
          const suffix = detail ? `: ${String(detail).slice(0, 120)}` : "";
          routerError = response.status === 401 || response.status === 403
            ? `Chiave ${ROUTERS[provider].label} non valida (${response.status}${suffix})`
            : `${ROUTERS[provider].label} non risponde correttamente (${response.status}${suffix})`;
        }
      } catch (err) {
        routerError = `${ROUTERS[provider].label}: impossibile leggere il catalogo (${String(err?.message || "errore di rete").slice(0, 120)})`;
      }
      if (!data) {
        try {
          const pub = await fetch(`${router.url}/models`, { signal: AbortSignal.timeout(8000) });
          const parsed = await pub.json().catch(() => ({}));
          if (pub.ok && Array.isArray(parsed?.data)) data = parsed;
        } catch {}
      }
      if (routerError) this.routerErrors[provider] = routerError;
      else delete this.routerErrors[provider];
      for (const model of data?.data || []) {
        if (!model.id || ids.has(model.id)) continue;
        if (Array.isArray(model.supported_endpoint_types) && !model.supported_endpoint_types.includes("openai")) continue;
        ids.add(model.id);
        const params = Array.isArray(model.supported_parameters) ? model.supported_parameters : null;
        const context = Number(model.context_length || model.top_provider?.context_length) || 0;
        const inputModalities = Array.isArray(model.architecture?.input_modalities) ? model.architecture.input_modalities : null;
        const vision = inputModalities ? inputModalities.includes("image") : VISION.test(model.id);
        models.push({
          id: `${provider}/${model.id}`, provider, label: model.id, tools: true, vision, thinking: false,
          ...(context ? { context } : {}),
          ...(params ? { reasoning: params.includes("reasoning") || params.includes("reasoning_effort") } : {}),
        });
      }
      const auto = ROUTERS[provider].auto;
      if (auto && !ids.has(auto)) models.unshift({ id: `${provider}/${auto}`, provider, label: `${auto} (sceglie il router)`, tools: true, vision: false, thinking: false });
    }
    for (const ep of this.customEndpoints?.records() || []) {
      const local = isLocalUrl(ep.baseUrl);
      for (const item of this.customEndpoints.modelsFor(ep)) {
        models.push({
          id: `custom/${ep.id}/${item.id}`,
          provider: "custom",
          endpointId: ep.id,
          protocol: ep.protocol,
          label: item.label || item.id,
          via: ep.name,
          local,
          tools: true,
          vision: Boolean(item.vision),
          thinking: false,
          ...(item.context ? { context: item.context } : {}),
        });
      }
    }
    // MartLLM and Mistral answer once for Hermes and DeepSeek Harness alike.
    const once = (fn) => { let asked = null; return () => (asked ||= fn()); };
    const martllmListed = once(() => (this.martllmKey ? this.listHermesKeyModels("martllm", this.martllmKey).catch(() => []) : Promise.resolve([])));
    const mistralListed = once(() => (this.mistralKey ? this.listHermesKeyModels("mistral", this.mistralKey, { minContext: 0 }).catch(() => MISTRAL_CATALOG) : Promise.resolve(MISTRAL_CATALOG)));
    // Hermes drives any OpenAI-compatible endpoint, so every cloud model Cora can reach is
    // one Hermes can run too. Ollama Cloud answers through the local Ollama under its cloud
    // name; a router answers at its own address, which the id carries as a first segment.
    if (available.hermes) {
      const seen = new Set(models.filter((model) => model.provider === "hermes").map((model) => model.id));
      // Only what is really in the cloud: a model installed here has no cloud twin to invent.
      for (const model of models.filter((item) => item.provider === "ollama" && !item.local)) {
        const name = splitModel(model.id).name;
        if (/^argo-/i.test(name)) continue;
        const cloud = CLOUD_NAME.test(name) ? name : name.includes(":") ? `${name}-cloud` : `${name}:cloud`;
        if (!seen.has(`hermes/${cloud}`)) {
          seen.add(`hermes/${cloud}`);
          models.push({ id: `hermes/${cloud}`, provider: "hermes", label: cloud, via: PROVIDERS.ollama, local: false, tools: model.tools, vision: Boolean(model.vision), thinking: false });
        }
        // The same cloud model, addressed with a key: the person's or the space's, not the local proxy.
        const keyed = `hermes/ollama/${name}`;
        if (!seen.has(keyed)) {
          seen.add(keyed);
          models.push({ id: keyed, provider: "hermes", label: name, via: PROVIDERS.ollama, backend: "ollama", local: false, tools: model.tools, vision: Boolean(model.vision), thinking: false });
        }
      }
      for (const model of DEEPSEEK_MODELS) {
        const id = `hermes/deepseek/${model.name}`;
        if (seen.has(id)) continue;
        seen.add(id);
        models.push({ id, provider: "hermes", label: model.label, via: "DeepSeek", backend: "deepseek", local: false, tools: true, vision: model.vision, thinking: true });
      }
      // MartLLM's catalog, once the space has its key: a person's own key lists them in the panel.
      if (this.martllmKey) {
        for (const model of await martllmListed()) {
          const id = `hermes/martllm/${model.name}`;
          if (seen.has(id)) continue;
          seen.add(id);
          const blocked = martllmBlocked(model);
          models.push({ id, provider: "hermes", label: model.label, via: "MartLLM", backend: "martllm", local: false, tools: model.tools, vision: model.vision, thinking: model.reasoning, reasoning: model.reasoning,
            ...(model.context ? { context: model.context } : {}),
            ...(blocked ? { usable: false, reason: blocked } : {}) });
        }
      }
      // Mistral's models with tools: the ones the space key lists, else Mistral's own families.
      for (const model of await mistralListed()) {
        const id = `hermes/mistral/${model.name}`;
        if (seen.has(id) || (model.context && model.context < HERMES_MIN_CONTEXT)) continue;
        seen.add(id);
        models.push({ id, provider: "hermes", label: model.label, via: "Mistral", backend: "mistral", local: false, tools: true, vision: Boolean(model.vision), thinking: false });
      }
      for (const model of models.filter((item) => ROUTERS[item.provider])) {
        const id = `hermes/${model.provider}/${splitModel(model.id).name}`;
        if (seen.has(id)) continue;
        seen.add(id);
        models.push({
          id, provider: "hermes", label: model.label, via: ROUTERS[model.provider].label, local: false,
          tools: model.tools, vision: Boolean(model.vision), thinking: false,
          ...(model.reasoning ? { reasoning: true } : {}),
          ...(model.context ? { context: model.context } : {}),
        });
      }
    }
    // DeepSeek Harness on the providers Hermes reaches with a key, which often sell DeepSeek's
    // models for less than DeepSeek: the same models, run by dsh through a route of its own.
    if (available.deepseek) {
      const seen = new Set();
      const rows = [];
      const add = (place, row) => {
        const id = `deepseek/${place}/${row.name}`;
        if (seen.has(id)) return;
        seen.add(id);
        rows.push({ id, provider: "deepseek", label: row.label || row.name, via: DSH_VIA[place], backend: place, local: false,
          tools: row.tools !== false, vision: Boolean(row.vision), thinking: false, efforts: [],
          ...(row.context ? { context: row.context } : {}), ...(row.reason ? { usable: false, reason: row.reason } : {}) });
      };
      // dsh reaches Ollama Cloud at ollama.com, which knows a model by its own name, not by the local proxy's -cloud tag.
      for (const model of models.filter((item) => item.provider === "ollama" && !item.local)) {
        const name = splitModel(model.id).name;
        if (!/^argo-/i.test(name)) add("ollama", { name: name.replace(/[:-]cloud$/i, ""), tools: model.tools, vision: model.vision });
      }
      // Hermes's 64K floor is Hermes's own, on MartLLM and on Mistral: dsh turns away only what MartLLM does not offer now.
      for (const model of await martllmListed()) add("martllm", { ...model, reason: model.available === false ? MARTLLM_UNAVAILABLE : "" });
      for (const model of await mistralListed()) add("mistral", model);
      for (const model of models.filter((item) => item.provider === "orcarouter")) add("orcarouter", { name: splitModel(model.id).name, label: model.label, tools: model.tools, vision: model.vision, context: model.context });
      // In every place DeepSeek's own models come first: they are what the harness is for, and a place opens on its first model.
      const rank = (row) => [DSH_PLACES.indexOf(row.backend), /deepseek/i.test(hermesRemoteModel(row.id)) ? 0 : 1];
      models.push(...rows.map((row, index) => ({ row, index, key: rank(row) }))
        .sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.index - b.index).map(({ row }) => row));
    }
    // Kimi's subscription models, run by Hermes or Pi through a Kimi Code account.
    const kimiListed = models.filter((model) => model.provider === "kimi");
    const kimiReady = this.subscriptions?.list().some((record) => record.provider === "kimi" && record.status === "ready");
    if (kimiReady && kimiListed.length) {
      for (const harness of ["hermes", "pi"]) {
        if (!available[harness]) continue;
        for (const model of kimiListed) {
          models.push({ id: `${harness}/kimi/${splitModel(model.id).name}`, provider: harness, label: model.label, via: PROVIDERS.kimi, backend: "kimi", local: false, tools: true, vision: Boolean(model.vision), thinking: true });
        }
      }
    }
    if (available.pi) {
      // Pi with a key: DeepSeek's models and Ollama Cloud's, on the person's key or the space's.
      for (const model of DEEPSEEK_MODELS) {
        models.push({ id: `pi/deepseek/${model.name}`, provider: "pi", label: model.label, via: "DeepSeek", backend: "deepseek", local: false, tools: true, vision: model.vision, thinking: true });
      }
      for (const model of models.filter((item) => item.provider === "ollama" && !item.local)) {
        const name = splitModel(model.id).name;
        if (/^argo-/i.test(name)) continue;
        models.push({ id: `pi/ollama/${name}`, provider: "pi", label: name, via: PROVIDERS.ollama, backend: "ollama", local: false, tools: model.tools, vision: Boolean(model.vision), thinking: Boolean(model.thinking) });
      }
      // And this machine's own Ollama, which needs no key: the models installed here.
      for (const model of models.filter((item) => item.provider === "ollama" && item.local)) {
        const name = splitModel(model.id).name;
        if (/^argo-/i.test(name)) continue;
        models.push({ id: `pi/local/${name}`, provider: "pi", label: name, via: "Ollama", backend: "local", local: true, size: model.size, tools: model.tools, vision: Boolean(model.vision), thinking: Boolean(model.thinking) });
      }
      // And OrcaRouter's models, using the space's router key.
      for (const model of models.filter((item) => item.provider === "orcarouter")) {
        const name = splitModel(model.id).name;
        models.push({
          id: `pi/orcarouter/${name}`, provider: "pi", label: model.label, via: ROUTERS.orcarouter.label, backend: "orcarouter",
          local: false, tools: model.tools, vision: Boolean(model.vision), thinking: Boolean(model.reasoning),
          ...(model.reasoning ? { reasoning: true } : {}),
          ...(model.context ? { context: model.context } : {}),
        });
      }
      // And the services a Pi account signed in to: Claude, ChatGPT.
      const listed = await this.subscriptions?.piModels?.({ fresh: Boolean(fresh || refreshSet?.has("pi")) }).catch(() => []) || [];
      for (const model of listed) models.push({ id: `pi/${model.name}`, provider: "pi", label: model.label, via: model.via, service: model.service, local: false, tools: true, vision: true, thinking: true });
    }
    const customRecords = this.customEndpoints?.records() || [];
    if (customRecords.length) {
      for (const harness of CUSTOM_CLI_HARNESSES) {
        if (!available[harness]) continue;
        const seen = new Set();
        for (const ep of customRecords) {
          if (!harnessSupportsCustomProtocol(harness, ep.protocol)) continue;
          const local = isLocalUrl(ep.baseUrl);
          for (const item of this.customEndpoints.modelsFor(ep)) {
            const id = `${harness}/custom/${ep.id}/${item.id}`;
            if (seen.has(id)) continue;
            seen.add(id);
            const shortCtx = harness === "hermes" && item.context && item.context < HERMES_MIN_CONTEXT;
            models.push({
              id, provider: harness, endpointId: ep.id, protocol: ep.protocol,
              label: item.label || item.id, via: ep.name, backend: "custom", local,
              tools: true, vision: Boolean(item.vision), thinking: false,
              ...(item.context ? { context: item.context } : {}),
              ...(shortCtx ? { usable: false, reason: HERMES_TOO_SHORT } : {}),
            });
          }
        }
      }
    }
    deriveEfforts(models);
    this.cache = { at: Date.now(), models, accounts };
    return models;
  }

  /** What Codex last told this machine it runs, with each model's levels, from its own cache. */
  codexModels() {
    try {
      const data = JSON.parse(readFileSync(this.codexModelsFile, "utf8"));
      const list = Array.isArray(data) ? data : data.models || [];
      const rows = list.filter((model) => (model.visibility || "list") === "list" && (model.slug || model.id))
        .map((model) => ({ name: model.slug || model.id, label: model.slug || model.id, ...(model.supported_reasoning_levels ? codexEfforts(model) : {}) }));
      if (rows.length) return rows;
    } catch {}
    return ["gpt-6-sol", "gpt-6-luna"].map((slug) => ({ name: slug, label: slug }));
  }

  /** What Grok last told this machine it can run, from its own cache: Cora's home first, then the owner's. */
  grokModels() {
    for (const file of [join(this.grokHome, "models_cache.json"), join(process.env.GROK_HOME || join(homedir(), ".grok"), "models_cache.json")]) {
      try {
        const listed = Object.entries(JSON.parse(readFileSync(file, "utf8")).models || {})
          .filter(([, model]) => !model?.info?.hidden)
          .map(([id, model]) => ({ id, label: String(model?.info?.name || id), ...grokEfforts(model?.info) }));
        if (listed.length) return listed;
      } catch {}
    }
    return GROK_MODELS;
  }

  async capabilities(model, host = "") {
    const listed = await this.listModels({ host });
    const known = listed.find((item) => item.id === model);
    if (known) return known;
    const { provider, name } = splitModel(model);
    // An Antigravity id with the level in it, as agents saved it before Cora grouped them: its model's levels.
    const variant = provider === "gemini" ? geminiVariant(name) : null;
    const base = variant && listed.find((item) => item.id === `gemini/${variant.name}`);
    if (base) return { ...base, id: model, variantEffort: variant.effort };
    // A MartLLM model on a person's own key is not in the space's list: its public catalog says what it can do.
    const custom = parseCustomModelId(model);
    if (custom && this.customEndpoints) {
      const ep = this.customEndpoints.record(custom.endpointId);
      if (ep) {
        const meta = this.customEndpoints.modelsFor(ep).find((item) => item.id === custom.modelName);
        return {
          id: model, provider, endpointId: ep.id, protocol: ep.protocol, via: ep.name,
          label: meta?.label || custom.modelName,
          tools: true, vision: typeof meta?.vision === "boolean" ? meta.vision : ep.vision !== false, thinking: false,
          ...(meta?.context ? { context: meta.context } : {}),
        };
      }
    }
    if (modelKeyBackend(model) === "martllm") {
      const found = (await this.martllmCatalog()).find((item) => item.name === hermesRemoteModel(model));
      if (found) return deriveEfforts([{ id: model, provider, label: found.label, backend: "martllm", tools: found.tools, vision: found.vision, thinking: found.reasoning, reasoning: found.reasoning, ...(found.context ? { context: found.context } : {}) }])[0];
    }
    if (provider === "claude") return { id: model, provider, label: claudeLabel(name), tools: true, vision: true, thinking: true, efforts: CLAUDE_EFFORTS };
    return { id: model, provider, tools: true, vision: provider !== "ollama" && !/^gemini\/gpt-oss-/i.test(model), thinking: false };
  }

  /** Invalidates model caches and queries live provider catalogs (all providers when omitted). */
  async refreshModels({ providers = null, host = "" } = {}) {
    const list = Array.isArray(providers) ? providers.map((item) => String(item || "").trim().toLowerCase()).filter(Boolean) : [];
    if (list.length) {
      for (const provider of list) {
        if (provider !== "custom") this.subscriptions?.forgetCatalog?.(provider);
      }
    } else {
      this.subscriptions?.forgetCatalog?.();
    }
    this.forgetModels();
    if (!list.length || list.some((provider) => ["martllm", "hermes", "deepseek"].includes(provider))) this.martllmCache = null;
    return this.listModels({ fresh: !list.length, providers: list.length ? list : null, host });
  }

  /** MartLLM's public catalog, for what a model can do whoever's key runs it. Ten minutes fresh; empty when it does not answer. */
  async martllmCatalog({ fresh = false } = {}) {
    if (!fresh && this.martllmCache && Date.now() - this.martllmCache.at < 10 * 60 * 1000) return this.martllmCache.models;
    let models = [];
    try {
      const response = await fetch(this.hermesEnds.martllm.modelsUrl, { signal: AbortSignal.timeout(8000) });
      if (response.ok) models = martllmChatModels(await response.json());
      else await response.body?.cancel().catch(() => {});
    } catch {}
    // A catalog that did not answer is asked again within a minute.
    this.martllmCache = { at: models.length ? Date.now() : Date.now() - 9 * 60 * 1000, models };
    return models;
  }

  /**
   * A full agent turn on a subscription CLI. `tools` are cora's tool definitions,
   * `execute(name, args)` runs one of them; both reach the CLI through MCP.
   */
  /**
   * The level a run sends: the agent's, moved onto the nearest one this model has, or none
   * when the model has no levels. Antigravity is always told one: its default, or the level
   * an older id carried in its name.
   */
  async effortFor(model, effort = "", host = "") {
    if (!effort && splitModel(model).provider !== "gemini") return "";
    const caps = await this.capabilities(model, host).catch(() => null);
    const level = clampEffort(caps?.efforts, effort);
    if (level || splitModel(model).provider !== "gemini") return level;
    return caps?.variantEffort || caps?.defaultEffort || "";
  }

  async runAgent({ model, subscriptionId, credentialId = "", system, prompt, tools, execute, timeoutMs, onStep, onUsage, effort = "", goal = "", signal, host = "", vision = false, telemetry = null }) {
    const { provider, name } = splitModel(model);
    // The account the model runs on: its own CLI's, or a Kimi Code account for Hermes and Pi on Kimi.
    const account = subscriptionProviderOf(model);
    const service = provider === "pi" && account === "pi" ? name.split("/")[0] : "";
    subscriptionId ||= account ? this.subscriptions?.defaultId(account, service) : "";
    if (account && (!this.subscriptions || !subscriptionId)) throw new Error("subscription da collegare");
    effort = await this.effortFor(model, effort, host);
    const runSignal = timeoutMs ? AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)]) : signal;
    // A failed attempt is only retried when the agent had not started working: re-running a
    // turn that already used a tool would do its side effects twice.
    let used = 0;
    const once = async (turnSignal) => {
      const runStartedAt = Date.now();
      let toolTimeMs = 0;
      let stepCalls = 0;
      let hermesUsageStreamed = false;
      const meterEnabled = Boolean(this.onLlmCall && telemetry);
      const recordStepCall = (metric, extra = {}) => {
        stepCalls += 1;
        this.emitLlmCall(telemetry, model, metric, extra);
        if (provider === "hermes" && onUsage && (metric.tokensIn || metric.tokensOut)) {
          hermesUsageStreamed = true;
          try {
            onUsage({
              in: Number(metric.tokensIn) || 0,
              out: Number(metric.tokensOut) || 0,
              ...(metric.tokensCached ? { cacheRead: Number(metric.tokensCached) } : {}),
            });
          } catch {}
        }
      };
      // A runner that reads the CLI's steps from its own records syncs them before each tool runs.
      const beforeTool = { run: null };
      const watched = async (toolName, args) => {
        beforeTool.run?.();
        used += 1;
        const t0 = Date.now();
        try { return await execute(toolName, args); }
        finally { toolTimeMs += Date.now() - t0; }
      };
      // Hermes and Pi on Kimi reach it through the bridge's relay, which adds the account's fresh token.
      const relay = account === "kimi" && provider !== "kimi"
        ? {
            base: (this.subscriptions.kimiBase?.(subscriptionId) || "https://api.kimi.ai/coding/v1").replace(/\/v1$/, ""),
            token: () => this.subscriptions.kimiToken(subscriptionId),
            ...(meterEnabled ? { onCall: (metric) => recordStepCall(metric, { callKind: "http" }) } : {}),
          }
        : null;
      const run = tools.length || relay ? this.bridge.register({ tools, execute: watched, ttlMs: timeoutMs + 60000, relay }) : null;
      const options = {
        model: name, system, prompt: restarted ? `${RESTART_NOTE}\n\n${prompt}` : prompt, mcp: run, toolNames: tools.map((tool) => tool.name), workDir: this.cliWorkDir, timeoutMs, onStep, onUsage, effort, goal, signal: turnSignal, beforeTool,
      };
      const execRun = async () => {
        const customTarget = this.customRunTarget(model);
        if (customTarget) {
          if (provider === "hermes" && customTarget.context && customTarget.context < HERMES_MIN_CONTEXT) {
            throw new Error(`hermes/${customTarget.model}: ${HERMES_TOO_SHORT} (ne ha ${Math.round(customTarget.context / 1024)}K)`);
          }
          const proxy = await startCustomEndpointProxy({
            protocol: customTarget.protocol,
            baseUrl: customTarget.baseUrl,
            authHeader: customTarget.authHeader,
            apiKey: customTarget.apiKey,
            stripReasoningDetails: provider === "deepseek" || provider === "pi",
            translateResponses: provider === "codex",
            signal: turnSignal,
            onCall: meterEnabled ? (metric) => recordStepCall(metric, { callKind: "http", endpointName: customTarget.endpointName }) : null,
          });
          const customEndpoint = {
            protocol: customTarget.protocol,
            baseUrl: proxy.url,
            apiKey: proxy.token,
            model: customTarget.model,
            context: customTarget.context,
            vision: Boolean(vision && customTarget.vision),
          };
          try {
            if (provider === "hermes") {
              const apiMode = customTarget.protocol === "anthropic" ? "anthropic_messages" : "";
              const baseUrl = customTarget.protocol === "anthropic" ? proxy.url : `${proxy.url}/v1`;
              const home = join(this.cliWorkDir, `hermes-custom-${randomBytes(6).toString("hex")}`);
              try {
                const out = await runHermes({ bin: this.hermes.bin, ...options, home, baseUrl, model: customTarget.model, apiKey: proxy.token, vision: customEndpoint.vision, apiMode, custom: true });
                if (hermesUsageStreamed && out && typeof out === "object") out.usageStreamed = true;
                return out;
              } finally {
                rmSync(home, { recursive: true, force: true });
              }
            }
            if (provider === "pi") {
              return await runPi({
                bin: this.piBin, ...options, model: `custom/${customTarget.model}`,
                apiKey: proxy.token, vision: customEndpoint.vision, contextWindow: customTarget.context, customEndpoint,
              });
            }
            if (provider === "deepseek") {
              const route = {
                place: "custom",
                label: customTarget.endpointName,
                protocol: customTarget.protocol,
                baseUrl: customTarget.protocol === "anthropic" ? proxy.url : `${proxy.url}/v1`,
                model: customTarget.model,
                vision: customEndpoint.vision,
                context: customTarget.context,
                proxied: true,
              };
              return await runDeepSeek({ bin: this.deepseek.bin, ...options, model: customTarget.model, home: this.deepseek.home, apiKey: proxy.token, route });
            }
            const cli = {
              claude: { run: runClaude, bin: this.claudeBin },
              codex: { run: runCodex, bin: this.codexBin },
              grok: { run: runGrok, bin: this.grokBin },
              kimi: { run: runKimi, bin: this.kimiBin },
              qwen: { run: runQwen, bin: this.qwenBin },
              mistral: { run: runMistral, bin: this.mistralBin },
            }[provider];
            if (cli) {
              return await cli.run({ bin: cli.bin, ...options, model: customTarget.model, home: this.grokHome, customEndpoint });
            }
          } finally {
            await proxy.close();
          }
        }
        if (isSubscriptionProvider(provider) && provider !== "pi") {
          const cli = {
            claude: { run: runClaude, bin: this.claudeBin },
            codex: { run: runCodex, bin: this.codexBin },
            grok: { run: runGrok, bin: this.grokBin },
            muse: { run: runMuse, bin: this.museBin },
            gemini: { run: runGemini, bin: this.geminiBin },
            kimi: { run: runKimi, bin: this.kimiBin },
            qwen: { run: runQwen, bin: this.qwenBin },
            mistral: { run: runMistral, bin: this.mistralBin },
          }[provider];
          const invoke = (authEnv, residentAuth) => cli.run({ bin: cli.bin, ...options, authEnv, residentAuth, home: this.grokHome,
            workDir: authEnv ? join(this.cliWorkDir, subscriptionId) : this.cliWorkDir });
          return await this.subscriptions.run(subscriptionId, provider, turnSignal, invoke);
        }
        const kimiRelay = relay ? { url: run.relayUrl, token: run.token } : null;
        if (provider === "hermes" && relay) {
          // Hermes on Kimi's subscription: the relay's address is its endpoint and the run's token its key.
          const remote = name.split("/").slice(1).join("/");
          const out = await this.subscriptions.run(subscriptionId, "kimi", turnSignal, () => runHermes({ bin: this.hermes.bin, ...options, home: `${this.hermes.home}-kimi-${createHash("sha256").update(`${remote}:${Boolean(vision)}`).digest("hex").slice(0, 12)}`, baseUrl: `${kimiRelay.url}/v1`, model: remote, apiKey: kimiRelay.token, vision }));
          if (hermesUsageStreamed && out && typeof out === "object") out.usageStreamed = true;
          return out;
        }
        if (provider === "pi") {
          const backend = name.split("/")[0];
          const piOptions = { bin: this.piBin, ...options, ...(meterEnabled && !relay ? { onCall: (metric) => recordStepCall(metric, { callKind: "step" }) } : {}), vision, ollamaUrl: this.hermesEnds.ollama.baseUrl, orcaUrl: this.routers.orcarouter.url };
          if (backend === "local") {
            // This machine's Ollama, on the agent's card when it has one: no key, and the window the model really has.
            const url = String(host || this.ollamaHostList().find((item) => item.local)?.url || this.ollamaUrl).replace(/\/$/, "");
            const local = name.split("/").slice(1).join("/");
            const contextWindow = await this.contextLength(`ollama/${local}`, url).catch(() => 0);
            return await runPi({ ...piOptions, ollamaUrl: `${url}/v1`, apiKey: "ollama", contextWindow });
          }
          if (backend === "orcarouter") {
            const router = this.routers.orcarouter;
            if (!router?.key) throw new Error("manca la chiave OrcaRouter dello space");
            const known = (await this.listModels().catch(() => [])).find((item) => item.id === model);
            const contextWindow = Number(known?.context) || 0;
            return await runPi({ ...piOptions, apiKey: router.key, contextWindow });
          }
          if (relay) return await this.subscriptions.run(subscriptionId, "kimi", turnSignal, () => runPi({ ...piOptions, relay: kimiRelay }));
          if (account === "pi") {
            return await this.subscriptions.run(subscriptionId, "pi", turnSignal, (authEnv) => runPi({ ...piOptions, agentDir: authEnv.PI_CODING_AGENT_DIR }));
          }
          const apiKey = credentialId ? (this.credentials?.secret(credentialId) || "") : backend === "ollama" ? this.ollamaKey : this.deepseek.key;
          if (!apiKey) throw new Error(credentialId ? "chiave API non trovata" : `manca la chiave ${backend === "ollama" ? "Ollama" : "DeepSeek"} dello space`);
          return await runPi({ ...piOptions, apiKey });
        }
        if (provider === "hermes") {
          const endpoint = this.hermesRunTarget(name, host, credentialId);
          if (endpoint.custom) {
            if (endpoint.context && endpoint.context < HERMES_MIN_CONTEXT) throw new Error(`hermes/${endpoint.model}: ${HERMES_TOO_SHORT} (ne ha ${Math.round(endpoint.context / 1024)}K)`);
          } else if (!endpoint.key) {
            const window = await this.contextLength(`ollama/${endpoint.model}`, endpoint.baseUrl.replace(/\/v1$/, ""));
            if (window && window < HERMES_MIN_CONTEXT) throw new Error(`hermes/${endpoint.model}: ${HERMES_TOO_SHORT} (ne ha ${Math.round(window / 1024)}K)`);
          }
          const hermesHome = `${endpoint.home}-${createHash("sha256").update(`${endpoint.model}:${Boolean(vision)}`).digest("hex").slice(0, 12)}`;
          if (meterEnabled) {
            const proxy = await startCustomEndpointProxy({
              protocol: "openai",
              baseUrl: endpoint.baseUrl,
              authHeader: endpoint.key ? "bearer" : "",
              apiKey: endpoint.key || "",
              signal: turnSignal,
              onCall: (metric) => recordStepCall(metric, { callKind: "http", endpointName: endpoint.endpointName || "" }),
            });
            try {
              const out = await runHermes({ bin: this.hermes.bin, ...options, home: hermesHome, baseUrl: `${proxy.url}/v1`, model: endpoint.model, apiKey: proxy.token, vision });
              if (hermesUsageStreamed && out && typeof out === "object") out.usageStreamed = true;
              return out;
            } finally {
              await proxy.close();
            }
          }
          return await runHermes({ bin: this.hermes.bin, ...options, home: hermesHome, baseUrl: endpoint.baseUrl, model: endpoint.model, apiKey: endpoint.key, vision });
        }
        if (provider === "deepseek") {
          if (dshPlace(model) !== "deepseek") {
            const route = await this.dshRoute(model, credentialId);
            return await runDeepSeek({ bin: this.deepseek.bin, ...options, ...(meterEnabled ? { onCall: (metric) => recordStepCall(metric, { callKind: "step", endpointName: route.label || "" }) } : {}), home: this.deepseek.home, apiKey: route.key, route });
          }
          const apiKey = credentialId ? (this.credentials?.secret(credentialId) || "") : this.deepseek.key;
          if (!apiKey) throw new Error(credentialId ? "chiave API non trovata" : "manca la chiave DeepSeek dello space");
          return await runDeepSeek({ bin: this.deepseek.bin, ...options, ...(meterEnabled ? { onCall: (metric) => recordStepCall(metric, { callKind: "step" }) } : {}), home: this.deepseek.home, apiKey });
        }
        throw new Error(`${provider} is not a CLI provider`);
      };
      try {
        const out = await execRun();
        if (meterEnabled && stepCalls === 0) {
          const route = parseModelRoute(model, { customEndpoints: this.customEndpoints, endpointName: telemetry.endpointName || "" });
          try {
            this.onLlmCall(computeCliTurnCall(
              { ...route, ...telemetry, model },
              { startedAt: runStartedAt, endedAt: Date.now(), toolTimeMs, toolCalls: used, usage: out?.usage, telemetry: out?.telemetry },
            ));
          } catch {}
        }
        return out;
      } catch (err) {
        if (meterEnabled && stepCalls === 0) {
          const route = parseModelRoute(model, { customEndpoints: this.customEndpoints, endpointName: telemetry.endpointName || "" });
          try {
            this.onLlmCall(computeCliTurnCall(
              { ...route, ...telemetry, model },
              { startedAt: runStartedAt, endedAt: Date.now(), toolTimeMs, toolCalls: used, error: err, aborted: Boolean(turnSignal?.aborted && !err?.timedOut), timedOut: Boolean(err?.timedOut) },
            ));
          } catch {}
        }
        throw err;
      } finally {
        run?.dispose();
      }
    };
    // An update from the panel stops the turns on the harness it rewrites: each one waits for the
    // new version and starts again on it, told that it was stopped halfway.
    let restarted = false;
    this.activeRuns ||= new Map();
    for (;;) {
      let installation;
      while ((installation = this.harnessInstallation?.(provider))) {
        if (!runSignal) await installation;
        else {
          runSignal.throwIfAborted();
          let abort;
          const cancelled = new Promise((_, reject) => {
            abort = () => reject(runSignal.reason);
            runSignal.addEventListener("abort", abort, { once: true });
          });
          try { await Promise.race([installation, cancelled]); }
          finally { runSignal.removeEventListener("abort", abort); }
        }
      }
      runSignal?.throwIfAborted();
      const stop = new AbortController();
      const turnSignal = runSignal ? AbortSignal.any([runSignal, stop.signal]) : stop.signal;
      const running = this.activeRuns.get(provider) || new Set();
      running.add(stop);
      this.activeRuns.set(provider, running);
      try {
        return await this.retried(() => once(turnSignal), { runSignal: turnSignal, onStep, usedCount: () => used });
      } catch (error) {
        if (!stop.signal.aborted || runSignal?.aborted) throw error;
        restarted = true;
        onStep?.({ type: "note", text: "Aggiornamento dell'harness: turno fermato, riparte sulla nuova versione." });
      } finally {
        running.delete(stop);
        if (!running.size && this.activeRuns.get(provider) === running) this.activeRuns.delete(provider);
      }
    }
  }

  /** Whether a turn is running on this harness right now. */
  harnessBusy(provider) {
    return Boolean(this.activeRuns?.get(provider)?.size);
  }

  /** Stops the turns running on a harness about to be rewritten; they start again once it is in place. */
  interruptHarness(provider) {
    const running = [...(this.activeRuns?.get(provider) || [])];
    for (const stop of running) stop.abort(new Error(`${provider}: turno fermato per l'aggiornamento`));
    return running.length;
  }

  /** The model list is asked again on the next look: a new CLI may list new models. */
  forgetModels() {
    this.cache = { at: 0, models: [] };
    this.hostCache?.clear();
  }

  async retried(once, { runSignal, onStep, usedCount }) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await once();
      } catch (error) {
        runSignal?.throwIfAborted();
        const message = String(error.message || "");
        if ((recoverHarness.getStore() && !BUSY.test(message)) || error.code === "GEMINI_QUOTA_EXHAUSTED" || error.code === "QWEN_QUOTA_EXHAUSTED" || attempt >= RETRIES || usedCount() || !TRANSIENT.test(message)) throw error;
        onStep?.({ type: "note", text: `${error.message} — riprovo (${attempt + 1}/${RETRIES}).` });
        await wait(RETRY_WAIT_MS * (attempt + 1));
      }
    }
  }

  /**
   * One model call on Ollama Cloud. `messages` use the internal shape:
   * {role:"system"|"user", content, images?} · {role:"assistant", content, toolCalls?}
   * · {role:"tool", toolCallId, name, content, image?}. Returns {text, thinking, toolCalls}.
   */
  /** One model call, retried on a passing failure: it has no side effects, so trying again is free. */
  async chat(options) {
    let emitted = false;
    const callOptions = typeof options.onDelta === "function"
      ? { ...options, onDelta: (chunk) => { if (chunk) emitted = true; options.onDelta(chunk); } }
      : options;
    for (let attempt = 0; ; attempt += 1) {
      options.signal?.throwIfAborted();
      try {
        return await this.chatOnce(callOptions);
      } catch (error) {
        options.signal?.throwIfAborted();
        if (emitted || error.code === "MODEL_HTTP_404" || attempt >= RETRIES || !TRANSIENT.test(String(error.message || ""))) throw error;
        await wait(RETRY_WAIT_MS * (attempt + 1));
      }
    }
  }

  async chatOnce({ model, messages, tools = [], effort = "", signal, host = "", credentialId = "", telemetry = null, onDelta = null, deferCost = false }) {
    const { provider, name } = splitModel(model);
    if (this.routers[provider]) return this.routerChat(provider, name, model, { messages, tools, effort, signal, telemetry, onDelta, deferCost });
    if (provider === "custom") return this.customChat(model, { messages, tools, effort, signal, telemetry, onDelta });
    if (provider === "deepseek" && dshPlace(model) === "deepseek" && !tools.length) {
      return this.deepseekDirectChat(name, model, { messages, effort, signal, credentialId, telemetry, onDelta });
    }
    if (provider !== "ollama") throw new Error(`unknown model provider: ${provider}`);
    // An agent put on a card talks to that card's Ollama; everyone else to the instance's own.
    const url = host || this.ollamaUrl;
    if (!this.ollamaKey && !isLocalUrl(url)) throw new Error("OLLAMA_API_KEY is not set");
    const caps = await this.capabilities(model, host);
    const out = [];
    for (const message of messages) {
      if (message.role === "assistant") {
        const entry = { role: "assistant", content: message.content || "" };
        if (message.toolCalls?.length) entry.tool_calls = message.toolCalls.map((call) => ({ function: { name: call.name, arguments: call.args } }));
        out.push(entry);
      } else if (message.role === "tool") {
        out.push({ role: "tool", content: message.content, tool_name: message.name });
        if (message.image && caps.vision) out.push({ role: "user", content: `(immagine restituita da ${message.name})`, images: [message.image] });
      } else {
        const entry = { role: message.role, content: message.content };
        if (message.images?.length && caps.vision) entry.images = message.images;
        out.push(entry);
      }
    }
    const body = { model: name, messages: out, stream: false, options: { temperature: 0.8 } };
    // Ask for the whole window the model was built with (within reason), or Ollama uses
    // its small default and silently forgets the start of a long task.
    const window = await this.contextLength(model, host);
    if (window) body.options.num_ctx = Math.min(window, MAX_CONTEXT);
    if (tools.length && caps.tools) {
      body.tools = tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
    }
    // Ollama: no level = the model's default; a thinking model takes low, medium or high as it is
    // (false does not stop one that always thinks, so no level here turns thinking off).
    const think = caps.thinking ? clampEffort(caps.efforts || GENERIC_EFFORTS, effort) : "";
    if (think) body.think = think;
    const startedAt = Date.now();
    const meter = this.onLlmCall && telemetry ? createHttpStreamMeter({ protocol: "ollama", startedAt, requestModel: name }) : null;
    let response;
    try {
      response = await fetch(`${url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.ollamaHeaders() },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: 0, error: err?.message || "fetch failed", aborted: Boolean(signal?.aborted), timedOut: err?.name === "TimeoutError" }), { callKind: telemetry.callKind || "chat" });
      throw err;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.error) {
      const errMsg = `ollama ${name}: ${String(data.error || response.status).slice(0, 200)}`;
      if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status, error: errMsg }), { callKind: telemetry.callKind || "chat" });
      throw modelHttpError(response, errMsg);
    }
    if (meter) {
      meter.ingestJson(data);
      this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status }), { callKind: telemetry.callKind || "chat" });
    }
    const message = data.message || {};
    return {
      usage: { in: Number(data.prompt_eval_count) || 0, out: Number(data.eval_count) || 0 },
      text: message.content || "",
      thinking: message.thinking || "",
      toolCalls: (message.tool_calls || []).map((call) => ({ id: call.id || callId(), name: call.function?.name, args: parseArgs(call.function?.arguments) })),
    };
  }

  /**
   * One model call through a router that speaks the OpenAI chat format
   * (OrcaRouter): same messages and tools as Ollama, same {text, thinking, toolCalls}.
   */
  async routerChat(provider, name, model, { messages, tools = [], effort = "", signal, telemetry = null, onDelta = null, deferCost = false }) {
    const router = this.routers[provider];
    if (!router.key) throw new Error(`${ROUTERS[provider].label}: no API key (CORA_${provider.toUpperCase()}_API_KEY in hush)`);
    const caps = await this.capabilities(model);
    const picture = (image) => ({ type: "image_url", image_url: { url: String(image).startsWith("data:") ? image : `data:${imageMime(image) || "image/png"};base64,${image}` } });
    const out = [];
    for (const message of messages) {
      if (message.role === "assistant") {
        const entry = { role: "assistant", content: message.content || "" };
        if (message.toolCalls?.length) {
          entry.tool_calls = message.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args || {}) } }));
        }
        out.push(entry);
      } else if (message.role === "tool") {
        out.push({ role: "tool", tool_call_id: message.toolCallId, content: String(message.content ?? "") });
        // Tool results carry only text: a screenshot follows as a picture from the user side.
        if (message.image && caps.vision) out.push({ role: "user", content: [{ type: "text", text: `(immagine restituita da ${message.name})` }, picture(message.image)] });
      } else if (message.images?.length && caps.vision) {
        out.push({ role: message.role, content: [{ type: "text", text: String(message.content ?? "") }, ...message.images.map(picture)] });
      } else {
        out.push({ role: message.role, content: String(message.content ?? "") });
      }
    }
    const wantStream = typeof onDelta === "function" && !tools.length;
    const body = { model: name, messages: out, temperature: 0.8 };
    if (wantStream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    // OpenRouter's shape, which OrcaRouter takes for the models that declare reasoning.
    const level = clampEffort(caps.efforts ?? [], effort);
    if (level) body.reasoning = { effort: level };
    if ((effort === "none" || effort === "off") && /^qwen\//i.test(name)) body.enable_thinking = false;
    if (tools.length && caps.tools) {
      body.tools = tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
    }
    const startedAt = Date.now();
    const meter = this.onLlmCall && telemetry ? createHttpStreamMeter({ protocol: "openai", startedAt, requestModel: name }) : null;
    let response;
    try {
      response = await fetch(`${router.url}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${router.key}` },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: 0, error: err?.message || "fetch failed", aborted: Boolean(signal?.aborted), timedOut: err?.name === "TimeoutError" }), { callKind: telemetry.callKind || "chat" });
      throw err;
    }
    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    const isSse = response.ok && wantStream && contentType.includes("text/event-stream");
    let text = "";
    let thinking = "";
    let toolCalls = [];
    let usage = {};
    let data = null;
    if (isSse) {
      let streamed;
      try {
        streamed = await readOpenAiSse(response, { meter, onDelta });
      } catch (err) {
        if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status, error: err?.message || "stream failed", aborted: Boolean(signal?.aborted), timedOut: err?.name === "TimeoutError" }), { callKind: telemetry.callKind || "chat" });
        throw err;
      }
      if (streamed.streamError) {
        const errMsg = `${ROUTERS[provider].label} ${name}: ${streamed.streamError}`;
        if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status, error: errMsg }), { callKind: telemetry.callKind || "chat" });
        throw modelHttpError(response, errMsg);
      }
      text = streamed.text;
      thinking = streamed.thinking;
      usage = { ...streamed.usage };
    } else {
      data = await response.json().catch(() => ({}));
      if (!response.ok || data.error) {
        const reason = data.error?.message || data.error || data.message || response.status;
        const errMsg = `${ROUTERS[provider].label} ${name}: ${String(reason).slice(0, 200)}`;
        if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status, error: errMsg }), { callKind: telemetry.callKind || "chat" });
        throw modelHttpError(response, errMsg);
      }
      const message = data.choices?.[0]?.message || {};
      text = Array.isArray(message.content) ? message.content.map((part) => part.text || "").join("") : message.content || "";
      thinking = message.reasoning_content || message.reasoning || "";
      toolCalls = (message.tool_calls || []).map((call) => ({ id: call.id || callId(), name: call.function?.name, args: parseArgs(call.function?.arguments) }));
      usage = { ...data.usage };
      if (wantStream && text) onDelta(text);
    }
    const routerEndedAt = Date.now();
    const requestId = response.headers.get("x-orca-request-id");
    const shouldDeferCost = Boolean(deferCost || telemetry?.callKind === "voice");
    if (usage.cost == null && requestId && !shouldDeferCost) {
      const cost = await fetchRouterReceipt(router, requestId, { signal });
      if (cost != null) usage.cost = cost;
    }
    const parsedUsage = routerUsage(usage, "OrcaRouter");
    let emitted = null;
    if (meter) {
      if (!isSse && data) meter.ingestJson(data);
      const metric = meter.finish({ httpStatus: response.status, endedAt: routerEndedAt });
      metric.costUsd = extractCostUsd(parsedUsage);
      emitted = this.emitLlmCall(telemetry, model, metric, { callKind: telemetry.callKind || "chat" });
    }
    if (usage.cost == null && requestId && shouldDeferCost && emitted && this.onLlmCall) {
      fetchRouterReceipt(router, requestId, { timeoutMs: 3000 })
        .then((cost) => {
          if (cost == null) return;
          const costUsd = extractCostUsd(routerUsage({ ...usage, cost }, "OrcaRouter"));
          if (costUsd != null) {
            try { this.onLlmCall({ ...emitted, costUsd }); } catch {}
          }
        })
        .catch(() => {});
    }
    return { usage: parsedUsage, text, thinking, toolCalls };
  }

  /**
   * Direct OpenAI-compatible HTTP call to DeepSeek's API for tool-less voice turns,
   * avoiding CLI cold-start overhead while preserving streaming and telemetry.
   */
  async deepseekDirectChat(name, model, { messages, effort = "", signal, credentialId = "", telemetry = null, onDelta = null }) {
    const apiKey = credentialId ? (this.credentials?.secret(credentialId) || "") : this.deepseek.key;
    if (!apiKey) throw new Error("DeepSeek: no API key (CORA_DEEPSEEK_API_KEY in hush)");
    const out = messages.map((message) => ({ role: message.role, content: String(message.content ?? "") }));
    const wantStream = typeof onDelta === "function";
    const body = { model: name, messages: out, temperature: 0.8 };
    if (wantStream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    if ((effort === "none" || effort === "off") && name !== "deepseek-chat") {
      body.thinking = { type: "disabled" };
    }
    const startedAt = Date.now();
    const meter = this.onLlmCall && telemetry ? createHttpStreamMeter({ protocol: "openai", startedAt, requestModel: name }) : null;
    let response;
    try {
      response = await fetch(openaiUrl(this.hermesEnds.deepseek.baseUrl, "/chat/completions"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: 0, error: err?.message || "fetch failed", aborted: Boolean(signal?.aborted), timedOut: err?.name === "TimeoutError" }), { callKind: telemetry.callKind || "chat" });
      throw err;
    }
    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    const isSse = response.ok && wantStream && contentType.includes("text/event-stream");
    let text = "";
    let thinking = "";
    let usage = {};
    let data = null;
    if (isSse) {
      let streamed;
      try {
        streamed = await readOpenAiSse(response, { meter, onDelta });
      } catch (err) {
        if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status, error: err?.message || "stream failed", aborted: Boolean(signal?.aborted), timedOut: err?.name === "TimeoutError" }), { callKind: telemetry.callKind || "chat" });
        throw err;
      }
      if (streamed.streamError) {
        const errMsg = `DeepSeek ${name}: ${streamed.streamError}`;
        if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status, error: errMsg }), { callKind: telemetry.callKind || "chat" });
        throw modelHttpError(response, errMsg);
      }
      text = streamed.text;
      thinking = streamed.thinking;
      usage = { ...streamed.usage };
    } else {
      data = await response.json().catch(() => ({}));
      if (!response.ok || data.error) {
        const reason = data.error?.message || data.error || data.message || response.status;
        const errMsg = `DeepSeek ${name}: ${String(reason).slice(0, 200)}`;
        if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status, error: errMsg }), { callKind: telemetry.callKind || "chat" });
        throw modelHttpError(response, errMsg);
      }
      const message = data.choices?.[0]?.message || {};
      text = Array.isArray(message.content) ? message.content.map((part) => part.text || "").join("") : message.content || "";
      thinking = message.reasoning_content || message.reasoning || "";
      usage = { ...data.usage };
      if (wantStream && text) onDelta(text);
    }
    if (meter) {
      if (!isSse && data) meter.ingestJson(data);
      this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status }), { callKind: telemetry.callKind || "chat" });
    }
    const cached = Number(usage.prompt_tokens_details?.cached_tokens || usage.prompt_cache_hit_tokens) || 0;
    return {
      usage: {
        in: Number(usage.prompt_tokens) || 0,
        out: Number(usage.completion_tokens) || 0,
        ...(cached ? { cacheRead: cached } : {}),
        meter: { ...emptyMeter(), modelSteps: 1, unpriced: 1 },
      },
      text,
      thinking,
      toolCalls: [],
    };
  }

  async customChat(model, { messages, tools = [], effort = "", signal, telemetry = null, onDelta = null }) {
    const parsed = parseCustomModelId(model);
    if (!parsed || parsed.harness !== "custom") throw new Error(`modello custom non valido: ${model}`);
    const ep = this.customEndpoints?.record(parsed.endpointId);
    if (!ep) throw new Error(`endpoint custom non trovato (${parsed.endpointId})`);
    const headers = this.customEndpoints.headers(ep.id);
    if (ep.protocol === "anthropic") {
      return this.anthropicCustomChat(ep, parsed.modelName, model, { messages, tools, effort, signal, headers, telemetry });
    }
    return this.openaiCustomChat(ep, parsed.modelName, model, { messages, tools, effort, signal, headers, telemetry, onDelta });
  }

  async openaiCustomChat(ep, name, model, { messages, tools = [], effort = "", signal, headers, telemetry = null, onDelta = null }) {
    const caps = await this.capabilities(model);
    const picture = (image) => ({ type: "image_url", image_url: { url: String(image).startsWith("data:") ? image : `data:${imageMime(image) || "image/png"};base64,${image}` } });
    const out = [];
    for (const message of messages) {
      if (message.role === "assistant") {
        const entry = { role: "assistant", content: message.content || "" };
        if (message.toolCalls?.length) {
          entry.tool_calls = message.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args || {}) } }));
        }
        out.push(entry);
      } else if (message.role === "tool") {
        out.push({ role: "tool", tool_call_id: message.toolCallId, content: String(message.content ?? "") });
        if (message.image && caps.vision) out.push({ role: "user", content: [{ type: "text", text: `(immagine restituita da ${message.name})` }, picture(message.image)] });
      } else if (message.images?.length && caps.vision) {
        out.push({ role: message.role, content: [{ type: "text", text: String(message.content ?? "") }, ...message.images.map(picture)] });
      } else {
        out.push({ role: message.role, content: String(message.content ?? "") });
      }
    }
    const wantStream = typeof onDelta === "function" && !tools.length;
    const body = { model: name, messages: out, temperature: 0.8 };
    if (wantStream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    if (effort) body.reasoning_effort = effort === "off" ? "none" : effort;
    if (tools.length && caps.tools) {
      body.tools = tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
    }
    const startedAt = Date.now();
    const meter = this.onLlmCall && telemetry ? createHttpStreamMeter({ protocol: "openai", startedAt, requestModel: name }) : null;
    let response;
    try {
      response = await fetch(openaiUrl(ep.baseUrl, "/chat/completions"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: 0, error: err?.message || "fetch failed", aborted: Boolean(signal?.aborted), timedOut: err?.name === "TimeoutError" }), { callKind: telemetry.callKind || "chat", endpointName: ep.name });
      throw err;
    }
    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    const isSse = response.ok && wantStream && contentType.includes("text/event-stream");
    let text = "";
    let thinking = "";
    let toolCalls = [];
    let usage = {};
    let data = null;
    if (isSse) {
      let streamed;
      try {
        streamed = await readOpenAiSse(response, { meter, onDelta });
      } catch (err) {
        if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status, error: err?.message || "stream failed", aborted: Boolean(signal?.aborted), timedOut: err?.name === "TimeoutError" }), { callKind: telemetry.callKind || "chat", endpointName: ep.name });
        throw err;
      }
      if (streamed.streamError) {
        const errMsg = `${ep.name} (${name}): ${streamed.streamError}`;
        if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status, error: errMsg }), { callKind: telemetry.callKind || "chat", endpointName: ep.name });
        throw modelHttpError(response, errMsg);
      }
      text = streamed.text;
      thinking = streamed.thinking;
      usage = { ...streamed.usage };
    } else {
      data = await response.json().catch(() => ({}));
      if (!response.ok || data.error) {
        const reason = data.error?.message || data.error || data.message || response.status;
        const errMsg = `${ep.name} (${name}): ${String(reason).slice(0, 200)}`;
        if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status, error: errMsg }), { callKind: telemetry.callKind || "chat", endpointName: ep.name });
        throw modelHttpError(response, errMsg);
      }
      const message = data.choices?.[0]?.message || {};
      text = Array.isArray(message.content) ? message.content.map((part) => part.text || "").join("") : message.content || "";
      thinking = message.reasoning_content || message.reasoning || "";
      toolCalls = (message.tool_calls || []).map((call) => ({ id: call.id || callId(), name: call.function?.name, args: parseArgs(call.function?.arguments) }));
      usage = data.usage || {};
      if (wantStream && text) onDelta(text);
    }
    if (meter) {
      if (!isSse && data) meter.ingestJson(data);
      this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status }), { callKind: telemetry.callKind || "chat", endpointName: ep.name });
    }
    const cached = Number(usage.prompt_tokens_details?.cached_tokens) || 0;
    return {
      usage: {
        in: Number(usage.prompt_tokens) || 0,
        out: Number(usage.completion_tokens) || 0,
        ...(cached ? { cacheRead: cached } : {}),
        meter: { ...emptyMeter(), modelSteps: 1, unpriced: 1 },
      },
      text,
      thinking,
      toolCalls,
    };
  }

  async anthropicCustomChat(ep, name, model, { messages, tools = [], signal, headers, telemetry = null }) {
    const caps = await this.capabilities(model);
    const encodeImage = (image) => {
      const raw = String(image || "");
      const match = /^data:([^;]+);base64,(.*)$/s.exec(raw);
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: match ? match[1] : (imageMime(raw) || "image/png"),
          data: match ? match[2] : raw,
        },
      };
    };
    const systemParts = [];
    const out = [];
    const pushTurn = (role, blocks) => {
      if (!blocks.length) return;
      const last = out[out.length - 1];
      if (last && last.role === role) last.content.push(...blocks);
      else out.push({ role, content: [...blocks] });
    };
    for (const message of messages) {
      if (message.role === "system") {
        const text = String(message.content || "").trim();
        if (text) systemParts.push(text);
        continue;
      }
      if (message.role === "assistant") {
        const blocks = [];
        const text = String(message.content || "");
        if (text) blocks.push({ type: "text", text });
        if (message.toolCalls?.length) {
          for (const call of message.toolCalls) {
            blocks.push({ type: "tool_use", id: call.id || callId(), name: call.name, input: call.args && typeof call.args === "object" ? call.args : {} });
          }
        }
        if (!blocks.length) blocks.push({ type: "text", text: " " });
        pushTurn("assistant", blocks);
        continue;
      }
      if (message.role === "tool") {
        const toolContent = message.image && caps.vision
          ? [{ type: "text", text: String(message.content ?? "") }, encodeImage(message.image)]
          : String(message.content ?? "");
        pushTurn("user", [{ type: "tool_result", tool_use_id: message.toolCallId, content: toolContent }]);
        continue;
      }
      const blocks = [];
      if (message.images?.length && caps.vision) {
        for (const image of message.images) blocks.push(encodeImage(image));
      }
      const text = String(message.content ?? "");
      if (text || !blocks.length) blocks.push({ type: "text", text: text || " " });
      pushTurn("user", blocks);
    }
    const body = { model: name, max_tokens: 8192, messages: out, temperature: 0.8 };
    if (systemParts.length) body.system = systemParts.join("\n\n");
    if (tools.length && caps.tools) {
      body.tools = tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters || { type: "object", properties: {} },
      }));
    }
    const startedAt = Date.now();
    const meter = this.onLlmCall && telemetry ? createHttpStreamMeter({ protocol: "anthropic", startedAt, requestModel: name }) : null;
    let response;
    try {
      response = await fetch(anthropicUrl(ep.baseUrl, "/messages"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: 0, error: err?.message || "fetch failed", aborted: Boolean(signal?.aborted), timedOut: err?.name === "TimeoutError" }), { callKind: telemetry.callKind || "chat", endpointName: ep.name });
      throw err;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.type === "error" || data.error) {
      const reason = data.error?.message || data.error || data.message || response.status;
      const errMsg = `${ep.name} (${name}): ${String(reason).slice(0, 200)}`;
      if (meter) this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status, error: errMsg }), { callKind: telemetry.callKind || "chat", endpointName: ep.name });
      throw modelHttpError(response, errMsg);
    }
    if (meter) {
      meter.ingestJson(data);
      this.emitLlmCall(telemetry, model, meter.finish({ httpStatus: response.status }), { callKind: telemetry.callKind || "chat", endpointName: ep.name });
    }
    const content = Array.isArray(data.content) ? data.content : [];
    const textParts = [];
    const thinkingParts = [];
    const toolCalls = [];
    for (const block of content) {
      if (block?.type === "text" && block.text) textParts.push(String(block.text));
      else if (block?.type === "thinking" && (block.thinking || block.text)) thinkingParts.push(String(block.thinking || block.text));
      else if (block?.type === "tool_use") toolCalls.push({ id: block.id || callId(), name: block.name, args: parseArgs(block.input) });
    }
    const usage = data.usage || {};
    const cacheRead = Number(usage.cache_read_input_tokens) || 0;
    const cacheWrite = Number(usage.cache_creation_input_tokens) || 0;
    return {
      usage: {
        in: (Number(usage.input_tokens) || 0) + cacheRead + cacheWrite,
        out: Number(usage.output_tokens) || 0,
        ...(cacheRead ? { cacheRead } : {}),
        meter: { ...emptyMeter(), modelSteps: 1, unpriced: 1 },
      },
      text: textParts.join(""),
      thinking: thinkingParts.join("\n"),
      toolCalls,
    };
  }
}
