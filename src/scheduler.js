import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { retainedArtifactTrees } from "./storage-backups.js";

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "weekday", min: 0, max: 7 },
];

const ALIASES = {
  "@hourly": "0 * * * *",
  "@daily": "0 9 * * *",
  "@weekly": "0 9 * * 1",
};

function parseField(text, { name, min, max }) {
  const values = new Set();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`invalid step in ${name}: ${part}`);
    let start;
    let end;
    if (range === "*") {
      start = min;
      end = max;
    } else if (range.includes("-")) {
      [start, end] = range.split("-").map(Number);
    } else {
      start = Number(range);
      end = stepText === undefined ? start : max;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`invalid ${name}: ${part}`);
    }
    for (let value = start; value <= end; value += step) values.add(name === "weekday" && value === 7 ? 0 : value);
  }
  return values;
}

export function parseCron(expression) {
  const text = ALIASES[String(expression).trim()] || String(expression).trim();
  const parts = text.split(/\s+/);
  if (parts.length !== 5) throw new Error("a schedule needs 5 fields: minute hour day month weekday");
  const sets = parts.map((part, index) => parseField(part, FIELDS[index]));
  return { minute: sets[0], hour: sets[1], day: sets[2], month: sets[3], weekday: sets[4], dayAny: parts[2] === "*", weekdayAny: parts[4] === "*" };
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formatters = new Map();

export function zonedParts(date, timezone) {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, hourCycle: "h23", weekday: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    });
    formatters.set(timezone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  return {
    minute: Number(parts.minute),
    hour: Number(parts.hour),
    day: Number(parts.day),
    month: Number(parts.month),
    year: Number(parts.year),
    weekday: WEEKDAYS[parts.weekday],
  };
}

export function cronMatches(cron, parts) {
  if (!cron.minute.has(parts.minute) || !cron.hour.has(parts.hour) || !cron.month.has(parts.month)) return false;
  const dayOk = cron.day.has(parts.day);
  const weekdayOk = cron.weekday.has(parts.weekday);
  if (cron.dayAny && cron.weekdayAny) return true;
  if (cron.dayAny) return weekdayOk;
  if (cron.weekdayAny) return dayOk;
  return dayOk || weekdayOk;
}

export function nextRuns(expression, timezone, count = 3, from = new Date()) {
  const cron = parseCron(expression);
  const out = [];
  const cursor = new Date(Math.floor(from.getTime() / 60000) * 60000 + 60000);
  for (let index = 0; index < 60 * 24 * 32 && out.length < count; index += 1) {
    if (cronMatches(cron, zonedParts(cursor, timezone))) out.push(new Date(cursor));
    cursor.setTime(cursor.getTime() + 60000);
  }
  return out;
}

const FIRED = "schedulerFired";
export const DEFAULT_SLEEP_CONCURRENCY = 2;

export class Scheduler {
  constructor({ store, orchestrator, brain, librarian = null, companyBrain = null, artifacts = null, backups = "", storage = null, timezone, tickMs, log, sleepConcurrency = DEFAULT_SLEEP_CONCURRENCY }) {
    this.librarian = librarian;
    this.artifacts = artifacts;
    this.companyBrain = companyBrain;
    this.backups = backups;
    this.storage = storage;
    this.store = store;
    this.brain = brain;
    this.orchestrator = orchestrator;
    this.timezone = timezone;
    this.tickMs = tickMs;
    this.log = log;
    // What already started in this minute (a routine) or on this day (the nightly jobs) is kept in the database,
    // so a restart within the same minute does not start it again. Routines that are gone are dropped.
    const saved = Object.entries(store.value(FIRED, {}) || {});
    this.fired = new Map(saved.filter(([name]) => name === "librarian" || name === "digest" || name.startsWith("sleep:") || store.routine(name)));
    this.timer = null;
    this.stopped = false;
    this.sleepConcurrency = Math.max(1, Number.isInteger(sleepConcurrency) ? sleepConcurrency : DEFAULT_SLEEP_CONCURRENCY);
    this.sleepQueue = [];
    this.sleepQueued = new Set();
    this.sleepActive = 0;
  }

  mark(name, key) {
    this.fired.set(name, key);
    this.store.setValue(FIRED, Object.fromEntries(this.fired));
  }

  start() {
    this.stopped = false;
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.tick();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = null;
    this.sleepQueue.length = 0;
    this.sleepQueued.clear();
  }

  enqueueSleep(agentId, day) {
    if (this.stopped || this.sleepQueued.has(agentId) || this.fired.get(`sleep:${agentId}`) === day) return;
    this.sleepQueued.add(agentId);
    this.sleepQueue.push({ agentId, day });
    this.drainSleep();
  }

  drainSleep() {
    while (!this.stopped && this.sleepActive < this.sleepConcurrency && this.sleepQueue.length) {
      const { agentId, day } = this.sleepQueue.shift();
      const current = this.store.agent(agentId);
      if (!current?.enabled || this.fired.get(`sleep:${agentId}`) === day) {
        this.sleepQueued.delete(agentId);
        continue;
      }
      this.mark(`sleep:${agentId}`, day);
      this.sleepActive += 1;
      let run;
      try { run = Promise.resolve(this.brain.sleep(current)); }
      catch (error) { run = Promise.reject(error); }
      run.catch((error) => this.log({ type: "error", agentId, text: `sonno: ${error.message}` }))
        .finally(() => {
          this.sleepQueued.delete(agentId);
          this.sleepActive -= 1;
          this.drainSleep();
        });
    }
  }

  async nightly(day) {
    if (this.backups) await this.backup(day);
    // Artifact files nothing points at any more, once no kept backup can need them.
    if (this.artifacts) {
      try {
        const removed = this.artifacts.collect(this.backups ? retainedArtifactTrees(this.backups) : []);
        if (removed) this.log({ type: "artifact", text: `artefatti: ${removed} file non più usati eliminati` });
      } catch (error) {
        this.log({ type: "error", text: `artefatti: pulizia: ${error.message}` });
      }
    }
    if (this.librarian) await this.librarian.run({ reason: "notte" });
  }

  /** Publish complete nightly copies. Storage maintenance owns their retention. */
  async backup(day) {
    mkdirSync(this.backups, { recursive: true, mode: 0o700 });
    const database = join(this.backups, `cora-${day}.db`);
    const stage = mkdtempSync(join(this.backups, ".nightly-"));
    try {
      if (!existsSync(database)) {
        const path = join(stage, "database");
        this.store.backup(path);
        renameSync(path, database);
      }
      const brain = join(this.backups, `brain-${day}.json`);
      if (this.companyBrain?.enabled && !existsSync(brain)) {
        const path = join(stage, "brain");
        writeFileSync(path, JSON.stringify(await this.companyBrain.exportAll()), { mode: 0o600 });
        renameSync(path, brain);
      }
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }

  tick(now = new Date()) {
    this.storage?.tick(now);
    const parts = zonedParts(now, this.timezone);
    const key = `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
    if (parts.minute === 0) {
      const day = `${parts.year}-${parts.month}-${parts.day}`;
      // Before the librarian touches anything, last night's state is kept: Cora's database and the brain.
      if (parts.hour === this.store.settings.librarianHour && this.fired.get("librarian") !== day) {
        this.mark("librarian", day);
        const stamp = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
        this.nightly(stamp).catch((error) => this.log({ type: "error", text: `notte: ${error.message}` }));
      }
      if (this.librarian && parts.hour === this.store.settings.reviewHour && this.fired.get("digest") !== day) {
        this.mark("digest", day);
        this.librarian.digest().catch((error) => this.log({ type: "error", text: `brain: riepilogo: ${error.message}` }));
      }
    }
    if (this.brain && parts.hour === this.store.settings.sleepHour && parts.minute === 0) {
      const day = `${parts.year}-${parts.month}-${parts.day}`;
      for (const agent of this.store.agents()) {
        if (!agent.enabled || this.fired.get(`sleep:${agent.id}`) === day) continue;
        this.enqueueSleep(agent.id, day);
      }
    }
    const pending = this.store.pendingRoutineRuns();
    for (const routine of this.store.routines()) {
      if (!routine.enabled) continue;
      const agent = this.store.agent(routine.agentId);
      if (!agent?.enabled) continue;
      const interrupted = pending.find((run) => run.routineId === routine.id && run.status === "interrupted");
      if (interrupted) {
        const trace = interrupted.traceId && this.store.trace(interrupted.traceId);
        if (trace && routine.updatedAt === interrupted.routineUpdatedAt) {
          if (!this.orchestrator.threadWork.has(routine.channelId, routine.agentId) && !this.orchestrator.sessions?.blocking(routine.agentId, routine.channelId)) {
            this.orchestrator.runRoutine(routine, { resumeTrace: trace, resumeRunId: interrupted.id }).catch((error) => this.log({ type: "error", text: `ripresa ${routine.name}: ${error.message}` }));
          }
          continue;
        }
        // Nothing to resume: the turn never began, or the routine changed since. Left open, the run would hold the routine forever.
        const cause = trace ? "Esecuzione interrotta, e la routine è cambiata da allora" : "Esecuzione interrotta prima di registrare una traccia";
        this.store.recordRoutineRun(routine.id, "interrupted", `${cause}; ${routine.kind === "reminder" ? "serve una nuova prova manuale" : "riparte al prossimo orario"}.`, { runId: interrupted.id });
        if (routine.kind === "reminder") continue;
      }
      if (routine.kind === "reminder") {
        if (Date.parse(routine.runAt) > now.getTime() || (routine.lastRunAt && routine.lastStatus !== "skipped") || this.fired.get(routine.id) === key) continue;
        this.mark(routine.id, key);
        this.orchestrator.runRoutine(routine).catch((error) => this.log({ type: "error", text: `reminder ${routine.name}: ${error.message}` }));
        continue;
      }
      let cron;
      try { cron = parseCron(routine.schedule); } catch { continue; }
      if (!cronMatches(cron, parts) || this.fired.get(routine.id) === key) continue;
      this.mark(routine.id, key);
      this.orchestrator.runRoutine(routine).catch((error) => this.log({ type: "error", text: `routine ${routine.name}: ${error.message}` }));
    }
  }
}
