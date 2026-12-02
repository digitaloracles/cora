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
  const state = { subscriptions: JSON.parse(JSON.stringify(data.subscriptions || [])) };
  const api = server(state);
  const panel = shimmed(panelHarness({ fetch: api.fetch }));
  panel.run(`S.data = ${JSON.stringify({ credentials: [], agents: [], keys: {}, currentUser: { id: "u_1", role: "owner" }, ...data })};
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
  assert.deepEqual(place.rows().map(text), ["Su questa macchina", "Ollama Cloud", "DeepSeek", "MartLLM", "Mistral"]);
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
    [["Su questa macchina", "chip"], ["Ollama Cloud", "ollama"], ["DeepSeek", "deepseek"], ["MartLLM", "grid"], ["Mistral", "mistral"]]);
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
    [["Su questa macchina", "chip"], ["DeepSeek", "deepseek"], ["Ollama Cloud", "ollama"], ["Claude", "claude"], ["ChatGPT", "openai"]],
    "Pi runs on this machine's Ollama too, first as for Hermes");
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
