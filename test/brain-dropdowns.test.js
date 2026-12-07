import assert from "node:assert/strict";
import { test } from "node:test";
import { panelHarness } from "./panel.js";

const all = (node, match) => [...(match(node) ? [node] : []), ...node.children.flatMap((child) => all(child, match))];
const text = (node) => node.textContent.replace(/\s+/g, " ");
const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

/** The panel's API as the Brain uses it to add an account or a key, with what it was asked. */
function server(state) {
  const calls = [];
  const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => JSON.parse(JSON.stringify(data)) });
  const fetch = async (url, { method = "GET", body } = {}) => {
    const payload = body ? JSON.parse(body) : undefined;
    calls.push({ method, url, body: payload });
    if (url === "/api/subscriptions" && method === "GET") return reply(state.subscriptions);
    if (url === "/api/subscriptions" && method === "POST") {
      const record = { id: "sub_bbbbbbbbbbbb", provider: payload.provider, label: payload.label, status: "disconnected" };
      state.subscriptions.push(record);
      return reply(record, 201);
    }
    let match = /^\/api\/subscriptions\/(sub_\w+)\/(login|cancel|key)$/.exec(url);
    if (match) {
      const record = state.subscriptions.find((item) => item.id === match[1]);
      if (match[2] === "login") Object.assign(record, { status: "connecting", login: { url: "https://claude.ai/oauth/authorize?fixture", manualCode: true } });
      if (match[2] === "cancel") Object.assign(record, { status: "disconnected", login: null });
      if (match[2] === "key") Object.assign(record, { status: "ready", email: "La-Plateforme" });
      return reply(record, 202);
    }
    match = /^\/api\/subscriptions\/(sub_\w+)$/.exec(url);
    if (match && method === "DELETE") {
      state.subscriptions = state.subscriptions.filter((item) => item.id !== match[1]);
      return reply({ ok: true });
    }
    if (url === "/api/credentials" && method === "POST") return reply({ id: "key_mine", provider: payload.provider, label: payload.label || "La mia chiave", last4: "1234", models: [] }, 201);
    if (url === "/api/custom-endpoints/probe" && method === "POST") {
      return reply({ ok: true, status: "ready", discoveredModels: [{ id: "Qwen4-35B-A3B", label: "Qwen4-35B-A3B", context: 131072 }] });
    }
    if (url === "/api/custom-endpoints" && method === "POST") {
      const id = `ep_${String((state.customEndpoints?.length || 0) + 1).padStart(12, "a")}`;
      const proto = payload.protocol === "anthropic" ? "anthropic" : "openai";
      const modelId = proto === "anthropic" ? "claude-custom-1" : "Qwen4-35B-A3B";
      const ep = {
        id,
        name: payload.name || (proto === "anthropic" ? "Anthropic proxy" : "OpenAI server"),
        protocol: proto,
        baseUrl: payload.baseUrl,
        authHeader: payload.authHeader || (proto === "anthropic" ? "x-api-key" : "bearer"),
        vision: payload.vision !== false,
        hasKey: Boolean(payload.apiKey),
        status: "ready",
        effectiveModels: [{ id: modelId, label: modelId, vision: payload.vision !== false, context: 131072, discovered: true }],
      };
      state.customEndpoints = [...(state.customEndpoints || []), ep];
      const cliHarnesses = [
        "hermes", "pi", "deepseek", "qwen", "kimi", "grok", "mistral",
        ...(proto === "anthropic" ? ["claude"] : ["codex"]),
      ];
      state.models = [
        ...(state.models || []),
        { id: `custom/${id}/${modelId}`, provider: "custom", endpointId: id, protocol: proto, via: ep.name, label: modelId, tools: true, vision: ep.vision, usable: true },
        ...cliHarnesses.map((h) => ({ id: `${h}/custom/${id}/${modelId}`, provider: h, backend: "custom", endpointId: id, protocol: proto, via: ep.name, label: modelId, tools: true, vision: ep.vision, usable: true })),
      ];
      return reply(ep, 201);
    }
    if (url === "/api/state" && method === "GET") {
      return reply(state);
    }
    return reply({});
  };
  return { fetch, calls };
}

/** What a browser has and the panel's test page lacks: a change event, and removing an attribute. */
function shimmed(panel) {
  panel.run(`globalThis.Event = class { constructor(type, init = {}) { this.type = type; this.bubbles = Boolean(init.bubbles); } };
    Node.prototype.removeAttribute = function (key) { delete this.attributes[key]; };`);
  return panel;
}

/** An agent's model chain on a page, with the timers the panel sets held until the test runs them. */
function brain(data, agent) {
  const initial = { credentials: [], agents: [], keys: {}, customEndpoints: [], currentUser: { id: "u_1", role: "owner" }, ...data };
  const state = JSON.parse(JSON.stringify(initial));
  const api = server(state);
  const panel = shimmed(panelHarness({ fetch: api.fetch }));
  panel.run(`S.data = ${JSON.stringify(initial)};
    globalThis.__timers = []; globalThis.setTimeout = (fn) => { __timers.push(fn); return __timers.length; };`);
  const chain = panel.run("modelChain")(agent);
  panel.run("document").body.append(chain.node);
  chain.open();
  const runTimers = async () => { for (const fn of panel.run("__timers.splice(0)")) await fn(); await settle(); };
  /** The pick list labelled so, opened as a mouse opens it. */
  const list = (label) => {
    const select = all(chain.node, (node) => node.tagName === "select" && node.getAttribute("aria-label") === label)[0];
    assert.ok(select, `there is a list «${label}»`);
    const wrap = select.parent;
    const pop = wrap.querySelector(".search-select-pop");
    pop.hidden = true;
    const button = wrap.querySelector(".search-select-button");
    button.dispatch("pointerdown", { pointerType: "mouse" });
    button.click();
    return { select, wrap, rows: () => wrap.querySelectorAll(".search-select-option"), actions: () => wrap.querySelectorAll(".search-select-action") };
  };
  return { panel, chain, api, state, runTimers, list, join: () => chain.node.querySelector(".account-join") };
}

const CLAUDE = {
  providers: { claude: true, mistral: true, hermes: true },
  models: [{ id: "claude/claude-opus-5-5", provider: "claude", label: "Opus 5.5", tools: true }, { id: "mistral/mistral-large-4-0", provider: "mistral", label: "Mistral Large 4", tools: true }],
  subscriptions: [{ id: "sub_aaaaaaaaaaaa", provider: "claude", label: "Claude", email: "seb@example.test", status: "ready" }],
  settings: { defaultModel: "claude/claude-opus-5-5", useResidentSubscriptions: true },
};
const SEB = { id: "ag_1", name: "Seb", model: "claude/claude-opus-5-5", subscriptionId: "sub_aaaaaaaaaaaa" };

test("the Brain's Account list ends with «Collega un altro account», which signs in right there and picks the new account", async () => {
  const { chain, api, list, join, runTimers, state } = brain(CLAUDE, SEB);
  const account = list("Account del modello principale");
  assert.deepEqual(account.actions().map(text), ["Collega un altro account"], "one action, after the accounts");
  assert.equal(account.rows().at(-1), account.actions()[0], "it closes the list");
  assert.ok(account.wrap.querySelector(".search-select-rule"), "a rule sets it apart from the accounts");

  account.actions()[0].click();
  await settle();
  assert.deepEqual(api.calls.filter((call) => call.method === "POST").map((call) => [call.url, call.body?.provider]),
    [["/api/subscriptions", "claude"], ["/api/subscriptions/sub_bbbbbbbbbbbb/login", undefined]], "the same sign-in as Settings starts at once");
  assert.ok(join(), "its steps open under the list");
  assert.match(text(join()), /Apri Claude/);
  assert.match(text(join()), /Torna qui con il codice/);
  assert.equal(chain.primary().subscriptionId, "sub_aaaaaaaaaaaa", "the link keeps its account until the new one is ready");

  state.subscriptions.find((item) => item.id === "sub_bbbbbbbbbbbb").status = "ready";
  state.subscriptions.find((item) => item.id === "sub_bbbbbbbbbbbb").email = "buzz@example.test";
  await runTimers();
  assert.equal(chain.primary().subscriptionId, "sub_bbbbbbbbbbbb", "the account signed in is the link's now");
  assert.equal(join(), null, "and the steps give way to the list");
  const select = all(chain.node, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Account del modello principale")[0];
  assert.equal(select.selectedOptions[0]?.value, "sub_bbbbbbbbbbbb", "the list shows it chosen");
});

test("«Annulla» in those steps removes the account it made and leaves the list as it was", async () => {
  const { chain, api, list, join } = brain(CLAUDE, SEB);
  list("Account del modello principale").actions()[0].click();
  await settle();
  const cancel = all(join(), (node) => node.tagName === "button" && text(node).trim() === "Annulla")[0];
  assert.ok(cancel, "the steps carry Settings' own Annulla");
  cancel.click();
  await settle();
  assert.ok(api.calls.some((call) => call.method === "POST" && call.url === "/api/subscriptions/sub_bbbbbbbbbbbb/cancel"));
  assert.ok(api.calls.some((call) => call.method === "DELETE" && call.url === "/api/subscriptions/sub_bbbbbbbbbbbb"), "no «Da collegare» account is left behind");
  assert.equal(join(), null);
  assert.equal(chain.primary().subscriptionId, "sub_aaaaaaaaaaaa");
});

test("an account that can be a key also offers «Usa una chiave API», and the key connected there is picked", async () => {
  const { chain, api, list, join } = brain({ ...CLAUDE, subscriptions: [] }, { id: "ag_1", name: "Seb", model: "mistral/mistral-large-4-0" });
  const account = list("Account del modello principale");
  assert.deepEqual(account.actions().map(text), ["Collega un altro account", "Usa una chiave API"]);
  account.actions()[1].click();
  await settle();
  assert.equal(api.calls.length, 0, "a key form asks nothing before the key");
  const field = all(join(), (node) => node.tagName === "input" && node.getAttribute("type") === "password")[0];
  field.value = "fixture-mistral-key";
  field.dispatch("input");
  all(join(), (node) => node.tagName === "button" && node.className.includes("subscription-key-submit"))[0].click();
  await settle();
  assert.deepEqual(api.calls.filter((call) => call.method === "POST").map((call) => call.url), ["/api/subscriptions", "/api/subscriptions/sub_bbbbbbbbbbbb/key"]);
  assert.equal(chain.primary().subscriptionId, "sub_bbbbbbbbbbbb");
  assert.equal(join(), null);
});

const HERMES = {
  providers: { hermes: true },
  models: [
    { id: "hermes/qwen3:8b", provider: "hermes", label: "Qwen3 8B", tools: true },
    { id: "hermes/ollama/gpt-oss:120b", provider: "hermes", label: "gpt-oss 120B", tools: true, local: false },
    { id: "hermes/deepseek/deepseek-flash", provider: "hermes", label: "DeepSeek Flash", tools: true, local: false },
  ],
  subscriptions: [],
  keys: { ollama: true },
  settings: { defaultModel: "hermes/qwen3:8b" },
};

test("where a model runs is a pick list like the model and the account, never a grid of tiles", () => {
  const { chain, list } = brain(HERMES, { id: "ag_1", name: "Seb", model: "hermes/ollama/gpt-oss:120b" });
  assert.equal(chain.node.querySelector(".hermes-places"), null, "no tiles");
  const place = list("Dove gira il modello principale");
  assert.deepEqual(place.rows().map(text), ["Su questa macchina", "Ollama Cloud", "DeepSeek", "MartLLM", "Mistral", "Endpoint custom"]);
  assert.equal(place.select.value, "ollama");
  assert.equal(place.actions().length, 0);
  place.rows().find((row) => text(row) === "DeepSeek").click();
  assert.equal(chain.primary().model, "hermes/deepseek/deepseek-flash", "the place brings its first model");
});

test("each place in «Dove gira» wears its maker's logo, or its own icon where there is none, and the closed list shows the chosen one", () => {
  const { panel, list } = brain(HERMES, { id: "ag_1", name: "Seb", model: "hermes/ollama/gpt-oss:120b" });
  const icons = panel.run("ICONS");
  const mark = (node) => {
    const tile = node.querySelector(".search-select-mark");
    if (!tile) return null;
    const logo = tile.querySelector("img");
    if (logo) return /brand-(\w+)\.svg$/.exec(logo.getAttribute("src"))[1];
    return Object.keys(icons).find((name) => icons[name] === tile.querySelector("svg").innerHTML);
  };
  const place = list("Dove gira il modello principale");
  assert.deepEqual(place.rows().map((row) => [text(row), mark(row)]),
    [["Su questa macchina", "chip"], ["Ollama Cloud", "ollama"], ["DeepSeek", "deepseek"], ["MartLLM", "grid"], ["Mistral", "mistral"], ["Endpoint custom", "globe"]]);
  assert.equal(mark(place.wrap.querySelector(".search-select-button")), "ollama", "the closed list shows the place chosen");
  const search = place.wrap.querySelector(".search-select-input");
  search.value = "deep";
  search.dispatch("input");
  assert.deepEqual(place.rows().map((row) => [text(row), mark(row)]), [["DeepSeek", "deepseek"]], "the search keeps the marks");
  place.rows()[0].click();
  assert.equal(mark(list("Dove gira il modello principale").wrap.querySelector(".search-select-button")), "deepseek");
  assert.ok(list("Modello principale").rows().every((row) => mark(row) === null), "the models keep their plain rows");

  const pi = brain({ providers: { pi: true }, models: [{ id: "pi/deepseek/deepseek-flash", provider: "pi", label: "DeepSeek Flash", tools: true }], subscriptions: [], keys: {}, settings: { defaultModel: "pi/deepseek/deepseek-flash" } },
    { id: "ag_2", name: "Pi", model: "pi/deepseek/deepseek-flash" });
  assert.deepEqual(pi.list("Dove gira il modello principale").rows().map((row) => [text(row), mark(row)]),
    [["Su questa macchina", "chip"], ["DeepSeek", "deepseek"], ["Ollama Cloud", "ollama"], ["Endpoint custom", "globe"], ["Claude", "claude"], ["ChatGPT", "openai"]],
    "Pi runs on this machine's Ollama, keyed ends, custom endpoints, and its subscriptions");
});

test("a model on a key ends its Account list with «Aggiungi la tua chiave», and the key added there is picked", async () => {
  const { chain, api, list, join } = brain(HERMES, { id: "ag_1", name: "Seb", model: "hermes/ollama/gpt-oss:120b" });
  const account = list("Account del modello principale");
  assert.deepEqual(account.rows().map(text), ["Chiave dello space", "Aggiungi la tua chiave"]);
  account.actions()[0].click();
  const [secret, name] = all(join(), (node) => node.tagName === "input");
  secret.value = "fixture-ollama-key";
  secret.dispatch("input");
  name.value = "Mia";
  all(join(), (node) => node.tagName === "button" && text(node).includes("Aggiungi la tua chiave"))[0].click();
  await settle();
  assert.deepEqual(api.calls.map((call) => [call.method, call.url, call.body]), [["POST", "/api/credentials", { provider: "ollama", secret: "fixture-ollama-key", label: "Mia" }]]);
  assert.equal(chain.primary().credentialId, "key_mine");
  assert.equal(join(), null);
});

test("an action row of a pick list survives the search, is never taken by Enter, and gives the list its value back", () => {
  const panel = shimmed(panelHarness({ fetch: async () => ({ ok: true, json: async () => ({}) }) }));
  const select = panel.run('h("select", {}, h("option", { value: "a", selected: true }, "Alfa"), h("option", { value: "b" }, "Beta"), h("option", { value: "+add", "data-action": "plus" }, "Aggiungi"))');
  const wrap = panel.run("searchSelect")(select, { placeholder: "Cerca" });
  const seen = [];
  select.addEventListener("change", () => seen.push(select.value));
  wrap.querySelector(".search-select-pop").hidden = true;
  wrap.querySelector(".search-select-button").click();
  const input = wrap.querySelector(".search-select-input");
  input.value = "zeta";
  input.dispatch("input");
  assert.match(text(wrap.querySelector(".search-select-list")), /Nessun risultato\..*Aggiungi/);
  input.dispatch("keydown", { key: "Enter" });
  assert.deepEqual(seen, [], "Enter after a search that found nothing picks nothing");
  wrap.querySelector(".search-select-action").click();
  assert.deepEqual(seen, ["+add"], "the action is asked for");
  assert.equal(select.value, "a", "and the list keeps its value");
});

test("each link of the chain has a grip that moves it: a reserve can answer first, and the main one can go back down", () => {
  const chained = { ...SEB, fallbacks: [{ model: "mistral/mistral-large-4-0", subscriptionId: "sub_aaaaaaaaaaaa", credentialId: "" }] };
  const { chain } = brain(CLAUDE, chained);
  const grips = () => all(chain.node, (node) => node.className.split(" ").includes("chain-drag"));
  assert.equal(grips().length, 2, "one grip for every link of the chain");
  assert.equal(grips()[0].tagName, "button", "the grip is a button, so it takes the focus and the arrow keys");
  assert.match(grips()[0].getAttribute("aria-label"), /modello 1/);
  assert.equal(chain.primary().model, "claude/claude-opus-5-5");
  grips()[1].dispatch("keydown", { key: "ArrowUp" });
  assert.equal(chain.primary().model, "mistral/mistral-large-4-0", "the reserve moved to the top answers first");
  assert.deepEqual(Array.from(chain.fallbacks(), (item) => item.model), ["claude/claude-opus-5-5"], "the main one follows it as a reserve");
  grips()[0].dispatch("keydown", { key: "ArrowDown" });
  assert.equal(chain.primary().model, "claude/claude-opus-5-5", "and it goes back down");
  assert.deepEqual(Array.from(chain.fallbacks(), (item) => item.model), ["mistral/mistral-large-4-0"]);
});

test("the Reasoning levels follow the main model picked in the chain, without a reload", () => {
  const panel = shimmed(panelHarness({ fetch: async () => ({ ok: true, json: async () => ({}) }), hash: "#/agent/ag_1/cervello/modello" }));
  panel.run(`S.data = ${JSON.stringify({ ...CLAUDE, models: [
    { id: "claude/claude-opus-5-5", provider: "claude", label: "Opus 5.5", tools: true, efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
    { id: "claude/claude-sonnet-5-5", provider: "claude", label: "Sonnet 5.5", tools: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  ], credentials: [], agents: [], keys: {}, currentUser: { id: "u_1", role: "owner" } })};`);
  const tab = panel.run("brainTab")(SEB);
  panel.run("document").body.append(tab);
  const levels = () => all(tab, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Ragionamento")[0].querySelectorAll("option").map((option) => option.value);
  assert.deepEqual(levels(), ["", "low", "medium", "high", "xhigh", "max"], "Opus's levels");
  all(tab, (node) => node.className.split(" ").includes("chain-head"))[0].click();
  const models = all(tab, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Modello principale")[0];
  models.value = "claude/claude-sonnet-5-5";
  models.dispatch("change");
  assert.deepEqual(levels(), ["", "low", "medium", "high"], "Sonnet's levels, as soon as it is picked");
  assert.match(text(all(tab, (node) => node.className.split(" ").includes("effort-note"))[0]), /Sonnet 5\.5/, "and the note names it");
});

const CORA_LOCAL = {
  providers: { ollama: true, hermes: true },
  models: [
    { id: "ollama/qwen3:8b", provider: "ollama", label: "Qwen3 8B", tools: true, local: false },
    { id: "hermes/ollama/gpt-oss:120b", provider: "hermes", label: "gpt-oss 120B", tools: true, local: false },
  ],
  subscriptions: [],
  customEndpoints: [],
  keys: { ollama: true },
  settings: { defaultModel: "ollama/qwen3:8b" },
};

test("owner can create a new custom endpoint inline from the agent model chain starting from zero endpoints, and its model is selected immediately without reload", async () => {
  const { chain, api, list } = brain(CORA_LOCAL, { id: "ag_1", name: "Seb", model: "ollama/qwen3:8b" });
  const place = list("Dove gira il modello principale");
  assert.ok(place.rows().some((row) => text(row) === "Endpoint custom"), "owner sees Endpoint custom even with zero endpoints");
  place.rows().find((row) => text(row) === "Endpoint custom").click();

  const form = chain.node.querySelector(".custom-endpoint-join");
  assert.ok(form, "selecting Endpoint custom with no endpoints opens the inline form immediately");

  const nameInput = all(form, (node) => node.tagName === "input" && node.getAttribute("aria-label") === "Nome endpoint")[0];
  const urlInput = all(form, (node) => node.tagName === "input" && node.getAttribute("aria-label") === "URL base")[0];
  nameInput.value = "Colab G4 NInfer";
  urlInput.value = "https://gpu.example.test/v1";

  all(form, (node) => node.tagName === "button" && text(node).includes("Salva endpoint"))[0].click();
  await settle();

  assert.ok(api.calls.some((call) => call.method === "POST" && call.url === "/api/custom-endpoints" && call.body?.name === "Colab G4 NInfer" && call.body?.protocol === "openai"));
  assert.equal(chain.node.querySelector(".custom-endpoint-join"), null, "inline form closes after saving");
  assert.equal(chain.primary().model, "custom/ep_aaaaaaaaaaa1/Qwen4-35B-A3B", "the newly created endpoint model is selected immediately");
  const modelSel = all(chain.node, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Modello principale")[0];
  assert.equal(modelSel.selectedOptions[0]?.value, "custom/ep_aaaaaaaaaaa1/Qwen4-35B-A3B");
});

test("owner can add another custom endpoint from the model dropdown action row and cancel without changing the chosen model", async () => {
  const existing = {
    ...CORA_LOCAL,
    customEndpoints: [{ id: "ep_111111111111", name: "Existing OpenAI", protocol: "openai", status: "ready" }],
    models: [
      ...CORA_LOCAL.models,
      { id: "custom/ep_111111111111/qwen-a", provider: "custom", endpointId: "ep_111111111111", protocol: "openai", via: "Existing OpenAI", label: "qwen-a", tools: true, usable: true },
    ],
  };
  const { chain, api, list } = brain(existing, { id: "ag_1", name: "Seb", model: "custom/ep_111111111111/qwen-a" });
  const modelsList = list("Modello principale");
  assert.deepEqual(modelsList.actions().map(text), ["Aggiungi un nuovo endpoint"]);
  modelsList.actions()[0].click();

  let form = chain.node.querySelector(".custom-endpoint-join");
  assert.ok(form, "action row opens inline endpoint form");
  all(form, (node) => node.tagName === "button" && text(node).trim() === "Annulla")[0].click();
  assert.equal(chain.node.querySelector(".custom-endpoint-join"), null, "Annulla closes the inline form");
  assert.equal(chain.primary().model, "custom/ep_111111111111/qwen-a", "chosen model stays intact");

  // Reopen via the inline button and save an Anthropic-compatible endpoint
  all(chain.node, (node) => node.tagName === "button" && text(node).includes("Nuovo endpoint"))[0].click();
  form = chain.node.querySelector(".custom-endpoint-join");
  all(form, (node) => node.tagName === "button" && text(node).includes("Anthropic-compatibile"))[0].click();
  all(form, (node) => node.tagName === "input" && node.getAttribute("aria-label") === "Nome endpoint")[0].value = "Proxy Anthropic";
  all(form, (node) => node.tagName === "input" && node.getAttribute("aria-label") === "URL base")[0].value = "https://anthropic.example.test";
  all(form, (node) => node.tagName === "button" && text(node).includes("Salva endpoint"))[0].click();
  await settle();

  const post = api.calls.find((call) => call.method === "POST" && call.url === "/api/custom-endpoints");
  assert.equal(post?.body?.protocol, "anthropic");
  assert.equal(post?.body?.authHeader, "x-api-key");
  assert.equal(chain.primary().model, "custom/ep_aaaaaaaaaaa2/claude-custom-1", "newly created Anthropic endpoint model is selected immediately");
});

test("inline custom endpoint creation on Hermes supports both OpenAI and Anthropic and avoids showing default Ollama label when empty", async () => {
  const { chain, api, list } = brain(CORA_LOCAL, { id: "ag_1", name: "Seb", model: "hermes/ollama/gpt-oss:120b" });
  list("Dove gira il modello principale").rows().find((row) => text(row) === "Endpoint custom").click();
  const form = chain.node.querySelector(".custom-endpoint-join");
  assert.ok(form, "inline form opens on Hermes when no custom endpoints exist");
  const modelOptions = list("Modello principale").rows().map(text);
  assert.equal(modelOptions.some((label) => label.includes("Predefinito")), false, "empty custom endpoint select never shows Predefinito Ollama");
  assert.equal(all(form, (node) => node.tagName === "button" && text(node).includes("Anthropic-compatibile")).length, 1, "Anthropic toggle is available on Hermes");

  all(form, (node) => node.tagName === "button" && text(node).includes("Anthropic-compatibile"))[0].click();
  all(form, (node) => node.tagName === "input" && node.getAttribute("aria-label") === "Nome endpoint")[0].value = "Hermes Anthropic";
  all(form, (node) => node.tagName === "input" && node.getAttribute("aria-label") === "URL base")[0].value = "https://hermes-anth.example.test";
  all(form, (node) => node.tagName === "button" && text(node).includes("Salva endpoint"))[0].click();
  await settle();

  const post = api.calls.find((call) => call.method === "POST" && call.url === "/api/custom-endpoints");
  assert.equal(post?.body?.protocol, "anthropic");
  assert.equal(chain.primary().model, "hermes/custom/ep_aaaaaaaaaaa1/claude-custom-1");
});

test("all compatible CLI harnesses expose Endpoint custom, lock protocol only on Claude Code (Anthropic) and Codex (OpenAI), and hide Account on custom models", async () => {
  const ALL = {
    providers: { claude: true, codex: true, grok: true, kimi: true, qwen: true, mistral: true, pi: true, deepseek: true, hermes: true, muse: true, gemini: true },
    models: [
      { id: "claude/claude-opus-5-5", provider: "claude", label: "Opus 5.5", tools: true },
      { id: "codex/gpt-6-sol", provider: "codex", label: "gpt-6-sol", tools: true },
      { id: "grok/grok-4.7", provider: "grok", label: "Grok 4.7", tools: true },
      { id: "kimi/kimi-for-coding", provider: "kimi", label: "Kimi", tools: true },
      { id: "qwen/qwen4-max", provider: "qwen", label: "Qwen 4 Max", tools: true },
      { id: "mistral/mistral-large-4-0", provider: "mistral", label: "Mistral Large 4", tools: true },
      { id: "pi/deepseek/deepseek-flash", provider: "pi", label: "DeepSeek Flash", tools: true },
      { id: "deepseek/deepseek-flash", provider: "deepseek", label: "DeepSeek Flash", tools: true },
      { id: "muse/muse-wonder-1.0", provider: "muse", label: "Muse Wonder", tools: true },
      { id: "gemini/claude-opus-5-5", provider: "gemini", label: "Claude Opus", tools: true },
    ],
    subscriptions: [],
    keys: {},
    settings: { defaultModel: "claude/claude-opus-5-5" },
  };

  // Claude Code: locks protocol to Anthropic, selects claude/custom/..., hides Account picker
  {
    const { chain, api, list } = brain(ALL, { id: "ag_c", name: "C", model: "claude/claude-opus-5-5" });
    assert.deepEqual(list("Dove gira il modello principale").rows().map(text), ["Abbonamento Claude", "Endpoint custom"]);
    list("Dove gira il modello principale").rows().find((r) => text(r) === "Endpoint custom").click();
    const form = chain.node.querySelector(".custom-endpoint-join");
    assert.ok(form, "Claude opens inline form when no Anthropic endpoint exists");
    assert.equal(all(form, (n) => n.tagName === "button" && text(n).includes("OpenAI-compatibile")).length, 0, "Claude locks out OpenAI");
    all(form, (n) => n.tagName === "input" && n.getAttribute("aria-label") === "Nome endpoint")[0].value = "Anth Claude";
    all(form, (n) => n.tagName === "input" && n.getAttribute("aria-label") === "URL base")[0].value = "https://anth.example.test";
    all(form, (n) => n.tagName === "button" && text(n).includes("Salva endpoint"))[0].click();
    await settle();
    assert.equal(api.calls.find((c) => c.method === "POST" && c.url === "/api/custom-endpoints")?.body?.protocol, "anthropic");
    assert.equal(chain.primary().model, "claude/custom/ep_aaaaaaaaaaa1/claude-custom-1");
    assert.equal(chain.primary().subscriptionId, "");
    assert.equal(all(chain.node, (n) => n.tagName === "select" && n.getAttribute("aria-label") === "Account del modello principale").length, 0, "no Account picker on custom Claude model");
    assert.match(text(chain.node.querySelector(".chain-head")), /Anth Claude · Anthropic/);
  }

  // Codex: locks protocol to OpenAI, selects codex/custom/..., hides Account picker
  {
    const { chain, api, list } = brain(ALL, { id: "ag_x", name: "X", model: "codex/gpt-6-sol" });
    assert.deepEqual(list("Dove gira il modello principale").rows().map(text), ["Account ChatGPT", "Endpoint custom"]);
    list("Dove gira il modello principale").rows().find((r) => text(r) === "Endpoint custom").click();
    const form = chain.node.querySelector(".custom-endpoint-join");
    assert.ok(form, "Codex opens inline form when no OpenAI endpoint exists");
    assert.equal(all(form, (n) => n.tagName === "button" && text(n).includes("Anthropic-compatibile")).length, 0, "Codex locks out Anthropic");
    all(form, (n) => n.tagName === "input" && n.getAttribute("aria-label") === "Nome endpoint")[0].value = "OAI Codex";
    all(form, (n) => n.tagName === "input" && n.getAttribute("aria-label") === "URL base")[0].value = "https://oai.example.test/v1";
    all(form, (n) => n.tagName === "button" && text(n).includes("Salva endpoint"))[0].click();
    await settle();
    assert.equal(api.calls.find((c) => c.method === "POST" && c.url === "/api/custom-endpoints")?.body?.protocol, "openai");
    assert.equal(chain.primary().model, "codex/custom/ep_aaaaaaaaaaa1/Qwen4-35B-A3B");
    assert.equal(all(chain.node, (n) => n.tagName === "select" && n.getAttribute("aria-label") === "Account del modello principale").length, 0, "no Account picker on custom Codex model");
  }

  // Dual-protocol harnesses (Pi, DeepSeek, Qwen, Kimi, Grok, Mistral) all expose Endpoint custom with both protocols
  for (const [model, harness] of [
    ["pi/deepseek/deepseek-flash", "pi"],
    ["deepseek/deepseek-flash", "deepseek"],
    ["qwen/qwen4-max", "qwen"],
    ["kimi/kimi-for-coding", "kimi"],
    ["grok/grok-4.7", "grok"],
    ["mistral/mistral-large-4-0", "mistral"],
  ]) {
    const { chain, list } = brain(ALL, { id: `ag_${harness}`, name: harness, model });
    const placeRows = list("Dove gira il modello principale").rows();
    const customRow = placeRows.find((r) => text(r) === "Endpoint custom");
    assert.ok(customRow, `${harness} exposes Endpoint custom`);
    customRow.click();
    const form = chain.node.querySelector(".custom-endpoint-join");
    assert.ok(form, `${harness} opens inline endpoint form`);
    assert.equal(all(form, (n) => n.tagName === "button" && text(n).includes("OpenAI-compatibile")).length, 1, `${harness} allows OpenAI`);
    assert.equal(all(form, (n) => n.tagName === "button" && text(n).includes("Anthropic-compatibile")).length, 1, `${harness} allows Anthropic`);
  }

  // Muse and Antigravity stay subscription-only (no Dove gira place picker)
  for (const model of ["muse/muse-wonder-1.0", "gemini/claude-opus-5-5"]) {
    const { chain } = brain(ALL, { id: "ag_sub", name: "Sub", model });
    assert.equal(all(chain.node, (n) => n.tagName === "select" && n.getAttribute("aria-label") === "Dove gira il modello principale").length, 0, `${model} has no custom place`);
  }

  // Non-owner on Claude with 0 Anthropic endpoints sees no Dove gira step at all
  {
    const { chain } = brain({ ...ALL, currentUser: { id: "u_m", role: "member" } }, { id: "ag_m", name: "M", model: "claude/claude-opus-5-5" });
    assert.equal(all(chain.node, (n) => n.tagName === "select" && n.getAttribute("aria-label") === "Dove gira il modello principale").length, 0, "member with no compatible custom endpoints sees no Dove gira on Claude");
  }
});

test("non-owners cannot create custom endpoints inline in the agent model chain", () => {
  const memberEmpty = brain({ ...CORA_LOCAL, currentUser: { id: "u_2", role: "member" } }, { id: "ag_1", name: "Seb", model: "ollama/qwen3:8b" });
  assert.equal(memberEmpty.list("Dove gira il modello principale").rows().some((row) => text(row) === "Endpoint custom"), false, "member does not see empty Endpoint custom place");

  const memberWithExisting = brain({
    ...CORA_LOCAL,
    currentUser: { id: "u_2", role: "member" },
    customEndpoints: [{ id: "ep_111111111111", name: "Shared GPU", protocol: "openai", status: "ready" }],
    models: [
      ...CORA_LOCAL.models,
      { id: "custom/ep_111111111111/qwen-a", provider: "custom", endpointId: "ep_111111111111", protocol: "openai", via: "Shared GPU", label: "qwen-a", tools: true, usable: true },
    ],
  }, { id: "ag_1", name: "Seb", model: "custom/ep_111111111111/qwen-a" });
  assert.equal(memberWithExisting.list("Modello principale").actions().length, 0, "member sees no add-endpoint action row");
  assert.equal(all(memberWithExisting.chain.node, (node) => node.tagName === "button" && text(node).includes("Nuovo endpoint")).length, 0, "member sees no inline button");
});

test("owner can switch to Cora's harness and add a custom endpoint even when the instance has zero Cora/Ollama models", async () => {
  const { chain, list } = brain(CLAUDE, SEB);
  const coraChip = all(chain.node, (node) => node.tagName === "button" && node.className.includes("chain-harness") && text(node).includes("Harness di Cora"))[0];
  assert.ok(coraChip, "owner sees Cora's harness chip even on a Claude-only instance");
  coraChip.click();

  const place = list("Dove gira il modello principale");
  place.rows().find((row) => text(row) === "Endpoint custom").click();
  const form = chain.node.querySelector(".custom-endpoint-join");
  assert.ok(form, "inline endpoint form opens directly after switching from Claude to Cora -> Endpoint custom");

  all(form, (node) => node.tagName === "input" && node.getAttribute("aria-label") === "Nome endpoint")[0].value = "First Custom";
  all(form, (node) => node.tagName === "input" && node.getAttribute("aria-label") === "URL base")[0].value = "https://first.example.test/v1";
  all(form, (node) => node.tagName === "button" && text(node).includes("Salva endpoint"))[0].click();
  await settle();

  assert.equal(chain.primary().model, "custom/ep_aaaaaaaaaaa1/Qwen4-35B-A3B");
});
