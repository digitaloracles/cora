import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { knowledgeWorld } from "./knowledge-fixtures.js";
import { panelHarness } from "./panel.js";

const PLAIN = "claude/claude-opus-5-5";

async function appWorld(t) {
  const f = await knowledgeWorld(); t.after(f.close);
  const pair = async (actor, state = "") => {
    const response = await f.request(actor, "/api/app/pairings", { method: "POST", body: state ? { state } : {} });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return response.data;
  };
  const codeOf = (link) => new URL(link).searchParams.get("code");
  const exchange = async (code, name = "MacBook di prova") => {
    const response = await fetch(f.base + "/app/v1/session", { method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ code, name, platform: "macOS 26" }) });
    return { status: response.status, data: await response.json() };
  };
  const read = async (token, path, extra = {}) => {
    const response = await fetch(f.base + path, { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra } });
    return { status: response.status, data: await response.json().catch(() => null) };
  };
  const connect = async (actor) => (await exchange(codeOf((await pair(actor)).link))).data.token;
  return { ...f, pair, codeOf, exchange, read, connect };
}

function sse(base, token) {
  const controller = new AbortController(), events = [];
  const ready = fetch(base + "/app/v1/events", { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal }).then(async (response) => {
    assert.equal(response.status, 200);
    const decoder = new TextDecoder(); let buffer = "";
    (async () => {
      try {
        for await (const chunk of response.body) {
          buffer += decoder.decode(chunk, { stream: true });
          let index;
          while ((index = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, index); buffer = buffer.slice(index + 2);
            const data = block.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
            if (data) events.push(JSON.parse(data));
          }
        }
      } catch {}
    })();
  });
  const until = async (check, what) => {
    for (let i = 0; i < 100; i++) { if (events.some(check)) return events.find(check); await new Promise((resolve) => setTimeout(resolve, 20)); }
    throw new Error(`missing event: ${what}`);
  };
  return { ready, events, until, close: () => controller.abort() };
}

test("the panel pairs the macOS app once and the device token reads only that person's agents, quotas and usage", async (t) => {
  const f = await appWorld(t);
  const subscription = f.app.store.createSubscription({ provider: "claude", label: "Claude Max", connectedBy: { id: f.alice.user.id, name: "alice" } });
  f.app.store.updateSubscription(subscription.id, { status: "ready", email: "alice@claude.test", plan: "max" });
  const own = f.app.store.createAgent({ name: "Alice agent", brainOwnerId: f.alice.user.id, tools: false, enabled: true, model: PLAIN, subscriptionId: subscription.id });
  const other = f.app.store.createAgent({ name: "Bob agent", brainOwnerId: f.bob.user.id, tools: false, enabled: true });
  const spare = f.app.store.createSubscription({ provider: "codex", label: "ChatGPT", connectedBy: { id: f.alice.user.id, name: "alice" } });
  f.app.store.updateSubscription(spare.id, { status: "ready", email: "alice@openai.test" });
  const dropped = f.app.store.createSubscription({ provider: "grok", label: "Grok", connectedBy: { id: f.alice.user.id, name: "alice" } });
  f.app.store.updateSubscription(dropped.id, { status: "disconnected" });
  const bobs = f.app.store.createSubscription({ provider: "claude", label: "Claude", connectedBy: { id: f.bob.user.id, name: "bob" } });
  f.app.store.updateSubscription(bobs.id, { status: "ready", email: "bob@claude.test" });
  const record = f.app.store.subscription(subscription.id);
  f.app.store.setValue(`subscriptionUsage:${subscription.id}`, { identity: f.app.subscriptions.usage.identity(record), state: "ready", fetchedAt: new Date().toISOString(),
    windows: [{ id: "five_hour", kind: "session", group: "", usedPercent: 42, resetsAt: new Date(Date.now() + 3600000).toISOString(), minutes: null }], balances: [] });
  const done = f.app.traces.start({ agentId: own.id, kind: "chat", channelId: "web-" + own.id, model: PLAIN });
  done.spent({ in: 1200, out: 300 }); done.finish({ status: "ok", output: "fatto" });
  const foreign = f.app.traces.start({ agentId: other.id, kind: "chat", channelId: "web-" + other.id, model: PLAIN });
  foreign.spent({ in: 999, out: 1 }); foreign.finish({ status: "ok", output: "privato" });

  assert.equal((await fetch(f.base + "/api/app/pairings", { method: "POST", headers: { "X-Cora": "1", "Content-Type": "application/json" }, body: "{}" })).status, 401, "pairing needs the panel session");
  assert.equal((await f.request(f.alice, "/api/app/pairings", { method: "POST", body: { state: "short" } })).status, 400);
  const pairing = await f.pair(f.alice, "state-from-the-app-0123456789");
  const link = new URL(pairing.link);
  assert.equal(link.protocol, "cora:"); assert.equal(link.host, "connect");
  assert.equal(link.searchParams.get("server"), f.base); assert.equal(link.searchParams.get("state"), "state-from-the-app-0123456789");
  assert.ok(Date.parse(pairing.expiresAt) - Date.now() <= 120000);
  assert.ok(!JSON.stringify(f.app.store.value("appPairings")).includes(f.codeOf(pairing.link)), "codes are stored hashed");

  const paired = await f.exchange(f.codeOf(pairing.link));
  assert.equal(paired.status, 201); assert.match(paired.data.token, /^cora_app_[a-f0-9]{16}\.[A-Za-z0-9_-]{43}$/);
  assert.equal(paired.data.user.id, f.alice.user.id); assert.equal(paired.data.device.name, "MacBook di prova");
  assert.equal(paired.data.device.hash, undefined);
  assert.equal((await f.exchange(f.codeOf(pairing.link))).status, 401, "a code works once");
  assert.ok(!JSON.stringify(f.app.store.value("appDevices")).includes(paired.data.token), "tokens are stored hashed");

  const token = paired.data.token;
  assert.equal((await f.read(null, "/app/v1/snapshot")).status, 401);
  assert.equal((await f.read(null, "/app/v1/snapshot", f.alice.headers)).status, 401, "the panel cookie does not replace the device token");
  const snapshot = await f.read(token, "/app/v1/snapshot");
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.data.user.id, f.alice.user.id);
  assert.equal(snapshot.data.server.version, JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version, "the app learns the server's version");
  assert.match(snapshot.data.server.build, /^[0-9a-f]{16}$/, "and the panel build it serves");
  assert.match(snapshot.data.server.minAppVersion, /^\d+\.\d+\.\d+$/, "and the oldest app it works with");
  assert.deepEqual(snapshot.data.agents.map((agent) => agent.name), ["Alice agent"]);
  const agent = snapshot.data.agents[0];
  assert.deepEqual(agent.accountIds, [subscription.id]);
  assert.deepEqual(agent.usage.today, { tokensIn: 1200, tokensOut: 300, turns: 1 });
  assert.equal(agent.usage.month.tokensIn, 1200);
  assert.ok(agent.avatar.startsWith(`/avatars/${own.id}.png`));
  const account = snapshot.data.accounts.find((item) => item.id === subscription.id);
  assert.equal(account.email, "alice@claude.test"); assert.deepEqual(account.agentIds, [own.id]);
  assert.equal(account.usage.windows[0].usedPercent, 42);
  assert.deepEqual(snapshot.data.accounts.map((item) => item.id).sort(), [subscription.id, spare.id].sort(), "every active subscription of the person, none disconnected, none of someone else");
  assert.deepEqual(snapshot.data.accounts.find((item) => item.id === spare.id).agentIds, [], "a subscription without agents is listed too");
  assert.ok(!JSON.stringify(snapshot.data).includes("privato") && !JSON.stringify(snapshot.data).includes(other.id), "another owner's agent stays private");

  assert.equal((await f.read(token, `/app/v1/traces/${done.id}`)).data.output, "fatto");
  assert.equal((await f.read(token, `/app/v1/traces/${foreign.id}`)).status, 403);
  assert.equal((await f.read(token, `/app/v1/agents/${own.id}/traces`)).data[0].id, done.id);
  assert.equal((await f.read(token, `/app/v1/agents/${other.id}/traces`)).status, 403);
  const history = await f.read(token, "/app/v1/usage?days=365");
  assert.equal(history.status, 200);
  assert.equal(history.data.days, 365); assert.match(history.data.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(history.data.usage.map((row) => [row.agentId, row.tokensIn, row.tokensOut, row.turns]), [[own.id, 1200, 300, 1]], "a year of daily usage, only the person's own agents");
  const write = await fetch(f.base + "/app/v1/snapshot", { method: "POST", headers: { Authorization: `Bearer ${token}`, "X-Cora": "1" } });
  assert.equal(write.status, 405, "the app only reads");

  const devices = await f.request(f.alice, "/api/app/devices");
  assert.equal(devices.data.devices.length, 1); assert.equal(devices.data.devices[0].hash, undefined);
  assert.equal((await f.request(f.bob, "/api/app/devices")).data.devices.length, 0);
  assert.equal((await f.request(f.bob, `/api/app/devices/${paired.data.device.id}`, { method: "DELETE" })).status, 404);
  assert.equal((await f.request(f.alice, `/api/app/devices/${paired.data.device.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await f.read(token, "/app/v1/snapshot")).status, 401, "a revoked device stops at once");
});

test("the app stream carries live reasoning for its own agents only and closes when the device is revoked", async (t) => {
  const f = await appWorld(t);
  const own = f.app.store.createAgent({ name: "Live agent", brainOwnerId: f.alice.user.id, tools: false, enabled: true });
  const other = f.app.store.createAgent({ name: "Hidden agent", brainOwnerId: f.bob.user.id, tools: false, enabled: true });
  const token = await f.connect(f.alice);
  const stream = sse(f.base, token); t.after(stream.close);
  await stream.ready;
  await stream.until((event) => event.type === "hello", "hello");
  const hidden = f.app.traces.start({ agentId: other.id, kind: "chat", channelId: "web-" + other.id });
  hidden.add({ type: "thinking", text: "segreto di Bob" });
  const trace = f.app.traces.start({ agentId: own.id, kind: "chat", channelId: "web-" + own.id });
  trace.add({ type: "thinking", text: "Controllo le quote prima di rispondere" });
  const step = await stream.until((event) => event.type === "trace" && event.event === "step" && event.traceId === trace.id, "own step");
  assert.equal(step.step.text, "Controllo le quote prima di rispondere");
  const snapshot = await f.read(token, "/app/v1/snapshot");
  const live = snapshot.data.agents[0];
  assert.equal(live.state, "working");
  assert.equal(live.live[0].traceId, trace.id);
  assert.equal(live.live[0].lastStep.text, "Controllo le quote prima di rispondere");
  trace.finish({ status: "ok", output: "ok" }); hidden.finish({ status: "ok" });
  await stream.until((event) => event.type === "trace" && event.event === "end" && event.trace.id === trace.id, "own end");
  assert.ok(!stream.events.some((event) => JSON.stringify(event).includes("segreto di Bob") || JSON.stringify(event).includes(other.id)), "another owner's reasoning never reaches the app");
  const device = (await f.request(f.alice, "/api/app/devices")).data.devices[0];
  await f.request(f.alice, `/api/app/devices/${device.id}`, { method: "DELETE" });
  await stream.until((event) => event.type === "access-revoked", "revocation");
});

test("pairing codes expire, are refused to MCP tokens and throttle guesses", async (t) => {
  const f = await appWorld(t);
  const mcp = (await f.request(f.alice, "/api/mcp/tokens", { method: "POST", body: { name: "client" } })).data;
  const rpc = await fetch(f.base + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${mcp.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cora_request", arguments: { method: "POST", path: "/api/app/pairings", body: {} } } }) });
  assert.equal((await rpc.json()).result.structuredContent.status, 403, "an MCP token cannot mint app access");
  const pairing = await f.pair(f.alice);
  const records = f.app.store.value("appPairings");
  f.app.store.setValue("appPairings", records.map((record) => ({ ...record, expiresAt: new Date(Date.now() - 1000).toISOString() })));
  assert.equal((await f.exchange(f.codeOf(pairing.link))).status, 401, "an expired code is refused");
  for (let i = 0; i < 9; i++) assert.equal((await f.exchange(`cora_pair_${"A".repeat(43)}`)).status, 401);
  const fresh = await f.pair(f.alice);
  assert.equal((await f.exchange(f.codeOf(fresh.link))).status, 429, "guessing is throttled");
});

test("the app reads plans across threads, open and history, and hears every change of its own agents only", async (t) => {
  const f = await appWorld(t);
  const own = f.app.store.createAgent({ name: "Planner", brainOwnerId: f.alice.user.id, tools: false, enabled: true });
  const other = f.app.store.createAgent({ name: "Bob planner", brainOwnerId: f.bob.user.id, tools: false, enabled: true });
  const plans = f.app.store.plans;
  const running = plans.create("800000000000000081", own.id, { name: "Release the app", items: ["Server", "macOS", "iOS"] });
  plans.create("800000000000000082", other.id, { name: "Bob secret plan", items: ["Hidden"] });
  const history = [];
  for (let i = 0; i < 3; i++) {
    const channel = String(800000000000000090 + i);
    const plan = plans.create(channel, own.id, { name: "Finished " + i, items: ["Only"] });
    history.push(plans.change(channel, own.id, "advance", { ...plan, step: 1 }));
  }
  const bobDone = plans.create("800000000000000099", other.id, { name: "Bob finished plan", items: ["Hidden"] });
  plans.change("800000000000000099", other.id, "close", bobDone);
  const token = await f.connect(f.alice);

  const snapshot = await f.read(token, "/app/v1/snapshot");
  assert.equal(snapshot.status, 200);
  assert.deepEqual(snapshot.data.plans.open.map(({ id, name, agentName, done, items }) => [id, name, agentName, done, items.length]), [[running.id, "Release the app", "Planner", 0, 3]]);
  assert.deepEqual(snapshot.data.plans.history.map(({ id }) => id).sort(), history.map(({ id }) => id).sort());
  assert.ok(snapshot.data.plans.history.every((plan) => plan.status === "completed" && plan.channelId));
  assert.ok(!JSON.stringify(snapshot.data.plans).includes("Bob"), "another owner's plans stay private");

  const open = await f.read(token, "/app/v1/plans?status=open");
  assert.equal(open.status, 200); assert.deepEqual(open.data.plans.map(({ id }) => id), [running.id]);
  const page = await f.read(token, "/app/v1/plans?status=history&limit=2");
  assert.equal(page.data.plans.length, 2); assert.ok(page.data.next);
  const tail = await f.read(token, `/app/v1/plans?status=history&limit=2&before=${encodeURIComponent(page.data.next)}`);
  assert.equal(tail.data.plans.length, 1); assert.equal(tail.data.next, null);
  assert.deepEqual([...page.data.plans, ...tail.data.plans].map(({ id }) => id).sort(), history.map(({ id }) => id).sort());
  assert.equal((await f.read(token, "/app/v1/plans?status=draft")).status, 400);
  assert.equal((await f.read(token, "/app/v1/plans?status=history&before=nope")).status, 400);
  assert.ok(!JSON.stringify([open.data, page.data, tail.data]).includes("Bob"));
  const panel = await f.request(f.bob, "/api/plans?status=history");
  assert.deepEqual(panel.data.plans.map(({ name }) => name), ["Bob finished plan"], "the panel API scopes plans the same way");
  const task = await f.read(token, `/app/v1/threads/800000000000000081/plans/${running.id}/tasks/${running.items[0].id}`);
  assert.equal(task.status, 200); assert.deepEqual([task.data.plan.id, task.data.task.text, task.data.events], [running.id, "Server", []], "a step's reasoning is read through the panel's thread route");
  const foreignTask = await f.read(token, `/app/v1/threads/800000000000000082/plans/${bobDone.id}/tasks/${bobDone.items[0].id}`);
  assert.equal(foreignTask.status, 404);

  const stream = sse(f.base, token); t.after(stream.close);
  await stream.ready;
  await stream.until((event) => event.type === "hello", "hello");
  const hidden = plans.create("800000000000000083", other.id, { name: "Bob live plan", items: ["Hidden"] });
  plans.change("800000000000000083", other.id, "close", hidden);
  plans.change("800000000000000081", own.id, "advance", { ...running, step: 1 });
  const change = await stream.until((event) => event.type === "plan" && event.planId === running.id, "own plan change");
  assert.deepEqual([change.status, change.done, change.total, change.channelId], ["active", 1, 3, "800000000000000081"]);
  assert.ok(!stream.events.some((event) => event.type === "plan" && event.agentId === other.id), "another owner's plan changes never reach the app");
});

test("the native owner closes the displayed revision and retains unfinished steps in history", async (t) => {
  const f = await appWorld(t);
  const agent = f.app.store.createAgent({ name: "Planner", brainOwnerId: f.alice.user.id, tools: false, enabled: true });
  const channel = "800000000000000081";
  const plans = f.app.store.plans;
  const plan = plans.create(channel, agent.id, { name: "Close me", items: ["Ready", "Pending"] });
  const alice = await f.connect(f.alice), bob = await f.connect(f.bob);
  const close = (token, revision) => fetch(f.base + "/app/v1/threads/" + channel + "/plans/" + plan.id + "/close", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ revision })
  });
  assert.equal((await f.read(alice, "/app/v1/snapshot")).data.plans.open[0].canClose, true);
  const current = plans.change(channel, agent.id, "advance", { ...plan, step: 1 });
  assert.equal((await close(bob, current.revision)).status, 404);
  assert.equal((await close(alice, plan.revision)).status, 409);
  const open = (await f.read(alice, "/app/v1/plans?status=open")).data.plans[0];
  assert.deepEqual([open.canClose, open.revision], [true, current.revision]);
  assert.equal((await close(alice, current.revision)).status, 200);
  const board = (await f.read(alice, "/app/v1/snapshot")).data.plans;
  assert.equal(board.open.length, 0);
  const closed = board.history[0];
  assert.deepEqual([closed.id, closed.status, closed.canClose, closed.done, closed.items], [plan.id, "closed", false, 1, current.items]);
});

test("in a panel room the person who manages the agent answers its question from the app, and nobody else sees or answers it", async (t) => {
  const f = await appWorld(t);
  const own = f.app.store.createAgent({ name: "Chooser", brainOwnerId: f.alice.user.id, tools: false, enabled: true });
  f.app.store.createAgent({ name: "Bob agent", brainOwnerId: f.bob.user.id, tools: false, enabled: true });
  const room = `web-${own.id}`;
  const alice = await f.connect(f.alice), bob = await f.connect(f.bob);
  const stream = sse(f.base, alice); t.after(stream.close); await stream.ready;
  await f.app.orchestrator.askOwner(f.app.store.agent(own.id), { question: "Which layout?", choices: ["Grid", "List"] }, { channelId: room });
  await stream.until((event) => event.type === "choice" && event.status === "open", "the question reaching the app");
  const request = (await f.read(alice, "/app/v1/snapshot")).data.requests[0];
  assert.deepEqual([request.question, request.choices, request.agentId], ["Which layout?", ["Grid", "List"], own.id]);
  assert.deepEqual((await f.read(bob, "/app/v1/snapshot")).data.requests, [], "someone else's agent asks nothing of them");
  const post = (token, index) => fetch(f.base + `/app/v1/choices/${request.id}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ index }) });
  assert.equal((await post(bob, 0)).status, 404);
  assert.equal((await fetch(f.base + "/app/v1/snapshot", { method: "POST", headers: { Authorization: `Bearer ${alice}`, "X-Cora": "1" } })).status, 405, "the app still only reads otherwise");
  const answered = await post(alice, 0);
  assert.deepEqual([answered.status, (await answered.json()).answer], [200, "Grid"]);
  await stream.until((event) => event.type === "choice" && event.status === "answered", "the answer reaching the app");
  const said = f.app.orchestrator.state(room).history.find((item) => item.kind === "owner");
  assert.deepEqual([said.content, said.choiceFor], ["Grid", own.id], "the answer is the owner's message in the room, called to the agent that asked");
  assert.deepEqual((await f.read(alice, "/app/v1/snapshot")).data.requests, []);
});

test("the authorize page names the device it runs on and the account it authorizes, and warns when that account has no agents", async (t) => {
  const f = await appWorld(t);
  f.app.store.createAgent({ name: "Alice agent", brainOwnerId: f.alice.user.id, tools: false, enabled: true });
  const open = async (actor, userAgent, maxTouchPoints = 0) => {
    const posted = [];
    const panel = panelHarness({ language: "en", hash: "#/settings/app?state=state-from-the-app-0123456789", userAgent, maxTouchPoints, fetch: async (path, options = {}) => {
      if (options.method === "POST") posted.push(JSON.parse(options.body));
      const response = await f.request(actor, path, { method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
      return { ok: response.status < 400, status: response.status, json: async () => response.data };
    } });
    panel.run(`S.data = ${JSON.stringify((await f.request(actor, "/api/state")).data)}`);
    const pane = panel.run("(() => { const pane = macAppPane(); app.append(pane); return pane; })()");
    await pane.readyApp;
    return { pane, posted, primary: pane.querySelector(".primary") };
  };
  const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";

  const empty = await open(f.bob, iphone);
  assert.equal(empty.primary.textContent, "Authorize this iPhone");
  assert.match(empty.pane.textContent, /Cora app on your iPhone is asking/);
  assert.match(empty.pane.textContent, /Authorizing as/); assert.match(empty.pane.textContent, /bob@owner\.test/); assert.match(empty.pane.textContent, /0 agents/);
  assert.match(empty.pane.querySelector(".warn").textContent, /This account has no agents: the app would stay empty/);
  assert.ok(!empty.pane.textContent.includes("Mac"), "an iPhone is never called a Mac");
  assert.ok(!empty.pane.textContent.includes("Download the app"), "the Mac download is not offered on a phone");

  const ipad = await open(f.alice, mac, 5);
  assert.equal(ipad.primary.textContent, "Authorize this iPad", "iPadOS Safari reports a Mac but has touch");

  const own = await open(f.alice, mac);
  assert.equal(own.primary.textContent, "Authorize this Mac");
  assert.match(own.pane.textContent, /alice@owner\.test/); assert.match(own.pane.textContent, /1 agent(?!s)/);
  assert.equal(own.pane.querySelector(".warn"), null, "an account with agents gets no warning");
  await own.primary.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(own.posted, [{ state: "state-from-the-app-0123456789" }], "the button still starts the pairing for the app's state");
});

test("an explicitly approved iPhone pairing opens a device-bound panel session for the same person", async (t) => {
  const f = await appWorld(t);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const { data: pairing } = await f.request(f.alice, "/api/app/pairings", { method: "POST", body: { state: "panel-state-for-ios-1234", panelChallenge: challenge } });
  const exchange = (code, panelVerifier) => fetch(f.base + "/app/v1/session", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" },
    body: JSON.stringify({ code, panelVerifier, name: "iPhone" }),
  });
  const code = f.codeOf(pairing.link);
  assert.equal((await exchange(code, "")).status, 401);
  const response = await exchange(code, verifier);
  assert.equal(response.status, 201);
  const { device, token } = await response.json();
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie.includes("HttpOnly") && cookie.includes("SameSite=Strict"));
  const actor = { headers: { Cookie: cookie.split(";")[0] } };
  const me = () => f.request(actor, "/api/me");
  assert.equal((await me()).data.user.id, f.alice.user.id);
  assert.equal((await f.read(token, "/api/me")).data.authed, false);
  assert.equal((await exchange(code, verifier)).status, 401);
  const ordinary = await exchange(f.codeOf((await f.pair(f.bob)).link), verifier);
  assert.equal(ordinary.status, 201);
  assert.equal(ordinary.headers.get("set-cookie"), null);
  assert.equal((await f.request(f.alice, "/api/app/devices/" + device.id, { method: "DELETE" })).status, 200);
  assert.equal((await me()).data.authed, false);
});

test("panel app pairing accepts panel_challenge and legacy panelChallenge with device-aware copy", () => {
  const webApp = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  assert.match(webApp, /parameters\.get\("panel_challenge"\)\s*\|\|\s*parameters\.get\("panelChallenge"\)/);
  assert.match(webApp, /panelAuthorize:\s*"Autorizza il pannello su questo dispositivo"/);
  assert.doesNotMatch(webApp, /if \(opensPanel\) return panel\(\{ icon: "monitor", title: "App per iPhone" \}/);
});
