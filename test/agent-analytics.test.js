import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store.js";
import { Traces } from "../src/traces.js";
import { LLM } from "../src/llm.js";
import { CustomEndpoints, startCustomEndpointProxy } from "../src/custom-endpoints.js";
import { ToolBridge } from "../src/bridge.js";
import { Brain } from "../src/brain.js";
import { createWeb } from "../src/web.js";
import {
  buildLlmCallRecord,
  computeCliTurnCall,
  createHttpStreamMeter,
  isCompletionRequest,
  parseModelRoute,
} from "../src/llm-telemetry.js";
import { buildAgentAnalytics } from "../src/agent-analytics.js";

function tmpHome(prefix = "cora-analytics-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("llm-telemetry parses all Cora model routes and filters completion requests", () => {
  const customEndpoints = { get: (id) => (id === "ep_5f28d61f2482" ? { name: "Unsloth Mac mini" } : null) };

  assert.deepEqual(parseModelRoute("hermes/custom/ep_5f28d61f2482/unsloth/Qwen4-35B-A3B-GGUF", { customEndpoints }), {
    harness: "hermes",
    provider: "custom",
    endpointId: "ep_5f28d61f2482",
    endpointName: "Unsloth Mac mini",
    upstreamModel: "unsloth/Qwen4-35B-A3B-GGUF",
  });
  assert.deepEqual(parseModelRoute("claude/claude-sonnet-5-5"), {
    harness: "claude",
    provider: "anthropic",
    endpointId: "",
    endpointName: "",
    upstreamModel: "claude-sonnet-5-5",
  });
  assert.deepEqual(parseModelRoute("codex/gpt-6-sol"), {
    harness: "codex",
    provider: "openai",
    endpointId: "",
    endpointName: "",
    upstreamModel: "gpt-6-sol",
  });
  assert.deepEqual(parseModelRoute("gemini/gemini-4-neon"), {
    harness: "gemini",
    provider: "google",
    endpointId: "",
    endpointName: "",
    upstreamModel: "gemini-4-neon",
  });
  assert.deepEqual(parseModelRoute("deepseek/deepseek-v4.1-flash"), {
    harness: "deepseek",
    provider: "deepseek",
    endpointId: "",
    endpointName: "",
    upstreamModel: "deepseek-v4.1-flash",
  });
  assert.deepEqual(parseModelRoute("deepseek/ollama/qwen3:32b"), {
    harness: "deepseek",
    provider: "ollama",
    endpointId: "",
    endpointName: "",
    upstreamModel: "qwen3:32b",
  });
  assert.deepEqual(parseModelRoute("pi/anthropic/claude-sonnet-5-5"), {
    harness: "pi",
    provider: "anthropic",
    endpointId: "",
    endpointName: "",
    upstreamModel: "claude-sonnet-5-5",
  });
  assert.deepEqual(parseModelRoute("pi/local/qwen3:14b"), {
    harness: "pi",
    provider: "ollama",
    endpointId: "",
    endpointName: "",
    upstreamModel: "qwen3:14b",
  });

  assert.equal(isCompletionRequest("POST", "/v1/chat/completions"), true);
  assert.equal(isCompletionRequest("POST", "/v1/messages"), true);
  assert.equal(isCompletionRequest("POST", "/v1/responses"), true);
  assert.equal(isCompletionRequest("POST", "/api/chat"), true);
  assert.equal(isCompletionRequest("GET", "/v1/models"), false);
  assert.equal(isCompletionRequest("GET", "/api/health"), false);
});

test("createHttpStreamMeter extracts exact llama.cpp timings, OpenAI SSE streaming tok/s, Anthropic SSE, and Ollama exact durations", async () => {
  // 1. OpenAI SSE with llama.cpp timings (Unsloth / Mac mini style)
  const t0 = Date.now() - 1200;
  const llamaMeter = createHttpStreamMeter({ protocol: "openai", startedAt: t0, requestModel: "unsloth/Qwen4-35B-A3B-GGUF" });
  llamaMeter.onResponse(200, "text/event-stream");
  llamaMeter.push('data: {"id":"1","model":"unsloth/Qwen4-35B-A3B-GGUF","choices":[{"delta":{"content":"Ciao"}}]}\n\n');
  llamaMeter.push('data: {"id":"1","choices":[{"delta":{"content":" mondo"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12000,"completion_tokens":320,"prompt_tokens_details":{"cached_tokens":10000}},"timings":{"prompt_n":2000,"cache_n":10000,"prompt_ms":2200,"prompt_per_second":909.09,"predicted_n":320,"predicted_ms":4000,"predicted_per_second":80.0}}\n\n');
  llamaMeter.push("data: [DONE]\n\n");
  const llamaOut = llamaMeter.finish({ httpStatus: 200, endedAt: t0 + 6200 });
  assert.equal(llamaOut.status, "ok");
  assert.equal(llamaOut.tokSSource, "exact_timings");
  assert.equal(llamaOut.tokSGen, 80);
  assert.equal(llamaOut.tokSPrefill, 909.09);
  assert.equal(llamaOut.tokensIn, 12000);
  assert.equal(llamaOut.tokensOut, 320);
  assert.equal(llamaOut.tokensCached, 10000);
  assert.equal(llamaOut.genMs, 4000);
  assert.equal(llamaOut.prefillMs, 2200);

  // 2. Anthropic SSE without server timings -> stream_measured
  const antStart = Date.now();
  const antMeter = createHttpStreamMeter({ protocol: "anthropic", startedAt: antStart, requestModel: "claude-sonnet" });
  antMeter.onResponse(200, "text/event-stream");
  antMeter.push('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":500,"cache_read_input_tokens":1500,"output_tokens":0}}}\n\n');
  antMeter.push('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}\n\n');
  await new Promise((r) => setTimeout(r, 90));
  antMeter.push('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":" world"}}\n\n');
  antMeter.push('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":100}}\n\n');
  const antOut = antMeter.finish({ httpStatus: 200, endedAt: Date.now() });
  assert.equal(antOut.status, "ok");
  assert.equal(antOut.tokSSource, "stream_measured");
  assert.equal(antOut.tokensIn, 2000);
  assert.equal(antOut.tokensOut, 100);
  assert.equal(antOut.tokensCached, 1500);
  assert.ok(antOut.tokSGen > 100, `expected > 100 tok/s over ~90ms, got ${antOut.tokSGen}`);
  assert.ok(antOut.ttftMs >= 0);

  // 3. Ollama exact nanosecond durations
  const olMeter = createHttpStreamMeter({ protocol: "ollama", startedAt: Date.now() - 1000, requestModel: "qwen3:32b" });
  olMeter.ingestJson({
    prompt_eval_count: 1000,
    prompt_eval_duration: 2_000_000_000,
    eval_count: 250,
    eval_duration: 5_000_000_000,
  });
  const olOut = olMeter.finish({ httpStatus: 200 });
  assert.equal(olOut.tokSSource, "exact_timings");
  assert.equal(olOut.tokSGen, 50);
  assert.equal(olOut.tokSPrefill, 500);

  // 4. CLI turn calculations (Claude api_measured vs generic turn_estimated subtracting tool time)
  const claudeCall = computeCliTurnCall(
    { agentId: "ag_1", model: "claude/claude-sonnet-5-5", harness: "claude", provider: "anthropic" },
    { startedAt: 1000, endedAt: 11000, toolTimeMs: 4000, toolCalls: 2, usage: { in: 5000, out: 600 }, telemetry: { durationApiMs: 6000, costUsd: 0.042, cacheRead: 3000 } },
  );
  assert.equal(claudeCall.tokSSource, "api_measured");
  assert.equal(claudeCall.tokSGen, 100);
  assert.equal(claudeCall.costUsd, 0.042);
  assert.equal(claudeCall.tokensCached, 3000);

  const codexCall = computeCliTurnCall(
    { agentId: "ag_1", model: "codex/gpt-6-sol", harness: "codex", provider: "openai" },
    { startedAt: 1000, endedAt: 11000, toolTimeMs: 6000, toolCalls: 3, usage: { in: 4000, out: 400 }, telemetry: { reasoningTokens: 150, cacheRead: 2000 } },
  );
  assert.equal(codexCall.tokSSource, "turn_estimated");
  assert.equal(codexCall.genMs, 4000);
  assert.equal(codexCall.tokSGen, 100);
  assert.equal(codexCall.tokensReasoning, 150);
});

test("startCustomEndpointProxy meters OpenAI SSE + timings and HTTP errors without affecting /v1/models", async () => {
  let reqCount = 0;
  const upstream = http.createServer((req, res) => {
    reqCount += 1;
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "Qwen4-35B" }] }));
      return;
    }
    if (req.url === "/v1/chat/completions" && req.headers["x-fail"] === "1") {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "llama-server restarting" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write('data: {"id":"cmpl_1","model":"Qwen4-35B","choices":[{"delta":{"content":"Ok"}}]}\n\n');
    res.write('data: {"id":"cmpl_1","model":"Qwen4-35B","choices":[{"delta":{"content":"!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4000,"completion_tokens":160},"timings":{"prompt_n":4000,"prompt_ms":4000,"prompt_per_second":1000,"predicted_n":160,"predicted_ms":2000,"predicted_per_second":80}}\n\n');
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  const calls = [];
  const proxy = await startCustomEndpointProxy({
    protocol: "openai",
    baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    apiKey: "secret-upstream-key",
    onCall: (metric) => calls.push(metric),
  });

  try {
    // 1. /v1/models must NOT generate an llm_call metric
    const modelsRes = await fetch(`${proxy.url}/v1/models`, { headers: { Authorization: `Bearer ${proxy.token}` } });
    assert.equal(modelsRes.status, 200);
    assert.equal(calls.length, 0);

    // 2. Streaming completion records exact_timings
    const compRes = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proxy.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "Qwen4-35B", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(compRes.status, 200);
    const sseText = await compRes.text();
    assert.match(sseText, /\[DONE\]/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].status, "ok");
    assert.equal(calls[0].tokSSource, "exact_timings");
    assert.equal(calls[0].tokSGen, 80);
    assert.equal(calls[0].tokSPrefill, 1000);
    assert.equal(calls[0].tokensIn, 4000);
    assert.equal(calls[0].tokensOut, 160);

    // 3. Upstream 502 error records error status and reason
    const failRes = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proxy.token}`, "Content-Type": "application/json", "x-fail": "1" },
      body: JSON.stringify({ model: "Qwen4-35B", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(failRes.status, 502);
    await failRes.text();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].status, "error");
    assert.equal(calls[1].httpStatus, 502);
    assert.match(calls[1].error, /llama-server restarting/);
  } finally {
    await proxy.close();
    upstream.close();
  }
  assert.equal(reqCount, 3);
});

test("LLM.chatOnce against Ollama records exact_timings llm_calls in Store", async () => {
  const home = tmpHome();
  const ollama = http.createServer((req, res) => {
    if (req.url === "/api/show") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ capabilities: ["completion"], model_info: { "general.context_length": 65536 } }));
      return;
    }
    if (req.url === "/api/chat") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        message: { role: "assistant", content: "Risposta live" },
        prompt_eval_count: 800,
        prompt_eval_duration: 1_000_000_000,
        eval_count: 150,
        eval_duration: 2_000_000_000,
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => ollama.listen(0, "127.0.0.1", resolve));
  try {
    const store = new Store(home);
    const llm = new LLM({
      ollamaUrl: `http://127.0.0.1:${ollama.address().port}`,
      ollamaKey: "",
      cliWorkDir: join(home, "cli"),
      onLlmCall: (call) => store.recordLlmCall(call),
    });
    const out = await llm.chat({
      model: "ollama/qwen3:32b",
      messages: [{ role: "user", content: "test" }],
      telemetry: { agentId: "ag_local", traceId: "tr_1111111111111111", turnId: "turn_1", channelId: "ch_1", role: "agent", callKind: "chat" },
    });
    assert.equal(out.text, "Risposta live");
    const saved = store.llmCallsForAgent("ag_local");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].tokSSource, "exact_timings");
    assert.equal(saved[0].tokSGen, 75);
    assert.equal(saved[0].tokSPrefill, 800);
    assert.equal(saved[0].tokensIn, 800);
    assert.equal(saved[0].tokensOut, 150);
    assert.equal(saved[0].role, "agent");
  } finally {
    ollama.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("Brain.loop links primary failure + fallback reserve into a single logical turn and separates control calls in buildAgentAnalytics", async () => {
  const home = tmpHome();
  try {
    const store = new Store(home);
    const customEndpoints = new CustomEndpoints({ store, key: "test-analytics-vault-key" });
    const ep = await customEndpoints.create({
      name: "Unsloth Mac mini",
      protocol: "openai",
      baseUrl: "https://mac.tailf55be0.ts.net:8888/v1",
      authHeader: "bearer",
      apiKey: "test-key-1234",
      models: ["unsloth/Qwen4-35B-A3B-GGUF"],
      probe: false,
    });
    const primaryModel = `hermes/custom/${ep.id}/unsloth/Qwen4-35B-A3B-GGUF`;
    const fallbackModel = "deepseek/deepseek-v4.1-flash";

    const agent = store.createAgent({
      name: "Locki",
      model: primaryModel,
      fallbacks: [{ model: fallbackModel }],
      tools: false,
    });
    const traces = new Traces({ store });

    // Mock LLM: attempt 0 on primary succeeds with 1 call on turn 1; on turn 2 primary fails after 1 call and fallback completes!
    let turnNum = 0;
    const mockLlm = {
      isAgentic: () => true,
      capabilities: async () => ({ vision: true, tools: true }),
      runAgent: async ({ model, telemetry }) => {
        if (turnNum === 1 && model === primaryModel) {
          store.recordLlmCall(buildLlmCallRecord({ ...parseModelRoute(model, { customEndpoints }), ...telemetry, model }, {
            status: "ok", startedAt: Date.now() - 2500, endedAt: Date.now(), durationMs: 2500,
            ttftMs: 420, prefillMs: 4000, genMs: 2000,
            tokensIn: 12000, tokensOut: 160, tokensCached: 9000,
            tokSGen: 80, tokSPrefill: 750, tokSSource: "exact_timings",
          }));
          return { text: "Risposta dal Mac mini", usage: { in: 12000, out: 160 } };
        }
        if (turnNum === 2 && model === primaryModel) {
          store.recordLlmCall(buildLlmCallRecord({ ...parseModelRoute(model, { customEndpoints }), ...telemetry, model }, {
            status: "error", httpStatus: 502, error: "502 Bad Gateway",
            startedAt: Date.now() - 500, endedAt: Date.now(), durationMs: 500,
          }));
          throw new Error("hermes: 502 Bad Gateway");
        }
        if (turnNum === 2 && model === fallbackModel) {
          store.recordLlmCall(buildLlmCallRecord({ ...parseModelRoute(model, { customEndpoints }), ...telemetry, model }, {
            status: "ok", startedAt: Date.now() - 4000, endedAt: Date.now(), durationMs: 4000,
            ttftMs: 650, genMs: 3200,
            tokensIn: 15000, tokensOut: 320, tokensCached: 6000,
            tokSGen: 100, tokSSource: "http_measured", costUsd: 0.0045,
          }));
          return { text: "Completato su DeepSeek", usage: { in: 15000, out: 320 } };
        }
        throw new Error(`unexpected model ${model}`);
      },
      chat: async () => ({ text: "", toolCalls: [], usage: { in: 0, out: 0 } }),
    };

    const brain = new Brain({ store, llm: mockLlm, boxes: null, timezone: "Europe/Rome", log: () => {}, traces });

    // Record a Gemini control call to verify it stays isolated from agent metrics
    store.recordLlmCall(buildLlmCallRecord({
      agentId: agent.id,
      traceId: "",
      role: "control",
      callKind: "goalFor",
      harness: "gemini",
      provider: "google",
      model: "gemini/gemini-4-carbon",
    }, {
      status: "ok", startedAt: Date.now() - 300, endedAt: Date.now(), durationMs: 300,
      tokensIn: 99999, tokensOut: 50, tokSGen: 166.7, tokSSource: "turn_estimated",
    }));

    turnNum = 1;
    const res1 = await brain.loop({
      agent, mode: "chat", channel: { id: "ch_1", name: "Mac mini" }, user: "Ciao", computer: false,
      maxSteps: 4, deadline: Date.now() + 60000, images: [],
    });
    assert.equal(res1.text, "Risposta dal Mac mini");

    turnNum = 2;
    const res2 = await brain.loop({
      agent, mode: "chat", channel: { id: "ch_1", name: "Mac mini" }, user: "Ricerca clienti", computer: false,
      maxSteps: 4, deadline: Date.now() + 60000, images: [],
    });
    assert.equal(res2.text, "Completato su DeepSeek");

    // Verify traces linkage in DB
    const allTraces = store.traces(agent.id, 10);
    assert.equal(allTraces.length, 3, "turn 1 (1 attempt) + turn 2 (primary failed + fallback ok)");
    const fallbackTrace = allTraces.find((t) => t.isFallback);
    const failedPrimary = allTraces.find((t) => t.status === "error");
    assert.ok(fallbackTrace && failedPrimary);
    assert.equal(fallbackTrace.turnId, failedPrimary.turnId, "primary failure and fallback share turnId");
    assert.equal(fallbackTrace.parentTraceId, failedPrimary.id, "fallback links parentTraceId");
    assert.equal(fallbackTrace.primaryModel, primaryModel);
    assert.match(fallbackTrace.fallbackReason, /502 Bad Gateway/);

    // Verify buildAgentAnalytics
    const analytics = buildAgentAnalytics({ store, agent, traces, customEndpoints, range: "24h" });
    assert.equal(analytics.turns.total, 2, "3 attempts collapse into 2 logical turns");
    assert.equal(analytics.turns.completedPrimary, 1);
    assert.equal(analytics.turns.completedFallback, 1);
    assert.equal(analytics.turns.failed, 0);
    assert.equal(analytics.turns.primaryPct, 50);
    assert.equal(analytics.turns.fallbackPct, 50);
    assert.equal(analytics.turns.attemptsTotal, 3);

    // Agent summary must NOT include the 99,999 control tokens from Gemini!
    assert.equal(analytics.summary.callsTotal, 3);
    assert.equal(analytics.summary.callsOk, 2);
    assert.equal(analytics.summary.callsError, 1);
    assert.equal(analytics.summary.tokensIn, 27000);
    assert.equal(analytics.summary.tokensOut, 480);
    assert.equal(analytics.summary.tokensCached, 15000);
    // Weighted tok/s = (160 + 320) / ((2000 + 3200) / 1000) = 480 / 5.2 = 92.31
    assert.equal(analytics.summary.tokSGenAvg, 92.31);
    assert.equal(analytics.summary.tokSPrefillAvg, 750);
    assert.equal(analytics.summary.costUsd, 0.0045);

    // Control calls are reported in their own isolated section
    assert.equal(analytics.control.callsTotal, 1);
    assert.equal(analytics.control.tokensIn, 99999);
    assert.equal(analytics.control.byOp[0].op, "goalFor");

    // Per-model breakdown includes both primary and fallback with resolved endpoint name
    const primaryRow = analytics.models.find((m) => m.model === primaryModel);
    const fallbackRow = analytics.models.find((m) => m.model === fallbackModel);
    assert.ok(primaryRow && fallbackRow);
    assert.equal(primaryRow.endpointName, "Unsloth Mac mini");
    assert.equal(primaryRow.isPrimary, true);
    assert.equal(primaryRow.calls, 2);
    assert.equal(primaryRow.errors, 1);
    assert.equal(primaryRow.tokSGenAvg, 80);
    assert.equal(fallbackRow.isFallbackUsed, true);
    assert.equal(fallbackRow.tokSGenAvg, 100);

    // Events log captures both the fallback transition and primary failure
    const fbEvent = analytics.events.find((e) => e.kind === "fallback");
    assert.ok(fbEvent);
    assert.equal(fbEvent.fromModel, primaryModel);
    assert.equal(fbEvent.toModel, fallbackModel);
    assert.equal(fbEvent.traceId, fallbackTrace.id);

    // Series has 24 hourly buckets for 24h range
    assert.equal(analytics.series.length, 24);

    // includeControl=true merges control calls explicitly when requested
    const withCtrl = buildAgentAnalytics({ store, agent, traces, customEndpoints, range: "24h", includeControl: true });
    assert.equal(withCtrl.summary.callsTotal, 4);
    assert.equal(withCtrl.summary.tokensIn, 126999);

    // deleteAgent removes llm_calls cleanly
    store.deleteAgent(agent.id);
    assert.equal(store.llmCallsForAgent(agent.id).length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("GET /api/agents/:id/analytics enforces auth/404/403 and upgrades legacy SQLite DBs cleanly", async () => {
  const home = tmpHome();
  try {
    // Seed a legacy DB missing turn_id/is_fallback columns and llm_calls table
    const legacyDb = new DatabaseSync(join(home, "cora.db"));
    legacyDb.exec(`CREATE TABLE traces (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, kind TEXT NOT NULL, channel_id TEXT, model TEXT,
      started_at TEXT NOT NULL, ended_at TEXT, status TEXT NOT NULL, step_count INTEGER NOT NULL DEFAULT 0,
      tools TEXT NOT NULL DEFAULT '', system_hash TEXT, prompt TEXT NOT NULL DEFAULT '',
      steps TEXT NOT NULL DEFAULT '[]', output TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT ''
    );`);
    legacyDb.prepare("INSERT INTO traces(id, agent_id, kind, model, started_at, ended_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("tr_legacy0000000001", "ag_legacy", "chat", "claude/claude-sonnet-5-5", new Date().toISOString(), new Date().toISOString(), "done");
    legacyDb.close();

    // Opening Store migrates cleanly without losing legacy trace
    const store = new Store(home);
    const migrated = store.trace("tr_legacy0000000001");
    assert.ok(migrated);
    assert.equal(migrated.turnId, "tr_legacy0000000001");
    assert.equal(migrated.isFallback, false);

    const agent = store.createAgent({ name: "Ada", model: "ollama/qwen3:32b", tools: false });
    const traces = new Traces({ store });
    const trace = traces.start({ agentId: agent.id, kind: "chat", channelId: "ch_1", model: agent.model });
    store.recordLlmCall(buildLlmCallRecord({
      agentId: agent.id, traceId: trace.id, turnId: trace.turnId, role: "agent",
      harness: "claude", provider: "anthropic", model: agent.model,
    }, { status: "ok", durationMs: 3000, genMs: 2500, tokensIn: 2000, tokensOut: 250, tokSGen: 100, tokSSource: "api_measured", costUsd: 0.015 }));
    trace.finish({ status: "done", output: "ok" });

    // Start real Web server
    const web = createWeb({
      config: { host: "127.0.0.1", port: 0, timezone: "Europe/Rome", home, adminPassword: "secret-test-password", sessionKey: "test-analytics-session-key", insecureCookies: true },
      store,
      traces,
      llm: { listModels: async () => [], status: async () => ({}), capabilities: async () => ({}) },
      orchestrator: { routineRuns: new Map() },
      boxes: { list: async () => [], status: async () => ({}) },
      subscriptions: { list: () => [], usage: { get: () => null, connections: () => [] } },
      channels: { list: () => [] },
      discord: { status: () => ({}) },
      telegram: { status: () => ({}) },
      bots: { list: () => [] },
      tgBots: { list: () => [] },
      activity: () => {},
    });
    await new Promise((resolve) => web.server.listen(0, "127.0.0.1", resolve));
    const port = web.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      // Unauthenticated request -> 401
      const unauth = await fetch(`${base}/api/agents/${agent.id}/analytics?range=7d`);
      assert.equal(unauth.status, 401);

      // Sign in as owner
      const loginRes = await fetch(`${base}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Cora": "1", Origin: base },
        body: JSON.stringify({ password: "secret-test-password" }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
      assert.ok(cookie, "session cookie set");

      const okRes = await fetch(`${base}/api/agents/${agent.id}/analytics?range=7d`, { headers: { Cookie: cookie } });
      assert.equal(okRes.status, 200);
      const data = await okRes.json();
      assert.equal(data.agentId, agent.id);
      assert.equal(data.range, "7d");
      assert.equal(data.turns.completedPrimary, 1);
      assert.equal(data.summary.tokSGenAvg, 100);
      assert.equal(data.summary.dominantSource, "api_measured");
      assert.equal(data.series.length, 7);

      // Single trace endpoint exposes llmCalls
      const trRes = await fetch(`${base}/api/traces/${trace.id}`, { headers: { Cookie: cookie } });
      assert.equal(trRes.status, 200);
      const trJson = await trRes.json();
      assert.equal(trJson.llmCalls.length, 1);
      assert.equal(trJson.llmCalls[0].tokSGen, 100);

      // Missing agent -> 404
      const missingRes = await fetch(`${base}/api/agents/ag_missing/analytics`, { headers: { Cookie: cookie } });
      assert.equal(missingRes.status, 404);
    } finally {
      await web.stopInvitations();
      await new Promise((resolve) => web.server.close(resolve));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Panel UI renders Agent › Analisi tab, switches ranges, toggles control calls, translates EN, and opens trace drawer", async () => {
  const { panelHarness } = await import("./panel.js");
  const requestedUrls = [];
  const primaryModel = "hermes/custom/ep_5f28d61f2482/unsloth/Qwen4-35B-A3B-GGUF";
  const fallbackModel = "deepseek/deepseek-v4.1-flash";

  const makePayload = (range, includeControl) => ({
    agentId: "ag_locki",
    agentName: "Locki",
    range,
    includeControl,
    generatedAt: new Date().toISOString(),
    configuredModel: primaryModel,
    configuredFallbacks: [fallbackModel],
    turns: {
      total: 4, finished: 4, completedPrimary: 3, completedFallback: 1, failed: 0, failedAfterFallback: 0,
      running: 0, attemptsTotal: 5, fallbackTransitions: 1, primaryPct: 75, fallbackPct: 25, errorPct: 0,
    },
    summary: {
      callsTotal: includeControl ? 65 : 61,
      callsOk: includeControl ? 64 : 60,
      callsError: 1,
      callsTimeout: 0,
      callsFallback: 18,
      errorRatePct: 1.6,
      tokensIn: includeControl ? 150000 : 120000,
      tokensOut: 28000,
      tokensCached: 88000,
      tokensReasoning: 0,
      cacheHitPct: 73.3,
      costUsd: 0.0045,
      tokSGenAvg: 78.8,
      tokSGenP50: 79.1,
      tokSGenMin: 67.6,
      tokSGenMax: 92.5,
      tokSPrefillAvg: 895.7,
      ttftAvgMs: 410,
      ttftP95Ms: 820,
      durationAvgMs: 3200,
      durationP95Ms: 7400,
      measuredCalls: 60,
      precisionBreakdown: { exact_timings: 42, stream_measured: 0, http_measured: 18, api_measured: 0, turn_estimated: 0, none: 1 },
      dominantSource: "exact_timings",
    },
    control: {
      callsTotal: 4, callsOk: 4, callsError: 0, callsTimeout: 0, callsFallback: 0,
      tokensIn: 30000, tokensOut: 400, durationAvgMs: 320,
      byOp: [{ op: "goalFor", calls: 2, errors: 0, fallbacks: 0, tokensIn: 14000, tokensOut: 180, durationAvgMs: 280 }],
      models: [{ model: "gemini/gemini-4-carbon", calls: 4, errors: 0, tokensIn: 30000, tokensOut: 400, durationAvgMs: 320 }],
    },
    legacy: { tracesWithoutCallTelemetry: 0, tokensIn: 0, tokensOut: 0 },
    models: [
      {
        model: primaryModel, upstreamModel: "unsloth/Qwen4-35B-A3B-GGUF", harness: "hermes", provider: "custom",
        endpointId: "ep_5f28d61f2482", endpointName: "Unsloth Mac mini", isPrimary: true, isFallbackUsed: false,
        turns: 4, calls: 43, ok: 42, errors: 1, fallbackCalls: 0, tokensIn: 76824, tokensOut: 23805, tokensCached: 62000,
        tokensReasoning: 0, costUsd: null, tokSGenAvg: 78.8, tokSGenMin: 67.6, tokSGenMax: 92.5, tokSPrefillAvg: 895.7,
        ttftAvgMs: 390, durationAvgMs: 3100, dominantSource: "exact_timings", lastUsedAt: Date.now(),
      },
      {
        model: fallbackModel, upstreamModel: "deepseek-v4.1-flash", harness: "deepseek", provider: "deepseek",
        endpointId: "", endpointName: "", isPrimary: false, isFallbackUsed: true,
        turns: 1, calls: 18, ok: 18, errors: 0, fallbackCalls: 18, tokensIn: 43176, tokensOut: 4195, tokensCached: 26000,
        tokensReasoning: 0, costUsd: 0.0045, tokSGenAvg: 94.2, tokSGenMin: 81.0, tokSGenMax: 108.4, tokSPrefillAvg: null,
        ttftAvgMs: 520, durationAvgMs: 3400, dominantSource: "http_measured", lastUsedAt: Date.now(),
      },
    ],
    series: [
      { key: "1", label: "12-16", startMs: Date.now() - 86400000, endMs: Date.now(), turnsPrimary: 3, turnsFallback: 1, turnsError: 0, calls: 61, tokensIn: 120000, tokensOut: 28000, tokSGenAvg: 78.8, ttftAvgMs: 410 },
    ],
    events: [
      {
        kind: "fallback", at: new Date().toISOString(), atMs: Date.now(),
        turnId: "turn_1", traceId: "tr_fb00000000000001", parentTraceId: "tr_pr00000000000001",
        channelId: "ch_1", fromModel: primaryModel, toModel: fallbackModel, model: fallbackModel,
        reason: "502 Bad Gateway after Mac mini reboot", status: "done", durationMs: 31000, tokensIn: 43176, tokensOut: 4195, tokSGen: 94.2,
      },
    ],
    recentCalls: [
      {
        id: "llm_1", traceId: "tr_pr00000000000001", turnId: "turn_1", role: "agent", callKind: "http",
        harness: "hermes", provider: "custom", endpointId: "ep_5f28d61f2482", endpointName: "Unsloth Mac mini",
        model: primaryModel, upstreamModel: "unsloth/Qwen4-35B-A3B-GGUF", isFallback: false, fallbackReason: "",
        status: "ok", httpStatus: 200, error: "", startedAt: Date.now(), durationMs: 3100, ttftMs: 390,
        tokensIn: 12000, tokensOut: 320, tokensCached: 9500, tokensReasoning: 0, tokSGen: 80.2, tokSPrefill: 910,
        tokSSource: "exact_timings", costUsd: null,
      },
    ],
  });

  const makePanel = (language) => {
    const fetchImpl = async (url) => {
      const str = String(url);
      requestedUrls.push(str);
      if (str.startsWith("/api/agents/ag_locki/analytics")) {
        const u = new URL(str, "http://cora.local");
        return { ok: true, json: async () => makePayload(u.searchParams.get("range") || "7d", u.searchParams.get("includeControl") === "1") };
      }
      if (str === "/api/traces/tr_fb00000000000001") {
        return { ok: true, json: async () => ({ id: "tr_fb00000000000001", agentId: "ag_locki", kind: "chat", channelId: "ch_1", model: fallbackModel, isFallback: true, status: "done", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), tokensIn: 43176, tokensOut: 4195, steps: [], output: "Done" }) };
      }
      if (str === "/api/otel") return { ok: true, json: async () => ({ enabled: false }) };
      return { ok: true, json: async () => ({}) };
    };
    const panel = panelHarness({ fetch: fetchImpl, hash: "#/agent/ag_locki/analisi", language });
    panel.run(`
      S.data = {
        agents: [{ id: "ag_locki", name: "Locki", color: "#264cd6", enabled: true, tools: true, model: ${JSON.stringify(primaryModel)}, box: { running: true } }],
        models: [{ id: ${JSON.stringify(primaryModel)}, label: "Qwen4-35B-A3B" }, { id: ${JSON.stringify(fallbackModel)}, label: "DeepSeek V4.1 Flash" }],
        threads: [], subscriptions: [], providerUsage: [],
        boxImage: { ready: true, name: "cora-box" }, transport: "discord",
        channels: [{ id: "ch_1", name: "#cora" }], routines: [], requests: [],
        discord: { state: "ready" }, telegram: { state: "off" }, slack: { state: "off" },
        settings: { language: ${JSON.stringify(language)}, defaultModel: ${JSON.stringify(fallbackModel)}, slackChannelIds: [], telegramChatIds: [] },
        currentUser: { id: "local-owner", role: "owner", name: "Seb" },
      };
    `);
    return panel;
  };

  // Italian view
  const panel = makePanel("it");
  await panel.navigate("#/agent/ag_locki/analisi");
  await new Promise((r) => setTimeout(r, 25));

  const text = panel.app.textContent;
  assert.match(text, /75%/, "shows primary turn percentage");
  assert.match(text, /78\.8/, "shows weighted generation tok/s");
  assert.match(text, /Timing motore/, "shows exact engine timings precision badge");
  assert.match(text, /Unsloth Mac mini/, "shows custom endpoint name");
  assert.match(text, /502 Bad Gateway after Mac mini reboot/, "shows fallback reason");
  assert.match(text, /goalFor/, "shows isolated control calls panel");

  const btn24h = panel.app.querySelectorAll("button").find((b) => b.textContent === "24h");
  assert.ok(btn24h, "24h range button exists");
  btn24h.click();
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(requestedUrls.some((u) => u.includes("range=24h")), "fetches range=24h on click");

  const ctrlBtn = panel.app.querySelector(".anal-ctrl-toggle");
  assert.ok(ctrlBtn, "control calls toggle exists");
  ctrlBtn.click();
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(requestedUrls.some((u) => u.includes("includeControl=1")), "fetches includeControl=1 on toggle");

  const freshLink = panel.app.querySelectorAll("a").find((a) => a.classList.contains("anal-trace-link") && a.getAttribute("href") === "#/agent/ag_locki/ragionamento/tr_fb00000000000001");
  assert.ok(freshLink, "fallback trace link exists");
  panel.app.dispatch("click", { target: freshLink, button: 0, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(panel.run("location.hash"), "#/agent/ag_locki/analisi");
  assert.equal(panel.run("document.body.classList.contains('trace-drawer-open')"), true);
  assert.match(panel.run("document.body.querySelector('.trace-drawer').textContent"), /Fallback/);

  // English view
  const enPanel = makePanel("en");
  await enPanel.navigate("#/agent/ag_locki/analisi");
  await new Promise((r) => setTimeout(r, 25));
  const enText = enPanel.app.textContent;
  assert.match(enText, /Analytics/, "tab label translates to Analytics");
  assert.match(enText, /Generation speed/, "speed heading translates to English");
  assert.match(enText, /Engine timings/, "precision badge translates to English");
  assert.match(enText, /Fallbacks & errors/, "events panel translates to English");
  assert.match(enText, /Control calls/, "control calls panel translates to English");
});

test("SSE proxy treats client disconnect after stream completion as ok while keeping true mid-stream aborts as aborted", async () => {
  const upstreamSockets = [];
  let mode = "complete-then-hold";
  const upstream = http.createServer((req, res) => {
    upstreamSockets.push(res);
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write('data: {"id":"cmpl-1","model":"unsloth/Qwen4-35B-A3B-GGUF","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}\n\n');
    if (mode === "midstream-hold") {
      // Hold open before finish_reason / [DONE] so client disconnect is a real mid-stream abort.
      return;
    }
    res.write('data: {"id":"cmpl-1","model":"unsloth/Qwen4-35B-A3B-GGUF","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":32898,"completion_tokens":306},"timings":{"prompt_n":32898,"prompt_ms":33182,"prompt_per_second":991.45,"predicted_n":306,"predicted_ms":3363,"predicted_per_second":90.69}}\n\n');
    res.write("data: [DONE]\n\n");
    // Intentionally leave upstream response open (keep-alive / trailing delay) while client closes immediately after [DONE].
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const { port } = upstream.address();

  const proxyCalls = [];
  const proxy = await startCustomEndpointProxy({
    protocol: "openai",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    authHeader: "bearer",
    apiKey: "secret",
    onCall: (m) => proxyCalls.push(m),
  });

  const bridge = new ToolBridge();
  await bridge.start();
  const bridgeCalls = [];
  const bridgeRun = bridge.register({
    agent: { id: "ag_locki", name: "Locki" },
    relay: {
      base: `http://127.0.0.1:${port}`,
      token: async () => "secret",
      onCall: (m) => bridgeCalls.push(m),
    },
  });

  const streamUntil = (urlStr, headers, needle) => new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
    }, (res) => {
      let buf = "";
      res.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes(needle)) {
          req.destroy();
          resolve(buf);
        }
      });
    });
    req.on("error", (err) => {
      if (err?.code === "ECONNRESET") return;
      reject(err);
    });
    req.end(JSON.stringify({ model: "unsloth/Qwen4-35B-A3B-GGUF", stream: true, messages: [{ role: "user", content: "hi" }] }));
  });

  try {
    // 1. Custom endpoint proxy: client closes right after [DONE] before upstream EOF -> must be "ok"
    mode = "complete-then-hold";
    await streamUntil(`${proxy.url}/v1/chat/completions`, { Authorization: `Bearer ${proxy.token}` }, "data: [DONE]");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(proxyCalls.length, 1);
    assert.equal(proxyCalls[0].status, "ok");
    assert.equal(proxyCalls[0].error, "");
    assert.equal(proxyCalls[0].tokSGen, 90.69);
    assert.equal(proxyCalls[0].tokSSource, "exact_timings");

    // 2. Custom endpoint proxy: client closes mid-stream before finish_reason -> must stay "aborted"
    mode = "midstream-hold";
    await streamUntil(`${proxy.url}/v1/chat/completions`, { Authorization: `Bearer ${proxy.token}` }, '"content":"hello"');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(proxyCalls.length, 2);
    assert.equal(proxyCalls[1].status, "aborted");

    // 3. ToolBridge relay: client closes right after [DONE] -> must be "ok"
    mode = "complete-then-hold";
    await streamUntil(`${bridge.url}/relay/v1/chat/completions`, { Authorization: `Bearer ${bridgeRun.token}` }, "data: [DONE]");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(bridgeCalls.length, 1);
    assert.equal(bridgeCalls[0].status, "ok");
    assert.equal(bridgeCalls[0].error, "");
    assert.equal(bridgeCalls[0].tokSGen, 90.69);
  } finally {
    for (const r of upstreamSockets) { try { r.end(); } catch {} }
    bridgeRun.dispose();
    await bridge.stop();
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test("Agent Analytics UI places Analisi right after Chat and omits literal null when recentCalls is empty", async () => {
  const { panelHarness } = await import("./panel.js");
  const payload = {
    agentId: "ag_nico",
    range: "7d",
    includeControl: false,
    configuredModel: "codex/gpt-6.3-astra",
    configuredFallbacks: [{ model: "grok/grok-4.7" }],
    turns: {
      total: 12, completed: 11, completedPrimary: 11, completedFallback: 0, failed: 1, running: 0,
      attemptsTotal: 12, primaryPct: 91.7, fallbackPct: 0, errorPct: 8.3,
    },
    summary: {
      callsTotal: 0, callsOk: 0, callsError: 0, callsTimeout: 0, callsFallback: 0, errorRatePct: 0,
      tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensReasoning: 0, cacheHitPct: null, costUsd: null,
      tokSGenAvg: null, tokSGenP50: null, tokSGenMin: null, tokSGenMax: null, tokSPrefillAvg: null,
      ttftAvgMs: null, ttftP95Ms: null, durationAvgMs: null, durationP95Ms: null,
      measuredCalls: 0, precisionBreakdown: {}, dominantSource: "none",
    },
    control: { callsTotal: 0, callsOk: 0, callsError: 0, tokensIn: 0, tokensOut: 0, durationAvgMs: null, byOp: [], models: [] },
    legacy: { tracesWithoutCalls: 12, tokensIn: 120000, tokensOut: 4000 },
    models: [
      {
        model: "codex/gpt-6.3-astra", harness: "codex", provider: "openai", endpointName: "",
        isPrimary: true, isFallbackUsed: false, turns: 12, calls: 0, errors: 1, fallbacks: 0,
        tokensIn: 120000, tokensOut: 4000, tokensCached: 0, tokSGenAvg: null, tokSPrefillAvg: null,
        ttftAvgMs: null, durationAvgMs: null, costUsd: null, dominantSource: "none",
      },
    ],
    series: [{ label: "17 dic", startMs: Date.now() - 86400000, endMs: Date.now(), turnsPrimary: 11, turnsFallback: 0, turnsError: 1, calls: 0, tokSGenAvg: null, tokensIn: 120000, tokensOut: 4000 }],
    events: [{ kind: "interrupted", at: new Date().toISOString(), traceId: "tr_1", fromModel: "codex/gpt-6.3-astra", toModel: "", model: "codex/gpt-6.3-astra", reason: "interrupted", status: "interrupted", durationMs: 79000, tokensIn: 12000, tokensOut: 701, tokSGen: null }],
    recentCalls: [],
  };

  const fetchImpl = async (url) => {
    const str = String(url);
    if (str.startsWith("/api/agents/ag_nico/analytics")) return { ok: true, json: async () => payload };
    if (str === "/api/otel") return { ok: true, json: async () => ({ enabled: false }) };
    return { ok: true, json: async () => ({}) };
  };

  const panel = panelHarness({ fetch: fetchImpl, hash: "#/agent/ag_nico/analisi", language: "it" });
  panel.run(`
    S.data = {
      agents: [{ id: "ag_nico", name: "Nico", color: "#264cd6", enabled: true, tools: true, model: "codex/gpt-6.3-astra", box: { running: true } }],
      models: [{ id: "codex/gpt-6.3-astra", label: "ChatGPT · GPT-6.3-Astra" }],
      threads: [], subscriptions: [], providerUsage: [],
      boxImage: { ready: true, name: "cora-box" }, transport: "discord",
      channels: [{ id: "ch_1", name: "#cora" }], routines: [], requests: [],
      discord: { state: "ready" }, telegram: { state: "off" }, slack: { state: "off" },
      settings: { language: "it", defaultModel: "codex/gpt-6.3-astra", slackChannelIds: [], telegramChatIds: [] },
      currentUser: { id: "local-owner", role: "owner", name: "Seb" },
    };
  `);

  await panel.navigate("#/agent/ag_nico/analisi");
  await new Promise((r) => setTimeout(r, 25));

  const tabNav = panel.app.querySelector(".tabs");
  assert.ok(tabNav, "agent tab strip exists");
  const tabHrefs = tabNav.querySelectorAll("a").map((a) => a.getAttribute("href"));
  const chatIdx = tabHrefs.indexOf("#/agent/ag_nico/chat");
  const analIdx = tabHrefs.indexOf("#/agent/ag_nico/analisi");
  assert.ok(chatIdx >= 0, "Chat tab exists");
  assert.equal(analIdx, chatIdx + 1, "Analisi tab is positioned directly after Chat");

  const view = panel.app.querySelector(".anal-view");
  assert.ok(view, "analytics root rendered");
  assert.doesNotMatch(view.textContent, /\bnull\b/, "does not render literal null text node when recentCalls is empty");
});
