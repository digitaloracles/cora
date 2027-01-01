import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { LLM } from "../src/llm.js";

test("OrcaRouter voice call streams SSE, does not block on slow /generation, and backfills cost asynchronously", async (t) => {
  const seenBodies = [];
  let receiptStarted = 0;
  let receiptFinished = 0;
  const server = http.createServer(async (req, res) => {
    if (req.url === "/models") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "deepseek/deepseek-chat" }, { id: "qwen/qwen3.8-flash" }] }));
      return;
    }
    if (req.url.startsWith("/generation")) {
      receiptStarted = Date.now();
      await new Promise((r) => setTimeout(r, 350));
      receiptFinished = Date.now();
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: { total_cost: 0.0042 } }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    seenBodies.push(JSON.parse(body));
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Orca-Request-Id": "voice-req-1" });
    res.write('data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Ciao "}}]}\n\n');
    await new Promise((r) => setTimeout(r, 20));
    res.write('data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Sebastiano."},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":6}}\n\n');
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const records = [];
  const llm = new LLM({
    ollamaUrl: "http://127.0.0.1:1",
    orcaUrl: `http://127.0.0.1:${server.address().port}`,
    orcaKey: "orca-test-key",
    onLlmCall: (rec) => records.push(rec),
  });

  const deltas = [];
  const t0 = Date.now();
  const result = await llm.chat({
    model: "orcarouter/deepseek/deepseek-chat",
    messages: [{ role: "user", content: "Ci sei?" }],
    tools: [],
    effort: "low",
    deferCost: true,
    telemetry: { agentId: "ag_1", callKind: "voice", role: "agent" },
    onDelta: (d) => deltas.push(d),
  });
  const elapsed = Date.now() - t0;

  assert.equal(result.text, "Ciao Sebastiano.");
  assert.deepEqual(deltas, ["Ciao ", "Sebastiano."]);
  assert.ok(elapsed < 220, `voice chat must not wait for 350ms /generation (took ${elapsed}ms)`);
  assert.equal(seenBodies[0].stream, true);
  assert.equal(records.length, 1, "initial llm_calls record emitted immediately");
  assert.equal(records[0].costUsd, null);
  assert.ok(records[0].ttftMs !== null && records[0].ttftMs >= 0);

  // Wait for async background cost backfill on the same record id
  await new Promise((r) => setTimeout(r, 450));
  assert.ok(receiptStarted > 0 && receiptFinished > receiptStarted);
  assert.equal(records.length, 2, "background cost update re-emitted");
  assert.equal(records[1].id, records[0].id, "updates same llm_calls row id");
  assert.equal(records[1].costUsd, 0.0042);

  // Verify Qwen effort=none sends enable_thinking: false
  await llm.chat({
    model: "orcarouter/qwen/qwen3.8-flash",
    messages: [{ role: "user", content: "Test" }],
    tools: [],
    effort: "none",
    deferCost: true,
    onDelta: () => {},
  });
  assert.equal(seenBodies[1].enable_thinking, false);
});

test("DeepSeek direct HTTP voice streaming bypasses CLI, sends thinking disabled when effort=none, and records telemetry", async (t) => {
  const seenBodies = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seenBodies.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write('data: {"id":"ds1","choices":[{"index":0,"delta":{"content":"Sì, "}}]}\n\n');
    await new Promise((r) => setTimeout(r, 15));
    res.write('data: {"id":"ds1","choices":[{"index":0,"delta":{"content":"ti sento."},"finish_reason":"stop"}],"usage":{"prompt_tokens":80,"completion_tokens":5}}\n\n');
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const records = [];
  const llm = new LLM({
    ollamaUrl: "http://127.0.0.1:1",
    deepseekKey: "ds-live-test",
    hermesEnds: { deepseek: { baseUrl: `http://127.0.0.1:${server.address().port}` } },
    onLlmCall: (rec) => records.push(rec),
  });

  assert.equal(llm.canDirectVoiceChat("deepseek/deepseek-flash"), true);
  const deltas = [];
  const result = await llm.chat({
    model: "deepseek/deepseek-flash",
    messages: [{ role: "system", content: "Sei Radix" }, { role: "user", content: "Ci sei?" }],
    tools: [],
    effort: "none",
    telemetry: { agentId: "ag_1", callKind: "voice", role: "agent" },
    onDelta: (d) => deltas.push(d),
  });

  assert.equal(result.text, "Sì, ti sento.");
  assert.deepEqual(deltas, ["Sì, ", "ti sento."]);
  assert.equal(seenBodies[0].url, "/chat/completions");
  assert.equal(seenBodies[0].auth, "Bearer ds-live-test");
  assert.equal(seenBodies[0].body.stream, true);
  assert.deepEqual(seenBodies[0].body.thinking, { type: "disabled" });
  assert.equal(records.length, 1);
  assert.equal(records[0].provider, "deepseek");
  assert.ok(records[0].ttftMs !== null && records[0].ttftMs >= 0);
});
