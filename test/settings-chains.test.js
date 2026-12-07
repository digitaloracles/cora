import assert from "node:assert/strict";
import { test } from "node:test";
import { waitFor } from "./helpers.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";
import { panelHarness } from "./panel.js";

const all = (node, match) => [...(match(node) ? [node] : []), ...node.children.flatMap((child) => all(child, match))];
const text = (node) => node.textContent.replace(/\s+/g, " ").trim();
const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const classed = (root, name) => all(root, (node) => node.className.split(" ").includes(name));

/** What a browser has and the panel's test page lacks: a change event, and removing an attribute. */
function shimmed(panel) {
  panel.run(`globalThis.Event = class { constructor(type, init = {}) { this.type = type; this.bubbles = Boolean(init.bubbles); } };
    Node.prototype.removeAttribute = function (key) { delete this.attributes[key]; };`);
  return panel;
}

/** The pick list labelled so under `root`, opened as a mouse opens it. */
function pickList(root, label) {
  const select = all(root, (node) => node.tagName === "select" && node.getAttribute("aria-label") === label)[0];
  assert.ok(select, `there is a list «${label}»`);
  const wrap = select.parent;
  wrap.querySelector(".search-select-pop").hidden = true;
  const button = wrap.querySelector(".search-select-button");
  button.dispatch("pointerdown", { pointerType: "mouse" });
  button.click();
  const rows = () => wrap.querySelectorAll(".search-select-option").filter((row) => !row.className.includes("search-select-action"));
  return { select, rows, actions: () => wrap.querySelectorAll(".search-select-action"), choose: (name) => rows().find((row) => text(row).startsWith(name)).click() };
}

/**
 * A model chosen from the model list labelled so. Its rows sit under their groups, which the test
 * page does not draw: the hidden native select takes the value and its change, as searchSelect does.
 */
function pickModel(root, label, id) {
  const select = all(root, (node) => node.tagName === "select" && node.getAttribute("aria-label") === label)[0];
  assert.ok(select, `there is a list «${label}»`);
  assert.ok(select.querySelectorAll("option").some((option) => option.value === id), `«${label}» offers ${id}`);
  select.value = id;
  select.dispatch("change");
}

/** The steps a link of a chain opened with: their labels, in order. */
const steps = (chain) => chain.querySelectorAll(".chain-step").map((step) => text(step.querySelector(".label")));

// The three chains of the space on a real Cora, saving through its own /api/settings. The CLIs are
// all missing, so the models are the fixture Ollama's: one on this machine and one in the cloud.
const NO_CLIS = { geminiBin: "/missing/agy", mistralBin: "/missing/vibe", qwenBin: "/missing/qwen", kimiBin: "/missing/kimi", piBin: "/missing/pi" };
const LOCAL = "ollama/test-model";
const CLOUD = "ollama/test-model-big:cloud";

async function openPage(f, hash, render) {
  const fetch = async (path, options = {}) => {
    const response = await f.request(f.admin, path, { method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
    return { ok: response.status < 400, status: response.status, statusText: "", json: async () => response.data };
  };
  const panel = shimmed(panelHarness({ fetch, hash }));
  const state = (await f.request(f.admin, "/api/state")).data;
  panel.run(`S.data = ${JSON.stringify(state)}; globalThis.history = { replaceState() {} }; ${render}`);
  return panel;
}

test("Il bibliotecario edits its model and backups with the agent's chain, and each change is in the server's settings at once", async (t) => {
  const f = await knowledgeWorld(NO_CLIS);
  t.after(f.close);
  const page = await openPage(f, "#/brain/bibliotecario", "renderBrain()");
  const chain = await waitFor(() => page.app.querySelector(".model-chain"), { what: "the librarian's chain" });
  const row = chain.parent.parent.parent;
  assert.equal(page.app.querySelectorAll(".model-chain").length, 1);
  assert.equal(page.app.querySelectorAll(".model-pick").length, 0, "no list with an id box under it any more");
  assert.match(text(row.querySelector(".set-text")), /^Modello e account/);
  const links = () => chain.querySelectorAll(".chain-link");
  assert.equal(links().length, 1);
  assert.match(text(links()[0].querySelector(".chain-head")), /Predefinito dell'istanza.*Principale/, "on a fresh space the librarian runs on the instance's default");
  assert.deepEqual(steps(chain), ["1 · Harness", "2 · Dove gira", "3 · Modello"], "the first link opens on the agent's steps: the Ollama models have no account to pick");
  assert.deepEqual(text(chain.querySelector(".chain-harnesses")), "Harness di Cora");
  assert.deepEqual(pickList(chain, "Dove gira il modello del bibliotecario").rows().map(text), ["Su questa macchina", "Ollama Cloud", "Endpoint custom"]);

  pickModel(chain, "Modello del bibliotecario", LOCAL);
  await waitFor(() => f.app.store.settings.brainModel === LOCAL, { what: "picked: saved, no Salva" });
  await waitFor(() => text(row.querySelector(".set-saved")) === "salvato", { what: "the row says salvato" });

  all(chain, (node) => node.tagName === "button" && text(node) === "Aggiungi riserva")[0].click();
  await waitFor(() => f.app.store.settings.brainBackups.length === 1, { what: "the backup saved" });
  assert.deepEqual(f.app.store.settings.brainBackups.map((entry) => entry.model), [CLOUD], "a backup added is saved, on another model of the same harness");
  assert.equal(links().length, 2);
  assert.deepEqual(steps(links()[1]), ["1 · Harness", "2 · Dove gira", "3 · Modello"], "a backup opens on the same steps");

  const grips = () => classed(chain, "chain-drag");
  grips()[1].dispatch("keydown", { key: "ArrowUp" });
  await waitFor(() => f.app.store.settings.brainModel === CLOUD, { what: "the backup moved to the top is the librarian's model now" });
  assert.deepEqual(f.app.store.settings.brainBackups.map((entry) => entry.model), [LOCAL], "and the old one its backup");
  assert.equal(page.run("document.activeElement"), grips()[0], "the moved link keeps the focus");

  all(links()[1], (node) => node.tagName === "button" && node.getAttribute("aria-label") === "Togli la riserva 1")[0].click();
  await waitFor(() => !f.app.store.settings.brainBackups.length, { what: "the bin removes it on the server too" });
  assert.equal(links().length, 1);
});

test("the decider and the instance's default model are the same chain: the decider without a default, the default alone", async (t) => {
  const f = await knowledgeWorld(NO_CLIS);
  t.after(f.close);
  f.app.store.updateSettings({ brainModel: CLOUD });
  const page = await openPage(f, "#/settings/regia", "renderSettings()");
  const pane = (id) => page.app.querySelectorAll(".rail-page").find((node) => node.attributes["data-page"] === id);
  const decider = pane("regia").querySelector(".model-chain");
  assert.ok(decider, "Regia → Decisore holds a chain");
  assert.equal(pane("regia").querySelectorAll(".model-pick").length, 0);
  const head = decider.querySelector(".chain-head");
  assert.match(text(head), /gpt-oss:20b.*Principale/);
  head.click();
  assert.deepEqual(steps(decider), ["1 · Harness", "2 · Dove gira", "3 · Modello"]);
  const models = all(decider, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Modello del decisore")[0];
  assert.ok(models.querySelectorAll("option").every((option) => option.value), "the decider has no instance default to fall back on");
  pickList(decider, "Dove gira il modello del decisore").choose("Su questa macchina");
  await waitFor(() => f.app.store.settings.decisionModel === LOCAL, { what: "another place brings its first model, saved at once" });
  assert.equal(f.app.store.settings.brainModel, CLOUD, "the librarian's own model is left alone");
  assert.ok(all(decider, (node) => node.tagName === "button" && text(node) === "Aggiungi riserva").length, "the decider has backups of its own");

  const fallback = pane("modelli").querySelector(".model-chain");
  assert.ok(fallback, "Modelli e sonno → Modello predefinito is the same chain");
  assert.equal(pane("modelli").querySelectorAll(".model-pick").length, 0);
  assert.equal(classed(fallback, "chain-drag").length, 0, "one model alone has nothing to reorder");
  assert.equal(classed(fallback, "chain-n").length, 0);
  assert.doesNotMatch(text(fallback), /Principale|Aggiungi riserva/);
  assert.ok(text(pane("modelli")).includes("non risponde su questa macchina"), "the default the fixture starts with does not answer here");
  fallback.querySelector(".chain-head").click();
  assert.deepEqual(steps(fallback), ["1 · Harness", "2 · Dove gira", "3 · Modello"], "no Account step");
  pickModel(fallback, "Modello predefinito", CLOUD);
  await waitFor(() => f.app.store.settings.defaultModel === CLOUD, { what: "the default model saved" });
  await waitFor(() => !text(pane("modelli")).includes("non risponde su questa macchina"), { what: "the warning goes once the default answers" });
});

// The chain of a Settings row on its own, against a server that keeps the settings as Cora does
// and answers each save; `refuse` makes the next save fail.
const MODELS = [
  { id: "claude/claude-opus-5-5", provider: "claude", label: "Opus 5.5", tools: true },
  { id: "claude/claude-sonnet-5-5", provider: "claude", label: "Sonnet 5.5", tools: true },
  { id: "ollama/gpt-oss:20b", provider: "ollama", label: "gpt-oss 20b", tools: true, local: false },
  { id: "ollama/qwen3:14b", provider: "ollama", label: "qwen3 14b", tools: true, local: false },
  { id: "mistral/mistral-large-4-0", provider: "mistral", label: "Mistral Large 4", tools: true },
];
const SUBSCRIPTIONS = [
  { id: "sub_aaaaaaaaaaaa", provider: "claude", label: "Claude", email: "seb@example.test", status: "ready" },
  { id: "sub_bbbbbbbbbbbb", provider: "claude", label: "Claude", email: "buzz@example.test", status: "ready" },
];

function librarian(changes = {}) {
  const settings = { defaultModel: "claude/claude-opus-5-5", brainModel: "", brainSubscriptionId: "", brainCredentialId: "", brainBackups: [], decisionModel: "ollama/gpt-oss:20b", decisionBackups: [], ...changes };
  const saves = [];
  let refuse = false;
  const reply = (data, status = 200) => ({ ok: status < 400, status, statusText: "fixture", json: async () => JSON.parse(JSON.stringify(data)) });
  const fetch = async (url, { method = "GET", body } = {}) => {
    if (url === "/api/settings" && method === "PUT") {
      const change = JSON.parse(body);
      saves.push(change);
      if (refuse) { refuse = false; return reply({ error: "salvataggio rifiutato" }, 400); }
      Object.assign(settings, change);
      return reply(settings);
    }
    return reply({});
  };
  const panel = shimmed(panelHarness({ fetch }));
  panel.run(`S.data = ${JSON.stringify({ models: MODELS, providers: { claude: true, mistral: true, ollama: true }, subscriptions: SUBSCRIPTIONS, credentials: [], agents: [], keys: {}, currentUser: { id: "u_1", role: "owner" }, settings })};`);
  const row = panel.run(`setRow("Modello e account", "", null, { stack: true })`);
  const chain = panel.run("settingsChain")(row, { keys: { model: "brainModel", subscription: "brainSubscriptionId", credential: "brainCredentialId", backups: "brainBackups" }, reserves: 3,
    labels: { place: "Dove gira il modello del bibliotecario", model: "Modello del bibliotecario", account: "Account del bibliotecario" } });
  row.append(chain.node);
  panel.run("document").body.append(row);
  const links = () => chain.node.querySelectorAll(".chain-link");
  return { panel, chain, row, links, grips: () => classed(chain.node, "chain-drag"), shown: () => [chain.model(), ...chain.fallbacks().map((entry) => entry.model)], saves, settings, refuse: () => { refuse = true; } };
}

const THREE = [{ model: "ollama/gpt-oss:20b" }, { model: "ollama/qwen3:14b" }, { model: "mistral/mistral-large-4-0" }].map((entry) => ({ ...entry, subscriptionId: "", credentialId: "" }));

test("the librarian's Account step is the agent's: the server's account, the connected ones, then «Collega un altro account»", async () => {
  const page = librarian({ brainModel: "claude/claude-opus-5-5" });
  page.links()[0].querySelector(".chain-head").click();
  assert.deepEqual(steps(page.chain.node), ["1 · Harness", "2 · Dove gira", "3 · Modello", "4 · Account"]);
  const account = pickList(page.chain.node, "Account del bibliotecario");
  assert.deepEqual(account.rows().map(text), ["Account del server", "seb@example.test · Collegata", "buzz@example.test · Collegata"]);
  assert.deepEqual(account.actions().map(text), ["Collega un altro account"]);
  account.choose("buzz@example.test");
  await settle();
  assert.deepEqual(page.saves.at(-1), { brainModel: "claude/claude-opus-5-5", brainSubscriptionId: "sub_bbbbbbbbbbbb", brainCredentialId: "", brainBackups: [] }, "the account is saved with its model");
  assert.equal(text(page.row.querySelector(".set-saved")), "salvato");
});

test("a backup dragged with a finger to the top answers first, and a drag that ends where it started saves nothing", async () => {
  const page = librarian({ brainModel: "claude/claude-opus-5-5", brainBackups: THREE });
  // Where the links sit on the page: 60px tall, 70px apart.
  const place = () => page.links().forEach((node, at) => { node.getBoundingClientRect = () => ({ top: at * 70, height: 60 }); });
  const drag = (from, y) => {
    place();
    const grip = page.grips()[from];
    grip.dispatch("pointerdown", { pointerType: "touch", pointerId: 1, clientY: from * 70 + 30 });
    assert.ok(page.links()[from].classList.contains("dragging"), "the link being dragged fades");
    grip.dispatch("pointermove", { pointerId: 1, clientY: y });
    const marked = page.links().findIndex((node) => node.classList.contains("drop-before"));
    grip.dispatch("pointerup", { pointerId: 1, clientY: y });
    return marked;
  };
  assert.equal(drag(3, 5), 0, "a line shows it lands before the first one");
  await settle();
  assert.deepEqual(page.shown(), ["mistral/mistral-large-4-0", "claude/claude-opus-5-5", "ollama/gpt-oss:20b", "ollama/qwen3:14b"]);
  assert.equal(page.settings.brainModel, "mistral/mistral-large-4-0");
  assert.deepEqual(page.settings.brainBackups.map((entry) => entry.model), ["claude/claude-opus-5-5", "ollama/gpt-oss:20b", "ollama/qwen3:14b"]);
  assert.equal(page.links().filter((node) => /dragging|drop-/.test(node.className)).length, 0, "no link keeps the drag marks");
  const before = page.saves.length;
  drag(2, 170);
  await settle();
  assert.equal(page.saves.length, before, "nothing moved, nothing saved");
  assert.equal(all(page.chain.node, (node) => node.tagName === "button" && text(node) === "Aggiungi riserva").length, 0, "three backups: no room for a fourth");
});

test("when a change cannot be saved, the chain goes back to what is saved, the focus stays on the link that could not move and the reason shows", async () => {
  const page = librarian({ brainModel: "claude/claude-opus-5-5", brainBackups: THREE });
  page.refuse();
  page.grips()[2].dispatch("keydown", { key: "ArrowUp" });
  assert.deepEqual(page.shown().slice(1, 3), ["ollama/qwen3:14b", "ollama/gpt-oss:20b"], "the chain shows the move before the server answers");
  await settle();
  assert.deepEqual(page.settings.brainBackups.map((entry) => entry.model), THREE.map((entry) => entry.model), "nothing changed on the server");
  assert.deepEqual(page.shown(), ["claude/claude-opus-5-5", ...THREE.map((entry) => entry.model)], "the chain shows the saved order again");
  assert.equal(page.panel.run("document.activeElement"), page.grips()[2], "the focus stays where the link still is");
  assert.match(page.panel.run("document").body.querySelector(".toast").textContent, /salvataggio rifiutato/);
});

test("a librarian on the instance's default keeps it when a backup goes above: the default's id is written in", async () => {
  const page = librarian({ brainBackups: [THREE[0]] });
  assert.equal(page.chain.model(), "", "the librarian runs on the instance's default");
  page.grips()[0].dispatch("keydown", { key: "ArrowUp" });
  await settle();
  assert.equal(page.settings.brainModel, "ollama/gpt-oss:20b");
  assert.deepEqual(page.settings.brainBackups.map((entry) => entry.model), ["claude/claude-opus-5-5"], "the default it ran on is its first backup, not lost");
});
