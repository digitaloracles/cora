import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Boxes, DEFAULT_DESKTOP_MEMORY_GB, DESKTOP_MEMORY_CHOICES_GB, desktopShmBytes, desktopShmSize, normalizeDesktopMemoryGb, parseDesktopMemoryGb } from "../src/box.js";
import { startCora } from "../src/main.js";
import { passKeys, signPass } from "../src/pass.js";
import { Store } from "../src/store.js";
import { fakeDocker, fakeOllama, tempHome, waitFor } from "./helpers.js";
import { panelHarness } from "./panel.js";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;
const all = (node, match) => [...(match(node) ? [node] : []), ...node.children.flatMap((child) => all(child, match))];
const text = (node) => node.textContent.replace(/\s+/g, " ").trim();

function memoryDocker({ initialMemoryBytes = 2 * GIB, initialShmBytes = 1 * GIB } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cora-mem-docker-"));
  const log = join(dir, "calls.log");
  const memFile = join(dir, "mem");
  const shmFile = join(dir, "shm");
  const existsFile = join(dir, "exists");
  writeFileSync(memFile, String(initialMemoryBytes));
  writeFileSync(shmFile, String(initialShmBytes));
  writeFileSync(existsFile, "1");
  const path = join(dir, "docker");
  writeFileSync(path, `#!/bin/sh
echo "$@" >> "${log}"
case "$1" in
  image) echo sha256:test; exit 0 ;;
  network)
    if [ "$2" = "inspect" ]; then
      case "$*" in *enable_icc*) echo false; exit 0 ;; *) echo cora-desktops; exit 0 ;; esac
    fi
    echo ok; exit 0 ;;
  inspect)
    if [ ! -f "${existsFile}" ]; then exit 1; fi
    MEM="$(cat "${memFile}")"
    SHM="$(cat "${shmFile}")"
    printf '{"Running":true,"Status":"running"}\\t{"6080/tcp":[{"HostIp":"127.0.0.1","HostPort":"6081"}],"22/tcp":[{"HostIp":"127.0.0.1","HostPort":"2201"}]}\\tsha256:test\\t/home/agent,/var/lib/cora,\\tcora-desktops\\t%s\\t%s\\n' "$MEM" "$SHM"
    exit 0 ;;
  rm) rm -f "${existsFile}"; echo ok; exit 0 ;;
  run)
    touch "${existsFile}"
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--memory" ]; then
        num="$(echo "$arg" | sed 's/g$//')"
        echo $((num * 1073741824)) > "${memFile}"
      elif [ "$prev" = "--shm-size" ]; then
        case "$arg" in
          *g) num="$(echo "$arg" | sed 's/g$//')"; echo $((num * 1073741824)) > "${shmFile}" ;;
          *m) num="$(echo "$arg" | sed 's/m$//')"; echo $((num * 1048576)) > "${shmFile}" ;;
        esac
      fi
      prev="$arg"
    done
    echo ok; exit 0 ;;
  *) echo ok; exit 0 ;;
esac
`);
  chmodSync(path, 0o755);
  return {
    path,
    calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
    setMissing: () => rmSync(existsFile, { force: true }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("desktop memory parsing, normalization, and proportional /dev/shm sizing", () => {
  assert.equal(parseDesktopMemoryGb(undefined), DEFAULT_DESKTOP_MEMORY_GB);
  assert.equal(parseDesktopMemoryGb(null), DEFAULT_DESKTOP_MEMORY_GB);
  assert.equal(parseDesktopMemoryGb(""), DEFAULT_DESKTOP_MEMORY_GB);
  assert.equal(parseDesktopMemoryGb(1), 1);
  assert.equal(parseDesktopMemoryGb("4"), 4);
  assert.equal(parseDesktopMemoryGb(16), 16);
  for (const bad of [0, -1, 17, 2.5, "2.5", "4g", true, false, {}]) {
    assert.equal(parseDesktopMemoryGb(bad), null, `expected invalid: ${JSON.stringify(bad)}`);
    assert.equal(normalizeDesktopMemoryGb(bad), DEFAULT_DESKTOP_MEMORY_GB);
  }
  assert.equal(desktopShmSize(1), "512m");
  assert.equal(desktopShmBytes(1), 512 * MIB);
  assert.equal(desktopShmSize(2), "1g");
  assert.equal(desktopShmSize(3), "1g");
  assert.equal(desktopShmSize(4), "2g");
  assert.equal(desktopShmBytes(4), 2 * GIB);
  assert.equal(desktopShmSize(8), "2g");
});

test("Boxes passes per-agent --memory and --shm-size and recreates containers on RAM mismatch", async (t) => {
  const dock = memoryDocker({ initialMemoryBytes: 2 * GIB, initialShmBytes: 1 * GIB });
  t.after(dock.cleanup);
  const boxes = new Boxes({ docker: dock.path, image: "cora-box:test", timezone: "UTC", access: () => ({ sshPort: 2201, keys: [] }) });

  const matched = await boxes.inspect("ag_vera", { expectedMemoryGb: 2 });
  assert.equal(matched.memoryGb, 2);
  assert.equal(matched.memoryOutdated, false);
  assert.equal(matched.outdated, false);

  const mismatched = await boxes.inspect("ag_vera", { expectedMemoryGb: 4 });
  assert.equal(mismatched.memoryGb, 2);
  assert.equal(mismatched.memoryOutdated, true);
  assert.equal(mismatched.imageOutdated, false);
  assert.equal(mismatched.outdated, true);

  const upgraded = await boxes.ensure({ id: "ag_vera", name: "Vera", tools: true, enabled: true, desktopMemoryGb: 4 });
  assert.equal(upgraded.memoryGb, 4);
  assert.equal(upgraded.memoryOutdated, false);
  assert.equal(upgraded.outdated, false);
  const runVera = dock.calls().filter((line) => line.startsWith("run ")).at(-1);
  assert.match(runVera, /--shm-size 2g --memory 4g --cpus 2/);

  dock.setMissing();
  await boxes.ensure({ id: "ag_light", name: "Light", tools: true, enabled: true, desktopMemoryGb: 1 });
  const runLight = dock.calls().filter((line) => line.startsWith("run ")).at(-1);
  assert.match(runLight, /--shm-size 512m --memory 1g --cpus 2/);
});

test("legacy SQLite agent rows without desktopMemoryGb load with default 2 GB", () => {
  const home = tempHome();
  const store = new Store(home);
  const created = store.createAgent({ name: "Legacy", tools: true, enabled: true });
  const raw = JSON.parse(store.db.prepare("SELECT data FROM agents WHERE id = ?").get(created.id).data);
  delete raw.desktopMemoryGb;
  store.db.prepare("UPDATE agents SET data = ? WHERE id = ?").run(JSON.stringify(raw), created.id);
  store.close();

  const reloaded = new Store(home);
  const agent = reloaded.agent(created.id);
  assert.equal(agent.desktopMemoryGb, DEFAULT_DESKTOP_MEMORY_GB);
  reloaded.close();
});

test("API validates per-agent desktopMemoryGb, enforces owner-only changes, and recreates only the changed agent's container", async (t) => {
  const keys = passKeys("fixture-desktop-memory-signing-seed-0123456789");
  const ownerIdentity = { sub: "ac_owner", role: "owner", name: "Seb", email: "seb@example.test", emailVerified: true };
  const memberIdentity = { sub: "ac_member", role: "member", name: "Alice", email: "alice@company.test", emailVerified: true };
  const dock = memoryDocker({ initialMemoryBytes: 2 * GIB, initialShmBytes: 1 * GIB });
  const ollama = await fakeOllama(async () => ({ content: "PASS" }));
  const home = tempHome();
  const app = startCora({
    home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-desktop-memory",
    cloudUrl: "https://usecora.test", cloudKey: keys.publicKey, cloudSpace: "memtest",
    discordToken: "", telegramToken: "", ollamaUrl: ollama.url, ollamaKey: "test-key", orcaKey: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse", botTokenFor: () => "",
    brainDatabaseUrl: "", brainEmbedUrl: "", docker: dock.path, startBoxes: false, schedulerTickMs: 3600000,
    ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(async () => {
    await app.stop();
    await ollama.close();
    dock.cleanup();
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const signIn = async (identity) => {
    const pass = signPass(keys.privateKey, { aud: "memtest.usecora.test", ...identity });
    const response = await fetch(`${base}/auth/cloud?${new URLSearchParams({ pass })}`, { redirect: "manual" });
    return response.headers.get("set-cookie")?.split(";")[0] || "";
  };
  const ownerCookie = await signIn(ownerIdentity);
  const call = async (path, { method = "GET", body, cookie = ownerCookie } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };

  assert.equal((await call("/api/access", { method: "PUT", body: { domains: ["@company.test"] } })).status, 200);
  const memberCookie = await signIn(memberIdentity);

  const state = await call("/api/state");
  assert.equal(state.status, 200);
  assert.equal(state.data.boxMemory.defaultGb, DEFAULT_DESKTOP_MEMORY_GB);
  assert.deepEqual(state.data.boxMemory.choicesGb, DESKTOP_MEMORY_CHOICES_GB);
  assert.ok(Number.isInteger(state.data.boxMemory.hostTotalGb) && state.data.boxMemory.hostTotalGb >= 0);

  const vera = await call("/api/agents", { method: "POST", body: { name: "Vera", tools: true, enabled: true } });
  assert.equal(vera.status, 201);
  assert.equal(vera.data.desktopMemoryGb, 2);

  const other = await call("/api/agents", { method: "POST", body: { name: "Nico", tools: true, enabled: true } });
  assert.equal(other.status, 201);
  assert.equal(other.data.desktopMemoryGb, 2);

  // Invalid RAM values are rejected with 400.
  for (const bad of [0, 17, 2.5, "huge", true]) {
    const rejected = await call(`/api/agents/${vera.data.id}`, { method: "PUT", body: { desktopMemoryGb: bad } });
    assert.equal(rejected.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
  }

  // Non-owners cannot create an agent with custom RAM or change an existing agent's RAM.
  const memberCreate = await call("/api/agents", { method: "POST", cookie: memberCookie, body: { name: "Greedy", tools: true, enabled: true, desktopMemoryGb: 8 } });
  assert.equal(memberCreate.status, 403);
  const memberChange = await call(`/api/agents/${vera.data.id}`, { method: "PUT", cookie: memberCookie, body: { desktopMemoryGb: 4 } });
  assert.equal(memberChange.status, 403);

  // Unchanged RAM update does not trigger container recreation.
  const runsBefore = dock.calls().filter((line) => line.startsWith("run ")).length;
  const untouched = await call(`/api/agents/${vera.data.id}`, { method: "PUT", body: { personality: "Same RAM" } });
  assert.equal(untouched.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(dock.calls().filter((line) => line.startsWith("run ")).length, runsBefore);

  // Owner raising Vera's RAM to 4 GB recreates only Vera's container with --memory 4g --shm-size 2g.
  const raised = await call(`/api/agents/${vera.data.id}`, { method: "PUT", body: { desktopMemoryGb: 4 } });
  assert.equal(raised.status, 200);
  assert.equal(raised.data.desktopMemoryGb, 4);
  await waitFor(() => dock.calls().some((line) => line.startsWith("run ") && line.includes(`cora-box-${vera.data.id}`) && line.includes("--memory 4g")), { what: "Vera recreated with 4g" });
  const veraRun = dock.calls().filter((line) => line.startsWith("run ") && line.includes(`cora-box-${vera.data.id}`)).at(-1);
  assert.match(veraRun, /--shm-size 2g --memory 4g --cpus 2/);
  assert.equal(dock.calls().some((line) => line.startsWith("run ") && line.includes(`cora-box-${other.data.id}`) && line.includes("--memory 4g")), false);
  assert.equal(app.store.agent(other.data.id).desktopMemoryGb, 2);

  // Activity log records the RAM change.
  const feed = await call("/api/activity?limit=20");
  assert.equal(feed.status, 200);
  assert.ok((feed.data.items || feed.data).some((entry) => entry.agentId === vera.data.id && /memoria desktop: 4 GB/.test(entry.text)));
});

test("panel Brain -> Computer shows Memoria RAM for owner/member and Desktop tab reflects active RAM and memory-change banner", async () => {
  const requests = [];
  const fetch = async (url, { method = "GET", body } = {}) => {
    requests.push({ url, method, body: body ? JSON.parse(body) : undefined });
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const baseState = {
    credentials: [], subscriptions: [], agents: [], keys: {}, providers: {}, models: [],
    settings: { defaultModel: "deepseek/deepseek-flash" },
    boxImage: { name: "cora-box:test", ready: true },
    boxMemory: { defaultGb: 2, choicesGb: [1, 2, 3, 4, 6, 8, 12, 16], hostTotalGb: 30 },
  };
  const agent = {
    id: "ag_vera", name: "Vera", tools: true, enabled: true, desktopMemoryGb: 4,
    model: "deepseek/deepseek-flash", effort: "",
    box: { exists: true, running: true, outdated: false, imageOutdated: false, memoryOutdated: false, memoryGb: 4 },
  };

  // Owner view in Brain -> Computer
  const ownerPanel = panelHarness({ fetch });
  ownerPanel.run(`globalThis.Event = class { constructor(type, init = {}) { this.type = type; this.bubbles = Boolean(init.bubbles); } };
    S.data = ${JSON.stringify({ ...baseState, currentUser: { id: "u_owner", role: "owner" } })};
    location.hash = "#/agent/ag_vera/cervello/computer";`);
  const ownerWs = ownerPanel.run("brainTab")(agent);
  const memSelect = all(ownerWs, (node) => node.tagName === "select" && node.attributes.name === "desktopMemoryGb")[0];
  assert.ok(memSelect, "Memoria RAM select is rendered");
  assert.equal(memSelect.value, "4");
  assert.equal(Boolean(memSelect.disabled), false);
  assert.match(text(ownerWs), /30 GB sul server/);

  // Toggling tools off disables Memoria RAM select
  const toolsInput = all(ownerWs, (node) => node.tagName === "input" && node.attributes.name === "tools")[0];
  toolsInput.checked = false;
  for (const fn of toolsInput.listeners.change || []) fn({ target: toolsInput });
  assert.equal(memSelect.disabled, true);
  toolsInput.checked = true;
  for (const fn of toolsInput.listeners.change || []) fn({ target: toolsInput });
  assert.equal(memSelect.disabled, false);

  // Member view disables Memoria RAM select and explains owner-only restriction
  const memberPanel = panelHarness({ fetch });
  memberPanel.run(`S.data = ${JSON.stringify({ ...baseState, currentUser: { id: "u_member", role: "member" } })};
    location.hash = "#/agent/ag_vera/cervello/computer";`);
  const memberWs = memberPanel.run("brainTab")(agent);
  const memberMemSelect = all(memberWs, (node) => node.tagName === "select" && node.attributes.name === "desktopMemoryGb")[0];
  assert.ok(memberMemSelect);
  assert.equal(memberMemSelect.disabled, true);
  assert.match(text(memberWs), /Solo il proprietario dello spazio può cambiare la memoria del desktop/);

  // Desktop tab shows 4 GB RAM badge and memory-only outdated banner with Applica
  const [desktopNode] = await ownerPanel.run("desktopTab")({
    ...agent,
    box: { exists: true, running: true, outdated: true, imageOutdated: false, memoryOutdated: true, memoryGb: 2 },
  });
  const desktopText = text(desktopNode);
  assert.match(desktopText, /2 GB RAM/);
  assert.match(desktopText, /La memoria del desktop è stata impostata a 4 GB/);
  assert.match(desktopText, /Applica/);
  assert.doesNotMatch(desktopText, /C'è una versione nuova del desktop/);
});
