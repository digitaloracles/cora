import assert from "node:assert/strict";
import http from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Credentials } from "../src/credentials.js";
import { hermesKeyBackend, hermesRemoteModel, modelKeyBackend } from "../src/hermes-keys.js";
import { LLM, martllmChatModels } from "../src/llm.js";
import { startCora } from "../src/main.js";
import { Store } from "../src/store.js";
import { fakeCli, fakeDocker, tempHome } from "./helpers.js";
import { panelHarness } from "./panel.js";

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const CATALOG = [
  { id: "deepseek/deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", type: "chat", available: true, supports_tools: true, supports_vision: true, supports_reasoning: true, context_length: 1000000, endpoints: ["/v1/chat/completions", "/v1/messages"] },
  { id: "qwen/qwen3-coder", display_name: "Qwen3 Coder", type: "chat", available: true, supports_tools: true, supports_vision: false, supports_reasoning: false, context_length: 262144, endpoints: ["/v1/chat/completions"] },
  { id: "vendor/no-tools", display_name: "No Tools", type: "chat", available: true, supports_tools: false, context_length: 128000 },
  { id: "vendor/sold-out", display_name: "Sold Out", type: "chat", available: false, supports_tools: true, context_length: 128000 },
  { id: "qwen/qwen3-32b", display_name: "Qwen3 32B", type: "chat", available: true, supports_tools: true, context_length: 32000 },
  { id: "vendor/images", display_name: "Images", type: "image", available: true, supports_tools: true },
];

/** A stand-in MartLLM: the catalog is public, as on api.martllm.com; the balance refuses a wrong key. */
async function martllmApi() {
  const seen = [];
  const good = ["Bearer ull_good-MINE", "Bearer ull_space-SPACE", "Bearer ull_new-space-NEWS"];
  const server = await listen((req, res) => {
    const auth = String(req.headers.authorization || "");
    seen.push({ path: req.url, method: req.method, keyed: Boolean(auth) });
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: CATALOG }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/balance") {
      const ok = good.includes(auth);
      res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
      res.end(JSON.stringify(ok ? { object: "balance", balance_usd: 19.5 } : { error: { type: "authentication_error" } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    seen,
    ends: { martllm: { baseUrl: `${url}/v1`, modelsUrl: `${url}/v1/models`, authUrl: `${url}/v1/balance`, authMethod: "GET" } },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("a MartLLM id is a Hermes keyed end, keeps its vendor, and is not one of Pi's", () => {
  assert.equal(hermesKeyBackend("hermes/martllm/deepseek/deepseek-v4.1-flash"), "martllm");
  assert.equal(hermesRemoteModel("hermes/martllm/deepseek/deepseek-v4.1-flash"), "deepseek/deepseek-v4.1-flash");
  assert.equal(modelKeyBackend("hermes/martllm/qwen/qwen3-coder"), "martllm");
  assert.equal(hermesKeyBackend("pi/martllm/deepseek/deepseek-v4.1-flash"), "", "Pi does not run on MartLLM");
  assert.equal(hermesKeyBackend("pi/deepseek/deepseek-flash"), "deepseek");
});

test("MartLLM's catalog keeps the chat models with tools, and marks the ones not on sale", () => {
  const models = martllmChatModels({ data: CATALOG });
  assert.deepEqual(models.map((model) => model.name), ["deepseek/deepseek-v4.1-flash", "qwen/qwen3-coder", "vendor/sold-out", "qwen/qwen3-32b"]);
  const flash = models.find((model) => model.name === "deepseek/deepseek-v4.1-flash");
  assert.deepEqual([flash.label, flash.vision, flash.reasoning, flash.context, flash.tools], ["DeepSeek V4.1 Flash", true, true, 1000000, true]);
  assert.equal(models.find((model) => model.name === "vendor/sold-out").available, false);
  assert.deepEqual(martllmChatModels({}), []);
});

test("Hermes runs MartLLM with the person's key or the space key, and never writes the key down", async (t) => {
  const home = tempHome();
  const store = new Store(home);
  const credentials = new Credentials({ store, key: "fixture-session" });
  const cli = fakeCli();
  cli.set({ reply: "fatto" });
  const api = await martllmApi();
  t.after(() => api.close());
  const llm = new LLM({
    ollamaUrl: "http://127.0.0.1:1", ollamaKey: "", orcaKey: "",
    hermesBin: cli.hermes, hermesHome: join(home, "hermes-home"), hermesBaseUrl: "http://127.0.0.1:1/v1", hermesEnds: api.ends,
    deepseekBin: "/missing/dsh", deepseekKey: "", martllmKey: "ull_space-SPACE",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", grokBin: "/missing/grok", museBin: "/missing/muse", geminiBin: "/missing/agy",
    cliWorkDir: join(home, "work"), bridge: { register() { return null; } },
  });
  llm.credentials = credentials;
  const mine = credentials.create({ provider: "martllm", secret: "ull_person-MINE1", label: "Mia MartLLM", connectedBy: { id: "local-owner", name: "Owner" } });

  const run = async (model, credentialId) => {
    const before = cli.calls().length;
    await llm.runAgent({ model, credentialId, system: "sistema", prompt: "domanda", tools: [], execute: async () => "", timeoutMs: 10000 });
    return cli.calls()[before];
  };
  const own = await run("hermes/martllm/deepseek/deepseek-v4.1-flash", mine.id);
  assert.equal(own.endpointKeyLast4, "INE1");
  assert.match(own.hermesConfig, new RegExp(`base_url: "${api.url.replace(/[.]/g, "\\.")}/v1"`));
  assert.equal(own.argv[own.argv.indexOf("-m") + 1], "deepseek/deepseek-v4.1-flash", "the vendor stays in the name MartLLM is asked for");
  assert.match(own.hermesConfig, /api_key: "\$\{CORA_ENDPOINT_KEY\}"/);
  assert.equal(own.hermesConfig.includes("MINE1"), false);

  const space = await run("hermes/martllm/qwen/qwen3-coder", "");
  assert.equal(space.endpointKeyLast4, "PACE");
  assert.equal(space.argv[space.argv.indexOf("-m") + 1], "qwen/qwen3-coder");
  assert.equal(space.hermesConfig.includes("SPACE"), false);

  llm.martllmKey = "";
  await assert.rejects(() => run("hermes/martllm/qwen/qwen3-coder", ""), /manca la chiave MartLLM dello space/);
  llm.martllmKey = "ull_space-SPACE";

  assert.throws(() => store.createAgent({ name: "Bad", model: "hermes/martllm/qwen/qwen3-coder", credentialId: credentials.create({ provider: "ollama", secret: "sk-ollama", connectedBy: { id: "local-owner", name: "Owner" } }).id }), /incompatibile/);
  const agent = store.createAgent({ name: "Nico", model: "hermes/martllm/qwen/qwen3-coder", credentialId: mine.id });
  assert.equal(agent.credentialId, mine.id);

  llm.cache = { at: 0, models: [] };
  const models = await llm.listModels({ fresh: true });
  const listed = models.filter((model) => model.backend === "martllm");
  assert.deepEqual(listed.map((model) => model.id).sort(), ["hermes/martllm/deepseek/deepseek-v4.1-flash", "hermes/martllm/qwen/qwen3-32b", "hermes/martllm/qwen/qwen3-coder", "hermes/martllm/vendor/sold-out"]);
  const flash = listed.find((model) => model.id === "hermes/martllm/deepseek/deepseek-v4.1-flash");
  assert.deepEqual([flash.via, flash.vision, flash.tools, flash.usable], ["MartLLM", true, true, undefined]);
  assert.ok(flash.efforts?.length, "a model that reasons gets levels");
  assert.deepEqual(listed.find((model) => model.id === "hermes/martllm/qwen/qwen3-coder").efforts, [], "one that does not, none");
  assert.equal(listed.find((model) => model.id === "hermes/martllm/vendor/sold-out").usable, false);
  assert.match(listed.find((model) => model.id === "hermes/martllm/qwen/qwen3-32b").reason, /64K/);
  assert.equal(await llm.contextLength("hermes/martllm/qwen/qwen3-coder"), 262144, "the catalog says how much a model holds");

  // On a person's key only, the public catalog still says what the model can do.
  llm.martllmKey = "";
  llm.cache = { at: 0, models: [] };
  const caps = await llm.capabilities("hermes/martllm/qwen/qwen3-coder");
  assert.deepEqual([caps.vision, caps.tools], [false, true]);
  assert.equal((await llm.listModels({ fresh: true })).some((model) => model.backend === "martllm"), false, "no space key, no MartLLM rows in the space list");
});

test("the panel API checks a MartLLM key before keeping it, for the space and for a person", async (t) => {
  const api = await martllmApi();
  t.after(() => api.close());
  const home = tempHome();
  const cli = fakeCli();
  const vault = {};
  const app = startCora({
    home, host: "127.0.0.1", port: 0, insecureCookies: true,
    adminPassword: "fixture-password", sessionKey: "fixture-session",
    discordToken: "", telegramToken: "", ollamaUrl: "http://127.0.0.1:1", ollamaKey: "", orcaKey: "",
    deepseekKey: "", deepseekBin: "/missing/dsh", martllmKey: "",
    hermesBin: cli.hermes, hermesHome: join(home, "hermes-home"), hermesBaseUrl: "http://127.0.0.1:1/v1", hermesEnds: api.ends,
    storeSecret: async (name, value) => { vault[name] = value; },
    cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", grokBin: "/missing/grok", museBin: "/missing/muse", geminiBin: "/missing/agy",
    botTokenFor: () => "", docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000,
    ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(() => app.stop());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ password: "fixture-password" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const request = async (path, { method = "GET", body } = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };

  let state = (await request("/api/state")).data;
  assert.equal(state.keys.martllm, false);
  assert.equal((await request("/api/hermes/models?backend=martllm")).status, 409, "no space key yet");
  const noKey = await request("/api/agents", { method: "POST", body: { name: "Senza", model: "hermes/martllm/qwen/qwen3-coder", tools: false } });
  assert.equal(noKey.status, 400, "no key of any kind: the agent cannot be put on MartLLM");

  const refused = await request("/api/providers/martllm/key", { method: "PUT", body: { key: "ull_wrong" } });
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /MartLLM non accetta questa chiave/);
  assert.deepEqual(vault, {}, "a key MartLLM refuses never reaches hush");
  const saved = await request("/api/providers/martllm/key", { method: "PUT", body: { key: "ull_new-space-NEWS" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(vault.CORA_MARTLLM_API_KEY, "ull_new-space-NEWS");
  assert.equal(JSON.stringify(saved.data).includes("ull_new"), false);
  assert.equal(app.llm.martllmKey, "ull_new-space-NEWS");

  state = (await request("/api/state")).data;
  assert.equal(state.keys.martllm, true);
  assert.ok(state.models.some((model) => model.id === "hermes/martllm/deepseek/deepseek-v4.1-flash" && model.backend === "martllm"));
  assert.equal(JSON.stringify(state).includes("ull_new-space"), false);
  const spaceModels = await request("/api/hermes/models?backend=martllm");
  assert.equal(spaceModels.status, 200);
  assert.ok(spaceModels.data.models.some((model) => model.name === "qwen/qwen3-coder"));
  assert.equal(spaceModels.data.models.some((model) => model.name === "vendor/no-tools"), false, "models without tools are not offered");

  const wrong = await request("/api/credentials", { method: "POST", body: { provider: "martllm", secret: "ull_nope", label: "No" } });
  assert.equal(wrong.status, 400);
  const mine = await request("/api/credentials", { method: "POST", body: { provider: "martllm", secret: "ull_good-MINE", label: "Mia MartLLM" } });
  assert.equal(mine.status, 201, JSON.stringify(mine.data));
  assert.equal(mine.data.provider, "martllm");
  assert.equal(mine.data.last4, "MINE");
  assert.equal(JSON.stringify(mine.data).includes("ull_good"), false);
  assert.ok(mine.data.models.some((model) => model.name === "deepseek/deepseek-v4.1-flash"));

  const agent = await request("/api/agents", { method: "POST", body: { name: "Marta", model: "hermes/martllm/deepseek/deepseek-v4.1-flash", credentialId: mine.data.id, tools: false } });
  assert.equal(agent.status, 201, JSON.stringify(agent.data));
  assert.equal(agent.data.credential.provider, "martllm");
  const onSpace = await request(`/api/agents/${agent.data.id}`, { method: "PUT", body: { credentialId: "" } });
  assert.equal(onSpace.status, 200);
  assert.equal(onSpace.data.credentialId, "");
  assert.ok(api.seen.some((item) => item.path === "/v1/balance" && item.keyed), "the key is checked on the balance, not on the public catalog");
});

test("the Brain offers MartLLM beside the other Hermes ends, with its key choice and the vendor in the names", async () => {
  const calls = [];
  const panel = panelHarness({ fetch: async (path, options = {}) => {
    calls.push([options.method || "GET", path]);
    if (String(path).includes("/api/hermes/models") || String(path).includes("/models")) {
      return { ok: true, status: 200, json: async () => ({ models: [
        { name: "deepseek/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", tools: true, vision: true, available: true },
        { name: "vendor/sold-out", label: "Sold Out", tools: true, available: false },
      ] }) };
    }
    if (path === "/api/hardware") return { ok: true, status: 200, json: async () => ({ hosts: [], gpus: [] }) };
    return { ok: true, status: 200, json: async () => ({}) };
  } });
  panel.run(`S.data = {
    settings: { defaultModel: "hermes/qwen3:14b" },
    currentUser: { id: "local-owner", name: "Owner", role: "owner" },
    providers: { hermes: true, ollama: true, deepseek: false },
    keys: { ollama: true, deepseek: false, martllm: true },
    credentials: [{ id: "key_cccccccccccc", provider: "martllm", label: "Mia MartLLM", last4: "MINE", connectedBy: { id: "local-owner", name: "Owner" } }],
    models: [{ id: "hermes/qwen3:14b", provider: "hermes", label: "qwen3:14b", local: true, tools: true }],
    ollamaCloud: { signedIn: false },
    agents: [],
    subscriptions: [],
  }`);
  panel.run(`window.__brain = brainPanel({ id: "ag_1", name: "Nico", model: "hermes/qwen3:14b", credentialId: "", subscriptionId: "", tools: true })`);
  panel.run(`document.getElementById("app").append(window.__brain.node)`);
  const ends = () => panel.app.querySelectorAll(".hermes-end").map((button) => button.textContent);
  assert.deepEqual(ends(), ["Su questa macchina", "Ollama Cloud", "DeepSeek", "MartLLM", "Mistral"]);

  panel.app.querySelectorAll(".hermes-end").find((button) => button.textContent === "MartLLM").click();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(calls.some(([, path]) => path === "/api/credentials/key_cccccccccccc/models"), "the person's MartLLM key lists its models");
  const keys = panel.app.querySelectorAll(".hermes-key").map((button) => button.textContent);
  assert.ok(keys.some((text) => text.includes("Chiave dello space") && text.includes("pronta")));
  assert.ok(keys.some((text) => text.includes("Mia MartLLM") && text.includes("MINE")));
  const rows = () => panel.app.querySelectorAll(".model-row");
  const flash = rows().find((row) => row.textContent.includes("DeepSeek V4.1 Flash"));
  assert.ok(flash.textContent.includes("MartLLM"), "the row says where it runs");
  const soldOut = rows().find((row) => row.textContent.includes("Sold Out"));
  assert.ok("disabled" in soldOut.attributes, "a model not on sale cannot be picked");
  flash.click();
  assert.equal(panel.run("window.__brain.model()"), "hermes/martllm/deepseek/deepseek-v4.1-flash");
  assert.equal(panel.run("window.__brain.credentialId()"), "key_cccccccccccc");
  assert.equal(panel.run("window.__brain.validate()"), true);

  const typed = panel.app.querySelectorAll("input").find((input) => (input.className || "").includes("hermes-model-name"));
  typed.value = "qwen/qwen3-coder";
  panel.app.querySelectorAll("button").find((button) => button.textContent.includes("Usa questo nome")).click();
  assert.equal(panel.run("window.__brain.model()"), "hermes/martllm/qwen/qwen3-coder", "a MartLLM name keeps its vendor");
});
