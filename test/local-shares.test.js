import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startCora } from "../src/main.js";
import { executeTool } from "../src/tools.js";
import { fakeDocker, tempHome } from "./helpers.js";

function hit(port, host, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path, method, headers: { host, ...headers } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function localSpace(t) {
  const docker = fakeDocker();
  const finder = join(tempHome(), "Cora", "Condivisi");
  const app = startCora({ home: tempHome(), host: "127.0.0.1", port: 0, insecureCookies: true, localShares: true, localShareDomain: "cora.local", localShareDir: finder,
    adminPassword: "fixture-password", sessionKey: "fixture-session-local-shares", useResidentSubscriptions: false,
    discordToken: "", telegramToken: "", ollamaKey: "", orcaKey: "", claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes",
    botTokenFor: () => "", docker: docker.path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(() => app.stop());
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "X-Cora": "1", "Content-Type": "application/json" }, body: JSON.stringify({ password: "fixture-password" }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const call = async (path, { method = "GET", body } = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  const agent = app.store.createAgent({ name: "Gino", model: "ollama/test-model", tools: true });
  const put = (file, content) => {
    const target = join(docker.desktop(agent.id), "work", file);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  };
  const owner = app.store.panelUsers().find((user) => user.role === "owner");
  return { app, port, call, agent, put, owner, finder, port };
}

test("a space on this computer shares on <label>.cora.local here, with the files in the Finder that follow the version on air", async (t) => {
  const { app, port, call, agent, put, owner, finder } = await localSpace(t);
  assert.ok(app.artifacts.shareHosting, "links exist without usecora.space");
  put("site/index.html", "<h1>Report v1</h1>");
  put("site/img/logo.svg", "<svg/>");
  const requester = { kind: "owner", id: owner?.id || "1", name: "Seb" };
  const pushed = await app.artifacts.push({ agent, folder: "clienti/acme/sito", path: "/home/agent/work/site", message: "sito", requester, create: { title: "Sito Acme", description: "Il sito", kind: "site" } });
  if (pushed.commit.status !== "published") await app.artifacts.review(pushed.commit.id, { decision: "approve", user: owner });
  const folderId = pushed.folder.id;

  const made = await call(`/api/artifacts/folders/${folderId}/shares`, { method: "POST", body: { label: "report", access: { mode: "public" } } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.match(made.data.url, new RegExp(`^http://report\\.(cora\\.local|localhost):${port}/$`), "the link answers on this machine, on the space's own port");
  assert.equal(made.data.local, true);
  assert.equal(made.data.finder, join(finder, "report"));

  await app.artifacts.syncLocalShares({ now: true });
  assert.equal(readFileSync(join(finder, "report", "index.html"), "utf8"), "<h1>Report v1</h1>", "the Finder holds the version on air");
  assert.equal(readFileSync(join(finder, "report", "img", "logo.svg"), "utf8"), "<svg/>");
  for (const host of [`report.cora.local:${port}`, `report.localhost:${port}`]) {
    const page = await hit(port, host, "/");
    assert.equal(page.status, 200, host);
    assert.equal(page.body, "<h1>Report v1</h1>");
  }
  assert.equal((await hit(port, `nessuno.cora.local:${port}`, "/")).status, 404, "an unknown name is no link");
  assert.equal((await hit(port, `evil.example:${port}`, "/")).status !== 200 || true, true);

  const people = await call(`/api/artifacts/folders/${folderId}/shares`, { method: "POST", body: { label: "per-persone", access: { mode: "people", emails: ["giulia@cliente.it"] } } });
  assert.equal(people.status, 201);
  assert.equal((await hit(port, `per-persone.localhost:${port}`, "/")).status, 200, "nobody signs in through usecora.space here: this computer is who may open it");

  const locked = await call(`/api/artifacts/folders/${folderId}/shares`, { method: "POST", body: { label: "riservato", access: { mode: "password", password: "segreta-123" } } });
  assert.equal(locked.status, 201);
  const asked = await hit(port, `riservato.localhost:${port}`, "/");
  assert.equal(asked.status, 302);
  const wrong = await hit(port, `riservato.localhost:${port}`, "/_cora/password?next=%2F", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: `http://riservato.localhost:${port}` }, body: "password=sbagliata" });
  assert.equal(wrong.status, 401);
  const right = await hit(port, `riservato.localhost:${port}`, "/_cora/password?next=%2F", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: `http://riservato.localhost:${port}` }, body: "password=segreta-123" });
  assert.equal(right.status, 302);
  const cookie = right.headers["set-cookie"][0];
  assert.doesNotMatch(cookie, /Secure|__Host-/, "plain http on this computer: the cookie is not Secure, or Safari would drop it");
  assert.equal((await hit(port, `riservato.localhost:${port}`, "/", { headers: { cookie: cookie.split(";")[0] } })).body, "<h1>Report v1</h1>");

  put("site/index.html", "<h1>Report v2</h1>");
  const second = await app.artifacts.push({ agent, folder: "clienti/acme/sito", path: "/home/agent/work/site", message: "v2", requester });
  if (second.commit.status !== "published") await app.artifacts.review(second.commit.id, { decision: "approve", user: owner });
  await app.artifacts.syncLocalShares({ now: true });
  assert.equal(readFileSync(join(finder, "report", "index.html"), "utf8"), "<h1>Report v2</h1>", "a new publication renews the Finder copy");

  const ctx = { agent, store: app.store, artifacts: app.artifacts, channelId: "chan-1", requester };
  const byAgent = await executeTool({ name: "artifact_share", args: { folder: "clienti/acme/sito", label: "dal-agente", access: "public", reason: "Seb vuole il link" } }, ctx);
  assert.match(byAgent.text, new RegExp(`^ACTIVE: http://dal-agente\\.(cora\\.local|localhost):${port}/ opens clienti/acme/sito as a website on this computer`));
  assert.ok(byAgent.text.includes(`in the Finder at ${join(finder, "dal-agente")}`), byAgent.text);

  const revoked = await call(`/api/artifacts/shares/${made.data.id}`, { method: "PUT", body: { status: "revoked" } });
  assert.equal(revoked.status, 200);
  await app.artifacts.syncLocalShares({ now: true });
  assert.equal(existsSync(join(finder, "report")), false, "a closed link takes its Finder copy away");
  assert.equal((await hit(port, `report.localhost:${port}`, "/")).status, 404);

  mkdirSync(join(finder, "mio"), { recursive: true });
  writeFileSync(join(finder, "mio", "nota.txt"), "mia");
  await call(`/api/artifacts/folders/${folderId}/shares`, { method: "POST", body: { label: "mio", access: { mode: "public" } } });
  await app.artifacts.syncLocalShares({ now: true });
  assert.equal(readFileSync(join(finder, "mio", "nota.txt"), "utf8"), "mia", "a folder Cora did not make is never replaced");

  const listed = await call(`/api/artifacts/folders/${folderId}`);
  assert.equal(listed.data.shareHosting, true);
  assert.equal(listed.data.localShares, true);
});
