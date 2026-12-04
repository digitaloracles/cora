import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Boxes } from "../src/box.js";
import { tempHome } from "./helpers.js";

const helper = fileURLToPath(new URL("../box/cdp.mjs", import.meta.url));
const agentId = "ag_aaaaaaaaaaaa";

// A Chromium stand-in: the launcher adds the debugging port the way the box's /etc/chromium.d does, then the
// browser opens it after FAKE_DELAY_MS, holds every answer for FAKE_BUSY_MS more, or quits at once with FAKE_EXIT.
const FAKE_BROWSER = `import { createServer } from "node:http";
import { WebSocketServer } from ${JSON.stringify(import.meta.resolve("ws"))};
if (process.env.FAKE_EXIT) process.exit(0);
const port = Number(process.argv.find((arg) => arg.startsWith("--remote-debugging-port=")).split("=")[1]);
const pages = [{ id: "page-0", type: "page", url: process.argv.at(-1), title: "" }];
let next = 1;
let answering = Infinity;
const listed = (page) => ({ ...page, webSocketDebuggerUrl: "ws://127.0.0.1:" + port + "/devtools/page/" + page.id });
const server = createServer(async (request, response) => {
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, answering - Date.now())));
  if (request.url === "/json/version") return response.end(JSON.stringify({ Browser: "Fake/1", webSocketDebuggerUrl: "ws://127.0.0.1:" + port + "/devtools/browser/fake" }));
  if (request.url === "/json/list") return response.end(JSON.stringify(pages.map(listed)));
  response.statusCode = 404;
  response.end();
});
new WebSocketServer({ server }).on("connection", (socket, request) => {
  const id = request.url.split("/").at(-1);
  socket.on("message", (data) => {
    const message = JSON.parse(data);
    let result = {};
    if (message.method === "Target.createTarget") {
      const page = { id: "page-" + next++, type: "page", url: message.params.url, title: "" };
      pages.unshift(page);
      result = { targetId: page.id };
    } else if (message.method === "Page.navigate") {
      pages.find((page) => page.id === id).url = message.params.url;
      result = { frameId: id };
    } else if (message.method === "Runtime.evaluate") {
      result = { result: { type: "string", value: "fake page" } };
    }
    socket.send(JSON.stringify({ id: message.id, result }));
  });
});
setTimeout(() => {
  answering = Date.now() + Number(process.env.FAKE_BUSY_MS || 0);
  server.listen(port, "127.0.0.1");
}, Number(process.env.FAKE_DELAY_MS || 0));
`;

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** A desktop with the stand-in Chromium on PATH; every launch is one pid in its log. */
async function desktop(t, fake = {}) {
  const directory = tempHome();
  const port = await freePort();
  const launches = join(directory, "launches.log");
  writeFileSync(join(directory, "browser.mjs"), FAKE_BROWSER);
  const launcher = join(directory, "chromium");
  writeFileSync(launcher, `#!/bin/sh\necho "$$" >> ${JSON.stringify(launches)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(directory, "browser.mjs"))} --remote-debugging-port=$CORA_CDP_PORT "$@"\n`);
  chmodSync(launcher, 0o755);
  const extra = { PATH: `${directory}:${process.env.PATH}`, CORA_CDP_PORT: String(port), ...fake };
  const env = { ...process.env, ...extra };
  const pids = () => (existsSync(launches) ? readFileSync(launches, "utf8").split("\n").filter(Boolean).map(Number) : []);
  t.after(() => {
    for (const pid of pids()) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  });
  const cdp = (...args) => {
    const started = Date.now();
    const result = spawnSync(process.execPath, [helper, ...args], { env, encoding: "utf8", timeout: 80000 });
    return { code: result.status, out: result.stdout.trim(), err: result.stderr.trim(), ms: Date.now() - started };
  };
  const pages = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).map((page) => page.url);
  return { directory, port, env, extra, launcher, launches: () => pids().length, pids, cdp, pages };
}

test("open waits for a Chromium whose port opens after the old 7.5 s limit, and launches it once", async (t) => {
  const box = await desktop(t, { FAKE_DELAY_MS: "8500" });
  const result = box.cdp("open", "https://example.test/late");
  assert.equal(result.code, 0, result.err);
  assert.equal(JSON.parse(result.out).url, "https://example.test/late");
  assert.ok(result.ms >= 8000, `answered after ${result.ms} ms`);
  assert.equal(box.launches(), 1);
  assert.deepEqual(await box.pages(), ["https://example.test/late", "about:blank"]);
});

test("a Chromium already starting is waited for while it cannot answer, and never launched twice", async (t) => {
  const box = await desktop(t, { FAKE_DELAY_MS: "500", FAKE_BUSY_MS: "3000" });
  spawn(box.launcher, ["about:blank"], { env: box.env, detached: true, stdio: "ignore" }).unref();
  const flag = `--remote-debugging-port=${box.port}`;
  for (let attempt = 0; attempt < 100 && !box.pids().some((pid) => existsSync(`/proc/${pid}/cmdline`) && readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(flag)); attempt++) await delay(20);
  const result = box.cdp("open", "https://example.test/busy");
  assert.equal(result.code, 0, result.err);
  assert.equal(JSON.parse(result.out).url, "https://example.test/busy");
  assert.ok(result.ms >= 1500, `answered after ${result.ms} ms`);
  assert.equal(box.launches(), 1, "the helper did not launch a second Chromium");
});

test("goto through the server starts a closed Chromium and loads the page in its first tab", async (t) => {
  const box = await desktop(t, { FAKE_DELAY_MS: "1000" });
  const docker = join(box.directory, "docker");
  writeFileSync(docker, `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const [command, ...rest] = args.slice(args.findIndex((arg) => arg.startsWith("cora-box-")) + 1);
const result = spawnSync(command === "node" ? process.execPath : command, rest, { input: require("node:fs").readFileSync(0), env: { ...process.env, ...${JSON.stringify(box.extra)} } });
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exit(result.status ?? 1);
`);
  chmodSync(docker, 0o755);
  const boxes = new Boxes({ docker, image: "test", timezone: "UTC" });
  assert.deepEqual(await boxes.browser(agentId, "goto", "https://example.test/goto"), { url: "https://example.test/goto", navigating: true });
  assert.equal(box.launches(), 1);
  assert.deepEqual(await box.pages(), ["https://example.test/goto"], "the first tab went there, no second tab");
  assert.deepEqual(await boxes.browser(agentId, "goto", "https://example.test/again"), { url: "https://example.test/again", navigating: true });
  assert.equal(box.launches(), 1, "a running Chromium is navigated, not launched again");
  assert.deepEqual(await box.pages(), ["https://example.test/again"]);
});

test("with Chromium closed, targets is empty and reading a page says to open one first", async (t) => {
  const box = await desktop(t);
  const targets = box.cdp("targets");
  assert.equal(targets.code, 0, targets.err);
  assert.deepEqual(JSON.parse(targets.out), []);
  const text = box.cdp("text");
  assert.equal(text.code, 1);
  assert.match(text.err, /chromium is not running on the desktop: open a page with open_url first/);
  assert.equal(box.launches(), 0);
});

test("a Chromium that quits before opening its port fails at once, with the reason", async (t) => {
  const box = await desktop(t, { FAKE_EXIT: "1" });
  const result = box.cdp("open", "https://example.test/");
  assert.equal(result.code, 1);
  assert.match(result.err, new RegExp(`chromium closed before opening port ${box.port}`));
  assert.ok(result.ms < 5000, `failed after ${result.ms} ms`);
  assert.equal(box.launches(), 1);
});

test("the server says when the desktop's browser does not answer in time", async () => {
  const directory = tempHome();
  const docker = join(directory, "docker");
  writeFileSync(docker, `#!${process.execPath}\nsetTimeout(() => {}, 30000);\n`);
  chmodSync(docker, 0o755);
  const boxes = new Boxes({ docker, image: "test", timezone: "UTC" });
  await assert.rejects(boxes.browser(agentId, "open", "https://example.test/", { timeoutMs: 1000 }), /^Error: browser open: chromium did not answer within 1 s$/);
});
