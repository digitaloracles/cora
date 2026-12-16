import { randomUUID } from "node:crypto";
import { assertAcyclic, assertDistinctTasks, dependencyState, openPlan, updateDependencies } from "./thread-plan-dependencies.js";

const MAX_STEPS = 24;
const MAX_NAME = 120;
const MAX_STEP = 300;
// A plan step's reasoning keeps a short preview of each turn step; the turn keeps the whole of it.
const PREVIEW = 280;
const ARG_PREVIEW = 200;
const TIDY_BATCH = 200;
const TIDY_ROWS = 500;

function preview(value, max) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}… [+${text.length - max} caratteri]` : text;
}

function previewArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    const json = JSON.stringify(args ?? {});
    return json.length > ARG_PREVIEW ? { _troncato: preview(json, ARG_PREVIEW) } : args;
  }
  return Object.fromEntries(Object.entries(args).map(([key, value]) => {
    if (typeof value === "string") return [key, preview(value, ARG_PREVIEW)];
    if (value === null || typeof value !== "object") return [key, value];
    const json = JSON.stringify(value);
    return [key, json.length > ARG_PREVIEW ? preview(json, ARG_PREVIEW) : value];
  }));
}

/**
 * What a plan step's reasoning row keeps of one step of a turn: its kind, tool, timing and a
 * short preview of its text, arguments and result. The turn holds the whole step, and the
 * reasoning is read from it; the preview is only shown if the turn no longer has that step.
 */
export function compactStep({ planTask, ...step }) {
  if (step.text !== undefined) step.text = preview(step.text, PREVIEW);
  if (step.result !== undefined) step.result = preview(step.result, PREVIEW);
  if (step.args !== undefined) step.args = previewArgs(step.args);
  return step;
}

const stepKey = (step) => `${step.at}|${step.type}|${step.name || ""}`;
const samePayload = (a, b) => a.text === b.text && a.result === b.result && JSON.stringify(a.args) === JSON.stringify(b.args);

// The step of a turn at an absolute position, when it is still the one the row was written for.
function stepAt(turn, index, saved) {
  const step = turn?.steps[index - turn.first];
  return step && step.at === saved.at && step.type === saved.type && (step.name || "") === (saved.name || "") ? step : null;
}

const pause = () => new Promise((resolve) => setImmediate(resolve));

function planText(value, limit, field) {
  const clean = typeof value === "string" ? value.trim() : "";
  if (!clean || clean.length > limit || /[\r\n]/.test(clean)) {
    throw new Error(`${field} must be one line of 1–${limit} characters`);
  }
  return clean;
}

function checklist(values, max = MAX_STEPS) {
  if (!Array.isArray(values) || !values.length || values.length > max) {
    throw new Error(`provide between 1 and ${max} checklist items`);
  }
  return values.map((value) => planText(value, MAX_STEP, "Each checklist item"));
}

function planRow(row) {
  if (!row) return null;
  const items = JSON.parse(row.items);
  const dependencies = JSON.parse(row.dependencies);
  return {
    ...(dependencies.length ? { dependencies } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    id: row.id, agentId: row.agent_id, channelId: row.channel_id, name: row.name, status: row.status, items,
    done: row.done, next: row.status === "active" ? row.done + 1 : null,
    blockedReason: row.blocked_reason, revision: row.revision, updatedAt: row.updated_at,
  };
}

export class ThreadPlans {
  constructor(db) {
    this.db = db;
    this.onChange = null;
    this.onReady = null;
    this.canShare = () => true;
    db.exec(`
      CREATE TABLE IF NOT EXISTS thread_plans (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        channel_id TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'blocked', 'completed', 'closed')),
        items TEXT NOT NULL,
        dependencies TEXT NOT NULL DEFAULT '[]',
        done INTEGER NOT NULL DEFAULT 0,
        blocked_reason TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS thread_plans_open_by_agent ON thread_plans(channel_id, agent_id)
        WHERE status IN ('active', 'blocked');
      DROP INDEX IF EXISTS thread_plans_open;
      CREATE INDEX IF NOT EXISTS thread_plans_recent ON thread_plans(channel_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS thread_plans_history ON thread_plans(updated_at DESC, id);
      CREATE TABLE IF NOT EXISTS thread_plan_reasoning (
        seq INTEGER PRIMARY KEY,
        plan_id TEXT NOT NULL REFERENCES thread_plans(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        task_text TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        step TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS thread_plan_task_reasoning ON thread_plan_reasoning(plan_id, task_id, seq);
      CREATE INDEX IF NOT EXISTS thread_plan_trace_reasoning ON thread_plan_reasoning(trace_id, plan_id, task_id);
    `);
    const columns = db.prepare("PRAGMA table_info(thread_plans)").all().map(({ name }) => name);
    if (!columns.includes("dependencies")) {
      db.exec("ALTER TABLE thread_plans ADD COLUMN dependencies TEXT NOT NULL DEFAULT '[]'");
    }
    if (!columns.includes("wake_request_id")) {
      db.exec("ALTER TABLE thread_plans ADD COLUMN wake_request_id TEXT");
    }
    if (!columns.includes("task_id")) {
      db.exec("ALTER TABLE thread_plans ADD COLUMN task_id TEXT NOT NULL DEFAULT ''");
    }
    db.exec("CREATE INDEX IF NOT EXISTS thread_plans_task ON thread_plans(task_id) WHERE task_id != ''");
    // Where the step sits in its turn: rows written before it (NULL) carry the whole step,
    // -1 marks a whole step the turn no longer holds. Only old rows are NULL: the partial index
    // lets the cleanup find them without reading the table, and is empty once they are done.
    if (!db.prepare("PRAGMA table_info(thread_plan_reasoning)").all().some(({ name }) => name === "step_index")) {
      db.exec("ALTER TABLE thread_plan_reasoning ADD COLUMN step_index INTEGER");
    }
    db.exec("CREATE INDEX IF NOT EXISTS thread_plan_whole_reasoning ON thread_plan_reasoning(seq) WHERE step_index IS NULL");
  }

  raw(channelId, id) {
    return planRow(this.db.prepare("SELECT * FROM thread_plans WHERE channel_id = ? AND id = ?").get(channelId, id));
  }

  byId(id) {
    const row = this.db.prepare("SELECT * FROM thread_plans WHERE id = ?").get(String(id || ""));
    return row ? this.withDependencies(planRow(row)) : null;
  }

  setTask(id, taskId) {
    const clean = String(taskId || "").trim();
    const row = this.write(() => {
      const updated = this.db.prepare("UPDATE thread_plans SET task_id = ?, revision = revision + 1, updated_at = ? WHERE id = ? RETURNING *")
        .get(clean, new Date().toISOString(), String(id || ""));
      if (!updated) throw Object.assign(new Error("plan not found"), { status: 404 });
      return this.withDependencies(planRow(updated));
    });
    return row;
  }

  withDependencies(plan) {
    if (!openPlan(plan) || !plan.dependencies?.length) return plan;
    const itemId = plan.items[plan.done]?.id;
    const waitingOn = plan.dependencies.filter((edge) => !edge.itemId || edge.itemId === itemId).flatMap((edge) => {
      const target = this.raw(plan.channelId, edge.planId);
      const status = dependencyState(edge, target && this.canShare(plan.agentId, target.agentId) ? target : null);
      return status === "done" ? [] : [{ ...edge, status }];
    });
    return waitingOn.length ? { ...plan, next: null, waitingOn } : plan;
  }

  peerPlans(channelId, agentId, limit = -1) {
    const rows = this.db.prepare(`SELECT * FROM thread_plans WHERE channel_id = ?
      ORDER BY status NOT IN ('active', 'blocked'), updated_at DESC, id`).all(channelId);
    const visible = rows.filter((row) => this.canShare(agentId, row.agent_id));
    return (limit < 0 ? visible : visible.slice(0, limit)).map((row) => this.withDependencies(planRow(row)));
  }

  validate(plan, { dependencies, itemsChanged }) {
    const peers = this.db.prepare(`SELECT * FROM thread_plans WHERE channel_id = ?
      AND id != ? AND status IN ('active', 'blocked')`).all(plan.channelId, plan.id)
      .filter(({ agent_id }) => this.canShare(plan.agentId, agent_id)).map(planRow);
    if (itemsChanged) {
      assertDistinctTasks(plan, peers);
      const itemIds = new Set(plan.items.map(({ id }) => id));
      if (peers.some((peer) => openPlan(peer) && peer.dependencies?.some((edge) =>
        edge.planId === plan.id && edge.taskId && !itemIds.has(edge.taskId)))) {
        throw new Error("a step required by another open plan cannot be removed");
      }
    }
    if (dependencies !== undefined) {
      const historical = plan.dependencies || [];
      const completed = new Set(plan.items.slice(0, plan.done).map(({ id }) => id));
      const target = (id) => {
        const candidate = this.raw(plan.channelId, id);
        return candidate && candidate.agentId !== plan.agentId && this.canShare(plan.agentId, candidate.agentId) ? candidate : null;
      };
      plan.dependencies = [
        ...historical.filter((edge) => completed.has(edge.itemId)),
        ...updateDependencies(plan, dependencies, target),
      ];
    }
    assertAcyclic([...peers, plan]);
  }

  list(channelId, agentIds = null, limit = -1) {
    const scope = agentIds ? " AND agent_id IN (SELECT value FROM json_each(?))" : "";
    return this.db.prepare(`SELECT * FROM thread_plans WHERE channel_id = ?${scope}
      ORDER BY status NOT IN ('active', 'blocked'), updated_at DESC, id LIMIT ?`)
      .all(channelId, ...(agentIds ? [JSON.stringify(agentIds)] : []), limit).map((row) => this.withDependencies(planRow(row)));
  }

  /** Plans across every thread: all open ones, or the history of finished ones newest first, `before` an updatedAt|id cursor. */
  recent({ agentIds = null, open = true, limit = 50, before = "" } = {}) {
    const scope = agentIds ? " AND agent_id IN (SELECT value FROM json_each(?))" : "";
    const [at = "", id = ""] = String(before || "").split("|");
    const cursor = !open && at ? " AND (updated_at < ? OR (updated_at = ? AND id > ?))" : "";
    return this.db.prepare(`SELECT * FROM thread_plans WHERE status ${open ? "IN" : "NOT IN"} ('active', 'blocked')${scope}${cursor}
      ORDER BY updated_at DESC, id LIMIT ?`)
      .all(...(agentIds ? [JSON.stringify(agentIds)] : []), ...(cursor ? [at, at, id] : []), limit).map((row) => this.withDependencies(planRow(row)));
  }

  channels(agentIds = null) {
    const scope = agentIds ? " WHERE agent_id IN (SELECT value FROM json_each(?))" : "";
    return this.db.prepare(`SELECT channel_id AS id, MAX(updated_at) AS updatedAt FROM thread_plans${scope}
      GROUP BY channel_id`).all(...(agentIds ? [JSON.stringify(agentIds)] : []));
  }

  open(channelId, agentId) {
    const row = this.db.prepare(`SELECT * FROM thread_plans WHERE channel_id = ? AND agent_id = ?
      AND status IN ('active', 'blocked')`).get(channelId, agentId);
    return row ? this.withDependencies(planRow(row)) : null;
  }

  write(operation) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const plan = operation();
      this.db.exec("COMMIT");
      return this.changed(plan);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  create(channelId, agentId, input, requestId = null) {
    return this.write(() => this.#create(channelId, agentId, input, requestId));
  }

  #create(channelId, agentId, { name, items, dependencies, taskId, task_id }, requestId) {
    const duplicate = () => Object.assign(new Error("this agent already has an open plan in this thread"), { status: 409 });
    if (this.open(channelId, agentId)) throw duplicate();
    const linkedTaskId = String(taskId ?? task_id ?? "").trim();
    const plan = {
      id: randomUUID(), channelId, agentId, name: planText(name, MAX_NAME, "Plan name"), done: 0, status: "active",
      items: checklist(items).map((text) => ({ id: randomUUID(), text })),
      ...(linkedTaskId ? { taskId: linkedTaskId } : {}),
    };
    this.validate(plan, { dependencies, itemsChanged: true });
    const row = this.db.prepare(`INSERT INTO thread_plans (id, channel_id, agent_id, name, items, dependencies, status, updated_at, wake_request_id, task_id)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?) ON CONFLICT DO NOTHING RETURNING *`)
      .get(plan.id, channelId, agentId, plan.name, JSON.stringify(plan.items), JSON.stringify(plan.dependencies || []), new Date().toISOString(), requestId, linkedTaskId);
    if (!row) throw duplicate();
    return this.withDependencies(planRow(row));
  }

  change(channelId, agentId, operation, args, requestId = null) {
    const apply = () => this.#change(channelId, agentId, operation, args);
    if (operation === "resume") return apply();
    let waiting = [];
    const result = this.write(() => {
      if (operation === "advance" && this.onReady) {
        const rows = this.db.prepare(`SELECT * FROM thread_plans WHERE channel_id = ? AND status = 'active'
          AND EXISTS (SELECT 1 FROM json_each(dependencies) WHERE json_extract(value, '$.planId') = ?)`).all(channelId, args.id);
        waiting = rows.filter((row) => this.withDependencies(planRow(row)).waitingOn?.some((edge) => edge.planId === args.id));
      }
      const plan = apply();
      if (operation === "update" && args.dependencies !== undefined) {
        this.db.prepare("UPDATE thread_plans SET wake_request_id = ? WHERE id = ?").run(requestId, plan.id);
      }
      return plan;
    });
    for (const row of waiting) {
      const ready = this.open(channelId, row.agent_id);
      if (ready?.id === row.id && ready.revision === row.revision && ready.next) this.onReady(ready, result, row.wake_request_id);
    }
    return result;
  }

  archiveIdle(channelId, agentIds, reason, now) {
    const rows = this.db.prepare(`UPDATE thread_plans SET status = 'closed',
      blocked_reason = CASE WHEN blocked_reason = '' THEN ? ELSE ? || char(10) || blocked_reason END,
      revision = revision + 1, updated_at = ? WHERE channel_id = ? AND status IN ('active', 'blocked')
      AND agent_id IN (SELECT value FROM json_each(?)) RETURNING *`)
      .all(reason, reason, new Date(now).toISOString(), channelId, JSON.stringify(agentIds));
    for (const row of rows) this.changed(planRow(row));
  }

  #change(channelId, agentId, operation, args) {
    const plan = this.open(channelId, agentId);
    if (!plan || plan.id !== args.id) throw Object.assign(new Error("open plan not found in this thread"), { status: 404 });
    if (plan.revision !== args.revision) throw Object.assign(new Error("plan changed; read the latest revision before updating"), { status: 409 });
    if (operation === "resume") {
      if (plan.waitingOn?.length) throw new Error("the next step is waiting for a plan dependency");
      if (plan.status !== "active") throw new Error("clear the blocker before continuing");
      return plan;
    }
    if (operation === "advance") {
      if (plan.waitingOn?.length) throw new Error("the next step is waiting for a plan dependency");
      if (plan.status !== "active") throw new Error("clear the blocker before continuing");
      if (args.step !== plan.next) throw new Error(`only step ${plan.next} can be completed now`);
      plan.done += 1;
      if (plan.done === plan.items.length) plan.status = "completed";
    } else if (operation === "close") {
      plan.status = "closed";
    } else {
      const { name, remaining, blocked_reason: blocker, dependencies } = args;
      const taskInput = args.taskId !== undefined ? args.taskId : args.task_id;
      if (name === undefined && remaining === undefined && blocker === undefined && dependencies === undefined && taskInput === undefined) throw new Error("no plan changes supplied");
      if (taskInput !== undefined) plan.taskId = String(taskInput || "").trim();
      if (name !== undefined) plan.name = planText(name, MAX_NAME, "Plan name");
      if (remaining !== undefined) {
        const open = new Map();
        for (const item of plan.items.slice(plan.done)) {
          if (!open.has(item.text)) open.set(item.text, []);
          open.get(item.text).push(item);
        }
        const revised = checklist(remaining, MAX_STEPS - plan.done).map((text) => open.get(text)?.shift() || { id: randomUUID(), text });
        plan.items = [...plan.items.slice(0, plan.done), ...revised];
        const itemIds = new Set(plan.items.map(({ id }) => id));
        plan.dependencies = plan.dependencies?.filter((edge) => !edge.itemId || itemIds.has(edge.itemId));
      }
      if (blocker !== undefined) {
        plan.blockedReason = blocker === "" ? "" : planText(blocker, MAX_STEP, "Blocker");
        plan.status = plan.blockedReason ? "blocked" : "active";
      }
      if (remaining !== undefined || dependencies !== undefined) {
        this.validate(plan, { dependencies, itemsChanged: remaining !== undefined });
      }
    }
    const row = this.db.prepare(`UPDATE thread_plans SET name = ?, status = ?, items = ?, dependencies = ?, done = ?, blocked_reason = ?, task_id = ?,
      revision = revision + 1, updated_at = ? WHERE id = ? AND channel_id = ? AND agent_id = ? AND revision = ? RETURNING *`)
      .get(plan.name, plan.status, JSON.stringify(plan.items), JSON.stringify(plan.dependencies || []), plan.done, plan.blockedReason, plan.taskId || "",
        new Date().toISOString(), plan.id, channelId, agentId, args.revision);
    if (!row) throw Object.assign(new Error("plan changed; read the latest revision before updating"), { status: 409 });
    return this.withDependencies(planRow(row));
  }

  changed(plan) {
    try { this.onChange?.(plan); } catch {}
    return plan;
  }

  /** A step of a turn linked to a plan step: its place in the turn and a short preview, not a second copy. */
  record(traceId, task, step, index) {
    this.db.prepare("INSERT INTO thread_plan_reasoning (plan_id, task_id, task_text, trace_id, step, step_index) VALUES (?, ?, ?, ?, ?, ?)")
      .run(task.planId, task.taskId, task.text, traceId, JSON.stringify(compactStep(step)), index);
  }

  /** A step the turn lets go (it keeps its latest steps only) stays whole here: this row becomes its only copy. */
  keep(traceId, index, { planTask, ...step }) {
    this.db.prepare("UPDATE thread_plan_reasoning SET step = ?, step_index = -1 WHERE trace_id = ? AND step_index = ?")
      .run(JSON.stringify(step), traceId, index);
  }

  /** The reasoning of turns that are being deleted goes with them. */
  forgetTraces(traceIds) {
    for (let i = 0; i < traceIds.length; i += TIDY_BATCH) {
      this.db.prepare("DELETE FROM thread_plan_reasoning WHERE trace_id IN (SELECT value FROM json_each(?))")
        .run(JSON.stringify(traceIds.slice(i, i + TIDY_BATCH)));
    }
  }

  /** The steps of a turn and the position of its first kept step: from the running turn when there is one. */
  turnSteps(traceId, live = null) {
    const running = live?.get(traceId);
    if (running) return { steps: running.steps, first: running.dropped || 0 };
    const row = this.db.prepare("SELECT steps, step_count FROM traces WHERE id = ?").get(traceId);
    if (!row) return null;
    try {
      const steps = JSON.parse(row.steps);
      return { steps, first: Math.max(0, row.step_count - steps.length) };
    } catch { return null; }
  }

  /**
   * Database cleanup (Banco › Spazio sul disco, and every night with the automatic cleanup):
   * reasoning rows whose turn no longer exists go, and rows written before compact rows that
   * repeat a step their turn still holds identical become compact. A row whose step the turn
   * does not hold (or holds twice) stays whole. A few hundred rows at a time, yielding in between.
   */
  async tidy({ preview: dry = false } = {}) {
    const report = { orphans: { rows: 0, bytes: 0 }, compacted: { rows: 0, bytes: 0 }, whole: 0, preview: dry };
    const orphans = this.db.prepare(`SELECT d.id FROM (SELECT DISTINCT trace_id AS id FROM thread_plan_reasoning) d
      WHERE NOT EXISTS (SELECT 1 FROM traces t WHERE t.id = d.id)`).all().map(({ id }) => id);
    for (let i = 0; i < orphans.length; i += TIDY_BATCH) {
      const ids = JSON.stringify(orphans.slice(i, i + TIDY_BATCH));
      const { rows, bytes } = this.db.prepare(`SELECT COUNT(*) AS rows, SUM(length(CAST(step AS BLOB))) AS bytes FROM thread_plan_reasoning
        WHERE trace_id IN (SELECT value FROM json_each(?))`).get(ids);
      report.orphans.rows += rows;
      report.orphans.bytes += bytes || 0;
      if (!dry) {
        this.db.prepare(`DELETE FROM thread_plan_reasoning WHERE trace_id IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM traces t WHERE t.id = thread_plan_reasoning.trace_id)`).run(ids);
      }
      await pause();
    }
    const page = this.db.prepare(`SELECT seq, trace_id AS traceId, step FROM thread_plan_reasoning
      WHERE step_index IS NULL AND seq > ? ORDER BY seq LIMIT ?`);
    const update = this.db.prepare("UPDATE thread_plan_reasoning SET step = ?, step_index = ? WHERE seq = ? AND step_index IS NULL");
    for (let after = 0, rows; (rows = page.all(after, TIDY_ROWS)).length; after = rows.at(-1).seq) {
      const changes = [];
      for (const [traceId, group] of Map.groupBy(rows, (row) => row.traceId)) {
        const turn = this.turnSteps(traceId);
        if (!turn) continue;
        const positions = new Map();
        turn.steps.forEach((step, position) => {
          const key = stepKey(step);
          positions.set(key, positions.has(key) ? -1 : position);
        });
        for (const row of group) {
          const saved = JSON.parse(row.step);
          const position = positions.get(stepKey(saved));
          if (!(position >= 0) || !samePayload(turn.steps[position], saved)) {
            report.whole += 1;
            changes.push([row.step, -1, row.seq]);
            continue;
          }
          const compact = JSON.stringify(compactStep(saved));
          report.compacted.rows += 1;
          report.compacted.bytes += Buffer.byteLength(row.step) - Buffer.byteLength(compact);
          changes.push([compact, turn.first + position, row.seq]);
        }
      }
      if (!dry && changes.length) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          for (const change of changes) update.run(...change);
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      }
      await pause();
    }
    return report;
  }

  tasks(planIds) {
    return this.db.prepare(`SELECT plan_id AS planId, task_id AS id, task_text AS text, COUNT(*) AS count
      FROM thread_plan_reasoning WHERE plan_id IN (SELECT value FROM json_each(?))
      GROUP BY plan_id, task_id, task_text ORDER BY MIN(seq)`).all(JSON.stringify(planIds));
  }

  traceTasks(traceIds) {
    return this.db.prepare(`SELECT trace_id AS traceId, plan_id AS planId, task_id AS taskId, task_text AS text
      FROM thread_plan_reasoning WHERE trace_id IN (SELECT value FROM json_each(?))
      GROUP BY trace_id, plan_id, task_id, task_text ORDER BY MIN(seq)`).all(JSON.stringify(traceIds));
  }

  /** A plan step's reasoning, newest first: each step read whole from its turn (`live`: the running turns), else as saved here. */
  reasoning(planId, taskId, before = Number.MAX_SAFE_INTEGER, live = null) {
    const rows = this.db.prepare(`SELECT r.seq, r.trace_id AS traceId, r.step, r.step_index AS stepIndex, r.task_text AS text, t.started_at AS startedAt
      FROM thread_plan_reasoning r LEFT JOIN traces t ON t.id = r.trace_id
      WHERE r.plan_id = ? AND r.task_id = ? AND r.seq < ? ORDER BY r.seq DESC LIMIT 100`).all(planId, taskId, before);
    const turns = new Map();
    const turn = (traceId) => {
      if (!turns.has(traceId)) turns.set(traceId, this.turnSteps(traceId, live));
      return turns.get(traceId);
    };
    return rows.map(({ seq, traceId, step, stepIndex, text, startedAt }) => {
      const saved = JSON.parse(step);
      const whole = Number.isInteger(stepIndex) && stepIndex >= 0 && startedAt ? stepAt(turn(traceId), stepIndex, saved) : null;
      return { seq, traceId, startedAt, step: whole || { ...saved, planTask: saved.planTask || { planId, taskId, text } } };
    });
  }
}
