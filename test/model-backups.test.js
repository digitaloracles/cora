import assert from "node:assert/strict";
import { test } from "node:test";
import { panelHarness } from "./panel.js";

const all = (node, match) => [...(match(node) ? [node] : []), ...node.children.flatMap((child) => all(child, match))];
const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

const MODELS = [
  { id: "claude/claude-opus-5-5", provider: "claude", label: "Opus 5.5", tools: true },
  { id: "ollama/gpt-oss:20b", provider: "ollama", label: "gpt-oss 20b", tools: true },
  { id: "ollama/qwen3:14b", provider: "ollama", label: "qwen3 14b", tools: true },
  { id: "mistral/mistral-large-4-0", provider: "mistral", label: "Mistral Large 4", tools: true },
];

/**
 * The backups of the librarian or of the decider on a page, against a server that keeps the
 * settings as Cora does and answers each save; `refuse` makes the next save fail.
 */
function backups(key, list, { label = "Riserva {number}" } = {}) {
  const settings = { defaultModel: "claude/claude-opus-5-5", brainModel: "", decisionModel: "ollama/gpt-oss:20b", brainBackups: [], decisionBackups: [], [key]: list };
  const saves = [];
  let refuse = false;
  const reply = (data, status = 200) => ({ ok: status < 400, status, statusText: "fixture", json: async () => JSON.parse(JSON.stringify(data)) });
  const fetch = async (url, { method = "GET", body } = {}) => {
    if (url === "/api/settings" && method === "PUT") {
      const changes = JSON.parse(body);
      saves.push(changes);
      if (refuse) { refuse = false; return reply({ error: "salvataggio rifiutato" }, 400); }
      Object.assign(settings, changes);
      return reply(settings);
    }
    return reply({});
  };
  const panel = panelHarness({ fetch });
  panel.run(`S.data = ${JSON.stringify({ models: MODELS, subscriptions: [], credentials: [], agents: [], keys: {}, currentUser: { id: "u_1", role: "owner" }, settings })};`);
  const row = panel.run(`setRow("Modelli di riserva", "", null, { stack: true })`);
  const box = panel.run("modelBackups")({ key, name: key.replace(/s$/, ""), row, label, empty: "Nessuna riserva", first: () => "ollama/gpt-oss:20b" });
  row.append(box);
  panel.run("document").body.append(row);
  const rows = () => box.querySelectorAll(".brain-backup");
  const shown = () => rows().map((node) => node.querySelector(".model-pick").querySelector("select").value);
  const grips = () => box.querySelectorAll(".chain-drag");
  const focused = () => panel.run("document.activeElement");
  return { panel, box, rows, shown, grips, focused, saves, settings, refuse: () => { refuse = true; } };
}

const THREE = [{ model: "ollama/gpt-oss:20b" }, { model: "ollama/qwen3:14b" }, { model: "mistral/mistral-large-4-0" }].map((entry) => ({ ...entry, subscriptionId: "", credentialId: "" }));

test("every backup of the librarian opens with a grip, a button that names the backup it moves", () => {
  const page = backups("brainBackups", THREE, { label: "Riserva del bibliotecario {number}" });
  assert.equal(page.rows().length, 3);
  assert.equal(page.grips().length, 3, "one grip for every backup");
  assert.equal(page.grips()[0].tagName, "button", "a button: it takes the focus and the arrow keys");
  assert.equal(page.grips()[2].getAttribute("aria-label"), "Sposta la riserva 3");
  assert.equal(page.rows()[0].querySelector(".model-pick").querySelector("select").getAttribute("aria-label"), "Riserva del bibliotecario 1", "each picker says which backup it is");
});

test("the arrow keys move a backup of the librarian, save the new order at once and keep the focus on it", async () => {
  const page = backups("brainBackups", THREE);
  page.grips()[2].dispatch("keydown", { key: "ArrowUp" });
  assert.deepEqual(page.shown(), ["ollama/gpt-oss:20b", "mistral/mistral-large-4-0", "ollama/qwen3:14b"], "the list shows the new order before the server answers");
  assert.deepEqual(page.saves.at(-1), { brainBackups: [THREE[0], THREE[2], THREE[1]] }, "the whole list is saved in its new order");
  await settle();
  assert.deepEqual(page.settings.brainBackups.map((entry) => entry.model), ["ollama/gpt-oss:20b", "mistral/mistral-large-4-0", "ollama/qwen3:14b"]);
  assert.deepEqual(page.shown(), ["ollama/gpt-oss:20b", "mistral/mistral-large-4-0", "ollama/qwen3:14b"], "and it stays so once saved");
  assert.equal(page.focused(), page.grips()[1], "the moved backup keeps the focus in its new place");
  page.grips()[1].dispatch("keydown", { key: "ArrowUp" });
  await settle();
  assert.deepEqual(page.settings.brainBackups.map((entry) => entry.model), ["mistral/mistral-large-4-0", "ollama/gpt-oss:20b", "ollama/qwen3:14b"], "up again: it is the first one tried");
  assert.equal(page.focused(), page.grips()[0]);
  const before = page.saves.length;
  page.grips()[0].dispatch("keydown", { key: "ArrowUp" });
  page.grips()[2].dispatch("keydown", { key: "ArrowDown" });
  page.grips()[0].dispatch("keydown", { key: "Enter" });
  assert.equal(page.saves.length, before, "past either end, or with another key, nothing moves and nothing is saved");
});

test("dragging the decider's last backup to the top saves it first, and dragging it back restores the order", async () => {
  const page = backups("decisionBackups", THREE, { label: "Riserva del decisore {number}" });
  // Where the rows sit on the page: 80px tall, 100px apart.
  const place = () => page.rows().forEach((node, at) => { node.getBoundingClientRect = () => ({ top: at * 100, height: 80 }); });
  const drag = (from, y) => {
    place();
    const grip = page.grips()[from];
    grip.dispatch("pointerdown", { pointerType: "touch", pointerId: 1, clientY: from * 100 + 40 });
    assert.ok(page.rows()[from].classList.contains("dragging"), "the row being dragged fades");
    grip.dispatch("pointermove", { pointerId: 1, clientY: y });
    const marked = page.rows().findIndex((node) => node.classList.contains("drop-before"));
    grip.dispatch("pointerup", { pointerId: 1, clientY: y });
    return marked;
  };
  assert.equal(drag(2, 10), 0, "a line shows it lands before the first one");
  assert.deepEqual(page.shown(), ["mistral/mistral-large-4-0", "ollama/gpt-oss:20b", "ollama/qwen3:14b"]);
  await settle();
  assert.deepEqual(page.saves.at(-1), { decisionBackups: [THREE[2], THREE[0], THREE[1]] });
  assert.deepEqual(page.settings.decisionBackups.map((entry) => entry.model), ["mistral/mistral-large-4-0", "ollama/gpt-oss:20b", "ollama/qwen3:14b"]);
  assert.equal(page.rows().filter((node) => /dragging|drop-/.test(node.className)).length, 0, "no row keeps the drag marks");
  drag(0, 290);
  await settle();
  assert.deepEqual(page.settings.decisionBackups.map((entry) => entry.model), ["ollama/gpt-oss:20b", "ollama/qwen3:14b", "mistral/mistral-large-4-0"], "back at the bottom");
  const before = page.saves.length;
  drag(1, 140);
  await settle();
  assert.equal(page.saves.length, before, "a drag that ends where it started saves nothing");
});

test("when the new order cannot be saved, the list goes back to the saved one and the focus stays on the backup", async () => {
  const page = backups("decisionBackups", THREE);
  page.refuse();
  page.grips()[1].dispatch("keydown", { key: "ArrowUp" });
  await settle();
  assert.deepEqual(page.settings.decisionBackups.map((entry) => entry.model), THREE.map((entry) => entry.model), "nothing changed on the server");
  assert.deepEqual(page.shown(), THREE.map((entry) => entry.model), "the list shows the saved order again");
  assert.equal(page.focused(), page.grips()[1], "the focus stays on the backup that could not move");
  assert.match(page.panel.run("document").body.querySelector(".toast").textContent, /salvataggio rifiutato/, "and the reason is shown");
});

test("the other changes of a backup still save in place: the bin removes it and Aggiungi riserva adds one", async () => {
  const page = backups("brainBackups", THREE.slice(0, 2));
  all(page.rows()[0], (node) => node.tagName === "button" && node.getAttribute("title") === "Togli questa riserva")[0].click();
  await settle();
  assert.deepEqual(page.settings.brainBackups.map((entry) => entry.model), ["ollama/qwen3:14b"]);
  all(page.box, (node) => node.tagName === "button" && node.textContent.includes("Aggiungi riserva"))[0].click();
  await settle();
  assert.deepEqual(page.settings.brainBackups.map((entry) => entry.model), ["ollama/qwen3:14b", "ollama/gpt-oss:20b"]);
  assert.equal(page.grips().length, 2);
});
