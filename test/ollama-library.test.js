import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { LLM } from "../src/llm.js";
import { startCora } from "../src/main.js";
import { OllamaLibrary, contextTokens, downloadSize, familyModels, parseFamily, parseLibrary, parseRecommendations } from "../src/ollama-library.js";
import { LOCAL_CATALOG } from "../src/ollama-setup.js";
import { fakeDocker, fakeOllama, tempHome, waitFor } from "./helpers.js";

// NOT-189: the list of models to download for this machine is the Ollama library's, read from ollama.com.
// The pages below are written the way ollama.com writes them (one <li> per family, every tag row twice).

const GB = 1e9;
const QWEN = { name: "qwen3.5", caps: ["vision", "tools", "thinking"], sizes: ["4b", "9b", "27b"], updated: "Oct 13, 2026 5:35 PM UTC", pulls: "28.2M" };
const GLM = { name: "glm-4.7-flash", caps: ["tools", "thinking"], sizes: [], updated: "Jan 20, 2026 9:10 AM UTC", pulls: "3.1M" };
const EMBED = { name: "nomic-embed-text", caps: ["embedding"], sizes: [], updated: "Feb 1, 2024 1:00 PM UTC", pulls: "99.9M" };
const CLOUD_ONLY = { name: "glm-5.3", caps: ["tools", "thinking", "cloud"], sizes: [], updated: "Aug 28, 2026 2:00 PM UTC", pulls: "1.2M" };
const GEMMA = { name: "gemma4", caps: ["vision", "tools", "thinking", "audio", "cloud"], sizes: ["e4b", "12b"], updated: "Nov 2, 2026 8:00 AM UTC", pulls: "30.3M" };
const FILLERS = Array.from({ length: 8 }, (_, at) => ({ name: `filler-${at}`, caps: ["tools"], sizes: ["7b"], updated: "Mar 3, 2025 3:00 PM UTC", pulls: `${at + 1}K` }));
const FAMILIES = [QWEN, EMBED, GLM, CLOUD_ONLY, GEMMA, ...FILLERS];

const ROWS = {
  "qwen3.5": [["latest", "6.6GB - 7.6GB", "256K", "Text, Image"], ["4b", "3.3GB - 4.0GB", "256K", "Text, Image"], ["9b", "6.6GB - 7.6GB", "256K", "Text, Image"],
    ["27b", "17GB - 20GB", "256K", "Text, Image"], ["9b-mlx", "8.9GB", "256K", "Text, Image"], ["397b-cloud", "-", "256K", "Text, Image"]],
  "glm-4.7-flash": [["latest", "19GB", "198K", "Text"], ["q8_0", "32GB", "198K", "Text"], ["bf16", "60GB", "198K", "Text"]],
  "glm-5.3": [["cloud", "-", "1M", "Text"]],
  gemma4: [["latest", "6.6GB - 9.5GB", "128K", "Text, Image"], ["e4b", "6.6GB - 9.5GB", "128K", "Text, Image"], ["12b", "7.7GB - 8.0GB", "256K", "Text, Image"],
    ["12b-mlx", "7.7GB", "256K", "Text, Image"], ["cloud", "-", "256K", "Text, Image"]],
  ...Object.fromEntries(FILLERS.map((family) => [family.name, [["latest", "4.7GB", "32K", "Text"], ["7b", "4.7GB", "32K", "Text"]]])),
};
const RECOMMENDATIONS = { recommendations: [
  { model: "glm-5.3-flash:cloud", context_length: 1048576, required_plan: "pro" },
  { model: "qwen3.5:4b", vram_bytes: 6_000_000_000 },
  { model: "gemma4:12b", vram_bytes: 11_000_000_000 },
] };

const badge = (word, tone) => `<span  class="inline-flex items-center rounded-md ${tone} px-2 py-0.5 text-xs font-medium sm:text-[13px]">${word}</span>`;
function libraryPage(families) {
  return `<!doctype html><html><body><ul role="list">${families.map((family) => `
    <li x-test-model class="flex items-baseline border-b border-neutral-200 py-6">
      <a href="/library/${family.name}" class="group w-full space-y-5">
        <div  title="${family.name}" class="flex flex-col">
          <h2 class="truncate text-xl font-medium"><div class="flex space-x-2 items-center"><span class="group-hover:underline truncate">${family.name}</span></div></h2>
          <p class="max-w-lg break-words text-neutral-800 text-md">A family of models.</p>
        </div>
        <div class="flex flex-col space-y-2">
          <div class="flex flex-wrap space-x-2">
            ${family.caps.map((cap) => badge(cap, cap === "cloud" ? "bg-cyan-50 text-cyan-500" : "bg-indigo-50 text-indigo-600")).join("\n")}
            ${family.sizes.map((size) => badge(size, "bg-[#ddf4ff] text-blue-600")).join("\n")}
          </div>
          <p class="flex space-x-5 text-[13px] font-medium text-neutral-500">
            <span class="flex items-center"><span >${family.pulls}</span><span class="hidden sm:flex">&nbsp;Pulls</span></span>
            <span class="flex items-center"><span >12</span><span class="hidden sm:flex">&nbsp;Tags</span></span>
            <span class="flex items-center" title="${family.updated}"><span class="hidden sm:flex">Updated&nbsp;</span><span >1 month ago</span></span>
          </p>
        </div>
      </a>
    </li>`).join("")}</ul></body></html>`;
}
function familyPage(name, rows = ROWS[name] || []) {
  return `<!doctype html><html><body><section><h2>Models</h2>${rows.map(([tag, size, context, input]) => `
    <a href="/library/${name}:${tag}" class="sm:hidden flex flex-col space-y-[6px] group text-[13px] px-4 py-3">
      <span class="flex items-center"><p class="block group-hover:underline text-sm font-medium text-neutral-800">${name}:${tag}</p></span>
      <p class="flex text-neutral-500">${size} · ${context} context window · ${input} · 1 month ago</p>
    </a>
    <div class="hidden group px-4 py-3 sm:grid sm:grid-cols-12 text-[13px]">
      <span class="col-span-6 flex items-center">
        <a href="/library/${name}:${tag}" class="block group-hover:underline text-sm font-medium text-neutral-800">${name}:${tag}</a>
        <input class="command hidden" value="${name}:${tag}" />
      </span>
      <p  class="col-span-2 text-neutral-500">${size}</p>
      <p class="col-span-2 text-neutral-500">${context}</p>
      <p class="col-span-2 text-neutral-500">
        ${input}
      </p>
    </div>`).join("")}</section><p>Run it with <code>ollama run ${name}</code>.</p></body></html>`;
}

/** ollama.com as the library reads it: the pages it asks for are counted, and the site can go down. */
function site({ families = FAMILIES } = {}) {
  const state = { families, down: false, calls: [] };
  const answer = (path) => {
    state.calls.push(path);
    if (state.down) return { status: 503, body: "down" };
    if (path === "/library") return { status: 200, body: libraryPage(state.families) };
    if (path === "/api/experimental/model-recommendations") return { status: 200, body: JSON.stringify(RECOMMENDATIONS), json: true };
    const name = decodeURIComponent(path.replace(/^\/library\//, ""));
    return ROWS[name] ? { status: 200, body: familyPage(name) } : { status: 404, body: "not found" };
  };
  const fetchImpl = async (url) => {
    const { status, body, json } = answer(new URL(url).pathname);
    return new Response(body, { status, headers: { "Content-Type": json ? "application/json" : "text/html" } });
  };
  return { state, fetchImpl, answer };
}

test("the library page gives each family's abilities, sizes and last change, in ollama.com's order", () => {
  const families = parseLibrary(libraryPage(FAMILIES));
  assert.deepEqual(families.slice(0, 5).map((family) => family.name), ["qwen3.5", "nomic-embed-text", "glm-4.7-flash", "glm-5.3", "gemma4"]);
  assert.deepEqual(families[0], { name: "qwen3.5", tools: true, vision: true, thinking: true, cloud: false, sizes: ["4b", "9b", "27b"], updated: "Oct 13, 2026 5:35 PM UTC" });
  assert.deepEqual(families[1].sizes, [], "28.2M pulls is not a size");
  assert.equal(families[1].tools, false, "an embedding model does not call tools");
  assert.deepEqual([families[3].tools, families[3].cloud], [true, true]);
  assert.deepEqual(families[4].sizes, ["e4b", "12b"]);
  assert.deepEqual(parseLibrary("<html><body>Something else</body></html>"), []);
});

test("a family gives one model per size it shows, its latest when it shows none, never a cloud tag, an MLX build or another quantization", () => {
  assert.equal(contextTokens("256K"), 262144);
  assert.equal(contextTokens("198K"), 202752);
  assert.equal(contextTokens("1M"), 1048576);
  assert.equal(contextTokens("-"), 0);
  assert.deepEqual(downloadSize("17GB - 20GB"), { min: 17 * GB, max: 20 * GB });
  assert.deepEqual(downloadSize("800MB"), { min: 0.8 * GB, max: 0.8 * GB });
  assert.equal(downloadSize("-"), null);

  const rows = parseFamily(familyPage("qwen3.5"), "qwen3.5");
  assert.deepEqual(rows.map((row) => row.tag), ["latest", "4b", "9b", "27b", "9b-mlx", "397b-cloud"], "each row once, from its wide copy");
  assert.deepEqual(familyModels(parseLibrary(libraryPage([QWEN]))[0], rows), [
    { name: "qwen3.5:4b", size: 4.0 * GB, sizeMin: 3.3 * GB, context: 262144, tools: true, vision: true, thinking: true },
    { name: "qwen3.5:9b", size: 7.6 * GB, sizeMin: 6.6 * GB, context: 262144, tools: true, vision: true, thinking: true },
    { name: "qwen3.5:27b", size: 20 * GB, sizeMin: 17 * GB, context: 262144, tools: true, vision: true, thinking: true },
  ], "a tag built two ways is judged by its biggest build");
  assert.deepEqual(familyModels(parseLibrary(libraryPage([GLM]))[0], parseFamily(familyPage("glm-4.7-flash"), "glm-4.7-flash")),
    [{ name: "glm-4.7-flash", size: 19 * GB, context: 202752, tools: true, thinking: true }], "no sizes: the latest, named as Ollama names it");
  assert.deepEqual(familyModels(parseLibrary(libraryPage([CLOUD_ONLY]))[0], parseFamily(familyPage("glm-5.3"), "glm-5.3")), [], "a family only in the cloud has nothing to download");
  assert.deepEqual(parseRecommendations(RECOMMENDATIONS), [{ name: "qwen3.5:4b", vram: 6_000_000_000 }, { name: "gemma4:12b", vram: 11_000_000_000 }], "Ollama's cloud picks run elsewhere");
});

test("the list is read from ollama.com once a day and kept on disk; a family's page is read again only when it changed", async () => {
  const home = tempHome();
  const file = join(home, "ollama-library.json");
  const ollamaCom = site();
  let now = Date.parse("2026-12-02T21:00:00Z");
  let changes = 0;
  const library = new OllamaLibrary({ base: "https://ollama.test", file, fetchImpl: ollamaCom.fetchImpl, now: () => now, onChange: () => { changes += 1; } });

  const first = library.catalog();
  assert.deepEqual(first.map((model) => model.name), LOCAL_CATALOG.map((model) => model.name), "before the first read: the models picked by hand");
  assert.ok(first.every((model) => model.curated && model.about));
  assert.ok(library.reading, "asking for the list started a read");
  await library.reading;
  assert.deepEqual(ollamaCom.state.calls.slice(0, 1), ["/library"]);
  assert.deepEqual(ollamaCom.state.calls.filter((path) => path.startsWith("/library/")).sort(),
    ["/library/gemma4", "/library/glm-4.7-flash", "/library/glm-5.3", "/library/qwen3.5", ...FILLERS.map((family) => `/library/${family.name}`)].sort(), "only the families that call tools");
  assert.ok(ollamaCom.state.calls.includes("/api/experimental/model-recommendations"));
  assert.equal(changes, 1);

  const list = library.catalog();
  assert.deepEqual(list.slice(0, 6).map((model) => model.name), ["qwen3.5:4b", "qwen3.5:9b", "qwen3.5:27b", "glm-4.7-flash", "gemma4:e4b", "gemma4:12b"], "in the library's order");
  assert.deepEqual(list.find((model) => model.name === "qwen3.5:4b"), { name: "qwen3.5:4b", size: 4 * GB, sizeMin: 3.3 * GB, context: 262144, tools: true, vision: true, thinking: true, about: "Qwen, piccolo con ragionamento", curated: true, recommended: true, vram: 6_000_000_000 });
  assert.deepEqual(list.find((model) => model.name === "gemma4:12b"), { name: "gemma4:12b", size: 8 * GB, sizeMin: 7.7 * GB, context: 262144, tools: true, vision: true, thinking: true, recommended: true, vram: 11_000_000_000 }, "a new model needs no hand-written line");
  assert.equal(list.find((model) => model.name === "glm-4.7-flash").about, "Z.ai, agenti e codice", "a model picked by hand keeps its description");
  assert.equal(list.length, 6 + FILLERS.length);

  assert.ok(existsSync(file));
  const offline = new OllamaLibrary({ file, live: false, fetchImpl: () => assert.fail("a stored list is not fetched again") });
  assert.deepEqual(offline.catalog(), list, "after a restart the list read before is there at once");

  ollamaCom.state.calls.length = 0;
  now += 3_600_000;
  library.catalog();
  assert.equal(library.reading, null, "within a day nothing is read again");

  now += 86_400_000;
  ollamaCom.state.families = FAMILIES.map((family) => (family === QWEN ? { ...QWEN, updated: "Dec 2, 2026 6:00 PM UTC" } : family));
  library.catalog();
  await library.reading;
  assert.deepEqual(ollamaCom.state.calls, ["/library", "/library/qwen3.5", "/api/experimental/model-recommendations"], "a day later only what changed is read again");
  assert.equal(changes, 2);

  ollamaCom.state.calls.length = 0;
  ollamaCom.state.down = true;
  now += 86_400_000 + 1;
  library.catalog();
  await library.reading?.catch(() => {});
  assert.deepEqual(library.catalog(), list, "while ollama.com does not answer the list read last stays");
  assert.equal(changes, 2);
  now += 1_000;
  library.catalog();
  assert.equal(library.reading, null, "and it is not asked again at every look");
  ollamaCom.state.down = false;
  now += 3_600_000;
  library.catalog();
  await library.reading;
  assert.equal(changes, 3, "an hour later it is");

  ollamaCom.state.families = [];
  now += 86_400_000 + 1;
  library.catalog();
  await library.reading?.catch(() => {});
  assert.deepEqual(library.catalog(), list, "a library page without its models replaces nothing");
});

test("the machine report hands the panel the library's list for this machine's own Ollama", async () => {
  const library = { catalog: () => [{ name: "gemma4:12b", size: 8 * GB, recommended: true, vram: 11e9 }] };
  const machine = (llm, local) => {
    llm.ollamaHostList = () => [{ url: local ? "http://127.0.0.1:11434" : "https://ollama.com", local }];
    llm.ollamaReport = async (host) => ({ ...host, reachable: true, version: "0.40.19", models: [], loaded: [] });
    return llm.hardware();
  };
  assert.deepEqual((await machine(new LLM({ ollamaUrl: "http://127.0.0.1:11434", library }), true)).catalog.map((model) => model.name), ["gemma4:12b"]);
  assert.deepEqual((await machine(new LLM({ ollamaUrl: "https://ollama.com", library }), false)).catalog, [], "nothing to download onto an Ollama elsewhere");
  assert.deepEqual((await machine(new LLM({ ollamaUrl: "http://127.0.0.1:11434" }), true)).catalog, LOCAL_CATALOG, "without the library, the models picked by hand");
});

test("a new read of the library reaches /api/hardware at once and every open panel hears it", async (t) => {
  const ollamaCom = site();
  const server = http.createServer((req, res) => {
    const { status, body, json } = ollamaCom.answer(new URL(req.url, "http://x").pathname);
    res.writeHead(status, { "Content-Type": json ? "application/json" : "text/html" });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ollama = await fakeOllama(async () => ({ content: "ok" }));
  const home = tempHome();
  const library = new OllamaLibrary({ base: `http://127.0.0.1:${server.address().port}`, file: join(home, "ollama-library.json") });
  const app = startCora({ home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-ollama-library",
    discordToken: "", telegramToken: "", slackToken: "", slackAppToken: "", ollamaUrl: ollama.url, ollamaKey: "", orcaKey: "", cloudUrl: "", cloudKey: "", cloudSpace: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse", botTokenFor: () => "",
    docker: fakeDocker().path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
    ollamaLibrary: library });
  await app.ready;
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    await app.stop();
    await ollama.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "X-Cora": "1", "Content-Type": "application/json" }, body: JSON.stringify({ password: "fixture-password" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const hardware = async () => (await (await fetch(`${base}/api/hardware`, { headers: { "X-Cora": "1", Cookie: cookie } })).json());
  const stream = await fetch(`${base}/api/events`, { headers: { "X-Cora": "1", Cookie: cookie }, signal: abort.signal });
  let events = "";
  (async () => { try { for await (const chunk of stream.body) events += Buffer.from(chunk).toString(); } catch {} })();

  const before = await hardware();
  assert.equal(before.ollama.local, true);
  assert.deepEqual(before.catalog.map((model) => model.name), LOCAL_CATALOG.map((model) => model.name), "the first look, while the library is read");
  await waitFor(() => library.version > 0, { what: "the library is read" });
  await waitFor(() => events.includes("ollama-library"), { what: "open panels hear of the new list" });
  const after = await hardware();
  assert.ok(after.catalog.some((model) => model.name === "gemma4:12b" && model.recommended), "the new list, not the one the panel was handed seconds ago");
  assert.ok(ollamaCom.state.calls.includes("/library/qwen3.5"));
});
