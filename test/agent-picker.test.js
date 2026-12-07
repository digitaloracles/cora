import assert from "node:assert/strict";
import { test } from "node:test";
import { panelHarness } from "./panel.js";

const SAMPLE_AGENTS = [
  { id: "ag_ada", name: "Ada", color: "#d670ad", enabled: true, tools: true, sealed: false, avatarUpload: false, avatarVersion: "1" },
  { id: "ag_buzz", name: "Buzz", color: "#d89c42", enabled: true, tools: false, sealed: false, avatarUpload: false, avatarVersion: "1" },
  { id: "ag_sarah", name: "Sarah Connor", color: "#e57350", enabled: true, tools: true, sealed: true, avatarUpload: true, avatarVersion: "2" },
  { id: "ag_muted", name: "MutoBot", color: "#778899", enabled: false, tools: true, sealed: false, avatarUpload: false, avatarVersion: "1" },
];

function makePanel(fetchImpl = async () => ({ ok: true, json: async () => ({}) })) {
  const panel = panelHarness({ fetch: fetchImpl });
  panel.run(`S.data = { agents: ${JSON.stringify(SAMPLE_AGENTS)}, currentUser: { id: "u_owner", role: "owner" }, settings: {} };`);
  return panel;
}

test("agentPicker scope mode keeps select and pills in two-way sync and respects sealed agents", () => {
  const panel = makePanel();
  const events = [];
  const picker = panel.run("agentPicker")({
    selected: ["*"],
    allowAll: true,
    onChange: (value, meta) => events.push({ value, meta }),
  });

  // With ["*"], every non-sealed agent is checked while the sealed agent stays unchecked with its badge.
  assert.deepEqual([...picker.value()], ["*"]);
  assert.equal(picker.modeSelect.value, "all");
  const byId = Object.fromEntries(picker.items.map((item) => [item.id, item]));
  assert.equal(byId.ag_ada.input.checked, true);
  assert.equal(byId.ag_buzz.input.checked, true);
  assert.equal(byId.ag_sarah.input.checked, false);
  assert.equal(byId.ag_ada.node.classList.contains("on"), true);
  assert.equal(byId.ag_sarah.node.classList.contains("on"), false);
  assert.match(byId.ag_sarah.node.textContent, /Sigillato/);
  assert.doesNotMatch(byId.ag_ada.node.textContent, /Sigillato/);

  // Checking the sealed agent from "all" promotes to explicit "pick" including all non-sealed + sealed.
  byId.ag_sarah.input.checked = true;
  byId.ag_sarah.input.dispatch("change");
  assert.equal(picker.modeSelect.value, "pick");
  assert.deepEqual([...picker.value()], ["ag_ada", "ag_buzz", "ag_sarah", "ag_muted"]);
  assert.equal(events.length, 1);
  assert.deepEqual([...events[0].meta.previous], ["*"]);

  // Switching scope to "none" clears all pills.
  picker.modeSelect.value = "none";
  picker.modeSelect.dispatch("change");
  assert.deepEqual([...picker.value()], []);
  assert.ok(picker.items.every((item) => !item.input.checked && !item.node.classList.contains("on")));

  // Clicking one pill while in "none" switches straight to "pick" (fixes the silent-drop bug).
  byId.ag_ada.input.checked = true;
  byId.ag_ada.input.dispatch("change");
  assert.equal(picker.modeSelect.value, "pick");
  assert.deepEqual([...picker.value()], ["ag_ada"]);

  // Unchecking the last remaining pill returns cleanly to "none".
  byId.ag_ada.input.checked = false;
  byId.ag_ada.input.dispatch("change");
  assert.equal(picker.modeSelect.value, "none");
  assert.deepEqual([...picker.value()], []);

  // setValue restores state atomically without firing onChange, and setDisabled locks both select and pills.
  const beforeCount = events.length;
  picker.setValue(["*"]);
  assert.equal(events.length, beforeCount);
  assert.equal(picker.modeSelect.value, "all");
  assert.equal(byId.ag_ada.input.checked, true);
  assert.equal(byId.ag_sarah.input.checked, false);

  picker.setDisabled(true);
  assert.equal(picker.modeSelect.disabled, true);
  assert.ok(picker.inputs.every((input) => input.disabled));
  assert.ok(picker.items.every((item) => item.node.classList.contains("disabled")));
});

test("agentPicker direct multi-select enriches minimal connector records with avatar and sealed tag", () => {
  const panel = makePanel();
  const picker = panel.run("agentPicker")({
    // /api/connectors returns only { id, name }
    agents: [{ id: "ag_ada", name: "Ada" }, { id: "ag_sarah", name: "Sarah Connor" }],
    selected: ["ag_ada"],
    allowAll: false,
    ariaLabel: (ag) => `Autorizza ${ag.name}`,
  });

  assert.equal(picker.modeSelect, null);
  assert.deepEqual([...picker.value()], ["ag_ada"]);
  const sarah = picker.items.find((item) => item.id === "ag_sarah");
  assert.ok(sarah.node.querySelector(".avatar")?.classList.contains("xs"), "avatar is rendered from S.data.agents");
  assert.match(sarah.node.textContent, /Sigillato/, "sealed badge is resolved from S.data.agents");
  assert.equal(sarah.input.getAttribute("aria-label"), "Autorizza Sarah Connor");
});

test("agentPicker single-select radio mode keeps one active pill and exposes its id", () => {
  const panel = makePanel();
  const changes = [];
  const picker = panel.run("agentPicker")({
    selected: "ag_ada",
    multiple: false,
    name: "chosenAgent",
    onChange: (id) => changes.push(id),
  });

  assert.equal(picker.value(), "ag_ada");
  assert.ok(picker.inputs.every((input) => input.getAttribute("type") === "radio"));
  assert.equal(picker.items[0].node.classList.contains("on"), true);
  assert.equal(picker.items[2].node.classList.contains("on"), false);

  picker.items[2].input.checked = true;
  picker.items[2].input.dispatch("change");
  assert.equal(picker.value(), "ag_sarah");
  assert.equal(picker.items[0].input.checked, false);
  assert.equal(picker.items[0].node.classList.contains("on"), false);
  assert.equal(picker.items[2].node.classList.contains("on"), true);
  assert.deepEqual(changes, ["ag_sarah"]);
});

test("paymentsSettingsPane saves pills clicked directly from Nessun agente", async () => {
  const savedBodies = [];
  const cfg = {
    configured: true,
    agents: [],
    authorizedAgents: [],
    health: { status: "ok", capabilities: {} },
    emailDelivery: { ready: false },
    webhookUrl: "https://example.test/webhooks/stripe",
    webhookEvents: [],
    resendDomains: [],
  };
  const panel = makePanel(async (url, opts = {}) => {
    if (url === "/api/payments/stripe") return { ok: true, json: async () => cfg };
    if (url === "/api/payments/agents") {
      const body = JSON.parse(opts.body);
      savedBodies.push(body);
      return { ok: true, json: async () => ({ ...cfg, agents: body.agents }) };
    }
    return { ok: true, json: async () => ({}) };
  });

  const root = panel.run("paymentsSettingsPane")();
  await new Promise((r) => setTimeout(r, 20));
  const picks = root.querySelectorAll(".agent-pick");
  assert.equal(picks.length, SAMPLE_AGENTS.length);
  const select = root.querySelector(".agent-scope-select");
  assert.equal(select.value, "none");

  const adaCb = picks[0].querySelector("input");
  adaCb.checked = true;
  adaCb.dispatch("change");
  assert.equal(select.value, "pick");

  const saveBtn = root.querySelectorAll("button").find((b) => /Salva autorizzazioni/.test(b.textContent));
  saveBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(savedBodies, [{ agents: ["ag_ada"], syncSkill: true }]);
});

test("artifactPermissions, vaultAgents, agentChips, and threadPlansPanel all use the unified picker", async () => {
  const requests = [];
  let failNext = false;
  const panel = makePanel(async (url, opts = {}) => {
    requests.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    if (failNext) {
      failNext = false;
      return { ok: false, status: 500, json: async () => ({ error: "Errore temporaneo" }) };
    }
    if (url.startsWith("/api/artifacts/folders/")) return { ok: true, json: async () => ({ id: "af_1", writers: JSON.parse(opts.body).writers }) };
    return { ok: true, json: async () => ({}) };
  });

  // 1. Artifact Permissions
  const artNode = panel.run("artifactPermissions")({
    folder: { id: "af_1", title: "Docs", description: "", writers: ["*"], reviewers: [], policy: "review", policyOverride: false, memberAccess: { default: "write", users: {} } },
    canReview: true,
    canManage: true,
    encrypted: false,
    people: [],
  });
  const artPicks = artNode.querySelectorAll(".agent-pick");
  assert.equal(artPicks.length, SAMPLE_AGENTS.length);
  assert.equal(artNode.querySelector(".agent-scope-select").value, "all");
  assert.match(artPicks[1].textContent, /Senza computer/);
  assert.match(artPicks[2].textContent, /Sigillato/);
  assert.equal(artPicks[2].querySelector("input").checked, false, "sealed agent is unchecked under all-non-sealed");

  // Unchecking Buzz saves explicit writers list
  artPicks[1].querySelector("input").checked = false;
  artPicks[1].querySelector("input").dispatch("change");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(requests.at(-1).body, { writers: ["ag_ada", "ag_muted"] });

  // Failed save rolls back both pills and select
  failNext = true;
  artNode.querySelector(".agent-scope-select").value = "none";
  artNode.querySelector(".agent-scope-select").dispatch("change");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(artNode.querySelector(".agent-scope-select").value, "pick");
  assert.equal(artPicks[0].querySelector("input").checked, true);

  // 2. Vault / Secrets
  const vault = panel.run("vaultAgents")(["ag_sarah"]);
  assert.equal(vault.modeSelect.value, "pick");
  assert.deepEqual([...vault.value()], ["ag_sarah"]);
  assert.equal(vault.node.querySelectorAll(".agent-pick").length, SAMPLE_AGENTS.length);
  assert.match(vault.items[1].node.textContent, /Senza computer/);

  // 3. New in-app thread (agentChips)
  const chosen = new Set(["ag_ada"]);
  let chipUpdates = 0;
  const chips = panel.run("agentChips")(SAMPLE_AGENTS, chosen, () => { chipUpdates++; });
  assert.equal(chips.querySelectorAll(".agent-pick").length, SAMPLE_AGENTS.length);
  const mutedItem = chips.querySelectorAll(".agent-pick")[3];
  assert.equal(mutedItem.querySelector("input").disabled, true);
  assert.match(mutedItem.textContent, /Muto/);
  const sarahCb = chips.querySelectorAll(".agent-pick")[2].querySelector("input");
  sarahCb.checked = true;
  sarahCb.dispatch("change");
  assert.deepEqual([...chosen], ["ag_ada", "ag_sarah"]);
  assert.equal(chipUpdates, 1);

  // 4. Thread plans single-agent picker
  const plans = panel.run("threadPlansPanel")("th_1", "/api/threads/th_1", async () => {});
  plans.draw({ plans: [], planAgents: [{ id: "ag_ada", name: "Ada" }, { id: "ag_sarah", name: "Sarah Connor" }] }, new URLSearchParams());
  const planRadios = plans.view.querySelectorAll("input").filter((i) => i.getAttribute("type") === "radio");
  assert.equal(planRadios.length, 2);
  assert.equal(planRadios[0].checked, true);
  assert.match(plans.view.querySelectorAll(".agent-pick")[1].textContent, /Sigillato/);
});
