// Decider telemetry and conversation health snapshots for the Banco Health tab.
// Stores non-sensitive call metadata (operation, model, latency, outcome, attempts,
// trace linkage) and combines it with live ModelHealth state, running traces, and
// loop pauses to show whether the Decider is healthy or slowing conversations down.

import { randomBytes } from "node:crypto";
import { decisionChain } from "./store.js";
import { defaultModelHealth, modelEntryKey } from "./model-health.js";
import { subscriptionProviderOf } from "./harnesses.js";

export const DECIDER_OPS = [
  "goalFor",
  "goalCheck",
  "evaluateMessage",
  "workBlockCheck",
  "disengagement",
  "harnessRecovery",
  "assessProgress",
  "voiceReplyMode",
];

export const DECIDER_WINDOWS = {
  "1h": 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  all: 0,
};

export function normalizeWindow(raw) {
  const key = String(raw || "24h").trim().toLowerCase();
  return Object.hasOwn(DECIDER_WINDOWS, key) ? key : "24h";
}

export function percentile(values, p = 95) {
  const nums = values.filter((n) => typeof n === "number" && Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const rank = Math.min(nums.length - 1, Math.max(0, Math.ceil((p / 100) * nums.length) - 1));
  return Math.round(nums[rank]);
}

function average(values) {
  const nums = values.filter((n) => typeof n === "number" && Number.isFinite(n) && n >= 0);
  if (!nums.length) return 0;
  return Math.round(nums.reduce((sum, n) => sum + n, 0) / nums.length);
}

function clipText(value, max = 160) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
}

function normalizeAttempt(attempt) {
  const rawStatus = String(attempt?.status || "error");
  const status = rawStatus === "accepted" ? "ok" : rawStatus;
  return {
    model: String(attempt?.model || ""),
    subscriptionId: String(attempt?.subscriptionId || ""),
    credentialId: String(attempt?.credentialId || ""),
    status,
    elapsedMs: Math.max(0, Math.round(Number(attempt?.elapsedMs) || 0)),
    error: clipText(attempt?.error, 160),
    asFallback: Boolean(attempt?.asFallback),
  };
}

function isDisconnectedConfig(store, subscriptions, entry) {
  if (!entry?.model || !subscriptions || typeof store?.subscription !== "function") return null;
  const account = subscriptionProviderOf(entry.model);
  if (!account) return null;
  const service = account === "pi" ? String(entry.model).split("/")[1] || "" : "";
  const subId = entry.subscriptionId || subscriptions.defaultId?.(account, service) || "";
  if (!subId) return { status: "disconnected", reason: "Account da collegare" };
  const sub = store.subscription(subId);
  if (sub && sub.status === "disconnected") return { status: "disconnected", reason: "Account disconnesso" };
  return null;
}

function accountLabelFor(store, entry) {
  if (entry?.subscriptionId && typeof store?.subscription === "function") {
    const sub = store.subscription(entry.subscriptionId);
    if (sub) return sub.label || sub.email || sub.provider || "";
  }
  if (entry?.credentialId && typeof store?.credential === "function") {
    const cred = store.credential(entry.credentialId);
    if (cred) return cred.label || cred.provider || "";
  }
  return "";
}

function channelNameFor(brain, channelId) {
  if (!channelId) return "";
  if (typeof brain?.channelLabel === "function") {
    try { return brain.channelLabel(channelId) || String(channelId); } catch {}
  }
  return String(channelId);
}

export class DeciderHealth {
  constructor({ store, modelHealth = defaultModelHealth, emit = () => {} }) {
    this.store = store;
    this.modelHealth = modelHealth || defaultModelHealth;
    this.emit = emit;
  }

  record(input) {
    const attempts = Array.isArray(input?.attempts) ? input.attempts.map(normalizeAttempt) : [];
    const lastAttempt = attempts.at(-1) || null;
    const outcome = ["ok", "fallback", "error", "timeout"].includes(input?.outcome) ? input.outcome : "error";
    const record = {
      id: input?.id || `dc_${randomBytes(6).toString("hex")}`,
      at: Number.isFinite(input?.at) ? Math.round(input.at) : Date.now(),
      op: String(input?.op || "unknown"),
      model: String(input?.model || lastAttempt?.model || ""),
      subscriptionId: String(input?.subscriptionId || lastAttempt?.subscriptionId || ""),
      credentialId: String(input?.credentialId || lastAttempt?.credentialId || ""),
      primaryModel: String(input?.primaryModel || ""),
      outcome,
      fallback: Boolean(input?.fallback || outcome === "fallback"),
      primarySkipped: Boolean(input?.primarySkipped),
      skippedKeys: Array.isArray(input?.skippedKeys) ? input.skippedKeys.map(String) : [],
      elapsedMs: Math.max(0, Math.round(Number(input?.elapsedMs) || 0)),
      verdict: clipText(input?.verdict, 80),
      error: clipText(input?.error, 160),
      agentId: String(input?.agentId || ""),
      channelId: String(input?.channelId || ""),
      traceId: String(input?.traceId || ""),
      triggeredPause: String(input?.triggeredPause || ""),
      attempts,
    };
    this.store?.appendDeciderCall?.(record);
    try {
      this.emit?.({
        type: "decider",
        op: record.op,
        outcome: record.outcome,
        model: record.model,
        elapsedMs: record.elapsedMs,
        agentId: record.agentId,
        channelId: record.channelId,
        traceId: record.traceId,
      });
    } catch {}
    return record;
  }

  attachTrace(callId, traceId) {
    if (!callId || !traceId) return;
    this.store?.attachDeciderCallTrace?.(callId, traceId);
  }

  markPause(callId, reason = "loop") {
    if (!callId) return;
    this.store?.markDeciderCallPause?.(callId, reason);
  }

  snapshot({
    window = "24h",
    now = Date.now(),
    traces = null,
    brain = null,
    subscriptions = null,
    filterCall = () => true,
    filterTrace = () => true,
    filterPause = () => true,
    recentLimit = 80,
  } = {}) {
    const win = normalizeWindow(window);
    const windowMs = DECIDER_WINDOWS[win];
    const since = windowMs > 0 ? Math.max(0, now - windowMs) : 0;
    const sinceIso = since > 0 ? new Date(since).toISOString() : "";

    const rawCalls = this.store?.recentDeciderCalls?.({ since, limit: 2500 }) || [];
    const calls = rawCalls.filter((call) => filterCall(call));

    // Agent lookup for display labels.
    const agentNames = new Map((this.store?.agents?.() || []).map((agent) => [agent.id, agent.name]));

    // 1. Configured chain + live health state + per-model stats in window.
    const configured = decisionChain(this.store?.settings || {});
    const chainMap = new Map();
    const ensureModelRow = (entry, { role = "historical", index = -1 } = {}) => {
      const key = modelEntryKey(entry);
      let row = chainMap.get(key);
      if (!row) {
        const live = this.modelHealth.inspect(entry, now);
        const disconnected = role !== "historical" ? isDisconnectedConfig(this.store, subscriptions, entry) : null;
        const state = disconnected ? "blocked" : live.state;
        row = {
          key,
          index,
          role,
          model: String(entry.model || ""),
          subscriptionId: String(entry.subscriptionId || ""),
          credentialId: String(entry.credentialId || ""),
          accountLabel: accountLabelFor(this.store, entry),
          state,
          stateReason: disconnected ? disconnected.status : live.status,
          stateDetail: disconnected ? disconnected.reason : live.reason,
          stateScope: disconnected ? "account" : live.scope,
          until: disconnected ? 0 : live.until,
          remainingMs: disconnected ? 0 : live.remainingMs,
          requests: 0,
          ok: 0,
          errors: 0,
          timeouts: 0,
          fallbacksIn: 0,
          fallbacksOut: 0,
          skipped: 0,
          durations: [],
          lastAt: 0,
          lastStatus: "",
        };
        chainMap.set(key, row);
      }
      return row;
    };

    configured.forEach((entry, index) => {
      ensureModelRow(entry, { role: index === 0 ? "primary" : "backup", index });
    });

    // Aggregate calls, attempts, per-operation stats, goalChecks, recoveries, and per-trace decider overhead.
    const opMap = new Map(DECIDER_OPS.map((op) => [op, { op, calls: 0, ok: 0, fallback: 0, errors: 0, timeouts: 0, durations: [] }]));
    const byTrace = new Map();
    const callDurations = [];
    let okCalls = 0;
    let fallbackCalls = 0;
    let errorCalls = 0;
    let timeoutCalls = 0;
    let totalDeciderMs = 0;

    const goalChecks = { total: 0, met: 0, retries: 0, blocked: 0, failed: 0, turnsWithRetries: 0, stalled: 0 };
    const retryTraceIds = new Set();
    const recoveries = { total: 0, restarted: 0, declined: 0, failed: 0 };
    const pauseCallKeys = new Set();

    for (const call of calls) {
      callDurations.push(call.elapsedMs);
      totalDeciderMs += call.elapsedMs;
      if (call.outcome === "ok") okCalls += 1;
      else if (call.outcome === "fallback") fallbackCalls += 1;
      else if (call.outcome === "timeout") timeoutCalls += 1;
      else errorCalls += 1;

      if (!opMap.has(call.op)) opMap.set(call.op, { op: call.op, calls: 0, ok: 0, fallback: 0, errors: 0, timeouts: 0, durations: [] });
      const opRow = opMap.get(call.op);
      opRow.calls += 1;
      opRow.durations.push(call.elapsedMs);
      if (call.outcome === "ok") opRow.ok += 1;
      else if (call.outcome === "fallback") opRow.fallback += 1;
      else if (call.outcome === "timeout") opRow.timeouts += 1;
      else opRow.errors += 1;

      if (call.traceId) {
        const entry = byTrace.get(call.traceId) || { ms: 0, calls: 0 };
        entry.ms += call.elapsedMs;
        entry.calls += 1;
        byTrace.set(call.traceId, entry);
      }

      if (call.op === "goalCheck") {
        goalChecks.total += 1;
        if (call.outcome === "error" || call.outcome === "timeout") goalChecks.failed += 1;
        else if (call.verdict === "met") goalChecks.met += 1;
        else if (call.verdict === "blocked") goalChecks.blocked += 1;
        else if (call.verdict === "retry") {
          goalChecks.retries += 1;
          if (call.traceId) retryTraceIds.add(call.traceId);
        }
      }

      if (call.op === "harnessRecovery") {
        recoveries.total += 1;
        if (call.outcome === "error" || call.outcome === "timeout") recoveries.failed += 1;
        else if (call.verdict === "restart") recoveries.restarted += 1;
        else recoveries.declined += 1;
      }

      if (call.triggeredPause) {
        pauseCallKeys.add(`${call.agentId}:${call.channelId}:${Math.floor(call.at / 5000)}`);
      }

      // Count skipped models (e.g. primary in cooldown/blocked).
      for (const skippedKey of call.skippedKeys || []) {
        const row = chainMap.get(skippedKey);
        if (row) {
          row.skipped += 1;
          if (call.outcome === "fallback") row.fallbacksOut += 1;
        }
      }

      const attempts = Array.isArray(call.attempts) ? call.attempts : [];
      for (let i = 0; i < attempts.length; i++) {
        const attempt = attempts[i];
        if (!attempt.model) continue;
        const row = ensureModelRow(attempt, { role: "historical", index: chainMap.size });
        row.requests += 1;
        row.durations.push(attempt.elapsedMs);
        if (attempt.status === "ok") {
          row.ok += 1;
          if (attempt.asFallback || call.outcome === "fallback") row.fallbacksIn += 1;
        } else if (attempt.status === "timeout") {
          row.timeouts += 1;
          if (i < attempts.length - 1) row.fallbacksOut += 1;
        } else {
          row.errors += 1;
          if (i < attempts.length - 1) row.fallbacksOut += 1;
        }
        if (call.at >= row.lastAt) {
          row.lastAt = call.at;
          row.lastStatus = attempt.status;
        }
      }
    }
    goalChecks.turnsWithRetries = retryTraceIds.size;

    const chain = [...chainMap.values()]
      .sort((a, b) => (a.role === "historical") - (b.role === "historical") || a.index - b.index)
      .map(({ durations, ...row }) => ({
        ...row,
        avgMs: average(durations),
        p95Ms: percentile(durations, 95),
      }));

    const configuredRows = chain.filter((row) => row.role !== "historical");
    const chainReady = configuredRows.filter((row) => row.state === "ready").length;
    const chainTotal = configuredRows.length;
    const primaryRow = configuredRows[0] || null;
    const totalCalls = calls.length;
    const failedCalls = errorCalls + timeoutCalls;
    const failRate = totalCalls > 0 ? failedCalls / totalCalls : 0;

    let status = "ok";
    if (!chainTotal || chainReady === 0) status = "down";
    else if (primaryRow && primaryRow.state !== "ready") status = "degraded";
    else if (totalCalls === 0) status = "idle";
    else if (failRate >= 0.15 || (totalCalls >= 3 && fallbackCalls / totalCalls >= 0.35)) status = "degraded";

    const operations = [...opMap.values()].map(({ durations, ...row }) => ({
      ...row,
      avgMs: average(durations),
      p95Ms: percentile(durations, 95),
    }));

    // 2. Recent calls log (newest first).
    const recentCalls = calls.slice(0, recentLimit).map((call) => ({
      id: call.id,
      at: call.at,
      op: call.op,
      model: call.model,
      primaryModel: call.primaryModel,
      outcome: call.outcome,
      fallback: call.fallback,
      primarySkipped: call.primarySkipped,
      elapsedMs: call.elapsedMs,
      verdict: call.verdict,
      error: call.error,
      agentId: call.agentId,
      agentName: agentNames.get(call.agentId) || "",
      channelId: call.channelId,
      where: channelNameFor(brain, call.channelId),
      traceId: call.traceId,
      attempts: call.attempts,
    }));

    // 3. Conversation health: active turns, overhead, loop pauses, goalCheck retries, harness recoveries.
    const liveTraces = [...(traces?.live?.values?.() || [])]
      .map((trace) => trace.summary())
      .filter((trace) => filterTrace(trace));
    const storedTraces = (this.store?.recentTracesSince?.(sinceIso, 250) || [])
      .filter((trace) => !liveTraces.some((live) => live.id === trace.id))
      .filter((trace) => filterTrace(trace));

    const allTraces = [...liveTraces, ...storedTraces];
    let totalTurnMs = 0;
    let overheadDeciderMs = 0;
    let turnsWithDecider = 0;
    let totalTurnDeciderCalls = 0;
    const turnStats = [];

    for (const trace of allTraces) {
      const startMs = Date.parse(trace.startedAt) || now;
      const endMs = trace.endedAt ? (Date.parse(trace.endedAt) || now) : now;
      const turnMs = Math.max(1, endMs - startMs);
      const dec = byTrace.get(trace.id) || { ms: 0, calls: 0 };
      totalTurnMs += turnMs;
      if (dec.calls > 0) {
        turnsWithDecider += 1;
        overheadDeciderMs += dec.ms;
        totalTurnDeciderCalls += dec.calls;
        turnStats.push({
          traceId: trace.id,
          agentId: trace.agentId,
          agentName: agentNames.get(trace.agentId) || "",
          channelId: trace.channelId || "",
          where: channelNameFor(brain, trace.channelId),
          kind: trace.kind,
          status: trace.status,
          startedAt: trace.startedAt,
          turnMs,
          deciderMs: dec.ms,
          deciderCalls: dec.calls,
          overheadPct: Math.min(100, Math.round((dec.ms / turnMs) * 1000) / 10),
        });
      }
    }

    const activeTurns = liveTraces.map((trace) => {
      const startMs = Date.parse(trace.startedAt) || now;
      const elapsedMs = Math.max(0, now - startMs);
      const dec = byTrace.get(trace.id) || { ms: 0, calls: 0 };
      return {
        traceId: trace.id,
        agentId: trace.agentId,
        agentName: agentNames.get(trace.agentId) || "",
        kind: trace.kind,
        channelId: trace.channelId || "",
        where: channelNameFor(brain, trace.channelId),
        model: trace.model || "",
        startedAt: trace.startedAt,
        elapsedMs,
        stepCount: trace.stepCount || 0,
        deciderCalls: dec.calls,
        deciderMs: dec.ms,
        overheadPct: elapsedMs > 0 ? Math.min(100, Math.round((dec.ms / elapsedMs) * 1000) / 10) : 0,
        goal: String(trace.goal || "").slice(0, 180),
      };
    }).sort((a, b) => b.elapsedMs - a.elapsedMs);

    const slowestTurns = turnStats
      .sort((a, b) => b.deciderMs - a.deciderMs)
      .slice(0, 5);

    // Active loop pauses from store KV (`agentProgressPause:<channelId>:<agentId>`).
    const activePauses = (this.store?.valuesByPrefix?.("agentProgressPause:") || [])
      .map(({ key, value }) => {
        const rest = key.slice("agentProgressPause:".length);
        const lastColon = rest.lastIndexOf(":");
        const channelId = lastColon > 0 ? rest.slice(0, lastColon) : "";
        const agentId = lastColon > 0 ? rest.slice(lastColon + 1) : "";
        return {
          agentId,
          agentName: agentNames.get(agentId) || agentId,
          channelId,
          where: channelNameFor(brain, channelId),
          at: Number(value?.at) || 0,
          reason: String(value?.reason || "loop"),
          message: String(value?.message || "").slice(0, 260),
        };
      })
      .filter((pause) => pause.agentId && filterPause(pause))
      .sort((a, b) => b.at - a.at);

    for (const pause of activePauses) {
      if (!since || pause.at >= since) {
        pauseCallKeys.add(`${pause.agentId}:${pause.channelId}:${Math.floor(pause.at / 5000)}`);
      }
    }

    // Check stalled goalCheck notes in window if stored traces have them (fast SQL LIKE on recent traces).
    if (typeof this.store?.countGoalStallsSince === "function") {
      try {
        goalChecks.stalled = this.store.countGoalStallsSince(sinceIso, filterTrace);
      } catch {}
    }

    const overheadPct = totalTurnMs > 0 ? Math.min(100, Math.round((overheadDeciderMs / totalTurnMs) * 1000) / 10) : 0;

    return {
      window: win,
      since,
      now,
      goalMode: Boolean(this.store?.settings?.goalMode),
      summary: {
        totalCalls,
        okCalls,
        succeededCalls: okCalls + fallbackCalls,
        fallbackCalls,
        errorCalls,
        timeoutCalls,
        avgMs: average(callDurations),
        p95Ms: percentile(callDurations, 95),
        maxMs: callDurations.length ? Math.max(...callDurations) : 0,
        totalMs: totalDeciderMs,
        chainReady,
        chainTotal,
        status,
      },
      chain,
      operations,
      recentCalls,
      conversations: {
        activeTurns,
        overhead: {
          turnsAnalyzed: allTraces.length,
          turnsWithDecider,
          totalTurnMs,
          totalDeciderMs: overheadDeciderMs,
          overheadPct,
          avgDeciderMsPerTurn: turnsWithDecider > 0 ? Math.round(overheadDeciderMs / turnsWithDecider) : 0,
          avgCallsPerTurn: turnsWithDecider > 0 ? Math.round((totalTurnDeciderCalls / turnsWithDecider) * 10) / 10 : 0,
          slowestTurns,
        },
        pauses: {
          activeCount: activePauses.length,
          windowCount: pauseCallKeys.size,
          active: activePauses,
        },
        goalChecks,
        recoveries,
      },
    };
  }
}
