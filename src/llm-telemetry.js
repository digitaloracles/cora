import { randomBytes } from "node:crypto";
const CUSTOM_MODEL_RE = /^(?:([a-z0-9_-]+)\/)?custom\/(ep_[a-f0-9]{12})\/(.+)$/;

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const COMPLETION_PATH_RE = /^\/(?:v\d+\/)?(?:chat\/completions|messages|responses|completions|api\/chat|api\/generate)\/?$/i;

const PROVIDER_BY_HARNESS = {
  claude: "anthropic",
  codex: "openai",
  gemini: "google",
  grok: "xai",
  kimi: "kimi",
  qwen: "qwen",
  mistral: "mistral",
  muse: "meta",
  ollama: "ollama",
  orcarouter: "orcarouter",
  deepseek: "deepseek",
};

const round2 = (value) => (Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : null);
const posInt = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0);
const nonNegIntOrNull = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null);

export function isCompletionRequest(method, rawUrl) {
  if (String(method || "").toUpperCase() !== "POST") return false;
  let pathname = String(rawUrl || "/");
  try {
    pathname = new URL(pathname, "http://127.0.0.1").pathname;
  } catch {
    pathname = pathname.split("?")[0] || "/";
  }
  return COMPLETION_PATH_RE.test(pathname);
}

export function extractRequestModel(body) {
  if (!body) return "";
  try {
    const text = Buffer.isBuffer(body) ? body.toString("utf8") : String(body);
    if (!text || text.length > MAX_JSON_BYTES) return "";
    const parsed = JSON.parse(text);
    return typeof parsed?.model === "string" ? parsed.model.trim().slice(0, 160) : "";
  } catch {
    return "";
  }
}

export function parseModelRoute(model, { customEndpoints = null, endpointName = "" } = {}) {
  const full = String(model || "").trim();
  if (!full) return { harness: "", provider: "", endpointId: "", endpointName: endpointName || "", upstreamModel: "" };

  const customMatch = CUSTOM_MODEL_RE.exec(full);
  if (customMatch) {
    const custom = { harness: customMatch[1] || "custom", endpointId: customMatch[2], modelName: customMatch[3] };
    let resolvedName = endpointName || "";
    if (!resolvedName && customEndpoints) {
      try { resolvedName = (typeof customEndpoints.record === "function" ? customEndpoints.record(custom.endpointId)?.name : customEndpoints.get?.(custom.endpointId)?.name) || ""; } catch {}
    }
    return {
      harness: custom.harness || "custom",
      provider: "custom",
      endpointId: custom.endpointId,
      endpointName: resolvedName,
      upstreamModel: custom.modelName,
    };
  }

  const parts = full.split("/");
  const harness = parts[0] || "";
  const rest = parts.slice(1);
  if (harness === "hermes") {
    if (rest.length >= 2 && ["deepseek", "ollama", "kimi", "mistral", "martllm", "orcarouter"].includes(rest[0])) {
      return { harness, provider: rest[0], endpointId: "", endpointName: endpointName || "", upstreamModel: rest.slice(1).join("/") };
    }
    return { harness, provider: "ollama", endpointId: "", endpointName: endpointName || "", upstreamModel: rest.join("/") };
  }
  if (harness === "deepseek") {
    if (rest.length >= 2 && ["ollama", "martllm", "orcarouter", "mistral"].includes(rest[0])) {
      return { harness, provider: rest[0], endpointId: "", endpointName: endpointName || "", upstreamModel: rest.slice(1).join("/") };
    }
    return { harness, provider: "deepseek", endpointId: "", endpointName: endpointName || "", upstreamModel: rest.join("/") };
  }
  if (harness === "pi") {
    const backend = rest[0] || "";
    const providerMap = { anthropic: "anthropic", "openai-codex": "openai", deepseek: "deepseek", ollama: "ollama", local: "ollama", kimi: "kimi", orcarouter: "orcarouter" };
    return {
      harness,
      provider: providerMap[backend] || backend || "pi",
      endpointId: "",
      endpointName: endpointName || "",
      upstreamModel: rest.slice(1).join("/") || rest.join("/"),
    };
  }
  return {
    harness,
    provider: PROVIDER_BY_HARNESS[harness] || harness,
    endpointId: "",
    endpointName: endpointName || "",
    upstreamModel: rest.join("/"),
  };
}

export function extractCostUsd(usage) {
  if (!usage) return null;
  if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) {
    return Math.round(usage.costUsd * 1e6) / 1e6;
  }
  const costs = Array.isArray(usage?.meter?.costs) ? usage.meter.costs : [];
  let sum = 0;
  let found = false;
  for (const item of costs) {
    if (String(item?.currency || "").toUpperCase() !== "USD") continue;
    if (typeof item.amount === "number" && Number.isFinite(item.amount) && item.amount >= 0) {
      sum += item.amount;
      found = true;
    }
  }
  return found ? Math.round(sum * 1e6) / 1e6 : null;
}

function parseOpenAiUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const cached = posInt(raw.prompt_tokens_details?.cached_tokens)
    || posInt(raw.input_tokens_details?.cached_tokens)
    || posInt(raw.prompt_cache_hit_tokens)
    || posInt(raw.cache_read_input_tokens);
  const reasoning = posInt(raw.completion_tokens_details?.reasoning_tokens)
    || posInt(raw.output_tokens_details?.reasoning_tokens)
    || posInt(raw.reasoning_tokens);
  const prompt = posInt(raw.prompt_tokens) || posInt(raw.input_tokens);
  const completion = posInt(raw.completion_tokens) || posInt(raw.output_tokens);
  if (!prompt && !completion && !cached && !reasoning) return null;
  return { tokensIn: prompt, tokensOut: completion, tokensCached: cached, tokensReasoning: reasoning };
}

function parseTimings(raw) {
  if (!raw || typeof raw !== "object") return null;
  const promptN = posInt(raw.prompt_n);
  const cacheN = posInt(raw.cache_n);
  const promptMs = typeof raw.prompt_ms === "number" && Number.isFinite(raw.prompt_ms) && raw.prompt_ms > 0 ? raw.prompt_ms : null;
  const promptPerSec = typeof raw.prompt_per_second === "number" && Number.isFinite(raw.prompt_per_second) && raw.prompt_per_second > 0 ? raw.prompt_per_second : null;
  const predictedN = posInt(raw.predicted_n);
  const predictedMs = typeof raw.predicted_ms === "number" && Number.isFinite(raw.predicted_ms) && raw.predicted_ms > 0 ? raw.predicted_ms : null;
  const predictedPerSec = typeof raw.predicted_per_second === "number" && Number.isFinite(raw.predicted_per_second) && raw.predicted_per_second > 0 ? raw.predicted_per_second : null;
  if (!promptN && !predictedN && !predictedPerSec && !promptPerSec) return null;
  return { promptN, cacheN, promptMs, promptPerSec, predictedN, predictedMs, predictedPerSec };
}

function hasOpenAiDeltaContent(choice) {
  const delta = choice?.delta;
  if (!delta || typeof delta !== "object") return false;
  if (typeof delta.content === "string" && delta.content.length > 0) return true;
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) return true;
  if (typeof delta.reasoning === "string" && delta.reasoning.length > 0) return true;
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
  if (delta.function_call) return true;
  return false;
}

export function createHttpStreamMeter({ protocol = "openai", startedAt = Date.now(), requestModel = "" } = {}) {
  let mode = "unknown";
  let sseBuffer = "";
  const jsonChunks = [];
  let jsonBytes = 0;
  let jsonOverflow = false;

  let firstTokenAt = null;
  let lastTokenAt = null;
  let reportedModel = requestModel || "";
  let stopReason = "";
  let streamError = "";
  let streamDone = false;

  let tokensIn = 0;
  let tokensOut = 0;
  let tokensCached = 0;
  let tokensReasoning = 0;
  let timings = null;
  let ollamaEvalCount = 0;
  let ollamaEvalNs = 0;
  let ollamaPromptCount = 0;
  let ollamaPromptNs = 0;

  const markToken = (now) => {
    if (firstTokenAt === null) firstTokenAt = now;
    lastTokenAt = now;
  };

  const applyUsage = (usage) => {
    if (!usage) return;
    if (usage.tokensIn > tokensIn) tokensIn = usage.tokensIn;
    if (usage.tokensOut > tokensOut) tokensOut = usage.tokensOut;
    if (usage.tokensCached > tokensCached) tokensCached = usage.tokensCached;
    if (usage.tokensReasoning > tokensReasoning) tokensReasoning = usage.tokensReasoning;
  };

  const inspectEventObject = (obj, now) => {
    if (!obj || typeof obj !== "object") return;
    if (typeof obj.model === "string" && obj.model) reportedModel = obj.model.slice(0, 160);
    if (obj.error) {
      streamError = String(obj.error?.message || obj.error || "").replace(/\s+/g, " ").trim().slice(0, 240);
    }

    if (obj.timings) {
      const parsedTimings = parseTimings(obj.timings);
      if (parsedTimings) timings = parsedTimings;
    }

    if (typeof obj.eval_duration === "number" && obj.eval_duration > 0) {
      ollamaEvalNs = obj.eval_duration;
      ollamaEvalCount = posInt(obj.eval_count);
    }
    if (typeof obj.prompt_eval_duration === "number" && obj.prompt_eval_duration > 0) {
      ollamaPromptNs = obj.prompt_eval_duration;
      ollamaPromptCount = posInt(obj.prompt_eval_count);
    }
    if (obj.done === true) streamDone = true;

    // OpenAI Chat Completions stream or non-stream
    if (Array.isArray(obj.choices)) {
      for (const choice of obj.choices) {
        if (hasOpenAiDeltaContent(choice)) markToken(now);
        if (choice?.finish_reason) stopReason = String(choice.finish_reason);
      }
    }
    if (obj.usage) {
      applyUsage(parseOpenAiUsage(obj.usage));
    }

    // Anthropic Messages SSE events
    if (obj.type === "message_start" && obj.message) {
      if (typeof obj.message.model === "string" && obj.message.model) reportedModel = obj.message.model.slice(0, 160);
      const u = obj.message.usage;
      if (u) {
        const cacheRead = posInt(u.cache_read_input_tokens);
        const cacheWrite = posInt(u.cache_creation_input_tokens);
        const inp = posInt(u.input_tokens) + cacheRead + cacheWrite;
        applyUsage({ tokensIn: inp, tokensOut: posInt(u.output_tokens), tokensCached: cacheRead, tokensReasoning: 0 });
      }
    } else if (obj.type === "content_block_delta") {
      const d = obj.delta;
      if (d && (d.text || d.thinking || d.partial_json)) markToken(now);
    } else if (obj.type === "message_delta") {
      if (obj.delta?.stop_reason) stopReason = String(obj.delta.stop_reason);
      if (obj.usage) {
        const u = obj.usage;
        const cacheRead = posInt(u.cache_read_input_tokens);
        const cacheWrite = posInt(u.cache_creation_input_tokens);
        const inp = posInt(u.input_tokens) ? posInt(u.input_tokens) + cacheRead + cacheWrite : 0;
        applyUsage({ tokensIn: inp, tokensOut: posInt(u.output_tokens), tokensCached: cacheRead, tokensReasoning: 0 });
      }
    } else if (obj.type === "message_stop") {
      streamDone = true;
    } else if (obj.type === "message" && obj.usage) {
      // Anthropic non-streaming JSON response
      const u = obj.usage;
      const cacheRead = posInt(u.cache_read_input_tokens);
      const cacheWrite = posInt(u.cache_creation_input_tokens);
      applyUsage({
        tokensIn: posInt(u.input_tokens) + cacheRead + cacheWrite,
        tokensOut: posInt(u.output_tokens),
        tokensCached: cacheRead,
        tokensReasoning: 0,
      });
      if (obj.stop_reason) stopReason = String(obj.stop_reason);
    }

    // OpenAI Responses API SSE events
    if (obj.type === "response.output_text.delta" || obj.type === "response.reasoning_summary_text.delta" || obj.type === "response.function_call_arguments.delta") {
      if (obj.delta) markToken(now);
    } else if (obj.type === "response.completed" && obj.response) {
      streamDone = true;
      if (typeof obj.response.model === "string" && obj.response.model) reportedModel = obj.response.model.slice(0, 160);
      if (obj.response.usage) applyUsage(parseOpenAiUsage(obj.response.usage));
      if (obj.response.status) stopReason = String(obj.response.status);
    } else if (obj.object === "response" && obj.usage) {
      applyUsage(parseOpenAiUsage(obj.usage));
      if (obj.status) stopReason = String(obj.status);
    }
  };

  const processSseLine = (rawLine, now) => {
    const line = rawLine.trim();
    if (!line || !line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === "[DONE]") { streamDone = true; return; }
    try {
      inspectEventObject(JSON.parse(payload), now);
    } catch {}
  };

  return {
    onResponse(status, contentType = "") {
      const ct = String(contentType || "").toLowerCase();
      if (ct.includes("text/event-stream")) mode = "sse";
      else if (ct.includes("application/json") || ct.includes("+json")) mode = "json";
      else mode = status >= 400 ? "json" : "unknown";
    },
    push(chunk) {
      const now = Date.now();
      const buf = Buffer.isBuffer(chunk) ? chunk : (chunk instanceof Uint8Array ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) : Buffer.from(String(chunk)));
      if (mode === "unknown") {
        const probe = buf.toString("utf8", 0, Math.min(buf.length, 64)).trimStart();
        if (probe.startsWith("data:") || probe.startsWith("event:")) mode = "sse";
        else if (probe.startsWith("{")) mode = "json";
      }
      if (mode === "sse") {
        sseBuffer += buf.toString("utf8");
        let idx;
        while ((idx = sseBuffer.indexOf("\n")) !== -1) {
          const line = sseBuffer.slice(0, idx);
          sseBuffer = sseBuffer.slice(idx + 1);
          processSseLine(line, now);
        }
      } else if (mode === "json" && !jsonOverflow) {
        if (jsonBytes + buf.length > MAX_JSON_BYTES) {
          jsonOverflow = true;
          jsonChunks.length = 0;
        } else {
          jsonChunks.push(buf);
          jsonBytes += buf.length;
        }
      }
    },
    ingestJson(obj) {
      mode = "json";
      inspectEventObject(obj, Date.now());
    },
    isComplete() {
      if (mode === "sse" && sseBuffer.trim()) {
        const trailing = sseBuffer.trim();
        if (trailing === "data: [DONE]" || trailing === "data:[DONE]") streamDone = true;
      }
      return !streamError && (streamDone || Boolean(stopReason));
    },
    finish({ httpStatus = 0, endedAt = Date.now(), error = "", aborted = false, timedOut = false } = {}) {
      if (mode === "sse" && sseBuffer.trim()) {
        processSseLine(sseBuffer, endedAt);
        sseBuffer = "";
      } else if (mode === "json" && jsonChunks.length) {
        try {
          const obj = JSON.parse(Buffer.concat(jsonChunks).toString("utf8"));
          inspectEventObject(obj, endedAt);
        } catch {}
        jsonChunks.length = 0;
      }

      if (timings) {
        if (!tokensIn && (timings.promptN || timings.cacheN)) tokensIn = timings.promptN + timings.cacheN;
        if (!tokensCached && timings.cacheN) tokensCached = timings.cacheN;
        if (!tokensOut && timings.predictedN) tokensOut = timings.predictedN;
      }
      if (!tokensIn && ollamaPromptCount) tokensIn = ollamaPromptCount;
      if (!tokensOut && ollamaEvalCount) tokensOut = ollamaEvalCount;

      const durationMs = Math.max(0, endedAt - startedAt);
      let ttftMs = firstTokenAt !== null ? Math.max(0, firstTokenAt - startedAt) : null;
      let prefillMs = null;
      let genMs = null;
      let tokSGen = null;
      let tokSPrefill = null;
      let tokSSource = "none";

      if (timings && (timings.predictedPerSec || (timings.predictedN > 0 && timings.predictedMs > 0))) {
        tokSSource = "exact_timings";
        tokSGen = round2(timings.predictedPerSec || (timings.predictedN / (timings.predictedMs / 1000)));
        genMs = nonNegIntOrNull(timings.predictedMs || (tokSGen ? (timings.predictedN / tokSGen) * 1000 : null));
        if (timings.promptPerSec || (timings.promptN > 0 && timings.promptMs > 0)) {
          tokSPrefill = round2(timings.promptPerSec || (timings.promptN / (timings.promptMs / 1000)));
          prefillMs = nonNegIntOrNull(timings.promptMs || (tokSPrefill ? (timings.promptN / tokSPrefill) * 1000 : null));
        }
        if (ttftMs === null && prefillMs !== null) ttftMs = prefillMs;
      } else if (ollamaEvalNs > 0 && ollamaEvalCount > 0) {
        tokSSource = "exact_timings";
        genMs = Math.round(ollamaEvalNs / 1e6);
        tokSGen = round2(ollamaEvalCount / (ollamaEvalNs / 1e9));
        if (ollamaPromptNs > 0 && ollamaPromptCount > 0) {
          prefillMs = Math.round(ollamaPromptNs / 1e6);
          tokSPrefill = round2(ollamaPromptCount / (ollamaPromptNs / 1e9));
        }
        if (ttftMs === null && prefillMs !== null) ttftMs = prefillMs;
      } else if (mode === "sse" && firstTokenAt !== null && tokensOut > 0) {
        const streamGenMs = Math.max(0, (lastTokenAt || endedAt) - firstTokenAt);
        if (streamGenMs >= 50 && tokensOut >= 2) {
          tokSSource = "stream_measured";
          genMs = streamGenMs;
          tokSGen = round2(tokensOut / (streamGenMs / 1000));
        } else if (durationMs >= 50) {
          tokSSource = "http_measured";
          genMs = durationMs;
          tokSGen = round2(tokensOut / (durationMs / 1000));
        }
      } else if (tokensOut > 0 && durationMs >= 50) {
        tokSSource = "http_measured";
        genMs = durationMs;
        tokSGen = round2(tokensOut / (durationMs / 1000));
      }

      const cleanError = String(error || streamError || (httpStatus >= 400 ? `HTTP ${httpStatus}` : "")).replace(/\s+/g, " ").trim().slice(0, 240);
      const status = timedOut
        ? "timeout"
        : aborted
          ? "aborted"
          : (httpStatus >= 400 || Boolean(error) || Boolean(streamError))
            ? "error"
            : "ok";

      return {
        status,
        httpStatus: Number(httpStatus) || 0,
        error: status === "ok" ? "" : cleanError,
        startedAt,
        endedAt,
        durationMs,
        ttftMs,
        prefillMs,
        genMs,
        tokensIn,
        tokensOut,
        tokensCached,
        tokensReasoning,
        tokSGen,
        tokSPrefill,
        tokSSource,
        upstreamModel: reportedModel || requestModel || "",
        meta: {
          protocol,
          streamed: mode === "sse",
          ...(stopReason ? { stopReason } : {}),
        },
      };
    },
  };
}

export function buildLlmCallRecord(base = {}, metrics = {}) {
  const startedAt = Number(metrics.startedAt) || Number(base.startedAt) || Date.now();
  const endedAt = Math.max(startedAt, Number(metrics.endedAt) || Date.now());
  const durationMs = nonNegIntOrNull(metrics.durationMs) ?? Math.max(0, endedAt - startedAt);
  const role = base.role === "control" ? "control" : "agent";
  return {
    id: base.id || `llm_${randomBytes(8).toString("hex")}`,
    agentId: String(base.agentId || ""),
    traceId: String(base.traceId || ""),
    turnId: String(base.turnId || ""),
    channelId: String(base.channelId || ""),
    role,
    callKind: String(base.callKind || (role === "control" ? "control" : "turn")).slice(0, 40),
    harness: String(base.harness || "").slice(0, 40),
    provider: String(base.provider || "").slice(0, 40),
    endpointId: String(base.endpointId || "").slice(0, 40),
    endpointName: String(base.endpointName || "").slice(0, 120),
    model: String(base.model || "").slice(0, 200),
    upstreamModel: String(metrics.upstreamModel || base.upstreamModel || "").slice(0, 160),
    isFallback: Boolean(base.isFallback),
    fallbackReason: String(base.fallbackReason || "").replace(/\s+/g, " ").trim().slice(0, 240),
    status: ["ok", "error", "timeout", "aborted"].includes(metrics.status) ? metrics.status : "ok",
    httpStatus: Number(metrics.httpStatus) || 0,
    error: String(metrics.error || "").replace(/\s+/g, " ").trim().slice(0, 240),
    startedAt,
    endedAt,
    durationMs,
    ttftMs: nonNegIntOrNull(metrics.ttftMs),
    prefillMs: nonNegIntOrNull(metrics.prefillMs),
    genMs: nonNegIntOrNull(metrics.genMs),
    tokensIn: posInt(metrics.tokensIn),
    tokensOut: posInt(metrics.tokensOut),
    tokensCached: posInt(metrics.tokensCached),
    tokensReasoning: posInt(metrics.tokensReasoning),
    tokSGen: round2(metrics.tokSGen),
    tokSPrefill: round2(metrics.tokSPrefill),
    tokSSource: ["exact_timings", "stream_measured", "http_measured", "api_measured", "turn_estimated", "none"].includes(metrics.tokSSource)
      ? metrics.tokSSource
      : "none",
    costUsd: typeof metrics.costUsd === "number" && Number.isFinite(metrics.costUsd) && metrics.costUsd >= 0
      ? Math.round(metrics.costUsd * 1e6) / 1e6
      : null,
    meta: metrics.meta && typeof metrics.meta === "object" ? metrics.meta : null,
  };
}

export function computeCliTurnCall(base, { startedAt, endedAt = Date.now(), toolTimeMs = 0, toolCalls = 0, usage = null, telemetry = null, error = null, aborted = false, timedOut = false } = {}) {
  const durationMs = Math.max(0, endedAt - startedAt);
  const tokensIn = posInt(usage?.in);
  const tokensOut = posInt(usage?.out);
  const tokensCached = posInt(usage?.cacheRead) || posInt(telemetry?.cacheRead);
  const tokensReasoning = posInt(usage?.reasoning) || posInt(telemetry?.reasoningTokens);
  const costUsd = typeof telemetry?.costUsd === "number" && Number.isFinite(telemetry.costUsd) && telemetry.costUsd >= 0
    ? telemetry.costUsd
    : extractCostUsd(usage);

  let genMs = null;
  let tokSGen = null;
  let tokSSource = "none";

  const durationApiMs = nonNegIntOrNull(telemetry?.durationApiMs);
  if (durationApiMs && durationApiMs >= 50 && tokensOut > 0) {
    tokSSource = "api_measured";
    genMs = durationApiMs;
    tokSGen = round2(tokensOut / (durationApiMs / 1000));
  } else if (tokensOut > 0) {
    const modelMs = Math.max(0, durationMs - Math.max(0, Math.round(toolTimeMs || 0)));
    if (modelMs >= 50) {
      tokSSource = "turn_estimated";
      genMs = modelMs;
      tokSGen = round2(tokensOut / (modelMs / 1000));
    }
  }

  const status = timedOut ? "timeout" : aborted ? "aborted" : error ? "error" : "ok";
  const errMsg = error ? String(error?.message || error).replace(/\s+/g, " ").trim().slice(0, 240) : "";

  return buildLlmCallRecord(base, {
    status,
    error: errMsg,
    startedAt,
    endedAt,
    durationMs,
    genMs,
    tokensIn,
    tokensOut,
    tokensCached,
    tokensReasoning,
    tokSGen,
    tokSSource,
    costUsd,
    upstreamModel: telemetry?.upstreamModel || base.upstreamModel || "",
    meta: {
      ...(toolCalls ? { toolCalls } : {}),
      ...(toolTimeMs ? { toolTimeMs: Math.round(toolTimeMs) } : {}),
      ...(telemetry?.llmSteps ? { llmSteps: telemetry.llmSteps } : {}),
    },
  });
}
