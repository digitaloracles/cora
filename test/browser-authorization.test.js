import assert from "node:assert/strict";
import { test } from "node:test";
import { mailWorld } from "./mail-fixtures.js";
import { fakeGraph, fakeMicrosoftBroker } from "./outlook-fixtures.js";
import { googleConnectorFixture } from "./google-connector-fixtures.js";
import { panelHarness } from "./panel.js";

async function openInBrowser(f, path) {
  const started = await f.call(path + (path.includes("?") ? "&" : "?") + "browser=system", { method: "POST" });
  assert.equal(started.status, 200);
  assert.equal(started.headers.get("set-cookie"), null);
  assert.match(started.data.url, /^\/#\/authorize-browser\/[A-Za-z0-9_-]{32}$/);
  const id = started.data.url.split("/").at(-1);
  const resume = "/api/connectors/authorize-browser";
  const request = { method: "POST", body: { id } };
  assert.equal((await f.call(resume, { ...request, auth: false })).status, 401);
  assert.equal((await f.call(resume, { ...request, asMember: true })).status, 403);
  const headers = { "X-Cora": "1", "Content-Type": "application/json" };
  const signedIn = await fetch(f.base + "/api/login", { method: "POST", headers, body: JSON.stringify({ password: "fixture-password" }) });
  const result = await fetch(f.base + resume, { method: "POST", headers: { ...headers, Cookie: signedIn.headers.get("set-cookie").split(";")[0] }, body: JSON.stringify({ id }) });
  assert.equal(result.status, 200);
  assert.equal((await f.call(resume, request)).status, 403);
  const cookie = result.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly; SameSite=Lax/);
  assert.doesNotMatch(cookie, /cora_session/);
  return { url: (await result.json()).url, cookie: cookie.split(";")[0] };
}

test("external authorization starts and ends in a second browser, bound to the same user and single use", async (t) => {
  const f = await mailWorld(t);
  await googleConnectorFixture(t, f);
  for (const path of ["/api/connectors/google", "/api/settings/google-meet"]) {
    const { url, cookie } = await openInBrowser(f, path);
    const start = await fetch(url, { redirect: "manual" });
    const provider = new URL(start.headers.get("location"));
    const callback = new URL(provider.searchParams.get("redirect_uri"));
    callback.search = new URLSearchParams({ state: provider.searchParams.get("state"), code: "fixture-google-code" });
    const back = await fetch(callback, { redirect: "manual" });
    const target = new URL(back.headers.get("location"));
    const finish = f.base + target.pathname + target.search;
    assert.equal((await fetch(finish)).status, 400);
    assert.equal((await fetch(finish, { headers: { Cookie: cookie } })).status, 200);
    assert.equal((await fetch(finish, { headers: { Cookie: cookie } })).status, 400);
  }
  const ms = await fakeMicrosoftBroker(t, { spaceOrigin: () => f.base });
  const graph = await fakeGraph(t, { token: ms.valid });
  Object.assign(f.app.keyConnectors, { broker: ms.base, space: "acme", graphApi: graph.base });
  const { url, cookie } = await openInBrowser(f, "/api/connectors/keys/outlook/authorize?mode=oauth");
  const { back } = await ms.consent(url, "ada");
  assert.equal((await fetch(back, { headers: { Cookie: cookie } })).status, 200);
  const records = (await f.call("/api/connectors")).data.keyConnectors;
  assert.ok(records.some((entry) => entry.service === "outlook" && entry.status === "connected"));
});

test("the native panel opens an arbitrary provider externally and leaves ordinary links alone", () => {
  const panel = panelHarness({});
  panel.run(`
    location.href = "https://panel.example.test/";
    window.webkit = { messageHandlers: { coraAuthorization: { postMessage: (url) => sent.push(url) } } };
    globalThis.sent = [];
    globalThis.external = openAuthorization("https://new.example.test/consent?state=a%2Bb");
  `);
  assert.equal(panel.run("external"), true);
  assert.equal(panel.run('sent[0]'), "https://new.example.test/consent?state=a%2Bb");
  assert.equal(panel.run('openAuthorization("javascript:alert(1)")'), false);
  assert.equal(panel.run('openAuthorization("https://user@example.test/login")'), false);
  assert.equal(panel.run('authorizationPath("/start?mode=oauth")'), "/start?mode=oauth&browser=system");
  assert.equal(panel.run("sent.length"), 1);
  assert.equal(panel.run('delete window.webkit; openAuthorization("https://new.example.test/consent")'), false);
});

test("the desktop owner opens one local connector without giving the external browser a panel session", async (t) => {
  const f = await mailWorld(t, { desktopBuild: true });
  await googleConnectorFixture(t, f);
  const post = (path, body, headers = {}) => fetch(f.base + path, { method: "POST", headers: {
    "X-Cora": "1", "Content-Type": "application/json", Origin: f.base, ...headers,
  }, body: JSON.stringify(body) });
  const session = await post("/api/login", { password: "fixture-password" });
  const owner = { Cookie: session.headers.get("set-cookie").split(";")[0] };
  const path = "/api/connectors/authorize-browser/local";
  const issue = async () => {
    const started = await post("/api/connectors/google?browser=system", {}, owner);
    assert.equal(started.status, 200);
    const { url } = await started.json();
    assert.match(url, /^\/#\/authorize-browser\/local\/[A-Za-z0-9_-]{32}$/);
    return { id: url.split("/").at(-1) };
  };
  assert.equal((await post("/api/connectors/google?browser=system", {})).status, 401);
  const handoff = await issue();
  assert.equal((await post(path, handoff, { Origin: "https://example.test" })).status, 403);
  assert.equal((await post(path, handoff, { "X-Forwarded-For": "192.0.2.1" })).status, 403);
  assert.equal((await post("/api/connectors/authorize-browser", handoff, owner)).status, 403);
  const started = await post(path, handoff);
  assert.equal(started.status, 200);
  const cookie = started.headers.get("set-cookie");
  assert.match(cookie, /^cora_google=.*HttpOnly; SameSite=Lax/);
  assert.doesNotMatch(cookie, /cora_session/);
  assert.equal((await (await fetch(f.base + "/api/me", { headers: { Cookie: cookie.split(";")[0] } })).json()).authed, false);
  assert.equal((await post(path, handoff)).status, 403);
  const revoked = await issue();
  assert.equal((await post("/api/logout", {}, owner)).status, 200);
  assert.equal((await post(path, revoked)).status, 403);
});
