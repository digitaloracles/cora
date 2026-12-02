import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { COMMIT_PATTERN, RELEASE_REPOSITORY, VERSION_PATTERN, newerVersion, readJsonFile, readVersion, removeFile, updatePaths, updatePolicy, writeJsonFile } from "./server-update-state.js";

const exec = promisify(execFile);
const checkInterval = 60 * 60 * 1000;
const maxBytes = 100 * 1024 * 1024;

function bundledRelease(entry) {
  const version = /^v(.+)$/.exec(entry?.tag_name || "")?.[1];
  if (!VERSION_PATTERN.test(version) || entry.draft || entry.prerelease) return null;
  const name = "cora-server-v" + version + ".tar.gz";
  const asset = entry.assets?.find((item) => item.name === name);
  if (!Number.isSafeInteger(asset?.id) || !(asset.size > 0 && asset.size <= maxBytes) || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) return null;
  return { version, asset: asset.id, size: asset.size, digest: asset.digest,
    notes: String(entry.body || "").slice(0, 12000), url: "https://github.com/" + RELEASE_REPOSITORY + "/releases/tag/v" + version };
}

export function releaseSource(request = fetch) {
  const repo = "https://api.github.com/repos/" + RELEASE_REPOSITORY;
  const fromApi = (route, accept) => request(repo + route, {
    headers: { Accept: accept, "X-GitHub-Api-Version": "2022-11-28" },
    redirect: "follow", signal: AbortSignal.timeout(120000),
  });
  return {
    async latest() {
      const response = await fromApi("/releases?per_page=20", "application/vnd.github+json");
      if (!response.ok) throw new Error("GitHub release lookup failed (" + response.status + ")");
      const latest = (await response.json()).map(bundledRelease).filter(Boolean).reduce(
        (best, release) => !best || newerVersion(release.version, best.version) ? release : best, null,
      );
      if (!latest) return null;
      const api = async (path) => {
        const response = await fromApi(path, "application/vnd.github+json");
        if (!response.ok) throw new Error("Cannot verify the release tag (" + response.status + ")");
        return response.json();
      };
      let { object } = await api("/git/ref/tags/v" + latest.version);
      if (object.type === "tag" && COMMIT_PATTERN.test(object.sha)) ({ object } = await api("/git/tags/" + object.sha));
      if (object.type !== "commit" || !COMMIT_PATTERN.test(object.sha)) throw new Error("The release tag must identify a commit");
      return { ...latest, commit: object.sha };
    },
    async download(release, file) {
      const response = await fromApi("/releases/assets/" + release.asset, "application/octet-stream");
      if (!response.ok || !response.body) throw new Error("GitHub release download failed (" + response.status + ")");
      let size = 0;
      const hash = createHash("sha256");
      await pipeline(response.body, async function* (body) {
        for await (const chunk of body) {
          size += chunk.length;
          if (size > release.size) throw new Error("Unexpected release bundle size");
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(file, { flags: "wx", mode: 0o600 }));
      if (size !== release.size || "sha256:" + hash.digest("hex") !== release.digest) throw new Error("Release bundle checksum mismatch");
    },
  };
}

function serviceControl(installation) {
  if (process.platform === "linux") {
    return (command) => exec("systemctl", ["--user", command, installation.unit || "cora.service"], { timeout: 90000 });
  }
  if (process.platform !== "darwin") throw new Error("Unsupported server supervisor");
  const domain = "gui/" + process.getuid();
  const job = domain + "/org.turinglabs.cora";
  const plist = join(process.env.HOME, "Library/LaunchAgents/org.turinglabs.cora.plist");
  return async (command) => {
    if (command === "start") return exec("launchctl", ["bootstrap", domain, plist], { timeout: 30000 });
    try { await exec("launchctl", ["print", job]); } catch (error) { if (error.code === 113) return; throw error; }
    await exec("launchctl", ["bootout", job], { timeout: 90000 });
    for (let attempt = 0; attempt < 30; attempt++) {
      try { await exec("launchctl", ["print", job]); }
      catch (error) { if (error.code === 113) return; throw error; }
      await delay(1000);
    }
    throw new Error("Cora did not stop");
  };
}

async function healthy(installation, expected) {
  const url = "http://127.0.0.1:" + installation.port + "/healthz";
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000), redirect: "error" });
      if (response.ok && await response.text() === "ok" && (!expected ||
        response.headers.get("x-cora-release-version") === expected.version &&
        response.headers.get("x-cora-release-commit") === expected.commit)) return;
    } catch {}
    await delay(1000);
  }
  throw new Error("The running server failed its release health check");
}

function hasActiveTurns(database) {
  const db = new DatabaseSync(database, { readOnly: true });
  try { return Boolean(db.prepare("SELECT 1 FROM traces WHERE status = 'running' LIMIT 1").get()); }
  finally { db.close(); }
}

function snapshotDatabase(database, snapshot) {
  const db = new DatabaseSync(database, { readOnly: true });
  try { db.prepare("VACUUM INTO ?").run(snapshot); }
  finally { db.close(); }
}

async function boxHash(root) {
  const box = join(root, "box");
  const files = await readdir(box).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  if (!files.length) return null;
  const hash = createHash("sha256");
  for (const name of files.sort()) {
    for await (const chunk of createReadStream(join(box, name))) hash.update(chunk);
  }
  return hash.digest("hex").slice(0, 16);
}

function sameRelease(a, b) {
  return a?.version === b?.version && a?.commit === b?.commit;
}

export async function serverUpdateTick({ home, installation, source, service = serviceControl(installation),
  checkHealth = healthy, now = new Date(), run = exec }) {
  const { root, timezone } = installation;
  const paths = updatePaths(home);
  const database = join(home, "cora.db");
  let status = readJsonFile(paths.status) || {};
  const save = (patch) => {
    status = { ...status, ...patch };
    writeJsonFile(paths.status, status);
  };
  const transaction = (record) => writeJsonFile(paths.transaction, record);
  const finish = async (tx, outcome, expected) => {
    save({ result: { id: tx.id, outcome, version: tx.release.version, commit: tx.release.commit, at: new Date().toISOString(), ...(expected ? { restored: expected.version } : {}) } });
    removeFile(paths.transaction);
    await rm(tx.stage, { recursive: true, force: true });
    if (tx.box) await run("docker", ["image", "rm", tx.box.staged]).catch(() => {});
  };
  const recover = async (tx) => {
    if (readJsonFile(paths.request)?.id === tx.id) removeFile(paths.request);
    if (tx.phase === "preparing") return finish(tx, "failed");
    if (tx.phase === "accepted") return finish(tx, "installed");
    await service("stop");
    if (tx.box?.previous) await run("docker", ["tag", tx.box.previous, tx.box.image]);
    const previous = join(tx.stage, "previous");
    if (await stat(previous).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; })) {
      await rm(root, { force: true, recursive: true });
      await rename(previous, root);
    }
    if (tx.phase === "backed-up" || tx.phase === "testing") {
      const replacement = join(home, ".cora-restore-" + tx.id);
      await copyFile(tx.snapshot, replacement);
      for (const ext of ["-wal", "-shm", "-journal"]) await rm(database + ext, { force: true });
      await rename(replacement, database);
    }
    await service("start");
    await checkHealth(installation, tx.previous.commit ? tx.previous : null);
    await finish(tx, "rolled-back", tx.previous);
  };

  const pending = readJsonFile(paths.transaction);
  if (pending) {
    await recover(pending);
    return;
  }
  const request = readJsonFile(paths.request);
  const mode = updatePolicy(paths, installation);
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const hour = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", hourCycle: "h23" }).format(now);
  const scheduled = mode === "automatic" && hour === "03" && status.lastAutomaticDay !== day;
  const elapsed = now.getTime() - (Date.parse(status.checkedAt) || 0);
  const shouldCheck = request || scheduled && (!status.checkFailed || elapsed >= 300000) || mode !== "manual" && elapsed >= checkInterval;
  if (!shouldCheck) return;
  if (await stat(join(root, ".git")).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; })) {
    throw new Error("Server updates cannot replace a Git checkout");
  }
  const current = readVersion(root);
  let latest;
  try {
    latest = await source.latest();
    save({ latest, checkedAt: now.toISOString(), checkFailed: false });
  } catch {
    save({ checkedAt: now.toISOString(), checkFailed: true, ...(request?.action === "install" ? {
      result: { id: request.id, outcome: "failed", version: request.version, commit: request.commit, at: now.toISOString() },
    } : {}) });
    if (request) removeFile(paths.request);
    return;
  }
  const manual = request?.action === "install";
  const failedTarget = sameRelease(status.result, latest) && status.result.outcome !== "installed";
  if (request && !manual) removeFile(paths.request);
  if (manual && !sameRelease(latest, request)) {
    save({ result: { id: request.id, outcome: "release-changed", version: request.version, commit: request.commit, at: new Date().toISOString() } });
    removeFile(paths.request);
    return;
  }
  if (!latest || !newerVersion(latest.version, current.version) || !(manual || scheduled && !failedTarget)) {
    if (manual) removeFile(paths.request);
    if (scheduled) save({ lastAutomaticDay: day });
    return;
  }
  if (!manual && hasActiveTurns(database)) return;

  const id = request?.id || randomUUID();
  const stage = await mkdtemp(join(dirname(root), ".cora-update-"));
  const candidate = join(stage, "candidate");
  const archive = join(stage, "release.tar.gz");
  const backups = join(home, "backups");
  const snapshot = join(backups, "cora-before-update-" + latest.version + "-" + id + ".db");
  const tx = { id, stage, snapshot, release: latest, previous: current, manual, phase: "preparing" };
  try {
    transaction(tx);
    await source.download(latest, archive);
    await mkdir(candidate, { mode: 0o755 });
    await run("tar", ["-xzf", archive, "-C", candidate], { timeout: 120000 });
    if (!sameRelease(readVersion(candidate), latest)) throw new Error("Release bundle identity mismatch");
    const env = Object.fromEntries(["PATH", "HOME", "USER", "LANG", "TMPDIR"].map((key) => [key, process.env[key]]).filter(([, value]) => value));
    await run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: candidate, env, timeout: 300000 });
    const targetBoxHash = await boxHash(candidate);
    if (targetBoxHash !== await boxHash(root) && targetBoxHash && installation.boxImage) {
      const image = installation.boxImage;
      const { stdout } = await run("docker", ["image", "inspect", "--format", "{{.Id}}", image]);
      tx.box = { image, previous: stdout.trim(), staged: "cora-update-stage:" + id };
      transaction(tx);
      await run("docker", ["build", "-q", "--label", "cora.box=" + targetBoxHash, "-t", tx.box.staged, join(candidate, "box")], { timeout: 600000 });
    }
    await mkdir(backups, { mode: 0o700, recursive: true });
    const sourceBackup = join(backups, "cora-source-before-update-" + latest.version + "-" + id + ".tgz");
    const backupInProgress = join(stage, "previous.tgz");
    await run("tar", ["-czf", backupInProgress, "--exclude=./node_modules", "--exclude=.env*", "--exclude=*.log", "-C", root, "."], { timeout: 120000 });
    await copyFile(backupInProgress, sourceBackup);
    await chmod(sourceBackup, 0o600);
    if (!manual && (hasActiveTurns(database) || updatePolicy(paths, installation) !== "automatic")) {
      removeFile(paths.transaction);
      await rm(sourceBackup, { force: true });
      await rm(stage, { recursive: true, force: true });
      if (tx.box) await run("docker", ["image", "rm", tx.box.staged]).catch(() => {});
      return;
    }
    tx.phase = "stopping";
    transaction(tx);
    if (scheduled) save({ lastAutomaticDay: day });
    if (manual) removeFile(paths.request);
    await service("stop");
    snapshotDatabase(database, snapshot);
    await chmod(snapshot, 0o600);
    tx.phase = "backed-up";
    transaction(tx);
    await rename(root, join(stage, "previous"));
    await rename(candidate, root);
    tx.phase = "testing";
    transaction(tx);
    if (tx.box) await run("docker", ["tag", tx.box.staged, tx.box.image]);
    await service("start");
    await checkHealth(installation, latest);
    tx.phase = "accepted";
    transaction(tx);
  } catch (error) {
    if (readJsonFile(paths.transaction)) {
      await recover(readJsonFile(paths.transaction));
    } else {
      save({ result: { id, outcome: "failed", version: latest.version, commit: latest.commit, at: new Date().toISOString() } });
      if (manual) removeFile(paths.request);
      await rm(stage, { recursive: true, force: true });
    }
    console.error("Cora server update failed during " + tx.phase);
    return;
  }
  await finish(tx, "installed");
}

const isMain = (() => {
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isMain) {
  process.umask(0o077);
  const home = resolve(process.argv[2]);
  const installation = readJsonFile(updatePaths(home).installation);
  if (installation) await serverUpdateTick({ home, installation, source: releaseSource() });
}
