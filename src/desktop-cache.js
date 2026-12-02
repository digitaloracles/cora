import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runProcess } from "./box.js";

const worker = readFileSync(new URL("./desktop-cache.py", import.meta.url));
const workerHash = createHash("sha256").update(worker).digest("hex");
const KEEP_FILE = "$HOME/.local/state/cora/keep-work.json";

/**
 * The ~/work folders an agent's routines and reminders name. A routine reads its templates and scripts on schedule
 * without changing them, so they look idle; the desktop keeps every folder listed here, however old.
 */
export function routineFolders(routines) {
  const names = new Set();
  for (const routine of routines) {
    for (const match of JSON.stringify(routine).matchAll(/(?:\/home\/agent\/work|~\/work|\$HOME\/work|\$\{HOME\}\/work)\/([^\s/"'`\\)*?<>|;,]+)/g)) {
      names.add(match[1]);
      const bare = match[1].replace(/[.:]+$/, "");
      if (bare) names.add(bare);
    }
  }
  return [...names].sort();
}

// Only reconcile worker availability here. Each desktop keeps its own clock and receipt.
export class DesktopCache {
  constructor({ store, boxes, docker, log }) {
    Object.assign(this, { store, boxes, docker, log });
    this.folder = join(store.home, "desktop-cache-policy");
    mkdirSync(this.folder, { recursive: true, mode: 0o755 });
    chmodSync(this.folder, 0o755);
    this.publish("worker.py", worker);
    this.writePolicy();
    this.nextCheck = 0;
    this.checked = new Map();
    this.queue = Promise.resolve();
  }

  publish(name, content) {
    const target = join(this.folder, name);
    const temp = target + ".new";
    writeFileSync(temp, content, { mode: 0o644 });
    chmodSync(temp, 0o644);
    renameSync(temp, target);
  }

  // The desktop worker reads this file every few seconds: the switch and how many idle days its rules wait.
  policy() {
    const saved = this.store.value("storagePolicy", {}) || {};
    return JSON.stringify({ enabled: saved.desktopCache !== false, cacheDays: saved.cacheDays ?? 7, workDays: saved.workDays ?? 14 });
  }

  writePolicy() {
    this.publish("policy", this.policy());
  }

  tick(now) {
    if (now < this.nextCheck) return;
    this.nextCheck = now + 60000;
    if (this.checking) return;
    this.checking = this.sync().finally(() => { this.checking = null; });
    this.checking.catch(error => this.log({ type: "error", text: error.message }));
  }

  sync() {
    const job = this.queue.then(() => this.reconcile());
    this.queue = job.catch(() => {});
    return job;
  }

  async reconcile() {
    const agents = this.store.agents();
    if (!agents.length) return;
    const enabled = this.store.value("storagePolicy", {})?.desktopCache !== false;
    const policy = this.policy();
    const list = await runProcess(this.docker, ["ps", "--filter", "label=cora.agent", "--format", '{{.Names}}|{{.Label "cora.desktop-cache"}}'], { timeoutMs: 15000 });
    if (list.code !== 0) throw new Error("Desktop cache cleanup: Docker inventory unavailable");
    const known = new Map(agents.map(agent => [this.boxes.name(agent.id), agent]));
    const boxes = list.stdout.toString().trim().split("\n")
      .map(line => line.split("|")).filter(([name]) => known.has(name));
    const native = new Set(boxes.filter(([, kind]) => kind === "native").map(([name]) => name));
    if (!boxes.length) { this.checked.clear(); return; }
    const states = await runProcess(this.docker, ["inspect", "--format", "{{.Name}}|{{.State.StartedAt}}|{{.State.Running}}", ...boxes.map(([name]) => name)], { timeoutMs: 15000 });
    if (states.code !== 0) throw new Error("Desktop cache cleanup: could not read desktop status");
    const now = Date.now();
    const current = new Map(this.checked);
    this.checked.clear();
    const failures = [];
    for (const line of states.stdout.toString().trim().split("\n")) {
      const [name, startedAt, running] = line.split("|");
      const agent = known.get(name.replace(/^\//, ""));
      if (!agent || running !== "true") continue;
      const supervised = native.has(name.replace(/^\//, ""));
      const keep = JSON.stringify(routineFolders(this.store.routines?.(agent.id) || []));
      const signature = startedAt + ":" + (supervised ? workerHash : policy) + ":" + keep;
      const previous = current.get(agent.id);
      if (previous?.signature === signature && now < previous.checkAfter) {
        this.checked.set(agent.id, previous);
        continue;
      }
      // The list goes in before the worker (re)starts: a worker without it never removes work folders.
      const listed = (await runProcess(this.docker, this.boxes.execArgs(agent.id, ["sh", "-c", `mkdir -p "$HOME/.local/state/cora" && tee "${KEEP_FILE}.new" > /dev/null && mv -f "${KEEP_FILE}.new" "${KEEP_FILE}"`]), { input: keep, timeoutMs: 15000, maxBytes: 1024 })).code === 0;
      const started = supervised ? await this.refresh(agent, enabled) : (await runProcess(this.docker, this.boxes.execArgs(agent.id, ["python3", "-I", "-", ...(enabled ? ["on", policy] : ["off"])]), { input: worker, timeoutMs: 45000, maxBytes: 2048 })).code === 0;
      const ok = listed && started;
      if (!ok) failures.push(agent.id);
      else this.checked.set(agent.id, { signature, checkAfter: now + 15 * 60000 });
    }
    if (failures.length) throw new Error("Desktop cache cleanup: " + failures.join(", "));
  }

  // A supervised desktop worker loads its code once: when Cora ships a new one, ask the old worker to stop and supervisord starts the new file.
  // When supervisord gave up on it, Cora starts a detached worker so the desktop is still cleaned until the next restart.
  async refresh(agent, enabled) {
    const read = await runProcess(this.docker, this.boxes.execArgs(agent.id, ["sh", "-c", 'cat "$HOME/.local/state/cora/desktop-cache.version" 2>/dev/null; echo; if ps -eo args | grep -q "[d]esktop-cache/worker.py desktop"; then echo running; fi']), { timeoutMs: 10000, maxBytes: 256 });
    if (read.code !== 0) return false;
    const [version, running] = read.stdout.toString().split("\n").map(line => line.trim());
    if (running !== "running") {
      const start = await runProcess(this.docker, this.boxes.execArgs(agent.id, ["python3", "-I", "-", ...(enabled ? ["on", this.policy()] : ["off"])]), { input: worker, timeoutMs: 45000, maxBytes: 2048 });
      return start.code === 0;
    }
    if (version === workerHash) return true;
    const stop = await runProcess(this.docker, this.boxes.execArgs(agent.id, ["python3", "-I", "-", "off"]), { input: worker, timeoutMs: 45000, maxBytes: 2048 });
    return stop.code === 0;
  }
}
