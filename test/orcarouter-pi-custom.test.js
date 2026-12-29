import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { piFiles } from "../src/cli.js";
import { parseModelRoute } from "../src/llm-telemetry.js";
import { startCora } from "../src/main.js";
import { fakeDocker, tempHome } from "./helpers.js";
import { panelHarness } from "./panel.js";

function all(root, match) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (match(node)) out.push(node);
    for (const child of node.children || []) walk(child);
  };
  walk(root);
  return out;
}

const text = (node) => (typeof node === "string" ? node : node?.textContent || "");

function fakePiBinary(dir, logFile) {
  const bin = join(dir, "fake-pi");
  writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const agentDir = process.env.PI_CODING_AGENT_DIR || "";
const modelsJson = agentDir ? JSON.parse(fs.readFileSync(path.join(agentDir, "models.json"), "utf8")) : null;
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  args,
  keyPresent: Boolean(process.env.CORA_PI_KEY),
  keyValue: process.env.CORA_PI_KEY || "",
  modelsJson,
}) + "\\n");
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (const line of buf.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "prompt") {
      process.stdout.write(JSON.stringify({ type: "response", command: "prompt", success: true }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_start", message: { role: "assistant" } }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "PI-ORCA-OK" }],
          usage: { input: 20, output: 4 },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
      process.exit(0);
    }
  }
});
`);
  chmodSync(bin, 0o755);
  return bin;
}

function fakeOrcaServer({ validKeys = ["sk-orca-valid"] } = {}) {
  const state = { validKeys: new Set(validKeys), chatRequests: [], modelRequests: [] };
  const publicModels = [
    {
      id: "deepseek/deepseek-v4.1-flash-1214",
      supported_endpoint_types: ["openai"],
      context_length: 1048576,
      architecture: { input_modalities: ["text", "image"] },
      supported_parameters: ["reasoning", "reasoning_effort", "tools"],
    },
  ];
  const privateModels = [
    ...publicModels,
    {
      id: "orca/orcacyber-flash-1214",
      supported_endpoint_types: ["openai", "anthropic"],
      context_length: 1048576,
      architecture: { input_modalities: ["text", "image"] },
      supported_parameters: ["reasoning", "reasoning_effort", "tools"],
    },
  ];
  const server = createServer((req, res) => {
    const auth = String(req.headers.authorization || "");
    const token = auth.replace(/^Bearer\s+/i, "");
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      if (req.url === "/v1/models" && req.method === "GET") {
        state.modelRequests.push({ hasAuth: Boolean(auth), token });
        if (auth && !state.validKeys.has(token)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: auth ? privateModels : publicModels }));
        return;
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        if (!state.validKeys.has(token)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
          return;
        }
        const body = JSON.parse(raw || "{}");
        state.chatRequests.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "cmpl-orca-test",
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: `ECHO:${body.model}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
        }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  return {
    state,
    start: async () => {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${server.address().port}/v1`;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("piFiles and telemetry support pi/orcarouter/<vendor>/<model> with full context and vision", () => {
  const files = piFiles({
    backend: "orcarouter",
    model: "orca/orcacyber-flash-1214",
    orcaUrl: "https://api.orcarouter.ai/v1/",
    vision: true,
    contextWindow: 1048576,
    tools: false,
  });
  const provider = files["models.json"].providers["cora-orcarouter"];
  assert.ok(provider, "cora-orcarouter provider written to models.json");
  assert.equal(provider.baseUrl, "https://api.orcarouter.ai/v1");
  assert.equal(provider.api, "openai-completions");
  assert.equal(provider.apiKey, "${CORA_PI_KEY}");
  assert.deepEqual(provider.models, [{
    id: "orca/orcacyber-flash-1214",
    name: "orca/orcacyber-flash-1214",
    input: ["text", "image"],
    reasoning: true,
    contextWindow: 1048576,
    maxTokens: 32768,
  }]);
  assert.deepEqual(parseModelRoute("pi/orcarouter/orca/orcacyber-flash-1214"), {
    harness: "pi",
    provider: "orcarouter",
    endpointId: "",
    endpointName: "",
    upstreamModel: "orca/orcacyber-flash-1214",
  });
  assert.deepEqual(parseModelRoute("orcarouter/orca/orcacyber-flash-1214"), {
    harness: "orcarouter",
    provider: "orcarouter",
    endpointId: "",
    endpointName: "",
    upstreamModel: "orca/orcacyber-flash-1214",
  });
});

test("OrcaRouter invalid key surfaces error while falling back to public catalog, validates PUT key, and runs custom models on Cora and Pi", async (t) => {
  const home = tempHome();
  const piLog = join(home, "pi-calls.ndjson");
  const piBin = fakePiBinary(home, piLog);
  const orca = fakeOrcaServer({ validKeys: ["sk-orca-good"] });
  const orcaUrl = await orca.start();
  t.after(() => orca.close());

  const stored = new Map();
  const app = startCora({
    home,
    host: "127.0.0.1",
    port: 0,
    insecureCookies: true,
    adminPassword: "fixture-password",
    sessionKey: "fixture-session",
    discordToken: "",
    telegramToken: "",
    ollamaKey: "",
    orcaUrl,
    orcaKey: "sk-orca-expired",
    cloudUrl: "",
    cloudKey: "",
    cloudSpace: "",
    piBin,
    claudeBin: "/missing/claude",
    codexBin: "/missing/codex",
    grokBin: "/missing/grok",
    museBin: "/missing/muse",
    geminiBin: "/missing/agy",
    kimiBin: "/missing/kimi",
    qwenBin: "/missing/qwen",
    mistralBin: "/missing/vibe",
    hermesBin: "/missing/hermes",
    deepseekBin: "/missing/dsh",
    docker: fakeDocker().path,
    startBoxes: false,
    schedulerTickMs: 3600000,
    ownerInstructions: "/missing/instructions",
    sshAuthorizedKeys: "/missing/keys",
    storeSecret: async (name, value) => stored.set(name, value),
  });
  await app.ready;
  t.after(() => app.stop());

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Cora": "1" },
    body: JSON.stringify({ password: "fixture-password" }),
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const req = async (path, { method = "GET", body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };

  // 1. Expired key surfaces routerErrors.orcarouter AND falls back to public catalog instead of showing only auto.
  const stateBad = await req("/api/state");
  assert.equal(stateBad.status, 200);
  assert.match(stateBad.data.routerErrors?.orcarouter || "", /401.*Invalid API key/i);
  assert.ok(stateBad.data.models.some((m) => m.id === "orcarouter/deepseek/deepseek-v4.1-flash-1214"), "public OrcaRouter models listed despite 401");
  assert.ok(stateBad.data.models.some((m) => m.id === "pi/orcarouter/deepseek/deepseek-v4.1-flash-1214"), "Pi OrcaRouter models listed too");

  // 2. Saving a bad key via PUT /api/providers/orcarouter/key is rejected with 400 and never touches hush.
  const badSave = await req("/api/providers/orcarouter/key", { method: "PUT", body: { key: "sk-orca-wrong" } });
  assert.equal(badSave.status, 400);
  assert.match(badSave.data.error, /OrcaRouter non accetta questa chiave.*401/i);
  assert.equal(stored.has("CORA_ORCAROUTER_API_KEY"), false);

  // 3. Saving a valid key clears routerErrors and exposes private gated models like orca/orcacyber-flash-1214.
  const goodSave = await req("/api/providers/orcarouter/key", { method: "PUT", body: { key: "sk-orca-good" } });
  assert.equal(goodSave.status, 200);
  assert.equal(stored.get("CORA_ORCAROUTER_API_KEY"), "sk-orca-good");

  const refreshed = await req("/api/models/refresh", { method: "POST", body: { harness: "pi", place: "orcarouter" } });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.data.routerErrors?.orcarouter, undefined);
  const coraCyber = refreshed.data.models.find((m) => m.id === "orcarouter/orca/orcacyber-flash-1214");
  const piCyber = refreshed.data.models.find((m) => m.id === "pi/orcarouter/orca/orcacyber-flash-1214");
  assert.ok(coraCyber, "Cora harness lists orcarouter/orca/orcacyber-flash-1214");
  assert.equal(coraCyber.vision, true);
  assert.equal(coraCyber.context, 1048576);
  assert.deepEqual(coraCyber.efforts, ["low", "medium", "high"]);
  assert.ok(piCyber, "Pi harness lists pi/orcarouter/orca/orcacyber-flash-1214");
  assert.equal(piCyber.backend, "orcarouter");
  assert.equal(piCyber.vision, true);
  assert.equal(piCyber.context, 1048576);
  assert.deepEqual(piCyber.efforts, ["low", "medium", "high"]);

  // 4. Custom model IDs (not in catalog) can be saved on agents and executed on both Cora harness and Pi harness.
  const created = await req("/api/agents", {
    method: "POST",
    body: { name: "CyberTester", model: "orcarouter/orca/orcacyber-custom-preview", tools: false },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.model, "orcarouter/orca/orcacyber-custom-preview");

  const chatRes = await app.llm.chat({
    model: "orcarouter/orca/orcacyber-custom-preview",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
  });
  assert.equal(chatRes.text, "ECHO:orca/orcacyber-custom-preview");
  assert.equal(orca.state.chatRequests.at(-1).model, "orca/orcacyber-custom-preview");

  const updated = await req(`/api/agents/${created.data.id}`, {
    method: "PUT",
    body: { model: "pi/orcarouter/orca/orcacyber-flash-1214" },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.model, "pi/orcarouter/orca/orcacyber-flash-1214");

  const piRes = await app.llm.runAgent({
    model: "pi/orcarouter/orca/orcacyber-flash-1214",
    system: "Test system",
    prompt: "Say hello",
    tools: [],
    execute: async () => "",
    timeoutMs: 10000,
    vision: true,
  });
  assert.equal(piRes.text, "PI-ORCA-OK");
  const piRecord = JSON.parse(readFileSync(piLog, "utf8").trim().split("\n").at(-1));
  assert.equal(piRecord.keyValue, "sk-orca-good");
  const providerFlag = piRecord.args.indexOf("--provider");
  const modelFlag = piRecord.args.indexOf("--model");
  assert.equal(piRecord.args[providerFlag + 1], "cora-orcarouter");
  assert.equal(piRecord.args[modelFlag + 1], "orca/orcacyber-flash-1214");
  assert.equal(piRecord.modelsJson.providers["cora-orcarouter"].baseUrl, orcaUrl);
  assert.equal(piRecord.modelsJson.providers["cora-orcarouter"].models[0].contextWindow, 1048576);
});

test("modelChain auto-qualifies bare OrcaRouter custom model slugs on Cora and Pi, handles Enter, and surfaces invalid-key notice", () => {
  const panel = panelHarness({ fetch: async () => new Response("{}") });
  panel.run(`S.data = ${JSON.stringify({
    currentUser: { id: "owner", role: "owner" },
    settings: { defaultModel: "orcarouter/orcarouter/auto" },
    providers: { orcarouter: true, pi: true, ollama: true, ollamaLocal: false, deepseek: true },
    keys: { orcarouter: true },
    routerErrors: {},
    subscriptions: [],
    credentials: [],
    customEndpoints: [],
    models: [
      { id: "orcarouter/orcarouter/auto", provider: "orcarouter", label: "orcarouter/auto (sceglie il router)", tools: true },
      { id: "pi/orcarouter/orcarouter/auto", provider: "pi", backend: "orcarouter", via: "OrcaRouter", label: "orcarouter/auto (sceglie il router)", tools: true },
      { id: "pi/deepseek/deepseek-flash", provider: "pi", backend: "deepseek", via: "DeepSeek", label: "DeepSeek V4.1 Flash", tools: true },
    ],
  })};`);

  const chain = panel.run(`modelChain({ id: "ag_1", model: "orcarouter/orcarouter/auto", fallbacks: [] })`);
  chain.open();

  const select = (label) => all(chain.node, (n) => n.tagName === "select" && n.getAttribute("aria-label") === label)[0];
  const customInput = () => all(chain.node, (n) => n.tagName === "details" && n.className.includes("chain-custom")).flatMap((d) => all(d, (n) => n.tagName === "input" && n.getAttribute("type") === "text"))[0];

  // Typing bare "orca/orcacyber-flash-1214" on Cora → OrcaRouter qualifies to "orcarouter/orca/orcacyber-flash-1214" on Enter.
  const input1 = customInput();
  input1.value = "orca/orcacyber-flash-1214";
  let defaultPrevented = false;
  input1.dispatch("keydown", { key: "Enter", preventDefault: () => { defaultPrevented = true; } });
  assert.equal(defaultPrevented, true, "Enter prevents premature form submission");
  assert.equal(chain.primary().model, "orcarouter/orca/orcacyber-flash-1214");
  assert.equal(select("Dove gira il modello principale").value, "orcarouter");
  assert.equal(
    select("Modello principale").querySelectorAll("option").find((o) => o.value === "orcarouter/orca/orcacyber-flash-1214")?.textContent,
    "orca/orcacyber-flash-1214 (personalizzato)",
  );

  // Typing a vendor prefix that matches another Cora harness (e.g. "deepseek/deepseek-v4.1-flash-1214") stays on OrcaRouter.
  const input2 = customInput();
  input2.value = "deepseek/deepseek-v4.1-flash-1214";
  input2.dispatch("keydown", { key: "Enter", preventDefault: () => {} });
  assert.equal(chain.primary().model, "orcarouter/deepseek/deepseek-v4.1-flash-1214");

  // Switch harness to Pi: OrcaRouter appears under Dove gira, has no Account step, and qualifies custom slug to pi/orcarouter/...
  const piChip = all(chain.node, (n) => n.tagName === "button" && n.className?.includes("chain-harness") && text(n).includes("Pi"))[0];
  assert.ok(piChip, "Pi harness chip present");
  piChip.dispatch("click");
  const piPlaces = select("Dove gira il modello principale").querySelectorAll("option").map((o) => o.value);
  assert.ok(piPlaces.includes("orcarouter"), "Pi Dove gira includes orcarouter");

  const placeSel = select("Dove gira il modello principale");
  placeSel.value = "orcarouter";
  placeSel.dispatch("change");
  assert.equal(chain.primary().model, "pi/orcarouter/orcarouter/auto");
  assert.deepEqual(
    all(chain.node, (n) => n.className === "chain-step").map((s) => text(s.querySelector(".label"))),
    ["1 · Harness", "2 · Dove gira", "3 · Modello"],
  );

  const piInput = customInput();
  piInput.value = "orca/orcacyber-flash-1214";
  piInput.dispatch("keydown", { key: "Enter", preventDefault: () => {} });
  assert.equal(chain.primary().model, "pi/orcarouter/orca/orcacyber-flash-1214");
  assert.equal(select("Dove gira il modello principale").value, "orcarouter");
  assert.equal(
    select("Modello principale").querySelectorAll("option").find((o) => o.value === "pi/orcarouter/orca/orcacyber-flash-1214")?.textContent,
    "orca/orcacyber-flash-1214 (personalizzato)",
  );
  assert.match(text(chain.node.querySelector(".chain-head")), /orca\/orcacyber-flash-1214.*Pi · OrcaRouter/);

  // Invalid OrcaRouter key surfaces a warning banner inside Modello and switches keyState to warn.
  panel.run(`S.data.routerErrors = { orcarouter: "Chiave OrcaRouter non valida (401: Invalid API key)" };`);
  assert.deepEqual(Array.from(panel.run(`keyState("orcarouter")`)), ["warn", "Chiave non valida"]);
  const chainErr = panel.run(`modelChain({ id: "ag_2", model: "pi/orcarouter/orcarouter/auto", fallbacks: [] })`);
  chainErr.open();
  const notices = all(chainErr.node, (n) => String(n.className || "").includes("notice warn")).map(text);
  assert.ok(notices.some((line) => line.includes("401: Invalid API key")), "OrcaRouter key error notice rendered in model step");
});
