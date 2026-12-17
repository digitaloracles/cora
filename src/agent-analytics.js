import { replyChain } from "./store.js";
import { parseModelRoute } from "./llm-telemetry.js";

export const ANALYTICS_RANGES = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  all: 0,
};

export function normalizeRange(raw) {
  const key = String(raw || "7d").trim().toLowerCase();
  return Object.hasOwn(ANALYTICS_RANGES, key) ? key : "7d";
}

const round1 = (value) => (Number.isFinite(value) ? Math.round(value * 10) / 10 : null);
const round2 = (value) => (Number.isFinite(value) ? Math.round(value * 100) / 100 : null);

function percentile(values, p = 50) {
  const nums = values.filter((n) => typeof n === "number" && Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  if (!nums.length) return null;
  const idx = Math.min(nums.length - 1, Math.max(0, Math.ceil((p / 100) * nums.length) - 1));
  return nums[idx];
}

function mean(values) {
  const nums = values.filter((n) => typeof n === "number" && Number.isFinite(n) && n >= 0);
  if (!nums.length) return null;
  return nums.reduce((sum, n) => sum + n, 0) / nums.length;
}

function weightedGenTokS(calls) {
  let tokSum = 0;
  let msSum = 0;
  const raw = [];
  for (const call of calls) {
    if (call.tokSGen == null || !Number.isFinite(call.tokSGen) || call.tokSGen <= 0) continue;
    raw.push(call.tokSGen);
    if (call.tokensOut > 0 && call.genMs > 0) {
      tokSum += call.tokensOut;
      msSum += call.genMs;
    }
  }
  if (!raw.length) return null;
  if (tokSum > 0 && msSum > 0) return round2(tokSum / (msSum / 1000));
  return round2(mean(raw));
}

function weightedPrefillTokS(calls) {
  let weighted = 0;
  let weightSum = 0;
  const raw = [];
  for (const call of calls) {
    if (call.tokSPrefill == null || !Number.isFinite(call.tokSPrefill) || call.tokSPrefill <= 0) continue;
    raw.push(call.tokSPrefill);
    if (call.prefillMs > 0) {
      weighted += call.tokSPrefill * call.prefillMs;
      weightSum += call.prefillMs;
    }
  }
  if (!raw.length) return null;
  if (weightSum > 0) return round2(weighted / weightSum);
  return round2(mean(raw));
}

const SOURCE_ORDER = ["exact_timings", "stream_measured", "http_measured", "api_measured", "turn_estimated", "none"];

function precisionStats(calls) {
  const counts = { exact_timings: 0, stream_measured: 0, http_measured: 0, api_measured: 0, turn_estimated: 0, none: 0 };
  for (const call of calls) {
    const src = Object.hasOwn(counts, call.tokSSource) ? call.tokSSource : "none";
    counts[src] += 1;
  }
  let dominant = "none";
  let best = 0;
  for (const key of SOURCE_ORDER) {
    if (key === "none") continue;
    if (counts[key] > best) { best = counts[key]; dominant = key; }
  }
  return { counts, dominant };
}

function summarizeCalls(calls) {
  let callsOk = 0;
  let callsError = 0;
  let callsTimeout = 0;
  let callsFallback = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let tokensCached = 0;
  let tokensReasoning = 0;
  let costSum = 0;
  let hasCost = false;

  const genRates = [];
  const ttfts = [];
  const durations = [];

  for (const call of calls) {
    if (call.status === "ok") callsOk += 1;
    else {
      callsError += 1;
      if (call.status === "timeout") callsTimeout += 1;
    }
    if (call.isFallback) callsFallback += 1;
    tokensIn += call.tokensIn || 0;
    tokensOut += call.tokensOut || 0;
    tokensCached += call.tokensCached || 0;
    tokensReasoning += call.tokensReasoning || 0;
    if (typeof call.costUsd === "number" && Number.isFinite(call.costUsd)) {
      costSum += call.costUsd;
      hasCost = true;
    }
    if (call.tokSGen != null && call.tokSGen > 0) genRates.push(call.tokSGen);
    if (call.ttftMs != null && call.ttftMs >= 0) ttfts.push(call.ttftMs);
    if (call.durationMs != null && call.durationMs >= 0) durations.push(call.durationMs);
  }

  const total = calls.length;
  const prec = precisionStats(calls);
  const tokSGenP50 = percentile(genRates, 50);
  const ttftAvg = mean(ttfts);
  const ttftP95 = percentile(ttfts, 95);
  const durAvg = mean(durations);
  const durP95 = percentile(durations, 95);

  return {
    callsTotal: total,
    callsOk,
    callsError,
    callsTimeout,
    callsFallback,
    errorRatePct: total > 0 ? round1((callsError / total) * 100) : 0,
    tokensIn,
    tokensOut,
    tokensCached,
    tokensReasoning,
    cacheHitPct: tokensIn > 0 && tokensCached > 0 ? round1((tokensCached / tokensIn) * 100) : null,
    costUsd: hasCost ? Math.round(costSum * 1e6) / 1e6 : null,
    tokSGenAvg: weightedGenTokS(calls),
    tokSGenP50: tokSGenP50 != null ? round2(tokSGenP50) : null,
    tokSGenMin: genRates.length ? round2(Math.min(...genRates)) : null,
    tokSGenMax: genRates.length ? round2(Math.max(...genRates)) : null,
    tokSPrefillAvg: weightedPrefillTokS(calls),
    ttftAvgMs: ttftAvg != null ? Math.round(ttftAvg) : null,
    ttftP95Ms: ttftP95 != null ? Math.round(ttftP95) : null,
    durationAvgMs: durAvg != null ? Math.round(durAvg) : null,
    durationP95Ms: durP95 != null ? Math.round(durP95) : null,
    measuredCalls: genRates.length,
    precisionBreakdown: prec.counts,
    dominantSource: prec.dominant,
  };
}

function summarizeControl(controlCalls) {
  const base = summarizeCalls(controlCalls);
  const byOpMap = new Map();
  const byModelMap = new Map();
  for (const call of controlCalls) {
    const op = call.callKind || "control";
    const opRow = byOpMap.get(op) || { op, calls: 0, errors: 0, fallbacks: 0, tokensIn: 0, tokensOut: 0, durations: [] };
    opRow.calls += 1;
    if (call.status !== "ok") opRow.errors += 1;
    if (call.isFallback) opRow.fallbacks += 1;
    opRow.tokensIn += call.tokensIn || 0;
    opRow.tokensOut += call.tokensOut || 0;
    if (call.durationMs >= 0) opRow.durations.push(call.durationMs);
    byOpMap.set(op, opRow);

    const mKey = call.model || "unknown";
    const mRow = byModelMap.get(mKey) || { model: mKey, calls: 0, errors: 0, tokensIn: 0, tokensOut: 0, durations: [] };
    mRow.calls += 1;
    if (call.status !== "ok") mRow.errors += 1;
    mRow.tokensIn += call.tokensIn || 0;
    mRow.tokensOut += call.tokensOut || 0;
    if (call.durationMs >= 0) mRow.durations.push(call.durationMs);
    byModelMap.set(mKey, mRow);
  }
  return {
    ...base,
    byOp: [...byOpMap.values()]
      .map((row) => ({ op: row.op, calls: row.calls, errors: row.errors, fallbacks: row.fallbacks, tokensIn: row.tokensIn, tokensOut: row.tokensOut, durationAvgMs: row.durations.length ? Math.round(mean(row.durations)) : null }))
      .sort((a, b) => b.calls - a.calls),
    models: [...byModelMap.values()]
      .map((row) => ({ model: row.model, calls: row.calls, errors: row.errors, tokensIn: row.tokensIn, tokensOut: row.tokensOut, durationAvgMs: row.durations.length ? Math.round(mean(row.durations)) : null }))
      .sort((a, b) => b.calls - a.calls),
  };
}

function buildBuckets({ range, now, timezone, logicalTurns, calls }) {
  const hourly = range === "24h";
  const stepMs = hourly ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  let count = range === "24h" ? 24 : range === "7d" ? 7 : 30;

  let endMs = now;
  let startMs = endMs - count * stepMs;
  if (range === "all") {
    const timestamps = [
      ...logicalTurns.map((t) => t.startedMs).filter(Boolean),
      ...calls.map((c) => c.startedAt).filter(Boolean),
    ];
    if (timestamps.length) {
      const oldest = Math.min(...timestamps);
      const spanDays = Math.max(1, Math.min(30, Math.ceil((now - oldest) / stepMs)));
      count = spanDays;
      startMs = endMs - count * stepMs;
    } else {
      count = 7;
      startMs = endMs - count * stepMs;
    }
  }

  const labelFmt = hourly
    ? new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hour12: false })
    : new Intl.DateTimeFormat("en-CA", { timeZone: timezone, month: "2-digit", day: "2-digit" });

  const buckets = [];
  for (let i = 0; i < count; i++) {
    const bStart = startMs + i * stepMs;
    const bEnd = bStart + stepMs;
    buckets.push({
      key: `${bStart}`,
      label: labelFmt.format(new Date(bStart)),
      startMs: bStart,
      endMs: bEnd,
      turnsPrimary: 0,
      turnsFallback: 0,
      turnsError: 0,
      calls: 0,
      tokensIn: 0,
      tokensOut: 0,
      _calls: [],
    });
  }

  const bucketOf = (ts) => {
    if (!ts || ts < startMs) return null;
    const idx = Math.min(buckets.length - 1, Math.floor((ts - startMs) / stepMs));
    return idx >= 0 ? buckets[idx] : null;
  };

  for (const turn of logicalTurns) {
    const bucket = bucketOf(turn.startedMs);
    if (!bucket) continue;
    if (turn.outcome === "primary") bucket.turnsPrimary += 1;
    else if (turn.outcome === "fallback") bucket.turnsFallback += 1;
    else if (turn.outcome === "error") bucket.turnsError += 1;
  }

  for (const call of calls) {
    const bucket = bucketOf(call.startedAt);
    if (!bucket) continue;
    bucket.calls += 1;
    bucket.tokensIn += call.tokensIn || 0;
    bucket.tokensOut += call.tokensOut || 0;
    bucket._calls.push(call);
  }

  return buckets.map(({ _calls, ...rest }) => {
    const ttfts = _calls.map((c) => c.ttftMs).filter((v) => v != null && v >= 0);
    return {
      ...rest,
      tokSGenAvg: weightedGenTokS(_calls),
      ttftAvgMs: ttfts.length ? Math.round(mean(ttfts)) : null,
    };
  });
}

export function buildAgentAnalytics({
  store,
  agent,
  traces = null,
  customEndpoints = null,
  range: rawRange = "7d",
  includeControl = false,
  timezone = "Europe/Rome",
  now = Date.now(),
}) {
  const range = normalizeRange(rawRange);
  const spanMs = ANALYTICS_RANGES[range];
  const sinceMs = spanMs > 0 ? now - spanMs : 0;
  const sinceIso = sinceMs > 0 ? new Date(sinceMs).toISOString() : "";

  const chain = replyChain(store.settings, agent);
  const configuredModel = chain[0]?.model || agent.model || store.settings.defaultModel || "";
  const configuredFallbacks = chain.slice(1).map((entry) => entry.model);

  const liveTraces = [...(traces?.live?.values() || [])]
    .filter((t) => t.agentId === agent.id && (!sinceIso || t.startedAt >= sinceIso))
    .map((t) => t.summary());
  const storedTraces = store.tracesForAnalytics(agent.id, { sinceIso, limit: 2000 });
  const liveIds = new Set(liveTraces.map((t) => t.id));
  const allTraces = [...liveTraces, ...storedTraces.filter((t) => !liveIds.has(t.id))]
    .filter((t) => t.kind !== "verification");

  const allCalls = store.llmCallsForAgent(agent.id, { sinceMs, limit: 10000 });
  const agentCalls = allCalls.filter((c) => c.role !== "control");
  const controlCalls = allCalls.filter((c) => c.role === "control");
  const selectedCalls = includeControl ? allCalls : agentCalls;

  // Group traces into logical turns by turnId (fallback chains count as 1 logical turn).
  const turnGroups = new Map();
  for (const trace of allTraces) {
    const tid = trace.turnId || trace.id;
    const list = turnGroups.get(tid) || [];
    list.push(trace);
    turnGroups.set(tid, list);
  }

  let completedPrimary = 0;
  let completedFallback = 0;
  let failed = 0;
  let failedAfterFallback = 0;
  let running = 0;
  let fallbackTransitions = 0;
  const logicalTurns = [];

  for (const [turnId, attempts] of turnGroups.entries()) {
    attempts.sort((a, b) => (a.attemptIndex - b.attemptIndex) || (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
    const first = attempts[0];
    const last = attempts[attempts.length - 1];
    const startedMs = Date.parse(first.startedAt) || 0;
    const anyFallback = attempts.some((a) => a.isFallback);
    for (const a of attempts) if (a.isFallback) fallbackTransitions += 1;

    let outcome = "error";
    if (last.status === "running") {
      running += 1;
      outcome = "running";
    } else if (["done", "pass", "ok"].includes(last.status)) {
      if (last.isFallback || attempts.length > 1) {
        completedFallback += 1;
        outcome = "fallback";
      } else {
        completedPrimary += 1;
        outcome = "primary";
      }
    } else {
      failed += 1;
      if (anyFallback) failedAfterFallback += 1;
      outcome = "error";
    }
    logicalTurns.push({ turnId, attempts, first, last, startedMs, outcome });
  }

  const finishedTurns = completedPrimary + completedFallback + failed;
  const turns = {
    total: logicalTurns.length,
    finished: finishedTurns,
    completedPrimary,
    completedFallback,
    failed,
    failedAfterFallback,
    running,
    attemptsTotal: allTraces.length,
    fallbackTransitions,
    primaryPct: finishedTurns > 0 ? round1((completedPrimary / finishedTurns) * 100) : null,
    fallbackPct: finishedTurns > 0 ? round1((completedFallback / finishedTurns) * 100) : null,
    errorPct: finishedTurns > 0 ? round1((failed / finishedTurns) * 100) : null,
  };

  // Per-model / endpoint breakdown
  const modelMap = new Map();
  const ensureModelRow = (model, endpointId = "", endpointName = "") => {
    const route = parseModelRoute(model, { customEndpoints, endpointName });
    const epId = endpointId || route.endpointId || "";
    const key = `${model}|${epId}`;
    let row = modelMap.get(key);
    if (!row) {
      row = {
        model,
        upstreamModel: route.upstreamModel || model,
        harness: route.harness || "",
        provider: route.provider || "",
        endpointId: epId,
        endpointName: endpointName || route.endpointName || "",
        isPrimary: Boolean(configuredModel && model === configuredModel),
        isFallbackUsed: false,
        calls: [],
        traceTurns: new Set(),
        traceTokensIn: 0,
        traceTokensOut: 0,
        traceErrors: 0,
        lastUsedAt: 0,
      };
      modelMap.set(key, row);
    } else if (!row.endpointName && (endpointName || route.endpointName)) {
      row.endpointName = endpointName || route.endpointName;
    }
    return row;
  };

  for (const call of selectedCalls) {
    const row = ensureModelRow(call.model || "unknown", call.endpointId, call.endpointName);
    row.calls.push(call);
    if (call.isFallback) row.isFallbackUsed = true;
    if (call.turnId) row.traceTurns.add(call.turnId);
    else if (call.traceId) row.traceTurns.add(call.traceId);
    if (call.startedAt > row.lastUsedAt) row.lastUsedAt = call.startedAt;
  }

  for (const trace of allTraces) {
    if (!trace.model) continue;
    const row = ensureModelRow(trace.model);
    row.traceTurns.add(trace.turnId || trace.id);
    if (trace.isFallback) row.isFallbackUsed = true;
    row.traceTokensIn += trace.tokensIn || 0;
    row.traceTokensOut += trace.tokensOut || 0;
    if (trace.status === "error" || trace.status === "interrupted") row.traceErrors += 1;
    const ts = Date.parse(trace.startedAt) || 0;
    if (ts > row.lastUsedAt) row.lastUsedAt = ts;
  }

  const models = [...modelMap.values()].map((row) => {
    const stats = summarizeCalls(row.calls);
    const hasCalls = row.calls.length > 0;
    return {
      model: row.model,
      upstreamModel: row.upstreamModel,
      harness: row.harness,
      provider: row.provider,
      endpointId: row.endpointId,
      endpointName: row.endpointName,
      isPrimary: row.isPrimary,
      isFallbackUsed: row.isFallbackUsed,
      turns: row.traceTurns.size,
      calls: stats.callsTotal,
      ok: stats.callsOk,
      errors: hasCalls ? stats.callsError : row.traceErrors,
      fallbackCalls: stats.callsFallback,
      tokensIn: hasCalls ? stats.tokensIn : row.traceTokensIn,
      tokensOut: hasCalls ? stats.tokensOut : row.traceTokensOut,
      tokensCached: stats.tokensCached,
      tokensReasoning: stats.tokensReasoning,
      costUsd: stats.costUsd,
      tokSGenAvg: stats.tokSGenAvg,
      tokSGenMin: stats.tokSGenMin,
      tokSGenMax: stats.tokSGenMax,
      tokSPrefillAvg: stats.tokSPrefillAvg,
      ttftAvgMs: stats.ttftAvgMs,
      durationAvgMs: stats.durationAvgMs,
      dominantSource: stats.dominantSource,
      lastUsedAt: row.lastUsedAt,
    };
  }).sort((a, b) => (b.calls - a.calls) || (b.turns - a.turns) || (b.lastUsedAt - a.lastUsedAt));

  // Build chronological Fallback & Error log
  const callsByTrace = new Map();
  for (const call of agentCalls) {
    if (!call.traceId) continue;
    const list = callsByTrace.get(call.traceId) || [];
    list.push(call);
    callsByTrace.set(call.traceId, list);
  }

  const events = [];
  const seenEventTrace = new Set();
  for (const turn of logicalTurns) {
    for (const attempt of turn.attempts) {
      const attemptCalls = callsByTrace.get(attempt.id) || [];
      const durMs = attempt.endedAt && attempt.startedAt
        ? Math.max(0, (Date.parse(attempt.endedAt) || 0) - (Date.parse(attempt.startedAt) || 0))
        : 0;
      const attemptTokS = weightedGenTokS(attemptCalls);
      const attemptTokensIn = attemptCalls.length ? attemptCalls.reduce((s, c) => s + (c.tokensIn || 0), 0) : (attempt.tokensIn || 0);
      const attemptTokensOut = attemptCalls.length ? attemptCalls.reduce((s, c) => s + (c.tokensOut || 0), 0) : (attempt.tokensOut || 0);
      if (attempt.isFallback) {
        seenEventTrace.add(attempt.id);
        events.push({
          kind: "fallback",
          at: attempt.startedAt,
          atMs: Date.parse(attempt.startedAt) || 0,
          turnId: turn.turnId,
          traceId: attempt.id,
          parentTraceId: attempt.parentTraceId || "",
          channelId: attempt.channelId || "",
          fromModel: attempt.primaryModel || configuredModel || "",
          toModel: attempt.model || "",
          model: attempt.model || "",
          reason: attempt.fallbackReason || attempt.error || "",
          status: attempt.status,
          durationMs: durMs,
          tokensIn: attemptTokensIn,
          tokensOut: attemptTokensOut,
          tokSGen: attemptTokS,
          attemptIndex: attempt.attemptIndex || 0,
          attemptsCount: turn.attempts.length,
        });
      } else if (attempt.status === "error" || attempt.status === "interrupted") {
        seenEventTrace.add(attempt.id);
        events.push({
          kind: attempt.status === "interrupted" ? "interrupted" : "error",
          at: attempt.startedAt,
          atMs: Date.parse(attempt.startedAt) || 0,
          turnId: turn.turnId,
          traceId: attempt.id,
          parentTraceId: attempt.parentTraceId || "",
          channelId: attempt.channelId || "",
          fromModel: attempt.model || "",
          toModel: "",
          model: attempt.model || "",
          reason: attempt.error || attempt.status,
          status: attempt.status,
          durationMs: durMs,
          tokensIn: attemptTokensIn,
          tokensOut: attemptTokensOut,
          tokSGen: attemptTokS,
          attemptIndex: attempt.attemptIndex || 0,
          attemptsCount: turn.attempts.length,
        });
      }
    }
  }

  // Also include failed LLM calls whose trace was not already listed
  for (const call of selectedCalls) {
    if (call.status === "ok") continue;
    if (call.traceId && seenEventTrace.has(call.traceId)) continue;
    events.push({
      kind: call.status === "timeout" ? "timeout" : (call.status === "aborted" ? "interrupted" : "error"),
      at: new Date(call.startedAt).toISOString(),
      atMs: call.startedAt,
      turnId: call.turnId || "",
      traceId: call.traceId || "",
      parentTraceId: "",
      channelId: call.channelId || "",
      fromModel: call.model || "",
      toModel: "",
      model: call.model || "",
      reason: call.error || (call.httpStatus ? `HTTP ${call.httpStatus}` : call.status),
      status: call.status,
      durationMs: call.durationMs || 0,
      tokensIn: call.tokensIn || 0,
      tokensOut: call.tokensOut || 0,
      tokSGen: call.tokSGen,
      attemptIndex: 0,
      attemptsCount: 1,
    });
  }
  events.sort((a, b) => b.atMs - a.atMs);

  const summary = summarizeCalls(selectedCalls);
  const control = summarizeControl(controlCalls);

  // When an agent has historical pre-telemetry traces but 0 llm_calls in window, expose legacy totals clearly.
  const legacyTracesCount = allTraces.filter((t) => !callsByTrace.has(t.id)).length;
  const legacyTokensIn = allTraces.filter((t) => !callsByTrace.has(t.id)).reduce((s, t) => s + (t.tokensIn || 0), 0);
  const legacyTokensOut = allTraces.filter((t) => !callsByTrace.has(t.id)).reduce((s, t) => s + (t.tokensOut || 0), 0);

  const series = buildBuckets({ range, now, timezone, logicalTurns, calls: selectedCalls });

  const recentCalls = selectedCalls.slice(0, 40).map((call) => ({
    id: call.id,
    traceId: call.traceId,
    turnId: call.turnId,
    role: call.role,
    callKind: call.callKind,
    harness: call.harness,
    provider: call.provider,
    endpointId: call.endpointId,
    endpointName: call.endpointName,
    model: call.model,
    upstreamModel: call.upstreamModel,
    isFallback: call.isFallback,
    fallbackReason: call.fallbackReason,
    status: call.status,
    httpStatus: call.httpStatus,
    error: call.error,
    startedAt: call.startedAt,
    durationMs: call.durationMs,
    ttftMs: call.ttftMs,
    tokensIn: call.tokensIn,
    tokensOut: call.tokensOut,
    tokensCached: call.tokensCached,
    tokensReasoning: call.tokensReasoning,
    tokSGen: call.tokSGen,
    tokSPrefill: call.tokSPrefill,
    tokSSource: call.tokSSource,
    costUsd: call.costUsd,
  }));

  return {
    agentId: agent.id,
    agentName: agent.name,
    range,
    includeControl: Boolean(includeControl),
    generatedAt: new Date(now).toISOString(),
    configuredModel,
    configuredFallbacks,
    turns,
    summary,
    control,
    legacy: { tracesWithoutCallTelemetry: legacyTracesCount, tokensIn: legacyTokensIn, tokensOut: legacyTokensOut },
    models,
    series,
    events: events.slice(0, 40),
    recentCalls,
  };
}
