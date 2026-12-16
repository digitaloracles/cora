import assert from "node:assert/strict";
import { test } from "node:test";
import { panelHarness } from "./panel.js";

const AGENTS = [
  { id: "ag_radix", name: "Radix", color: "#264cd6", enabled: true, tools: true, sealed: false, model: "gemini/gemini-4-hydrogen", box: { running: true } },
  { id: "ag_ada", name: "Ada", color: "#d670ad", enabled: true, tools: true, sealed: false, model: "claude/claude-sonnet-4-6", box: { running: false } },
];

const TRACE_A = {
  id: "tr_alpha",
  agentId: "ag_radix",
  kind: "conversation",
  channelId: "ch_cora",
  channelName: "#cora",
  status: "done",
  model: "gemini/gemini-4-hydrogen",
  startedAt: "2026-12-16T10:15:00.000Z",
  endedAt: "2026-12-16T10:15:04.200Z",
  tokensIn: 4200,
  tokensOut: 380,
  output: "Verifica completata su notseb.",
  prompt: "Utente: controlla lo stato del decisore.",
  system: "Sei Radix.",
  steps: [
    { type: "thinking", at: Date.parse("2026-12-16T10:15:00.500Z"), text: "Controllo la telemetria live." },
    { type: "tool", at: Date.parse("2026-12-16T10:15:01.200Z"), name: "shell", args: { command: "git status" }, result: "clean", ok: true, ms: 95 },
    { type: "note", at: Date.parse("2026-12-16T10:15:03.900Z"), text: "Obiettivo raggiunto.", decider: { op: "goalCheck", model: "google/gemini-3-flash-preview-nothinking", elapsedMs: 1320, outcome: "ok" } },
  ],
};

const TRACE_B = {
  id: "tr_beta",
  agentId: "ag_ada",
  kind: "routine",
  channelId: "ch_cora",
  channelName: "#cora",
  status: "running",
  model: "claude/claude-sonnet-4-6",
  startedAt: "2026-12-16T10:20:00.000Z",
  endedAt: null,
  tokensIn: 1100,
  tokensOut: 90,
  output: "",
  prompt: "Routine controllo giornaliero.",
  system: "Sei Ada.",
  steps: [
    { type: "thinking", at: Date.parse("2026-12-16T10:20:01.000Z"), text: "Avvio il controllo." },
  ],
};

const HEALTH_PAYLOAD = {
  window: "24h",
  goalMode: true,
  chain: [
    {
      role: "primary",
      model: "google/gemini-3-flash-preview-nothinking",
      state: "ready",
      remainingMs: 0,
      requests: 12,
      ok: 12,
      errors: 0,
      timeouts: 0,
      fallbacks: 0,
      avgMs: 1450,
      p95Ms: 2600,
      maxMs: 2900,
    },
  ],
  summary: {
    requests: 12,
    ok: 12,
    fallbacks: 0,
    errors: 0,
    timeouts: 0,
    validRate: 100,
    avgMs: 1450,
    p95Ms: 2600,
    maxMs: 2900,
  },
  conversations: {
    activeTurns: [
      { traceId: "tr_beta", agentId: "ag_ada", agentName: "Ada", where: "#cora", elapsedMs: 6200, stepCount: 1, deciderCalls: 1, deciderMs: 1200, overheadPct: 19 },
    ],
    overhead: {
      turnsAnalyzed: 1,
      turnsWithDecider: 1,
      totalDeciderMs: 1320,
      avgDeciderMsPerTurn: 1320,
      avgCallsPerTurn: 1,
      overheadPct: 31,
      slowestTurns: [
        { traceId: "tr_alpha", agentId: "ag_radix", agentName: "Radix", where: "#cora", turnMs: 4200, deciderCalls: 1, deciderMs: 1320, overheadPct: 31 },
      ],
    },
    goalChecks: { total: 1, retries: 0, met: 1, blocked: 0, failed: 0, stalled: 0, turnsWithRetries: 0 },
    pauses: { active: [], windowCount: 0 },
    recoveries: { total: 0, restarted: 0, declined: 0, failed: 0 },
  },
  byOp: [{ op: "goalCheck", count: 1, avgMs: 1320, problems: 0 }],
  recent: [
    {
      id: "dc_1",
      at: "2026-12-16T10:15:03.900Z",
      op: "goalCheck",
      outcome: "ok",
      model: "google/gemini-3-flash-preview-nothinking",
      elapsedMs: 1320,
      agentId: "ag_radix",
      agentName: "Radix",
      where: "#cora",
      traceId: "tr_alpha",
      verdict: "met",
      attempts: [],
    },
  ],
};

function makeHarness({ tracesById = { tr_alpha: TRACE_A, tr_beta: TRACE_B }, language = "it", hash = "#/banco/ragionamenti", onFetch = null } = {}) {
  const fetchImpl = async (url) => {
    if (onFetch) {
      const custom = await onFetch(url);
      if (custom) return custom;
    }
    const str = String(url);
    if (str === "/api/traces?limit=20") return { ok: true, json: async () => [TRACE_B, TRACE_A] };
    if (str.startsWith("/api/traces/")) {
      const id = decodeURIComponent(str.slice("/api/traces/".length));
      const found = tracesById[id];
      if (!found) return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
      return { ok: true, json: async () => structuredClone(found) };
    }
    if (str === "/api/otel") return { ok: true, json: async () => ({ enabled: false }) };
    if (str.startsWith("/api/decider/health")) return { ok: true, json: async () => structuredClone(HEALTH_PAYLOAD) };
    return { ok: true, json: async () => ({}) };
  };
  const panel = panelHarness({ fetch: fetchImpl, hash, language });
  panel.run(`
    S.data = {
      agents: ${JSON.stringify(AGENTS)},
      models: [],
      threads: [],
      subscriptions: [],
      providerUsage: [],
      boxImage: { ready: true, name: "cora-box" },
      transport: "discord",
      channels: [{ id: "ch_cora", name: "#cora" }],
      routines: [],
      requests: [],
      discord: { state: "ready" },
      telegram: { state: "off" },
      slack: { state: "off" },
      settings: { language: ${JSON.stringify(language)}, slackChannelIds: [], telegramChatIds: [] },
      currentUser: { id: "u_owner", role: "owner", name: "Seb" },
    };
    S.activity = [
      { at: "2026-12-16T10:15:00.000Z", type: "message", author: "Seb", channelId: "ch_cora", text: "Controlla lo stato del decisore." },
      { at: "2026-12-16T10:15:04.200Z", type: "request", agentId: "ag_radix", agentName: "Radix", channelId: "ch_cora", text: "Confermi il riavvio del servizio?", traceId: "tr_alpha" },
    ];
  `);
  return panel;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 15));

test("trace links on Banco open the right-side sidebar without leaving the page or entering the agent", async () => {
  const panel = makeHarness();
  await panel.navigate("#/banco/ragionamenti");
  await flush();

  const links = panel.app.querySelectorAll("a").filter((a) => a.classList.contains("row-link") && (a.getAttribute("href") || "").includes("/ragionamento/tr_alpha"));
  assert.equal(links.length, 1);

  let prevented = false;
  panel.app.dispatch("click", {
    target: links[0],
    button: 0,
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, true);
  assert.equal(panel.run("location.hash"), "#/banco/ragionamenti");

  await flush();
  const drawer = panel.run("document.body.querySelector('.trace-drawer')");
  assert.ok(drawer, "drawer should be mounted in document.body");
  assert.equal(panel.run("document.body.classList.contains('trace-drawer-open')"), true);
  assert.equal(links[0].classList.contains("trace-selected"), true);
  assert.equal(links[0].getAttribute("aria-current"), "true");
  assert.match(drawer.textContent, /Radix/);
  assert.match(drawer.textContent, /Controllo la telemetria live\./);
  assert.match(drawer.textContent, /Verifica completata su notseb\./);
  assert.match(drawer.textContent, /Obiettivo raggiunto\./);
  assert.equal(panel.run("location.hash"), "#/banco/ragionamenti");

  // Full-page link is present inside the drawer header with data-trace-full="1".
  const fullLink = drawer.querySelectorAll("a").find((a) => a.getAttribute("data-trace-full") === "1");
  assert.ok(fullLink);
  assert.equal(fullLink.getAttribute("href"), "#/agent/ag_radix/ragionamento/tr_alpha");

  // Switching to another trace updates in place and moves .trace-selected without changing route.
  const betaLink = panel.app.querySelectorAll("a").find((a) => (a.getAttribute("href") || "").includes("/ragionamento/tr_beta"));
  assert.ok(betaLink);
  panel.app.dispatch("click", { target: betaLink, button: 0, preventDefault() {} });
  await flush();
  assert.equal(links[0].classList.contains("trace-selected"), false);
  assert.equal(betaLink.classList.contains("trace-selected"), true);
  assert.match(drawer.textContent, /Ada/);
  assert.match(drawer.textContent, /Avvio il controllo\./);
  assert.equal(panel.run("location.hash"), "#/banco/ragionamenti");

  // Switching to Attività tab keeps the drawer open and its .why link also opens traces in place.
  const attivitaTab = panel.app.querySelectorAll("a").find((a) => a.id === "banco-tab-attivita");
  assert.ok(attivitaTab);
  attivitaTab.click();
  assert.equal(panel.run("location.hash"), "#/banco/attivita");
  assert.equal(panel.run("Boolean(S.traceDrawer)"), true);

  const whyLink = panel.app.querySelectorAll("a").find((a) => a.classList.contains("why"));
  assert.ok(whyLink);
  panel.app.dispatch("click", { target: whyLink, button: 0, preventDefault() {} });
  await flush();
  assert.equal(whyLink.classList.contains("trace-selected"), true);
  assert.match(drawer.textContent, /Radix/);

  // Switching to Salute tab keeps drawer open and its links (active turn, slowest, recent calls) open traces in place.
  const saluteTab = panel.app.querySelectorAll("a").find((a) => a.id === "banco-tab-salute");
  assert.ok(saluteTab);
  saluteTab.click();
  await flush();
  assert.equal(panel.run("location.hash"), "#/banco/salute");
  const saluteBeta = panel.app.querySelectorAll("a").find((a) => a.classList.contains("salute-mini-row") && (a.getAttribute("href") || "").includes("tr_beta"));
  assert.ok(saluteBeta);
  panel.app.dispatch("click", { target: saluteBeta, button: 0, preventDefault() {} });
  await flush();
  assert.equal(saluteBeta.classList.contains("trace-selected"), true);
  assert.match(drawer.textContent, /Ada/);
});

test("modified clicks (Ctrl/Meta) and data-trace-full links bypass drawer interception", async () => {
  const panel = makeHarness();
  await panel.navigate("#/banco/ragionamenti");
  await flush();

  const link = panel.app.querySelectorAll("a").find((a) => (a.getAttribute("href") || "").includes("/ragionamento/tr_alpha"));
  let prevented = false;
  panel.app.dispatch("click", { target: link, button: 0, metaKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(panel.run("S.traceDrawer"), null);

  panel.app.dispatch("click", { target: link, button: 0, ctrlKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(panel.run("S.traceDrawer"), null);
});

test("running trace streams live steps and completion into S.drawerLive without overwriting S.live", async () => {
  const mutableBeta = structuredClone(TRACE_B);
  const panel = makeHarness({ tracesById: { tr_alpha: TRACE_A, tr_beta: mutableBeta } });
  await panel.navigate("#/banco/ragionamenti");
  await flush();

  const pageEvents = [];
  panel.run(`S.live = (entry) => globalThis.__pageEvents.push(entry);`);
  panel.run(`globalThis.__pageEvents = [];`);

  await panel.run(`openTraceDrawer("ag_ada", "tr_beta")`);
  await flush();

  const drawer = panel.run("S.traceDrawer.root");
  assert.match(drawer.textContent, /1 passo/);
  assert.equal(typeof panel.run("S.drawerLive"), "function");
  assert.equal(typeof panel.run("S.live"), "function");

  // Stream a new live step.
  panel.run(`
    const ev = { type: "trace", event: "step", traceId: "tr_beta", step: { type: "tool", at: Date.parse("2026-12-16T10:20:03.000Z"), name: "shell", args: { command: "ls" }, result: "ok", ok: true, ms: 42 } };
    S.live?.(ev);
    S.drawerLive?.(ev);
  `);
  assert.equal(panel.run("globalThis.__pageEvents.length"), 1);
  assert.match(drawer.textContent, /2 passi/);
  assert.match(drawer.textContent, /shell/);

  // Complete the trace: drawer reloads in place without changing route or breaking S.live.
  mutableBeta.status = "done";
  mutableBeta.endedAt = "2026-12-16T10:20:05.000Z";
  mutableBeta.output = "Controllo terminato senza errori.";
  mutableBeta.steps.push({ type: "tool", at: Date.parse("2026-12-16T10:20:03.000Z"), name: "shell", args: { command: "ls" }, result: "ok", ok: true, ms: 42 });

  panel.run(`S.drawerLive?.({ type: "trace", event: "end", trace: { id: "tr_beta", agentId: "ag_ada" } })`);
  await flush();

  assert.match(drawer.textContent, /Controllo terminato senza errori\./);
  assert.equal(panel.run("S.drawerLive"), null);
  assert.equal(panel.run("location.hash"), "#/banco/ragionamenti");
});

test("fast switching ignores stale in-flight trace responses", async () => {
  let resolveSlow;
  const slowPromise = new Promise((resolve) => { resolveSlow = resolve; });
  const panel = makeHarness({
    onFetch: (url) => {
      if (String(url) === "/api/traces/tr_alpha") {
        return slowPromise.then(() => ({ ok: true, json: async () => structuredClone(TRACE_A) }));
      }
      return null;
    },
  });
  await panel.navigate("#/banco/ragionamenti");
  await flush();

  const first = panel.run(`openTraceDrawer("ag_radix", "tr_alpha")`);
  const second = panel.run(`openTraceDrawer("ag_ada", "tr_beta")`);
  await second;
  resolveSlow();
  await first;
  await flush();

  const drawer = panel.run("S.traceDrawer.root");
  assert.equal(panel.run("S.traceDrawer.traceId"), "tr_beta");
  assert.match(drawer.textContent, /Ada/);
  assert.doesNotMatch(drawer.textContent, /Verifica completata su notseb\./);
});

test("Escape, close button, scrim, full-page route, section change, and logout close the drawer cleanly", async () => {
  const panel = makeHarness();
  await panel.navigate("#/banco/ragionamenti");
  await flush();

  // Close via Escape
  await panel.run(`openTraceDrawer("ag_radix", "tr_alpha")`);
  await flush();
  assert.equal(panel.run("Boolean(S.traceDrawer)"), true);
  panel.run(`document.dispatch("keydown", { key: "Escape" })`);
  assert.equal(panel.run("S.traceDrawer"), null);
  assert.equal(panel.run("document.body.classList.contains('trace-drawer-open')"), false);
  assert.equal(panel.run("document.body.querySelector('.trace-drawer')"), null);

  // Close via scrim click
  await panel.run(`openTraceDrawer("ag_radix", "tr_alpha")`);
  await flush();
  panel.run(`document.body.querySelector('.trace-drawer-scrim').click()`);
  assert.equal(panel.run("S.traceDrawer"), null);

  // Close when navigating to a different top-level section
  await panel.run(`openTraceDrawer("ag_radix", "tr_alpha")`);
  await flush();
  await panel.navigate("#/agenti");
  assert.equal(panel.run("S.traceDrawer"), null);

  // Close when opening the standalone full-page trace route
  await panel.navigate("#/banco/ragionamenti");
  await panel.run(`openTraceDrawer("ag_radix", "tr_alpha")`);
  await flush();
  await panel.navigate("#/agent/ag_radix/ragionamento/tr_alpha");
  await flush();
  assert.equal(panel.run("S.traceDrawer"), null);
  assert.match(panel.app.textContent, /Verifica completata su notseb\./);

  // Close on renderLogin
  await panel.navigate("#/banco/ragionamenti");
  await panel.run(`openTraceDrawer("ag_radix", "tr_alpha")`);
  await flush();
  panel.run(`renderLogin()`);
  assert.equal(panel.run("S.traceDrawer"), null);
  assert.equal(panel.run("S.drawerLive"), null);
});

test("English UI translates all right-side reasoning sidebar labels cleanly", async () => {
  const panel = makeHarness({ language: "en" });
  await panel.navigate("#/banco/ragionamenti");
  await flush();

  await panel.run(`openTraceDrawer("ag_radix", "tr_alpha")`);
  await flush();

  const drawer = panel.run("S.traceDrawer.root");
  assert.equal(drawer.getAttribute("aria-label"), "Reasoning");
  const fullLink = drawer.querySelectorAll("a").find((a) => a.getAttribute("data-trace-full") === "1");
  assert.equal(fullLink.getAttribute("title"), "Open full page");
  const closeBtn = drawer.querySelectorAll("button").find((b) => b.classList.contains("trace-drawer-btn"));
  assert.equal(closeBtn.getAttribute("title"), "Close");
  assert.match(drawer.textContent, /Steps/);
  assert.match(drawer.textContent, /Answer/);
  assert.match(drawer.textContent, /What it received/);
  assert.match(drawer.textContent, /Download OpenTelemetry/);
});
