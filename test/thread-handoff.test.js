import assert from "node:assert/strict";
import { test } from "node:test";
import { startCora } from "../src/main.js";
import { Store } from "../src/store.js";
import { CHANNEL, GUILD, MAIN_TOKEN, OWNER, STRANGER, fakeDiscord, fakeDocker, fakeOllama, sleep, tempHome, waitFor } from "./helpers.js";

async function discordFixture(t, { reply, goal, check, evaluate } = {}) {
  const discord = await fakeDiscord();
  const control = {
    reply: reply || (() => ({ content: "Fatto." })),
    goal: goal || (() => "Obiettivo completato."),
    check: check || (() => JSON.stringify({ met: true, blocked: false, reason: "Verificato." })),
    evaluate: evaluate || (() => JSON.stringify({ intent: "continue", reply: "" })),
  };
  const ollama = await fakeOllama((body) => {
    const sys = String(body.messages?.[0]?.content || "");
    if (sys.startsWith("Scrivi la condizione")) return { content: control.goal(body) };
    if (sys.startsWith("Giudichi se un compito")) return { content: control.check(body) };
    if (sys.startsWith("Valuti l'intenzione")) return { content: control.evaluate(body) };
    if (sys.startsWith("Valuti il disingaggio")) return { content: JSON.stringify({ leave: [] }) };
    return control.reply(body);
  });
  const home = tempHome();
  const seed = new Store(home);
  seed.updateSettings({ guildIds: [GUILD], ownerIds: [OWNER] });
  seed.close();
  const app = startCora({
    home,
    host: "127.0.0.1",
    port: 0,
    adminPassword: "fixture-password",
    sessionKey: "fixture-session",
    insecureCookies: true,
    useResidentSubscriptions: false,
    cloudUrl: "",
    cloudKey: "",
    cloudSpace: "",
    discordToken: MAIN_TOKEN,
    discordApi: discord.url,
    telegramToken: "",
    botTokenFor: () => "",
    ollamaUrl: ollama.url,
    ollamaKey: "fixture-key",
    orcaKey: "",
    claudeBin: "/missing/claude",
    codexBin: "/missing/codex",
    hermesBin: "/missing/hermes",
    ownerInstructions: "/missing/AGENTS.md",
    sshAuthorizedKeys: "/missing/keys",
    docker: fakeDocker().path,
    startBoxes: false,
    schedulerTickMs: 3600000,
  });
  await app.ready;
  await waitFor(() => app.discord.state === "ready" && app.discord.guilds.size === 2, { what: "discord gateway ready" });
  app.store.updateSettings({
    defaultModel: "ollama/test-model",
    decisionModel: "ollama/test-model",
    decisionBackups: [],
    guildIds: [GUILD],
    ownerIds: [OWNER],
    goalMode: true,
    maxAgentTurns: 0,
  });
  let stopped = false;
  const stop = async () => {
    if (!stopped) {
      stopped = true;
      await app.stop();
      await ollama.close();
      await discord.close();
    }
  };
  t.after(stop);
  const quiet = () => waitFor(() => app.orchestrator.quiet(), { what: "orchestrator quiet", timeout: 15000 });
  return { app, discord, control, quiet };
}

test("end-to-end thread handoff: mid-turn owner clarifications survive into goalFor, thread_open starts real turn in new thread without waking @Colleague or false disengagement, and origin closes cleanly", async (t) => {
  const f = await discordFixture(t);
  const buzz = f.app.store.createAgent({ name: "Buzz", model: "ollama/test-model", tools: true, chattiness: 0, channelIds: [CHANNEL] });
  const ada = f.app.store.createAgent({ name: "Ada", model: "ollama/test-model", tools: true, chattiness: 0, channelIds: [CHANNEL] });

  // Open an existing origin thread (REF-285) under CHANNEL.
  const originThread = await f.app.orchestrator.openThread(buzz, CHANNEL, { name: "REF-285 — Prompt Cache" });
  const originId = originThread.id;

  const evalReplies = [];
  const goalForInputs = [];
  const goalCheckInputs = [];
  const adaCalls = [];
  let newThreadId = "";
  let originStep = 0;
  let newThreadCalls = 0;

  f.control.evaluate = (body) => {
    const user = String(body.messages[1].content);
    evalReplies.push(user);
    if (user.includes("Dashboard specifica su admin panel?")) {
      return JSON.stringify({ intent: "update", reply: "speculative update" });
    }
    if (user.includes("Su un tab dove ci sono i consumi")) {
      return JSON.stringify({ intent: "continue", reply: "prendo i numeri da lì per il confronto" });
    }
    if (user.includes("La stessa pagina")) {
      return JSON.stringify({ intent: "continue", reply: "nonproduction" });
    }
    return JSON.stringify({ intent: "continue", reply: "" });
  };

  f.control.goal = (body) => {
    const user = String(body.messages[1].content);
    goalForInputs.push(user);
    if (user.includes("REF-324")) return "Tab Cache nella pagina Costs implementato su staging per REF-324.";
    if (user.includes("Su un tab dove ci sono i consumi") && user.includes("La stessa pagina")) {
      return "Misura REF-285 consegnata e tab Cache nella stessa pagina Costs avviata su REF-324.";
    }
    return "Misura cache REF-285 completata.";
  };

  f.control.check = (body) => {
    const user = String(body.messages[1].content);
    goalCheckInputs.push(user);
    if (user.includes("Handoff confermati da Cora (turni reali già avviati in nuovi thread dedicati):")) {
      return JSON.stringify({ met: true, blocked: false, reason: "Misura completata e handoff su REF-324 confermato da Cora." });
    }
    if (user.includes("Tab Cache pronta su staging")) {
      return JSON.stringify({ met: true, blocked: false, reason: "Tab Cache completato in REF-324." });
    }
    return JSON.stringify({ met: false, blocked: false, reason: "Manca ancora il completamento." });
  };

  f.control.reply = (body) => {
    const system = String(body.messages[0]?.content || "");
    if (system.startsWith("Sei Ada.")) {
      adaCalls.push(body);
      return { content: "Ada non doveva essere svegliata!" };
    }
    const firstUser = String(body.messages[1]?.content || "");
    const inNewThread = Boolean(newThreadId && firstUser.includes("REF-324 — Tab Cache in Costs"));
    if (inNewThread) {
      newThreadCalls += 1;
      const last = body.messages[body.messages.length - 1];
      if (newThreadCalls === 1) {
        assert.ok(body.tools.some((tool) => tool.function.name === "shell"), "new thread turn must inherit owner computer authorization");
        return { tool_calls: [{ function: { name: "list_routines", arguments: {} } }] };
      }
      assert.equal(last.role, "tool");
      return { content: "Tab Cache pronta su staging in REF-324." };
    }

    originStep += 1;
    const last = body.messages[body.messages.length - 1];
    if (originStep === 1) {
      // Simulate Seb sending the 3 rapid messages mid-turn while Buzz works in REF-285.
      f.discord.say({ channel: originId, content: "@Buzz Dashboard specifica su admin panel?" });
      return { tool_calls: [{ function: { name: "list_routines", arguments: { step: 1 } } }] };
    }
    if (originStep === 2) {
      f.discord.say({ channel: originId, content: "Su un tab dove ci sono i consumi" });
      return { tool_calls: [{ function: { name: "list_routines", arguments: { step: 2 } } }] };
    }
    if (originStep === 3) {
      f.discord.say({ channel: originId, content: "La stessa pagina" });
      return { tool_calls: [{ function: { name: "list_routines", arguments: { step: 3 } } }] };
    }
    if (originStep === 4) {
      return {
        tool_calls: [{
          function: {
            name: "thread_open",
            arguments: {
              name: "REF-324 — Tab Cache in Costs",
              text: "Apro il thread dedicato per REF-324.",
              task: "Implementa la tab Cache nella stessa pagina Costs su staging per REF-324, fermati prima della produzione e passa poi ad @Ada per il gate.",
            },
          },
        }],
      };
    }
    if (last.role === "tool" && String(last.content).includes("Cora thread handoff receipt:")) {
      const receipt = JSON.parse(/Cora thread handoff receipt: (\{[^\n]*\})/.exec(last.content)[1]);
      newThreadId = receipt.thread_id;
      assert.equal(receipt.handoff_started, true);
      assert.equal(receipt.parent_id, CHANNEL);
      return { content: `Misura REF-285 chiusa; lavoro REF-324 avviato nel thread ${newThreadId}.` };
    }
    return { content: "Misura REF-285 chiusa." };
  };

  f.discord.say({ channel: originId, content: "@Buzz misura la cache su REF-285" });

  await waitFor(() => Boolean(newThreadId), { what: "new REF-324 thread opened with handoff" });
  await waitFor(() => f.discord.state.webhookPosts.some((p) => p.channelId === newThreadId && p.content.includes("Tab Cache pronta su staging in REF-324.")), { what: "Buzz real turn finished in REF-324" });
  await waitFor(() => f.discord.state.webhookPosts.some((p) => p.channelId === originId && p.content.includes("Misura REF-285 chiusa")), { what: "Buzz closed REF-285" });
  await f.quiet();

  const originPosts = f.discord.state.webhookPosts.filter((p) => p.channelId === originId).map((p) => p.content);
  const newPosts = f.discord.state.webhookPosts.filter((p) => p.channelId === newThreadId).map((p) => p.content);

  assert.ok(!originPosts.some((m) => /prendo i numeri|nonproduction|speculative/.test(m)), `no speculative replies in origin thread: ${JSON.stringify(originPosts)}`);
  assert.ok(!originPosts.some((m) => /aggiorno il compito.*proseguo/.test(m)), `origin thread must not post 'e proseguo' on handoff closure: ${JSON.stringify(originPosts)}`);
  assert.equal(adaCalls.length, 0, "@Ada mentioned in handoff task must never be summoned automatically");
  assert.ok(newPosts.includes("Apro il thread dedicato per REF-324."), "opening text delivered in new thread");
  assert.ok(newPosts.includes("Tab Cache pronta su staging in REF-324."), "real handoff turn delivered in new thread");
  assert.ok(goalForInputs.some((g) => g.includes("Dashboard specifica su admin panel?") && g.includes("Su un tab dove ci sono i consumi") && g.includes("La stessa pagina")), "goalFor received all consecutive owner clarifications");
  assert.ok(goalCheckInputs.some((c) => c.includes("Handoff confermati da Cora") && c.includes(newThreadId)), "goalCheck in origin thread received confirmed Cora handoff");
  assert.equal(f.app.orchestrator.state(newThreadId).focus?.ids.includes(buzz.id), true, "Buzz stays engaged in new thread");
  assert.equal(f.app.orchestrator.state(newThreadId).focus?.ids.includes(ada.id), false, "Ada is not engaged in new thread");
});

test("thread handoff: authorized non-owner Discord user succeeds, stranger is refused before opening thread, and max depth blocks at 2", async (t) => {
  const f = await discordFixture(t);
  f.app.store.updateSettings({ goalMode: false });
  const buzz = f.app.store.createAgent({ name: "Buzz", model: "ollama/test-model", tools: true, chattiness: 0, channelIds: [CHANNEL] });
  const ALLOWED_USER = "300000000000000099";
  f.app.store.updateSettings({ permissions: [{ id: `discord:${ALLOWED_USER}`, agents: [buzz.id] }] });

  // 1. Stranger calling thread_open with task is refused BEFORE creating any Discord thread
  let strangerToolResult = "";
  const threadsBeforeStranger = f.discord.state.threads.size;
  f.control.reply = (body) => {
    const last = body.messages[body.messages.length - 1];
    if (last.role === "tool") {
      strangerToolResult = String(last.content);
      return { content: "Non autorizzato." };
    }
    return { tool_calls: [{ function: { name: "thread_open", arguments: { name: "Unauthorized thread", task: "Run shell" } } }] };
  };
  f.discord.say({ channel: CHANNEL, author: STRANGER, username: "Ospite", content: "@Buzz apri un thread ed esegui" });
  await waitFor(() => f.discord.state.webhookPosts.some((p) => p.content === "Non autorizzato."));
  await f.quiet();
  assert.match(strangerToolResult, /error: thread handoff requires an authorized chat turn/);
  assert.equal(f.discord.state.threads.size, threadsBeforeStranger, "no orphaned thread created for unauthorized handoff");

  // 2. Authorized non-owner Discord user succeeds, without text posts Cora notice, and depth cap blocks 3rd hop (depth 2 -> 3)
  const openedIds = [];
  let depthBlockedError = "";
  f.control.reply = (body) => {
    const last = body.messages[body.messages.length - 1];
    const firstUser = String(body.messages[1]?.content || "");
    if (last.role === "user" && String(last.content).includes("Prima di chiudere")) {
      return { content: "DONE" };
    }
    if (last.role === "tool") {
      const text = String(last.content);
      const match = /Cora thread handoff receipt: (\{[^\n]*\})/.exec(text);
      if (match) openedIds.push(JSON.parse(match[1]).thread_id);
      if (text.includes("maximum thread handoff depth")) depthBlockedError = text;
      return { content: text.startsWith("error:") ? "Limite profondità raggiunto." : "Handoff avviato." };
    }
    if (firstUser.includes("Hop 2")) {
      return { tool_calls: [{ function: { name: "thread_open", arguments: { name: "Hop 3", task: "Third hop should fail" } } }] };
    }
    if (firstUser.includes("Hop 1")) {
      assert.ok(body.tools.some((tool) => tool.function.name === "shell"), "authorized non-owner keeps computer authorization in handed-off thread");
      return { tool_calls: [{ function: { name: "thread_open", arguments: { name: "Hop 2", task: "Continue in hop 2" } } }] };
    }
    return { tool_calls: [{ function: { name: "thread_open", arguments: { name: "Hop 1", task: "Continue in hop 1" } } }] };
  };
  f.discord.say({ channel: CHANNEL, author: ALLOWED_USER, username: "Sncl", content: "@Buzz sposta questo lavoro in un thread" });
  await waitFor(() => Boolean(depthBlockedError), { what: "depth limit enforced on 3rd hop" });
  await f.quiet();
  assert.equal(openedIds.length, 2, "depths 1 and 2 succeed");
  assert.match(depthBlockedError, /error: maximum thread handoff depth reached/);
  assert.ok(!Array.from(f.discord.state.threads.values()).some((th) => th.name === "Hop 3"), "Hop 3 thread was never opened");
  assert.ok(f.discord.state.webhookPosts.some((p) => p.channelId === openedIds[0] && p.username === "Cora" && p.content.includes("Lavoro spostato")), "without text, Cora posts a visible handoff notice in the new thread");
});
