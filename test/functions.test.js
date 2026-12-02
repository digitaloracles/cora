import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { FUNCTION_ROUTES, HELPER_DOCKERFILE, HELPER_IMAGE, mask, parseFunctionSpec, routeMatches, tarStream } from "../src/functions.js";
import { startCora } from "../src/main.js";
import { executeTool } from "../src/tools.js";
import { passKeys, signPass } from "../src/pass.js";
import { fakeFunctionDocker, tempHome } from "./helpers.js";

const SEED = "fixture-function-signing-seed-for-tests-only-0123456789";
const keys = passKeys(SEED);
const OWNER = { sub: "ac_owner", role: "owner", name: "Owner", email: "owner@example.test", emailVerified: true };
const HOST = "demo--acme.usecora.test";
const PEOPLE = "persone--acme.usecora.test";

test("function.json: only the image and the command, both required; anything else is refused with its reason", () => {
  assert.deepEqual(parseFunctionSpec(JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"] })).spec, { image: "node:22-alpine", command: ["node", "server.js"] });
  assert.deepEqual(parseFunctionSpec(JSON.stringify({ image: " python:3.13-alpine ", command: " python app.py " })).spec, { image: "python:3.13-alpine", command: "python app.py" });
  assert.equal(parseFunctionSpec(JSON.stringify({ image: "ghcr.io/acme/api:1.2@sha256:" + "a".repeat(64), command: ["./api"] })).error, undefined);
  for (const [raw, error] of [
    ["{", /not valid JSON/],
    ["[]", /must be an object/],
    [{}, /needs image/],
    [{ command: ["node", "server.js"] }, /needs image/],
    [{ image: "  ", command: "x" }, /needs image/],
    [{ image: null, command: "x" }, /needs image/],
    [{ image: "node:22-alpine" }, /needs command/],
    [{ image: "node:22-alpine", command: "  " }, /needs command/],
    [{ image: "node:22-alpine", command: [] }, /needs command/],
    [{ image: "node:22-alpine", command: ["node", 3] }, /list of words/],
    [{ image: "node:22-alpine", command: [" ", "x"] }, /list of words/],
    [{ image: "node:22-alpine", command: { run: "x" } }, /list of words/],
    [{ image: "--privileged", command: "x" }, /Docker image/],
    [{ image: "Ubuntu", command: "x" }, /Docker image/],
    [{ image: 3, command: "x" }, /Docker image/],
    [{ image: "node:22-alpine", command: "x", build: "npm ci" }, /takes only image and command.*remove build$/],
    [{ image: "node:22-alpine", command: "x", env: {}, memory: 1024, routes: ["/x"] }, /remove env, memory, routes$/],
  ]) assert.match(parseFunctionSpec(typeof raw === "string" ? raw : JSON.stringify(raw)).error, error, JSON.stringify(raw));
});

test("routes: a star takes the path and everything under it, a route without one only itself", () => {
  assert.equal(routeMatches(["/api/*"], "/api/items/3"), true);
  assert.equal(routeMatches(["/api/*"], "/api"), true);
  assert.equal(routeMatches(["/api/*"], "/apix"), false);
  assert.equal(routeMatches(["/api/*"], "/index.html"), false);
  assert.equal(routeMatches(["/hook"], "/hook"), true);
  assert.equal(routeMatches(["/hook"], "/hook/x"), false);
  assert.equal(routeMatches(["/*"], "/anything"), true);
  assert.deepEqual([...FUNCTION_ROUTES], ["/api/*"]);
});

test("masking: a secret's value never shows, its name does", () => {
  assert.equal(mask("token=abcd1234 and abcd1234", [["abcd1234", "API_KEY"]]), "token=[API_KEY] and [API_KEY]");
});

test("the files reach /app as a tar that tar reads back, long paths included", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cora-fn-tar-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const long = `${"cartella-molto-lunga/".repeat(6)}file-con-un-nome-lungo.txt`;
  const files = new Map([["server.js", "console.log(1)\n"], ["è/accento.txt", "ciao"], [long, "x".repeat(1000)], ["vuoto.txt", ""]]);
  const tree = new Map([...files].map(([path, text]) => [path, { sha: path, size: Buffer.byteLength(text) }]));
  const chunks = [];
  for await (const chunk of tarStream(tree, (file) => Readable.from([Buffer.from(files.get(file.sha))]))) chunks.push(chunk);
  const out = join(dir, "out");
  mkdirSync(out);
  const extracted = spawnSync("tar", ["-x", "-f", "-", "-C", out], { input: Buffer.concat(chunks) });
  assert.equal(extracted.status, 0, String(extracted.stderr));
  for (const [path, text] of files) assert.equal(readFileSync(join(out, path), "utf8"), text, path);
  const wrong = new Map([["a.txt", { sha: "a.txt", size: 10 }]]);
  await assert.rejects(async () => { for await (const chunk of tarStream(wrong, () => Readable.from([Buffer.from("short")]))) void chunk; }, /not complete/);
});

function hit(port, host, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path, method, headers: { host, ...headers } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: response.statusCode, headers: response.headers, body: text, json });
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}

const SERVER = `const http = require("node:http");
const fs = require("node:fs");
const data = process.env.CORA_TEST_DATA || "/data";
http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    let count = Number(fs.existsSync(data + "/count") ? fs.readFileSync(data + "/count", "utf8") : 0);
    if (req.url === "/api/count" && req.method === "POST") fs.writeFileSync(data + "/count", String(++count));
    if (req.url === "/api/crash") process.exit(7);
    console.log("seen " + req.method + " " + req.url + " key=" + (process.env.API_KEY || "none"));
    res.writeHead(200, { "content-type": "application/json", "set-cookie": "own=1; Path=/" });
    res.end(JSON.stringify({ method: req.method, url: req.url, body, count, version: fs.existsSync("version.txt") ? fs.readFileSync("version.txt", "utf8").trim() : "", access: req.headers["x-cora-access"] || "", email: req.headers["x-cora-email"] || "", cookie: req.headers.cookie || "", password: req.headers["x-cora-password"] || "", host: req.headers.host, secret: process.env.API_KEY ? "set" : "" }));
  });
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

async function fixture(t) {
  const docker = fakeFunctionDocker();
  t.after(docker.close);
  const app = startCora({ home: tempHome(), host: "127.0.0.1", port: 0, insecureCookies: true,
    adminPassword: "fixture-password", sessionKey: "fixture-session-functions", useResidentSubscriptions: false,
    cloudUrl: "https://usecora.test", cloudKey: keys.publicKey, cloudSpace: "acme",
    discordToken: "", telegramToken: "", ollamaKey: "", orcaKey: "", claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes",
    botTokenFor: () => "", docker: docker.path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(() => app.stop());
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const entered = await fetch(`${base}/auth/cloud?${new URLSearchParams({ pass: signPass(keys.privateKey, { aud: "acme.usecora.test", ...OWNER }) })}`, { redirect: "manual" });
  const cookie = entered.headers.get("set-cookie").split(";")[0];
  const call = async (path, { method = "GET", body } = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  const agent = app.store.createAgent({ name: "Nico", model: "ollama/test-model", tools: true });
  const owner = app.store.panelUsers().find((user) => user.role === "owner" && user.email === OWNER.email);
  const put = (file, content) => {
    const target = join(docker.shared.desktop(agent.id), "work", file);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  };
  const publish = async (message, create = null) => {
    const pushed = await app.artifacts.push({ agent, folder: "progetti/demo", path: "/home/agent/work/site", message, requester: { kind: "owner", id: "1", name: "Owner" }, ...(create ? { create } : {}) });
    await app.artifacts.review(pushed.commit.id, { decision: "approve", user: owner });
    return pushed;
  };
  return { app, port, call, agent, owner, put, publish, docker };
}

test("a static site with a function.json becomes dynamic on its own link, under the link's access", async (t) => {
  const { app, port, call, put, publish, docker, owner } = await fixture(t);
  put("site/index.html", "<h1>Demo</h1>");
  put("site/server.js", SERVER);
  put("site/function.json", JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"] }));
  put("site/version.txt", "1");
  const first = await publish("sito con funzione", { title: "Demo", description: "Un backend di prova", kind: "site" });
  const folderId = first.folder.id;
  const made = await call(`/api/artifacts/folders/${folderId}/shares`, { method: "POST", body: { label: "demo", access: { mode: "password", password: "fixture-door-1" } } });
  assert.equal(made.status, 201, JSON.stringify(made.data));

  // The link's door stays where it was: a browser goes to the password page, a script gets a reason.
  assert.equal((await hit(port, HOST, "/")).status, 302);
  const locked = await hit(port, HOST, "/api/hello");
  assert.equal(locked.status, 401);
  assert.match(locked.json.error, /X-Cora-Password/);
  const wrong = await hit(port, HOST, "/api/hello", { headers: { "x-cora-password": "nope-nope" } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.error, "wrong password");

  // With the password in the header, the function answers: Cora says how the caller came in and keeps its own headers.
  const door = { "x-cora-password": "fixture-door-1" };
  const hello = await hit(port, HOST, "/api/hello?x=1", { headers: { ...door, "x-cora-email": "forged@evil.test", "x-forwarded-for": "6.6.6.6" } });
  assert.equal(hello.status, 200, hello.body);
  assert.equal(hello.json.url, "/api/hello?x=1");
  assert.equal(hello.json.access, "password");
  assert.equal(hello.json.email, "", "a caller cannot claim an address");
  assert.equal(hello.json.password, "", "the link's password never reaches the function");
  assert.equal(hello.json.host, HOST);
  assert.equal(hello.json.version, "1");
  assert.equal(hello.headers["x-content-type-options"], "nosniff");

  // Any method and body, and /data stays between calls.
  const one = await hit(port, HOST, "/api/count", { method: "POST", headers: door, body: "a" });
  assert.equal(one.json.count, 1);
  assert.equal(one.json.body, "a");
  assert.equal((await hit(port, HOST, "/api/count", { method: "POST", headers: door })).json.count, 2);
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal((await hit(port, HOST, "/api/item", { method, headers: door })).json.method, method);

  // The pages are still the folder's files; outside the routes nothing but reading.
  const page = await hit(port, HOST, "/", { headers: door });
  assert.equal(page.status, 200);
  assert.match(page.body, /<h1>Demo<\/h1>/);
  assert.equal((await hit(port, HOST, "/index.html", { method: "POST", headers: door })).status, 405);
  assert.equal((await hit(port, HOST, "/_cora/files.json", { method: "POST", headers: door })).status, 405);

  // In a browser, with the cookie of the password page: writes only from the same site, and never Cora's own cookie.
  const form = await hit(port, HOST, "/_cora/password?next=/", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=fixture-door-1" });
  assert.equal(form.status, 302);
  const shareCookie = form.headers["set-cookie"][0].split(";")[0];
  const browser = { cookie: `${shareCookie}; theme=dark` };
  const read = await hit(port, HOST, "/api/state", { headers: browser });
  assert.equal(read.status, 200);
  assert.equal(read.json.cookie, "theme=dark", "the function sees its own cookies, not the link's");
  assert.equal((await hit(port, HOST, "/api/count", { method: "POST", headers: { ...browser, origin: "https://evil.test" } })).status, 403);
  assert.equal((await hit(port, HOST, "/api/count", { method: "POST", headers: { ...browser, "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await hit(port, HOST, "/api/count", { method: "POST", headers: { ...browser, "sec-fetch-site": "same-origin", origin: `http://${HOST}` } })).json.count, 3);

  // A secret bound to the folder reaches the program by name and never shows in what Cora shows.
  app.vault.put({ name: "API_KEY", value: "sekret-value-123456", by: { kind: "user", name: "Owner" } });
  const bound = await call(`/api/artifacts/folders/${folderId}/function/secrets`, { method: "PUT", body: { secrets: ["API_KEY"] } });
  assert.equal(bound.status, 200, JSON.stringify(bound.data));
  assert.equal((await hit(port, HOST, "/api/secret", { headers: door })).json.secret, "set");
  const status = await call(`/api/artifacts/folders/${folderId}/function`);
  assert.equal(status.status, 200);
  assert.equal(status.data.state, "running");
  assert.deepEqual(status.data.secrets, ["API_KEY"]);
  assert.match(status.data.output, /seen GET \/api\/secret key=\[API_KEY\]/);
  assert.doesNotMatch(JSON.stringify(status.data), /sekret-value-123456/);
  assert.ok(status.data.requests.some((entry) => entry.path === "/api/count" && entry.method === "POST" && entry.status === 200));
  // Only the folder's owner binds secrets.
  assert.equal((await call(`/api/artifacts/folders/${folderId}/function/secrets`, { method: "PUT", body: { secrets: ["MISSING_ONE"] } })).status, 400);

  // A new version runs once it is published, after a copy of /data; restoring rolls the function back.
  put("site/version.txt", "2");
  const second = await app.artifacts.push({ agent: app.store.agents().find((item) => item.name === "Nico"), folder: "progetti/demo", path: "/home/agent/work/site", message: "versione 2", requester: { kind: "owner", id: "1", name: "Owner" } });
  assert.equal((await hit(port, HOST, "/api/v", { headers: door })).json.version, "1", "a proposed commit changes nothing");
  await app.artifacts.review(second.commit.id, { decision: "approve", user: owner });
  const two = await hit(port, HOST, "/api/v", { headers: door });
  assert.equal(two.json.version, "2");
  assert.equal(two.json.count, 3, "/data survives versions");
  assert.equal(app.functions.backups(folderId).length, 1);
  await app.artifacts.restore(folderId, first.commit.id, owner);
  assert.equal((await hit(port, HOST, "/api/v", { headers: door })).json.version, "1");

  // A function that stops goes back up on the next request; one that is idle goes away.
  const crashed = await hit(port, HOST, "/api/crash", { headers: door });
  assert.equal(crashed.status, 502);
  assert.equal((await hit(port, HOST, "/api/again", { headers: door })).status, 200);
  app.functions.idleMs = 0;
  await app.functions.reap();
  assert.equal(app.functions.live.size, 0);
  assert.equal((await hit(port, HOST, "/api/back", { headers: docker && door })).status, 200);

  // The container is the agent's image and command, and everything in between is Cora's.
  const run = docker.calls().filter((args) => args[0] === "run" && args.includes(`cora-fn-${folderId}`)).at(-1);
  const line = run.join(" ");
  assert.match(line, new RegExp(`--network container:cora-fn-net-${folderId}`));
  for (const flag of ["--user 1000:1000", "--cap-drop ALL", "--security-opt no-new-privileges", "--read-only", "--pids-limit 256", "--memory 512m", "--memory-swap 512m", "--cpus 1", ":/app:ro"]) assert.ok(line.includes(flag), flag);
  assert.ok(line.endsWith("--entrypoint node node:22-alpine server.js"), line);
  assert.ok(run.includes("API_KEY") && !line.includes("sekret-value-123456"), "a secret goes by name, never on the command line");
  assert.ok(docker.calls().some((args) => args.join(" ") === `rm -f -v cora-fn-${folderId}`), "the image's own volumes go with the container");
  // The guard outlives the function's container: restarts, crashes, idle stops and new versions reuse it.
  assert.equal(docker.calls().filter((args) => args[0] === "run" && args.includes(`cora-fn-net-${folderId}`)).length, 1);
  assert.ok(docker.calls().filter((args) => args[0] === "run" && args.includes(`cora-fn-${folderId}`)).length >= 5);
  // Cora's helper image, built once, runs the guard and the copies: never the desktop image.
  assert.equal(docker.calls().filter((args) => args[0] === "build").length, 1);
  assert.equal(readFileSync(join(docker.dir, "state", "helper.Dockerfile"), "utf8"), HELPER_DOCKERFILE);
  for (const args of docker.calls().filter((args) => args[0] === "run" && !args.includes(`cora-fn-${folderId}`) && args.some((arg) => String(arg).includes(folderId)))) assert.ok(args.includes(HELPER_IMAGE), args.join(" "));
  const guard = docker.calls().find((args) => args[0] === "run" && args.includes(`cora-fn-net-${folderId}`)).join(" ");
  assert.match(guard, /-p 127\.0\.0\.1::8080/);
  assert.match(guard, /touch \/run\/cora-network-ready\necho cora-network-ready\nexec sleep infinity/);
  assert.match(guard, /--dports 8080 -j ACCEPT/);
  assert.match(guard, /-A OUTPUT -d 169\.254\.0\.0\/16 -j REJECT/);
  assert.match(guard, /-A OUTPUT -d 10\.0\.0\.0\/8 -j REJECT/);
});

test("a link for people tells the function who is calling; an incomplete function.json is refused, from an agent or from the panel", async (t) => {
  const { app, port, call, put, publish, agent, owner } = await fixture(t);
  put("site/index.html", "<h1>Demo</h1>");
  put("site/server.js", SERVER);
  put("site/function.json", JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"] }));
  const { folder } = await publish("sito", { title: "Demo", description: "Prova", kind: "site" });
  const made = await call(`/api/artifacts/folders/${folder.id}/shares`, { method: "POST", body: { label: "persone", access: { emails: ["giulia@cliente.test"] } } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.equal((await hit(port, PEOPLE, "/api/me")).status, 401);
  const pass = signPass(keys.privateKey, { aud: `share:${PEOPLE}`, sub: "test:giulia", email: "giulia@cliente.test", via: "google", emailVerified: true });
  const entered = await hit(port, PEOPLE, `/_cora/auth?${new URLSearchParams({ pass, next: "/" })}`);
  const cookie = entered.headers["set-cookie"][0].split(";")[0];
  const me = await hit(port, PEOPLE, "/api/me", { headers: { cookie } });
  assert.equal(me.status, 200, me.body);
  assert.equal(me.json.access, "people");
  assert.equal(me.json.email, "giulia@cliente.test");

  const head = app.store.artifactFolder(folder.id).head;
  const commits = () => app.store.artifactCommits(folder.id, { limit: 50 }).length;
  const before = commits();
  for (const [text, reason] of [
    ["{ not json", /not valid JSON/],
    [JSON.stringify({ command: ["node", "server.js"] }), /needs image/],
    [JSON.stringify({ image: "node:22-alpine" }), /needs command/],
    [JSON.stringify({ image: "node:22-alpine", command: "node server.js", build: "npm ci" }), /remove build/],
  ]) {
    put("site/function.json", text);
    await assert.rejects(app.artifacts.push({ agent, folder: "progetti/demo", path: "/home/agent/work/site", message: "rotto", requester: { kind: "owner", id: "1", name: "Owner" } }),
      (error) => error.status === 422 && reason.test(error.message) && /nothing was pushed and no function was made/.test(error.message), text);
  }
  const upload = JSON.stringify({ image: "", command: "node server.js" });
  const sent = await app.artifacts.receive(folder.id, owner, Readable.from([Buffer.from(upload)]), Buffer.byteLength(upload));
  await assert.rejects(app.artifacts.commitUpload(folder.id, { user: owner, files: [{ path: "function.json", sha: sent.sha }] }),
    (error) => error.status === 422 && /function\.json non è valido/.test(error.message) && /needs image/.test(error.message));
  assert.equal(commits(), before, "no commit was made");
  assert.equal(app.store.artifactFolder(folder.id).head, head);
  const still = await hit(port, PEOPLE, "/api/me", { headers: { cookie } });
  assert.equal(still.status, 200, "the published function keeps running");
  assert.equal((await call(`/api/artifacts/folders/${folder.id}/function`)).data.state, "running");
});

test("agents who may push to the folder try its function and read its log; the others do not", async (t) => {
  const { app, put, publish, agent } = await fixture(t);
  put("site/index.html", "<h1>Demo</h1>");
  put("site/server.js", SERVER);
  put("site/function.json", JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"] }));
  put("site/version.txt", "7");
  await publish("sito", { title: "Demo", description: "Prova", kind: "site" });
  const ctx = { agent, store: app.store, artifacts: app.artifacts, functions: app.functions, channelId: "chan-1", requester: { kind: "owner", id: "1", name: "Owner" } };
  const answer = await executeTool({ name: "artifact_function_call", args: { folder: "progetti/demo", method: "POST", path: "/api/count", body: "{\"a\":1}" } }, ctx);
  const parsed = JSON.parse(answer.text);
  assert.equal(parsed.status, 200);
  const echoed = JSON.parse(parsed.body);
  assert.equal(echoed.access, "agent");
  assert.equal(echoed.count, 1);
  assert.equal(echoed.version, "7");
  assert.match((await executeTool({ name: "artifact_function_call", args: { folder: "progetti/demo", path: "api" } }, ctx)).text, /^error: path starts with \//);
  const logs = JSON.parse((await executeTool({ name: "artifact_function_logs", args: { folder: "progetti/demo" } }, ctx)).text);
  assert.equal(logs.state, "running");
  assert.equal(logs.requests[0].who, "agent:Nico");
  assert.match(logs.output, /seen POST \/api\/count/);
  const other = app.store.createAgent({ name: "Ada", model: "ollama/test-model", tools: true });
  app.store.writeArtifactFolder({ ...app.store.artifactFolderByPath("progetti/demo"), writers: [agent.id] });
  assert.match((await executeTool({ name: "artifact_function_logs", args: { folder: "progetti/demo" } }, { ...ctx, agent: other })).text, /^error: a folder's function is used only by the agents who may push to it/);
});

test("a level's link runs each folder's function under that folder's path", async (t) => {
  const { port, call, put, publish } = await fixture(t);
  put("site/index.html", "<h1>Demo</h1>");
  put("site/server.js", SERVER);
  put("site/function.json", JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"] }));
  put("site/version.txt", "L");
  await publish("sito", { title: "Demo", description: "Prova", kind: "site" });
  const made = await call(`/api/artifacts/level/shares?${new URLSearchParams({ path: "progetti" })}`, { method: "POST", body: { label: "livello", access: { mode: "public" } } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const host = "livello--acme.usecora.test";
  const answer = await hit(port, host, "/demo/api/items?x=2", { method: "POST", body: "z" });
  assert.equal(answer.status, 200, answer.body);
  assert.equal(answer.json.url, "/api/items?x=2", "the function sees its own paths");
  assert.equal(answer.json.access, "public");
  assert.equal(answer.json.version, "L");
  assert.equal((await hit(port, host, "/demo/index.html")).status, 200);
  assert.equal((await hit(port, host, "/api/items", { method: "POST" })).status, 405, "outside a folder's path there is no function");
});
