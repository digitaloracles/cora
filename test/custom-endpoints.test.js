import assert from "node:assert/strict";
import { customChildEnv } from "../src/cli.js";
import { passKeys, signPass } from "../src/pass.js";
import http from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  ANTHROPIC_VERSION,
  CUSTOM_CLI_HARNESSES,
  CUSTOM_HARNESS_PROTOCOLS,
  CustomEndpoints,
  anthropicUrl,
  buildAuthHeaders,
  cleanManualModels,
  harnessSupportsCustomProtocol,
  normalizeBaseUrl,
  openaiUrl,
  parseCustomModelId,
  responsesRequestToChatBody,
  startCustomEndpointProxy,
  writeResponsesSseFromChat,
} from "../src/custom-endpoints.js";
import { subscriptionProviderOf } from "../src/harnesses.js";
import { dshPlace, modelKeyBackend } from "../src/hermes-keys.js";
import { runsOnAccount } from "../src/subscription-usage.js";
import { LLM } from "../src/llm.js";
import { startCora } from "../src/main.js";
import { Store } from "../src/store.js";
import { fakeCli, fakeDocker, tempHome, waitFor } from "./helpers.js";
import { panelHarness } from "./panel.js";

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

async function startOpenAiMock({ expectedKey = "sk-custom-openai-9988", exposeModels = true } = {}) {
  const seen = [];
  const server = await listen(async (req, res) => {
    const body = req.method === "POST" ? await readJsonBody(req) : null;
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (expectedKey && req.headers.authorization !== `Bearer ${expectedKey}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid bearer token" } }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      if (!exposeModels) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        data: [
          { id: "Qwen4-35B-A3B", max_context_length: 131072, capabilities: { vision: true } },
          { id: "small-32k", context_length: 32768 },
        ],
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const hasToolResult = (body.messages || []).some((m) => m.role === "tool");
      if (body.tools?.length && !hasToolResult) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: "",
              reasoning_content: "Need to check weather first.",
              tool_calls: [{ id: "call_oai_1", type: "function", function: { name: "get_weather", arguments: JSON.stringify({ city: "Ragusa" }) } }],
            },
          }],
          usage: { prompt_tokens: 42, completion_tokens: 17, prompt_tokens_details: { cached_tokens: 10 } },
        }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: hasToolResult ? "Ragusa is sunny (22C)." : "OpenAI custom reply.",
            reasoning: "Final synthesis.",
          },
        }],
        usage: { prompt_tokens: 80, completion_tokens: 12 },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    seen,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startAnthropicMock({ expectedKey = "sk-ant-custom-7766", authMode = "x-api-key", exposeModels = true } = {}) {
  const seen = [];
  const server = await listen(async (req, res) => {
    const body = req.method === "POST" ? await readJsonBody(req) : null;
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.headers["anthropic-version"] !== ANTHROPIC_VERSION) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { message: "missing anthropic-version" } }));
      return;
    }
    if (expectedKey) {
      const ok = authMode === "bearer"
        ? req.headers.authorization === `Bearer ${expectedKey}`
        : req.headers["x-api-key"] === expectedKey;
      if (!ok) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { message: "invalid api key" } }));
        return;
      }
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      if (!exposeModels) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { message: "not found" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        data: [
          { id: "claude-custom-sonnet", display_name: "Claude Custom Sonnet" },
          { id: "Qwen4-35B-A3B" },
        ],
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/messages") {
      // Enforce alternating roles as the real Anthropic API does.
      const msgs = body.messages || [];
      for (let i = 1; i < msgs.length; i += 1) {
        if (msgs[i].role === msgs[i - 1].role) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ type: "error", error: { message: "messages must alternate user and assistant roles" } }));
          return;
        }
      }
      const hasToolResult = msgs.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
      if (body.tools?.length && !hasToolResult) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Call both tools in parallel." },
            { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Ragusa" } },
            { type: "tool_use", id: "toolu_2", name: "get_time", input: { tz: "Europe/Rome" } },
          ],
          usage: { input_tokens: 55, output_tokens: 28, cache_read_input_tokens: 15, cache_creation_input_tokens: 5 },
        }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "msg_2",
        type: "message",
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Summarize both tool results." },
          { type: "text", text: hasToolResult ? "Ragusa 22C at 12:00." : "Anthropic custom reply." },
        ],
        usage: { input_tokens: 90, output_tokens: 14 },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("custom-endpoints helpers validate URLs, paths, auth headers, and model ids", () => {
  assert.equal(normalizeBaseUrl("https://gpu.example.com/v1///"), "https://gpu.example.com/v1");
  assert.equal(openaiUrl("http://127.0.0.1:18080/v1", "/chat/completions"), "http://127.0.0.1:18080/v1/chat/completions");
  assert.equal(anthropicUrl("https://api.anthropic.com", "/messages"), "https://api.anthropic.com/v1/messages");
  assert.equal(anthropicUrl("https://api.anthropic.com/v1", "/messages"), "https://api.anthropic.com/v1/messages");
  assert.throws(() => normalizeBaseUrl("ftp://example.com"), /http:\/\/ o https:\/\//);
  assert.throws(() => normalizeBaseUrl("https://user:pass@example.com/v1"), /credenziali/);
  assert.throws(() => normalizeBaseUrl("https://example.com/v1?x=1"), /query string/);

  assert.deepEqual(buildAuthHeaders("openai", "", "tok123"), { Authorization: "Bearer tok123" });
  assert.deepEqual(buildAuthHeaders("anthropic", "", "ant123"), { "anthropic-version": ANTHROPIC_VERSION, "x-api-key": "ant123" });
  assert.deepEqual(buildAuthHeaders("anthropic", "bearer", "caddy123"), { "anthropic-version": ANTHROPIC_VERSION, Authorization: "Bearer caddy123" });
  assert.deepEqual(buildAuthHeaders("anthropic", "", ""), { "anthropic-version": ANTHROPIC_VERSION });

  assert.deepEqual(parseCustomModelId("custom/ep_0123456789ab/Qwen/Qwen4-35B-A3B"), {
    harness: "custom", endpointId: "ep_0123456789ab", modelName: "Qwen/Qwen4-35B-A3B",
  });
  assert.deepEqual(parseCustomModelId("hermes/custom/ep_0123456789ab/Qwen4-35B-A3B"), {
    harness: "hermes", endpointId: "ep_0123456789ab", modelName: "Qwen4-35B-A3B",
  });
  assert.equal(parseCustomModelId("custom/bad/model"), null);
  assert.deepEqual(cleanManualModels("a, b\na,  c "), ["a", "b", "c"]);
});

test("CustomEndpoints + LLM drive OpenAI-compatible and Anthropic-compatible servers with tools, vision, thinking, and Hermes", async (t) => {
  const home = tempHome();
  const store = new Store(home);
  const endpoints = new CustomEndpoints({ store, key: "test-vault-key-custom-ep" });
  const oai = await startOpenAiMock();
  const ant = await startAnthropicMock();
  const antBearer = await startAnthropicMock({ expectedKey: "caddy-token-4455", authMode: "bearer", exposeModels: false });
  t.after(() => Promise.all([oai.close(), ant.close(), antBearer.close()]));

  // Reject wrong key cleanly
  await assert.rejects(
    () => endpoints.create({ name: "Bad Key", protocol: "openai", baseUrl: oai.baseUrl, apiKey: "wrong" }),
    /Autenticazione rifiutata/,
  );

  // Create OpenAI endpoint with discovery
  const epOai = await endpoints.create({
    name: "Colab G4 NInfer",
    protocol: "openai",
    baseUrl: oai.baseUrl,
    apiKey: "sk-custom-openai-9988",
    models: ["extra-manual-model"],
  });
  assert.equal(epOai.status, "ready");
  assert.equal(epOai.hasKey, true);
  assert.equal(epOai.keyHint, "•••• 9988");
  assert.equal("sealed" in epOai, false);
  assert.deepEqual(epOai.effectiveModels.map((m) => m.id), ["Qwen4-35B-A3B", "small-32k", "extra-manual-model"]);

  // Non-owner view must not expose keyHint or baseUrl
  const memberView = endpoints.get(epOai.id, { owner: false });
  assert.equal(memberView.keyHint, "");
  assert.equal(memberView.baseUrl, "");
  assert.equal(memberView.hasKey, true);

  // Create Anthropic endpoint with discovery (default x-api-key)
  const epAnt = await endpoints.create({
    name: "Anthropic Proxy",
    protocol: "anthropic",
    baseUrl: ant.baseUrl,
    apiKey: "sk-ant-custom-7766",
  });
  assert.equal(epAnt.status, "ready");
  assert.equal(epAnt.authHeader, "x-api-key");
  assert.deepEqual(epAnt.effectiveModels.map((m) => m.id), ["claude-custom-sonnet", "Qwen4-35B-A3B"]);

  // Anthropic endpoint without /models succeeds when manual model IDs are given, using Bearer auth (e.g. Caddy proxy)
  const epAntManual = await endpoints.create({
    name: "Caddy Anthropic",
    protocol: "anthropic",
    baseUrl: antBearer.baseUrl,
    authHeader: "bearer",
    apiKey: "caddy-token-4455",
    models: ["Qwen4-35B-A3B"],
  });
  assert.equal(epAntManual.status, "ready");
  assert.deepEqual(epAntManual.effectiveModels.map((m) => m.id), ["Qwen4-35B-A3B"]);

  // Verify LLM catalog, providers, Hermes target, and chat round-trips
  const cli = fakeCli();
  const hermesBin = cli.hermes;
  const llm = new LLM({
    ollamaUrl: "http://127.0.0.1:1",
    ollamaKey: "",
    hermesBin,
    hermesHome: join(home, "hermes"),
    customEndpoints: endpoints,
  });
  assert.equal(llm.providers().custom, true);

  const models = await llm.listModels({ fresh: true });
  const oaiModel = models.find((m) => m.id === `custom/${epOai.id}/Qwen4-35B-A3B`);
  const antModel = models.find((m) => m.id === `custom/${epAnt.id}/claude-custom-sonnet`);
  const hermesOai = models.find((m) => m.id === `hermes/custom/${epOai.id}/Qwen4-35B-A3B`);
  const hermesShort = models.find((m) => m.id === `hermes/custom/${epOai.id}/small-32k`);
  const hermesAnt = models.find((m) => m.id === `hermes/custom/${epAnt.id}/claude-custom-sonnet`);
  assert.ok(oaiModel && oaiModel.via === "Colab G4 NInfer" && oaiModel.protocol === "openai" && oaiModel.vision === true);
  assert.ok(antModel && antModel.via === "Anthropic Proxy" && antModel.protocol === "anthropic" && antModel.label === "Claude Custom Sonnet");
  assert.ok(hermesOai && hermesOai.usable !== false);
  assert.ok(hermesShort && hermesShort.usable === false, "Hermes rejects models under 64K context");
  assert.ok(hermesAnt && hermesAnt.protocol === "anthropic" && hermesAnt.usable !== false, "Hermes lists Anthropic custom endpoints too");

  // Hermes run target resolves both OpenAI and Anthropic custom endpoints
  const target = llm.hermesRunTarget(`custom/${epOai.id}/Qwen4-35B-A3B`);
  assert.equal(target.baseUrl, oai.baseUrl);
  assert.equal(target.key, "sk-custom-openai-9988");
  assert.equal(target.model, "Qwen4-35B-A3B");
  assert.equal(target.protocol, "openai");
  assert.equal(target.custom, true);
  const antTarget = llm.hermesRunTarget(`custom/${epAnt.id}/claude-custom-sonnet`);
  assert.equal(antTarget.baseUrl, ant.baseUrl);
  assert.equal(antTarget.key, "sk-ant-custom-7766");
  assert.equal(antTarget.protocol, "anthropic");
  assert.equal(antTarget.authHeader, "x-api-key");
  assert.equal(antTarget.custom, true);

  // 1) OpenAI chat round-trip: vision + tool call + tool screenshot + final reply
  const tools = [{ name: "get_weather", description: "Get weather", parameters: { type: "object", properties: { city: { type: "string" } } } }];
  const oaiTurn1 = await llm.chat({
    model: oaiModel.id,
    tools,
    effort: "medium",
    messages: [
      { role: "system", content: "Be concise." },
      { role: "user", content: "Weather in Ragusa?", images: [TINY_PNG_B64] },
    ],
  });
  assert.equal(oaiTurn1.thinking, "Need to check weather first.");
  assert.equal(oaiTurn1.toolCalls.length, 1);
  assert.deepEqual(oaiTurn1.toolCalls[0], { id: "call_oai_1", name: "get_weather", args: { city: "Ragusa" } });
  assert.equal(oaiTurn1.usage.in, 42);
  assert.equal(oaiTurn1.usage.cacheRead, 10);
  const firstOaiReq = oai.seen.find((r) => r.url === "/v1/chat/completions");
  assert.equal(firstOaiReq.body.reasoning_effort, "medium");
  assert.equal(firstOaiReq.body.messages[1].content[1].type, "image_url");

  const oaiTurn2 = await llm.chat({
    model: oaiModel.id,
    tools,
    messages: [
      { role: "system", content: "Be concise." },
      { role: "user", content: "Weather in Ragusa?" },
      { role: "assistant", content: "", toolCalls: oaiTurn1.toolCalls },
      { role: "tool", toolCallId: "call_oai_1", name: "get_weather", content: '{"temp":22}', image: TINY_PNG_B64 },
    ],
  });
  assert.equal(oaiTurn2.text, "Ragusa is sunny (22C).");

  // 2) Anthropic chat round-trip: system extraction + vision + parallel tool calls merged into one user turn + thinking + usage
  const antTools = [
    ...tools,
    { name: "get_time", description: "Get time", parameters: { type: "object", properties: { tz: { type: "string" } } } },
  ];
  const antTurn1 = await llm.chat({
    model: antModel.id,
    tools: antTools,
    messages: [
      { role: "system", content: "You are Radix." },
      { role: "user", content: "Weather and time in Ragusa?", images: [TINY_PNG_B64] },
    ],
  });
  assert.equal(antTurn1.thinking, "Call both tools in parallel.");
  assert.equal(antTurn1.toolCalls.length, 2);
  assert.equal(antTurn1.usage.in, 75); // 55 + 15 + 5
  assert.equal(antTurn1.usage.cacheRead, 15);
  assert.equal(antTurn1.usage.out, 28);
  const firstAntReq = ant.seen.find((r) => r.url === "/v1/messages");
  assert.equal(firstAntReq.body.system, "You are Radix.");
  assert.equal(firstAntReq.body.messages[0].content[0].type, "image");
  assert.equal(firstAntReq.body.messages[0].content[0].source.media_type, "image/png");
  assert.equal(firstAntReq.body.tools[0].input_schema.type, "object");

  // Parallel tool results must merge into a single user message so Anthropic never sees two adjacent user turns
  const antTurn2 = await llm.chat({
    model: antModel.id,
    tools: antTools,
    messages: [
      { role: "system", content: "You are Radix." },
      { role: "user", content: "Weather and time in Ragusa?" },
      { role: "assistant", content: "", toolCalls: antTurn1.toolCalls },
      { role: "tool", toolCallId: "toolu_1", name: "get_weather", content: '{"temp":22}', image: TINY_PNG_B64 },
      { role: "tool", toolCallId: "toolu_2", name: "get_time", content: "12:00" },
    ],
  });
  assert.equal(antTurn2.text, "Ragusa 22C at 12:00.");
  const secondAntReq = ant.seen.filter((r) => r.url === "/v1/messages")[1];
  assert.equal(secondAntReq.body.messages.length, 3);
  assert.equal(secondAntReq.body.messages[2].role, "user");
  assert.equal(secondAntReq.body.messages[2].content.length, 2);
  assert.equal(secondAntReq.body.messages[2].content[0].type, "tool_result");
  assert.equal(secondAntReq.body.messages[2].content[1].type, "tool_result");

  // 3) Anthropic via Bearer proxy works too
  const caddyReply = await llm.chat({
    model: `custom/${epAntManual.id}/Qwen4-35B-A3B`,
    messages: [{ role: "user", content: "ping" }],
  });
  assert.equal(caddyReply.text, "Anthropic custom reply.");

  // Update preserves existing key when apiKey is omitted, and clears key when clearKey: true
  const renamed = await endpoints.update(epOai.id, { name: "Colab G4 Renamed" });
  assert.equal(renamed.name, "Colab G4 Renamed");
  assert.equal(renamed.hasKey, true);
  assert.equal(endpoints.secret(epOai.id), "sk-custom-openai-9988");

  // In-use guard prevents removing an endpoint assigned to an agent
  const agent = store.createAgent({ name: "Tester", model: oaiModel.id });
  assert.throws(() => endpoints.remove(epOai.id), /usato da Tester/);
  store.updateAgent(agent.id, { model: "" });
  endpoints.remove(epOai.id);
  assert.equal(endpoints.get(epOai.id), null);
});

test("Web API and panel UI manage custom OpenAI and Anthropic endpoints with owner isolation and modelChain integration", async (t) => {
  const home = tempHome();
  const oai = await startOpenAiMock();
  const ant = await startAnthropicMock();
  t.after(() => Promise.all([oai.close(), ant.close()]));

  const keys = passKeys("fixture-custom-endpoints-seed-0123456789abcdef");
  const cora = startCora({
    home,
    host: "127.0.0.1",
    port: 0,
    insecureCookies: true,
    adminPassword: "owner-secret-password",
    sessionKey: "session-secret-custom-endpoints",
    discordToken: "",
    telegramToken: "",
    cloudUrl: "https://usecora.test",
    cloudKey: keys.publicKey,
    cloudSpace: "alpha",
    docker: fakeDocker().path,
    startBoxes: false,
    schedulerTickMs: 3600000,
    ollamaUrl: "http://127.0.0.1:1",
    ollamaKey: "",
    orcaKey: "",
    claudeBin: "/missing/claude",
    codexBin: "/missing/codex",
    grokBin: "/missing/grok",
    museBin: "/missing/muse",
    geminiBin: "/missing/agy",
    kimiBin: "/missing/kimi",
    qwenBin: "/missing/qwen",
    mistralBin: "/missing/vibe",
    piBin: "/missing/pi",
    hermesBin: "/missing/hermes",
    deepseekBin: "/missing/dsh",
    ownerInstructions: "/missing/instructions",
    sshAuthorizedKeys: "/missing/keys",
  });
  await cora.ready;
  t.after(() => cora.stop());
  const base = `http://127.0.0.1:${cora.server.address().port}`;

  const login = async (who) => {
    const pass = signPass(keys.privateKey, { aud: "alpha.usecora.test", emailVerified: true, ...who });
    return (await fetch(`${base}/auth/cloud?${new URLSearchParams({ pass })}`, { redirect: "manual" })).headers.get("set-cookie")?.split(";")[0] || "";
  };
  const ownerCookie = await login({ sub: "ac_owner", role: "owner", name: "Owner", email: "owner@example.test" });
  cora.store.updateAccessPolicy({ emails: ["member@example.com"] });
  const memberCookie = await login({ sub: "ac_member", role: "member", name: "Member", email: "member@example.com" });
  assert.ok(ownerCookie && memberCookie);

  const req = async (cookie, path, { method = "GET", body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Cookie: cookie, "X-Cora": "1", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };

  // Member cannot probe or create
  assert.equal((await req(memberCookie, "/api/custom-endpoints/probe", { method: "POST", body: { protocol: "openai", baseUrl: oai.baseUrl } })).status, 403);
  assert.equal((await req(memberCookie, "/api/custom-endpoints", { method: "POST", body: { name: "X", protocol: "openai", baseUrl: oai.baseUrl } })).status, 403);

  // Owner probes and creates both OpenAI and Anthropic endpoints
  const probed = await req(ownerCookie, "/api/custom-endpoints/probe", {
    method: "POST",
    body: { protocol: "openai", baseUrl: oai.baseUrl, apiKey: "sk-custom-openai-9988" },
  });
  assert.equal(probed.status, 200);
  assert.equal(probed.data.ok, true);
  assert.equal(probed.data.discoveredModels.length, 2);

  const createdOai = await req(ownerCookie, "/api/custom-endpoints", {
    method: "POST",
    body: { name: "GPU OpenAI", protocol: "openai", baseUrl: oai.baseUrl, apiKey: "sk-custom-openai-9988" },
  });
  assert.equal(createdOai.status, 201);
  assert.equal(createdOai.data.keyHint, "•••• 9988");
  assert.equal("sealed" in createdOai.data, false);

  const createdAnt = await req(ownerCookie, "/api/custom-endpoints", {
    method: "POST",
    body: { name: "GPU Anthropic", protocol: "anthropic", baseUrl: ant.baseUrl, apiKey: "sk-ant-custom-7766" },
  });
  assert.equal(createdAnt.status, 201);

  // Member sees models and endpoint names, but never keyHint or baseUrl
  const memberState = await req(memberCookie, "/api/state");
  assert.equal(memberState.status, 200);
  assert.equal(memberState.data.customEndpoints.length, 2);
  assert.equal(memberState.data.customEndpoints[0].keyHint, "");
  assert.equal(memberState.data.customEndpoints[0].baseUrl, "");
  assert.ok(memberState.data.models.some((m) => m.id === `custom/${createdOai.data.id}/Qwen4-35B-A3B`));
  assert.ok(memberState.data.models.some((m) => m.id === `custom/${createdAnt.data.id}/claude-custom-sonnet`));

  // Re-probe existing endpoint via POST /:id/probe
  const reprobed = await req(ownerCookie, `/api/custom-endpoints/${createdAnt.data.id}/probe`, { method: "POST" });
  assert.equal(reprobed.status, 200);
  assert.equal(reprobed.data.probe.ok, true);

  // Assign custom model to an agent and verify DELETE is blocked until reassigned
  const createdAgent = await req(ownerCookie, "/api/agents", {
    method: "POST",
    body: { name: "ColabBot", model: `custom/${createdAnt.data.id}/claude-custom-sonnet` },
  });
  assert.equal(createdAgent.status, 201);
  const blockedDelete = await req(ownerCookie, `/api/custom-endpoints/${createdAnt.data.id}`, { method: "DELETE" });
  assert.equal(blockedDelete.status, 400);

  // Panel UI check in EN: Settings → Custom endpoints renders both endpoints and modelLabel shows friendly names
  const panel = panelHarness({
    language: "en",
    fetch: (path, init) => fetch(`${base}${path}`, { ...init, headers: { ...init?.headers, Cookie: ownerCookie } }),
  });
  await panel.run("boot()");
  await waitFor(() => panel.run("Boolean(S.data && S.data.customEndpoints && S.data.customEndpoints.length === 2)"));
  const ui = panel.run(`(() => {
    globalThis.history = { replaceState() {} };
    location.hash = "#/settings/endpoint-custom";
    renderSettings();
    const page = document.getElementById("app").querySelectorAll(".rail-page").find((node) => node.attributes["data-page"] === "endpoint-custom");
    const rows = page.querySelectorAll(".custom-endpoint-row").map((row) => row.textContent);
    const labelOai = modelLabel("custom/${createdOai.data.id}/Qwen4-35B-A3B");
    const labelAnt = modelLabel("custom/${createdAnt.data.id}/claude-custom-sonnet");
    const sel = modelSelect("m", "custom/${createdAnt.data.id}/claude-custom-sonnet", { allowDefault: false, harness: "cora", place: "custom" });
    const optgroups = sel.querySelectorAll("optgroup").map((g) => g.attributes.label);
    return { hidden: page.hidden, rows, labelOai, labelAnt, optgroups };
  })()`);
  assert.equal(ui.hidden, false);
  assert.equal(ui.rows.length, 2);
  assert.match(ui.rows[0], /GPU OpenAI/);
  assert.match(ui.rows[1], /GPU Anthropic/);
  assert.equal(ui.labelOai, "GPU OpenAI · Qwen4-35B-A3B");
  assert.equal(ui.labelAnt, "GPU Anthropic · Claude Custom Sonnet");
  assert.deepEqual(ui.optgroups, ["GPU OpenAI · OpenAI", "GPU Anthropic · Anthropic"]);
});


test("custom harness protocol matrix, routing helpers, Store validation, and protocol-change guards", async (t) => {
  const epId = "ep_0123456789ab";
  assert.deepEqual(CUSTOM_CLI_HARNESSES, ["hermes", "pi", "deepseek", "qwen", "kimi", "grok", "mistral", "claude", "codex"]);
  assert.deepEqual(CUSTOM_HARNESS_PROTOCOLS.claude, ["anthropic"]);
  assert.deepEqual(CUSTOM_HARNESS_PROTOCOLS.codex, ["openai"]);
  for (const h of ["custom", "hermes", "pi", "deepseek", "qwen", "kimi", "grok", "mistral"]) {
    assert.equal(harnessSupportsCustomProtocol(h, "openai"), true, `${h} supports openai`);
    assert.equal(harnessSupportsCustomProtocol(h, "anthropic"), true, `${h} supports anthropic`);
  }
  assert.equal(harnessSupportsCustomProtocol("claude", "anthropic"), true);
  assert.equal(harnessSupportsCustomProtocol("claude", "openai"), false);
  assert.equal(harnessSupportsCustomProtocol("codex", "openai"), true);
  assert.equal(harnessSupportsCustomProtocol("codex", "anthropic"), false);
  assert.equal(harnessSupportsCustomProtocol("muse", "openai"), false);
  assert.equal(harnessSupportsCustomProtocol("gemini", "anthropic"), false);

  for (const h of CUSTOM_CLI_HARNESSES) {
    const model = `${h}/custom/${epId}/Org/Model-v1`;
    assert.deepEqual(parseCustomModelId(model), { harness: h, endpointId: epId, modelName: "Org/Model-v1" });
    assert.equal(subscriptionProviderOf(model), "", `${h} custom model needs no subscription`);
    assert.equal(runsOnAccount(model, h), false, `${h} custom model does not run on subscription account`);
  }
  assert.equal(parseCustomModelId(`muse/custom/${epId}/m`), null);
  assert.equal(parseCustomModelId(`gemini/custom/${epId}/m`), null);
  assert.equal(dshPlace(`deepseek/custom/${epId}/m`), "custom");
  assert.equal(modelKeyBackend(`deepseek/custom/${epId}/m`), "");
  assert.equal(modelKeyBackend(`hermes/custom/${epId}/m`), "");
  assert.equal(modelKeyBackend(`pi/custom/${epId}/m`), "");

  const home = tempHome();
  const store = new Store(home);
  const endpoints = new CustomEndpoints({ store, key: "test-vault-key-matrix" });
  const oai = await startOpenAiMock();
  const ant = await startAnthropicMock();
  t.after(() => Promise.all([oai.close(), ant.close()]));

  const epOai = await endpoints.create({ name: "OAI GPU", protocol: "openai", baseUrl: oai.baseUrl, apiKey: "sk-custom-openai-9988" });
  const epAnt = await endpoints.create({ name: "ANT GPU", protocol: "anthropic", baseUrl: ant.baseUrl, apiKey: "sk-ant-custom-7766" });

  // Store accepts custom CLI models with no subscription, strips stale subscriptionId on primary model, and rejects subscriptionId on custom fallbacks
  const sub = store.createSubscription({ provider: "claude", label: "Work Claude" });
  const clearedSub = store.createAgent({ name: "ClearedSub", model: `claude/custom/${epAnt.id}/claude-custom-sonnet`, subscriptionId: sub.id });
  assert.equal(clearedSub.subscriptionId, "", "stale subscriptionId is stripped on custom primary model");
  store.deleteAgent(clearedSub.id);
  assert.throws(
    () => store.createAgent({
      name: "BadFallbackSub",
      model: `claude/custom/${epAnt.id}/claude-custom-sonnet`,
      fallbacks: [{ model: `codex/custom/${epOai.id}/Qwen4-35B-A3B`, subscriptionId: sub.id }],
    }),
    /account incompatibile con il modello/,
  );

  // Protocol-change guard: Claude blocks anthropic -> openai; Codex blocks openai -> anthropic; dual-protocol harnesses allow switching
  const claudeAgent = store.createAgent({ name: "ClaudeCustom", model: `claude/custom/${epAnt.id}/claude-custom-sonnet` });
  assert.equal(claudeAgent.subscriptionId, "");
  await assert.rejects(
    () => endpoints.update(epAnt.id, { protocol: "openai", baseUrl: oai.baseUrl, apiKey: "sk-custom-openai-9988" }),
    /Claude Code.*Anthropic/,
  );
  assert.throws(() => endpoints.remove(epAnt.id), /usato da ClaudeCustom/);

  const codexAgent = store.createAgent({ name: "CodexCustom", model: `codex/custom/${epOai.id}/Qwen4-35B-A3B` });
  await assert.rejects(
    () => endpoints.update(epOai.id, { protocol: "anthropic", baseUrl: ant.baseUrl, apiKey: "sk-ant-custom-7766" }),
    /Codex.*OpenAI/,
  );

  // Switch Codex agent to Pi (dual-protocol): protocol switch on epOai is now allowed
  store.updateAgent(codexAgent.id, { model: `pi/custom/${epOai.id}/Qwen4-35B-A3B` });
  const switched = await endpoints.update(epOai.id, {
    protocol: "anthropic",
    baseUrl: ant.baseUrl,
    authHeader: "x-api-key",
    apiKey: "sk-ant-custom-7766",
  });
  assert.equal(switched.protocol, "anthropic");

  // Also ensure Claude agent fallback blocks remove()
  store.updateAgent(claudeAgent.id, { model: "", fallbacks: [{ model: `claude/custom/${epAnt.id}/claude-custom-sonnet` }] });
  assert.throws(() => endpoints.remove(epAnt.id), /usato da ClaudeCustom/);
});

test("startCustomEndpointProxy enforces per-turn token, handles keyless/header swap, strips reasoning_details, and bridges Codex Responses API with namespaced MCP tools", async (t) => {
  const oai = await startOpenAiMock({ expectedKey: "sk-secret-oai-real" });
  const antBearer = await startAnthropicMock({ expectedKey: "caddy-real-token", authMode: "bearer" });
  const keylessSeen = [];
  const keylessServer = await listen(async (req, res) => {
    const body = req.method === "POST" ? await readJsonBody(req) : null;
    keylessSeen.push({ url: req.url, headers: req.headers, body });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          content: "keyless-ok",
          reasoning_content: "think-step",
          tool_calls: body?.tools?.length
            ? [{ id: "call_ns_1", type: "function", function: { name: "mcp__cora__echo", arguments: '{"msg":"hi"}' } }]
            : undefined,
        },
      }],
      usage: { prompt_tokens: 11, completion_tokens: 5 },
    }));
  });
  const keylessBase = `http://127.0.0.1:${keylessServer.address().port}/v1`;
  t.after(() => Promise.all([oai.close(), antBearer.close(), new Promise((r) => keylessServer.close(r))]));

  // 1) Anthropic Bearer proxy: rejects unauthorized, answers health pings, swaps token & sets Bearer upstream
  const antProxy = await startCustomEndpointProxy({
    protocol: "anthropic",
    baseUrl: antBearer.baseUrl,
    authHeader: "bearer",
    apiKey: "caddy-real-token",
  });
  t.after(() => antProxy.close());

  const unauth = await fetch(`${antProxy.url}/v1/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(unauth.status, 401);
  assert.equal((await fetch(`${antProxy.url}/`)).status, 200);
  assert.equal((await fetch(`${antProxy.url}/api/hello`)).status, 200);

  const antRes = await fetch(`${antProxy.url}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": antProxy.token },
    body: JSON.stringify({ model: "Qwen4-35B-A3B", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(antRes.status, 200);
  const antJson = await antRes.json();
  assert.equal(antJson.content[1].text, "Anthropic custom reply.");
  assert.equal(antBearer.seen.at(-1).headers.authorization, "Bearer caddy-real-token");
  assert.equal(antBearer.seen.at(-1).headers["x-api-key"], undefined);

  // 2) OpenAI proxy with stripReasoningDetails + keyless upstream: no Authorization header sent upstream
  const stripProxy = await startCustomEndpointProxy({
    protocol: "openai",
    baseUrl: keylessBase,
    authHeader: "bearer",
    apiKey: "",
    stripReasoningDetails: true,
  });
  t.after(() => stripProxy.close());
  const stripRes = await fetch(`${stripProxy.url}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${stripProxy.token}` },
    body: JSON.stringify({
      model: "demo",
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "prev", reasoning_details: [{ type: "thought", text: "secret" }] },
      ],
    }),
  });
  assert.equal(stripRes.status, 200);
  const stripUpstream = keylessSeen.at(-1);
  assert.equal(stripUpstream.headers.authorization, undefined, "keyless endpoint must not receive Authorization header");
  assert.equal("reasoning_details" in stripUpstream.body.messages[1], false, "reasoning_details stripped");

  // 3) Codex Responses API bridge with type: "namespace" MCP tools + replay
  const translated = responsesRequestToChatBody({
    model: "Qwen4-35B-A3B",
    instructions: "Be brief.",
    reasoning: { effort: "high" },
    tools: [
      {
        type: "namespace",
        name: "mcp__cora",
        tools: [{ type: "function", name: "echo", description: "Echo", parameters: { type: "object", properties: { msg: { type: "string" } } } }],
      },
    ],
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "call echo" }] },
      { type: "function_call", call_id: "c0", namespace: "mcp__cora", name: "echo", arguments: '{"msg":"prev"}' },
      { type: "function_call_output", call_id: "c0", output: "prev-out" },
    ],
  });
  assert.equal(translated.chat.reasoning_effort, "high");
  assert.equal(translated.chat.tools[0].function.name, "mcp__cora__echo");
  assert.deepEqual(translated.namespacedTools.get("mcp__cora__echo"), { namespace: "mcp__cora", name: "echo" });
  assert.equal(translated.chat.messages[2].tool_calls[0].function.name, "mcp__cora__echo");
  assert.equal(translated.chat.messages[3].role, "tool");

  const codexProxy = await startCustomEndpointProxy({
    protocol: "openai",
    baseUrl: keylessBase,
    authHeader: "bearer",
    apiKey: "",
    translateResponses: true,
  });
  t.after(() => codexProxy.close());
  const sseRes = await fetch(`${codexProxy.url}/responses`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${codexProxy.token}` },
    body: JSON.stringify({
      model: "Qwen4-35B-A3B",
      stream: true,
      tools: [
        {
          type: "namespace",
          name: "mcp__cora",
          tools: [{ type: "function", name: "echo", parameters: { type: "object" } }],
        },
      ],
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "echo hi" }] }],
    }),
  });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  assert.match(sseText, /event: response\.created/);
  assert.match(sseText, /"type":"reasoning"/);
  assert.match(sseText, /"type":"function_call"/);
  assert.match(sseText, /"namespace":"mcp__cora"/);
  assert.match(sseText, /"name":"echo"/);
  assert.match(sseText, /event: response\.completed/);
});

test("LLM lists and runs all 9 compatible CLI harnesses against custom endpoints via loopback proxy without subscription or real secret exposure", async (t) => {
  const home = tempHome();
  const store = new Store(home);
  const endpoints = new CustomEndpoints({ store, key: "test-vault-key-all-clis" });
  const REAL_OAI_KEY = "sk-REAL-OPENAI-SECRET-DO-NOT-LEAK";
  const REAL_ANT_KEY = "sk-REAL-ANTHROPIC-SECRET-DO-NOT-LEAK";
  const oai = await startOpenAiMock({ expectedKey: REAL_OAI_KEY });
  const ant = await startAnthropicMock({ expectedKey: REAL_ANT_KEY, authMode: "bearer" });
  t.after(() => Promise.all([oai.close(), ant.close()]));

  const epOai = await endpoints.create({ name: "GPU OAI", protocol: "openai", baseUrl: oai.baseUrl, apiKey: REAL_OAI_KEY });
  const epAnt = await endpoints.create({ name: "GPU ANT", protocol: "anthropic", baseUrl: ant.baseUrl, authHeader: "bearer", apiKey: REAL_ANT_KEY });

  const binDir = mkdtempSync(join(tmpdir(), "cora-custom-cli-stubs-"));
  const recordsFile = join(binDir, "records.jsonl");
  const stubScript = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const flavor = path.basename(process.argv[1]);
const argv = process.argv.slice(2);

function readIf(p) { return p && fs.existsSync(p) ? fs.readFileSync(p, "utf8") : ""; }
function record(obj) { fs.appendFileSync(${JSON.stringify(recordsFile)}, JSON.stringify({ flavor, argv, ...obj }) + "\\n"); }

async function callProxy(url, headers, body) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) { console.error("PROXY_FAIL", res.status, text); process.exit(2); }
  return text;
}

(async () => {
  const envBlob = JSON.stringify(process.env);
  let configBlob = "";

  if (flavor === "claude") {
    const base = process.env.ANTHROPIC_BASE_URL;
    const key = process.env.ANTHROPIC_API_KEY;
    const raw = await callProxy(base + "/v1/messages", { "x-api-key": key, "anthropic-version": "2023-06-01" }, {
      model: argv[argv.indexOf("--model") + 1], max_tokens: 32, messages: [{ role: "user", content: "ping" }],
    });
    const text = JSON.parse(raw).content.find((b) => b.type === "text").text;
    record({ hasBare: argv.includes("--bare"), base, key, envBlob, configBlob });
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "claude:" + text }) + "\\n");
    return;
  }

  if (flavor === "codex") {
    const cfgArg = argv.find((a) => a.startsWith("model_providers.cora_custom=")) || "";
    const base = /base_url\\s*=\\s*"([^"]+)"/.exec(cfgArg)[1];
    const key = process.env.CORA_CUSTOM_KEY;
    const sse = await callProxy(base + "/responses", { Authorization: "Bearer " + key }, {
      model: argv[argv.indexOf("-m") + 1], stream: true,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "ping" }] }],
    });
    const m = /"type":"output_text","text":"([^"]+)"/.exec(sse);
    const reply = "codex:" + (m ? m[1] : "empty");
    const outIdx = argv.indexOf("-o");
    if (outIdx >= 0 && argv[outIdx + 1]) fs.writeFileSync(argv[outIdx + 1], reply);
    record({ base, key, codexHome: process.env.CODEX_HOME, envBlob, configBlob: argv.join(" ") });
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: reply } }) + "\\n");
    return;
  }

  if (flavor === "hermes") {
    configBlob = readIf(path.join(process.env.HERMES_HOME, "config.yaml"));
    const base = /base_url:\\s*"?([^"\\s]+)"?/.exec(configBlob)[1];
    const isAnt = /api_mode:\\s*"?anthropic_messages"?/.test(configBlob);
    const key = process.env.CORA_ENDPOINT_KEY;
    const url = isAnt ? base + "/v1/messages" : base + "/chat/completions";
    const headers = isAnt ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : { Authorization: "Bearer " + key };
    const raw = await callProxy(url, headers, { model: "m", max_tokens: 32, messages: [{ role: "user", content: "ping" }] });
    const data = JSON.parse(raw);
    const text = isAnt ? data.content.find((b) => b.type === "text").text : data.choices[0].message.content;
    record({ isAnt, base, key, envBlob, configBlob });
    process.stdout.write("hermes:" + text + "\\n");
    return;
  }

  if (flavor === "pi") {
    configBlob = readIf(path.join(process.env.PI_CODING_AGENT_DIR, "models.json"));
    const cfg = JSON.parse(configBlob).providers["cora-custom"];
    const isAnt = cfg.api === "anthropic-messages";
    const key = process.env.CORA_PI_KEY;
    const url = isAnt ? cfg.baseUrl + "/v1/messages" : cfg.baseUrl + "/chat/completions";
    const headers = isAnt ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : { Authorization: "Bearer " + key };
    const raw = await callProxy(url, headers, { model: cfg.models[0].id, max_tokens: 32, messages: [{ role: "user", content: "ping" }] });
    const data = JSON.parse(raw);
    const text = isAnt ? data.content.find((b) => b.type === "text").text : data.choices[0].message.content;
    record({ isAnt, base: cfg.baseUrl, key, envBlob, configBlob });
    process.stdout.write(JSON.stringify({ type: "response", command: "prompt", success: true }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "pi:" + text }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    return;
  }

  if (flavor === "dsh") {
    const patchPath = argv[argv.indexOf("--patch") + 1];
    configBlob = readIf(patchPath);
    const base = /baseURL:\\s*"?([^"\\s]+)"?/.exec(configBlob)[1];
    const isAnt = /api:\\s*"?anthropic-messages"?/.test(configBlob);
    const key = process.env.CORA_DSH_KEY;
    const url = isAnt ? base + "/v1/messages" : base + "/chat/completions";
    const headers = isAnt ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : { Authorization: "Bearer " + key };
    const raw = await callProxy(url, headers, { model: "m", max_tokens: 32, messages: [{ role: "user", content: "ping" }] });
    const data = JSON.parse(raw);
    const text = isAnt ? data.content.find((b) => b.type === "text").text : data.choices[0].message.content;
    record({ isAnt, base, key, envBlob, configBlob });
    process.stdout.write(JSON.stringify({ type: "final", text: "dsh:" + text }) + "\\n");
    return;
  }

  if (flavor === "qwen") {
    configBlob = readIf(process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH);
    const cfg = JSON.parse(configBlob);
    const isAnt = Boolean(cfg.modelProviders.anthropic);
    const entry = (isAnt ? cfg.modelProviders.anthropic : cfg.modelProviders.openai)[0];
    const key = process.env.CORA_CUSTOM_KEY;
    const rl = require("node:readline").createInterface({ input: process.stdin });
    for await (const line of rl) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
      } else if (msg.method === "session/new") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1", configOptions: [] } }) + "\\n");
      } else if (msg.method === "session/prompt") {
        const url = isAnt ? entry.baseUrl + "/v1/messages" : entry.baseUrl + "/chat/completions";
        const headers = isAnt ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : { Authorization: "Bearer " + key };
        const raw = await callProxy(url, headers, { model: entry.id, max_tokens: 32, messages: [{ role: "user", content: "ping" }] });
        const data = JSON.parse(raw);
        const text = isAnt ? data.content.find((b) => b.type === "text").text : data.choices[0].message.content;
        record({ isAnt, base: entry.baseUrl, key, envBlob, configBlob });
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "qwen:" + text } } } }) + "\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
        break;
      }
    }
    return;
  }

  if (flavor === "kimi") {
    configBlob = readIf(path.join(process.env.KIMI_CODE_HOME, "config.toml"));
    const base = /base_url\\s*=\\s*"([^"]+)"/.exec(configBlob)[1];
    const isAnt = /type\\s*=\\s*"anthropic"/.test(configBlob);
    const key = process.env.CORA_CUSTOM_KEY;
    const url = isAnt ? base + "/v1/messages" : base + "/chat/completions";
    const headers = isAnt ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : { Authorization: "Bearer " + key };
    const raw = await callProxy(url, headers, { model: "m", max_tokens: 32, messages: [{ role: "user", content: "ping" }] });
    const data = JSON.parse(raw);
    const text = isAnt ? data.content.find((b) => b.type === "text").text : data.choices[0].message.content;
    record({ isAnt, base, key, envBlob, configBlob });
    process.stdout.write(JSON.stringify({ role: "assistant", content: "kimi:" + text }) + "\\n");
    return;
  }

  if (flavor === "grok") {
    configBlob = readIf(path.join(process.env.GROK_HOME, "config.toml"));
    const base = /base_url\\s*=\\s*"([^"]+)"/.exec(configBlob)[1];
    const isAnt = /api_backend\\s*=\\s*"messages"/.test(configBlob);
    const key = process.env.CORA_CUSTOM_KEY;
    const url = isAnt ? base + "/messages" : base + "/chat/completions";
    const headers = isAnt ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : { Authorization: "Bearer " + key };
    const raw = await callProxy(url, headers, { model: "m", max_tokens: 32, messages: [{ role: "user", content: "ping" }] });
    const data = JSON.parse(raw);
    const text = isAnt ? data.content.find((b) => b.type === "text").text : data.choices[0].message.content;
    record({ isAnt, base, key, envBlob, configBlob });
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "grok:" + text }) + "\\n");
    return;
  }

  if (flavor === "vibe") {
    configBlob = readIf(path.join(process.env.VIBE_HOME, "config.toml"));
    const base = /api_base\\s*=\\s*"([^"]+)"/.exec(configBlob)[1];
    const isAnt = /api_style\\s*=\\s*"anthropic"/.test(configBlob);
    const key = process.env.CORA_CUSTOM_KEY;
    const url = isAnt ? base + "/v1/messages" : base + "/chat/completions";
    const headers = isAnt ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : { Authorization: "Bearer " + key };
    const raw = await callProxy(url, headers, { model: "m", max_tokens: 32, messages: [{ role: "user", content: "ping" }] });
    const data = JSON.parse(raw);
    const text = isAnt ? data.content.find((b) => b.type === "text").text : data.choices[0].message.content;
    record({ isAnt, base, key, envBlob, configBlob });
    process.stdout.write(JSON.stringify({ type: "message", role: "assistant", content: [{ type: "text", text: "vibe:" + text }] }) + "\\n");
    return;
  }
})().catch((err) => { console.error(err); process.exit(1); });
`;

  const bins = {};
  for (const name of ["claude", "codex", "hermes", "pi", "dsh", "qwen", "kimi", "grok", "vibe"]) {
    const file = join(binDir, name);
    writeFileSync(file, stubScript);
    chmodSync(file, 0o755);
    bins[name] = file;
  }

  const llm = new LLM({
    ollamaUrl: "http://127.0.0.1:1",
    ollamaKey: "",
    customEndpoints: endpoints,
    cliWorkDir: join(home, "cli"),
    claudeBin: bins.claude,
    codexBin: bins.codex,
    hermesBin: bins.hermes,
    hermesHome: join(home, "hermes"),
    piBin: bins.pi,
    piHome: join(home, "pi"),
    deepseekBin: bins.dsh,
    deepseekHome: join(home, "dsh"),
    qwenBin: bins.qwen,
    kimiBin: bins.kimi,
    grokBin: bins.grok,
    mistralBin: bins.vibe,
    museBin: "/missing/muse",
    geminiBin: "/missing/agy",
  });

  // 1) Catalog exposes custom endpoints only for protocols each CLI supports
  const catalog = await llm.listModels({ fresh: true });
  assert.ok(catalog.some((m) => m.id === `claude/custom/${epAnt.id}/claude-custom-sonnet`));
  assert.equal(catalog.some((m) => m.id.startsWith(`claude/custom/${epOai.id}/`)), false, "Claude lists only Anthropic");
  assert.ok(catalog.some((m) => m.id === `codex/custom/${epOai.id}/Qwen4-35B-A3B`));
  assert.equal(catalog.some((m) => m.id.startsWith(`codex/custom/${epAnt.id}/`)), false, "Codex lists only OpenAI");
  for (const h of ["hermes", "pi", "deepseek", "qwen", "kimi", "grok", "mistral"]) {
    assert.ok(catalog.some((m) => m.id === `${h}/custom/${epOai.id}/Qwen4-35B-A3B`), `${h} lists OpenAI custom`);
    assert.ok(catalog.some((m) => m.id === `${h}/custom/${epAnt.id}/claude-custom-sonnet`), `${h} lists Anthropic custom`);
  }

  // 2) Run every supported (harness, protocol) combination via LLM.runAgent with NO subscription login
  const cases = [
    { model: `claude/custom/${epAnt.id}/claude-custom-sonnet`, expect: "claude:Anthropic custom reply." },
    { model: `codex/custom/${epOai.id}/Qwen4-35B-A3B`, expect: "codex:OpenAI custom reply." },
    { model: `hermes/custom/${epOai.id}/Qwen4-35B-A3B`, expect: "hermes:OpenAI custom reply." },
    { model: `hermes/custom/${epAnt.id}/claude-custom-sonnet`, expect: "hermes:Anthropic custom reply." },
    { model: `pi/custom/${epOai.id}/Qwen4-35B-A3B`, expect: "pi:OpenAI custom reply." },
    { model: `pi/custom/${epAnt.id}/claude-custom-sonnet`, expect: "pi:Anthropic custom reply." },
    { model: `deepseek/custom/${epOai.id}/Qwen4-35B-A3B`, expect: "dsh:OpenAI custom reply." },
    { model: `deepseek/custom/${epAnt.id}/claude-custom-sonnet`, expect: "dsh:Anthropic custom reply." },
    { model: `qwen/custom/${epOai.id}/Qwen4-35B-A3B`, expect: "qwen:OpenAI custom reply." },
    { model: `qwen/custom/${epAnt.id}/claude-custom-sonnet`, expect: "qwen:Anthropic custom reply." },
    { model: `kimi/custom/${epOai.id}/Qwen4-35B-A3B`, expect: "kimi:OpenAI custom reply." },
    { model: `kimi/custom/${epAnt.id}/claude-custom-sonnet`, expect: "kimi:Anthropic custom reply." },
    { model: `grok/custom/${epOai.id}/Qwen4-35B-A3B`, expect: "grok:OpenAI custom reply." },
    { model: `grok/custom/${epAnt.id}/claude-custom-sonnet`, expect: "grok:Anthropic custom reply." },
    { model: `mistral/custom/${epOai.id}/Qwen4-35B-A3B`, expect: "vibe:OpenAI custom reply." },
    { model: `mistral/custom/${epAnt.id}/claude-custom-sonnet`, expect: "vibe:Anthropic custom reply." },
  ];

  for (const c of cases) {
    const out = await llm.runAgent({
      model: c.model,
      system: "Be concise.",
      prompt: "ping",
      tools: [],
      execute: async () => "",
      timeoutMs: 10000,
    });
    assert.equal(out.text, c.expect, `runAgent failed for ${c.model}`);
  }

  // 3) Verify real API secrets NEVER leaked into any child env, argv, or generated config file
  assert.equal(existsSync(recordsFile), true);
  const records = readFileSync(recordsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(records.length, cases.length);
  for (const r of records) {
    assert.match(r.base, /^http:\/\/127\.0\.0\.1:\d+/, `${r.flavor} must talk to loopback proxy`);
    assert.match(r.key, /^cora-[a-f0-9]{36}$/, `${r.flavor} must get ephemeral proxy token`);
    assert.equal(r.envBlob.includes(REAL_OAI_KEY), false, `${r.flavor} env leaked OpenAI secret`);
    assert.equal(r.envBlob.includes(REAL_ANT_KEY), false, `${r.flavor} env leaked Anthropic secret`);
    assert.equal(r.configBlob.includes(REAL_OAI_KEY), false, `${r.flavor} config leaked OpenAI secret`);
    assert.equal(r.configBlob.includes(REAL_ANT_KEY), false, `${r.flavor} config leaked Anthropic secret`);
    assert.equal(r.configBlob.includes(r.key), false, `${r.flavor} config wrote even ephemeral proxy token to disk`);
  }
  const claudeRec = records.find((r) => r.flavor === "claude");
  assert.equal(claudeRec.hasBare, true, "Claude custom turns run with --bare");
  const vibeAntRec = records.find((r) => r.flavor === "vibe" && r.isAnt);
  assert.match(vibeAntRec.configBlob, /active_model = "cora-custom"/);
  assert.match(vibeAntRec.configBlob, /api_style = "anthropic"/);
});

test("customChildEnv strips ambient OpenAI/Anthropic host variables", () => {
  const prev = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
  };
  try {
    process.env.OPENAI_API_KEY = "sk-host-oai";
    process.env.OPENAI_BASE_URL = "https://host.example/v1";
    process.env.ANTHROPIC_API_KEY = "sk-host-ant";
    process.env.ANTHROPIC_BASE_URL = "https://host-ant.example";
    process.env.ANTHROPIC_AUTH_TOKEN = "tok-host-ant";
    const env = customChildEnv();
    assert.equal("OPENAI_API_KEY" in env, false);
    assert.equal("OPENAI_BASE_URL" in env, false);
    assert.equal("ANTHROPIC_API_KEY" in env, false);
    assert.equal("ANTHROPIC_BASE_URL" in env, false);
    assert.equal("ANTHROPIC_AUTH_TOKEN" in env, false);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("concurrent Hermes custom turns isolate per-turn homes and clean them up", async (t) => {
  const oai = await startOpenAiMock({ expectedKey: "sk-hermes-concurrent" });
  t.after(() => oai.close());
  const home = mkdtempSync(join(tmpdir(), "cora-hermes-conc-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const store = new Store(join(home, "cora.db"));
  const endpoints = new CustomEndpoints({ store, key: "cora-hermes-conc-secret" });
  const ep = await endpoints.create({ name: "ConcOAI", protocol: "openai", baseUrl: oai.baseUrl, apiKey: "sk-hermes-concurrent" });

  const stub = join(home, "hermes-stub.mjs");
  const seenHomes = join(home, "seen-homes.txt");
  const stubCode = [
    "#!/usr/bin/env node",
    'import { readFileSync, appendFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'const h = process.env.HERMES_HOME || "";',
    'const cfg = readFileSync(join(h, "config.yaml"), "utf8");',
    'const base = cfg.match(/base_url:\\s*"([^"]+)"/)?.[1] || "";',
    'const key = process.env.CORA_ENDPOINT_KEY || "";',
    `appendFileSync(${JSON.stringify(seenHomes)}, JSON.stringify({ h, base }) + "\\n");`,
    "await new Promise((r) => setTimeout(r, 80));",
    'const res = await fetch(base + "/chat/completions", {',
    '  method: "POST",',
    '  headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },',
    '  body: JSON.stringify({ model: "Qwen4-35B-A3B", messages: [{ role: "user", content: "hi" }] }),',
    "});",
    'if (!res.ok) { process.stderr.write("status " + res.status); process.exit(1); }',
    "const data = await res.json();",
    'process.stdout.write(data.choices[0].message.content + "\\n");',
  ].join("\n") + "\n";
  writeFileSync(stub, stubCode, { mode: 0o755 });

  const cliWorkDir = join(home, "cli");
  const llm = new LLM({
    customEndpoints: endpoints,
    cliWorkDir,
    hermesBin: stub,
    hermesHome: join(home, "hermes"),
    ollamaUrl: "",
  });

  const [a, b] = await Promise.all([
    llm.runAgent({ model: `hermes/custom/${ep.id}/Qwen4-35B-A3B`, system: "s", prompt: "one", tools: [], execute: async () => "", timeoutMs: 10000 }),
    llm.runAgent({ model: `hermes/custom/${ep.id}/Qwen4-35B-A3B`, system: "s", prompt: "two", tools: [], execute: async () => "", timeoutMs: 10000 }),
  ]);
  assert.equal(a.text, "OpenAI custom reply.");
  assert.equal(b.text, "OpenAI custom reply.");

  const entries = readFileSync(seenHomes, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(entries.length, 2);
  assert.notEqual(entries[0].h, entries[1].h, "concurrent turns must use distinct HERMES_HOME");
  assert.notEqual(entries[0].base, entries[1].base, "concurrent turns must use distinct proxy ports");
  const leftover = existsSync(cliWorkDir) ? readdirSync(cliWorkDir).filter((n) => n.startsWith("hermes-custom-")) : [];
  assert.deepEqual(leftover, [], "per-turn Hermes custom homes must be removed after the turn");
});

test("updating an agent from claude/custom to subscription claude requires a connected subscription", async (t) => {
  const ant = await startAnthropicMock({ expectedKey: "sk-ant-sub-check" });
  t.after(() => ant.close());
  const home = mkdtempSync(join(tmpdir(), "cora-sub-switch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Store(join(home, "cora.db"));
  const endpoints = new CustomEndpoints({ store, key: "cora-sub-switch-secret" });
  const ep = await endpoints.create({ name: "AntSwitch", protocol: "anthropic", baseUrl: ant.baseUrl, apiKey: "sk-ant-sub-check" });

  const agent = store.createAgent({ name: "SwitchBot", model: `claude/custom/${ep.id}/claude-custom-sonnet` });
  assert.equal(agent.subscriptionId, "");
  assert.throws(
    () => store.updateAgent(agent.id, { model: "claude/claude-opus-4-5" }),
    /scegli una subscription collegata per questo modello/,
  );
});

test("Codex Responses bridge normalizes empty tool arguments and input_image tool outputs", () => {
  const { chat } = responsesRequestToChatBody({
    model: "gpt-custom",
    input: [
      { type: "function_call", call_id: "c1", namespace: "mcp__cora", name: "screenshot", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: [{ type: "input_text", text: "Captured" }, { type: "input_image", image_url: "data:image/png;base64,AAAA" }] },
    ],
  });
  const toolMsg = chat.messages.find((m) => m.role === "tool");
  assert.equal(toolMsg.content, "Captured\n[image]");

  let sse = "";
  const fakeRes = {
    writeHead() {},
    write(chunk) { sse += chunk; },
    end() {},
  };
  writeResponsesSseFromChat(fakeRes, {
    model: "gpt-custom",
    choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call_empty", type: "function", function: { name: "mcp__cora__ping", arguments: "" } }] } }],
  }, "gpt-custom", new Map([["mcp__cora__ping", { namespace: "mcp__cora", name: "ping" }]]));
  assert.match(sse, /"arguments":"\{\}"/);
});
