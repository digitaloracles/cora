import assert from "node:assert/strict";
import { test } from "node:test";
import { panelHarness } from "./panel.js";

// NOT-188: DeepSeek Harness runs where Hermes runs with a key, because many providers sell DeepSeek's models for less.

const all = (node, match) => [...(match(node) ? [node] : []), ...node.children.flatMap((child) => all(child, match))];
const text = (node) => node.textContent.replace(/\s+/g, " ").trim();
// The chain lives in the page's own realm: its objects are compared by value.
const plain = (value) => JSON.parse(JSON.stringify(value));

const row = (id, label, extra = {}) => ({ id, provider: "deepseek", label, local: false, tools: true, vision: false, thinking: false, ...extra });
const MODELS = [
  row("deepseek/deepseek-flash", "DeepSeek V4.1 Flash", { thinking: true, efforts: ["off", "low", "high", "max"] }),
  row("deepseek/deepseek-v4-pro", "DeepSeek V4 Pro", { thinking: true, efforts: ["off", "high", "max"] }),
  row("deepseek/ollama/deepseek-v4.1-flash", "deepseek-v4.1-flash", { via: "Ollama Cloud", backend: "ollama", efforts: [] }),
  row("deepseek/martllm/deepseek/deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017", { via: "MartLLM", backend: "martllm", efforts: [] }),
  row("deepseek/mistral/deepseek-v4-1-flash-1017", "deepseek-v4-1-flash-1017", { via: "Mistral", backend: "mistral", efforts: [], context: 1048576 }),
  row("deepseek/mistral/mistral-small-latest", "mistral-small-latest", { via: "Mistral", backend: "mistral", efforts: [] }),
  row("deepseek/orcarouter/deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash", { via: "OrcaRouter", backend: "orcarouter", efforts: [] }),
];
const CREDENTIALS = [
  { id: "cr_mistral", provider: "mistral", label: "La mia Mistral" },
  { id: "cr_deepseek", provider: "deepseek", label: "La mia DeepSeek" },
];

/** An agent's model chain on a page, opened on its first link. */
function brain({ agent, models = MODELS }) {
  const state = { credentials: CREDENTIALS, agents: [], keys: { deepseek: true, mistral: true }, subscriptions: [], currentUser: { id: "u_1", role: "owner" },
    providers: { deepseek: true, deepseekInstalled: true, ollama: true, orcarouter: true }, models, settings: { defaultModel: "deepseek/deepseek-flash" } };
  const panel = panelHarness({ fetch: async () => new Response("{}") });
  panel.run(`S.data = ${JSON.stringify(state)};
    globalThis.Event = class { constructor(type, init = {}) { this.type = type; this.bubbles = Boolean(init.bubbles); } };`);
  const chain = panel.run("modelChain")(agent);
  panel.run("document").body.append(chain.node);
  chain.open();
  const select = (label) => all(chain.node, (node) => node.tagName === "select" && node.getAttribute("aria-label") === label)[0];
  const options = (label) => all(select(label), (node) => node.tagName === "option");
  const pick = (label, value) => {
    const list = select(label);
    assert.ok(list, `there is a list «${label}»`);
    list.value = value;
    list.dispatch("change");
  };
  const steps = () => chain.node.querySelectorAll(".chain-step").map((step) => text(step.querySelector(".label")));
  return { panel, chain, select, options, pick, steps };
}

test("DeepSeek Harness runs where Hermes runs with a key: DeepSeek, Ollama Cloud, MartLLM, Mistral and OrcaRouter, each with its models and its key", () => {
  const { chain, select, options, pick, steps } = brain({ agent: { id: "ag_1", model: "deepseek/deepseek-flash" } });
  assert.deepEqual(steps(), ["1 · Harness", "2 · Dove gira", "3 · Modello", "4 · Account"]);
  assert.deepEqual(options("Dove gira il modello principale").map((option) => [option.value, text(option)]),
    [["deepseek", "DeepSeek"], ["ollama", "Ollama Cloud"], ["martllm", "MartLLM"], ["mistral", "Mistral"], ["orcarouter", "OrcaRouter"], ["custom", "Endpoint custom"]]);
  assert.equal(select("Dove gira il modello principale").value, "deepseek", "an agent on DeepSeek's API opens there");
  assert.deepEqual(options("Modello principale").filter((option) => option.value).map((option) => option.value), ["deepseek/deepseek-flash", "deepseek/deepseek-v4-pro"]);
  assert.deepEqual(options("Account del modello principale").map((option) => text(option)), ["Chiave dello space", "La mia DeepSeek", "Aggiungi la tua chiave"]);

  // Mistral serves DeepSeek V4.1 Flash too: the place brings its first model, and the key is a Mistral one.
  pick("Dove gira il modello principale", "mistral");
  assert.equal(chain.primary().model, "deepseek/mistral/deepseek-v4-1-flash-1017");
  assert.deepEqual(options("Modello principale").filter((option) => option.value).map((option) => option.value), ["deepseek/mistral/deepseek-v4-1-flash-1017", "deepseek/mistral/mistral-small-latest"]);
  assert.deepEqual(options("Account del modello principale").map((option) => text(option)), ["Chiave dello space", "La mia Mistral", "Aggiungi la tua chiave"], "a DeepSeek key does not open Mistral");
  pick("Account del modello principale", "cr_mistral");
  assert.deepEqual(plain(chain.primary()), { model: "deepseek/mistral/deepseek-v4-1-flash-1017", subscriptionId: "", credentialId: "cr_mistral" });
  assert.match(text(chain.node.querySelector(".chain-head")), /deepseek-v4-1-flash-1017.*DeepSeek Harness · La mia Mistral/);

  // OrcaRouter runs on the space's router key: there is no key to pick.
  pick("Dove gira il modello principale", "orcarouter");
  assert.deepEqual(plain(chain.primary()), { model: "deepseek/orcarouter/deepseek/deepseek-v4.1-flash", subscriptionId: "", credentialId: "" });
  assert.deepEqual(steps(), ["1 · Harness", "2 · Dove gira", "3 · Modello"]);
});

test("a DeepSeek Harness link opens on the place it runs on, and OrcaRouter is a place only with its models", () => {
  for (const [model, place] of [["deepseek/ollama/deepseek-v4.1-flash", "ollama"], ["deepseek/martllm/deepseek/deepseek-v4.1-flash-1017", "martllm"], ["deepseek/mistral/mistral-small-latest", "mistral"], ["deepseek/deepseek-v4-pro", "deepseek"]]) {
    const { select } = brain({ agent: { id: "ag_1", model } });
    assert.equal(select("Dove gira il modello principale").value, place, model);
  }
  const { options } = brain({ agent: { id: "ag_1", model: "deepseek/deepseek-flash" }, models: MODELS.filter((model) => model.backend !== "orcarouter") });
  assert.deepEqual(options("Dove gira il modello principale").map((option) => option.value), ["deepseek", "ollama", "martllm", "mistral", "custom"], "no OrcaRouter key, no OrcaRouter");
});

test("in the panel's usage DeepSeek Harness counts under the provider whose space key it spends", () => {
  const panel = panelHarness({ fetch: async () => new Response("{}") });
  panel.run(`S.data = ${JSON.stringify({ settings: {}, agents: [
    { id: "a1", name: "Su DeepSeek", model: "deepseek/deepseek-flash" },
    { id: "a2", name: "Su Mistral", model: "deepseek/mistral/mistral-small-latest" },
    { id: "a3", name: "Su MartLLM", model: "deepseek/martllm/deepseek/deepseek-v4.1-flash" },
    { id: "a4", name: "Su MartLLM con la sua chiave", model: "deepseek/martllm/deepseek/deepseek-v4.1-flash", credentialId: "key_1" },
    { id: "a5", name: "Hermes su MartLLM", model: "hermes/martllm/qwen/qwen3-coder" },
    { id: "a6", name: "Su Ollama Cloud", model: "deepseek/ollama/deepseek-v4.1-flash" },
    { id: "a7", name: "Su Endpoint custom", model: "deepseek/custom/ep_1/qwen4" },
  ] })};`);
  const ids = (record) => plain(panel.run("quotaAgents")(record).map((agent) => agent.id));
  assert.deepEqual(ids({ server: true, provider: "deepseek" }), ["a1"], "dsh on Mistral or MartLLM spends no DeepSeek balance");
  assert.deepEqual(ids({ server: true, provider: "martllm" }), ["a3", "a5"], "the space's MartLLM balance, not a person's own key");
  assert.deepEqual(ids({ server: true, provider: "ollama" }), ["a6"], "the space's Ollama Cloud allowance");
});
