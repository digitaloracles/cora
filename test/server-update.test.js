import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { newerVersion, readJsonFile, readVersion, updatePaths, writeJsonFile } from "../src/server-update-state.js";
import { releaseSource, serverUpdateTick } from "../src/server-update-worker.js";
import { ServerUpdates } from "../src/server-updates.js";

const releaseOne = { version: "0.5.0", commit: "a".repeat(40) };
const releaseTwo = { version: "0.6.0", commit: "b".repeat(40), notes: "Release two" };
const releaseThree = { version: "0.6.1", commit: "c".repeat(40), notes: "Release three" };
const nightly = new Date("2026-12-03T02:10:00.000Z");

function tree(path, release) {
  mkdirSync(path, { recursive: true });
  const pkg = { name: "cora-update-fixture", version: release.version };
  writeJsonFile(join(path, "package.json"), pkg);
  writeJsonFile(join(path, "package-lock.json"), { ...pkg, lockfileVersion: 3, packages: { "": pkg } });
  writeJsonFile(join(path, ".cora-release.json"), release);
}

function fixture(t, { lockedMode = null } = {}) {
  const temp = mkdtempSync(join(tmpdir(), "cora-server-update-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "cora"), home = join(temp, "data"), dbPath = join(home, "cora.db");
  tree(root, releaseOne);
  mkdirSync(join(home, "server-updates"), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE traces (status TEXT); CREATE TABLE records (message TEXT); INSERT INTO records VALUES ('keep me')");
  db.close();
  writeFileSync(join(home, "asset.txt"), "keep the asset");
  const installation = { root, port: 4370, timezone: "Europe/Rome", lockedMode };
  const paths = updatePaths(home);
  writeJsonFile(paths.installation, installation);
  const panel = new ServerUpdates({ root, home });
  const actions = [];
  let latest = releaseTwo;
  const source = {
    latest: async () => latest,
    download: async (release, file) => {
      const candidate = join(temp, release.version);
      tree(candidate, release);
      const bundle = join(temp, release.version + ".tgz");
      execFileSync("tar", ["-czf", bundle, "-C", candidate, "."]);
      copyFileSync(bundle, file);
    },
  };
  const service = async (command) => { actions.push(command); };
  const checkHealth = async (_installation, expected) => {
    assert.deepEqual(readVersion(root), { version: expected.version, commit: expected.commit });
    if (expected.version === releaseThree.version) {
      const candidate = new DatabaseSync(dbPath);
      candidate.exec("UPDATE records SET message = 'candidate startup write'");
      candidate.close();
      throw new Error("expected fixture failure");
    }
  };
  const tick = (now = nightly, options = {}) => serverUpdateTick({
    home, installation: readJsonFile(paths.installation), source, service, checkHealth, now, ...options,
  });
  return { root, home, paths, actions, panel, tick, dbPath, release: (entry) => { latest = entry; } };
}

test("a confirmed release installs, and a failed candidate restores the code and SQLite snapshot", async (t) => {
  const f = fixture(t);
  await f.tick();
  assert.equal(f.panel.view().available, true);
  assert.throws(() => f.panel.request("install", { ...releaseTwo, commit: releaseThree.commit }), { status: 409 });
  f.panel.request("install", releaseTwo);
  assert.throws(() => f.panel.request("install", releaseTwo), { status: 409 });
  await f.tick();
  assert.deepEqual(readVersion(f.root), { version: releaseTwo.version, commit: releaseTwo.commit });
  assert.equal(readJsonFile(f.paths.status).result.outcome, "installed");
  assert.deepEqual(f.actions, ["stop", "start"]);

  f.release(releaseThree);
  const updated = new ServerUpdates({ home: f.home, root: f.root });
  updated.request("check", {});
  await f.tick();
  updated.request("install", releaseThree);
  await f.tick();
  assert.deepEqual(readVersion(f.root), { version: releaseTwo.version, commit: releaseTwo.commit });
  assert.deepEqual(f.actions, ["stop", "start", "stop", "start", "stop", "start"]);
  const db = new DatabaseSync(f.dbPath);
  assert.equal(db.prepare("SELECT message FROM records").get().message, "keep me");
  db.close();
  assert.equal(readFileSync(join(f.home, "asset.txt"), "utf8"), "keep the asset");
  assert.equal(readJsonFile(f.paths.status).result.outcome, "rolled-back");
  assert.equal(readJsonFile(f.paths.status).result.restored, "0.6.0");
  assert.equal(existsSync(f.paths.transaction), false);
});

test("a legacy notification lock stays effective until the owner selects a mode", async (t) => {
  const f = fixture(t, { lockedMode: "notify" });
  writeJsonFile(f.paths.policy, { mode: "automatic" });
  await f.tick();
  assert.equal(f.panel.view().mode, "notify");
  assert.equal(f.panel.view().available, true);
  assert.deepEqual(f.actions, []);
  f.panel.setMode("automatic");
  assert.equal(f.panel.view().mode, "automatic");
  assert.equal(Object.hasOwn(readJsonFile(f.paths.installation), "lockedMode"), false);
  await f.tick();
  assert.deepEqual(f.actions, ["stop", "start"]);
});

test("manual mode stays idle and automatic mode updates within the local nightly window", async (t) => {
  const f = fixture(t);
  f.panel.setMode("manual");
  await f.tick();
  assert.equal(f.panel.view().latest, null);
  f.panel.request("check", {});
  await f.tick();
  assert.equal(f.panel.view().available, true);
  assert.deepEqual(f.actions, []);
  f.panel.setMode("automatic");
  await f.tick(new Date("2026-12-03T01:58:00.000Z"));
  assert.deepEqual(f.actions, []);
  await f.tick();
  assert.deepEqual(f.actions, ["stop", "start"]);
  f.release(releaseThree);
  await f.tick(new Date("2026-12-03T02:47:00.000Z"));
  assert.deepEqual(f.actions, ["stop", "start"]);
});

test("an install request never substitutes a newer release", async (t) => {
  const f = fixture(t);
  await f.tick();
  f.panel.request("install", releaseTwo);
  f.release(releaseThree);
  await f.tick();
  assert.equal(readJsonFile(f.paths.status).result.outcome, "release-changed");
  assert.deepEqual(f.actions, []);
});

test("the release source skips drafts and prereleases, pins the tag commit and checks asset bytes", async (t) => {
  const f = fixture(t);
  const data = Buffer.from("fixture release");
  const asset = (version) => ({ id: 44, name: "cora-server-v" + version + ".tar.gz", size: data.length, digest: "sha256:" + createHash("sha256").update(data).digest("hex") });
  const api = async (url) => {
    if (url.includes("?per_page")) return Response.json([
      { tag_name: "v0.7.0", assets: [asset("0.7.0")], draft: true },
      { tag_name: "v0.8.0", assets: [asset("0.8.0")], prerelease: true },
      { tag_name: "v0.6.0", assets: [asset("0.6.0")], target_commitish: "main" },
    ]);
    if (url.endsWith("/git/ref/tags/v0.6.0")) return Response.json({ object: { type: "tag", sha: "d".repeat(40) } });
    if (url.endsWith("/git/tags/" + "d".repeat(40))) return Response.json({ object: { type: "commit", sha: releaseTwo.commit } });
    assert.ok(url.endsWith("/releases/assets/44"));
    return new Response(data);
  };
  const source = releaseSource(api);
  const release = await source.latest();
  assert.equal(release.commit, releaseTwo.commit);
  assert.equal(newerVersion("0.10.0", "0.9.9"), true);
  const verified = join(f.home, "verified");
  await source.download(release, verified);
  assert.deepEqual(readFileSync(verified), data);
  await assert.rejects(source.download({ ...release, digest: "sha256:" + "0".repeat(64) }, join(f.home, "rejected")), /checksum mismatch/);
});

test("an owner install restarts with a running turn and keeps its checkpoint", async (t) => {
  const f = fixture(t);
  await f.tick();
  f.panel.request("install", releaseTwo);
  const db = new DatabaseSync(f.dbPath);
  db.exec("INSERT INTO traces VALUES ('running')");
  db.close();
  await f.tick(nightly, {
    service: async (action) => {
      f.actions.push(action);
      const tx = readJsonFile(f.paths.transaction);
      const running = new ServerUpdates({ root: f.root, home: f.home });
      assert.equal(running.manualRestart(), true);
      assert.equal(tx.phase, action === "stop" ? "stopping" : "testing");
      if (action === "start") {
        const saved = new DatabaseSync(tx.snapshot, { readOnly: true });
        try { assert.equal(saved.prepare("SELECT status FROM traces").get().status, "running"); }
        finally { saved.close(); }
      }
    },
  });
  assert.deepEqual(f.actions, ["stop", "start"]);
  assert.equal(readJsonFile(f.paths.status).result.outcome, "installed");
  assert.equal(new ServerUpdates({ root: f.root, home: f.home }).manualRestart(), false);
});

test("automatic updates wait if a turn is active now or starts while the release is prepared", async (t) => {
  const f = fixture(t);
  f.panel.setMode("automatic");
  const db = new DatabaseSync(f.dbPath);
  t.after(() => db.close());
  db.exec("INSERT INTO traces VALUES ('running')");
  const withActiveTurnDuringPreparation = async (command, args, options) => {
    if (command === "npm") db.exec("UPDATE traces SET status = 'running'");
    return { stdout: execFileSync(command, args, options) };
  };
  await f.tick(nightly, { run: () => assert.fail("automatic preparation while a turn is active") });
  assert.deepEqual(f.actions, []);
  db.exec("UPDATE traces SET status = 'done'");
  await f.tick(nightly, { run: withActiveTurnDuringPreparation });
  assert.deepEqual(f.actions, []);
  assert.equal(existsSync(f.paths.transaction), false);
  assert.equal(readJsonFile(f.paths.status).lastAutomaticDay, undefined);
  db.exec("UPDATE traces SET status = 'done'");
  await f.tick();
  assert.deepEqual(f.actions, ["stop", "start"]);
  assert.equal(readJsonFile(f.paths.status).result.outcome, "installed");
});

test("the installed runner switches atomically to the accepted release implementation", async (t) => {
  const f = fixture(t);
  const runner = join(dirname(f.paths.installation), "runner");
  const worker = "server-update-worker.js";
  const entry = join(runner, worker);
  mkdirSync(runner);
  writeJsonFile(join(runner, "package.json"), { type: "module" });
  writeFileSync(entry, "throw new Error('stale worker');");
  mkdirSync(join(f.root, "src"));
  for (const file of [worker, "server-update-state.js"]) {
    copyFileSync(new URL("../src/" + file, import.meta.url), join(f.root, "src", file));
  }
  f.panel.refreshRunner();
  f.panel.refreshRunner();

  const stage = mkdtempSync(join(f.home, "accepted-"));
  writeJsonFile(f.paths.transaction, { id: "accepted-fixture", phase: "accepted", stage, release: releaseOne });
  execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", entry, f.home]);
  assert.equal(readJsonFile(f.paths.status).result.outcome, "installed");
  assert.equal(existsSync(f.paths.transaction), false);
});

test("the next worker run rolls back an interrupted switch", async (t) => {
  const f = fixture(t);
  const stage = mkdtempSync(join(f.home, "interrupted-"));
  const oldDatabase = join(f.home, "previous.db");
  copyFileSync(f.dbPath, oldDatabase);
  renameSync(f.root, join(stage, "previous"));
  tree(f.root, releaseTwo);
  writeJsonFile(f.paths.transaction, {
    id: "interrupted-fixture", phase: "testing", stage, snapshot: oldDatabase, release: releaseTwo, previous: releaseOne,
  });
  await f.tick();
  assert.deepEqual(readVersion(f.root), releaseOne);
  assert.deepEqual(f.actions, ["stop", "start"]);
  assert.equal(readJsonFile(f.paths.status).result.outcome, "rolled-back");
  assert.equal(existsSync(f.paths.transaction), false);
});
