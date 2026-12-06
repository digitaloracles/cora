import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { FUNCTION_LOGS, FUNCTION_ROUTES, Functions, HELPER_DOCKERFILE, HELPER_IMAGE, artifactListed, engineSocket, imageRegistry, imageRepository, mask, parseFunctionSpec, routeMatches, tarStream, validEnvName } from "../src/functions.js";
import { startCora } from "../src/main.js";
import { executeTool } from "../src/tools.js";
import { passKeys, signPass } from "../src/pass.js";
import { fakeFunctionDocker, tempHome } from "./helpers.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";

const SEED = "fixture-function-signing-seed-for-tests-only-0123456789";
const keys = passKeys(SEED);
const OWNER = { sub: "ac_owner", role: "owner", name: "Owner", email: "owner@example.test", emailVerified: true };
const HOST = "demo--acme.usecora.test";
const PEOPLE = "persone--acme.usecora.test";

test("function.json: only the image and the command, both required; anything else is refused with its reason", () => {
  assert.deepEqual(parseFunctionSpec(JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"] })).spec, { image: "node:22-alpine", command: ["node", "server.js"] });
  assert.deepEqual(parseFunctionSpec(JSON.stringify({ image: " python:3.13-alpine ", command: " python app.py " })).spec, { image: "python:3.13-alpine", command: "python app.py" });
  assert.equal(parseFunctionSpec(JSON.stringify({ image: "ghcr.io/acme/api:1.2@sha256:" + "a".repeat(64), command: ["./api"] })).error, undefined);
  // Public registries only: what the host built or keeps for itself, and hosts of its networks, are not images.
  for (const image of ["docker.io/library/node:22", "quay.io/acme/api", "europe-west1-docker.pkg.dev/acme/repo/api:3", "mcr.microsoft.com/dotnet/aspnet:9.0"]) assert.equal(parseFunctionSpec(JSON.stringify({ image, command: "x" })).error, undefined, image);
  assert.equal(imageRegistry("node:22-alpine"), "docker.io");
  assert.equal(imageRegistry("acme/api:1"), "docker.io");
  assert.equal(imageRegistry("ghcr.io/acme/api"), "ghcr.io");
  assert.equal(imageRepository("node:22-alpine"), "node");
  assert.equal(imageRepository("ghcr.io/acme/api:1.2@sha256:" + "a".repeat(64)), "ghcr.io/acme/api");
  assert.equal(imageRepository("ghcr.io/acme/api"), "ghcr.io/acme/api");
  // Who creates the function decides what it reaches: a folder, a level or every folder.
  assert.deepEqual(parseFunctionSpec(JSON.stringify({ image: "node:22-alpine", command: "x", artifacts: ["Progetti/Report/", "/archivio/*", "*", "archivio/*"] })).spec.artifacts, ["progetti/report", "archivio/*", "*"]);
  assert.deepEqual(parseFunctionSpec(JSON.stringify({ image: "node:22-alpine", command: "x", embeds: [" e2jyuVd9GHKM4fxwi6fBXQ5F ", "e2jyuVd9GHKM4fxwi6fBXQ5F"] })).spec.embeds, ["e2jyuVd9GHKM4fxwi6fBXQ5F"]);
  assert.equal(artifactListed(["progetti/report"], "progetti/report"), true);
  assert.equal(validEnvName("API_KEY"), true);
  assert.equal(validEnvName("CORA_API"), false, "a secret cannot take the place of the door to the artifacts");
  assert.equal(validEnvName("PORT"), false);
  assert.equal(artifactListed(["progetti/report"], "progetti/report-2"), false);
  assert.equal(artifactListed(["archivio/*"], "archivio/2025"), true);
  assert.equal(artifactListed(["archivio/*"], "archivio/2025/q1"), true);
  assert.equal(artifactListed(["archivio/*"], "archivio"), false);
  assert.equal(artifactListed(["archivio/*"], "archivio-vecchio/x"), false);
  assert.equal(artifactListed(["*"], "qualsiasi/cartella"), true);
  assert.equal(artifactListed(undefined, "progetti/report"), false);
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
    [{ image: "localhost/app:1", command: "x" }, /public image of Docker Hub.*does not pull from localhost$/],
    [{ image: "127.0.0.1/app", command: "x" }, /does not pull from 127\.0\.0\.1$/],
    [{ image: "169.254.169.254/latest/meta-data", command: "x" }, /does not pull from 169\.254\.169\.254$/],
    [{ image: "registry.internal.acme.test/team/app:2", command: "x" }, /does not pull from registry\.internal\.acme\.test$/],
    [{ image: "localhost:5000/app", command: "x" }, /Docker image/],
    [{ image: "node:22-alpine", command: "x", build: "npm ci" }, /takes only image, command, artifacts and embeds.*remove build$/],
    [{ image: "node:22-alpine", command: "x", embeds: "e2jyuVd9GHKM4fxwi6fBXQ5F" }, /embeds is a list/],
    [{ image: "node:22-alpine", command: "x", embeds: ["short"] }, /embeds is a list/],
    [{ image: "node:22-alpine", command: "x", embeds: [3] }, /embeds is a list/],
    [{ image: "node:22-alpine", command: "x", embeds: Array.from({ length: 11 }, (_, i) => `token${String(i).padStart(19, "a")}`) }, /embeds is a list/],
    [{ image: "node:22-alpine", command: "x", artifacts: "progetti/report" }, /artifacts is a list/],
    [{ image: "node:22-alpine", command: "x", artifacts: ["../etc"] }, /artifacts is a list/],
    [{ image: "node:22-alpine", command: "x", artifacts: [3] }, /artifacts is a list/],
    [{ image: "node:22-alpine", command: "x", env: {}, memory: 1024, routes: ["/x"] }, /remove env, memory, routes$/],
  ]) assert.match(parseFunctionSpec(typeof raw === "string" ? raw : JSON.stringify(raw)).error, error, JSON.stringify(raw));
});

test("the Engine's socket serves the docker command of an installed Docker, not another program called docker", () => {
  const dir = mkdtempSync(join(tmpdir(), "cora-engine-"));
  const socket = join(dir, "docker.sock");
  writeFileSync(socket, "");
  const env = { DOCKER_HOST: `unix://${socket}` };
  for (const docker of ["docker", "/usr/bin/docker", "/usr/local/bin/docker", "/bin/docker", "/opt/homebrew/bin/docker"]) assert.equal(engineSocket(docker, env), socket, docker);
  assert.equal(engineSocket(join(dir, "docker"), env), null, "a test's docker is not the Engine's");
  assert.equal(engineSocket("/usr/bin/podman", env), null);
  assert.equal(engineSocket("/usr/bin/docker", { DOCKER_HOST: "tcp://10.0.0.2:2375" }), null);
  assert.equal(engineSocket("/usr/bin/docker", { ...env, DOCKER_CONTEXT: "remote" }), null);
  assert.equal(engineSocket("/usr/bin/docker", { DOCKER_HOST: `unix://${join(dir, "missing.sock")}` }), null);
  rmSync(dir, { recursive: true, force: true });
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

/** Whether a docker command is about one of the folder's function containers (slot a or b). */
const isFunction = (args, folderId) => args.some((arg) => typeof arg === "string" && new RegExp(`^cora-fn-${folderId}-[ab]$`).test(arg));

/** The folder's function containers the fake Docker still has. */
function liveContainers(docker, folderId) {
  return readdirSync(join(docker.dir, "state")).filter((file) => new RegExp(`^cora-fn-${folderId}-[ab]\\.pid$`).test(file));
}

/** Asks /api/v until the version answers, keeping every answer seen on the way. */
async function until(port, headers, version, host = HOST) {
  const seen = [];
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const answer = await hit(port, host, "/api/v", { headers });
    seen.push(answer);
    if (answer.json?.version === version) return { seen, last: answer };
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`version ${version} never answered: ${JSON.stringify(seen.slice(-3).map((answer) => answer.body))}`);
}

/** Until no start is under way and no old container is leaving. */
async function settled(app, folderId) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline && (app.functions.starting.has(folderId) || app.functions.retiring.size)) await new Promise((resolve) => setTimeout(resolve, 20));
}

const coraConfig = (home, docker) => ({ home, host: "127.0.0.1", port: 0, insecureCookies: true,
  adminPassword: "fixture-password", sessionKey: "fixture-session-functions", useResidentSubscriptions: false,
  cloudUrl: "https://usecora.test", cloudKey: keys.publicKey, cloudSpace: "acme",
  discordToken: "", telegramToken: "", ollamaKey: "", orcaKey: "", claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes",
  botTokenFor: () => "", docker: docker.path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
});

async function waitFor(check, what = "the condition") {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${what} did not happen in time`);
}

async function fixture(t, { home = tempHome(), docker = null, keep = false } = {}) {
  if (!docker) {
    docker = fakeFunctionDocker();
    t.after(docker.close);
  }
  const app = startCora(coraConfig(home, docker));
  await app.ready;
  if (!keep) t.after(() => app.stop());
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
  return { app, port, call, agent, owner, put, publish, docker, home };
}

test("a static site with a function.json becomes dynamic on its own link, under the link's access", async (t) => {
  const { app, port, call, put, publish, docker, owner } = await fixture(t);
  const hostAuth = process.env.DOCKER_AUTH_CONFIG;
  process.env.DOCKER_AUTH_CONFIG = JSON.stringify({ auths: { "ghcr.io": { auth: "host-credentials" } } });
  t.after(() => { if (hostAuth === undefined) delete process.env.DOCKER_AUTH_CONFIG; else process.env.DOCKER_AUTH_CONFIG = hostAuth; });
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
  // The new version starts beside the one on air, which answers every request until the new one does.
  const switched = await until(port, door, "2");
  assert.ok(switched.seen.every((answer) => answer.status === 200 && ["1", "2"].includes(answer.json.version)), JSON.stringify(switched.seen.map((answer) => answer.status)));
  assert.equal(switched.last.json.count, 3, "/data survives versions");
  assert.equal(app.functions.backups(folderId).length, 1);
  await app.artifacts.restore(folderId, first.commit.id, owner);
  assert.equal((await until(port, door, "1")).last.json.version, "1");
  await settled(app, folderId);
  assert.equal(liveContainers(docker, folderId).length, 1, "the version before goes once the new one answers");

  // A function that stops starts again at once; one nobody calls is frozen, and thaws on its next request.
  const crashed = await hit(port, HOST, "/api/crash", { headers: door });
  assert.equal(crashed.status, 502);
  assert.equal((await hit(port, HOST, "/api/again", { headers: door })).status, 200);
  app.functions.idleMs = 0;
  await app.functions.reap();
  const frozen = app.functions.live.get(folderId);
  assert.equal(frozen.paused, true, "frozen, not stopped");
  assert.equal((await call(`/api/artifacts/folders/${folderId}/function`)).data.frozen, true);
  app.functions.idleMs = 60000;
  assert.equal((await hit(port, HOST, "/api/back", { headers: docker && door })).status, 200);
  assert.equal(app.functions.live.get(folderId), frozen, "the same container answers once thawed");
  assert.equal(frozen.paused, false);
  assert.ok(docker.calls().some((args) => args[0] === "pause") && docker.calls().some((args) => args[0] === "unpause"));

  // The container is the agent's image and command, and everything in between is Cora's.
  const run = docker.calls().filter((args) => args[0] === "run" && isFunction(args, folderId)).at(-1);
  const line = run.join(" ");
  assert.match(line, new RegExp(`--network container:cora-fn-net-${folderId}`));
  for (const flag of ["--user 1000:1000", "--cap-drop ALL", "--security-opt no-new-privileges", "--read-only", "--pids-limit 256", "--memory 512m", "--memory-swap 512m", "--cpus 1", ":/app:ro", "--log-driver local --log-opt max-size=5m --log-opt max-file=2", "--pull never"]) assert.ok(line.includes(flag), flag);
  // The image is the registry's, by the digest its anonymous pull gave: once for every start of the hour.
  const digest = "sha256:" + createHash("sha256").update("node:22-alpine").digest("hex");
  assert.ok(line.endsWith(`--entrypoint node node@${digest} server.js`), line);
  const pulls = docker.pulls().filter((pull) => pull.image === "node:22-alpine");
  assert.equal(pulls.length, 1, JSON.stringify(docker.pulls()));
  assert.ok(pulls[0].config.endsWith(join("functions", "docker-anonymous")) && pulls[0].content === "{}\n", "pulled without the host's credentials");
  assert.equal(pulls[0].auth, "", "the host's DOCKER_AUTH_CONFIG never reaches the pull");
  assert.ok(run.includes("API_KEY") && !line.includes("sekret-value-123456"), "a secret goes by name, never on the command line");
  assert.ok(docker.calls().some((args) => new RegExp(`^rm -f -v cora-fn-${folderId}-[ab]$`).test(args.join(" "))), "the image's own volumes go with the container");
  // The guard outlives the function's containers: restarts, crashes and new versions reuse it.
  assert.equal(docker.calls().filter((args) => args[0] === "run" && args.includes(`cora-fn-net-${folderId}`)).length, 1);
  assert.ok(docker.calls().filter((args) => args[0] === "run" && isFunction(args, folderId)).length >= 5);
  // Cora's helper image, built once, runs the guard and the copies: never the desktop image.
  assert.equal(docker.calls().filter((args) => args[0] === "build").length, 1);
  assert.equal(readFileSync(join(docker.dir, "state", "helper.Dockerfile"), "utf8"), HELPER_DOCKERFILE);
  for (const args of docker.calls().filter((args) => args[0] === "run" && !isFunction(args, folderId) && args.some((arg) => String(arg).includes(folderId)))) {
    assert.ok(args.includes(HELPER_IMAGE), args.join(" "));
    // The guard's output is kept within limits; the copies stream files, and Docker keeps none of it.
    const logs = args.includes(`cora-fn-net-${folderId}`) ? FUNCTION_LOGS.join(" ") : "--log-driver none";
    assert.ok(args.join(" ").includes(logs), args.join(" "));
  }
  const guard = docker.calls().find((args) => args[0] === "run" && args.includes(`cora-fn-net-${folderId}`)).join(" ");
  assert.match(guard, /-p 127\.0\.0\.1::8080 -p 127\.0\.0\.1::8081/);
  assert.match(guard, /touch \/run\/cora-network-ready\n\(while :; do socat [^\n]+ & *\necho cora-network-ready\nexec sleep infinity/);
  assert.match(guard, /--dports 8080,8081 -j ACCEPT/);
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

test("an agent who may push to the folder binds on its own the vault secrets it may use to the function, also with nobody asking", async (t) => {
  const { app, port, call, put, publish, agent } = await fixture(t);
  put("site/index.html", "<h1>Demo</h1>");
  put("site/server.js", SERVER);
  put("site/function.json", JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"] }));
  put("site/version.txt", "1");
  const folderId = (await publish("sito", { title: "Demo", description: "Prova", kind: "site" })).folder.id;
  const made = await call(`/api/artifacts/folders/${folderId}/shares`, { method: "POST", body: { label: "demo", access: { mode: "password", password: "fixture-door-1" } } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const door = { "x-cora-password": "fixture-door-1" };
  const owner = { kind: "user", id: "ac_owner", name: "Owner" };
  app.vault.put({ name: "API_KEY", value: "sekret-value-123456", agents: [agent.id], by: owner });
  app.vault.put({ name: "OWNER_ONLY", value: "owner-only-value-987654", agents: [], by: owner });
  app.vault.put({ name: "PORT", value: "8080-not-a-secret", agents: [agent.id], by: owner });
  const ctx = { agent, store: app.store, artifacts: app.artifacts, functions: app.functions, vault: app.vault, knowledge: app.knowledge, channelId: "chan-1", requester: { kind: "owner", id: "1", name: "Owner" }, requestAuthorized: true };
  const tool = async (args, more = {}) => (await executeTool({ name: "artifact_function_secrets", args: { folder: "progetti/demo", ...args } }, { ...ctx, ...more })).text;
  const routine = { requester: null, requestAuthorized: false, routine: true };
  const events = () => app.vault.events({}).filter((event) => event.kind.startsWith("secret-") && event.kind.endsWith("bound"));
  assert.equal((await hit(port, HOST, "/api/secret", { headers: door })).json.secret, "");

  // Listing needs no one asking: what is bound, and what this agent could bind (never a secret it may not use, nor Cora's own variables).
  const listed = JSON.parse(await tool({}, { requester: null, requestAuthorized: false }));
  assert.equal(listed.function, "running");
  assert.deepEqual(listed.secrets, []);
  assert.deepEqual(listed.you_may_bind, ["API_KEY"]);

  // Refused, and nothing changes: a secret it may not use, Cora's own variable, a name not in the vault, a name not bound, an agent that may not push.
  assert.match(await tool({ add: ["OWNER_ONLY"] }, routine), /^error: you may not use OWNER_ONLY, so you may not bind it/);
  assert.match(await tool({ add: ["OWNER_ONLY"] }), /^error: you may not use OWNER_ONLY, so you may not bind it/);
  assert.match(await tool({ add: ["PORT"] }), /^error: PORT cannot be a variable of the function/);
  assert.match(await tool({ add: ["HOSTNAME"] }), /^error: HOSTNAME cannot be a variable of the function/, "also with no secret of that name");
  assert.match(await tool({ add: ["MISSING_ONE"] }), /^error: there is no secret MISSING_ONE/);
  assert.match(await tool({ remove: ["API_KEY"] }), /^error: API_KEY is not bound to the function of progetti\/demo/);
  assert.match(await tool({ add: ["API_KEY"], remove: ["API_KEY"] }), /^error: API_KEY is both in add and in remove/);
  const other = app.store.createAgent({ name: "Ada", model: "ollama/test-model", tools: true });
  app.vault.update("API_KEY", { agents: [agent.id, other.id] });
  app.store.writeArtifactFolder({ ...app.store.artifactFolderByPath("progetti/demo"), writers: [agent.id] });
  assert.match(await tool({ add: ["API_KEY"] }, { agent: other }), /^error: a folder's function is used only by the agents who may push to it/);
  assert.deepEqual(app.store.artifactFolder(folderId).functionSecrets || [], []);
  assert.equal((await hit(port, HOST, "/api/secret", { headers: door })).json.secret, "");
  assert.deepEqual(events(), []);

  // Bound on its own, with nobody asking (a routine): the function restarts with the secret as a variable of the same name, and its value never comes back.
  const bound = await tool({ add: ["api_key"] }, routine);
  assert.doesNotMatch(bound, /sekret-value-123456/);
  const answer = JSON.parse(bound);
  assert.deepEqual(answer.bound, ["API_KEY"]);
  assert.deepEqual(answer.secrets, ["API_KEY"]);
  assert.equal(answer.function, "running");
  assert.equal((await hit(port, HOST, "/api/secret", { headers: door })).json.secret, "set");
  const tried = await executeTool({ name: "artifact_function_call", args: { folder: "progetti/demo", path: "/api/secret" } }, ctx);
  assert.equal(JSON.parse(JSON.parse(tried.text).body).secret, "set");
  const logs = (await executeTool({ name: "artifact_function_logs", args: { folder: "progetti/demo" } }, ctx)).text;
  assert.match(logs, /key=\[API_KEY\]/);
  assert.doesNotMatch(logs, /sekret-value-123456/);
  assert.equal(JSON.parse(await tool({ add: ["API_KEY"] })).note, "nothing changed");

  // Who bound it is in the vault's log and in the activity; the owner's own binding from the panel too.
  assert.deepEqual(events().map(({ kind, name, folder, by }) => ({ kind, name, folder, by: by.kind + ":" + by.name })), [{ kind: "secret-bound", name: "API_KEY", folder: "progetti/demo", by: "agent:Nico" }]);
  assert.ok(app.store.recentActivity(50).some((entry) => entry.type === "secret" && entry.agentId === agent.id && /progetti\/demo: API_KEY \(Nico\)/.test(entry.text)));
  const panel = await call(`/api/artifacts/folders/${folderId}/function/secrets`, { method: "PUT", body: { secrets: ["API_KEY", "OWNER_ONLY"] } });
  assert.equal(panel.status, 200, JSON.stringify(panel.data));
  assert.deepEqual(panel.data.secrets, ["API_KEY", "OWNER_ONLY"]);
  assert.equal(events()[0].kind, "secret-bound");
  assert.equal(events()[0].name, "OWNER_ONLY");
  assert.equal(events()[0].by.kind, "user");

  // It unbinds only what it could bind: never a secret it may not use, which the owner bound, also on the owner's word; the function keeps it.
  assert.match(await tool({ remove: ["OWNER_ONLY", "API_KEY"] }, routine), /^error: you may not use OWNER_ONLY, so you may not unbind it either: the folder's owner unbinds it in the panel/);
  assert.match(await tool({ remove: ["OWNER_ONLY"] }), /^error: you may not use OWNER_ONLY, so you may not unbind it either/);
  assert.deepEqual(app.store.artifactFolder(folderId).functionSecrets, ["API_KEY", "OWNER_ONLY"]);
  assert.equal(events()[0].kind + ":" + events()[0].name, "secret-bound:OWNER_ONLY");
  const unbound = JSON.parse(await tool({ remove: ["API_KEY"] }, routine));
  assert.deepEqual(unbound.unbound, ["API_KEY"]);
  assert.deepEqual(unbound.secrets, ["OWNER_ONLY"]);
  assert.equal((await hit(port, HOST, "/api/secret", { headers: door })).json.secret, "", "the function restarted without API_KEY");
  assert.equal(events()[0].kind + ":" + events()[0].name, "secret-unbound:API_KEY");

  // A name gone from the vault is only tidied away; the owner unbinds the rest in the panel.
  app.vault.put({ name: "GONE_KEY", value: "gone-value-555555", agents: [], by: owner });
  assert.equal((await call(`/api/artifacts/folders/${folderId}/function/secrets`, { method: "PUT", body: { secrets: ["OWNER_ONLY", "GONE_KEY"] } })).status, 200);
  app.vault.remove("GONE_KEY", owner);
  assert.deepEqual(JSON.parse(await tool({}, routine)).missing_from_vault, ["GONE_KEY"]);
  assert.deepEqual(JSON.parse(await tool({ remove: ["GONE_KEY"] }, routine)).secrets, ["OWNER_ONLY"]);
  assert.deepEqual((await call(`/api/artifacts/folders/${folderId}/function/secrets`, { method: "PUT", body: { secrets: [] } })).data.secrets, []);
  assert.doesNotMatch(JSON.stringify(app.vault.events({})), /sekret-value-123456|owner-only-value-987654|gone-value-555555/);
});

test("whoever asks, an agent binds at once; a request saved before agents bound on their own still waits for the owner, who approves or rejects it", async (t) => {
  const { app, port, call, put, publish, agent } = await fixture(t);
  put("site/index.html", "<h1>Demo</h1>");
  put("site/server.js", SERVER);
  put("site/function.json", JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"] }));
  const folderId = (await publish("sito", { title: "Demo", description: "Prova", kind: "site" })).folder.id;
  const made = await call(`/api/artifacts/folders/${folderId}/shares`, { method: "POST", body: { label: "demo", access: { mode: "password", password: "fixture-door-1" } } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const door = { "x-cora-password": "fixture-door-1" };
  app.vault.put({ name: "API_KEY", value: "sekret-value-123456", agents: [agent.id], by: { kind: "user", id: "ac_owner", name: "Owner" } });
  const notices = [];
  app.vault.notice = (channelId, text) => { notices.push({ channelId, text }); };
  const ctx = { agent, store: app.store, artifacts: app.artifacts, functions: app.functions, vault: app.vault, knowledge: app.knowledge, channelId: "chan-1", requester: { kind: "authorized", id: "2", name: "Sara" }, requestAuthorized: true };
  const tool = async (args, more = {}) => (await executeTool({ name: "artifact_function_secrets", args: { folder: "progetti/demo", ...args } }, { ...ctx, ...more })).text;
  const secret = async () => (await hit(port, HOST, "/api/secret", { headers: door })).json.secret;
  const kinds = () => app.vault.events({}).filter((event) => event.kind.startsWith("secret-b") || event.kind.startsWith("secret-unb")).map((event) => event.kind);
  const waiting = () => app.store.artifactFolder(folderId).functionSecretProposals || [];

  // Asked by someone who is not the owner: bound at once, nothing waits, and the activity says for whom.
  const asked = JSON.parse(await tool({ add: ["API_KEY"] }));
  assert.deepEqual(asked.bound, ["API_KEY"]);
  assert.deepEqual(asked.secrets, ["API_KEY"]);
  assert.equal(asked.waiting_for_owner, undefined);
  assert.doesNotMatch(asked.note, /REQUESTED/);
  assert.equal(await secret(), "set");
  assert.deepEqual(waiting(), []);
  assert.deepEqual((await call(`/api/artifacts/folders/${folderId}/function`)).data.proposals, []);
  assert.ok(app.store.recentActivity(50).some((entry) => entry.type === "secret" && /progetti\/demo: API_KEY \(Nico per Sara\)/.test(entry.text)));
  const boundBy = app.vault.events({})[0];
  assert.deepEqual([boundBy.kind, boundBy.by.kind, boundBy.by.name, boundBy.folder], ["secret-bound", "agent", "Nico", "progetti/demo"]);
  assert.deepEqual(JSON.parse(await tool({ remove: ["API_KEY"] })).secrets, []);
  assert.equal(await secret(), "");
  assert.deepEqual(kinds(), ["secret-unbound", "secret-bound"]);

  // A request saved by an earlier version, when an agent asked for someone who was not the owner, still waits for the owner.
  const saved = () => app.store.writeArtifactFolder({ ...app.store.artifactFolder(folderId), functionSecretProposals: [{ name: "API_KEY", by: { kind: "agent", id: agent.id, name: "Nico" }, for: "Sara", channelId: "chan-1", at: Date.now() }] });
  saved();
  assert.deepEqual(JSON.parse(await tool({}, { requester: null })).waiting_for_owner, ["API_KEY"]);
  const listed = await call(`/api/artifacts/folders/${folderId}/function`);
  assert.deepEqual(listed.data.proposals.map(({ name, by, for: asker }) => ({ name, by, for: asker })), [{ name: "API_KEY", by: "Nico", for: "Sara" }]);
  assert.doesNotMatch(JSON.stringify(app.store.artifactFolder(folderId)) + JSON.stringify(listed.data), /sekret-value-123456/);

  // A reviewer of the folder sees the request but neither approves nor rejects it: only the owner does.
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await call("/api/access", { method: "PUT", body: { domains: ["example.test"] } })).status, 200);
  const entered = await fetch(`${base}/auth/cloud?${new URLSearchParams({ pass: signPass(keys.privateKey, { aud: "acme.usecora.test", sub: "ac_rita", role: "member", name: "Rita", email: "rita@example.test", emailVerified: true }) })}`, { redirect: "manual" });
  const ritaCookie = entered.headers.get("set-cookie").split(";")[0];
  const rita = app.store.panelUsers().find((user) => user.email === "rita@example.test");
  app.store.writeArtifactFolder({ ...app.store.artifactFolder(folderId), reviewers: [rita.id] });
  const asRita = async (path, method = "GET") => {
    const response = await fetch(`${base}${path}`, { method, headers: { Cookie: ritaCookie, "X-Cora": "1", "Content-Type": "application/json" } });
    return { status: response.status, data: await response.json() };
  };
  assert.deepEqual((await asRita(`/api/artifacts/folders/${folderId}/function`)).data.proposals.map((item) => item.name), ["API_KEY"]);
  assert.equal((await asRita(`/api/artifacts/folders/${folderId}/function/proposals/API_KEY/approve`, "POST")).status, 403);
  assert.equal((await asRita(`/api/artifacts/folders/${folderId}/function/proposals/API_KEY`, "DELETE")).status, 403);
  assert.deepEqual(app.store.artifactFolder(folderId).functionSecrets || [], []);

  // Rejected: it stays unbound, the request is gone and cannot be approved any more.
  const rejected = await call(`/api/artifacts/folders/${folderId}/function/proposals/API_KEY`, { method: "DELETE" });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.data));
  assert.deepEqual(rejected.data.proposals, []);
  assert.deepEqual(rejected.data.secrets, []);
  assert.equal(await secret(), "");
  assert.equal((await call(`/api/artifacts/folders/${folderId}/function/proposals/API_KEY/approve`, { method: "POST" })).status, 404);
  assert.deepEqual(kinds(), ["secret-bind-rejected", "secret-unbound", "secret-bound"]);

  // Saved again. The approval checks the agent's rights again: an agent that may no longer use the secret, or push to the folder, gets nothing.
  saved();
  const approve = () => call(`/api/artifacts/folders/${folderId}/function/proposals/API_KEY/approve`, { method: "POST" });
  app.vault.update("API_KEY", { agents: [] });
  const lostSecret = await approve();
  assert.equal(lostSecret.status, 409, JSON.stringify(lostSecret.data));
  assert.match(lostSecret.data.error, /Nico non può più usare API_KEY/);
  app.vault.update("API_KEY", { agents: [agent.id] });
  const writers = app.store.artifactFolder(folderId).writers;
  app.store.writeArtifactFolder({ ...app.store.artifactFolder(folderId), writers: ["ag_someone_else"] });
  const lostFolder = await approve();
  assert.equal(lostFolder.status, 409, JSON.stringify(lostFolder.data));
  assert.match(lostFolder.data.error, /Nico non può più caricare in progetti\/demo/);
  app.store.writeArtifactFolder({ ...app.store.artifactFolder(folderId), writers });
  assert.deepEqual(app.store.artifactFolder(folderId).functionSecrets || [], []);
  assert.equal(await secret(), "");

  // Approved: the function restarts with it, the agent's chat hears it, the log says who approved it and who asked.
  const approved = await approve();
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.deepEqual(approved.data.secrets, ["API_KEY"]);
  assert.deepEqual(approved.data.proposals, []);
  assert.equal(await secret(), "set");
  assert.deepEqual(notices.map((item) => item.channelId), ["chan-1"]);
  assert.match(notices[0].text, /API_KEY/);
  assert.doesNotMatch(notices[0].text, /sekret-value-123456/);
  assert.deepEqual(kinds(), ["secret-bind-approved", "secret-bind-rejected", "secret-unbound", "secret-bound"]);
  const decided = app.vault.events({})[0];
  assert.deepEqual([decided.by.kind, decided.agent, decided.for, decided.folder], ["user", "Nico", "Sara", "progetti/demo"]);

  // The agent binding a name that waits answers that request too.
  assert.deepEqual(JSON.parse(await tool({ remove: ["API_KEY"] })).secrets, []);
  saved();
  const answered = JSON.parse(await tool({ add: ["API_KEY"] }, { requester: null, requestAuthorized: false, routine: true }));
  assert.deepEqual(answered.secrets, ["API_KEY"]);
  assert.equal(answered.waiting_for_owner, undefined);
  assert.deepEqual(waiting(), []);
  assert.equal(await secret(), "set");
  assert.doesNotMatch(JSON.stringify(app.vault.events({})), /sekret-value-123456/);
});

test("in a space with more owners an agent binds to a function only the secrets of the folder's owner, whoever asks", async (t) => {
  const f = await knowledgeWorld();
  t.after(f.close);
  const { app, alice, bob } = f;
  const vega = app.store.createAgent({ name: "Vega", model: "ollama/test-model", tools: true, brainOwnerId: alice.user.id });
  const folder = app.artifacts.createFolder({ path: "clienti/bob/api", kind: "site", writers: [vega.id], createdBy: { kind: "user", id: bob.user.id, name: "bob" } });
  app.vault.put({ name: "ALICE_KEY", value: "alice-value-111111", agents: [vega.id], by: { kind: "user", id: alice.user.id, name: "alice" } });
  app.vault.put({ name: "BOB_KEY", value: "bob-value-222222", agents: [vega.id], by: { kind: "user", id: bob.user.id, name: "bob" } });
  app.vault.put({ name: "BOB_ALL", value: "bob-all-value-333333", agents: ["*"], by: { kind: "user", id: bob.user.id, name: "bob" } });
  const ctx = { agent: vega, store: app.store, artifacts: app.artifacts, functions: app.functions, vault: app.vault, knowledge: app.knowledge, channelId: "chan-1", requester: { kind: "owner", id: bob.user.id, name: "bob" }, requestAuthorized: true };
  const tool = async (args, more = {}) => (await executeTool({ name: "artifact_function_secrets", args: { folder: "clienti/bob/api", ...args } }, { ...ctx, ...more })).text;
  const routine = { requester: null, requestAuthorized: false, routine: true };
  const bound = () => app.store.artifactFolder(folder.id).functionSecrets || [];
  const alicePanel = { requester: { kind: "owner", id: alice.user.id, name: "alice" } };

  const listed = JSON.parse(await tool({}));
  assert.deepEqual(listed.you_may_bind, ["BOB_KEY"], "neither another owner's secret nor one the owner left to every agent of theirs");
  assert.match(listed.function, /^none yet/);
  assert.match(await tool({ add: ["ALICE_KEY"] }), /^error: ALICE_KEY is not a secret of the owner of clienti\/bob\/api/);
  assert.match(await tool({ add: ["ALICE_KEY"] }, routine), /^error: ALICE_KEY is not a secret of the owner of clienti\/bob\/api/, "not on its own either");
  assert.match(await tool({ add: ["BOB_ALL"] }), /^error: you may not use BOB_ALL/);
  assert.match(await tool({ add: ["BOB_KEY"] }, alicePanel), /^error:/, "a person without access to the folder cannot have it changed");
  assert.deepEqual(bound(), []);

  // With access, another owner of the space asking changes nothing: the folder owner's secret is bound at once, from the panel or a chat.
  app.store.writeArtifactFolder({ ...app.store.artifactFolder(folder.id), reviewers: [alice.user.id] });
  const fromPanel = JSON.parse(await tool({ add: ["BOB_KEY"] }, alicePanel));
  assert.deepEqual(fromPanel.secrets, ["BOB_KEY"]);
  assert.equal(fromPanel.waiting_for_owner, undefined);
  assert.match(fromPanel.function, /^none yet/, "a folder without a function keeps them for when it has one");
  assert.deepEqual(bound(), ["BOB_KEY"]);
  assert.deepEqual(app.store.artifactFolder(folder.id).functionSecretProposals || [], []);
  assert.deepEqual(JSON.parse(await tool({ remove: ["BOB_KEY"] }, routine)).secrets, []);
  const fromChat = JSON.parse(await tool({ add: ["BOB_KEY"] }, { channelId: "1234567890", requester: { kind: "owner", id: "555000111", name: "alice" } }));
  assert.deepEqual(fromChat.secrets, ["BOB_KEY"]);
  assert.equal(fromChat.waiting_for_owner, undefined);
  assert.deepEqual(JSON.parse(await tool({ remove: ["BOB_KEY"] })).secrets, []);
  assert.deepEqual(JSON.parse(await tool({ add: ["BOB_KEY"] }, routine)).secrets, ["BOB_KEY"], "and with nobody asking");

  // Unbinding has the same limits: another owner's secret an older Cora bound, or one of the folder's owner the agent may not use, stays.
  app.vault.put({ name: "BOB_PRIVATE", value: "bob-private-value-444444", agents: [], by: { kind: "user", id: bob.user.id, name: "bob" } });
  await app.functions.bindSecrets(app.store.artifactFolder(folder.id), ["BOB_KEY", "BOB_PRIVATE", "ALICE_KEY"], { kind: "user", id: bob.user.id, name: "bob" });
  assert.match(await tool({ remove: ["ALICE_KEY"] }, routine), /^error: ALICE_KEY is not a secret of the owner of clienti\/bob\/api: the folder's owner unbinds it in the panel/);
  assert.match(await tool({ remove: ["BOB_PRIVATE"] }), /^error: you may not use BOB_PRIVATE, so you may not unbind it either/);
  assert.deepEqual(bound(), ["BOB_KEY", "BOB_PRIVATE", "ALICE_KEY"]);
  assert.deepEqual(JSON.parse(await tool({ remove: ["BOB_KEY"] }, routine)).secrets, ["BOB_PRIVATE", "ALICE_KEY"]);

  // A folder whose owner is unknown gets no secret, not even one whose owner is unknown too.
  const orphan = app.artifacts.createFolder({ path: "clienti/orfana/api", kind: "site", writers: [vega.id], createdBy: { kind: "user", id: bob.user.id, name: "bob" } });
  app.store.writeArtifactFolder({ ...app.store.artifactFolder(orphan.id), ownerId: "", createdBy: { kind: "agent", id: "ag_gone", name: "Gone" } });
  app.vault.put({ name: "ORPHAN_KEY", value: "orphan-value-666666", agents: [vega.id], by: { kind: "agent", id: "ag_gone", name: "Gone" } });
  assert.equal(app.artifacts.folderOwner(app.store.artifactFolder(orphan.id)), "");
  assert.equal(app.vault.recordOwner(app.store.vaultSecret("ORPHAN_KEY")), "");
  const orphanTool = async (args) => (await executeTool({ name: "artifact_function_secrets", args: { folder: "clienti/orfana/api", ...args } }, { ...ctx, ...routine })).text;
  assert.deepEqual(JSON.parse(await orphanTool({})).you_may_bind, []);
  assert.match(await orphanTool({ add: ["ORPHAN_KEY"] }), /^error: ORPHAN_KEY is not a secret of the owner of clienti\/orfana\/api/);
  assert.deepEqual(app.store.artifactFolder(orphan.id).functionSecrets || [], []);
});

test("an agent changes a function's secrets in its routines and for a request it may act on, never on an email's or an unauthorized person's word", async (t) => {
  const { app, agent, owner } = await fixture(t);
  const folder = app.artifacts.createFolder({ path: "progetti/chiavi", kind: "site", writers: [agent.id], createdBy: { kind: "user", id: owner.id, name: "Owner" } });
  app.vault.put({ name: "API_KEY", value: "sekret-value-123456", agents: [agent.id], by: { kind: "user", id: owner.id, name: "Owner" } });
  const ctx = { agent, store: app.store, artifacts: app.artifacts, functions: app.functions, vault: app.vault, knowledge: app.knowledge, channelId: "chan-1" };
  const tool = async (args, turn) => (await executeTool({ name: "artifact_function_secrets", args: { folder: "progetti/chiavi", ...args } }, { ...ctx, ...turn })).text;
  const bound = () => app.store.artifactFolder(folder.id).functionSecrets || [];
  const changes = () => app.vault.events({}).filter((event) => ["secret-bound", "secret-unbound"].includes(event.kind)).length;
  // The turns as the brain makes them: an email in the agent's mailbox, a message from someone it does not work for, its routine, a request it may act on.
  const email = { requester: null, requestAuthorized: false, mailAuthorized: false, routine: false, emailInvocation: { id: "mail-1", mailbox: "nico@example.test" } };
  const stranger = { requester: null, requestAuthorized: false, mailAuthorized: false, routine: false, emailInvocation: null };
  const routine = { requester: null, requestAuthorized: false, mailAuthorized: true, routine: true, emailInvocation: null };
  const asked = { requester: { kind: "authorized", id: "2", name: "Sara" }, requestAuthorized: true, mailAuthorized: true, routine: false, emailInvocation: null };
  const refused = /^error: a function's secrets change only in your routines and reminders or for a request you may act on, never on an email's or an unauthorized person's word/;

  // Listing changes nothing, so every turn has it.
  for (const turn of [email, stranger]) assert.deepEqual(JSON.parse(await tool({}, turn)).you_may_bind, ["API_KEY"]);

  // An email, a stranger, an email in any turn: refused, nothing bound, nothing in the vault's log.
  assert.match(await tool({ add: ["API_KEY"] }, email), refused);
  assert.match(await tool({ add: ["API_KEY"] }, stranger), refused);
  assert.match(await tool({ add: ["API_KEY"] }, { ...asked, emailInvocation: email.emailInvocation }), refused);
  assert.deepEqual(bound(), []);
  assert.equal(changes(), 0);

  // Its routine binds on its own; an email or a stranger does not take the key away; a request it may act on does.
  assert.deepEqual(JSON.parse(await tool({ add: ["API_KEY"] }, routine)).secrets, ["API_KEY"]);
  assert.match(await tool({ remove: ["API_KEY"] }, email), refused);
  assert.match(await tool({ remove: ["API_KEY"] }, stranger), refused);
  assert.deepEqual(bound(), ["API_KEY"]);
  assert.deepEqual(JSON.parse(await tool({ remove: ["API_KEY"] }, asked)).secrets, []);
  assert.equal(changes(), 2);
});

test("from the panel's chat a member has an agent change a function's secrets only as the folder's owner or reviewer, as in the panel", async (t) => {
  const { app, port, call, agent, owner } = await fixture(t);
  const folder = app.artifacts.createFolder({ path: "progetti/chiavi", kind: "site", writers: [agent.id], createdBy: { kind: "user", id: owner.id, name: "Owner" } });
  app.vault.put({ name: "API_KEY", value: "sekret-value-123456", agents: [agent.id], by: { kind: "user", id: owner.id, name: "Owner" } });
  assert.equal((await call("/api/access", { method: "PUT", body: { domains: ["example.test"] } })).status, 200);
  await fetch(`http://127.0.0.1:${port}/auth/cloud?${new URLSearchParams({ pass: signPass(keys.privateKey, { aud: "acme.usecora.test", sub: "ac_rita", role: "member", name: "Rita", email: "rita@example.test", emailVerified: true }) })}`, { redirect: "manual" });
  const rita = app.store.panelUsers().find((user) => user.email === "rita@example.test");
  const ctx = { agent, store: app.store, artifacts: app.artifacts, functions: app.functions, vault: app.vault, knowledge: app.knowledge, channelId: `web-${agent.id}` };
  const tool = async (args, turn) => (await executeTool({ name: "artifact_function_secrets", args: { folder: "progetti/chiavi", ...args } }, { ...ctx, ...turn })).text;
  const access = (level, reviewers = []) => app.store.writeArtifactFolder({ ...app.store.artifactFolder(folder.id), memberAccess: { default: "none", users: { [rita.id]: level } }, reviewers });
  const bound = () => app.store.artifactFolder(folder.id).functionSecrets || [];
  const asRita = { requester: { kind: "authorized", id: rita.id, name: "Rita" }, requestAuthorized: true, artifactUserId: rita.id };
  const asOwner = { requester: { kind: "owner", id: owner.id, name: "Owner" }, requestAuthorized: true, artifactUserId: owner.id };
  const notHers = /^error: cambiano una cartella o i suoi link solo il proprietario e i revisori/;

  // Rita reads the folder: she sees what is bound, and has nothing bound or unbound, also when she may upload to it.
  access("read");
  assert.equal(app.artifacts.memberPermission(app.store.artifactFolder(folder.id), rita), "read");
  assert.deepEqual(JSON.parse(await tool({}, asRita)).secrets, []);
  assert.match(await tool({ add: ["API_KEY"] }, asRita), notHers);
  access("write");
  assert.match(await tool({ add: ["API_KEY"] }, asRita), notHers);
  assert.deepEqual(bound(), []);
  assert.deepEqual(JSON.parse(await tool({ add: ["API_KEY"] }, asOwner)).secrets, ["API_KEY"]);
  access("read");
  assert.match(await tool({ remove: ["API_KEY"] }, asRita), notHers);
  assert.deepEqual(bound(), ["API_KEY"]);

  // As a reviewer of the folder she has them changed at once, as the owner.
  access("read", [rita.id]);
  assert.deepEqual(JSON.parse(await tool({ remove: ["API_KEY"] }, asRita)).secrets, []);
  assert.deepEqual(JSON.parse(await tool({ add: ["API_KEY"] }, asRita)).secrets, ["API_KEY"]);
});

/** A program that prints the API_KEY it starts with, keeps it in its data and gives it back; armed, it stops at start telling what it kept. */
const KEEPER = `const http = require("node:http");
const fs = require("node:fs");
const kept = (process.env.CORA_TEST_DATA || "/data") + "/kept";
const old = fs.existsSync(kept) ? fs.readFileSync(kept, "utf8") : "";
console.log("start key=" + (process.env.API_KEY || "none") + " kept=" + (old || "none"));
if (old && fs.existsSync(kept + ".armed")) process.exit(3);
http.createServer((req, res) => {
  if (req.url === "/api/keep") fs.writeFileSync(kept, process.env.API_KEY || "");
  if (req.url === "/api/arm") fs.writeFileSync(kept + ".armed", "1");
  const now = fs.existsSync(kept) ? fs.readFileSync(kept, "utf8") : "none";
  res.writeHead(200, { "content-type": req.url === "/api/type" ? "text/plain; kept=" + now : "text/plain" });
  res.end("kept=" + now);
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

test("what a function printed or kept with a secret stays masked once the secret is unbound, also when an older Cora bound it", async (t) => {
  const { app, port, call, put, publish, agent } = await fixture(t);
  put("site/index.html", "<h1>Demo</h1>");
  put("site/server.js", KEEPER);
  put("site/function.json", JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"] }));
  const folderId = (await publish("sito", { title: "Demo", description: "Prova", kind: "site" })).folder.id;
  const made = await call(`/api/artifacts/folders/${folderId}/shares`, { method: "POST", body: { label: "demo", access: { mode: "password", password: "fixture-door-1" } } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const door = { "x-cora-password": "fixture-door-1" };
  app.vault.put({ name: "API_KEY", value: "sekret-value-123456", agents: [agent.id], by: { kind: "user", id: "ac_owner", name: "Owner" } });
  const ctx = { agent, store: app.store, artifacts: app.artifacts, functions: app.functions, vault: app.vault, knowledge: app.knowledge, channelId: "chan-1", requester: null };
  const tool = async (name, args = {}) => (await executeTool({ name, args: { folder: "progetti/demo", ...args } }, ctx)).text;
  const fn = async (path) => JSON.parse(await tool("artifact_function_call", { path })).body;
  const type = async () => JSON.parse(await tool("artifact_function_call", { path: "/api/type" })).headers["content-type"];
  const logs = () => tool("artifact_function_logs");
  const status = async () => JSON.stringify((await call(`/api/artifacts/folders/${folderId}/function`)).data);
  const saved = () => readFileSync(join(app.functions.folderDir(folderId), "output.log"), "utf8");
  const requestLog = () => readFileSync(join(app.functions.folderDir(folderId), "requests.jsonl"), "utf8");
  const retired = () => Promise.all([...app.functions.retiring.values()]);
  const bind = async (secrets) => (await call(`/api/artifacts/folders/${folderId}/function/secrets`, { method: "PUT", body: { secrets } })).data.secrets;

  // Bound, the program prints its key and keeps it in its data; what it answers hides it, its content type too.
  assert.deepEqual(await bind(["API_KEY"]), ["API_KEY"]);
  assert.equal(await fn("/api/keep"), "kept=[API_KEY]");
  assert.equal(await type(), "text/plain; kept=[API_KEY]");

  // Unbound, it runs without it: what it printed, kept on disk and gives back still hides the value, to the agent and to the panel.
  assert.deepEqual(await bind([]), []);
  await retired();
  assert.equal(await fn("/api/kept"), "kept=[API_KEY]");
  assert.match(saved(), /start key=\[API_KEY\] kept=none/);
  const after = await logs();
  assert.match(after, /start key=\[API_KEY\] kept=none/);
  assert.match(after, /start key=none kept=\[API_KEY\]/);
  assert.doesNotMatch(saved() + after + await status(), /sekret-value-123456/);
  assert.deepEqual(app.store.artifactFolder(folderId).functionSecretsSeen, ["API_KEY"]);
  assert.equal(await type(), "text/plain; kept=[API_KEY]");

  // A visitor's request carrying the value, as a page of the function could make it: the request log keeps it masked, on disk and in what Cora shows.
  assert.equal((await hit(port, HOST, "/api/kept/sekret-value-123456", { headers: door })).status, 200);
  assert.match(await logs(), /"path":"\/api\/kept\/\[API_KEY\]"/);
  assert.doesNotMatch(requestLog() + await logs() + await status(), /sekret-value-123456/);

  // A start that fails telling the value: its error hides it too.
  assert.equal(await fn("/api/arm"), "kept=[API_KEY]");
  const failed = (await call(`/api/artifacts/folders/${folderId}/function/restart`, { method: "POST" })).data;
  assert.match(failed.error, /stopped while starting \(exit 3\)[^]*kept=\[API_KEY\]/);
  assert.match(await tool("artifact_function_call", { path: "/api/kept" }), /kept=\[API_KEY\]/);
  assert.doesNotMatch(JSON.stringify(failed) + saved() + await logs() + await tool("artifact_function_call", { path: "/api/kept" }), /sekret-value-123456/);
  // The visitor's request that finds it failing: what it leaves in the log, and the error it gets, hide the value too.
  const refused = await hit(port, HOST, "/api/again/sekret-value-123456", { headers: door });
  assert.ok(refused.status >= 500, `${refused.status} ${refused.body}`);
  assert.match(await logs(), /"path":"\/api\/again\/\[API_KEY\]"/);
  assert.doesNotMatch(refused.body + requestLog() + await logs() + await status(), /sekret-value-123456/);

  // A folder whose secrets an older Cora bound, and whose output and requests it saved as they came: the vault's log names them,
  // however many lines about other secrets came after.
  const { functionSecretsSeen, ...older } = app.store.artifactFolder(folderId);
  app.store.writeArtifactFolder(older);
  for (let index = 0; index < 1005; index += 1) app.vault.event("secret-imported", { name: "OTHER_KEY", agent: "Nico" });
  app.functions.logged?.clear();
  writeFileSync(join(app.functions.folderDir(folderId), "output.log"), "2026-12-01T00:00:00.000000000Z older key=sekret-value-123456\n", { mode: 0o600 });
  writeFileSync(join(app.functions.folderDir(folderId), "requests.jsonl"), `${JSON.stringify({ at: Date.now(), method: "GET", path: "/api/older/sekret-value-123456", status: 502, ms: 3, who: "password", error: "older error sekret-value-123456" })}\n`, { mode: 0o600 });
  app.functions.requestLogs.delete(folderId);
  const legacy = await logs();
  assert.match(legacy, /older key=\[API_KEY\]/);
  assert.match(legacy, /"path":"\/api\/older\/\[API_KEY\]"/);
  assert.match(legacy, /"error":"older error \[API_KEY\]"/);
  assert.doesNotMatch(legacy + await status(), /sekret-value-123456/);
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

test("a published function is on air before any request, and Cora starting again takes it back as Docker kept it", async (t) => {
  const docker = fakeFunctionDocker();
  t.after(docker.close);
  const home = tempHome();
  const first = await fixture(t, { home, docker, keep: true });
  first.put("site/index.html", "<h1>Demo</h1>");
  first.put("site/server.js", SERVER);
  first.put("site/function.json", JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"] }));
  first.put("site/version.txt", "A");
  const { folder } = await first.publish("sito", { title: "Demo", description: "Prova", kind: "site" });
  const made = await first.call(`/api/artifacts/folders/${folder.id}/shares`, { method: "POST", body: { label: "demo", access: { mode: "password", password: "fixture-door-1" } } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  await waitFor(() => first.app.functions.live.has(folder.id), "the start at publication");
  const runs = () => docker.calls().filter((args) => args[0] === "run" && isFunction(args, folder.id)).length;
  assert.equal(runs(), 1, "started once, when it was published");
  const door = { "x-cora-password": "fixture-door-1" };
  assert.equal((await hit(first.port, HOST, "/api/v", { headers: door })).json.version, "A");
  await first.app.stop();
  assert.equal(liveContainers(docker, folder.id).length, 1, "while Cora is away the function keeps running");

  const second = startCora(coraConfig(home, docker));
  await second.ready;
  t.after(() => second.stop());
  await waitFor(() => second.functions.live.has(folder.id), "taking it back");
  const port = second.server.address().port;
  const again = await hit(port, HOST, "/api/v", { headers: door });
  assert.equal(again.status, 200, again.body);
  assert.equal(again.json.version, "A");
  assert.equal(runs(), 1, "taken back as it was: no new container");
  assert.ok(second.functions.apis.has(folder.id), "its door to the artifacts is open again");
  assert.equal((await second.functions.status(second.store.artifactFolder(folder.id))).state, "running");
});

test("an image the registry gives only with a login never runs, nor one it gives without a digest", async (t) => {
  const { app, put, publish, docker } = await fixture(t);
  put("site/index.html", "<h1>Demo</h1>");
  put("site/server.js", SERVER);
  put("site/function.json", JSON.stringify({ image: "ghcr.io/acme/private-api:1", command: ["node", "server.js"] }));
  const { folder } = await publish("sito", { title: "Demo", description: "Prova", kind: "site" });
  const status = () => app.functions.status(app.store.artifactFolder(folder.id));
  await waitFor(async () => (await status()).state === "error", "the refusal of the private image");
  assert.match((await status()).error, /^could not pull the image ghcr\.io\/acme\/private-api:1 from its public registry: Error response from daemon: pull access denied/);
  assert.deepEqual(docker.pulls().map((pull) => [pull.image, pull.content]), [["ghcr.io/acme/private-api:1", "{}\n"]], "asked once, without credentials");
  put("site/function.json", JSON.stringify({ image: "acme/nodigest:1", command: ["node", "server.js"] }));
  await publish("senza digest");
  await waitFor(async () => /acme\/nodigest/.test((await status()).error), "the refusal of the image without a digest");
  assert.equal((await status()).error, "could not pin the image acme/nodigest:1 to its digest");
  assert.equal(docker.calls().filter((args) => args[0] === "run" && isFunction(args, folder.id)).length, 0, "no container for either");
  put("site/function.json", JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"] }));
  await publish("pubblica");
  await waitFor(() => app.functions.live.has(folder.id), "the public image on air");
  assert.equal((await status()).state, "running");
});

/** One request to a function's door to the artifacts, as its program makes it through the guard. */
function door(app, folderId, method, path, body) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath: join(app.functions.apis.get(folderId).dir, "s.sock"), path, method }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: response.statusCode, body: text, json });
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}

test("a function reads and writes the artifacts its function.json names, with the rights of who uploaded it and no token", async (t) => {
  const { app, put, publish, agent, owner, docker } = await fixture(t);
  const other = app.store.createAgent({ name: "Ada", model: "ollama/test-model", tools: true });
  const folderWith = async (path, files, { policy = "review", writers = ["*"] } = {}) => {
    for (const [name, text] of Object.entries(files)) put(`${path}/${name}`, text);
    const pushed = await app.artifacts.push({ agent, folder: path, path: `/home/agent/work/${path}`, message: "dati", requester: { kind: "owner", id: "1", name: "Owner" }, create: { title: path, description: "dati di prova", kind: "files" } });
    await app.artifacts.review(pushed.commit.id, { decision: "approve", user: owner });
    app.store.writeArtifactFolder({ ...app.store.artifactFolderByPath(path), policy, writers: writers.map((name) => (name === "*" ? "*" : app.store.agents().find((item) => item.name === name).id)) });
    return app.store.artifactFolderByPath(path);
  };
  await folderWith("progetti/report", { "dati.csv": "a,b\n1,2\n" }, { policy: "direct" });
  await folderWith("progetti/bozze", { "nota.txt": "bozza" });
  await folderWith("archivio/2025", { "anno.txt": "2025" }, { policy: "direct" });
  await folderWith("archivio/riservato", { "ada.txt": "solo Ada" }, { policy: "direct", writers: ["Ada"] });
  await folderWith("altro/fuori", { "x.txt": "fuori" }, { policy: "direct" });
  void other;

  put("site/index.html", "<h1>Demo</h1>");
  put("site/server.js", SERVER);
  put("site/function.json", JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"], artifacts: ["progetti/report", "progetti/bozze", "archivio/*", "progetti/mancante", "vuoto/*"] }));
  const { folder } = await publish("sito", { title: "Demo", description: "Prova", kind: "site" });
  await waitFor(() => app.functions.live.has(folder.id), "the start at publication");
  const live = app.functions.live.get(folder.id);
  const run = docker.calls().filter((args) => args[0] === "run" && isFunction(args, folder.id)).at(-1);
  assert.ok(run.includes("CORA_API=http://127.0.0.1:4400"), "the program finds Cora on its own loopback");
  assert.ok(!run.join(" ").match(/TOKEN/i), "no token to manage");
  const guard = docker.calls().find((args) => args[0] === "run" && args.includes(`cora-fn-net-${folder.id}`)).join(" ");
  assert.match(guard, /socat TCP-LISTEN:4400,bind=127\.0\.0\.1,reuseaddr,fork UNIX-CONNECT:\/cora-api\/s\.sock/);
  assert.match(guard, /:\/cora-api:ro/);

  // What it reaches, and what it may do there: Nico uploaded it, so it has Nico's rights.
  const listed = await door(app, folder.id, "GET", "/folders");
  assert.equal(listed.status, 200, listed.body);
  const reach = Object.fromEntries(listed.json.folders.map((item) => [item.path, item]));
  assert.deepEqual(Object.keys(reach).sort(), ["archivio/2025", "archivio/riservato", "progetti/bozze", "progetti/demo", "progetti/mancante", "progetti/report", "vuoto/*"]);
  for (const path of ["progetti/mancante", "vuoto/*"]) {
    assert.deepEqual([reach[path].read, reach[path].write, reach[path].reason], [false, false, "missing"], `${path}: a name or a level that reaches no folder says so, rather than being left out`);
  }
  assert.deepEqual((await app.functions.status(app.store.artifactFolder(folder.id))).artifacts.filter((item) => item.reason === "missing").map((item) => item.path), ["progetti/mancante", "vuoto/*"], "the panel's Artefatti shows them too");
  assert.equal(reach["progetti/report"].write, true);
  assert.equal(reach["progetti/bozze"].write, false);
  assert.match(reach["progetti/bozze"].why, /does not publish at once/);
  assert.equal(reach["archivio/riservato"].read, true);
  assert.equal(reach["archivio/riservato"].write, false);
  assert.match(reach["archivio/riservato"].why, /Nico may not write here/);
  assert.equal(reach["progetti/demo"].self, true);

  // Reading: the published version of a listed folder, and its own.
  const files = await door(app, folder.id, "GET", "/files?folder=progetti/report");
  assert.deepEqual(files.json.files.map((file) => file.path), ["dati.csv"]);
  assert.equal((await door(app, folder.id, "GET", "/file?folder=progetti/report&path=dati.csv")).body, "a,b\n1,2\n");
  assert.equal((await door(app, folder.id, "GET", "/file?path=index.html")).body, "<h1>Demo</h1>");
  assert.equal((await door(app, folder.id, "GET", "/file?folder=archivio/2025&path=anno.txt")).body, "2025");
  const outside = await door(app, folder.id, "GET", "/files?folder=altro/fuori");
  assert.equal(outside.status, 403);
  assert.match(outside.json.error, /not among the artifacts of this function/);

  // Writing: published at once, by the function, where Nico may write and the folder publishes at once.
  const wrote = await door(app, folder.id, "PUT", "/file?folder=progetti/report&path=uscita/oggi.txt", "fatto");
  assert.equal(wrote.status, 201, wrote.body);
  const report = app.store.artifactFolderByPath("progetti/report");
  const commit = app.store.artifactCommit(report.head);
  assert.equal(commit.status, "published");
  assert.deepEqual(commit.author, { kind: "function", id: folder.id, name: "funzione di progetti/demo" });
  assert.equal((await door(app, folder.id, "GET", "/file?folder=progetti/report&path=uscita/oggi.txt")).body, "fatto");
  assert.equal((await door(app, folder.id, "PUT", "/file?folder=progetti/report&path=uscita/oggi.txt", "fatto")).json.unchanged, true);
  for (const [path, reason] of [["progetti/bozze", /does not publish at once/], ["archivio/riservato", /Nico may not write here/]]) {
    const refused = await door(app, folder.id, "PUT", `/file?folder=${path}&path=x.txt`, "x");
    assert.equal(refused.status, 403, path);
    assert.match(refused.json.error, reason);
  }
  const secret = await door(app, folder.id, "PUT", "/file?folder=progetti/report&path=chiave.pem", "-----BEGIN OPENSSH PRIVATE KEY-----\nnot a real key, only its first line matters\n-----END OPENSSH PRIVATE KEY-----\n");
  assert.equal(secret.status, 422, secret.body);
  const removed = await door(app, folder.id, "DELETE", "/file?folder=progetti/report&path=uscita/oggi.txt");
  assert.equal(removed.status, 201, removed.body);
  assert.equal((await door(app, folder.id, "GET", "/file?folder=progetti/report&path=uscita/oggi.txt")).status, 404);

  // Its own folder, once it publishes at once: the function writes there and keeps running, never its function.json.
  assert.equal((await door(app, folder.id, "PUT", "/file?path=stato.json", "{}")).status, 403, "its own folder still waits for reviews");
  app.store.writeArtifactFolder({ ...app.store.artifactFolder(folder.id), policy: "direct" });
  const own = await door(app, folder.id, "PUT", "/file?path=stato.json", "{\"n\":1}");
  assert.equal(own.status, 201, own.body);
  assert.equal(app.store.artifactFolder(folder.id).head, own.json.version);
  assert.equal((await door(app, folder.id, "PUT", "/file?path=function.json", "{}")).status, 403);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(app.functions.live.get(folder.id), live, "its own writes do not restart it");
  assert.equal(docker.calls().filter((args) => args[0] === "run" && isFunction(args, folder.id)).length, 1);
  assert.equal((await app.functions.status(app.store.artifactFolder(folder.id))).state, "running");
});

test("a page written above the code, or a version restored, never hands the function another's rights", async (t) => {
  const { app, put, publish, agent, owner, docker } = await fixture(t);
  const ada = app.store.createAgent({ name: "Ada", model: "ollama/test-model", tools: true });
  const folderWith = async (path, files, { policy = "review", writers = ["*"] } = {}) => {
    for (const [name, text] of Object.entries(files)) put(`${path}/${name}`, text);
    const pushed = await app.artifacts.push({ agent, folder: path, path: `/home/agent/work/${path}`, message: "dati", requester: { kind: "owner", id: "1", name: "Owner" }, create: { title: path, description: "dati di prova", kind: "files" } });
    await app.artifacts.review(pushed.commit.id, { decision: "approve", user: owner });
    app.store.writeArtifactFolder({ ...app.store.artifactFolderByPath(path), policy, writers: writers.map((name) => (name === "*" ? "*" : app.store.agents().find((item) => item.name === name).id)) });
  };
  await folderWith("progetti/report", { "dati.csv": "a,b\n1,2\n" }, { policy: "direct" });
  await folderWith("archivio/riservato", { "ada.txt": "solo Ada" }, { policy: "direct", writers: ["Ada"] });
  await folderWith("altro/fuori", { "x.txt": "fuori" }, { policy: "direct" });

  const site = { "index.html": "<h1>Demo</h1>", "pagina.html": "<p>pagina</p>", "server.js": SERVER, "function.json": JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"], artifacts: ["progetti/report", "archivio/*"] }) };
  for (const [name, text] of Object.entries(site)) put(`site/${name}`, text);
  const first = await publish("sito con funzione", { title: "Demo", description: "Prova", kind: "site" });
  const folder = () => app.store.artifactFolder(first.folder.id);
  await waitFor(() => app.functions.live.has(first.folder.id), "the start at publication");

  // Nico wrote the function, so it acts as Nico: archivio/riservato is someone else's to write.
  const reach = async () => Object.fromEntries((await door(app, first.folder.id, "GET", "/folders")).json.folders.map((item) => [item.path, item]));
  const written = (await reach())["archivio/riservato"];
  assert.equal(written.write, false);
  assert.match(written.why, /Nico may not write here/);
  assert.equal((await app.functions.status(folder())).author, "Nico");
  assert.equal((await door(app, first.folder.id, "GET", "/files?folder=altro/fuori")).status, 403, "a folder the list does not name");

  // The owner removes a page above the code: the code did not change, so neither does who the function is.
  const before = app.functions.live.get(first.folder.id)?.commitId;
  const removed = await app.artifacts.removeFiles(first.folder.id, { user: owner, base: folder().head, paths: ["pagina.html"] });
  assert.equal(folder().head, removed.commit.id, JSON.stringify(removed));
  await waitFor(() => app.functions.live.get(first.folder.id)?.commitId !== before, "the function to run the new version");
  const afterPage = (await reach())["archivio/riservato"];
  assert.equal(afterPage.write, false, "a page the owner wrote does not carry the owner's rights");
  assert.match(afterPage.why, /Nico may not write here/);

  // Restoring the version the owner wants back is a commit of theirs with the code of the first: still Nico.
  await app.artifacts.restore(first.folder.id, first.commit.id, owner);
  await waitFor(async () => (await app.functions.status(folder())).state === "running", "the restored version on air");
  const afterRestore = (await reach())["archivio/riservato"];
  assert.equal(afterRestore.write, false, "a restore by the owner does not carry the owner's rights");
  assert.match(afterRestore.why, /Nico may not write here/);

  // A new function.json is Ada's: the function becomes Ada's too, with what Ada may write.
  const dir = join(docker.shared.desktop(ada.id), "work", "site");
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries({ ...site, "function.json": JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"], artifacts: ["progetti/report", "archivio/*", "*"] }) })) writeFileSync(join(dir, name), text);
  const pushed = await app.artifacts.push({ agent: ada, folder: "progetti/demo", path: "/home/agent/work/site", message: "nuove regole" });
  await app.artifacts.review(pushed.commit.id, { decision: "approve", user: owner });
  await waitFor(async () => (await app.functions.status(folder())).state === "running" && (await app.functions.status(folder())).author === "Ada", "Ada's function on air");
  const afterTakeover = (await reach());
  assert.equal(afterTakeover["archivio/riservato"].write, true, "a new function.json takes the function over");
  const all = await door(app, first.folder.id, "GET", "/files?folder=altro/fuori");
  assert.equal(all.status, 200, all.body);
});

test("a request that wakes a function while Cora lists the containers leaves it awake in Cora's eyes, and frozen again once idle", async () => {
  const functions = new Functions({ docker: "/missing/docker", home: tempHome(), store: null, artifacts: null, idleMs: 1000 });
  const actions = [];
  functions.freeze = async (name, action) => { actions.push(action); return { code: 0, stderr: "" }; };
  let listed;
  functions.listContainers = () => new Promise((resolve) => { listed = resolve; });
  const live = { name: "cora-fn-af_x-a", paused: true, busy: null, inflight: 0, lastUsed: Date.now() - 60000 };
  functions.live.set("af_x", live);
  const reaping = functions.reap();
  assert.equal(await functions.awake("af_x", live), true, "the request thaws it while Docker is still listing");
  listed([{ name: "cora-fn-af_x-a", state: "paused", id: "af_x" }]);
  await reaping;
  assert.equal(live.paused, false, "a list taken before the thaw does not make Cora think it frozen");
  live.lastUsed = Date.now() - 60000;
  functions.listContainers = async () => [{ name: "cora-fn-af_x-a", state: "running", id: "af_x" }];
  await functions.reap();
  assert.equal(live.paused, true, "idle again, it is frozen again");
  assert.deepEqual(actions, ["unpause", "pause"]);
  live.paused = true;
  live.movedAt = 0;
  await functions.reap();
  assert.equal(live.paused, true, "Cora took it for frozen while Docker runs it: the next check freezes it");
  assert.deepEqual(actions, ["unpause", "pause", "pause"]);
});

test("a function reads declared Embed public chat messages read-only over $CORA_API without visitor PII (NOT-222)", async (t) => {
  const { app, call, put, publish, agent, owner, docker } = await fixture(t);
  // Assign Nico and a sealed agent Sarah to the same owner (the exact /sarah-live pattern).
  app.store.updateAgent(agent.id, { brainOwnerId: owner.id });
  const sarah = app.store.createAgent({ name: "Sarah", model: "ollama/test-model", tools: false, sealed: true, brainOwnerId: owner.id });
  const offAgent = app.store.createAgent({ name: "Spento", model: "ollama/test-model", tools: false, brainOwnerId: owner.id });
  const unlistedAgent = app.store.createAgent({ name: "Altro", model: "ollama/test-model", tools: false, brainOwnerId: owner.id });

  const sarahCfg = (await call(`/api/agents/${sarah.id}/embed`)).data;
  await call(`/api/agents/${sarah.id}/embed`, { method: "PUT", body: { enabled: true } });
  const offCfg = (await call(`/api/agents/${offAgent.id}/embed`)).data;
  const unlistedCfg = (await call(`/api/agents/${unlistedAgent.id}/embed`)).data;
  await call(`/api/agents/${unlistedAgent.id}/embed`, { method: "PUT", body: { enabled: true } });
  const missingToken = "MissingEmbedToken0000001";

  // Seed visitor profile with PII + CRM fields and chronological messages including an internal error row.
  const visitorHash = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
  app.store.db.prepare(
    `INSERT INTO embed_visitors (agent_id, visitor, at, first_seen_at, name, email, phone, consent_at, consent_url, status, notes, tags, source_url, source_mode, language, user_agent)
     VALUES (?, ?, 1000, 1000, 'Marco Rossi', 'marco.secret@example.test', '+393331234567', 1000, 'https://example.test/privacy', 'qualified', 'private CRM note', '["vip"]', 'https://example.test/sarah', 'inline', 'it', 'Chrome')`
  ).run(sarah.id, visitorHash);
  const insertMsg = app.store.db.prepare("INSERT INTO embed_messages (id, agent_id, visitor, at, role, content, trace_id) VALUES (?, ?, ?, ?, ?, ?, ?)");
  insertMsg.run("em_1", sarah.id, visitorHash, 1000, "visitor", "Ciao Sarah, Skynet esiste?", "tr_secret_1");
  insertMsg.run("em_2", sarah.id, visitorHash, 2000, "agent", "Non esiste ancora, ma ci siamo vicini.", "tr_secret_2");
  insertMsg.run("em_err", sarah.id, visitorHash, 2500, "error", "internal upstream stack trace", "tr_secret_err");
  insertMsg.run("em_3", sarah.id, "f0e1d2c3b4a5968778695a4b3c2d1e0f", 3000, "visitor", "Domanda anonima dal pubblico", "");

  put("site/index.html", "<h1>Sarah Live</h1>");
  put("site/server.js", SERVER);
  put("site/function.json", JSON.stringify({
    image: "node:22-alpine",
    command: ["node", "server.js"],
    embeds: [sarahCfg.token, offCfg.token, missingToken],
  }));
  const { folder } = await publish("sarah-live", { title: "Sarah Live", description: "Live", kind: "site" });
  await waitFor(() => app.functions.live.has(folder.id), "function on air");

  // GET /embeds lists every declared token with its access state and matches panel status().embeds.
  const listed = await door(app, folder.id, "GET", "/embeds");
  assert.equal(listed.status, 200, listed.body);
  assert.deepEqual(
    listed.json.embeds.map((item) => [item.token, item.read, item.reason, item.agentName]),
    [
      [sarahCfg.token, true, "", "Sarah"],
      [offCfg.token, false, "disabled", "Spento"],
      [missingToken, false, "missing", ""],
    ],
  );
  const panelStatus = await call(`/api/artifacts/folders/${folder.id}/function`);
  assert.equal(panelStatus.status, 200);
  assert.deepEqual(panelStatus.data.embeds, listed.json.embeds, "panel Function status exposes declared embeds");

  // GET /embed/messages returns chronological visitor+agent messages, excludes error rows and strips all PII/CRM/trace fields.
  const feed = await door(app, folder.id, "GET", `/embed/messages?embed=${sarahCfg.token}`);
  assert.equal(feed.status, 200, feed.body);
  assert.equal(feed.json.embed, sarahCfg.token);
  assert.deepEqual(feed.json.agent, { id: sarah.id, name: "Sarah" });
  assert.deepEqual(feed.json.messages, [
    { id: "em_1", visitor: visitorHash, name: "Marco Rossi", at: 1000, role: "visitor", content: "Ciao Sarah, Skynet esiste?" },
    { id: "em_2", visitor: visitorHash, name: "Marco Rossi", at: 2000, role: "agent", content: "Non esiste ancora, ma ci siamo vicini." },
    { id: "em_3", visitor: "f0e1d2c3b4a5968778695a4b3c2d1e0f", name: "", at: 3000, role: "visitor", content: "Domanda anonima dal pubblico" },
  ]);
  for (const leaked of ["marco.secret@example.test", "+393331234567", "private CRM note", "tr_secret", "internal upstream", "privacy", "Chrome", "vip"]) {
    assert.ok(!feed.body.includes(leaked), `must never expose ${leaked}`);
  }

  // Filters: role, since, limit, and bad query parameters.
  const visitorsOnly = await door(app, folder.id, "GET", `/embed/messages?embed=${sarahCfg.token}&role=visitor`);
  assert.deepEqual(visitorsOnly.json.messages.map((m) => m.id), ["em_1", "em_3"]);
  const afterOne = await door(app, folder.id, "GET", `/embed/messages?embed=${sarahCfg.token}&since=1000`);
  assert.deepEqual(afterOne.json.messages.map((m) => m.id), ["em_2", "em_3"]);
  const latestTwo = await door(app, folder.id, "GET", `/embed/messages?embed=${sarahCfg.token}&limit=2`);
  assert.deepEqual(latestTwo.json.messages.map((m) => m.id), ["em_2", "em_3"], "limit takes the latest N in chronological order");
  assert.equal((await door(app, folder.id, "GET", "/embed/messages")).status, 400, "omitting embed with multiple declared tokens is 400");
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${sarahCfg.token}&role=error`)).status, 400);
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${sarahCfg.token}&since=-1`)).status, 400);
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${sarahCfg.token}&limit=0`)).status, 400);

  // Strictly read-only: write methods are refused with 405.
  for (const method of ["POST", "PUT", "DELETE"]) {
    assert.equal((await door(app, folder.id, method, "/embeds")).status, 405, `${method} /embeds`);
    assert.equal((await door(app, folder.id, method, `/embed/messages?embed=${sarahCfg.token}`)).status, 405, `${method} /embed/messages`);
  }

  // Unlisted, disabled, missing, and rotated tokens are refused.
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${unlistedCfg.token}`)).status, 403);
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${offCfg.token}`)).status, 403);
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${missingToken}`)).status, 404);

  // Rotating the embed token immediately revokes access for the old token.
  const rotated = await call(`/api/agents/${sarah.id}/embed/token`, { method: "POST" });
  assert.notEqual(rotated.data.token, sarahCfg.token);
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${sarahCfg.token}`)).status, 404);
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${rotated.data.token}`)).status, 403);

  // With a single declared embed, omitting ?embed= defaults to it; space encryption required refuses it.
  put("site/function.json", JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"], embeds: [rotated.data.token] }));
  await publish("single embed");
  await settled(app, folder.id);
  const implicit = await door(app, folder.id, "GET", "/embed/messages?role=visitor");
  assert.equal(implicit.status, 200, implicit.body);
  assert.equal(implicit.json.embed, rotated.data.token);
  assert.deepEqual(implicit.json.messages.map((m) => m.id), ["em_1", "em_3"]);

  app.store.setValue("encryptedSpaceEnabled", true);
  assert.equal((await door(app, folder.id, "GET", "/embed/messages")).status, 403);
  assert.equal((await door(app, folder.id, "GET", "/embeds")).json.embeds[0].reason, "closed");
  app.store.setValue("encryptedSpaceEnabled", false);

  // Sealing the author agent (or switching it to an external brain) immediately revokes access to another agent's embed,
  // while keeping access to its own embed, and an owner uploading a page does not elevate codeAuthor.
  const ownCfg = (await call(`/api/agents/${agent.id}/embed`)).data;
  await call(`/api/agents/${agent.id}/embed`, { method: "PUT", body: { enabled: true } });
  put("site/function.json", JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"], embeds: [rotated.data.token, ownCfg.token] }));
  await publish("two embeds");
  await settled(app, folder.id);
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${rotated.data.token}`)).status, 200);
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${ownCfg.token}`)).status, 200);

  app.store.updateAgent(agent.id, { sealed: true });
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${rotated.data.token}`)).status, 403, "sealed agent cannot read another agent's embed");
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${ownCfg.token}`)).status, 200, "sealed agent can still read its own embed");

  // Owner uploading an HTML file does not overwrite codeAuthor of function.json.
  const html = "<h1>Owner page</h1>";
  const htmlBlob = await app.artifacts.receive(folder.id, owner, Readable.from([Buffer.from(html)]), Buffer.byteLength(html));
  await app.artifacts.commitUpload(folder.id, { user: owner, files: [{ path: "index.html", sha: htmlBlob.sha }], message: "owner html" });
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${rotated.data.token}`)).status, 403, "codeAuthor stays the author of function.json");

  // External-brain agent also cannot read another agent's embed.
  app.store.updateAgent(agent.id, { sealed: false, brainSource: "external" });
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${rotated.data.token}`)).status, 403, "external-brain agent cannot read another agent's embed");
  assert.equal((await door(app, folder.id, "GET", `/embed/messages?embed=${ownCfg.token}`)).status, 200, "external-brain agent can still read its own embed");
});

test("multi-owner isolation: a function uploaded by Owner A's agent cannot read Owner B's Embed (NOT-222)", async (t) => {
  const docker = fakeFunctionDocker();
  t.after(docker.close);
  const f = await knowledgeWorld({ docker: docker.path });
  t.after(f.close);
  const { app, alice, bob, request } = f;
  const luna = app.store.createAgent({ name: "Luna", model: "ollama/test-model", tools: true, brainOwnerId: alice.user.id });
  const vega = app.store.createAgent({ name: "Vega", model: "ollama/test-model", tools: true, brainOwnerId: bob.user.id });
  const vegaEmbed = await request(bob, `/api/agents/${vega.id}/embed`);
  await request(bob, `/api/agents/${vega.id}/embed`, { method: "PUT", body: { enabled: true } });
  const lunaEmbed = await request(alice, `/api/agents/${luna.id}/embed`);
  await request(alice, `/api/agents/${luna.id}/embed`, { method: "PUT", body: { enabled: true } });

  const siteDir = join(docker.shared.desktop(luna.id), "work", "site");
  mkdirSync(siteDir, { recursive: true });
  writeFileSync(join(siteDir, "index.html"), "<h1>Alice</h1>");
  writeFileSync(join(siteDir, "server.js"), SERVER);
  writeFileSync(join(siteDir, "function.json"), JSON.stringify({
    image: "node:22-alpine",
    command: ["node", "server.js"],
    embeds: [lunaEmbed.data.token, vegaEmbed.data.token],
  }));
  const pushed = await app.artifacts.push({
    agent: luna, folder: "progetti/alice-fn", path: "/home/agent/work/site", message: "alice fn",
    requester: { kind: "owner", id: alice.user.id, name: "alice" },
    create: { title: "Alice Fn", description: "test", kind: "site" },
  });
  await app.artifacts.review(pushed.commit.id, { decision: "approve", user: alice.user });
  const folder = app.store.artifactFolderByPath("progetti/alice-fn");
  await waitFor(() => app.functions.live.has(folder.id), "alice function on air");

  const own = await door(app, folder.id, "GET", `/embed/messages?embed=${lunaEmbed.data.token}`);
  assert.equal(own.status, 200, own.body);
  const cross = await door(app, folder.id, "GET", `/embed/messages?embed=${vegaEmbed.data.token}`);
  assert.equal(cross.status, 403, "Alice's agent cannot read Bob's agent's embed");
  assert.match(cross.json.error, /may not read this public chat/);

  // A panel member who cannot manage Bob's agent is also refused when uploading function.json.
  const fnText = JSON.stringify({ image: "node:22-alpine", command: ["node", "server.js"], embeds: [vegaEmbed.data.token] });
  const fnBlob = await app.artifacts.receive(folder.id, alice.user, Readable.from([Buffer.from(fnText)]), Buffer.byteLength(fnText));
  await app.artifacts.commitUpload(folder.id, { user: alice.user, files: [{ path: "function.json", sha: fnBlob.sha }], message: "alice panel fn" });
  const crossPanel = await door(app, folder.id, "GET", `/embed/messages?embed=${vegaEmbed.data.token}`);
  assert.equal(crossPanel.status, 403, "Alice cannot read Bob's agent's embed from her panel function");
});
