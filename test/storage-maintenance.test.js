import assert from "node:assert/strict";
import { test } from "node:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { knowledgeWorld } from "./knowledge-fixtures.js";
import { rotateBackups, retainedArtifactTrees } from "../src/storage-backups.js";

test("owner storage API, native scheduler, restart slots and fail-closed backup rotation", async t => {
  const f = await knowledgeWorld({ timezone: "UTC" }); t.after(f.close);
  const { store, scheduler } = f.app;
  const storage = scheduler.storage;
  await storage.pending;
  for (const [path, method] of [["/api/storage", "GET"], ["/api/storage/sample?hour=2026-11-25T13", "GET"], ["/api/storage", "PUT"], ["/api/storage/run", "POST"]]) {
    assert.equal((await f.request(f.alice, path, { method })).status, 403);
  }
  const change = body => f.request(f.admin, "/api/storage", { method: "PUT", body });
  for (const body of [{ keep: 0 }, { keep: 2.5 }, { time: "24:11" }, { automatic: "yes" }, { path: "/" }]) {
    assert.equal((await change(body)).status, 400);
  }
  assert.equal((await change({ keep: 2, time: "13:10", automatic: true, monitor: false })).data.settings.keep, 2);
  const desktopPolicy = join(store.home, "desktop-cache-policy", "policy");
  const written = () => JSON.parse(readFileSync(desktopPolicy, "utf8"));
  assert.deepEqual(written(), { enabled: true, cacheDays: 7, workDays: 14 });
  assert.equal((await change({ desktopCache: "false" })).status, 400);
  for (const enabled of [false, true]) {
    assert.equal((await change({ desktopCache: enabled })).data.settings.desktopCache, enabled);
    assert.equal(written().enabled, enabled);
  }
  for (const body of [{ cacheDays: 0 }, { cacheDays: 366 }, { workDays: 3 }, { workDays: 366 }, { workDays: 7.5 }, { releaseKeep: 0 }, { releaseKeep: 91 }]) {
    assert.equal((await change(body)).status, 400, JSON.stringify(body));
  }
  const tuned = (await change({ cacheDays: 10, workDays: 0, releaseKeep: 5 })).data.settings;
  assert.deepEqual([tuned.cacheDays, tuned.workDays, tuned.releaseKeep], [10, 0, 5]);
  assert.deepEqual(written(), { enabled: true, cacheDays: 10, workDays: 0 });
  assert.equal((await change({ workDays: 14, cacheDays: 7, releaseKeep: 3 })).status, 200);
  const folder = join(store.home, "backups");
  mkdirSync(folder, { recursive: true });
  const sample = { pages: [], revisions: [], notes: [], state: [] };
  const days = ["2026-11-18", "2026-11-21", "2026-11-25"];
  for (const day of days) {
    await scheduler.backup(day);
    const data = day === days[0] ? sample : { owners: [{ id: "alice", data: sample }] };
    writeFileSync(join(folder, `brain-${day}.json`), JSON.stringify({ ...data, at: day + "T03:00:00Z" }));
  }
  const release = join(folder, "release-2026-11-18.db");
  writeFileSync(release, "release backup");
  const originals = readdirSync(folder).sort();
  const opts = { folder, day: days[2], keep: 2, timezone: "UTC", brain: true, preview: true };
  assert.equal(rotateBackups(opts).expired, 2);
  assert.deepEqual(readdirSync(folder).sort(), originals);
  const newest = join(folder, "brain-" + days[2] + ".json");
  const bytes = readFileSync(newest);
  renameSync(newest, newest + ".saved");
  const apply = () => rotateBackups({ ...opts, preview: false });
  assert.throws(apply, /missing/);
  symlinkSync(release, newest);
  assert.throws(apply, /Invalid nightly backup/);
  renameSync(newest + ".saved", newest);
  writeFileSync(newest, "{}");
  assert.throws(apply);
  assert.deepEqual(readdirSync(folder).sort(), originals);
  writeFileSync(newest, bytes);
  const db = join(folder, "cora-" + days[2] + ".db");
  copyFileSync(db, db + ".saved");
  writeFileSync(db, "broken database");
  assert.throws(apply);
  assert.ok(existsSync(join(folder, "cora-" + days[0] + ".db")));
  renameSync(db + ".saved", db);
  assert.ok(retainedArtifactTrees(folder) instanceof Set);
  scheduler.tick(new Date("2026-11-25T13:09Z"));
  assert.equal(storage.running, null);
  scheduler.tick(new Date("2026-11-25T13:10Z"));
  assert.equal(storage.running.action, "backups");
  assert.equal((await f.request(f.admin, "/api/storage/run", { method: "POST", body: { action: "grok", preview: true } })).status, 409);
  await storage.pending;
  assert.equal(storage.status().last.backups.result.expired, 2);
  assert.deepEqual(readdirSync(folder).sort(), originals.filter(name => !name.includes(days[0]) || name.startsWith("release")));
  scheduler.tick(new Date("2026-11-25T13:11Z"));
  assert.equal(storage.running, null);
  assert.equal(store.value("storageSlots").daily, days[2]);
  await change({ automatic: false, monitor: true });
  scheduler.tick(new Date("2026-11-26T13:10Z"));
  assert.equal(storage.running, null);
  const response = await f.request(f.admin, "/api/storage/run", { method: "POST", body: { action: "grok", preview: true } });
  assert.equal(response.status, 202);
  await storage.pending;
  assert.equal(storage.status().last.grok.result.copies, 0);
  assert.equal((await f.request(f.admin, "/api/storage/run", { method: "POST", body: { action: "unsafe", preview: true } })).status, 400);
  await change({ sampleDays: 1 });
  const measurement = { available: 100, scopes: {}, unavailable: [] };
  for (const hour of ["2026-11-24T10", "2026-11-25T09", "2026-11-25T10"]) {
    storage.recordSample(new Date(hour + ":00Z"), measurement, 1);
  }
  assert.deepEqual(storage.status().hours, ["2026-11-25T09", "2026-11-25T10"]);
  assert.deepEqual((await f.request(f.admin, "/api/storage/sample?hour=2026-11-25T09")).data, measurement);
  assert.equal((await f.request(f.admin, "/api/storage/sample?hour=2026-11-24T10")).status, 404);
});

test("turn retention follows the storage policy and 0 keeps every turn", async t => {
  const f = await knowledgeWorld({ timezone: "UTC" }); t.after(f.close);
  const { store } = f.app;
  const change = body => f.request(f.admin, "/api/storage", { method: "PUT", body });
  assert.equal((await f.request(f.admin, "/api/storage")).data.settings.turns, 300);
  for (const turns of [-1, 49, 100001, 2.5, "0", null]) assert.equal((await change({ turns })).status, 400);
  const agentId = "ag_keep";
  const add = (count, from) => {
    for (let i = 0; i < count; i++) {
      store.saveTrace({ id: `tr_keep${from + i}`, agentId, kind: "chat", startedAt: new Date(Date.UTC(2026, 10, 1) + (from + i) * 1000).toISOString(), endedAt: null, status: "running", steps: [], tools: [] });
    }
  };
  const count = () => store.stmt("SELECT COUNT(*) AS n FROM traces WHERE agent_id = ?").get(agentId).n;
  const before = count();
  add(120, 0);
  assert.equal((await change({ turns: 0 })).data.settings.turns, 0);
  store.pruneTraces(agentId);
  assert.equal(count(), before + 120);
  assert.equal((await change({ turns: 50 })).data.settings.turns, 50);
  store.pruneTraces(agentId);
  assert.equal(count(), 50);
  assert.equal(store.stmt("SELECT MIN(started_at) AS at FROM traces WHERE agent_id = ?").get(agentId).at, new Date(Date.UTC(2026, 10, 1) + 70000).toISOString());
});

test("the plan reasoning cleanup runs from the Banco and with the nightly jobs, never as a setting", async t => {
  const f = await knowledgeWorld({ timezone: "UTC" }); t.after(f.close);
  const { store, scheduler } = f.app;
  const storage = scheduler.storage;
  await storage.pending;
  const change = body => f.request(f.admin, "/api/storage", { method: "PUT", body });
  assert.equal((await change({ database: false })).status, 400);
  assert.equal((await f.request(f.admin, "/api/storage")).data.settings.database, true);
  const agent = store.createAgent({ name: "Nico", brainOwnerId: f.alice.user.id, tools: false, enabled: true });
  const plan = store.plans.create("800000000000000093", agent.id, { name: "Old work", items: ["Step"] });
  const orphan = () => store.db.prepare("INSERT INTO thread_plan_reasoning (plan_id, task_id, task_text, trace_id, step) VALUES (?, ?, ?, ?, ?)")
    .run(plan.id, plan.items[0].id, "Step", "tr_deleted", JSON.stringify({ at: 1, type: "thinking", text: "x".repeat(5000) }));
  const count = () => store.db.prepare("SELECT COUNT(*) AS n FROM thread_plan_reasoning").get().n;
  orphan();
  const run = (user, preview) => f.request(user, "/api/storage/run", { method: "POST", body: { action: "database", preview } });
  assert.equal((await run(f.alice, true)).status, 403);
  assert.equal((await run(f.admin, true)).status, 202);
  await storage.pending;
  let last = storage.status().last.database;
  assert.deepEqual([last.preview, last.result.orphans.rows, count()], [true, 1, 1]);
  assert.ok(last.result.orphans.bytes > 5000);
  assert.equal((await run(f.admin, false)).status, 202);
  await storage.pending;
  assert.deepEqual([storage.status().last.database.result.orphans.rows, count()], [1, 0]);
  orphan();
  await change({ time: "13:10", automatic: true, backups: false, leftovers: false, monitor: false });
  scheduler.tick(new Date("2026-11-30T13:10Z"));
  assert.equal(storage.running.action, "grok");
  await storage.pending;
  last = storage.status().last.database;
  assert.deepEqual([last.preview, last.at, last.result.orphans.rows, count()], [false, "2026-11-30T13:10:00.000Z", 1, 0]);
  assert.equal(store.value("storageSlots").daily, "2026-11-30");
});
