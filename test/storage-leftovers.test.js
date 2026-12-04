import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sweepLeftovers } from "../src/storage-leftovers.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";

const DAY = 86400000;
const age = (path, days, now) => { const t = (now - days * DAY) / 1000; utimesSync(path, t, t); };

function world(now) {
  const root = mkdtempSync(join(tmpdir(), "cora-leftovers-"));
  const backups = join(root, "backups"), cliWork = join(root, "cli-work");
  mkdirSync(backups); mkdirSync(join(cliWork, "sub_9f06f82e18d6"), { recursive: true });
  const files = {
    nightly: join(backups, "cora-2026-11-01.db"), brain: join(backups, "brain-2026-11-01.json"),
    oldRelease: join(backups, "buzz-pre-181-20261127T133323-cora.db"), freshRelease: join(backups, "fab-pre-main-20261130T150737-src.tgz"),
    oldRun: join(cliWork, "dsh-02e35888a873.yml"), freshRun: join(cliWork, "mcp-527e8c5e4341.json"), other: join(cliWork, "notes.txt")
  };
  for (const [key, path] of Object.entries(files)) { writeFileSync(path, key.repeat(4096)); age(path, ["freshRelease", "freshRun"].includes(key) ? 0 : 10, now); }
  const oldDir = join(backups, "radix-pre-not81-20261120T110843"); mkdirSync(oldDir); writeFileSync(join(oldDir, "src.tgz"), "x"); age(join(oldDir, "src.tgz"), 10, now); age(oldDir, 10, now);
  // A release folder still being written: its own date is old, a file inside is new.
  const busyDir = join(backups, "nico-pre-not150-20261120T110843"); mkdirSync(busyDir); writeFileSync(join(busyDir, "cora.db"), "x"); age(busyDir, 10, now);
  const grok = join(cliWork, "sub_9f06f82e18d6", "grok-0123456789ab"); mkdirSync(join(grok, "bin"), { recursive: true });
  writeFileSync(join(grok, "bin", "grok-1.2.3"), "g".repeat(65536)); age(join(grok, "bin", "grok-1.2.3"), 14, now); age(join(grok, "bin"), 14, now); age(grok, 14, now);
  const liveGrok = join(cliWork, "sub_9f06f82e18d6", "grok-ba9876543210"); mkdirSync(liveGrok); writeFileSync(join(liveGrok, "prompt.md"), "p");
  const outside = join(root, "outside"); mkdirSync(outside); writeFileSync(join(outside, "keep"), "k");
  const link = join(cliWork, "sub_9f06f82e18d6", "gemini-aaaaaaaaaaaa"); symlinkSync(outside, link);
  return { root, backups, cliWork, files, oldDir, busyDir, grok, liveGrok, outside, link };
}

test("nightly sweep deletes only old release backups and orphaned CLI run folders", () => {
  const now = Date.now();
  const w = world(now); try {
    const preview = sweepLeftovers({ backups: w.backups, cliWork: w.cliWork, now, preview: true });
    assert.equal(preview.backups.entries, 2);
    assert.equal(preview.runs.entries, 2);
    assert.ok(preview.runs.bytes >= 65536);
    assert.ok(existsSync(w.files.oldRelease) && existsSync(w.grok));
    const done = sweepLeftovers({ backups: w.backups, cliWork: w.cliWork, now });
    assert.deepEqual([done.backups.entries, done.runs.entries], [2, 2]);
    for (const gone of [w.files.oldRelease, w.oldDir, w.grok, w.files.oldRun]) assert.ok(!existsSync(gone), gone);
    for (const kept of [w.files.nightly, w.files.brain, w.files.freshRelease, w.busyDir, w.files.freshRun, w.files.other, w.liveGrok, join(w.outside, "keep")]) assert.ok(existsSync(kept), kept);
    assert.deepEqual(sweepLeftovers({ backups: w.backups, cliWork: w.cliWork, now }).backups, { entries: 0, bytes: 0, copies: 0, databases: [] });
    assert.throws(() => sweepLeftovers({ backups: w.backups, cliWork: w.cliWork, backupDays: 0 }), /retention/);
    assert.deepEqual(sweepLeftovers({ backups: join(w.root, "none"), cliWork: join(w.root, "none"), now }).runs, { entries: 0, bytes: 0 });
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("the nightly job runs the sweep and every agent page reports it", async t => {
  const f = await knowledgeWorld({ timezone: "UTC" }); t.after(f.close);
  const { store, scheduler } = f.app;
  const storage = scheduler.storage;
  await storage.pending;
  const change = body => f.request(f.admin, "/api/storage", { method: "PUT", body });
  for (const body of [{ releaseDays: 0 }, { releaseDays: 91 }, { leftovers: "yes" }]) assert.equal((await change(body)).status, 400);
  assert.equal((await change({ grok: false })).status, 400);
  const settings = (await change({ time: "13:10", releaseDays: 3, backups: false, monitor: false })).data.settings;
  assert.equal(settings.grok, true);
  assert.equal(settings.leftovers, true);
  const backups = join(store.home, "backups"), cliWork = join(store.home, "cli-work");
  mkdirSync(backups, { recursive: true }); mkdirSync(cliWork, { recursive: true });
  const now = new Date("2026-11-30T13:10Z");
  const release = join(backups, "buzz-pre-not113-20261126T093817-cora.db"), run = join(cliWork, "codex-0a5e9035ab77.txt");
  writeFileSync(release, "r"); writeFileSync(run, "c");
  age(release, 4, now.getTime()); age(run, 2, now.getTime());
  const agent = store.createAgent({ name: "Nico", brainOwnerId: f.alice.user.id, tools: false, enabled: true });
  const before = await f.request(f.alice, `/api/agents/${agent.id}/cleanup`);
  assert.equal(before.status, 200);
  assert.equal(before.data.space, null);
  assert.equal(before.data.spaceEnabled, true);
  // Released after tonight's backups already ran: the sweep still runs today, once.
  store.setValue("storageSlots", { daily: "2026-11-30" });
  scheduler.tick(new Date("2026-11-30T13:09Z"));
  assert.equal(storage.running, null);
  scheduler.tick(now);
  assert.equal(storage.running.action, "leftovers");
  await storage.pending;
  scheduler.tick(new Date("2026-11-30T13:11Z"));
  assert.equal(storage.running, null);
  assert.deepEqual(store.value("storageSlots"), { daily: "2026-11-30", leftovers: "2026-11-30" });
  assert.ok(!existsSync(release) && !existsSync(run));
  assert.deepEqual(readdirSync(cliWork), []);
  const after = (await f.request(f.alice, `/api/agents/${agent.id}/cleanup`)).data;
  assert.deepEqual([after.space.backups.entries, after.space.runs.entries, after.time, after.releaseDays], [1, 1, "13:10", 3]);
  assert.equal(after.space.error, "");
  assert.equal((await f.request(f.admin, "/api/storage/run", { method: "POST", body: { action: "leftovers", preview: true } })).status, 202);
  await storage.pending;
  assert.equal(storage.status().last.leftovers.preview, true);
  assert.equal((await change({ leftovers: false })).data.settings.leftovers, false);
  assert.equal((await f.request(f.alice, `/api/agents/${agent.id}/cleanup`)).data.spaceEnabled, false);
  assert.ok([403, 404].includes((await f.request(f.alice, "/api/agents/nobody/cleanup")).status));
});

test("only the newest release database copies stay, with their SQLite companions, whatever their age", () => {
  const now = Date.now();
  const root = mkdtempSync(join(tmpdir(), "cora-release-copies-"));
  try {
    const backups = join(root, "backups"), cliWork = join(root, "cli-work");
    mkdirSync(backups);
    const copy = (name, hours) => { const path = join(backups, name); writeFileSync(path, "d".repeat(8192)); age(path, hours / 24, now); return path; };
    const oldest = copy("fab-pre-217-20261201T060657-cora.db", 30), oldestSrc = copy("fab-pre-217-20261201T060657-src.tgz", 30);
    const older = copy("buzz-pre-not142-20261130T123725.db", 20), wal = copy("buzz-pre-not142-20261130T123725.db-wal", 20), shm = copy("buzz-pre-not142-20261130T123725.db-shm", 2);
    const folder = join(backups, "radix-pre-not144-20261130T160743"); mkdirSync(folder); writeFileSync(join(folder, "cora.db"), "f"); age(join(folder, "cora.db"), 10 / 24, now); age(folder, 10 / 24, now);
    const recent = [copy("nico-pre-223-20261201T202621.db", 5), copy("fab-pre-226-20261202T094936.db", 3), copy("fab-pre-060-20261202T134527.db", 1)];
    const nightly = copy("cora-2026-12-02.db", 40);
    const preview = sweepLeftovers({ backups, cliWork, backupDays: 3, backupCopies: 3, now, preview: true });
    assert.deepEqual([preview.backups.entries, preview.backups.copies], [5, 3]);
    assert.ok(existsSync(oldest));
    const done = sweepLeftovers({ backups, cliWork, backupDays: 3, backupCopies: 3, now });
    assert.deepEqual([done.backups.entries, done.backups.copies], [5, 3]);
    for (const gone of [oldest, older, wal, shm, folder]) assert.ok(!existsSync(gone), gone);
    for (const kept of [...recent, nightly, oldestSrc]) assert.ok(existsSync(kept), kept);
    assert.throws(() => sweepLeftovers({ backups, cliWork, backupCopies: 0 }), /copies/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("database copies left in the data root are release copies; the live database and everything else there stay", () => {
  const now = Date.now();
  const home = mkdtempSync(join(tmpdir(), "cora-root-copies-"));
  try {
    const backups = join(home, "backups"), cliWork = join(home, "cli-work");
    mkdirSync(backups);
    const file = (name, days, size = 4096) => { const path = join(home, name); writeFileSync(path, "d".repeat(size)); age(path, days, now); return path; };
    const live = ["cora.db", "cora.db-wal", "cora.db-shm", "cora.db-journal"].map(name => file(name, 30));
    const old = [file("cora.db.bak-not51-20261117-1004", 17), file("cora.db.before-context-documents-20261026T175114Z", 39)];
    const fresh = file("cora.db.bak-not205-20261204-0900", 0, 8192), freshWal = file("cora.db.bak-not205-20261204-0900-wal", 0);
    const others = [file("env.bak-not58-20261117", 17), file("cora.log", 40), file("cora.db.backup-note", 40)];
    const folder = join(home, "cora.db.bak-folder"); mkdirSync(folder); writeFileSync(join(folder, "cora.db"), "f"); age(join(folder, "cora.db"), 20, now); age(folder, 20, now);
    const link = join(home, "cora.db.bak-link"); symlinkSync(live[0], link);
    const release = join(backups, "fab-pre-0.10.0-20261203T140936.db"); writeFileSync(release, "r"); age(release, 1, now);
    // Without the data root the sweep works as before.
    assert.deepEqual(sweepLeftovers({ backups, cliWork, now, preview: true }).backups.databases, []);
    const preview = sweepLeftovers({ backups, cliWork, home, backupDays: 3, backupCopies: 3, now, preview: true });
    assert.deepEqual(preview.backups.databases.map(({ name }) => name).sort(), ["cora.db.bak-not51-20261117-1004", "cora.db.before-context-documents-20261026T175114Z"]);
    assert.ok(preview.backups.databases.every(({ bytes }) => bytes >= 4096));
    assert.equal(preview.backups.entries, 2);
    for (const path of [...live, ...old]) assert.ok(existsSync(path), path);
    const done = sweepLeftovers({ backups, cliWork, home, backupDays: 3, backupCopies: 3, now });
    assert.equal(done.backups.entries, 2);
    for (const gone of old) assert.ok(!existsSync(gone), gone);
    for (const kept of [...live, fresh, freshWal, ...others, folder, link, release]) assert.ok(existsSync(kept), kept);
    // Beyond the newest copies a fresh copy goes too, with its companion; the newer release copy stays.
    age(fresh, 2, now); age(freshWal, 2, now);
    const capped = sweepLeftovers({ backups, cliWork, home, backupDays: 3, backupCopies: 1, now });
    assert.deepEqual([capped.backups.entries, capped.backups.copies], [2, 1]);
    assert.deepEqual(capped.backups.databases, [{ name: "cora.db.bak-not205-20261204-0900", bytes: capped.backups.bytes }]);
    for (const gone of [fresh, freshWal]) assert.ok(!existsSync(gone), gone);
    for (const kept of [...live, ...others, folder, link, release]) assert.ok(existsSync(kept), kept);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
