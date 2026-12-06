import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import http from "node:http";
import { createServer } from "node:http2";
import { test } from "node:test";
import { Apns } from "../src/apns.js";
import { Fcm, goneFcmToken } from "../src/fcm.js";
import { noticeTarget } from "../src/push.js";
import { QuotaAlerts } from "../src/quota-alerts.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";

const TOKEN_A = "a".repeat(64), TOKEN_B = "b".repeat(64);

async function pushWorld(t) {
  const f = await knowledgeWorld(); t.after(f.close);
  const connect = async (actor, name) => {
    const pairing = await f.request(actor, "/api/app/pairings", { method: "POST", body: {} });
    const code = new URL(pairing.data.link).searchParams.get("code");
    const response = await fetch(f.base + "/app/v1/session", { method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ code, name, platform: "iOS 26" }) });
    return (await response.json()).token;
  };
  const register = async (token, body) => {
    const response = await fetch(f.base + "/app/v1/push", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  const sent = [];
  const apns = { answers: new Map(), async send(token, notice, options) { sent.push({ token, ...notice, ...options }); return this.answers.get(token) || { status: 200, reason: "" }; } };
  f.app.push.apns = apns;
  return { ...f, connect, register, sent, apns };
}

test("an iPhone registers its APNs token and the owner's notifications reach only that person's devices", async (t) => {
  const f = await pushWorld(t);
  const alice = await f.connect(f.alice, "iPhone di Alice"), bob = await f.connect(f.bob, "iPhone di Bob");
  assert.equal((await f.register(alice, { token: "not-a-token" })).status, 400);
  const unauthorized = await fetch(f.base + "/app/v1/push", { method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ token: TOKEN_A }) });
  assert.equal(unauthorized.status, 401);
  const registered = await f.register(alice, { token: TOKEN_A.toUpperCase(), environment: "sandbox" });
  assert.equal(registered.status, 200, JSON.stringify(registered.data));
  assert.deepEqual(registered.data, { notifications: true, provider: "apns", environment: "sandbox", enabled: true });
  assert.equal((await f.register(bob, { token: TOKEN_B })).status, 200);
  const devices = await f.request(f.alice, "/api/app/devices");
  assert.equal(devices.status, 200);
  assert.ok(devices.data.devices.every((device) => device.notifications === true && !("push" in device) && !JSON.stringify(device).includes(TOKEN_A)));

  const result = await f.app.push.notify({ userId: f.alice.user.id, title: "Planner", body: "Ti chiede una cosa", url: "/#/thread/1", tag: "request-1" });
  assert.equal(f.sent.length, 1);
  assert.deepEqual({ token: f.sent[0].token, title: f.sent[0].title, environment: f.sent[0].environment, url: f.sent[0].data.url }, { token: TOKEN_A, title: "Planner", environment: "sandbox", url: "/#/thread/1" });
  assert.ok(result.sent >= 1);
  await f.app.push.notify({ userId: "unavailable", title: "Nobody" });
  assert.equal(f.sent.length, 1, "a notice for nobody reaches no device");

  f.apns.answers.set(TOKEN_A, { status: 410, reason: "Unregistered" });
  await f.app.push.notify({ userId: f.alice.user.id, title: "Again" });
  assert.equal(f.sent.length, 2);
  await f.app.push.notify({ userId: f.alice.user.id, title: "Gone" });
  assert.equal(f.sent.length, 2, "a token APNs dropped is not used again");
  const after = await f.request(f.alice, "/api/app/devices");
  assert.equal(after.data.devices.length, 1, "the device itself stays paired");
  assert.equal(after.data.devices[0].notifications, false);
});

test("an agent's plan turning blocked notifies its owner once, again only after it was unblocked", async (t) => {
  const f = await pushWorld(t);
  const token = await f.connect(f.alice, "iPhone di Alice");
  await f.register(token, { token: TOKEN_A, environment: "sandbox" });
  const agent = f.app.store.createAgent({ name: "Planner", brainOwnerId: f.alice.user.id, tools: false, enabled: true });
  const plans = f.app.store.plans, channel = "800000000000000181";
  let plan = plans.create(channel, agent.id, { name: "Release the app", items: ["Server", "iOS"] });
  assert.equal(f.sent.length, 0);
  plan = plans.change(channel, agent.id, "update", { ...plan, blocked_reason: "Waiting for the APNs key" });
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].title, "Planner è bloccato");
  assert.equal(f.sent[0].body, "Release the app · Waiting for the APNs key");
  assert.deepEqual([f.sent[0].data.planId, f.sent[0].data.channelId, f.sent[0].data.kind], [plan.id, channel, "plan-blocked"]);
  assert.equal(f.sent[0].data.url, `/#/thread/t/${channel}`, "the panel link opens the thread page, not the list");
  plan = plans.change(channel, agent.id, "update", { ...plan, blocked_reason: "Still waiting" });
  assert.equal(f.sent.length, 1, "a blocker reworded is not a new alert");
  plan = plans.change(channel, agent.id, "update", { ...plan, blocked_reason: "" });
  plan = plans.change(channel, agent.id, "update", { ...plan, blocked_reason: "Blocked again" });
  assert.equal(f.sent.length, 2);
});

test("every notice tells the app what to open: plan, conversation, agent or the panel page", async (t) => {
  const f = await pushWorld(t);
  f.app.push.subject = "https://space.example.com";
  const token = await f.connect(f.alice, "iPhone di Alice");
  await f.register(token, { token: TOKEN_A, environment: "sandbox" });
  const agent = f.app.store.createAgent({ name: "Planner", brainOwnerId: f.alice.user.id, tools: false, enabled: true });
  const userId = f.alice.user.id, last = () => f.sent[f.sent.length - 1].data;

  await f.app.push.notify({ userId, title: "Thread", url: "/#/thread/t/800000000000000181" });
  assert.deepEqual(last(), { url: "/#/thread/t/800000000000000181", channelId: "800000000000000181", kind: "thread", space: "https://space.example.com", link: "https://space.example.com/#/thread/t/800000000000000181" });
  await f.app.push.notify({ userId, title: "Chat", url: `/#/agent/${agent.id}/chat` });
  assert.deepEqual([last().agentId, last().kind, "channelId" in last()], [agent.id, "agent", false]);
  await f.app.push.notify({ userId, title: "Secret", url: "/#/artefatti/segreti" });
  assert.deepEqual([last().kind, last().link, "channelId" in last(), "agentId" in last()], ["panel", "https://space.example.com/#/artefatti/segreti", false, false]);
  await f.app.push.notify({ userId, title: "Quota", url: "/", data: { kind: "quota", subscriptionId: "sub_1" } });
  assert.deepEqual([last().kind, last().subscriptionId], ["quota", "sub_1"]);

  const fromThread = await f.app.push.fromAgent(agent, { title: "Done", message: "Released", channelId: "800000000000000182" });
  assert.equal(fromThread.sent, 1);
  assert.deepEqual([last().channelId, last().kind, last().url], ["800000000000000182", "thread", "/#/thread/t/800000000000000182"]);
  f.app.push.sentByAgent.clear();
  await f.app.push.fromAgent(agent, { message: "From the panel chat", channelId: `web-${agent.id}` });
  assert.deepEqual([last().agentId, last().kind, "channelId" in last()], [agent.id, "agent", false]);
});

test("a notice target never invents a space when the public address is not a web origin", () => {
  const fallback = noticeTarget("/#/thread/123", {}, "https://github.com/digitaloracles/cora");
  assert.deepEqual(fallback, { url: "/#/thread/123", channelId: "123", kind: "thread" });
  const bare = noticeTarget("/#/brain", { kind: "" }, "");
  assert.deepEqual(bare, { url: "/#/brain", kind: "panel" });
  assert.equal(noticeTarget("/#/thread/t/web", {}, "").kind, "panel", "the salotto is not a thread the app lists");
});

test("quota alerts fire at 25% and 5% left, once per window period", () => {
  const values = {}, notices = [];
  const now = Date.parse("2026-11-19T10:00:00Z");
  const usage = { state: "ready", stale: false, windows: [] };
  const store = { settings: { language: "it" }, value: (key, fallback) => values[key] ?? fallback, setValue: (key, value) => { values[key] = value; } };
  const subscriptions = { list: () => [{ id: "sub_1", provider: "claude", label: "", status: "ready", connectedBy: { id: "owner-alice" } }], usage: { get: () => usage } };
  const alerts = new QuotaAlerts({ store, subscriptions, notify: (notice) => { notices.push(notice); return Promise.resolve(); }, ownerOf: (record) => record.connectedBy.id, timezone: "Europe/Rome", now: () => now });
  const set = (used, resetsAt = "2026-11-19T13:00:00.000Z", extra = {}) => { usage.windows = [{ id: "five_hour", kind: "session", group: "", usedPercent: used, resetsAt, ...extra }]; };

  set(50); alerts.check(); assert.equal(notices.length, 0);
  set(76); alerts.check(); assert.equal(notices.length, 1);
  assert.equal(notices[0].title, "Claude: resta il 24%");
  assert.match(notices[0].body, /^finestra di 5 ore · si azzera alle 14:00$/);
  assert.equal(notices[0].userId, "owner-alice");
  set(80); alerts.check(); assert.equal(notices.length, 1, "still under 25%: no repeat");
  set(97); alerts.check(); assert.equal(notices.length, 2);
  assert.equal(notices[1].title, "Claude: resta il 3%");
  set(99); alerts.check(); assert.equal(notices.length, 2);
  set(10, "2026-11-19T18:00:00.000Z"); alerts.check(); assert.equal(notices.length, 2, "a new period starts clean");
  set(96, "2026-11-19T18:00:00.000Z"); alerts.check(); assert.equal(notices.length, 3, "jumping past both thresholds sends one alert, the lower");
  assert.equal(notices[2].data.threshold, 5);
  set(99, "2026-11-19T18:00:00.000Z", { group: "Fable" }); alerts.check(); assert.equal(notices.length, 3, "model-scoped windows do not alert");
  usage.stale = true; set(99, "2026-11-20T18:00:00.000Z"); alerts.check(); assert.equal(notices.length, 3, "a stale reading does not alert");
});

test("a quota alert is not repeated by failed readings, a reconnection or a reset time that drifts", () => {
  const values = {}, notices = [];
  let now = Date.parse("2026-11-23T05:00:00Z");
  const usage = { state: "ready", stale: false, windows: [] };
  const record = { id: "sub_grok", provider: "grok", label: "Grok", status: "ready", connectedBy: { id: "owner" } };
  const store = { settings: { language: "it" }, value: (key, fallback) => values[key] ?? fallback, setValue: (key, value) => { values[key] = value; } };
  const subscriptions = { list: () => [record], usage: { get: () => usage } };
  const alerts = new QuotaAlerts({ store, subscriptions, notify: (notice) => { notices.push(notice); return Promise.resolve(); }, ownerOf: () => "owner", now: () => now });
  const set = (used, resetsAt) => { usage.windows = [{ id: "weekly", kind: "weekly", group: "", usedPercent: used, resetsAt }]; };

  set(100, "2026-11-24T14:55:36.510Z"); alerts.check();
  assert.equal(notices.length, 1);
  usage.state = "unavailable"; alerts.check();
  usage.state = "ready"; alerts.check();
  assert.equal(notices.length, 1, "a failed reading in between does not re-arm it");
  record.status = "reconnecting"; alerts.check();
  record.status = "ready"; alerts.check();
  assert.equal(notices.length, 1, "a subscription reconnecting does not re-arm it");
  set(100, "2026-11-24T15:00:01.000Z"); alerts.check();
  set(100, "2026-11-24T16:20:00.000Z"); alerts.check();
  assert.equal(notices.length, 1, "a reset time that moves across the hour is the same period");
  now = Date.parse("2026-11-24T16:30:00Z"); set(2, "2026-12-01T16:30:00.000Z"); alerts.check();
  set(80, "2026-12-01T16:30:00.000Z"); alerts.check();
  assert.equal(notices.length, 2, "after a real reset the next fall alerts again");
  assert.equal(notices[1].data.threshold, 25);
});

test("quota alerts sent before the update are remembered, by the hour of their reset", () => {
  const values = { quotaAlertsSent: { "sub_grok|weekly|2026-11-24T14": 5, "sub_claude|seven_day|2026-11-24T13": 25, "sub_old|weekly|2026-11-20T10": 5 } }, notices = [];
  const now = Date.parse("2026-11-23T08:00:00Z");
  const usages = { sub_grok: [{ id: "weekly", kind: "weekly", group: "", usedPercent: 100, resetsAt: "2026-11-24T14:55:36.510Z" }], sub_claude: [{ id: "seven_day", kind: "weekly", group: "", usedPercent: 75, resetsAt: "2026-11-24T13:00:00.294Z" }] };
  const store = { settings: { language: "it" }, value: (key, fallback) => values[key] ?? fallback, setValue: (key, value) => { values[key] = value; } };
  const subscriptions = { list: () => Object.keys(usages).map((id) => ({ id, provider: id.slice(4), label: "", status: "ready" })), usage: { get: (id) => ({ state: "ready", stale: false, windows: usages[id] }) } };
  const alerts = new QuotaAlerts({ store, subscriptions, notify: (notice) => { notices.push(notice); return Promise.resolve(); }, now: () => now });
  assert.equal(alerts.check(), 0, "what was already sent is not sent again after the update");
  assert.deepEqual(Object.keys(values.quotaAlertsSent).sort(), ["sub_claude|seven_day", "sub_grok|weekly"], "an expired period is forgotten");
});

test("Apns signs an ES256 token and posts the alert over HTTP/2 with topic, collapse id and payload", async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const seen = [];
  const server = createServer();
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { body += chunk; });
    stream.on("end", () => {
      seen.push({ headers, body: JSON.parse(body) });
      const gone = headers[":path"].endsWith("b".repeat(64));
      stream.respond({ ":status": gone ? 410 : 200 });
      stream.end(gone ? JSON.stringify({ reason: "Unregistered" }) : "");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const host = `http://127.0.0.1:${server.address().port}`;
  const apns = new Apns({ key: privateKey.export({ type: "pkcs8", format: "pem" }), keyId: "KEY1234567", teamId: "TEAM123456", topic: "space.usecora.ios", hosts: { sandbox: host, production: host } });
  t.after(() => apns.close());
  const ok = await apns.send(TOKEN_A, { title: "Planner è bloccato", body: "Release the app", tag: "plan-1", data: { url: "/#/thread/1", planId: "p1" } }, { environment: "sandbox" });
  assert.deepEqual(ok, { status: 200, reason: "" });
  const gone = await apns.send(TOKEN_B, { title: "x" });
  assert.deepEqual(gone, { status: 410, reason: "Unregistered" });
  const [first] = seen;
  assert.equal(first.headers[":path"], `/3/device/${TOKEN_A}`);
  assert.equal(first.headers["apns-topic"], "space.usecora.ios");
  assert.equal(first.headers["apns-push-type"], "alert");
  assert.equal(first.headers["apns-collapse-id"], "plan-1");
  assert.deepEqual(first.body, { aps: { alert: { title: "Planner è bloccato", body: "Release the app" }, sound: "default", "thread-id": "plan-1" }, url: "/#/thread/1", planId: "p1" });
  const [head, claims, signature] = first.headers.authorization.replace(/^bearer /, "").split(".");
  assert.deepEqual(JSON.parse(Buffer.from(head, "base64url")), { alg: "ES256", kid: "KEY1234567" });
  assert.equal(JSON.parse(Buffer.from(claims, "base64url")).iss, "TEAM123456");
  assert.ok(verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")));
  assert.equal(seen[1].headers.authorization, first.headers.authorization, "the token is reused within its 45 minutes");
});


const FCM_TOKEN_A = "fcmTokenExample_1234567890:APA91bF_validRegistrationToken_Alice";
const FCM_TOKEN_B = "fcmTokenExample_1234567890:APA91bF_validRegistrationToken_Gone";

test("an Android phone registers its FCM token alongside iOS devices and receives FCM notifications until dropped", async (t) => {
  const f = await pushWorld(t);
  const fcmSent = [];
  const fcm = {
    answers: new Map(),
    async send(token, notice) {
      fcmSent.push({ token, ...notice });
      return this.answers.get(token) || { status: 200, reason: "" };
    },
  };
  const aliceIos = await f.connect(f.alice, "iPhone di Alice");
  const aliceAndroid = await f.connect(f.alice, "Pixel di Alice");
  const bobAndroid = await f.connect(f.bob, "Pixel di Bob");

  assert.equal((await f.register(aliceAndroid, { provider: "webpush", token: FCM_TOKEN_A })).status, 400);
  assert.equal((await f.register(aliceAndroid, { provider: "fcm", token: "short" })).status, 400);
  assert.equal((await f.register(aliceAndroid, { provider: "fcm", token: "has space inside token 1234567890" })).status, 400);

  const beforeFcm = await f.register(aliceAndroid, { provider: "fcm", token: FCM_TOKEN_A });
  assert.equal(beforeFcm.status, 200);
  assert.deepEqual(beforeFcm.data, { notifications: true, provider: "fcm", environment: "production", enabled: false });

  f.app.push.fcm = fcm;
  const regAndroid = await f.register(aliceAndroid, { provider: "fcm", token: FCM_TOKEN_A });
  assert.deepEqual(regAndroid.data, { notifications: true, provider: "fcm", environment: "production", enabled: true });
  await f.register(aliceIos, { token: TOKEN_A, environment: "production" });
  await f.register(bobAndroid, { provider: "fcm", token: FCM_TOKEN_B });

  const result = await f.app.push.notify({
    userId: f.alice.user.id,
    title: "Planner è bloccato",
    body: "Release the app",
    url: "/#/thread/t/1",
    tag: "plan-1",
    data: { planId: "p1", threshold: 25 },
  });
  assert.equal(result.sent, 2, "both iOS (APNs) and Android (FCM) devices receive the alert");
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].token, TOKEN_A);
  assert.equal(fcmSent.length, 1);
  assert.deepEqual(
    { token: fcmSent[0].token, title: fcmSent[0].title, body: fcmSent[0].body, tag: fcmSent[0].tag, url: fcmSent[0].data.url, planId: fcmSent[0].data.planId },
    { token: FCM_TOKEN_A, title: "Planner è bloccato", body: "Release the app", tag: "plan-1", url: "/#/thread/t/1", planId: "p1" },
  );

  fcm.answers.set(FCM_TOKEN_A, { status: 404, reason: "UNREGISTERED" });
  await f.app.push.notify({ userId: f.alice.user.id, title: "Again" });
  assert.equal(fcmSent.length, 2);
  await f.app.push.notify({ userId: f.alice.user.id, title: "After drop" });
  assert.equal(fcmSent.length, 2, "a dropped FCM token is not sent to again");
  assert.equal(f.sent.length, 3, "the iOS APNs device still receives notifications");
  const devices = await f.request(f.alice, "/api/app/devices");
  const androidDev = devices.data.devices.find((d) => d.name === "Pixel di Alice");
  const iosDev = devices.data.devices.find((d) => d.name === "iPhone di Alice");
  assert.ok(androidDev, "Android device stays paired");
  assert.equal(androidDev.notifications, false);
  assert.equal(iosDev.notifications, true);
});

test("Fcm signs an RS256 OAuth2 assertion, caches the bearer token, retries once on 401, stringifies data and classifies dead tokens", async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let tokenRequests = 0;
  let fcmRequests = 0;
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (req.url === "/token") {
        tokenRequests += 1;
        const params = new URLSearchParams(body);
        assert.equal(params.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
        const [head, claims, sig] = params.get("assertion").split(".");
        assert.deepEqual(JSON.parse(Buffer.from(head, "base64url")), { alg: "RS256", typ: "JWT" });
        const payload = JSON.parse(Buffer.from(claims, "base64url"));
        assert.equal(payload.iss, "fcm@cora-test.iam.gserviceaccount.com");
        assert.equal(payload.scope, "https://www.googleapis.com/auth/firebase.messaging");
        assert.ok(verify("RSA-SHA256", Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(sig, "base64url")));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: `tok_${tokenRequests}`, expires_in: 3600 }));
        return;
      }
      if (req.url === "/v1/projects/cora-test/messages:send") {
        fcmRequests += 1;
        const parsed = JSON.parse(body);
        seen.push({ auth: req.headers.authorization, body: parsed });
        if (parsed.message.token === "trigger-401" && req.headers.authorization === "Bearer tok_1") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { status: "UNAUTHENTICATED", message: "expired" } }));
          return;
        }
        if (parsed.message.token === FCM_TOKEN_B) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: 404, status: "NOT_FOUND", details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" }] } }));
          return;
        }
        if (parsed.message.token === "bad-token") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: "The registration token is not a valid FCM registration token" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: "projects/cora-test/messages/1" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const serviceAccount = JSON.stringify({
    project_id: "cora-test",
    client_email: "fcm@cora-test.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    token_uri: `${base}/token`,
  });
  const fcm = new Fcm({ serviceAccount, endpoint: `${base}/v1/projects/cora-test/messages:send` });
  t.after(() => fcm.close());

  const ok = await fcm.send(FCM_TOKEN_A, { title: "Planner", body: "Ready", tag: "plan-1", data: { url: "/#/plans", threshold: 25, nested: { a: 1 } } });
  assert.deepEqual(ok, { status: 200, reason: "" });
  assert.equal(tokenRequests, 1);
  assert.deepEqual(seen[0].body, {
    message: {
      token: FCM_TOKEN_A,
      notification: { title: "Planner", body: "Ready" },
      data: { url: "/#/plans", threshold: "25", nested: "{\"a\":1}", tag: "plan-1" },
      android: { priority: "HIGH", collapse_key: "plan-1", notification: { channel_id: "cora_alerts", tag: "plan-1", sound: "default" } },
    },
  });

  const gone = await fcm.send(FCM_TOKEN_B, { title: "x" });
  assert.deepEqual(gone, { status: 404, reason: "UNREGISTERED" });
  assert.equal(goneFcmToken(gone), true);
  assert.equal(tokenRequests, 1, "cached OAuth token is reused");

  const invalid = await fcm.send("bad-token", { title: "x" });
  assert.deepEqual(invalid, { status: 400, reason: "INVALID_TOKEN" });
  assert.equal(goneFcmToken(invalid), true);

  const retried = await fcm.send("trigger-401", { title: "retry" });
  assert.deepEqual(retried, { status: 200, reason: "" });
  assert.equal(tokenRequests, 2);
  assert.equal(fcmRequests, 5);
  assert.equal(seen[seen.length - 1].auth, "Bearer tok_2");
});


test("CORA_FCM_SERVICE_ACCOUNT stored in the vault activates FCM without restart and clears when removed", async (t) => {
  const f = await knowledgeWorld(); t.after(f.close);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const sa = JSON.stringify({
    project_id: "cora-vault-test",
    client_email: "fcm@cora-vault-test.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  });

  assert.equal(f.app.push.fcm, null);
  assert.equal(f.app.push.providerEnabled("fcm"), false);

  const saved = await f.request(f.alice, "/api/secrets", { method: "POST", body: { name: "CORA_FCM_SERVICE_ACCOUNT", value: sa, description: "FCM" } });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  f.app.push.fcmCheckedAt = 0;
  assert.equal(f.app.push.providerEnabled("fcm"), true);
  assert.equal(f.app.push.fcm?.projectId, "cora-vault-test");

  const removed = await f.request(f.alice, "/api/secrets/CORA_FCM_SERVICE_ACCOUNT", { method: "DELETE" });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  f.app.push.fcmCheckedAt = 0;
  assert.equal(f.app.push.providerEnabled("fcm"), false);
  assert.equal(f.app.push.fcm, null);
});
