import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { mask, parseFunctionSpec, routeMatches, tarStream } from "../src/functions.js";
import { startCora } from "../src/main.js";
import { executeTool } from "../src/tools.js";
import { passKeys, signPass } from "../src/pass.js";
import { fakeDocker, tempHome } from "./helpers.js";

const SEED = "fixture-function-signing-seed-for-tests-only-0123456789";
const keys = passKeys(SEED);
const OWNER = { sub: "ac_owner", role: "owner", name: "Owner", email: "owner@example.test", emailVerified: true };
const HOST = "demo--acme.usecora.test";
const PEOPLE = "persone--acme.usecora.test";

test("function.json: defaults filled in, every wrong field refused with its reason", () => {
  const { spec } = parseFunctionSpec(JSON.stringify({ command: "node server.js" }));
  assert.deepEqual(spec, { command: "node server.js", build: "", image: "", routes: ["/api/*"], memory: 256, cpus: 0.5, timeout: 30, env: {} });
  const full = parseFunctionSpec(JSON.stringify({ command: "./app", build: "go build -o app .", image: "golang:1.23", routes: ["/api/*", "/hook"], memory: 512, cpus: 1, timeout: 120, env: { MODE: "prod", N: 3 } })).spec;
  assert.deepEqual(full.env, { MODE: "prod", N: "3" });
  for (const [raw, error] of [
    ["{", /not valid JSON/],
    ["[]", /must be an object/],
    [{}, /needs a command/],
    [{ command: "x", image: "--privileged" }, /Docker image/],
    [{ command: "x", image: "Ubuntu" }, /Docker image/],
    [{ command: "x", routes: ["/api/*/x"] }, /star only at the end/],
    [{ command: "x", routes: ["/_cora/*"] }, /never under \/_cora/],
    [{ command: "x", routes: ["api/*"] }, /routes/],
    [{ command: "x", memory: 4096 }, /memory is in MB/],
    [{ command: "x", memory: "256" }, /memory is in MB/],
    [{ command: "x", cpus: 8 }, /cpus goes/],
    [{ command: "x", timeout: 0 }, /timeout/],
    [{ command: "x", env: { DOCKER_HOST: "tcp://elsewhere:2375" } }, /DOCKER_HOST cannot be set/],
    [{ command: "x", env: { https_proxy: "http://x" } }, /https_proxy cannot be set/],
    [{ command: "x", env: { PORT: "1" } }, /PORT cannot be set/],
    [{ command: "x", env: { "A-B": "1" } }, /cannot be set/],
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

/**
 * A docker that runs a function for real, as a process on this machine: its files in a
 * directory per volume, its port where the guard published it. Desktop commands go to the
 * usual fake.
 */
function functionDocker() {
  const shared = fakeDocker();
  const dir = mkdtempSync(join(tmpdir(), "cora-fn-docker-"));
  const path = join(dir, "docker");
  writeFileSync(path, `#!${process.execPath}
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
const DIR = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
appendFileSync(join(DIR, "calls.log"), JSON.stringify(args) + "\\n");
const ours = args.some((arg) => String(arg).includes("cora-fn")) || args.includes("label=cora.function") || args.includes("cora-functions");
if (!ours) {
  const result = spawnSync(${JSON.stringify(shared.path)}, args, { stdio: "inherit" });
  process.exit(result.status ?? 1);
}
const volumes = join(DIR, "volumes");
const state = join(DIR, "state");
mkdirSync(volumes, { recursive: true });
mkdirSync(state, { recursive: true });
const flag = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const all = (name) => args.flatMap((arg, index) => (arg === name ? [args[index + 1]] : []));
const mounts = Object.fromEntries(all("-v").map((spec) => { const [volume, target] = spec.split(":"); return [target, join(volumes, volume)]; }));
const envOf = () => {
  const env = { PATH: process.env.PATH };
  for (const item of all("-e")) {
    const eq = item.indexOf("=");
    if (eq > 0) env[item.slice(0, eq)] = item.slice(eq + 1);
    else if (process.env[item] !== undefined) env[item] = process.env[item];
  }
  return env;
};
const alive = (name) => {
  const file = join(state, name + ".pid");
  if (!existsSync(file)) return false;
  try { process.kill(Number(readFileSync(file, "utf8")), 0); return true; } catch { return false; }
};
const [command, sub] = args;
if (command === "network") { if (sub === "inspect") console.log("false"); process.exit(0); }
if (command === "volume") {
  const name = args.at(-1);
  if (sub === "inspect") process.exit(existsSync(join(volumes, args[2])) ? 0 : 1);
  if (sub === "create") { mkdirSync(join(volumes, name), { recursive: true }); console.log(name); process.exit(0); }
  if (sub === "rm") { rmSync(join(volumes, name), { recursive: true, force: true }); process.exit(0); }
  if (sub === "ls") { const id = flag("--filter").split("=").at(-1); for (const volume of readdirSync(volumes)) if (volume.includes(id)) console.log(volume); process.exit(0); }
}
if (command === "ps") { for (const name of readdirSync(state).filter((file) => file.endsWith(".pid") || file.endsWith(".guard"))) console.log(name.replace(/\\.(pid|guard)$/, "")); process.exit(0); }
if (command === "port") { console.log("127.0.0.1:" + readFileSync(join(state, sub + ".port"), "utf8")); process.exit(0); }
if (command === "exec") process.exit(0);
if (command === "inspect") {
  const name = args.at(-1);
  const exit = existsSync(join(state, name + ".exit")) ? readFileSync(join(state, name + ".exit"), "utf8").trim() : "1";
  console.log(alive(name) ? "true 0 false" : "false " + exit + " false");
  process.exit(0);
}
if (command === "logs") {
  const file = join(state, args.at(-1) + ".out");
  if (existsSync(file)) process.stdout.write(readFileSync(file, "utf8").split("\\n").filter(Boolean).map((line) => "2026-12-02T00:00:00.000000000Z " + line).join("\\n") + "\\n");
  process.exit(0);
}
if (command === "rm") {
  for (const name of args.slice(1).filter((arg) => !arg.startsWith("-"))) {
    const file = join(state, name + ".pid");
    if (existsSync(file)) { try { process.kill(-Number(readFileSync(file, "utf8")), "SIGKILL"); } catch {} }
    for (const end of [".pid", ".guard", ".port", ".out", ".exit"]) rmSync(join(state, name + end), { force: true });
  }
  process.exit(0);
}
if (command === "run") {
  const name = flag("--name") || "";
  const script = args.at(-1);
  if (name.startsWith("cora-fn-net-")) {
    const port = await new Promise((resolve) => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
    writeFileSync(join(state, name + ".port"), String(port));
    writeFileSync(join(state, name + ".guard"), "1");
    console.log("guard");
    process.exit(0);
  }
  if (args.includes("-i") && mounts["/app"]) {
    const result = spawnSync("tar", ["-x", "-f", "-", "-C", mounts["/app"]], { stdio: ["inherit", "inherit", "inherit"] });
    process.exit(result.status ?? 1);
  }
  if (mounts["/data"] && script.includes("chown 1000:1000 /data")) { mkdirSync(mounts["/data"], { recursive: true }); process.exit(0); }
  if (mounts["/data"] && script.startsWith("tar -c")) {
    const result = spawnSync("tar", ["-c", "-f", "-", "-C", mounts["/data"], "."], { stdio: ["ignore", "inherit", "inherit"] });
    process.exit(result.status ?? 1);
  }
  if (name.startsWith("cora-fn-build-")) {
    const result = spawnSync("sh", ["-c", script], { cwd: mounts["/app"], env: envOf(), stdio: "inherit" });
    process.exit(result.status ?? 1);
  }
  if (name.startsWith("cora-fn-")) {
    const id = name.slice("cora-fn-".length);
    const out = openSync(join(state, name + ".out"), "a");
    const env = { ...envOf(), PORT: readFileSync(join(state, "cora-fn-net-" + id + ".port"), "utf8"), CORA_TEST_DATA: mounts["/data"], CORA_FAKE_CMD: script, CORA_FAKE_EXIT: join(state, name + ".exit") };
    const child = spawn("sh", ["-c", 'eval "$CORA_FAKE_CMD"; echo $? > "$CORA_FAKE_EXIT"'], { cwd: mounts["/app"], env, detached: true, stdio: ["ignore", out, out] });
    writeFileSync(join(state, name + ".pid"), String(child.pid));
    child.unref();
    console.log("container");
    process.exit(0);
  }
}
process.exit(0);
`);
  chmodSync(path, 0o755);
  const calls = () => readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const close = () => {
    const state = join(dir, "state");
    if (existsSync(state)) for (const file of readdirSync(state).filter((name) => name.endsWith(".pid"))) { try { process.kill(-Number(readFileSync(join(state, file), "utf8")), "SIGKILL"); } catch {} }
    rmSync(dir, { recursive: true, force: true });
  };
  return { path, dir, shared, calls, close };
}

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
    res.end(JSON.stringify({ method: req.method, url: req.url, body, count, version: process.env.VERSION || "", access: req.headers["x-cora-access"] || "", email: req.headers["x-cora-email"] || "", cookie: req.headers.cookie || "", password: req.headers["x-cora-password"] || "", host: req.headers.host, secret: process.env.API_KEY ? "set" : "" }));
  });
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

async function fixture(t) {
  const docker = functionDocker();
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
  put("site/function.json", JSON.stringify({ command: "node server.js", env: { VERSION: "1" } }));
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
  put("site/function.json", JSON.stringify({ command: "node server.js", env: { VERSION: "2" } }));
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

  // The container is isolated as the spec says.
  const run = docker.calls().filter((args) => args[0] === "run" && args.includes(`cora-fn-${folderId}`)).at(-1);
  const line = run.join(" ");
  assert.match(line, new RegExp(`--network container:cora-fn-net-${folderId}`));
  for (const flag of ["--user 1000:1000", "--cap-drop ALL", "--security-opt no-new-privileges", "--read-only", "--pids-limit 128", "--memory 256m", ":/app:ro"]) assert.ok(line.includes(flag), flag);
  assert.ok(run.includes("API_KEY") && !line.includes("sekret-value-123456"), "a secret goes by name, never on the command line");
  const guard = docker.calls().find((args) => args[0] === "run" && args.includes(`cora-fn-net-${folderId}`)).join(" ");
  assert.match(guard, /-p 127\.0\.0\.1::8080/);
  assert.match(guard, /--dports 8080 -j ACCEPT/);
  assert.match(guard, /-A OUTPUT -d 169\.254\.0\.0\/16 -j REJECT/);
  assert.match(guard, /-A OUTPUT -d 10\.0\.0\.0\/8 -j REJECT/);
});

test("a link for people tells the function who is calling; a broken function.json says why", async (t) => {
  const { port, call, put, publish } = await fixture(t);
  put("site/index.html", "<h1>Demo</h1>");
  put("site/server.js", SERVER);
  put("site/function.json", JSON.stringify({ command: "node server.js" }));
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

  put("site/function.json", "{ not json");
  await publish("rotto");
  const broken = await hit(port, PEOPLE, "/api/me", { headers: { cookie } });
  assert.equal(broken.status, 502);
  assert.match(broken.json.error, /not valid JSON/);
  const status = await call(`/api/artifacts/folders/${folder.id}/function`);
  assert.equal(status.data.state, "error");
});

test("agents who may push to the folder try its function and read its log; the others do not", async (t) => {
  const { app, put, publish, agent } = await fixture(t);
  put("site/index.html", "<h1>Demo</h1>");
  put("site/server.js", SERVER);
  put("site/function.json", JSON.stringify({ command: "node server.js", env: { VERSION: "7" } }));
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
  put("site/function.json", JSON.stringify({ command: "node server.js", env: { VERSION: "L" } }));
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
