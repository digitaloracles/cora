import assert from "node:assert/strict";
import { test } from "node:test";
import { panelHarness } from "./panel.js";

// NOT-187: the model chain shows again what the Brain showed for this machine before the chain
// (machine card, Ollama setup, what fits, the list to download) and the Ollama Cloud pairing.

const all = (node, match) => [...(match(node) ? [node] : []), ...node.children.flatMap((child) => all(child, match))];
const text = (node) => node.textContent.replace(/\s+/g, " ");
const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const GB = 1e9;
const URL_A = "http://127.0.0.1:11434";
const URL_B = "http://127.0.0.1:11435";

const CATALOG = [
  { name: "qwen3.5:4b", size: 3.3 * GB, context: 262144, tools: true, vision: true, thinking: true, about: "Qwen, piccolo con ragionamento" },
  { name: "corto:7b", size: 4 * GB, context: 32768, tools: true, about: "Meta, generalista" },
  { name: "qwen3.5:27b", size: 17 * GB, context: 262144, tools: true, vision: true, thinking: true, about: "Qwen, il più forte sotto i 20 GB" },
  { name: "qwen3.5:35b", size: 22 * GB, context: 262144, tools: true, vision: true, thinking: true, about: "Qwen, MoE veloce" },
  { name: "gpt-oss:120b", size: 65 * GB, context: 131072, tools: true, thinking: true, about: "OpenAI, il più grande" },
];
const SETUP = { installed: true, running: true, installable: true, command: "curl -fsSL https://ollama.com/install.sh | sh" };
const INSTALLED = [
  { name: "qwen3.5:9b", size: 6.6 * GB, local: true, completion: true, tools: true, vision: true, context: 262144 },
  { name: "llama3.3:70b", size: 42.5 * GB, local: true, completion: true, tools: true, context: 131072 },
];
const host = (extra = {}) => ({ url: URL_A, label: "", gpu: "", local: true, reachable: true, version: "0.13.1", models: INSTALLED, loaded: [{ name: "qwen3.5:9b", size: 7.4 * GB, vram: 7.4 * GB }], ...extra });
const hardware = ({ gpus = [], hosts = [host()], machine = { platform: "darwin", arch: "arm64", cpu: "Apple M1 Max", cores: 10, ram: 65536 }, setup = SETUP } = {}) => ({
  gpus, hosts, machine, catalog: CATALOG, loaded: hosts[0]?.loaded || [],
  ollama: { url: hosts[0]?.url || "", local: true, reachable: Boolean(hosts[0]?.reachable), version: hosts[0]?.version || "", setup },
});
const M1_MAX = { index: 0, uuid: "apple-silicon", name: "Apple M1 Max", memoryTotal: 49152, memoryUsed: 9216, load: 6, unified: true, ram: 65536, gpuCores: 32 };
const MAC = hardware({ gpus: [M1_MAX] });
const local = (prefix, list = INSTALLED) => list.map((model) => ({ id: `${prefix}/${model.name}`, provider: prefix, label: model.name, local: true, size: model.size, tools: true, vision: Boolean(model.vision) }));
const CLOUD_MODEL = { id: "ollama/gpt-oss:120b-cloud", provider: "ollama", label: "gpt-oss:120b-cloud", local: false, tools: true, usable: false, reason: "questa macchina non è collegata a Ollama Cloud" };
const DATA = {
  providers: { ollama: true, ollamaLocal: true, hermes: true, pi: true, orcarouter: true },
  models: [...local("ollama"), CLOUD_MODEL, ...local("hermes"), ...local("pi/local").map((model) => ({ ...model, provider: "pi" })), { id: "orcarouter/deepseek/deepseek-v4.1-flash", provider: "orcarouter", label: "deepseek-v4.1-flash", tools: true }],
  ollamaCloud: { signedIn: false, signinUrl: "https://ollama.com/connect?name=fixture" },
  settings: { defaultModel: "ollama/qwen3.5:9b" },
};

/** An agent's model chain on a page, against a server that answers for this machine as `machine` says. */
function brain({ machine = MAC, data = {}, agent, options = {}, role = "owner" }) {
  const calls = [];
  const state = { credentials: [], agents: [], keys: {}, subscriptions: [], currentUser: { id: "u_1", role }, ...DATA, ...data };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetch = async (url, { method = "GET", body } = {}) => {
    calls.push({ method, url, body: body ? JSON.parse(body) : undefined });
    if (url === "/api/hardware") return reply(typeof machine === "function" ? machine() : machine);
    if (url === "/api/state") return reply(state);
    if (url === "/api/ollama/pull") return reply({ started: true }, 202);
    if (url === "/api/ollama/install") return reply({ started: true, action: JSON.parse(body).action }, 202);
    return reply({});
  };
  const panel = panelHarness({ fetch });
  panel.run(`S.data = ${JSON.stringify(state)}; globalThis.confirm = () => true;
    globalThis.Event = class { constructor(type, init = {}) { this.type = type; this.bubbles = Boolean(init.bubbles); } };`);
  const chain = panel.run("modelChain")(agent, options);
  panel.run("document").body.append(chain.node);
  chain.open();
  const select = (label) => all(chain.node, (node) => node.tagName === "select" && node.getAttribute("aria-label") === label)[0];
  /** Picks a value in a pick list the way a click on its row does. */
  const pick = (label, value) => {
    const list = select(label);
    assert.ok(list, `there is a list «${label}»`);
    list.value = value;
    list.dispatch("change");
  };
  /** What the event stream brings: a download's or an install's progress. */
  const hear = (event) => panel.run(`S.events = S.events || {}; (${(entry) => {
    for (const ear of [...OLLAMA_HEARD.pull, ...OLLAMA_HEARD.setup]) if (ear.node.isConnected) ear.fn(entry);
  }})(${JSON.stringify(event)})`);
  const options_ = (label) => all(select(label), (node) => node.tagName === "option");
  const button = (label) => all(chain.node, (node) => node.tagName === "button" && text(node).trim() === label)[0];
  return { panel, chain, calls, select, pick, hear, options: options_, button, body: () => chain.node.querySelector(".chain-body") };
}
const badges = (option) => JSON.parse(option.getAttribute("data-badges") || "[]");

test("on an Apple M chip the place «Su questa macchina» shows the Mac, what each model makes of it, and a list from Ollama to download, never a name to type", async () => {
  const { chain, calls, select, options, button, hear, body } = brain({ agent: { id: "ag_1", model: "ollama/qwen3.5:9b" } });
  assert.match(text(body()), /Guardo la macchina…/, "while the machine is read, the link says so");
  await settle();
  const strip = body().querySelector(".card-strip");
  assert.ok(strip, "the card the models run on is shown under «Dove gira»");
  assert.match(text(strip), /Apple M1 Max/);
  assert.match(text(strip), /GPU 32 core · memoria unificata 64 GB · 39 GB liberi di 48 per i modelli · 7\.4 GB al modello acceso, che si libera cambiando · carico 6%/);

  const models = Object.fromEntries(options("Modello principale").filter((option) => option.value).map((option) => [option.value, badges(option)]));
  assert.deepEqual(models["ollama/qwen3.5:9b"], [["acceso, tutto sulla GPU", "on"]], "the model loaded now says how much the GPU took");
  assert.deepEqual(models["ollama/llama3.3:70b"], [["stretta: chiudi qualche app per liberare memoria", "warn"]], "one that only fits once the Mac frees memory says so");
  assert.match(text(body().querySelector(".chain-fit")), /acceso, tutto sulla GPU/, "the chosen model's verdict sits under the list");

  const downloads = body().querySelector(".chain-downloads");
  assert.ok(downloads, "what to download is part of the model step");
  assert.match(text(downloads), /Da scaricare per questo Mac/);
  const offered = options("Da scaricare per questo Mac");
  assert.deepEqual(offered.map((option) => option.value), ["qwen3.5:35b", "qwen3.5:4b", "corto:7b", "qwen3.5:27b"], "only what fits the Mac, the biggest with room first");
  assert.deepEqual(badges(offered[0]), [["consigliato", "on"], ["entra", "on"]]);
  assert.match(text(downloads), /1 modelli più grandi non entrano nella memoria di Apple M1 Max\./);
  assert.equal(all(downloads, (node) => node.tagName === "input" && node.getAttribute("type") !== "search").length, 0, "no field to type a model's name");

  button("Scarica").click();
  await settle();
  assert.deepEqual(calls.filter((call) => call.url === "/api/ollama/pull").map((call) => call.body), [{ model: "qwen3.5:35b", host: URL_A }]);
  hear({ type: "ollama-pull", host: URL_A, model: "qwen3.5:35b", status: "pulling", completed: 42, total: 100 });
  assert.match(text(body().querySelector(".chain-downloads")), /qwen3\.5:35b: pulling 42%/, "the progress shows under the list");
  const reads = calls.filter((call) => call.url === "/api/hardware").length;
  hear({ type: "ollama-pull", host: URL_A, model: "qwen3.5:35b", done: true, ok: true });
  await settle();
  assert.ok(calls.filter((call) => call.url === "/api/hardware").length > reads, "a finished download reads the machine again");
  assert.ok(calls.some((call) => call.url === "/api/state"), "and the models");
  assert.equal(chain.primary().model, "ollama/qwen3.5:9b", "downloading does not change the link's model");
  assert.ok(select("Modello principale"));
  assert.match(text(body().querySelector(".chain-downloads")), /qwen3\.5:35b è pronto\./, "the finished download says so after the chain is drawn again");
});

test("on a card of its own the place says how much of it is free, and the list is for this machine", async () => {
  const card = { index: 0, uuid: "GPU-4090", name: "NVIDIA GeForce RTX 4090", memoryTotal: 24564, memoryUsed: 8900, load: 12 };
  const { options, body } = brain({ machine: hardware({ gpus: [card], machine: { cpu: "AMD Ryzen 9 7950X", cores: 32, ram: 131072 } }), agent: { id: "ag_1", model: "ollama/qwen3.5:9b" } });
  await settle();
  assert.match(text(body().querySelector(".card-strip")), /NVIDIA GeForce RTX 4090\s*15\.3 GB liberi di 24 · 7\.4 GB al modello acceso, che si libera cambiando · carico 12%/);
  assert.deepEqual(badges(options("Modello principale").find((option) => option.value === "ollama/llama3.3:70b")), [["non entra: girerebbe sul processore", "err"]]);
  assert.deepEqual(options("Da scaricare per questa macchina").map((option) => option.value), ["qwen3.5:27b", "qwen3.5:4b", "corto:7b"]);
  assert.match(text(body()), /2 modelli più grandi non entrano nella memoria di NVIDIA GeForce RTX 4090\./);
});

test("with no Ollama answering, the place shows the machine and the owner's button that installs it, or starts it", async () => {
  const xeon = { cpu: "Intel(R) Xeon(R) Gold 6338 CPU @ 2.00GHz", cores: 16, ram: 65536 };
  const off = (setup) => hardware({ hosts: [host({ reachable: false, version: "", models: [], loaded: [] })], machine: xeon, setup: { ...SETUP, running: false, ...setup } });
  // Ollama is off, so it lists nothing: the agent's local model still belongs to this machine.
  const data = { models: [CLOUD_MODEL] };
  const { calls, button, hear, body, select } = brain({ machine: off({ installed: false }), data, agent: { id: "ag_1", model: "ollama/qwen3.5:9b" } });
  await settle();
  assert.equal(select("Dove gira il modello principale").selectedOptions[0].value, "local");
  assert.match(text(body().querySelector(".card-strip")), /Intel\(R\) Xeon\(R\) Gold 6338 CPU @ 2\.00GHz\s*16 core · RAM 64 GB\s*Nessuna scheda dedicata: i modelli locali girano sul processore\./);
  assert.match(text(body().querySelector(".notice")), /Ollama non è installato\. Serve per far girare i modelli su questa macchina\./);
  assert.equal(body().querySelector(".chain-downloads"), null, "nothing to download until Ollama answers");
  button("Installa Ollama").click();
  await settle();
  assert.deepEqual(calls.filter((call) => call.url === "/api/ollama/install").map((call) => call.body), [{ action: "install" }]);
  hear({ type: "ollama-setup", action: "install", line: ">>> Downloading ollama" });
  assert.match(text(body().querySelector(".notice")), />>> Downloading ollama/, "the script's progress shows under the button");
  const reads = calls.filter((call) => call.url === "/api/hardware").length;
  hear({ type: "ollama-setup", action: "install", done: true, ok: true, version: "0.13.1" });
  assert.match(text(body()), /Ollama 0\.13\.1 è acceso\./);
  await settle();
  assert.ok(calls.filter((call) => call.url === "/api/hardware").length > reads, "once it runs, the machine is read again");

  const started = brain({ machine: off({ installed: true }), data, agent: { id: "ag_1", model: "ollama/qwen3.5:9b" } });
  await settle();
  assert.match(text(started.body().querySelector(".notice")), /Ollama è installato ma non è acceso\./);
  started.button("Avvia Ollama").click();
  await settle();
  assert.deepEqual(started.calls.filter((call) => call.url === "/api/ollama/install").map((call) => call.body), [{ action: "start" }]);

  const member = brain({ machine: off({ installed: false }), data, role: "member", agent: { id: "ag_1", model: "ollama/qwen3.5:9b" } });
  await settle();
  assert.equal(member.button("Installa Ollama"), undefined, "only the owner installs programs here");
  assert.match(text(member.body().querySelector(".notice")), /Solo il proprietario dello spazio lo installa da qui\./);
});

test("with one Ollama per card the main link picks the card, and a reserve runs on the first", async () => {
  const a6000 = { index: 0, uuid: "GPU-a6000", name: "NVIDIA RTX A6000", memoryTotal: 49140, memoryUsed: 620, load: 0 };
  const r3090 = { index: 1, uuid: "GPU-3090", name: "NVIDIA GeForce RTX 3090", memoryTotal: 24576, memoryUsed: 310, load: 0 };
  const machine = hardware({ gpus: [a6000, r3090], hosts: [
    host({ label: "RTX A6000", gpu: "GPU-a6000", loaded: [] }),
    host({ url: URL_B, label: "RTX 3090", gpu: "GPU-3090", loaded: [], models: [{ name: "qwen3-coder:30b", size: 19 * GB, local: true, completion: true, tools: true, context: 262144 }] }),
  ] });
  const { chain, pick, options, select, body } = brain({ machine, agent: { id: "ag_1", model: "ollama/qwen3.5:9b", ollamaHost: "" }, options: { hosts: true } });
  await settle();
  assert.deepEqual(options("Scheda").map((option) => option.textContent), ["RTX A6000 · Ollama 0.13.1", "RTX 3090 · Ollama 0.13.1"]);
  assert.match(text(body()), /Ogni scheda ha il suo Ollama: scegliere il server è come scegliere la scheda\./);
  pick("Scheda", URL_B);
  await settle();
  assert.equal(chain.host(), URL_B, "the Brain saves the card's server with the agent");
  assert.ok(options("Modello principale").some((option) => option.value === "ollama/qwen3-coder:30b"), "the models are that server's");
  assert.match(text(body().querySelectorAll(".card-line").find((line) => /RTX 3090/.test(text(line)))), /in uso da lui/);
  chain.node.querySelector(".chain-add").click();
  await settle();
  const reserve = chain.node.querySelectorAll(".chain-link")[1];
  assert.ok(reserve.querySelector(".chain-body"), "the reserve opens");
  assert.equal(all(reserve, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Scheda").length, 0, "a reserve runs on the first server: it has no card to pick");
  assert.ok(select("Scheda"));
});

test("Hermes on this machine: a model under 64K is listed but cannot be chosen, and only models of 64K and more are offered to download", async () => {
  const short = { id: "hermes/llama3.2:3b", provider: "hermes", label: "llama3.2:3b", local: true, size: 2 * GB, tools: true, usable: false, reason: "troppo poco contesto per Hermes, che ne vuole almeno 64K" };
  const { options, body } = brain({ data: { models: [...DATA.models, short] }, agent: { id: "ag_1", model: "hermes/qwen3.5:9b" } });
  await settle();
  const row = options("Modello principale").find((option) => option.value === short.id);
  assert.ok("disabled" in row.attributes, "Hermes would turn it away");
  assert.match(row.textContent, /troppo poco contesto per Hermes, che ne vuole almeno 64K/);
  assert.deepEqual(badges(row), [], "a model that cannot be chosen gets no verdict");
  assert.deepEqual(options("Da scaricare per questo Mac").map((option) => option.value), ["qwen3.5:35b", "qwen3.5:4b", "qwen3.5:27b"], "under 64K Hermes is never offered a download");
  assert.match(text(body()), /Hermes|Su questa macchina/);
});

test("Pi on this machine: the same card, verdicts and list to download as Cora's harness and Hermes, on the models of this machine's Ollama", async () => {
  const { select, options, body, chain } = brain({ agent: { id: "ag_1", model: "pi/local/qwen3.5:9b" } });
  await settle();
  assert.equal(select("Dove gira il modello principale").selectedOptions[0].value, "local");
  assert.match(text(body().querySelector(".card-strip")), /Apple M1 Max/);
  const models = Object.fromEntries(options("Modello principale").filter((option) => option.value).map((option) => [option.value, badges(option)]));
  assert.deepEqual(Object.keys(models), ["pi/local/qwen3.5:9b", "pi/local/llama3.3:70b"], "Pi's list on this machine is what its Ollama holds");
  assert.deepEqual(models["pi/local/qwen3.5:9b"], [["acceso, tutto sulla GPU", "on"]]);
  assert.deepEqual(options("Da scaricare per questo Mac").map((option) => option.value), ["qwen3.5:35b", "qwen3.5:4b", "corto:7b", "qwen3.5:27b"], "Pi has no 64K floor");
  assert.equal(chain.primary().model, "pi/local/qwen3.5:9b");
  const steps = body().querySelectorAll(".chain-step").map((step) => text(step.querySelector(".label")));
  assert.ok(!steps.some((label) => /Account/.test(label)), `the machine's Ollama needs no account or key, as for Cora's harness and Hermes: ${steps.join(", ")}`);
  assert.doesNotMatch(text(chain.node.querySelector(".chain-head")), /Account del server/);
});

test("Pi with no Ollama on this machine offers the same install, and names its model as Ollama does", async () => {
  const off = hardware({ hosts: [host({ reachable: false, version: "", models: [], loaded: [] })], setup: { ...SETUP, installed: false, running: false } });
  const { body, chain, button } = brain({ machine: off, data: { models: [CLOUD_MODEL] }, agent: { id: "ag_1", model: "pi/local/qwen3.5:9b" } });
  await settle();
  assert.match(text(body().querySelector(".notice")), /Ollama non è installato\./);
  assert.ok(button("Installa Ollama"), "the owner installs it from Pi's link too");
  assert.match(text(chain.node.querySelector(".chain-text").querySelector("b")), /^qwen3\.5:9b$/, "never Pi's own prefix");
});

test("on Ollama Cloud, a machine nobody paired says so and offers to pair it", async () => {
  const { body, select } = brain({ agent: { id: "ag_1", model: CLOUD_MODEL.id } });
  await settle();
  assert.equal(select("Dove gira il modello principale").selectedOptions[0].value, "ollama");
  const notice = body().querySelector(".notice");
  assert.match(text(notice), /Ollama Cloud non è collegato a questa macchina\. I suoi modelli compaiono perché l'Ollama locale li elenca, ma rispondono solo dopo il collegamento\./);
  const pair = all(notice, (node) => node.tagName === "a" && /Collega Ollama Cloud/.test(text(node)))[0];
  assert.equal(pair?.getAttribute("href"), DATA.ollamaCloud.signinUrl);
  assert.equal(body().querySelector(".card-strip"), null, "the cloud place has no machine to show");
});

test("a link keeps its place: with Ollama off a local model stays on this machine, where it can be started; a name a running Ollama does not list is in the cloud, a router's model on the router", async () => {
  const off = { machine: hardware({ hosts: [host({ reachable: false, version: "", models: [], loaded: [] })], setup: { ...SETUP, running: false } }),
    data: { models: DATA.models.filter((model) => !(model.provider === "ollama" && model.local)) } };
  const cases = [
    [{}, "ollama/qwen3.5:9b", "local"],
    [{}, "ollama/deepseek-v4.1-flash", "ollama"],
    [{}, "ollama/gpt-oss:120b-cloud", "ollama"],
    [{}, "orcarouter/deepseek/deepseek-v4.1-flash", "orcarouter"],
    [off, "ollama/qwen3.5:9b", "local"],
    [off, "ollama/assente:8b", "local"],
    [off, "ollama/nuovo:cloud", "ollama"],
  ];
  for (const [world, model, place] of cases) {
    const { select } = brain({ ...world, agent: { id: "ag_1", model } });
    assert.equal(select("Dove gira il modello principale").selectedOptions[0].value, place, `${model}${world.data ? ", Ollama off" : ""}`);
  }
});

test("a pick list draws an option's verdicts after its label", async () => {
  const { panel } = brain({ agent: { id: "ag_1", model: "ollama/qwen3.5:9b" } });
  const select = panel.run(`h("select", { "aria-label": "Prova" },
    h("option", { value: "a", "data-badges": JSON.stringify([["consigliato", "on"], ["stretta: libera la scheda", "warn"]]) }, "Uno"),
    h("option", { value: "b" }, "Due"))`);
  const wrap = panel.run("searchSelect")(select);
  panel.run("document").body.append(wrap);
  wrap.querySelector(".search-select-pop").hidden = true;
  const button = wrap.querySelector(".search-select-button");
  button.dispatch("pointerdown", { pointerType: "mouse" });
  button.click();
  const rows = wrap.querySelectorAll(".search-select-option");
  assert.deepEqual(rows.map((row) => row.querySelectorAll(".badge").map(text)), [["consigliato", "stretta: libera la scheda"], []]);
  assert.match(rows[0].querySelectorAll(".badge")[1].className, /warn/);
});

// NOT-189: the list to download is the Ollama library's, read from ollama.com; the filter on the card is the same.
const LIBRARY = [
  { name: "llama3.1:8b", size: 4.9 * GB, context: 131072, tools: true, about: "Meta, generalista", curated: true },
  { name: "deepseek-r1:70b", size: 43 * GB, context: 131072, tools: true, thinking: true },
  { name: "qwen3.5:27b", size: 20 * GB, sizeMin: 17 * GB, context: 262144, tools: true, vision: true, thinking: true, about: "Qwen, il più forte sotto i 20 GB", curated: true },
  { name: "tiny:1b", size: 1 * GB, context: 32768, tools: true },
  { name: "gemma4:12b", size: 8 * GB, sizeMin: 7.7 * GB, context: 262144, tools: true, vision: true, thinking: true, recommended: true, vram: 11e9 },
  { name: "qwen3.8:27b", size: 18 * GB, context: 262144, tools: true, vision: true, thinking: true, recommended: true, vram: 28e9 },
  { name: "qwen3.5:4b", size: 4 * GB, sizeMin: 3.3 * GB, context: 262144, tools: true, vision: true, thinking: true, about: "Qwen, piccolo con ragionamento", curated: true, recommended: true, vram: 6e9 },
];
const RTX_4090 = { index: 0, uuid: "GPU-4090", name: "NVIDIA GeForce RTX 4090", memoryTotal: 24564, memoryUsed: 8900, load: 12 };
/** The event stream as the panel hears it, through its own handler. */
const stream = (panel, entry) => panel.run(`if (!S.events?.onmessage) { S.events = null; connectEvents(); } S.events.onmessage({ data: ${JSON.stringify(JSON.stringify(entry))} })`);

test("the list to download is the Ollama library's, only what fits the card: Ollama's own pick first, then its other picks and those picked by hand", async () => {
  const machine = { ...hardware({ gpus: [RTX_4090], machine: { cpu: "AMD Ryzen 9 7950X", cores: 32, ram: 131072 } }), catalog: LIBRARY };
  const { options, body } = brain({ machine, agent: { id: "ag_1", model: "ollama/qwen3.5:9b" } });
  await settle();
  const offered = options("Da scaricare per questa macchina");
  assert.deepEqual(offered.map((option) => option.value), ["gemma4:12b", "qwen3.5:4b", "llama3.1:8b", "qwen3.5:27b", "tiny:1b"]);
  assert.deepEqual(badges(offered[0]), [["consigliato", "on"], ["entra", "on"]], "the biggest of Ollama's picks that fits with room");
  assert.deepEqual(badges(offered[3]), [["stretta: libera la scheda", "warn"]], "one that fits once the card is freed is still offered");
  assert.match(text(body()), /2 modelli più grandi non entrano nella memoria di NVIDIA GeForce RTX 4090\./,
    "qwen3.8:27b takes 28 GB by Ollama's own count: on a 24 GB card it is not offered, nor is a 43 GB download");
  assert.equal(offered[0].textContent, "gemma4:12b · 7.7–8 GB · vede · ragiona", "a model nobody described is named by Ollama's name and size");
  assert.equal(offered[3].textContent, "qwen3.5:27b · 17–20 GB · Qwen, il più forte sotto i 20 GB · vede · ragiona", "a tag built two ways says both sizes");
});

test("a model bigger than the card is never offered, even when the model loaded now is counted as given back", async () => {
  // The card says little is in use while Ollama holds 17 GB on it: the two never add up to more than the card.
  const a6000 = { index: 0, uuid: "GPU-a6000", name: "NVIDIA RTX A6000", memoryTotal: 49140, memoryUsed: 620, load: 0 };
  const machine = { ...hardware({ gpus: [a6000], hosts: [host({ label: "RTX A6000", gpu: "GPU-a6000", loaded: [{ name: "qwen3.5:9b", size: 17.1 * GB, vram: 17.1 * GB }] })] }),
    catalog: [...LIBRARY, { name: "llama3.1:70b", size: 43 * GB, context: 131072, tools: true }] };
  const { options, body } = brain({ machine, agent: { id: "ag_1", model: "ollama/qwen3.5:9b" } });
  await settle();
  const offered = options("Da scaricare per questa macchina").map((option) => option.value);
  assert.ok(!offered.includes("llama3.1:70b"), "43 GB of weights and room for the conversation do not fit 48 GB");
  assert.ok(!offered.includes("deepseek-r1:70b"));
  assert.equal(offered[0], "qwen3.8:27b", "on 48 GB Ollama's biggest pick fits");
  assert.match(text(body()), /2 modelli più grandi non entrano nella memoria di NVIDIA RTX A6000\./);
});

test("with no card a model runs in the machine's own memory: only what fits it is offered, and every verdict is on it", async () => {
  // A server with no card: before, nothing was measured, and the whole library was offered, 400 GB models too.
  const machine = { ...hardware({ machine: { platform: "linux", arch: "x64", cpu: "Intel Xeon E5-2680 v4", cores: 28, ram: 24576, free: 12288 },
    hosts: [host({ loaded: [{ name: "qwen3.5:9b", size: 7.4 * GB, vram: 0 }] })] }), catalog: LIBRARY };
  const { options, body } = brain({ machine, agent: { id: "ag_1", model: "ollama/qwen3.5:9b" } });
  await settle();
  assert.match(text(body().querySelector(".card-strip")), /Intel Xeon E5-2680 v4\s*28 core · RAM 24 GB · 12 GB liberi · 7\.4 GB al modello acceso, che si libera cambiando/);
  const offered = options("Da scaricare per questa macchina");
  assert.deepEqual(offered.map((option) => option.value), ["gemma4:12b", "qwen3.5:4b", "llama3.1:8b", "qwen3.5:27b", "tiny:1b"]);
  assert.deepEqual(badges(offered[0]), [["entra", "on"]], "on the processor alone nothing is suggested, as before");
  assert.deepEqual(badges(offered[3]), [["stretta: chiudi qualche app per liberare memoria", "warn"]], "fits once the memory is freed");
  assert.match(text(body()), /2 modelli più grandi non entrano nella memoria di questa macchina\./, "deepseek-r1:70b and qwen3.8:27b are only counted");
  const installed = options("Modello principale");
  assert.deepEqual(badges(installed.find((option) => option.value === "ollama/qwen3.5:9b")), [["acceso, sul processore", "on"]]);
  assert.deepEqual(badges(installed.find((option) => option.value === "ollama/llama3.3:70b")), [["non entra nella memoria di questa macchina", "err"]]);
});

test("one Ollama with two cards spreads a model too big for one over both: what fits is measured on the two together", async () => {
  const a6000 = { index: 0, uuid: "GPU-a6000", name: "NVIDIA RTX A6000", memoryTotal: 49140, memoryUsed: 620, load: 0 };
  const rtx3090 = { index: 1, uuid: "GPU-3090", name: "NVIDIA GeForce RTX 3090", memoryTotal: 24576, memoryUsed: 300, load: 0 };
  const machine = { ...hardware({ gpus: [a6000, rtx3090], hosts: [host({ loaded: [] })], machine: { cpu: "AMD Ryzen 9 7950X", cores: 32, ram: 131072 } }),
    catalog: [...LIBRARY, { name: "gpt-oss:120b", size: 65 * GB, context: 131072, tools: true }, { name: "qwen3.5:122b", size: 81 * GB, context: 262144, tools: true }] };
  const { options, body } = brain({ machine, agent: { id: "ag_1", model: "ollama/qwen3.5:9b" } });
  await settle();
  const offered = options("Da scaricare per questa macchina");
  assert.deepEqual(offered.map((option) => option.value), ["qwen3.8:27b", "gemma4:12b", "qwen3.5:4b", "llama3.1:8b", "qwen3.5:27b", "deepseek-r1:70b", "tiny:1b"],
    "43 GB fit 72 GB of two cards; 65 and 81 GB do not");
  assert.deepEqual(badges(offered[0]), [["consigliato", "on"], ["entra", "on"]]);
  assert.match(text(body()), /2 modelli più grandi non entrano nella memoria di NVIDIA RTX A6000 \+ NVIDIA GeForce RTX 3090\./);
  assert.deepEqual(badges(options("Modello principale").find((option) => option.value === "ollama/llama3.3:70b")), [["entra", "on"]]);
});

test("a new read of the library reaches the chain that is open, and a finished download's line does not stay forever", async () => {
  let catalog = CATALOG;
  const { panel, options, button, hear, body } = brain({ machine: () => ({ ...MAC, catalog }), agent: { id: "ag_1", model: "ollama/qwen3.5:9b" } });
  await settle();
  assert.ok(!options("Da scaricare per questo Mac").some((option) => option.value === "qwen3.8:27b"));
  catalog = LIBRARY;
  stream(panel, { type: "ollama-library" });
  await settle();
  assert.deepEqual(options("Da scaricare per questo Mac").slice(0, 3).map((option) => option.value), ["qwen3.8:27b", "gemma4:12b", "qwen3.5:4b"],
    "the list read from ollama.com replaces the one shown, without opening the link again: on this Mac Ollama's biggest pick fits");

  button("Scarica").click();
  await settle();
  hear({ type: "ollama-pull", host: URL_A, model: "qwen3.8:27b", done: true, ok: true });
  await settle();
  assert.match(text(body().querySelector(".chain-downloads")), /qwen3\.8:27b è pronto\./);
  const now = panel.run("Date.now()");
  panel.run(`Date.now = () => ${now + 180_000}`);
  stream(panel, { type: "ollama-library" });
  await settle();
  assert.doesNotMatch(text(body().querySelector(".chain-downloads")), /è pronto/, "minutes later the line is gone");
});

test("a chosen model the list does not show is named as the list names the others", async () => {
  const { options } = brain({ agent: { id: "ag_1", model: "ollama/qwen3.5:122b" } });
  await settle();
  const chosen = options("Modello principale").find((option) => option.value === "ollama/qwen3.5:122b");
  assert.equal(chosen.textContent, "qwen3.5:122b (non disponibile ora)");
  const pi = brain({ agent: { id: "ag_1", model: "pi/local/qwen3.5:122b" } });
  await settle();
  assert.equal(pi.options("Modello principale").find((option) => option.value === "pi/local/qwen3.5:122b").textContent, "qwen3.5:122b (non disponibile ora)");
});
