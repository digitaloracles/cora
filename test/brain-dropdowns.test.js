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
    if (url === "/api/subscriptions/resident/check" && method === "POST") {
      if (state.residentConnectsOnCheck) {
        for (const item of state.subscriptions) if (item.resident) Object.assign(item, { status: "ready", email: "server@example.test" });
      }
      return reply({ ok: true });
    }
    let match = /^\/api\/subscriptions\/(sub_\w+)\/(login|code|cancel|key)$/.exec(url);
    if (match) {
      const record = state.subscriptions.find((item) => item.id === match[1]);
      if (match[2] === "login") Object.assign(record, { status: "connecting", login: { url: "https://claude.ai/oauth/authorize?fixture", manualCode: true } });
      if (match[2] === "code") Object.assign(record, { status: "ready", login: null, email: record.email || "reconnected@example.test" });
      if (match[2] === "cancel") Object.assign(record, { status: "disconnected", login: null });
      if (match[2] === "key") {
        if (payload?.key === "bad-key") return reply({ error: "Mistral non accetta questa chiave" }, 400);
        Object.assign(record, { status: "ready", email: record.email || "La-Plateforme" });
      }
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
    if (url === "/api/models/refresh" && method === "POST") {
      if (state.refreshError) return reply({ error: state.refreshError }, 502);
      if (Array.isArray(state.modelsAfterRefresh)) state.models = state.modelsAfterRefresh;
      return reply({ models: state.models, providers: state.providers, ollamaCloud: state.ollamaCloud || { signedIn: false, signinUrl: "" }, customEndpoints: state.customEndpoints || [] });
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

const EXPIRED_CLAUDE = {
  providers: { claude: true, mistral: true },
  models: [
    { id: "claude/claude-opus-5-5", provider: "claude", label: "Opus 5.5", tools: true },
    { id: "mistral/mistral-large-4-0", provider: "mistral", label: "Mistral Large 4", tools: true },
  ],
  subscriptions: [
    { id: "sub_000000000000", provider: "claude", resident: true, label: "Claude", status: "disconnected" },
    { id: "sub_111111111111", provider: "claude", label: "Claude", email: "sebastiano@dopamina.it", status: "disconnected" },
    { id: "sub_222222222222", provider: "claude", label: "Claude", email: "buzz@dopamina.it", status: "disconnected" },
    { id: "sub_333333333333", provider: "claude", label: "Claude", email: "", status: "error" },
  ],
  settings: { defaultModel: "claude/claude-opus-5-5", useResidentSubscriptions: true },
};

test("expired Claude subscription selected on an agent can be reconnected inline below the Account picker without creating a duplicate", async () => {
  const { chain, api, join } = brain(EXPIRED_CLAUDE, { id: "ag_1", name: "Agent", model: "claude/claude-opus-5-5", subscriptionId: "sub_222222222222" });
  const summary = chain.node.querySelector(".chain-summary");
  assert.match(text(summary), /Da collegare/, "collapsed header badges a disconnected subscription");

  const notice = chain.node.querySelector(".account-reconnect");
  assert.ok(notice, "selected disconnected subscription shows inline reconnect strip");
  assert.match(text(notice), /buzz@dopamina\.it/);
  const reconnectBtn = all(notice, (node) => node.tagName === "button" && text(node).includes("Ricollega"))[0];
  assert.ok(reconnectBtn, "inline strip has Ricollega button");

  reconnectBtn.click();
  await settle();
  assert.equal(api.calls.filter((call) => call.method === "POST" && call.url === "/api/subscriptions").length, 0, "reconnecting never creates a new subscription record");
  assert.ok(api.calls.some((call) => call.method === "POST" && call.url === "/api/subscriptions/sub_222222222222/login"), "starts login on the existing subscription id");
  assert.equal(chain.node.querySelector(".account-reconnect"), null, "warning strip hides while inline login is open");
  assert.ok(join(), "inline login steps open under the Account list");
  assert.match(text(join()), /Ricollega buzz@dopamina\.it/);
  assert.match(text(join()), /Apri Claude/);

  const codeField = all(join(), (node) => node.tagName === "input" && node.getAttribute("aria-label") === "Codice di autorizzazione")[0];
  codeField.value = "auth-code-fixture";
  codeField.dispatch("input");
  all(join(), (node) => node.tagName === "button" && text(node).includes("Completa collegamento"))[0].click();
  await settle();

  assert.ok(api.calls.some((call) => call.method === "POST" && call.url === "/api/subscriptions/sub_222222222222/code" && call.body?.code === "auth-code-fixture"));
  assert.equal(join(), null, "inline login closes once ready");
  assert.equal(chain.node.querySelector(".account-reconnect"), null, "reconnect notice disappears once ready");
  assert.equal(chain.primary().subscriptionId, "sub_222222222222");
  const select = all(chain.node, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Account del modello principale")[0];
  assert.match(text(select.selectedOptions[0]), /buzz@dopamina\.it · Collegata/);
  assert.doesNotMatch(text(chain.node.querySelector(".chain-summary")), /Da collegare/);
});

test("every expired managed Claude subscription in the Account dropdown exposes an inline Ricollega row button (never on the resident row) and picks it when ready", async () => {
  const { chain, api, list, join, runTimers, state } = brain(EXPIRED_CLAUDE, { id: "ag_1", name: "Agent", model: "claude/claude-opus-5-5", subscriptionId: "sub_222222222222" });
  const account = list("Account del modello principale");
  const rowButtons = account.wrap.querySelectorAll(".search-select-row-action");
  assert.equal(rowButtons.length, 3, "only the 3 managed disconnected/error accounts carry a Ricollega row button, not Account del server");
  assert.deepEqual(rowButtons.map((btn) => btn.getAttribute("aria-label")), [
    "Ricollega: sebastiano@dopamina.it · Da collegare",
    "Ricollega: buzz@dopamina.it · Da collegare",
    "Ricollega: Claude · Accesso non riuscito",
  ]);
  // Option rows stay cleanly selectable without nested buttons inside role=option
  assert.ok(account.rows().every((opt) => opt.querySelectorAll("button").length === 0), "no buttons nested inside role=option");

  rowButtons[0].click();
  await settle();
  assert.equal(account.wrap.querySelector(".search-select-pop").hidden, true, "dropdown closes on row Ricollega click");
  assert.equal(api.calls.filter((call) => call.method === "POST" && call.url === "/api/subscriptions").length, 0);
  assert.ok(api.calls.some((call) => call.method === "POST" && call.url === "/api/subscriptions/sub_111111111111/login"));
  assert.match(text(join()), /Ricollega sebastiano@dopamina\.it/);
  assert.equal(chain.primary().subscriptionId, "sub_222222222222", "keeps previous account until reconnected one becomes ready");

  state.subscriptions.find((item) => item.id === "sub_111111111111").status = "ready";
  await runTimers();
  assert.equal(join(), null);
  assert.equal(chain.primary().subscriptionId, "sub_111111111111", "reconnected account is selected once ready");
});

test("cancelling or abandoning an inline reconnect calls /cancel and never deletes the existing subscription", async () => {
  const { chain, api, join, state } = brain(EXPIRED_CLAUDE, { id: "ag_1", name: "Agent", model: "claude/claude-opus-5-5", subscriptionId: "sub_222222222222" });
  all(chain.node.querySelector(".account-reconnect"), (node) => node.tagName === "button" && text(node).includes("Ricollega"))[0].click();
  await settle();
  assert.ok(join());

  all(join(), (node) => node.tagName === "button" && text(node).trim() === "Annulla")[0].click();
  await settle();
  assert.ok(api.calls.some((call) => call.method === "POST" && call.url === "/api/subscriptions/sub_222222222222/cancel"));
  assert.equal(api.calls.filter((call) => call.method === "DELETE").length, 0, "existing subscription is never deleted on Annulla");
  assert.ok(state.subscriptions.some((item) => item.id === "sub_222222222222"), "existing subscription remains in state");
  assert.equal(join(), null);
  assert.ok(chain.node.querySelector(".account-reconnect"), "warning strip returns after cancel");

  // Re-open and abandon by switching account
  all(chain.node.querySelector(".account-reconnect"), (node) => node.tagName === "button" && text(node).includes("Ricollega"))[0].click();
  await settle();
  assert.ok(join());
  const select = all(chain.node, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Account del modello principale")[0];
  select.value = "sub_111111111111";
  select.dispatch("change");
  await settle();
  assert.equal(api.calls.filter((call) => call.method === "DELETE").length, 0, "existing subscription is never deleted on abandon");
  assert.equal(api.calls.filter((call) => call.method === "POST" && call.url === "/api/subscriptions/sub_222222222222/cancel").length, 2, "abandon cancels the pending login");
});

test("connecting subscription auto-resumes inline and subscriptionLoginActive keeps .account-join alive across visibilitychange", async () => {
  const connectingState = {
    ...EXPIRED_CLAUDE,
    subscriptions: [
      { id: "sub_222222222222", provider: "claude", label: "Claude", email: "buzz@dopamina.it", status: "connecting", login: { url: "https://claude.ai/oauth/authorize?resume", manualCode: true } },
    ],
  };
  const { panel, chain, api, join, state } = brain(connectingState, { id: "ag_1", name: "Agent", model: "claude/claude-opus-5-5", subscriptionId: "sub_222222222222" });
  await settle();
  assert.equal(api.calls.filter((call) => call.url.endsWith("/login")).length, 0, "resuming a connecting login does not restart /login");
  assert.ok(join(), "connecting subscription auto-opens its inline login steps");
  assert.match(text(join()), /Apri Claude/);
  assert.equal(panel.run("subscriptionLoginActive()"), true, "subscriptionLoginActive guards .account-join on visibilitychange");

  // Simulate state becoming ready while user was in the OAuth tab, then returning (refreshSubscriptionViews)
  state.subscriptions[0].status = "ready";
  state.subscriptions[0].login = null;
  panel.run("S.data.subscriptions")[0].status = "ready";
  panel.run("S.data.subscriptions")[0].login = null;
  panel.run("refreshSubscriptionViews()");
  assert.equal(join(), null, "refreshSubscriptionViews closes .account-join once ready");
  assert.equal(chain.primary().subscriptionId, "sub_222222222222");
});

test("disconnected resident server account offers inline Connect another account and owner-only Ricontrolla", async () => {
  const owner = brain({ ...EXPIRED_CLAUDE, residentConnectsOnCheck: true }, { id: "ag_1", name: "Agent", model: "claude/claude-opus-5-5", subscriptionId: "" });
  const ownerNotice = owner.chain.node.querySelector(".account-reconnect");
  assert.ok(ownerNotice, "disconnected resident shows notice");
  assert.match(text(ownerNotice), /account del server/i);
  const recheckBtn = all(ownerNotice, (node) => node.tagName === "button" && text(node).includes("Ricontrolla"))[0];
  assert.ok(recheckBtn, "owner sees Ricontrolla");
  recheckBtn.click();
  await settle();
  assert.ok(owner.api.calls.some((call) => call.method === "POST" && call.url === "/api/subscriptions/resident/check"));
  assert.equal(owner.chain.node.querySelector(".account-reconnect"), null, "notice clears once resident becomes ready");

  const member = brain({ ...EXPIRED_CLAUDE, currentUser: { id: "u_2", role: "member" } }, { id: "ag_2", name: "M", model: "claude/claude-opus-5-5", subscriptionId: "" });
  const memberNotice = member.chain.node.querySelector(".account-reconnect");
  assert.ok(memberNotice);
  assert.equal(all(memberNotice, (node) => node.tagName === "button" && text(node).includes("Ricontrolla")).length, 0, "member does not see owner-only Ricontrolla");
  assert.ok(all(memberNotice, (node) => node.tagName === "button" && text(node).includes("Collega un altro account"))[0], "member can connect another account inline");
});

test("expired Mistral subscription can be reconnected in place with an API key without creating or deleting records", async () => {
  const mistralData = {
    ...EXPIRED_CLAUDE,
    subscriptions: [{ id: "sub_444444444444", provider: "mistral", label: "Mistral", email: "ops@example.test", status: "disconnected" }],
  };
  const { chain, api, join, state } = brain(mistralData, { id: "ag_m", name: "Mistral", model: "mistral/mistral-large-4-0", subscriptionId: "sub_444444444444" });
  const notice = chain.node.querySelector(".account-reconnect");
  assert.ok(notice);
  all(notice, (node) => node.tagName === "button" && text(node).includes("Usa una chiave API"))[0].click();
  await settle();
  assert.ok(join());
  assert.match(text(join()), /Ricollega ops@example\.test/);
  const keyField = all(join(), (node) => node.tagName === "input" && node.getAttribute("type") === "password")[0];
  keyField.value = "bad-key";
  keyField.dispatch("input");
  all(join(), (node) => node.tagName === "button" && node.className.includes("subscription-key-submit"))[0].click();
  await settle();
  assert.equal(api.calls.filter((call) => call.method === "DELETE").length, 0, "failed key check never deletes existing subscription");
  assert.ok(state.subscriptions.some((item) => item.id === "sub_444444444444"));

  keyField.value = "good-mistral-key";
  keyField.dispatch("input");
  all(join(), (node) => node.tagName === "button" && node.className.includes("subscription-key-submit"))[0].click();
  await settle();
  assert.equal(api.calls.filter((call) => call.method === "POST" && call.url === "/api/subscriptions").length, 0);
  assert.ok(api.calls.some((call) => call.method === "POST" && call.url === "/api/subscriptions/sub_444444444444/key" && call.body?.key === "good-mistral-key"));
  assert.equal(join(), null);
  assert.equal(chain.primary().subscriptionId, "sub_444444444444");
});

test("inline reconnect labels and notices translate cleanly in English", async () => {
  const state = JSON.parse(JSON.stringify({ credentials: [], agents: [], keys: {}, customEndpoints: [], currentUser: { id: "u_1", role: "owner" }, ...EXPIRED_CLAUDE }));
  const api = server(state);
  const panel = shimmed(panelHarness({ fetch: api.fetch, language: "en" }));
  panel.run(`S.data = ${JSON.stringify(state)}; globalThis.__timers = []; globalThis.setTimeout = (fn) => { globalThis.__timers.push(fn); return globalThis.__timers.length; };`);
  const chain = panel.run("modelChain")({ id: "ag_en", name: "Agent", model: "claude/claude-opus-5-5", subscriptionId: "sub_222222222222" });
  panel.run("document").body.append(chain.node);
  chain.open();
  const notice = chain.node.querySelector(".account-reconnect");
  assert.ok(notice);
  assert.match(text(notice), /buzz@dopamina\.it needs to be connected\. Reconnect it/);
  assert.match(text(notice), /Reconnect/);

  const select = all(chain.node, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Account of the main model")[0];
  const wrap = select.parent;
  wrap.querySelector(".search-select-pop").hidden = true;
  wrap.querySelector(".search-select-button").click();
  const rowButtons = wrap.querySelectorAll(".search-select-row-action");
  assert.equal(rowButtons.length, 3);
  assert.equal(text(rowButtons[0]).trim(), "Reconnect");
});

test("model selector refresh button calls POST /api/models/refresh, surfaces newly discovered Claude models, and updates reasoning efforts", async () => {
  const initialModels = [
    { id: "claude/claude-opus-5-5", provider: "claude", label: "Opus 5.5", tools: true, vision: true, thinking: true, efforts: ["low", "medium", "high", "xhigh", "max"] },
    { id: "claude/claude-haiku-5-5", provider: "claude", label: "Haiku 5.5", tools: true, vision: true, thinking: true, efforts: ["off", "low", "medium", "high"] },
  ];
  const refreshedModels = [
    { id: "claude/claude-opus-5-6", provider: "claude", label: "Opus 5.6", tools: true, vision: true, thinking: true, efforts: ["low", "medium", "high", "xhigh", "max"] },
    { id: "claude/claude-sonnet-5-6", provider: "claude", label: "Sonnet 5.6", tools: true, vision: true, thinking: true, efforts: ["low", "medium", "high", "xhigh", "max"] },
    { id: "claude/claude-haiku-5-5", provider: "claude", label: "Haiku 5.5", tools: true, vision: true, thinking: true, efforts: ["off", "low", "medium", "high"] },
  ];
  const data = {
    settings: { defaultModel: "claude/claude-opus-5-5" },
    providers: { claude: true },
    models: initialModels,
    modelsAfterRefresh: refreshedModels,
    subscriptions: [{ id: "sub_ready1111111", provider: "claude", label: "Claude", email: "seb@example.test", status: "ready" }],
  };
  const { chain, api, panel } = brain(data, { id: "ag_claude", name: "Radix", model: "claude/claude-opus-5-5", subscriptionId: "sub_ready1111111" });
  const refreshBtn = chain.node.querySelector(".chain-refresh");
  assert.ok(refreshBtn, "refresh button is rendered in the Modello step header");
  assert.match(text(refreshBtn), /Aggiorna modelli/);

  // Before refresh, Opus 5.6 is not in the selector options.
  const modelSelectBefore = all(chain.node, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Modello principale")[0];
  assert.ok(!all(modelSelectBefore, (node) => node.tagName === "option" && node.value === "claude/claude-opus-5-6").length);

  refreshBtn.click();
  await settle();

  const call = api.calls.find((entry) => entry.method === "POST" && entry.url === "/api/models/refresh");
  assert.ok(call, "POST /api/models/refresh called");
  assert.equal(call.body.harness, "claude");

  const modelSelectAfter = all(chain.node, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Modello principale")[0];
  const optionPairs = all(modelSelectAfter, (node) => node.tagName === "option").map((opt) => [opt.value, text(opt).trim()]);
  assert.ok(optionPairs.some(([val, lbl]) => val === "claude/claude-opus-5-6" && lbl.includes("Opus 5.6")), "Opus 5.6 appears immediately after refresh");
  assert.ok(optionPairs.some(([val, lbl]) => val === "claude/claude-sonnet-5-6" && lbl.includes("Sonnet 5.6")), "Sonnet 5.6 appears immediately after refresh");

  // English localization check.
  const enState = JSON.parse(JSON.stringify({ credentials: [], agents: [], keys: {}, customEndpoints: [], currentUser: { id: "u_1", role: "owner" }, ...data }));
  const enApi = server(enState);
  const enPanel = shimmed(panelHarness({ fetch: enApi.fetch, language: "en" }));
  enPanel.run(`S.data = ${JSON.stringify(enState)}; globalThis.__timers = []; globalThis.setTimeout = (fn) => { globalThis.__timers.push(fn); return globalThis.__timers.length; };`);
  const enChain = enPanel.run("modelChain")({ id: "ag_en_refresh", name: "Agent", model: "claude/claude-opus-5-5", subscriptionId: "sub_ready1111111" });
  enPanel.run("document").body.append(enChain.node);
  enChain.open();
  assert.match(text(enChain.node.querySelector(".chain-refresh")), /Refresh models/);

  // SSE-driven redraw on an open .model-chain updates options without needing manual reload.
  const sseBox = panel.run("document").querySelector(".model-chain");
  panel.run(`S.data.models.push({ id: "claude/claude-fable-5-3", provider: "claude", label: "Fable 5.3", tools: true, vision: true, thinking: true, efforts: ["low", "medium", "high"] }); refreshHarnessViews();`);
  const modelSelectSse = all(sseBox, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Modello principale")[0];
  assert.ok(all(modelSelectSse, (node) => node.tagName === "option" && node.value === "claude/claude-fable-5-3").length, "SSE models update redraws open modelChain");
});
