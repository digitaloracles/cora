import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DSH_OFF, DSH_ROUTES, dshPatch, runDeepSeek, startDshRouteProxy, stripReasoningDetails } from "../src/cli.js";
import { dshPlace, modelKeyBackend } from "../src/hermes-keys.js";
import { Credentials } from "../src/credentials.js";
import { LLM } from "../src/llm.js";
import { startCora } from "../src/main.js";
import { Store } from "../src/store.js";
import { GUILD, MAIN_TOKEN, OWNER, fakeCli, fakeDiscord, fakeDocker, fakeOllama, tempHome, waitFor } from "./helpers.js";

/** DeepSeek's model list, the one call that tells a good key from a wrong one. */
async function fakeDeepSeek(...keys) {
  const allowed = new Set(keys.map((key) => `Bearer ${key}`));
  const server = http.createServer((req, res) => {
    const ok = allowed.has(req.headers.authorization);
    res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
    res.end(JSON.stringify(ok ? { object: "list", data: [{ id: "deepseek-v4-flash", object: "model" }] } : { error: { message: "Authentication Fails" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("an agent on DeepSeek Harness runs on the instance's own DeepSeek key, with Cora's tools and none of dsh's", async (t) => {
  const deepseek = await fakeDeepSeek("ds-fixture-key");
  const discord = await fakeDiscord();
  const ollama = await fakeOllama(async (body) => {
    const system = String(body.messages[0]?.content || "");
    if (/^Scrivi la condizione di completamento/.test(system)) return { content: "NESSUNO" };
    if (/^Giudichi se un compito è finito/.test(system)) return { content: JSON.stringify({ met: true, reason: "" }) };
    return { content: "PASS" };
  });
  const cli = fakeCli();
  cli.set({ reply: "Me lo segno.", tool: "remember", args: { fact: "Sam beve il caffè amaro" }, thinking: "Lo salvo in memoria.",
    dshUsages: [{ inputTokens: 90, cacheReadTokens: 900, outputTokens: 11, totalTokens: 1001 }, { inputTokens: 10, cacheReadTokens: 1000, outputTokens: 9, totalTokens: 1019 }] });
  const home = tempHome();
  const seed = new Store(home);
  seed.updateSettings({ guildIds: [GUILD], ownerIds: [OWNER] });
  seed.close();
  const vault = {};
  const app = startCora({ home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-deepseek",
    discordToken: MAIN_TOKEN, discordApi: discord.url, ollamaUrl: ollama.url, ollamaKey: "test-ollama-key", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse", botTokenFor: () => "",
    deepseekBin: cli.dsh, deepseekKey: "", deepseekApi: deepseek.url, storeSecret: async (name, value) => { vault[name] = value; },
    docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(async () => {
    await app.stop();
    await Promise.all([discord.close(), ollama.close(), deepseek.close()]);
  });
  await waitFor(() => app.discord.state === "ready", { what: "gateway ready" });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ password: "fixture-password" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const call = async (path, { method = "GET", body } = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };

  // dsh is on the machine: the harness is there and lists what it runs. The key is the agent's choice.
  let state = (await call("/api/state")).data;
  assert.deepEqual([state.providers.deepseek, state.providers.deepseekInstalled, state.keys.deepseek], [true, true, false]);
  assert.ok(state.models.some((model) => model.id === "deepseek/deepseek-flash"));
  // No key at all, neither the space's nor a person's: an agent cannot be put on it.
  const noKey = await call("/api/agents", { method: "POST", body: { name: "Senza chiave", model: "deepseek/deepseek-flash", chattiness: 0, tools: false } });
  assert.equal(noKey.status, 400);
  assert.match(noKey.data.error, /chiave/);
  assert.equal((await call("/api/providers/deepseek/key", { method: "PUT", body: { key: "not-the-key" } })).status, 400);
  assert.deepEqual(vault, {}, "a key DeepSeek refuses never reaches hush");
  assert.equal((await call("/api/providers/deepseek/key", { method: "PUT", body: { key: "ds-fixture-key" } })).status, 200);
  assert.equal(vault.CORA_DEEPSEEK_API_KEY, "ds-fixture-key", "its own key, not the machine's DEEPSEEK_API_KEY");
  state = (await call("/api/state")).data;
  assert.equal(state.providers.deepseek, true);
  assert.deepEqual(state.models.filter((model) => dshPlace(model.id) === "deepseek").map((model) => model.id), ["deepseek/deepseek-flash", "deepseek/deepseek-v4-pro"], "DeepSeek's own two, on DeepSeek's API");

  const dee = (await call("/api/agents", { method: "POST", body: { name: "Dee", model: "deepseek/deepseek-flash", effort: "high", chattiness: 0, tools: false } })).data;
  assert.equal(dee.model, "deepseek/deepseek-flash");
  discord.say({ content: "@Dee, ricordati che bevo il caffè amaro" });
  const post = await waitFor(() => discord.state.webhookPosts.find((item) => item.username === "Dee"), { what: "Dee's answer" });
  assert.match(post.content, /^Me lo segno\. \[/, "the answer comes from dsh's final event, after the tool ran");
  assert.ok(app.store.memories(dee.id).some((memory) => /caffè amaro/.test(memory.text)), "remember ran through Cora's bridge");
  const trace = (await call(`/api/agents/${dee.id}/traces`)).data[0];
  assert.equal(trace.tokensIn, 2000, "cached input is included exactly once, alongside uncached input");
  assert.equal(trace.tokensOut, 20);
  assert.equal(trace.meter.modelSteps, 2, "one Cora execution contains two native model steps");
  const thoughts = (await call(`/api/traces/${trace.id}`)).data.steps.filter((step) => step.type === "thinking");
  assert.deepEqual(thoughts, [thoughts[0]], "an empty thinking block after a tool is no thought, not a hidden one");
  assert.equal(thoughts[0].text, "Lo salvo in memoria.");
  assert.equal(trace.meter.costs[0].estimated, true);
  assert.ok(trace.meter.costs[0].amount > 0);

  const run = cli.calls().find((item) => item.flavor === "dsh");
  const patch = run.argv[run.argv.indexOf("--patch") + 1];
  assert.deepEqual(run.argv.filter((arg) => arg !== patch), ["--profile", "headless", "--patch", "--json", "-"]);
  assert.ok(!existsSync(patch), "the overlay is gone after the run");
  assert.deepEqual([run.env.DEEPSEEK_API_KEY, run.env.DSH_TELEMETRY_MODE], ["set", "DISABLED"]);
  assert.equal(run.providerKeyLast4, "-key", "with no personal key the agent runs on the space key");
  assert.match(run.env.DSH_HOME, /dsh-home$/);
  assert.ok(run.tools.includes("remember"));
  assert.match(run.stdin, /^<istruzioni_di_sistema>\nSei Dee\./);
  assert.match(run.dshPatch, /model: "deepseek-flash"\n    reasoningEffort: high/, "the level DeepSeek calls high, as the agent chose it");
  assert.match(run.dshPatch, /serverName: cora/);
  for (const row of ["tool-bash", "tool-fs", "tool-web", "agent-instructions", "skill-filesystem", "session-persistence-jsonl"]) assert.match(run.dshPatch, new RegExp(`- id: ${row}\\n  disabled: true`));
  assert.equal(run.secretEnv.length, 0);
});

test("an agent on DeepSeek Harness runs on the person's own DeepSeek key, with no space key at all", async (t) => {
  const deepseek = await fakeDeepSeek("sk-mine-DEEPSEEK");
  const discord = await fakeDiscord();
  const ollama = await fakeOllama(async () => ({ content: "PASS" }));
  const cli = fakeCli();
  cli.set({ reply: "Ci sono." });
  const home = tempHome();
  const seed = new Store(home);
  seed.updateSettings({ guildIds: [GUILD], ownerIds: [OWNER] });
  seed.close();
  const vault = {};
  const app = startCora({ home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-deepseek-own",
    discordToken: MAIN_TOKEN, discordApi: discord.url, ollamaUrl: ollama.url, ollamaKey: "test-ollama-key", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse", botTokenFor: () => "",
    deepseekBin: cli.dsh, deepseekKey: "", deepseekApi: deepseek.url, hermesEnds: { deepseek: { baseUrl: deepseek.url, modelsUrl: `${deepseek.url}/models` } }, storeSecret: async (name, value) => { vault[name] = value; },
    docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(async () => {
    await app.stop();
    await Promise.all([discord.close(), ollama.close(), deepseek.close()]);
  });
  await waitFor(() => app.discord.state === "ready", { what: "gateway ready" });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ password: "fixture-password" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const call = async (path, { method = "GET", body } = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };

  const state = (await call("/api/state")).data;
  assert.deepEqual([state.providers.deepseek, state.keys.deepseek], [true, false], "the harness is here, the space key is not");
  const wrong = await call("/api/credentials", { method: "POST", body: { provider: "deepseek", secret: "sk-not-mine", label: "Sbagliata" } });
  assert.equal(wrong.status, 400, "DeepSeek refuses a key that is not its own");
  const own = await call("/api/credentials", { method: "POST", body: { provider: "deepseek", secret: "sk-mine-DEEPSEEK", label: "La mia DeepSeek" } });
  assert.equal(own.status, 201, JSON.stringify(own.data));
  assert.equal(own.data.last4, "SEEK");
  assert.equal(JSON.stringify(own.data).includes("sk-mine"), false);

  const withoutKey = await call("/api/agents", { method: "POST", body: { name: "Senza", model: "deepseek/deepseek-flash", chattiness: 0, tools: false } });
  assert.equal(withoutKey.status, 400, "there is no space key to fall back on");
  const dee = await call("/api/agents", { method: "POST", body: { name: "Dee", model: "deepseek/deepseek-flash", credentialId: own.data.id, chattiness: 0, tools: false } });
  assert.equal(dee.status, 201, JSON.stringify(dee.data));
  assert.equal(dee.data.credential.last4, "SEEK");
  assert.equal(JSON.stringify(dee.data).includes("sk-mine"), false);

  discord.say({ content: "@Dee, ci sei?" });
  const post = await waitFor(() => discord.state.webhookPosts.find((item) => item.username === "Dee"), { what: "Dee's answer" });
  assert.equal(post.content, "Ci sono.");
  const run = cli.calls().find((item) => item.flavor === "dsh");
  assert.equal(run.providerKeyLast4, "SEEK", "dsh is handed the person's key");
  assert.equal(app.llm.deepseek.key, "", "the space key is still missing: nothing else could have answered");

  const other = new Credentials({ store: app.store, key: "fixture-deepseek-own" }).create({ provider: "deepseek", secret: "sk-other-PERSON", connectedBy: { id: "ac_other", name: "Other" } });
  const stolen = await call(`/api/agents/${dee.data.id}`, { method: "PUT", body: { credentialId: other.id } });
  assert.equal(stolen.status, 403, "a key of another person is not offered to this agent");
  const cleared = await call(`/api/agents/${dee.data.id}`, { method: "PUT", body: { credentialId: "" } });
  assert.equal(cleared.status, 400, "with no space key an agent cannot be left without one");
  const ollamaOnly = new Credentials({ store: app.store, key: "fixture-deepseek-own" }).create({ provider: "ollama", secret: "sk-ollama-MINE", connectedBy: { id: "local-owner", name: "Owner" } });
  const incompatible = await call(`/api/agents/${dee.data.id}`, { method: "PUT", body: { credentialId: ollamaOnly.id } });
  assert.equal(incompatible.status, 400, "an Ollama key does not open DeepSeek");
});

test("dsh's overlay leaves DeepSeek's effort alone unless asked and carries no tools without a bridge", () => {
  const plain = dshPatch({ model: "deepseek-v4-pro", workDir: "/tmp/w" });
  assert.match(plain, /model: "deepseek-v4-pro"\n- id: system-prompt/);
  assert.doesNotMatch(plain, /reasoningEffort|mcp-client/);
  assert.equal(plain.match(/disabled: true/g).length, DSH_OFF.length);
  assert.match(dshPatch({ model: "deepseek-flash", effort: "low", workDir: "/tmp/w" }), /reasoningEffort: low/);
  assert.match(dshPatch({ model: "deepseek-flash", effort: "max", workDir: "/tmp/w" }), /reasoningEffort: max/);
  assert.match(dshPatch({ model: "deepseek-flash", effort: "off", workDir: "/tmp/w" }), /reasoningEffort: off/);
  assert.doesNotMatch(dshPatch({ model: "deepseek-flash", effort: "medium", workDir: "/tmp/w" }), /reasoningEffort/, "a level DeepSeek does not have is never written as it is");
});

/** An OpenAI-compatible provider's model list, as Hermes and dsh reach it with a key: it answers only the keys it knows. */
async function keyedApi(keys, models) {
  const allowed = new Set(keys.map((key) => `Bearer ${key}`));
  const server = http.createServer((req, res) => {
    const ok = allowed.has(String(req.headers.authorization || "")) && req.url === "/v1/models";
    res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
    res.end(JSON.stringify(ok ? { object: "list", data: models } : { detail: "Unauthorized" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, end: { baseUrl: `${url}/v1`, modelsUrl: `${url}/v1/models` }, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("DeepSeek Harness runs on the providers Hermes reaches with a key: their models, the key of the agent's place, and dsh on a route of its own", async (t) => {
  const mistral = await keyedApi(["sk-mistral-SPACE", "sk-mistral-MINE"], [
    { id: "deepseek-v4-1-flash-1017", name: "deepseek-v4-1-flash-1017", capabilities: { completion_chat: true, function_calling: true, vision: true }, max_context_length: 1048576 },
    { id: "mistral-small-latest", name: "mistral-small-2603", aliases: ["mistral-small-2603"], capabilities: { completion_chat: true, function_calling: true, vision: true }, max_context_length: 262144 },
  ]);
  const discord = await fakeDiscord();
  const ollama = await fakeOllama(async () => ({ content: "PASS" }));
  const cli = fakeCli();
  cli.set({ reply: "Me lo segno.", tool: "remember", args: { fact: "Sam beve il tè verde" } });
  const home = tempHome();
  const seed = new Store(home);
  seed.updateSettings({ guildIds: [GUILD], ownerIds: [OWNER] });
  seed.close();
  const app = startCora({ home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-deepseek-routes",
    discordToken: MAIN_TOKEN, discordApi: discord.url, ollamaUrl: ollama.url, ollamaKey: "test-ollama-key", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse", botTokenFor: () => "",
    deepseekBin: cli.dsh, deepseekKey: "", mistralKey: "sk-mistral-SPACE", martllmKey: "", hermesEnds: { mistral: mistral.end },
    docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(async () => {
    await app.stop();
    await Promise.all([discord.close(), ollama.close(), mistral.close()]);
  });
  await waitFor(() => app.discord.state === "ready", { what: "gateway ready" });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ password: "fixture-password" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const call = async (path, { method = "GET", body } = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };

  // Besides DeepSeek's own two, dsh lists what Hermes reaches with a key: Ollama Cloud's cloud models, by the name
  // ollama.com knows them by (the local Ollama's test-model-big:cloud), and the Mistral key's.
  const state = (await call("/api/state")).data;
  const dsh = state.models.filter((model) => model.provider === "deepseek");
  assert.deepEqual(dsh.map((model) => model.id), ["deepseek/deepseek-flash", "deepseek/deepseek-v4-pro",
    "deepseek/ollama/test-model-big", "deepseek/mistral/deepseek-v4-1-flash-1017", "deepseek/mistral/mistral-small-latest"]);
  const onMistral = dsh.find((model) => model.id === "deepseek/mistral/deepseek-v4-1-flash-1017");
  assert.deepEqual([onMistral.via, onMistral.backend, onMistral.local, onMistral.vision, onMistral.context, onMistral.efforts], ["Mistral", "mistral", false, true, 1048576, []],
    "the level is the provider's: there is none to pick");
  assert.equal(state.keys.deepseek, false, "no DeepSeek key anywhere");

  // An agent on DeepSeek V4.1 Flash served by Mistral runs on the space's Mistral key, with no DeepSeek key at all.
  const dee = await call("/api/agents", { method: "POST", body: { name: "Dee", model: "deepseek/mistral/deepseek-v4-1-flash-1017", effort: "high", chattiness: 0, tools: false } });
  assert.equal(dee.status, 201, JSON.stringify(dee.data));
  discord.say({ content: "@Dee, ricordati che bevo il tè verde" });
  const post = await waitFor(() => discord.state.webhookPosts.find((item) => item.username === "Dee"), { what: "Dee's answer" });
  assert.match(post.content, /^Me lo segno\./);
  assert.ok(app.store.memories(dee.data.id).some((memory) => /tè verde/.test(memory.text)), "Cora's tool ran through the bridge");
  let run = cli.calls().filter((item) => item.flavor === "dsh").at(-1);
  assert.deepEqual([run.env.CORA_DSH_KEY, run.env.DEEPSEEK_API_KEY, run.providerKeyLast4], ["set", "", "PACE"], "the space's Mistral key, by environment only");
  assert.match(run.dshPatch, new RegExp([
    "- id: llm-pi-ai", "  config:", "    providers:", "      mistral:", '        displayName: "Mistral"', "        apiKeyEnv: CORA_DSH_KEY",
    `        baseURL: "${mistral.url}"`, "        models:", '          - id: "deepseek-v4-1-flash-1017"', "            contextWindow: 1048576", "            maxTokens: 32768", "            input: \\[text, image\\]",
    "- id: agent-default-model", "  config:", "    provider: mistral", '    model: "deepseek-v4-1-flash-1017"', "- id: system-prompt",
  ].join("\n")), "Mistral's own route in pi-ai, its endpoint, and no reasoning level of DeepSeek's");
  assert.doesNotMatch(run.dshPatch, /sk-mistral|deepseek-official/);
  assert.match(run.dshPatch, /serverName: cora/);

  // A person's own Mistral key runs it instead; a DeepSeek key does not open Mistral.
  const own = await call("/api/credentials", { method: "POST", body: { provider: "mistral", secret: "sk-mistral-MINE", label: "La mia Mistral" } });
  assert.equal(own.status, 201, JSON.stringify(own.data));
  assert.equal((await call(`/api/agents/${dee.data.id}`, { method: "PUT", body: { credentialId: own.data.id } })).status, 200);
  discord.say({ content: "@Dee, e adesso?" });
  await waitFor(() => cli.calls().filter((item) => item.flavor === "dsh").length === 2, { what: "the second turn" });
  run = cli.calls().filter((item) => item.flavor === "dsh").at(-1);
  assert.equal(run.providerKeyLast4, "MINE", "dsh is handed the person's key");
  const deepseekOnly = new Credentials({ store: app.store, key: "fixture-deepseek-routes" }).create({ provider: "deepseek", secret: "sk-deepseek-MINE", connectedBy: { id: "local-owner", name: "Owner" } });
  assert.equal((await call(`/api/agents/${dee.data.id}`, { method: "PUT", body: { credentialId: deepseekOnly.id } })).status, 400, "a DeepSeek key does not open Mistral");

  // Ollama Cloud runs on its own endpoint with the space's Ollama key; without a key, a place says which one is missing.
  const cloud = await app.llm.dshRoute("deepseek/ollama/test-model-big");
  assert.deepEqual([cloud.place, cloud.label, cloud.baseUrl, cloud.key, cloud.model], ["ollama", "Ollama Cloud", "https://ollama.com/v1", "test-ollama-key", "test-model-big"]);
  await assert.rejects(app.llm.dshRoute("deepseek/martllm/deepseek/deepseek-v4.1-flash-1017"), /manca la chiave MartLLM dello space/);
  await assert.rejects(app.llm.dshRoute("deepseek/orcarouter/deepseek/deepseek-v4.1-flash"), /manca la chiave OrcaRouter dello space/);
  const noKey = await call("/api/agents", { method: "POST", body: { name: "Senza", model: "deepseek/martllm/deepseek/deepseek-v4.1-flash-1017", chattiness: 0, tools: false } });
  assert.equal(noKey.status, 400, "no MartLLM key, neither the space's nor a person's");
});

test("dsh's overlay for a provider besides DeepSeek: a route of its own, the key only by name, the model's window, and no level", () => {
  const route = { place: "ollama", label: "Ollama Cloud", baseUrl: "https://ollama.com/v1", model: "deepseek-v4.1-flash", vision: false, context: 0 };
  const cloud = dshPatch({ model: "ollama/deepseek-v4.1-flash", effort: "high", workDir: "/tmp/w", route });
  assert.ok(cloud.startsWith([
    "- id: llm-pi-ai", "  config:", "    providers:", "      cora-ollama-cloud:", '        displayName: "Ollama Cloud"', "        apiKeyEnv: CORA_DSH_KEY",
    "        api: openai-completions", '        baseURL: "https://ollama.com/v1"', "        compat:", "          supportsStore: false", "          maxTokensField: max_tokens",
    "        models:", '          - id: "deepseek-v4.1-flash"', "            contextWindow: 131072", "            maxTokens: 32768", "            input: [text]",
    "- id: agent-default-model", "  config:", "    provider: cora-ollama-cloud", '    model: "deepseek-v4.1-flash"', "- id: system-prompt",
  ].join("\n")), cloud);
  assert.doesNotMatch(cloud, /reasoningEffort/, "a provider's level is its own");
  assert.equal(cloud.match(/disabled: true/g).length, DSH_OFF.length, "dsh's own tools stay off on any provider");
  const router = dshPatch({ model: "orcarouter/deepseek/deepseek-v4.1-flash", workDir: "/tmp/w", route: { place: "orcarouter", label: "OrcaRouter", baseUrl: "https://api.orcarouter.ai/v1", model: "deepseek/deepseek-v4.1-flash", vision: true, context: 65536 } });
  assert.match(router, /      cora-orcarouter:\n[^]*        baseURL: "https:\/\/api.orcarouter.ai\/v1"\n[^]*          - id: "deepseek\/deepseek-v4.1-flash"\n            contextWindow: 65536\n            maxTokens: 16384\n            input: \[text, image\]/);
  assert.deepEqual(Object.keys(DSH_ROUTES), ["ollama", "martllm", "orcarouter", "mistral", "custom"]);
  const anthCustom = dshPatch({ model: "custom/ep_0123456789ab/claude-custom", workDir: "/tmp/w", route: { place: "custom", label: "Anthropic Proxy", protocol: "anthropic", baseUrl: "http://127.0.0.1:41234/v1", model: "claude-custom", vision: true, context: 200000 } });
  assert.match(anthCustom, /      cora-custom:\n[^]*        api: anthropic-messages\n        baseURL: "http:\/\/127\.0\.0\.1:41234"\n        models:\n          - id: "claude-custom"/);

  assert.deepEqual(["deepseek/deepseek-flash", "deepseek/ollama/deepseek-v4.1-flash", "deepseek/martllm/deepseek/deepseek-v4.1-flash-1017", "deepseek/mistral/deepseek-v4-1-flash-1017", "deepseek/orcarouter/deepseek/deepseek-v4.1-flash", "deepseek/custom/ep_0123456789ab/qwen-4", "hermes/mistral/x"].map(dshPlace),
    ["deepseek", "ollama", "martllm", "mistral", "orcarouter", "custom", ""]);
  assert.deepEqual(["deepseek/deepseek-flash", "deepseek/ollama/deepseek-v4.1-flash", "deepseek/martllm/deepseek/deepseek-v4.1-flash-1017", "deepseek/mistral/deepseek-v4-1-flash-1017", "deepseek/orcarouter/deepseek/deepseek-v4.1-flash", "deepseek/custom/ep_0123456789ab/qwen-4"].map(modelKeyBackend),
    ["deepseek", "ollama", "martllm", "mistral", "", ""], "OrcaRouter and custom endpoints need no personal key");
});

test("a cloud model the local Ollama proxies is Ollama Cloud's, and DeepSeek Harness reaches it by the name ollama.com serves; MartLLM turns away only what it does not offer", async (t) => {
  const send = (res, status, data) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
  const ollama = http.createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    if (path === "/api/version") return send(res, 200, { version: "0.40.19" });
    // What Ollama 0.40 answers for the cloud models it proxies: a manifest of a few bytes and the cloud that runs it.
    if (path === "/api/tags") return send(res, 200, { models: [
      { name: "qwen3:0.6b", size: 522653767, capabilities: ["completion", "tools", "thinking"] },
      { name: "gpt-oss:120b-cloud", size: 307, remote_model: "gpt-oss:120b", remote_host: "https://ollama.com", capabilities: ["completion", "tools", "thinking"] },
      { name: "deepseek-v4.1-flash:cloud", size: 341, remote_model: "deepseek-v4.1-flash", remote_host: "https://ollama.com", capabilities: ["completion", "tools", "thinking"] },
    ] });
    if (path === "/api/me") return send(res, 200, { name: "fixture" });
    if (path === "/api/ps") return send(res, 200, { models: [] });
    return send(res, 404, { error: "not found" });
  });
  const martllm = http.createServer((req, res) => {
    if (req.url === "/v1/balance") return send(res, req.headers.authorization === "Bearer ull_space-SPACE" ? 200 : 401, {});
    if (req.url === "/v1/models") return send(res, 200, { object: "list", data: [
      { id: "deepseek/deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", type: "chat", available: true, supports_tools: true, context_length: 1000000 },
      { id: "qwen/qwen3-32b", display_name: "Qwen3 32B", type: "chat", available: true, supports_tools: true, context_length: 32000 },
      { id: "vendor/sold-out", display_name: "Sold Out", type: "chat", available: false, supports_tools: true, context_length: 128000 },
    ] });
    return send(res, 404, {});
  });
  await Promise.all([ollama, martllm].map((server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))));
  t.after(() => Promise.all([ollama, martllm].map((server) => new Promise((resolve) => server.close(resolve)))));
  const martllmUrl = `http://127.0.0.1:${martllm.address().port}`;
  const bins = mkdtempSync(join(tmpdir(), "cora-dsh-"));
  writeFileSync(join(bins, "dsh"), "");
  const llm = new LLM({ ollamaUrl: `http://127.0.0.1:${ollama.address().port}`, ollamaKey: "", deepseekBin: join(bins, "dsh"), deepseekKey: "", martllmKey: "ull_space-SPACE",
    hermesEnds: { martllm: { baseUrl: `${martllmUrl}/v1`, modelsUrl: `${martllmUrl}/v1/models`, authUrl: `${martllmUrl}/v1/balance`, authMethod: "GET" } },
    hermesBin: "/missing/hermes", claudeBin: "/missing/claude", codexBin: "/missing/codex", piBin: "/missing/pi", cliWorkDir: bins, bridge: null });
  const models = await llm.listModels({ fresh: true });
  const byId = new Map(models.map((model) => [model.id, model]));

  assert.deepEqual(["ollama/qwen3:0.6b", "ollama/gpt-oss:120b-cloud", "ollama/deepseek-v4.1-flash:cloud"].map((id) => byId.get(id)?.local), [true, false, false],
    "a -cloud tag runs at ollama.com, not on this machine");
  assert.deepEqual(models.filter((model) => dshPlace(model.id) === "ollama").map((model) => model.id), ["deepseek/ollama/deepseek-v4.1-flash", "deepseek/ollama/gpt-oss:120b"],
    "ollama.com's own names, the local proxy's tag would not be found there; DeepSeek's own first, so the place opens on it");
  assert.equal(models.filter((model) => dshPlace(model.id) === "martllm")[0].id, "deepseek/martllm/deepseek/deepseek-v4.1-flash");

  const short = byId.get("deepseek/martllm/qwen/qwen3-32b");
  assert.ok(short && short.usable !== false && !short.reason, "Hermes's 64K floor is not dsh's");
  assert.deepEqual([byId.get("deepseek/martllm/vendor/sold-out")?.usable, byId.get("deepseek/martllm/vendor/sold-out")?.reason], [false, "MartLLM non lo offre in questo momento"]);
});

test("on Mistral, Hermes's 64K floor stays Hermes's own: DeepSeek Harness offers a model under it", async (t) => {
  const mistral = await keyedApi(["sk-mistral-SPACE"], [
    { id: "deepseek-v4-1-flash-1017", name: "deepseek-v4-1-flash-1017", capabilities: { completion_chat: true, function_calling: true }, max_context_length: 1048576 },
    { id: "mistral-saba-latest", name: "mistral-saba-2502", aliases: ["mistral-saba-2502"], capabilities: { completion_chat: true, function_calling: true }, max_context_length: 32768 },
  ]);
  const ollama = http.createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    const body = path === "/api/version" ? { version: "0.40.19" } : path === "/api/tags" || path === "/api/ps" ? { models: [] } : null;
    res.writeHead(body ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body || {}));
  });
  await new Promise((resolve) => ollama.listen(0, "127.0.0.1", resolve));
  t.after(() => Promise.all([mistral.close(), new Promise((resolve) => ollama.close(resolve))]));
  const ollamaUrl = `http://127.0.0.1:${ollama.address().port}`;
  const bins = mkdtempSync(join(tmpdir(), "cora-dsh-"));
  for (const bin of ["dsh", "hermes"]) writeFileSync(join(bins, bin), "");
  const llm = new LLM({ ollamaUrl, ollamaKey: "", deepseekBin: join(bins, "dsh"), deepseekKey: "", hermesBin: join(bins, "hermes"), hermesBaseUrl: `${ollamaUrl}/v1`,
    mistralKey: "sk-mistral-SPACE", martllmKey: "", hermesEnds: { mistral: mistral.end },
    claudeBin: "/missing/claude", codexBin: "/missing/codex", piBin: "/missing/pi", cliWorkDir: bins, bridge: null });
  const models = await llm.listModels({ fresh: true });
  const byId = new Map(models.map((model) => [model.id, model]));

  const short = byId.get("deepseek/mistral/mistral-saba-latest");
  assert.ok(short && short.usable !== false && !short.reason, "a Mistral model under 64K is offered to DeepSeek Harness");
  assert.equal(short.context, 32768);
  assert.equal(models.filter((model) => dshPlace(model.id) === "mistral")[0].id, "deepseek/mistral/deepseek-v4-1-flash-1017", "DeepSeek's own first");
  assert.ok(byId.has("hermes/mistral/deepseek-v4-1-flash-1017"));
  assert.ok(!byId.has("hermes/mistral/mistral-saba-latest"), "Hermes still turns it away");
  assert.deepEqual((await llm.listHermesKeyModels("mistral", "sk-mistral-SPACE")).map((model) => model.name), ["deepseek-v4-1-flash-1017"],
    "a key's list for Hermes keeps the floor");
});

test("stripReasoningDetails removes messages[].reasoning_details without touching normal fields", () => {
  const clean = { model: "deepseek/deepseek-v4-1-flash-1017-uncensored", messages: [{ role: "user", content: "hi" }] };
  assert.equal(stripReasoningDetails(clean), clean, "payload without reasoning_details is returned untouched");

  const withReplay = {
    model: "deepseek/deepseek-v4-1-flash-1017-uncensored",
    stream: true,
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "u" },
      { role: "assistant", content: "a", tool_calls: [{ id: "tc_1", type: "function", function: { name: "shell", arguments: "{}" } }] },
      { role: "assistant", content: "next", reasoning_content: "keep", reasoning_details: [{ type: "reasoning.text", text: "opaque" }] },
    ],
  };
  const stripped = stripReasoningDetails(withReplay);
  assert.notEqual(stripped, withReplay);
  assert.equal("reasoning_details" in stripped.messages[3], false);
  assert.equal(stripped.messages[3].content, "next");
  assert.equal(stripped.messages[3].reasoning_content, "keep");
  assert.deepEqual(stripped.messages[2], withReplay.messages[2]);
});

test("dsh OpenAI-compatible route proxy strips messages[].reasoning_details, streams SSE, preserves auth, and closes after runDeepSeek (NOT-238)", async (t) => {
  const received = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    received.push({ url: req.url, auth: req.headers.authorization, body });
    if (req.headers.authorization !== "Bearer sk-martllm-TEST") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unauthorized" } }));
      return;
    }
    const badIndex = (body.messages || []).findIndex((msg) => Object.prototype.hasOwnProperty.call(msg, "reasoning_details"));
    if (badIndex >= 0) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Unsupported parameter: messages.${badIndex}.reasoning_details.` } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.write('data: {"choices":[{"delta":{"content":"hello "}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"world"}}]}\n\n');
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}/v1`;

  const payload = {
    model: "deepseek/deepseek-v4-1-flash-1017-uncensored",
    stream: true,
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "go" },
      { role: "assistant", content: "step 1" },
      { role: "assistant", content: "step 2", reasoning_details: [{ type: "reasoning.encrypted", data: "abc" }] },
    ],
  };

  // Direct call reproduces MartLLM's 400 rejection.
  const direct = await fetch(`${upstreamBase}/chat/completions`, {
    method: "POST",
    headers: { Authorization: "Bearer sk-martllm-TEST", "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(direct.status, 400);
  assert.match(await direct.text(), /Unsupported parameter: messages\.3\.reasoning_details\./);

  // Through startDshRouteProxy, reasoning_details is stripped and SSE streams back cleanly.
  const proxy = await startDshRouteProxy(upstreamBase);
  try {
    const proxied = await fetch(`${proxy.url}/chat/completions`, {
      method: "POST",
      headers: { Authorization: "Bearer sk-martllm-TEST", "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(proxied.status, 200);
    assert.match(proxied.headers.get("content-type") || "", /text\/event-stream/);
    const sse = await proxied.text();
    assert.match(sse, /hello /);
    assert.match(sse, /world/);
    assert.match(sse, /\[DONE\]/);
    assert.equal(received.at(-1).url, "/v1/chat/completions");
    assert.equal(received.at(-1).auth, "Bearer sk-martllm-TEST");
    assert.equal("reasoning_details" in received.at(-1).body.messages[3], false);
  } finally {
    await proxy.close();
  }

  // End-to-end through runDeepSeek: patch points at loopback proxy, request succeeds, and proxy closes in finally.
  const dir = mkdtempSync(join(tmpdir(), "cora-dsh-proxy-"));
  const fakeDsh = join(dir, "fake-dsh.mjs");
  const seenBaseUrlFile = join(dir, "seen-base-url.txt");
  writeFileSync(fakeDsh, `
    import { readFileSync, writeFileSync } from "node:fs";
    const patchPath = process.argv[process.argv.indexOf("--patch") + 1];
    const patch = readFileSync(patchPath, "utf8");
    const baseUrl = JSON.parse(patch.match(/baseURL: (.*)/)[1]);
    writeFileSync(${JSON.stringify(seenBaseUrlFile)}, baseUrl, "utf8");
    const res = await fetch(\`\${baseUrl}/chat/completions\`, {
      method: "POST",
      headers: { Authorization: \`Bearer \${process.env.CORA_DSH_KEY}\`, "Content-Type": "application/json" },
      body: JSON.stringify(${JSON.stringify(payload)}),
    });
    const text = await res.text();
    if (!res.ok) {
      console.log(JSON.stringify({ type: "error", message: text }));
      process.exit(1);
    }
    console.log(JSON.stringify({ type: "final", text: "ok via proxy" }));
  `);
  const result = await runDeepSeek({
    bin: fakeDsh,
    model: "martllm/deepseek/deepseek-v4-1-flash-1017-uncensored",
    system: "sys",
    prompt: "hi",
    mcp: null,
    toolNames: [],
    workDir: dir,
    timeoutMs: 15000,
    home: join(dir, "dsh-home"),
    apiKey: "sk-martllm-TEST",
    route: { place: "martllm", label: "MartLLM", baseUrl: upstreamBase, model: "deepseek/deepseek-v4-1-flash-1017-uncensored", vision: false, context: 131072 },
  });
  assert.equal(result.text, "ok via proxy");
  const proxyBase = readFileSync(seenBaseUrlFile, "utf8");
  assert.notEqual(proxyBase, upstreamBase, "runDeepSeek rewrites OpenAI-compatible route baseURL to loopback proxy");
  assert.match(proxyBase, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.equal("reasoning_details" in received.at(-1).body.messages[3], false);
  await assert.rejects(fetch(`${proxyBase}/chat/completions`), "loopback proxy is closed once runDeepSeek finishes");
});
