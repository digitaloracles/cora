import assert from "node:assert/strict";
import { test } from "node:test";
import { accountUnavailable, modelFailed } from "../src/brain.js";
import { startCora } from "../src/main.js";
import { Store, replyChain } from "../src/store.js";
import { CHANNEL, OWNER, fakeDocker, fakeOllama, tempHome } from "./helpers.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";

test("an account that cannot answer is told apart from any other failure", () => {
  for (const message of ["subscription da collegare", "Claude: not logged in, collega la subscription", "ollama 500: out of credits", "429 rate limit", "You've hit your usage limit", "401 Unauthorized", "Insufficient Balance", "invalid api key",
    "You've hit your 5-hour limit", "Claude AI usage limit reached|1764000000", "You've hit your limit · resets 7pm (Europe/Rome)", "You're out of extra usage", "Your organization has disabled Claude subscription access for Claude Code",
    "kimi: llm request failed turnStep=0.1 model=kimi-code/kimi-for-coding errorName=quota_exhausted errorMessage=\"You've reached your 5-hour usage limit.\" statusCode=429", "grok: Not signed in. To authenticate without a browser, run grok login --device-code"]) {
    assert.equal(accountUnavailable(new Error(message)), true, message);
  }
  assert.equal(accountUnavailable(Object.assign(new Error("quota"), { code: "GEMINI_QUOTA_EXHAUSTED" })), true);
  for (const message of ["boom", "subscription in aggiornamento, riprova", "ENOENT"]) assert.equal(accountUnavailable(new Error(message)), false, message);
  assert.equal(accountUnavailable(Object.assign(new Error("401"), { name: "AbortError" })), false, "a stopped turn never moves to a backup");
});

test("a model that broke down is told apart from a stop, a time-out or a refused request", () => {
  for (const message of ["API Error: 529 overloaded_error", "502 Bad Gateway", "claude exited with null and said nothing", "fetch failed", "You've hit your 5-hour limit",
    "grok: error_during_execution", "kimi: See log: /tmp/kimi-abc/logs/kimi-code.log", "kimi: failed to run prompt: Prompt turn ended with reason: failed",
    "hermes: runtime failed to start (its Python environment did not come up)",
    'gemini: {"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
    "gemini: Error 404 (NOT_FOUND): Requested entity was not found.",
    "gemini: Requested entity was not found.",
    "gemini: 404 NOT_FOUND",
    "gemini: NOT_FOUND",
    "ollama local-model: 404",
    "502 Bad Gateway after 404 tokens",
    "ollama 404: model \'missing\' not found"]) assert.equal(modelFailed(new Error(message)), true, message);
  for (const message of ["boom", "ENOENT", "Encrypted-only mode", "file not found", "404 items left"]) assert.equal(modelFailed(new Error(message)), false, message);
  assert.equal(modelFailed(Object.assign(new Error("overloaded"), { name: "AbortError" })), false);
  assert.equal(modelFailed(Object.assign(new Error("no answer within 600s"), { timedOut: true })), false);
});

test("NOT-318: a 404 in tool or harness output does not signal a missing model", () => {
  for (const message of [
    "codex: curl -sS https://api.example.test/health -> 404 Not Found",
    "wget https://example.test returned 404 Not Found",
    "remote: HTTP 404 Not Found",
    "curl (22): 404 Not Found",
    "curl: (22): 404 Not Found",
    "  curl (22): 404 Not Found",
    "git (origin): 404 Not Found",
    "src/main.js: 404 Not Found",
    "src/main.js:404 Not Found",
    "codex: api/credits: 404 Not Found",
    "GET https://example.test/credits -> 404 Not Found",
    "https://example.test/500 -> HTTP 404 Not Found",
    "HTTP 404 Not Found: /credits",
    "credits: HTTP 404 Not Found",
    "api/credits: 404 Not Found",
    "codex: curl https://example.test/credits -> 404 for page",
    "codex: curl https://example.test/credits\nHTTP 404 Not Found",
    "codex: curl https://example.test/500 -> 404 Not Found",
    "WP REST API: rest_no_route 404 Not Found",
    "codex: API error: 404 Not Found",
    "codex: command failed: API error (404) Not Found",
    "codex: curl https://example.test/credits -> 404 Not Found",
    "gemini: HTTP 404 Not Found",
    "gemini: tool failed: 404 NOT_FOUND",
    'gemini: {"error":{"code":404,"message":"Missing tool resource"}}',
    'gemini: {"error":{"code":404,"status":"NOT_FOUND"',
    "gemini: curl https://example.test/404 -> 404 Not Found",
    'tool: {"error":{"code":404,"status":"NOT_FOUND","message":"Requested entity was not found."}}',
    "NOT_FOUND",
    "404 Not Found",
  ]) {
    const error = new Error(message);
    assert.equal(modelFailed(error), false, message);
    assert.equal(accountUnavailable(error), false, message);
  }
});

test("NOT-318: a 404 on the same line does not hide a model failure", () => {
  for (const message of [
    "claude exited with null and said nothing 404 Not Found",
    "codex: exited with null and said nothing HTTP 404 Not Found",
    "bad gateway 404 Not Found",
    "fetch failed 404 Not Found",
    "bad gateway NOT_FOUND",
    "claude exited with null HTTP 404 Not Found: /credits",
  ]) {
    const error = new Error(message);
    assert.equal(modelFailed(error), true, message);
    assert.equal(accountUnavailable(error), false, message);
  }
});

test("NOT-318: a 404 on the same line does not hide an exhausted account", () => {
  for (const message of [
    "You've hit your usage limit 404 Not Found",
    "quota exceeded (404 Not Found)",
    "quota exceeded: Requested entity was not found.",
    "quota exceeded https://example.test/credits -> 404 Not Found",
    "grok: You've hit your 5-hour limit curl (22): 404 Not Found",
  ]) {
    const error = new Error(message);
    assert.equal(modelFailed(error), true, message);
    assert.equal(accountUnavailable(error), true, message);
  }
});

test("NOT-318: a tool's 404 does not hide a crash or exhaust an account on a missing model", () => {
  for (const message of [
    "codex: exited with null and said nothing\nnpm ERR! 404 Not Found - GET https://registry.npmjs.org/x",
    "codex: exited with null and said nothing npm ERR! 404 Not Found",
    "bad gateway\nwget https://example.test/health returned 404 Not Found",
    "deepseek/deepseek-v4.1-flash: 404",
    "OrcaRouter some-model: 404",
    "OrcaRouter vendor/model:cloud: 404",
    "MartLLM (gpt-x): 404",
    "ollama qwen3:cloud: 404",
  ]) {
    const error = new Error(message);
    assert.equal(modelFailed(error), true, message);
    assert.equal(accountUnavailable(error), false, message);
  }
});

test("NOT-318: an independent account failure still counts next to a tool's 404", () => {
  for (const message of [
    "grok: You've hit your 5-hour limit\ncurl: (22) The requested URL returned error: 404",
    "curl: (22) The requested URL returned error: 404\r\ngrok: You've hit your 5-hour limit",
    "codex: You've hit your usage limit curl: (22) The requested URL returned error: 404",
    "claude: not logged in\ngh: Not Found (HTTP 404)",
  ]) {
    const error = new Error(message);
    assert.equal(modelFailed(error), true, message);
    assert.equal(accountUnavailable(error), true, message);
  }
});

test("an agent whose own account cannot answer replies on the space's backups, and a limit mid-task hands the work over", async (t) => {
  const asked = [];
  let script = null;
  const ollama = await fakeOllama(async (body) => {
    const system = String(body.messages[0]?.content || "");
    if (!/^Sei Nico\./.test(system)) return { content: /^Giudichi/.test(system) ? JSON.stringify({ met: true, reason: "" }) : "NESSUNO" };
    asked.push(body.model);
    if (script) return script(body);
    if (body.model === "broken-model") throw new Error("out of credits");
    return { content: `Eccomi, rispondo con ${body.model}.` };
  });
  const home = tempHome();
  const seed = new Store(home);
  seed.updateSettings({ ownerIds: [OWNER], brainBackups: [{ model: "ollama/broken-model" }], decisionBackups: [{ model: "ollama/test-model" }, { model: "ollama/broken-model" }] });
  seed.close();
  const app = startCora({ home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-reply-backups",
    discordToken: "", telegramToken: "", ollamaUrl: ollama.url, ollamaKey: "test-ollama-key", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse", botTokenFor: () => "",
    docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  const logged = [];
  const log = app.brain.log;
  app.brain.log = (entry) => { logged.push(entry); return log?.(entry); };
  t.after(async () => {
    await app.stop();
    await ollama.close();
  });

  const created = app.store.createAgent({ name: "Nico", model: "ollama/test-model" });
  const nico = { ...created, model: "codex/gpt-6-sol", subscriptionId: undefined };
  assert.deepEqual(replyChain(app.store.settings, nico).map((entry) => entry.model), ["codex/gpt-6-sol", "ollama/broken-model", "ollama/test-model"],
    "its own model first, then the brain's and the decision maker's backups, each once");

  const said = [];
  const turn = (agent) => app.brain.chatTurn({
    agent, forced: true, computer: false, channel: { id: CHANNEL, name: "general" },
    history: [{ id: "m1", kind: "owner", authorId: OWNER, authorName: "Seb", content: "@Nico ci sei?", at: Date.now(), addressed: [agent.id] }],
    say: async (text) => { said.push(text); return { ok: true, text: "posted" }; }, inbox: () => [], postFile: async () => ({}), onMessageHandled: () => {},
  });

  const reply = await turn(nico);
  assert.match(reply.text, /Eccomi, rispondo con test-model/, "the disconnected account no longer leaves the agent mute");
  assert.deepEqual(asked, ["broken-model", "test-model"]);
  const warning = logged.find((entry) => entry.type === "warning" && /modello di riserva/.test(entry.text));
  assert.match(warning.text, /Nico ha risposto con il modello di riserva ollama\/test-model: codex\/gpt-6-sol: subscription da collegare · ollama\/broken-model: .*out of credits/);

  // Once a tool ran, a later account failure hands the turn to the next model with what was done: nothing is done twice.
  asked.length = 0;
  let step = 0;
  let handover = "";
  script = (body) => {
    if (body.model === "test-model") {
      step += 1;
      if (step === 1) return { content: "", tool_calls: [{ function: { name: "say", arguments: { text: "Ci guardo" } } }] };
      throw new Error("401 Unauthorized");
    }
    handover = body.messages.map((message) => String(message.content || "")).join("\n");
    return { content: `Continuo io con ${body.model}.` };
  };
  const taken = await turn({ ...created, model: "ollama/test-model", fallbacks: [{ model: "ollama/backup-model", subscriptionId: "", credentialId: "" }] });
  assert.match(taken.text, /Continuo io con backup-model/);
  assert.deepEqual(said, ["Ci guardo"], "the message already sent is not sent again");
  assert.deepEqual(asked, ["test-model", "test-model", "backup-model"]);
  assert.match(handover, /\[Cora: cambio di modello\] ollama\/test-model si è fermato \(.*401 Unauthorized\) mentre lavorava: continui tu con ollama\/backup-model/);
  assert.match(handover, /say \{"text":"Ci guardo"\}/, "the next model reads the actions already recorded");

  // Any other failure is not an account problem: it surfaces as before.
  asked.length = 0;
  script = () => { throw new Error("boom"); };
  await assert.rejects(turn({ ...created, model: "ollama/test-model" }), /boom/);
  assert.deepEqual(asked, ["test-model"]);
});

test("a limit after the agent asked the owner something still hands the turn over, and the question is not asked again", async (t) => {
  const asked = [];
  const prompts = [];
  const ollama = await fakeOllama(async (body) => {
    const system = String(body.messages[0]?.content || "");
    if (!/^Sei Fab\./.test(system)) return { content: /^Giudichi/.test(system) ? JSON.stringify({ met: true, reason: "" }) : "NESSUNO" };
    asked.push(body.model);
    prompts.push(body.messages.map((message) => String(message.content || "")).join("\n"));
    if (body.model === "main-account") {
      if (asked.length === 1) return { content: "", tool_calls: [{ function: { name: "ask_owner", arguments: { question: "A quali cartelle deve arrivare la funzione?" } } }] };
      if (asked.length === 2) return { content: "", tool_calls: [{ function: { name: "remember", arguments: { fact: "Fab lavora alle funzioni" } } }] };
      throw new Error("claude: You've hit your 5-hour limit · resets 9pm (Europe/Rome)");
    }
    return { content: `Continuo io con ${body.model}.` };
  });
  const home = tempHome();
  const seed = new Store(home);
  seed.updateSettings({ ownerIds: [OWNER] });
  seed.close();
  const app = startCora({ home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-chain-after-ask",
    discordToken: "", telegramToken: "", ollamaUrl: ollama.url, ollamaKey: "test-ollama-key", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse", botTokenFor: () => "",
    docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  const questions = [];
  app.brain.ask = async (agent, request) => { questions.push(request.question); return { id: `q${questions.length}`, where: "general", here: true }; };
  t.after(async () => {
    await app.stop();
    await ollama.close();
  });

  const fab = app.store.createAgent({ name: "Fab", model: "ollama/main-account", fallbacks: [{ model: "ollama/backup-account" }] });
  const reply = await app.brain.chatTurn({
    agent: app.store.agent(fab.id), forced: true, computer: false, channel: { id: CHANNEL, name: "general" },
    history: [{ id: "m1", kind: "owner", authorId: OWNER, authorName: "Seb", content: "@Fab fai le funzioni", at: Date.now(), addressed: [fab.id] }],
    say: async () => ({ ok: true, text: "posted" }), inbox: () => [], postFile: async () => ({}), onMessageHandled: () => {},
  });
  assert.match(reply.text, /Continuo io con backup-account/, "a question asked earlier in the turn does not leave the agent mute on a limit");
  assert.deepEqual(asked, ["main-account", "main-account", "main-account", "backup-account"]);
  assert.deepEqual(questions, ["A quali cartelle deve arrivare la funzione?"], "the owner is asked once");
  assert.match(prompts.at(-1), /\[Cora: cambio di modello\] ollama\/main-account si è fermato \(.*5-hour limit/);
  assert.match(prompts.at(-1), /\[Domande già fatte al proprietario: non rifarle, la risposta arriverà in questa conversazione\]\n- A quali cartelle deve arrivare la funzione\?/,
    "the next model knows the question is already out, even when it fell out of the recorded actions");
});

test("an agent's own chain: two accounts and another harness, in order, and the spent one is passed over", async (t) => {
  const asked = [];
  const prompts = [];
  const ollama = await fakeOllama(async (body) => {
    const system = String(body.messages[0]?.content || "");
    if (!/^Sei Ada\./.test(system)) return { content: /^Giudichi/.test(system) ? JSON.stringify({ met: true, reason: "" }) : "NESSUNO" };
    asked.push(body.model);
    prompts.push(body.messages.map((message) => String(message.content || "")).join("\n"));
    if (body.model === "first-account") {
      if (prompts.length === 1) return { content: "", tool_calls: [{ function: { name: "remember", arguments: { fact: "Ada lavora sulla catena" } } }] };
      throw new Error("You've hit your 5-hour limit · resets 7pm");
    }
    if (body.model === "second-account") throw new Error("API Error: 529 overloaded_error");
    return { content: `Fatto con ${body.model}.` };
  });
  const home = tempHome();
  const seed = new Store(home);
  seed.updateSettings({ ownerIds: [OWNER], brainBackups: [{ model: "ollama/space-backup" }] });
  seed.close();
  const app = startCora({ home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-agent-chain",
    discordToken: "", telegramToken: "", ollamaUrl: ollama.url, ollamaKey: "test-ollama-key", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse", botTokenFor: () => "",
    docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(async () => {
    await app.stop();
    await ollama.close();
  });

  const ada = app.store.createAgent({ name: "Ada", model: "ollama/first-account", fallbacks: [
    { model: "ollama/second-account" }, { model: "ollama/other-harness" }, { model: "ollama/first-account" }, { model: "ollama/second-account" },
  ] });
  assert.deepEqual(ada.fallbacks.map((entry) => entry.model), ["ollama/second-account", "ollama/other-harness"], "its own model and repeats are dropped");
  assert.deepEqual(replyChain(app.store.settings, ada).map((entry) => entry.model), ["ollama/first-account", "ollama/second-account", "ollama/other-harness", "ollama/space-backup"]);
  const saved = app.store.updateAgent(ada.id, { fallbacks: Array.from({ length: 6 }, (_, index) => ({ model: `ollama/extra-${index}` })) });
  assert.equal(saved.fallbacks.length, 4, "at most four fallbacks");
  app.store.updateAgent(ada.id, { fallbacks: ada.fallbacks });
  assert.throws(() => app.store.updateAgent(ada.id, { fallbacks: [{ model: "codex/gpt-6-sol", subscriptionId: "sub_000000000000" }] }), /riserva 1: account incompatibile/);

  const turn = () => app.brain.chatTurn({
    agent: app.store.agent(ada.id), forced: true, computer: false, channel: { id: CHANNEL, name: "general" },
    history: [{ id: `m${Date.now()}`, kind: "owner", authorId: OWNER, authorName: "Seb", content: "@Ada lavora", at: Date.now(), addressed: [ada.id] }],
    say: async () => ({ ok: true, text: "posted" }), inbox: () => [], postFile: async () => ({}), onMessageHandled: () => {},
  });
  const reply = await turn();
  assert.match(reply.text, /Fatto con other-harness/, "the agent never stops: the third link answers");
  assert.deepEqual(asked, ["first-account", "first-account", "second-account", "other-harness"]);
  assert.match(prompts.at(-1), /\[Cora: cambio di modello\] ollama\/second-account si è fermato \(.*API Error: 529 overloaded_error\)/);
  assert.match(prompts.at(-1), /remember \{"fact":"Ada lavora sulla catena"\}/, "the work done on the first account is carried along");

  // The spent account waits its reset: the next turn starts on the first one that answers.
  asked.length = 0;
  prompts.length = 0;
  await turn();
  assert.deepEqual(asked, ["second-account", "other-harness"]);
});

test("an agent's fallbacks may only use accounts and keys the person connected, and their owner cannot be removed while one does", async (t) => {
  const f = await knowledgeWorld({ subscriptionUsageIntervalMs: 0 }); t.after(f.close);
  const alices = f.app.store.createSubscription({ provider: "claude", label: "Alice Claude", connectedBy: { id: f.alice.user.id } });
  const bobs = f.app.store.createSubscription({ provider: "claude", label: "Bob Claude", connectedBy: { id: f.bob.user.id } });
  const bobsCodex = f.app.store.createSubscription({ provider: "codex", label: "Bob ChatGPT", connectedBy: { id: f.bob.user.id } });
  for (const record of [alices, bobs, bobsCodex]) f.app.store.updateSubscription(record.id, { status: "ready" });
  const created = await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "Chain", model: "claude/test", subscriptionId: alices.id, fallbacks: [{ model: "claude/test", subscriptionId: bobs.id }], enabled: false, tools: false } });
  assert.equal(created.status, 403, "a new agent cannot take someone else's private account as a fallback");
  const agent = (await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "Chain", model: "claude/test", subscriptionId: alices.id, enabled: false, tools: false } })).data;
  assert.equal((await f.request(f.alice, `/api/agents/${agent.id}`, { method: "PUT", body: { fallbacks: [{ model: "codex/test", subscriptionId: bobsCodex.id }] } })).status, 403);
  assert.deepEqual(f.app.store.agent(agent.id).fallbacks, []);
  await f.request(f.alice, `/api/agents/${agent.id}/owners`, { method: "PUT", body: { users: [f.alice.user.id, f.bob.user.id], contacts: [] } });
  assert.equal((await f.request(f.bob, `/api/agents/${agent.id}`, { method: "PUT", body: { fallbacks: [{ model: "codex/test", subscriptionId: bobsCodex.id }] } })).status, 200, "a co-owner may add an account of their own");
  assert.equal((await f.request(f.alice, `/api/agents/${agent.id}`, { method: "PUT", body: { fallbacks: [{ model: "codex/test", subscriptionId: bobsCodex.id }, { model: "claude/test" }] } })).status, 200, "a fallback already on the agent stays when someone else edits the chain");
  assert.equal((await f.request(f.alice, `/api/agents/${agent.id}/owners`, { method: "PUT", body: { users: [f.alice.user.id], contacts: [] } })).status, 409, "removing an owner cannot keep their account in the chain");
  assert.equal((await f.request(f.alice, `/api/agents/${agent.id}`, { method: "PUT", body: { fallbacks: [{ model: "claude/test" }] } })).status, 200);
  assert.equal((await f.request(f.alice, `/api/agents/${agent.id}/owners`, { method: "PUT", body: { users: [f.alice.user.id], contacts: [] } })).status, 200);
});
