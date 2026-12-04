#!/usr/bin/env node
// Talk to the Chromium the owner can see, over its debugging port: the same window,
// the same session, no automation flags. Pixels come from the computer tool; this is
// for what pixels cannot say — the DOM, the page's own data, where the requests went.
// Cookie values and storage values are never printed: a session is not evidence.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const PORT = process.env.CORA_CDP_PORT || "9222";
const BASE = `http://127.0.0.1:${PORT}`;
const LIMIT = 60000;
// A new desktop starts Chromium on an empty profile: on a slow machine its port answers many seconds later.
const START_MS = Number(process.env.CORA_CDP_START_MS) || 30000;
const NOT_RUNNING = "chromium is not running on the desktop: open a page with open_url first";

const [action, ...rest] = process.argv.slice(2);
const argument = rest.join(" ");

const refused = (error) => error?.cause?.code === "ECONNREFUSED";
/** Chromium holds the port but cannot answer yet: it is still starting. */
const busy = (error) => error?.name === "TimeoutError" || ["ECONNRESET", "UND_ERR_SOCKET"].includes(error?.cause?.code);

async function targets({ browserMayBeClosed = false } = {}) {
  const response = await fetch(`${BASE}/json/list`, { signal: AbortSignal.timeout(5000) }).catch((error) => {
    if (!refused(error)) throw error;
    if (browserMayBeClosed) return null;
    throw new Error(NOT_RUNNING);
  });
  if (!response) return [];
  if (!response.ok) throw new Error(`chromium is not listening on ${PORT}`);
  return (await response.json()).filter((target) => target.type === "page");
}

/** The page in front, or the one whose url was asked for. */
async function page(match = "") {
  const pages = await targets();
  if (!pages.length) throw new Error("no page open");
  const wanted = match ? pages.find((target) => target.url.includes(match)) : null;
  return wanted || pages[0];
}

function send(target, method, params = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    const timer = setTimeout(() => { socket.close(); reject(new Error(`${method}: timeout`)); }, timeoutMs);
    socket.addEventListener("open", () => socket.send(JSON.stringify({ id: 1, method, params })));
    socket.addEventListener("message", (event) => {
      let payload;
      try { payload = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8")); } catch { return; }
      if (payload.id !== 1) return;
      clearTimeout(timer);
      socket.close();
      if (payload.error) reject(new Error(`${method}: ${payload.error.message}`));
      else resolve(payload.result);
    });
    socket.addEventListener("close", () => { clearTimeout(timer); reject(new Error(method + ": browser disconnected")); });
    socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error(`${method}: cannot reach the page`)); });
  });
}

/** The debugging endpoint, or null while nothing answers on the port. */
async function browserEndpoint(timeoutMs) {
  const response = await fetch(BASE + "/json/version", { signal: AbortSignal.timeout(timeoutMs) }).catch((error) => {
    if (refused(error) || busy(error)) return null;
    throw error;
  });
  if (!response) return null;
  if (!response.ok) throw new Error("chromium debugging endpoint failed on " + PORT);
  return response.json().catch(() => null);
}

/** A Chromium already launched with this port, even one still starting: launching another would only hand its window to it. */
function launched() {
  const flag = `--remote-debugging-port=${PORT}`;
  let pids = [];
  try { pids = readdirSync("/proc"); } catch {}
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    let argv;
    try { argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { continue; }
    if (argv.includes(flag) && !argv.some((arg) => arg.startsWith("--type="))) return true;
  }
  return false;
}

async function startBrowser() {
  const deadline = Date.now() + START_MS;
  let chromium = null;
  let failure = null;
  let exited = false;
  for (;;) {
    const endpoint = await browserEndpoint(Math.min(5000, Math.max(1000, deadline - Date.now())));
    if (endpoint) return endpoint;
    if (failure) throw failure;
    const running = launched();
    if (!chromium && !running) {
      chromium = spawn("chromium", ["about:blank"], { detached: true, stdio: "ignore" });
      chromium.on("error", (error) => { failure = error; });
      chromium.on("exit", () => { exited = true; });
      chromium.unref();
    } else if (exited && !running) {
      throw new Error(`chromium closed before opening port ${PORT}`);
    }
    if (Date.now() >= deadline) throw new Error(`chromium did not answer on port ${PORT} within ${Math.round(START_MS / 1000)} s`);
    await delay(250);
  }
}

/** The tab in front; a Chromium just launched lists its first tab a moment after its port answers. */
async function firstPage() {
  const until = Date.now() + 5000;
  for (;;) {
    const [front] = await targets().catch((error) => {
      if (busy(error)) return [];
      throw error;
    });
    if (front || Date.now() >= until) return front || null;
    await delay(250);
  }
}

async function closeTabs(ids) {
  const options = { browserMayBeClosed: true };
  const pages = (await targets(options)).filter((target) => ids.has(target.id));
  if (!pages.length) return 0;
  // Page.close lets Chromium protect unsaved changes with its normal beforeunload dialog.
  await Promise.allSettled(pages.map((target) => send(target, "Page.close", {}, 2000)));
  let remaining;
  for (let attempt = 0; attempt < 8; attempt++) {
    remaining = (await targets(options)).filter((target) => ids.has(target.id)).length;
    if (!remaining) break;
    await delay(125);
  }
  return remaining;
}

async function evaluate(target, expression) {
  const result = await send(target, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || "the page refused the script");
  return result.result?.value;
}

const cut = (text) => String(text ?? "").slice(0, LIMIT);

const actions = {
  async targets() {
    return (await targets({ browserMayBeClosed: true })).map((target) => ({ id: target.id, title: target.title, url: target.url }));
  },
  async open() {
    const url = new URL(argument);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("url must start with http:// or https://");
    const { targetId } = await send(await startBrowser(), "Target.createTarget", { url: url.href });
    return { id: targetId, url: argument };
  },
  async close() {
    return { closed: await closeTabs(new Set([argument])) === 0 };
  },
  async cleanup() {
    return { remaining: await closeTabs(new Set(JSON.parse(argument))) };
  },
  async text() {
    const target = await page();
    return {
      url: target.url,
      title: target.title,
      text: cut(await evaluate(target, "document.body ? document.body.innerText : ''")),
    };
  },
  async html() {
    const target = await page();
    const selector = argument || "body";
    return { url: target.url, selector, html: cut(await evaluate(target, `(document.querySelector(${JSON.stringify(selector)}) || {}).outerHTML || ''`)) };
  },
  async query() {
    const target = await page();
    return {
      url: target.url,
      matches: await evaluate(target, `[...document.querySelectorAll(${JSON.stringify(argument)})].slice(0, 50).map((node) => ({
        tag: node.tagName.toLowerCase(),
        text: (node.innerText || node.value || "").slice(0, 300),
        id: node.id || undefined,
        name: node.getAttribute("name") || undefined,
        href: node.getAttribute("href") || undefined,
      }))`),
    };
  },
  async eval() {
    const target = await page();
    return { url: target.url, value: await evaluate(target, argument) };
  },
  /** Which sessions this browser holds: names and scope, never the values. */
  async cookies() {
    const target = await page();
    const { cookies } = await send(target, "Network.getAllCookies");
    return {
      count: cookies.length,
      cookies: cookies.slice(0, 200).map((cookie) => ({
        name: cookie.name,
        domain: cookie.domain,
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        session: cookie.session,
        expires: cookie.expires > 0 ? new Date(cookie.expires * 1000).toISOString() : null,
        size: cookie.value.length,
      })),
    };
  },
  async storage() {
    const target = await page();
    return {
      url: target.url,
      local: await evaluate(target, "Object.entries(localStorage).slice(0, 100).map(([k, v]) => ({ key: k, size: String(v).length }))"),
      session: await evaluate(target, "Object.entries(sessionStorage).slice(0, 100).map(([k, v]) => ({ key: k, size: String(v).length }))"),
    };
  },
  /** What the page actually fetched, from its own performance log. */
  async network() {
    const target = await page();
    return {
      url: target.url,
      requests: await evaluate(target, `performance.getEntriesByType("resource").slice(-60).map((entry) => ({
        url: entry.name.slice(0, 300),
        kind: entry.initiatorType,
        ms: Math.round(entry.duration),
        bytes: entry.transferSize || 0,
      }))`),
    };
  },
  async goto() {
    const browser = await startBrowser();
    const target = await firstPage();
    if (!target) {
      const { targetId } = await send(browser, "Target.createTarget", { url: argument });
      return { id: targetId, url: argument, navigating: true };
    }
    await send(target, "Page.navigate", { url: argument });
    return { url: argument, navigating: true };
  },
};

const run = actions[action];
if (!run) {
  console.error(`usage: cora-cdp <${Object.keys(actions).join("|")}> [argument]`);
  process.exit(2);
}
run().then(
  (result) => console.log(JSON.stringify(result)),
  (error) => { console.error(error.message); process.exit(1); },
);
