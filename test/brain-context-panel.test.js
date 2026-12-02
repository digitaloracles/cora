import assert from "node:assert/strict";
import { test } from "node:test";
import { waitFor } from "./helpers.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";
import { panelHarness } from "./panel.js";

test("the agents' context lives in the Brain: its section, the old address and a space without a brain database", async (t) => {
  const f = await knowledgeWorld(); t.after(f.close);
  const created = await f.request(f.admin, "/api/context/documents", { method: "POST", body: { name: "regole-team.md", content: "# Regole\nVERIFICA_PRIMA\n", enabled: true } });
  assert.equal(created.status, 201);
  const fetchAs = (override = () => null) => async (path, options = {}) => {
    const fake = override(path);
    if (fake) return { ok: true, status: 200, json: async () => fake };
    const response = await f.request(f.admin, path, { method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
    return { ok: response.status < 400, status: response.status, json: async () => response.data };
  };
  const state = (await f.request(f.admin, "/api/state")).data;

  const brain = panelHarness({ fetch: fetchAs(), hash: "#/brain" });
  brain.run(`S.data = ${JSON.stringify(state)}; renderBrain()`);
  await waitFor(() => brain.app.querySelectorAll(".rail-item").length);
  assert.match(brain.app.querySelector(".page-head").textContent, /Quello che sa il team: clienti, progetti/);
  assert.doesNotMatch(brain.app.textContent, /l'azienda/);
  const tab = brain.app.querySelectorAll(".rail-item").find((item) => item.attributes.id === "section-tab-contesto");
  assert.ok(tab, "the Brain's rail has the agents' context");
  assert.match(tab.textContent, /Contesto degli agenti/);
  tab.click();
  await waitFor(() => brain.app.querySelectorAll(".context-file").length);
  assert.equal(brain.run("location.hash"), "#/brain/contesto");
  brain.app.querySelectorAll(".context-file").find((item) => /regole-team\.md/.test(item.textContent)).click();
  assert.equal(brain.run("location.hash"), `#/brain/contesto/${created.data.id}`);
  assert.match(brain.app.textContent, /VERIFICA_PRIMA/);

  const legacy = panelHarness({ fetch: fetchAs(), hash: `#/contesto/${created.data.id}` });
  legacy.run(`S.data = ${JSON.stringify(state)}`);
  await legacy.run("render()");
  assert.equal(legacy.run("location.hash"), `#/brain/contesto/${created.data.id}`, "an old Contesto link opens the same file in the Brain");
  await waitFor(() => /VERIFICA_PRIMA/.test(legacy.app.textContent));
  const nav = legacy.app.querySelectorAll("a").filter((link) => link.className === "active").map((link) => link.textContent.trim());
  assert.ok(nav.some((label) => /Brain/.test(label)) && !nav.some((label) => /Impostazioni/.test(label)), "the Brain stays lit, not Settings");

  const settings = panelHarness({ fetch: fetchAs(), hash: "#/settings" });
  settings.run(`S.data = ${JSON.stringify(state)}; globalThis.history = { replaceState() {} }; renderSettings()`);
  const ids = settings.app.querySelectorAll(".rail-item").map((item) => item.attributes["data-page"]);
  assert.ok(ids.length && !ids.includes("contesto"), "Settings no longer lists the context");

  const off = panelHarness({ fetch: fetchAs((path) => path === "/api/brain" ? { enabled: false } : null), hash: "#/brain/contesto" });
  off.run(`S.data = ${JSON.stringify(state)}; renderBrain()`);
  await waitFor(() => /VERIFICA_PRIMA|regole-team/.test(off.app.textContent));
  assert.match(off.app.textContent, /Il brain non è collegato/);
  assert.ok(off.app.querySelectorAll(".context-file").some((item) => /regole-team\.md/.test(item.textContent)), "without a brain database the context still opens");
});
