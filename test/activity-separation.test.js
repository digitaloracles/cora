import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { startCora } from "../src/main.js";
import { Store, TURN_ACTIVITY_TYPES } from "../src/store.js";
import { CHANNEL, GUILD, fakeDiscord, fakeDocker, fakeOllama, tempHome, waitFor } from "./helpers.js";
import { panelHarness } from "./panel.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 15));

test("Store rejects turn-duplicate activity entries and filters legacy rows on read", (t) => {
  const dir = tempHome();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  for (const type of TURN_ACTIVITY_TYPES) {
    store.appendActivity({ type, agentId: "ag_1", channelId: "ch_1", text: `ignored-${type}`, tool: "shell" });
  }
  store.appendActivity({ type: "message", author: "Seb", channelId: "ch_1", text: "Ciao team" });
  store.appendActivity({ type: "settings", text: "aspetto dello spazio aggiornato" });

  // Simulate an upgraded database that still holds historical turn-duplicate rows at the top of the activity table.
  const insertRaw = store.db.prepare("INSERT INTO activity(at, data) VALUES (?, ?)");
  for (let i = 0; i < 60; i += 1) {
    insertRaw.run(
      `2026-12-16T09:00:${String(i % 60).padStart(2, "0")}.000Z`,
      JSON.stringify({ at: `2026-12-16T09:00:${String(i % 60).padStart(2, "0")}.000Z`, type: "tool", agentId: "ag_1", tool: "shell", args: `step-${i}`, ok: true }),
    );
  }
  for (const legacyType of ["say", "pass", "routine-start", "routine-end", "progress-review"]) {
    insertRaw.run(
      "2026-12-16T09:05:00.000Z",
      JSON.stringify({ at: "2026-12-16T09:05:00.000Z", type: legacyType, agentId: "ag_1", text: `legacy-${legacyType}`, traceId: "tr_legacy" }),
    );
  }
  store.appendActivity({ type: "artifact", text: "Seb ha pubblicato v1 in docs/guide" });
  store.appendActivity({ type: "error", agentId: "ag_1", text: "timeout provider", traceId: "tr_err1" });

  const recent = store.recentActivity(20);
  assert.deepEqual(
    recent.map((entry) => entry.type),
    ["message", "settings", "artifact", "error"],
    "recentActivity must return only non-overlapping space/ops events even when legacy turn rows sit in SQLite",
  );
  assert.equal(recent.at(-1).traceId, "tr_err1");
});

test("live Cora server keeps tools, replies, PASS and routine lifecycle in traces and out of /api/activity", async (t) => {
  const dir = tempHome();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const discord = await fakeDiscord();
  t.after(() => discord.close());

  let mode = "tools";
  const ollama = await fakeOllama((body) => {
    const system = body.messages?.[0]?.content || "";
    const last = body.messages?.[body.messages.length - 1];
    if (system.includes("Rispondi SOLO con JSON") || system.includes("Decidi in una riga")) {
      return { content: JSON.stringify({ goal: "", met: true, action: "stay", leave: [], intent: "continue", reply: "" }) };
    }
    if (mode === "tools") {
      if (last?.role === "tool" && last.tool_name === "remember") {
        return { tool_calls: [{ function: { name: "recall", arguments: { query: "caffe" } } }] };
      }
      if (last?.role === "tool" && last.tool_name === "recall") {
        return { tool_calls: [{ function: { name: "ask_owner", arguments: { question: "Confermi la pubblicazione?", choices: ["Sì", "No"] } } }] };
      }
      if (last?.role === "tool" && last.tool_name === "ask_owner") {
        return { content: "Ho salvato il fatto e chiesto conferma." };
      }
      return { tool_calls: [{ function: { name: "remember", arguments: { fact: "Il caffè va servito caldo" } } }] };
    }
    if (mode === "pass") return { content: "PASS" };
    if (mode === "routine") return { content: "Controllo routine completato." };
    if (mode === "error") throw new Error("provider-down-test");
    return { content: "ok" };
  });
  t.after(() => ollama.close());
  const docker = fakeDocker();
  t.after(() => rmSync(docker.dir, { recursive: true, force: true }));
  const seed = new Store(dir);
  seed.updateSettings({ guildIds: [GUILD] });
  seed.close();

  const app = startCora({
    subscriptionUsageIntervalMs: 0,
    home: dir,
    host: "127.0.0.1",
    port: 0,
    adminPassword: "secret",
    sessionKey: "activity-separation-session",
    insecureCookies: true,
    useResidentSubscriptions: false,
    cloudUrl: "",
    cloudKey: "",
    cloudSpace: "",
    discordToken: "test-token",
    discordApi: discord.url,
    telegramToken: "",
    botTokenFor: () => "",
    ollamaUrl: ollama.url,
    ollamaKey: "test-ollama-key",
    orcaKey: "",
    claudeBin: "/missing/claude",
    codexBin: "/missing/codex",
    hermesBin: "/missing/hermes",
    ownerInstructions: "/missing/AGENTS.md",
    sshAuthorizedKeys: "/missing/keys",
    docker: docker.path,
    startBoxes: false,
    schedulerTickMs: 3600000,
  });
  await app.ready;
  t.after(() => app.stop());
  app.store.updateSettings({ defaultModel: "ollama/test-model", decisionModel: "ollama/test-model", goalMode: false, maxAgentTurns: 0 });

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Cora": "1" },
    body: JSON.stringify({ password: "secret" }),
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const call = async (path, { method = "GET", body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };

  await waitFor(() => app.discord.state === "ready" && app.discord.guilds.size === 2, { what: "discord ready" });
  await call("/api/settings", { method: "PUT", body: { guildIds: [GUILD], channelIds: [CHANNEL] } });
  const created = await call("/api/agents", { method: "POST", body: { name: "Radix", enabled: true, tools: false, model: "ollama/test-model" } });
  assert.equal(created.status, 201);
  const radix = created.data;

  // 1. Chat turn using tools (remember + recall + ask_owner) and replying
  mode = "tools";
  discord.say({ content: "@Radix salva il caffè e chiedi conferma" });
  await waitFor(() => discord.state.webhookPosts.some((m) => /Confermi la pubblicazione\?/.test(m.content || "")), { what: "ask_owner post" });
  await waitFor(async () => (await call(`/api/agents/${radix.id}/traces?limit=10`)).data.some((tr) => tr.status === "done" && Array.isArray(tr.tools) && tr.tools.includes("ask_owner")), { what: "tools trace done" });

  // 2. Chat turn that returns PASS
  mode = "pass";
  discord.say({ content: "@Radix chiacchiere libere" });
  await waitFor(async () => (await call(`/api/agents/${radix.id}/traces?limit=10`)).data.some((tr) => tr.status === "pass"), { what: "pass trace" });
  await waitFor(() => !app.orchestrator.threadWork.has(CHANNEL, radix.id) && !app.orchestrator.sessions.blocking(radix.id, CHANNEL), { what: "radix idle before routine" });

  // 3. Routine run
  mode = "routine";
  const routine = app.store.createRoutine(radix.id, { name: "Check mattutino", schedule: "0 9 * * *", prompt: "Controlla lo stato", channelId: CHANNEL });
  const runResult = await app.orchestrator.runRoutine(routine, { manual: true });
  assert.equal(runResult.status, "posted");

  // 4. Failing turn error (should log an operational error WITH traceId)
  mode = "error";
  discord.say({ content: "@Radix provoca un errore controllato" });
  await waitFor(async () => (await call(`/api/agents/${radix.id}/traces?limit=10`)).data.some((tr) => tr.status === "error"), { what: "error trace" });

  const activityRes = await call("/api/activity");
  assert.equal(activityRes.status, 200);
  const feed = activityRes.data;

  // Zero overlapping turn-step or turn-lifecycle types in /api/activity
  const forbidden = feed.filter((entry) => TURN_ACTIVITY_TYPES.has(entry.type));
  assert.deepEqual(forbidden, [], `expected no turn duplicates in /api/activity, found: ${JSON.stringify(forbidden)}`);

  // Genuine space/human/operational events remain present in /api/activity
  assert.ok(feed.some((entry) => entry.type === "message" && /salva il caffè/.test(entry.text || "")), "human message kept in Activity");
  assert.ok(feed.some((entry) => entry.type === "memory" && /caffè va servito caldo/.test(entry.text || "")), "memory mutation kept in Activity");
  const reqEntry = feed.find((entry) => entry.type === "request" && /Confermi la pubblicazione\?/.test(entry.text || ""));
  assert.ok(reqEntry, "owner request kept in Activity");
  assert.match(reqEntry.traceId || "", /^tr_[0-9a-f]+$/, "owner request links to its trace");
  const errEntry = feed.find((entry) => entry.type === "error" && entry.agentId === radix.id && /provider-down-test/.test(entry.text || ""));
  assert.ok(errEntry, "turn failure kept as operational error in Activity");
  assert.match(errEntry.traceId || "", /^tr_[0-9a-f]+$/, "turn failure links to its failing trace");

  // All agent turns and tool calls live in /api/traces
  const tracesRes = await call("/api/traces?limit=20");
  assert.equal(tracesRes.status, 200);
  const traces = tracesRes.data;
  const toolsTrace = traces.find((tr) => tr.status === "done" && Array.isArray(tr.tools) && tr.tools.includes("recall") && tr.tools.includes("remember"));
  assert.ok(toolsTrace, "tools turn is recorded in /api/traces with tool summary");
  assert.ok(traces.some((tr) => tr.status === "pass"), "PASS turn is recorded in /api/traces");
  assert.ok(traces.some((tr) => tr.kind === "routine" && tr.status === "done"), "routine run is recorded in /api/traces");
  assert.ok(traces.some((tr) => tr.id === errEntry.traceId && tr.status === "error"), "failing trace matches error entry traceId");
});

test("panel Activity feed filters turn duplicates, shows updated IT/EN hints, and opens sidebar from operational trace links", async () => {
  const TRACE_ERR = {
    id: "tr_err42",
    agentId: "ag_radix",
    kind: "chat",
    channelId: "ch_cora",
    channelName: "#cora",
    status: "error",
    model: "gemini/gemini-4-hydrogen",
    startedAt: "2026-12-16T10:30:00.000Z",
    endedAt: "2026-12-16T10:30:02.000Z",
    tokensIn: 500,
    tokensOut: 0,
    output: "",
    error: "HTTP 503 upstream",
    prompt: "Controlla lo stato",
    system: "Sei Radix.",
    steps: [],
  };
  const makePanel = (language = "it") => {
    const panel = panelHarness({
      language,
      hash: "#/banco/attivita",
      fetch: async (url) => {
        const s = String(url);
        if (s === "/api/traces?limit=20") return { ok: true, json: async () => [TRACE_ERR] };
        if (s === "/api/traces/tr_err42") return { ok: true, json: async () => structuredClone(TRACE_ERR) };
        if (s === "/api/otel") return { ok: true, json: async () => ({ enabled: false }) };
        return { ok: true, json: async () => ({}) };
      },
    });
    panel.run(`
      S.data = {
        agents: [{ id: "ag_radix", name: "Radix", color: "#264cd6", enabled: true, tools: true, sealed: false, model: "gemini/gemini-4-hydrogen", box: { running: true } }],
        models: [], routines: [], requests: [], threads: [], subscriptions: [], providerUsage: [],
        boxImage: { ready: true, name: "cora-box" },
        transport: "discord",
        channels: [{ id: "ch_cora", name: "#cora" }],
        discord: { state: "ready" }, telegram: { state: "off" }, slack: { state: "off" },
        settings: { language: ${JSON.stringify(language)}, slackChannelIds: [], telegramChatIds: [] },
        currentUser: { id: "u_owner", role: "owner", name: "Seb" },
      };
      S.activity = [
        { at: "2026-12-16T10:29:50.000Z", type: "tool", agentId: "ag_radix", tool: "shell", args: "git status", ok: true },
        { at: "2026-12-16T10:29:55.000Z", type: "say", agentId: "ag_radix", text: "Risposta duplicata", traceId: "tr_err42" },
        { at: "2026-12-16T10:29:56.000Z", type: "pass", agentId: "ag_radix", traceId: "tr_err42" },
        { at: "2026-12-16T10:29:57.000Z", type: "routine-start", agentId: "ag_radix", text: "Check" },
        { at: "2026-12-16T10:29:58.000Z", type: "routine-end", agentId: "ag_radix", text: "Check", ok: true },
        { at: "2026-12-16T10:29:58.500Z", type: "progress-review", agentId: "ag_radix", text: "Progress judge gemini: accepted (1200 ms)" },
        { at: "2026-12-16T10:29:59.000Z", type: "message", author: "Seb", channelId: "ch_cora", text: "Controlla il cluster" },
        { at: "2026-12-16T10:30:02.000Z", type: "error", agentId: "ag_radix", agentName: "Radix", channelId: "ch_cora", text: "HTTP 503 upstream", traceId: "tr_err42" },
      ];
    `);
    return panel;
  };

  // Italian panel
  const itPanel = makePanel("it");
  await itPanel.navigate("#/banco/attivita");
  await flush();
  const feedList = itPanel.app.querySelector(".feed");
  assert.ok(feedList, "feed list should render");
  const feedItems = feedList.querySelectorAll("li");
  assert.equal(feedItems.length, 2, "only genuine space/ops entries render in Attività");
  assert.match(itPanel.app.textContent, /Eventi dello spazio, messaggi, richieste, configurazioni e avvisi, in diretta\./);
  assert.match(itPanel.app.textContent, /Controlla il cluster/);
  assert.match(itPanel.app.textContent, /HTTP 503 upstream/);
  assert.doesNotMatch(itPanel.app.textContent, /git status|Risposta duplicata/);

  // Clicking the .why bulb on an operational error opens the right-side sidebar without changing page.
  const why = feedList.querySelector(".why");
  assert.ok(why);
  itPanel.app.dispatch("click", { target: why, button: 0, preventDefault() {} });
  await flush();
  assert.equal(itPanel.run("location.hash"), "#/banco/attivita");
  assert.equal(itPanel.run("S.traceDrawer?.traceId"), "tr_err42");
  assert.match(itPanel.run("S.traceDrawer.root.textContent"), /HTTP 503 upstream/);

  // Live SSE turn-duplicate events are ignored; genuine events prepend live.
  itPanel.run(`
    connectEvents();
    S.events.onmessage({ data: JSON.stringify({ at: "2026-12-16T10:31:00.000Z", type: "tool", agentId: "ag_radix", tool: "recall", args: "foo" }) });
    S.events.onmessage({ data: JSON.stringify({ at: "2026-12-16T10:31:01.000Z", type: "say", agentId: "ag_radix", text: "Altra risposta" }) });
    S.events.onmessage({ data: JSON.stringify({ at: "2026-12-16T10:31:01.500Z", type: "progress-review", agentId: "ag_radix", text: "Progress judge gemini: accepted (900 ms)" }) });
    S.events.onmessage({ data: JSON.stringify({ at: "2026-12-16T10:31:02.000Z", type: "request", agentId: "ag_radix" }) });
    S.events.onmessage({ data: JSON.stringify({ at: "2026-12-16T10:31:03.000Z", type: "request", agentId: "ag_radix", channelId: "ch_cora", text: "Posso procedere?", traceId: "tr_err42" }) });
  `);
  await flush();
  const afterSse = feedList.querySelectorAll("li");
  assert.equal(afterSse.length, 3, "bare request ping and turn duplicates do not add rows; real request with text does");
  assert.match(afterSse[0].textContent, /Posso procedere\?/);
  assert.doesNotMatch(itPanel.app.textContent, /Altra risposta|recall foo/);

  // English panel translations
  const enPanel = makePanel("en");
  await enPanel.navigate("#/banco/attivita");
  await flush();
  assert.match(enPanel.app.textContent, /Space events, messages, requests, settings and alerts, live\./);
});
