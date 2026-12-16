import { randomBytes } from "node:crypto";
import { validFolderPath } from "./artifacts.js";

export const PROJECT_KEY = /^[A-Z][A-Z0-9]{1,9}$/;
export const PRIORITIES = ["none", "urgent", "high", "medium", "low"];
export const STATE_CATEGORIES = ["backlog", "unstarted", "started", "review", "completed", "canceled"];
export const RELATION_TYPES = ["blocks", "blocked_by", "related", "duplicate_of"];
export const ACCESS_LEVELS = ["none", "read", "write"];
export const MEMBER_ROLES = ["none", "read", "write", "admin"];

export const DEFAULT_STATES = [
  { name: "Backlog", category: "backlog", color: "#858aa0" },
  { name: "Todo", category: "unstarted", color: "#4a5270" },
  { name: "In Progress", category: "started", color: "#264cd6" },
  { name: "In Review", category: "review", color: "#c97a16" },
  { name: "Done", category: "completed", color: "#2e9d5a" },
  { name: "Canceled", category: "canceled", color: "#c8402c" },
];

const CATEGORY_COLORS = {
  backlog: "#858aa0",
  unstarted: "#4a5270",
  started: "#264cd6",
  review: "#c97a16",
  completed: "#2e9d5a",
  canceled: "#c8402c",
};

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const DUE_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_STATES = 16;
const MAX_LABELS = 16;
const MAX_FOLDERS = 12;

export class TaskError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const uid = (prefix) => `${prefix}_${randomBytes(6).toString("hex")}`;

function singleLine(value, max, label, { required = true } = {}) {
  const clean = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!clean) {
    if (required) throw new TaskError(`${label} richiesto.`);
    return "";
  }
  if (clean.length > max) throw new TaskError(`${label}: massimo ${max} caratteri.`);
  return clean;
}

function multiLine(value, max, label, { required = false } = {}) {
  const clean = String(value ?? "").replace(/\r\n?/g, "\n").trim();
  if (!clean && required) throw new TaskError(`${label} richiesto.`);
  if (clean.length > max) throw new TaskError(`${label}: massimo ${max} caratteri.`);
  return clean;
}

export function cleanProjectKey(value) {
  const key = String(value ?? "").trim().toUpperCase();
  if (!PROJECT_KEY.test(key)) {
    throw new TaskError("La chiave progetto deve avere 2–10 caratteri alfanumerici maiuscoli (es. CORA, NOT).");
  }
  return key;
}

export function cleanColor(value, fallback = "#264cd6") {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text) return fallback;
  if (!HEX_COLOR.test(text)) throw new TaskError("Colore non valido (usa #rrggbb).");
  return text;
}

export function parsePriority(value, fallback = 0) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 4) return value;
  const text = String(value).trim().toLowerCase();
  if (/^[0-4]$/.test(text)) return Number(text);
  const idx = PRIORITIES.indexOf(text);
  if (idx >= 0) return idx;
  throw new TaskError("Priorità non valida (usa none, urgent, high, medium, low o 0–4).");
}

export function cleanLabels(values) {
  if (values === undefined) return undefined;
  const list = Array.isArray(values) ? values : String(values || "").split(",");
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item ?? "").replace(/\s+/g, " ").trim().slice(0, 32);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_LABELS) break;
  }
  return out;
}

export function cleanDueDate(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const match = DUE_DATE.exec(text);
  if (!match) throw new TaskError("Scadenza non valida (usa YYYY-MM-DD).");
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    throw new TaskError("Scadenza non valida.");
  }
  return text;
}

export function cleanArtifactFolders(values) {
  if (values === undefined) return undefined;
  const list = Array.isArray(values) ? values : [values];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item ?? "").trim().replace(/^\/+|\/+$/g, "");
    if (!clean) continue;
    if (!validFolderPath(clean)) throw new TaskError(`Cartella Artefatti non valida: ${clean}`);
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_FOLDERS) break;
  }
  return out;
}

function cleanAgentsList(values, store) {
  if (values === undefined) return undefined;
  if (!Array.isArray(values)) throw new TaskError("Elenco agenti non valido.");
  const known = new Set(store.agents().map((agent) => agent.id));
  const out = [];
  for (const raw of values) {
    const id = String(raw || "").trim();
    if (id === "*") {
      if (!out.includes("*")) out.push("*");
      continue;
    }
    if (known.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

function cleanStateInput(item, index) {
  if (!item || typeof item !== "object") throw new TaskError("Stato Kanban non valido.");
  const name = singleLine(item.name, 40, "Nome stato");
  const category = String(item.category || "unstarted").trim().toLowerCase();
  if (!STATE_CATEGORIES.includes(category)) {
    throw new TaskError(`Categoria stato non valida: ${category}`);
  }
  const color = cleanColor(item.color, CATEGORY_COLORS[category] || "#4a5270");
  const id = typeof item.id === "string" && /^ts_[a-f0-9]{12}$/.test(item.id) ? item.id : "";
  return { id, name, category, color, position: index };
}

function projectRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description,
    color: row.color,
    ownerId: row.owner_id,
    defaultAccess: row.default_access,
    agents: JSON.parse(row.agents || '["*"]'),
    nextNumber: row.next_number,
    archived: Boolean(row.archived),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function stateRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    category: row.category,
    color: row.color || CATEGORY_COLORS[row.category] || "#4a5270",
    position: row.position,
  };
}

function taskRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    number: row.number,
    key: row.key,
    title: row.title,
    description: row.description,
    stateId: row.state_id,
    position: row.position,
    priority: row.priority,
    priorityLabel: PRIORITIES[row.priority] || "none",
    assigneeKind: row.assignee_kind,
    assigneeId: row.assignee_id,
    labels: JSON.parse(row.labels || "[]"),
    dueDate: row.due_date,
    parentId: row.parent_id || "",
    threadId: row.thread_id || "",
    artifactFolders: JSON.parse(row.artifact_folders || "[]"),
    createdBy: {
      kind: row.created_by_kind,
      id: row.created_by_id,
      name: row.created_by_name,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at || "",
  };
}

function commentRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    taskId: row.task_id,
    authorKind: row.author_kind,
    authorId: row.author_id,
    authorName: row.author_name,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function commitRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    parentCommitId: row.parent_commit_id || "",
    projectId: row.project_id,
    projectKey: row.project_key || "",
    taskId: row.task_id || "",
    taskKey: row.task_key || "",
    action: row.action,
    actor: {
      kind: row.actor_kind || "system",
      id: row.actor_id || "",
      name: row.actor_name || "",
    },
    message: row.message || "",
    changes: JSON.parse(row.changes || "[]"),
    snapshot: JSON.parse(row.snapshot || "{}"),
    createdAt: row.created_at,
  };
}

function snippet(text, max = 140) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export class Tasks {
  constructor(store, { knowledge = null, log = null } = {}) {
    this.store = store;
    this.db = store.db;
    this.knowledge = knowledge;
    this.log = typeof log === "function" ? log : null;
    this.onChange = null;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_projects (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE COLLATE NOCASE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#264cd6',
        owner_id TEXT NOT NULL DEFAULT '',
        default_access TEXT NOT NULL DEFAULT 'none' CHECK (default_access IN ('none', 'read', 'write')),
        agents TEXT NOT NULL DEFAULT '["*"]',
        next_number INTEGER NOT NULL DEFAULT 1,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_project_members (
        project_id TEXT NOT NULL REFERENCES task_projects(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('none', 'read', 'write', 'admin')),
        PRIMARY KEY (project_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS task_states (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES task_projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('backlog', 'unstarted', 'started', 'review', 'completed', 'canceled')),
        color TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL,
        UNIQUE (project_id, name COLLATE NOCASE)
      );
      CREATE INDEX IF NOT EXISTS task_states_project_pos ON task_states(project_id, position);
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES task_projects(id) ON DELETE CASCADE,
        number INTEGER NOT NULL,
        key TEXT NOT NULL UNIQUE COLLATE NOCASE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        state_id TEXT NOT NULL REFERENCES task_states(id),
        position REAL NOT NULL DEFAULT 0,
        priority INTEGER NOT NULL DEFAULT 0 CHECK (priority BETWEEN 0 AND 4),
        assignee_kind TEXT NOT NULL DEFAULT '' CHECK (assignee_kind IN ('', 'user', 'agent')),
        assignee_id TEXT NOT NULL DEFAULT '',
        labels TEXT NOT NULL DEFAULT '[]',
        due_date TEXT NOT NULL DEFAULT '',
        parent_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        thread_id TEXT NOT NULL DEFAULT '',
        artifact_folders TEXT NOT NULL DEFAULT '[]',
        created_by_kind TEXT NOT NULL DEFAULT '',
        created_by_id TEXT NOT NULL DEFAULT '',
        created_by_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT NOT NULL DEFAULT '',
        UNIQUE (project_id, number)
      );
      CREATE INDEX IF NOT EXISTS tasks_project_state ON tasks(project_id, state_id, position, number);
      CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parent_id);
      CREATE INDEX IF NOT EXISTS tasks_thread ON tasks(thread_id) WHERE thread_id != '';
      CREATE INDEX IF NOT EXISTS tasks_assignee ON tasks(assignee_kind, assignee_id) WHERE assignee_id != '';
      CREATE TABLE IF NOT EXISTS task_comments (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        author_kind TEXT NOT NULL CHECK (author_kind IN ('user', 'agent')),
        author_id TEXT NOT NULL DEFAULT '',
        author_name TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_comments_task ON task_comments(task_id, created_at, id);
      CREATE TABLE IF NOT EXISTS task_relations (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        other_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        type TEXT NOT NULL CHECK (type IN ('blocks', 'related', 'duplicate_of')),
        created_at TEXT NOT NULL,
        UNIQUE (task_id, other_task_id, type)
      );
      CREATE INDEX IF NOT EXISTS task_relations_task ON task_relations(task_id);
      CREATE INDEX IF NOT EXISTS task_relations_other ON task_relations(other_task_id);
      CREATE TABLE IF NOT EXISTS task_commits (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        project_key TEXT NOT NULL DEFAULT '',
        task_id TEXT NOT NULL DEFAULT '',
        task_key TEXT NOT NULL DEFAULT '',
        parent_commit_id TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        actor_kind TEXT NOT NULL DEFAULT 'system' CHECK (actor_kind IN ('user', 'agent', 'system')),
        actor_id TEXT NOT NULL DEFAULT '',
        actor_name TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        changes TEXT NOT NULL DEFAULT '[]',
        snapshot TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_commits_task ON task_commits(task_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS task_commits_project ON task_commits(project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS task_commits_task_key ON task_commits(project_id, task_key, created_at DESC);
    `);
  }

  setKnowledge(knowledge) {
    this.knowledge = knowledge;
  }

  setLogger(log) {
    this.log = typeof log === "function" ? log : null;
  }

  #actorMeta(actor) {
    if (!actor) return { kind: "system", id: "", name: "Cora" };
    if (actor.kind === "agent") {
      const agent = actor.agent || this.store.agent(actor.id);
      return { kind: "agent", id: agent?.id || actor.id || "", name: agent?.name || actor.name || actor.id || "Agente" };
    }
    const person = actor.user || (actor.id ? this.store.panelUser(actor.id) : null) || actor;
    if (person?.id || person?.name || person?.email) {
      return { kind: "user", id: person.id || "", name: person.name || person.email || person.id || "Utente" };
    }
    return { kind: "system", id: "", name: "Cora" };
  }

  #taskSnapshot(task, project = null) {
    if (!task) return {};
    const states = this.statesOf(task.projectId);
    const state = states.find((s) => s.id === task.stateId);
    const assignee = this.assigneeInfo(task.assigneeKind, task.assigneeId);
    const parent = task.parentId ? this.rawTask(task.parentId) : null;
    return {
      id: task.id,
      key: task.key,
      projectKey: project?.key || this.rawProject(task.projectId)?.key || "",
      title: task.title,
      state: state?.name || task.stateId,
      stateCategory: state?.category || "",
      priority: PRIORITIES[task.priority] || "none",
      position: task.position,
      assignee: assignee?.name || "",
      assigneeKind: task.assigneeKind || "",
      assigneeId: task.assigneeId || "",
      labels: task.labels || [],
      dueDate: task.dueDate || "",
      parentKey: parent?.key || "",
      threadId: task.threadId || "",
      artifactFolders: task.artifactFolders || [],
      description: task.description || "",
    };
  }

  #projectSnapshot(project) {
    if (!project) return {};
    return {
      id: project.id,
      key: project.key,
      name: project.name,
      description: project.description || "",
      color: project.color || "",
      defaultAccess: project.defaultAccess || "none",
      agents: project.agents || ["*"],
      archived: Boolean(project.archived),
      states: this.statesOf(project.id).map((s) => ({ name: s.name, category: s.category, color: s.color })),
      members: this.membersOf(project.id).map((m) => ({ userId: m.userId, name: m.name, role: m.role })),
    };
  }

  #recordCommit({ project, task = null, taskId = "", taskKey = "", action, actor = null, message = "", changes = [], snapshot = {}, at = new Date().toISOString() }) {
    const tId = task?.id || taskId || "";
    const tKey = task?.key || taskKey || "";
    const parent = tId
      ? this.db.prepare("SELECT id FROM task_commits WHERE task_id = ? ORDER BY rowid DESC LIMIT 1").get(tId)
      : this.db.prepare("SELECT id FROM task_commits WHERE project_id = ? AND task_id = '' ORDER BY rowid DESC LIMIT 1").get(project.id);
    const meta = this.#actorMeta(actor);
    const id = uid("tcm");
    const cleanMessage = String(message || action).replace(/\s+/g, " ").trim().slice(0, 300);
    this.db.prepare(`
      INSERT INTO task_commits (id, project_id, project_key, task_id, task_key, parent_commit_id, action, actor_kind, actor_id, actor_name, message, changes, snapshot, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, project.id, project.key || "", tId, tKey, parent?.id || "", action, meta.kind, meta.id, meta.name, cleanMessage, JSON.stringify(changes || []), JSON.stringify(snapshot || {}), at);
    return commitRow(this.db.prepare("SELECT * FROM task_commits WHERE id = ?").get(id));
  }

  #logCommit(commit) {
    if (!commit || !this.log) return;
    try {
      this.log({
        type: "task",
        ...(commit.actor.kind === "agent" && commit.actor.id ? { agentId: commit.actor.id } : {}),
        text: `${commit.actor.name || commit.actor.kind}: ${commit.message} (${commit.id.slice(0, 11)})`,
      });
    } catch {}
  }

  emit(event) {
    try { this.onChange?.({ ...event, at: new Date().toISOString() }); } catch {}
  }

  tx(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /* ---------- permissions ---------- */

  userRole(project, user) {
    if (!project || !user) return "none";
    if (user.blocked || this.store.panelUser(user.id)?.blocked) return "none";
    if (project.ownerId && project.ownerId === user.id) return "owner";
    if (!this.knowledge?.ownerMemory && user.role === "owner") return "owner";
    const row = this.db.prepare("SELECT role FROM task_project_members WHERE project_id = ? AND user_id = ?").get(project.id, user.id);
    if (row) return row.role;
    return project.defaultAccess || "none";
  }

  canRead(project, user) {
    return this.userRole(project, user) !== "none";
  }

  canWrite(project, user) {
    return ["owner", "admin", "write"].includes(this.userRole(project, user));
  }

  canManage(project, user) {
    return ["owner", "admin"].includes(this.userRole(project, user));
  }

  canAgentAccess(project, agent, { write = false, user = null } = {}) {
    if (!project || !agent || agent.enabled === false) return false;
    if (user) {
      if (write ? !this.canWrite(project, user) : !this.canRead(project, user)) return false;
    }
    const allowed = Array.isArray(project.agents) ? project.agents : ["*"];
    if (this.knowledge?.isSealed(agent)) return allowed.includes(agent.id);
    if (allowed.includes(agent.id)) return true;
    if (!allowed.includes("*")) return false;
    if (!this.knowledge?.ownerMemory) return true;
    const ownerId = this.knowledge.ownerId(agent);
    if (project.ownerId === ownerId) return true;
    const owner = this.store.panelUser(ownerId);
    return Boolean(owner && (write ? this.canWrite(project, owner) : this.canRead(project, owner)));
  }

  canActorRead(project, actor) {
    if (!project || !actor) return false;
    if (actor.kind === "agent") return this.canAgentAccess(project, actor.agent || this.store.agent(actor.id), { write: false, user: actor.user || null });
    return this.canRead(project, actor.user || actor);
  }

  canActorWrite(project, actor) {
    if (!project || !actor) return false;
    if (actor.kind === "agent") return this.canAgentAccess(project, actor.agent || this.store.agent(actor.id), { write: true, user: actor.user || null });
    return this.canWrite(project, actor.user || actor);
  }

  /* ---------- projects ---------- */

  rawProject(idOrKey) {
    const ref = String(idOrKey ?? "").trim();
    if (!ref) return null;
    const row = this.db.prepare("SELECT * FROM task_projects WHERE id = ? OR key = ? COLLATE NOCASE").get(ref, ref);
    return projectRow(row);
  }

  statesOf(projectId) {
    return this.db.prepare("SELECT * FROM task_states WHERE project_id = ? ORDER BY position ASC, rowid ASC").all(projectId).map(stateRow);
  }

  membersOf(projectId) {
    return this.db.prepare("SELECT user_id AS userId, role FROM task_project_members WHERE project_id = ? ORDER BY user_id").all(projectId).map((row) => {
      const person = this.store.panelUser(row.userId);
      return {
        userId: row.userId,
        role: row.role,
        name: person?.name || person?.email || row.userId,
        email: person?.email || "",
        avatar: person?.avatar || "",
      };
    });
  }

  projectCounts(projectId) {
    const rows = this.db.prepare(`
      SELECT t.state_id AS stateId, s.category, COUNT(*) AS count
      FROM tasks t JOIN task_states s ON s.id = t.state_id
      WHERE t.project_id = ?
      GROUP BY t.state_id, s.category
    `).all(projectId);
    const byState = {};
    let total = 0, open = 0, inProgress = 0, done = 0;
    for (const row of rows) {
      const n = Number(row.count) || 0;
      byState[row.stateId] = n;
      total += n;
      if (row.category === "completed") done += n;
      else if (row.category !== "canceled") open += n;
      if (row.category === "started" || row.category === "review") inProgress += n;
    }
    return { total, open, inProgress, done, byState };
  }

  projectView(project, actor = null) {
    const states = this.statesOf(project.id);
    const counts = this.projectCounts(project.id);
    const owner = project.ownerId ? this.store.panelUser(project.ownerId) : null;
    const isUser = actor && actor.kind !== "agent";
    const user = isUser ? (actor.user || actor) : null;
    const canManage = isUser ? this.canManage(project, user) : false;
    const canWrite = actor ? this.canActorWrite(project, actor) : false;
    return {
      ...project,
      ownerName: owner?.name || owner?.email || "",
      states: states.map((state) => ({ ...state, count: counts.byState[state.id] || 0 })),
      counts: { total: counts.total, open: counts.open, inProgress: counts.inProgress, done: counts.done },
      members: canManage ? this.membersOf(project.id) : [],
      canWrite,
      canManage,
    };
  }

  listProjects(actor, { includeArchived = false, query = "" } = {}) {
    const rows = this.db.prepare(`SELECT * FROM task_projects ${includeArchived ? "" : "WHERE archived = 0"} ORDER BY archived ASC, name COLLATE NOCASE ASC`).all().map(projectRow);
    const needle = String(query || "").trim().toLowerCase();
    return rows
      .filter((project) => this.canActorRead(project, actor))
      .filter((project) => !needle || project.key.toLowerCase().includes(needle) || project.name.toLowerCase().includes(needle) || project.description.toLowerCase().includes(needle))
      .map((project) => this.projectView(project, actor));
  }

  getProject(idOrKey, actor) {
    const project = this.rawProject(idOrKey);
    if (!project || !this.canActorRead(project, actor)) throw new TaskError("Progetto non trovato.", 404);
    return this.projectView(project, actor);
  }

  createProject(input, user, { commitActor = null } = {}) {
    if (!user || user.blocked) throw new TaskError("Accesso negato.", 403);
    const key = cleanProjectKey(input?.key);
    const name = singleLine(input?.name, 80, "Nome progetto");
    const description = multiLine(input?.description, 4000, "Descrizione");
    const color = cleanColor(input?.color, "#264cd6");
    const defaultAccess = input?.defaultAccess === undefined ? "none" : String(input.defaultAccess).trim().toLowerCase();
    if (!ACCESS_LEVELS.includes(defaultAccess)) throw new TaskError("Livello di accesso predefinito non valido.");
    const agents = input?.agents === undefined ? ["*"] : cleanAgentsList(input.agents, this.store);
    const rawStates = Array.isArray(input?.states) && input.states.length ? input.states : DEFAULT_STATES;
    if (rawStates.length > MAX_STATES) throw new TaskError(`Al massimo ${MAX_STATES} stati per progetto.`);
    const states = rawStates.map((item, idx) => cleanStateInput(item, idx));
    const seenNames = new Set();
    for (const state of states) {
      const lower = state.name.toLowerCase();
      if (seenNames.has(lower)) throw new TaskError(`Stato duplicato: ${state.name}`);
      seenNames.add(lower);
    }
    const members = Array.isArray(input?.members) ? input.members : [];
    const now = new Date().toISOString();
    const id = uid("tp");
    const { created, commit } = this.tx(() => {
      if (this.db.prepare("SELECT 1 FROM task_projects WHERE key = ? COLLATE NOCASE").get(key)) {
        throw new TaskError(`Esiste già un progetto con chiave ${key}.`, 409);
      }
      this.db.prepare(`INSERT INTO task_projects (id, key, name, description, color, owner_id, default_access, agents, next_number, archived, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`)
        .run(id, key, name, description, color, user.id, defaultAccess, JSON.stringify(agents), now, now);
      const insertState = this.db.prepare("INSERT INTO task_states (id, project_id, name, category, color, position) VALUES (?, ?, ?, ?, ?, ?)");
      for (const state of states) {
        insertState.run(uid("ts"), id, state.name, state.category, state.color, state.position);
      }
      this.#writeMembers(id, members, user.id);
      const proj = this.rawProject(id);
      const c = this.#recordCommit({
        project: proj,
        action: "project.created",
        actor: commitActor || user,
        message: `Creato progetto ${proj.key} · ${proj.name}`,
        changes: [
          { field: "key", from: "", to: proj.key },
          { field: "name", from: "", to: proj.name },
          { field: "states", from: [], to: states.map((s) => s.name) },
        ],
        snapshot: this.#projectSnapshot(proj),
        at: now,
      });
      return { created: proj, commit: c };
    });
    this.#logCommit(commit);
    this.emit({ action: "project-created", projectId: created.id, key: created.key, commitId: commit.id });
    return this.projectView(created, commitActor || user);
  }

  createProjectAsAgent(input, agent, { requesterUser = null } = {}) {
    if (!agent || agent.enabled === false) throw new TaskError("Accesso negato.", 403);
    const ownerId = requesterUser?.id
      || (this.knowledge?.ownerMemory ? this.knowledge.ownerId(agent) : "")
      || this.store.panelUsers().find((u) => !u.blocked && u.role === "owner")?.id
      || "";
    const owner = (ownerId ? this.store.panelUser(ownerId) : null) || requesterUser || { id: ownerId || "local-owner", name: "Owner", role: "owner", blocked: false };
    if (owner.blocked) throw new TaskError("Accesso negato.", 403);
    const sealed = Boolean(this.knowledge?.isSealed(agent));
    let agents;
    if (sealed) {
      agents = [agent.id];
    } else if (input?.agents === undefined) {
      agents = ["*"];
    } else {
      const resolved = [];
      for (const item of Array.isArray(input.agents) ? input.agents : [input.agents]) {
        const ref = String(item || "").trim();
        if (ref === "*") { resolved.push("*"); continue; }
        const found = this.store.agent(ref) || this.store.agents().find((a) => a.name.toLowerCase() === ref.toLowerCase());
        if (found) resolved.push(found.id);
      }
      agents = resolved.includes("*") || resolved.includes(agent.id) ? resolved : [...resolved, agent.id];
    }
    const actor = { kind: "agent", id: agent.id, name: agent.name, agent, user: requesterUser || null };
    return this.createProject({ ...input, agents }, owner, { commitActor: actor });
  }

  #writeMembers(projectId, members, ownerId) {
    if (!Array.isArray(members)) return;
    this.db.prepare("DELETE FROM task_project_members WHERE project_id = ?").run(projectId);
    const insert = this.db.prepare("INSERT OR REPLACE INTO task_project_members (project_id, user_id, role) VALUES (?, ?, ?)");
    for (const entry of members) {
      const userId = String(entry?.userId || entry?.id || "").trim();
      const role = String(entry?.role || "").trim().toLowerCase();
      if (!userId || userId === ownerId) continue;
      if (!MEMBER_ROLES.includes(role)) throw new TaskError(`Ruolo membro non valido: ${role}`);
      if (!this.store.panelUser(userId)) continue;
      insert.run(projectId, userId, role);
    }
  }

  updateProject(idOrKey, input, user) {
    const project = this.rawProject(idOrKey);
    if (!project || !this.canRead(project, user)) throw new TaskError("Progetto non trovato.", 404);
    if (!this.canManage(project, user)) throw new TaskError("Solo il proprietario o un amministratore può modificare il progetto.", 403);
    const name = input?.name !== undefined ? singleLine(input.name, 80, "Nome progetto") : project.name;
    const description = input?.description !== undefined ? multiLine(input.description, 4000, "Descrizione") : project.description;
    const color = input?.color !== undefined ? cleanColor(input.color, project.color) : project.color;
    const archived = input?.archived !== undefined ? Boolean(input.archived) : project.archived;
    const defaultAccess = input?.defaultAccess !== undefined ? String(input.defaultAccess).trim().toLowerCase() : project.defaultAccess;
    if (!ACCESS_LEVELS.includes(defaultAccess)) throw new TaskError("Livello di accesso predefinito non valido.");
    const agents = input?.agents !== undefined ? cleanAgentsList(input.agents, this.store) : project.agents;
    const now = new Date().toISOString();

    const beforeSnap = this.#projectSnapshot(project);
    const { updated, commit } = this.tx(() => {
      if (input?.states !== undefined) {
        if (!Array.isArray(input.states) || !input.states.length || input.states.length > MAX_STATES) {
          throw new TaskError(`Indica tra 1 e ${MAX_STATES} stati Kanban.`);
        }
        const incoming = input.states.map((item, idx) => cleanStateInput(item, idx));
        const seenNames = new Set();
        for (const state of incoming) {
          const lower = state.name.toLowerCase();
          if (seenNames.has(lower)) throw new TaskError(`Stato duplicato: ${state.name}`);
          seenNames.add(lower);
        }
        const existing = this.statesOf(project.id);
        const existingIds = new Set(existing.map((s) => s.id));
        const keptIds = new Set(incoming.filter((s) => s.id && existingIds.has(s.id)).map((s) => s.id));
        const removedIds = existing.filter((s) => !keptIds.has(s.id)).map((s) => s.id);
        for (const removedId of removedIds) {
          const used = this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state_id = ?").get(removedId)?.n || 0;
          if (used > 0) {
            const st = existing.find((s) => s.id === removedId);
            throw new TaskError(`Impossibile eliminare lo stato «${st?.name || removedId}»: contiene ${used} task. Spostali prima in un altro stato.`, 409);
          }
        }
        for (const removedId of removedIds) {
          this.db.prepare("DELETE FROM task_states WHERE id = ? AND project_id = ?").run(removedId, project.id);
        }
        // Temporarily rename kept states to avoid transient unique collisions during renames/swaps.
        for (const state of existing) {
          if (keptIds.has(state.id)) {
            this.db.prepare("UPDATE task_states SET name = ? WHERE id = ?").run(`__tmp_${state.id}`, state.id);
          }
        }
        const updateState = this.db.prepare("UPDATE task_states SET name = ?, category = ?, color = ?, position = ? WHERE id = ? AND project_id = ?");
        const insertState = this.db.prepare("INSERT INTO task_states (id, project_id, name, category, color, position) VALUES (?, ?, ?, ?, ?, ?)");
        for (const state of incoming) {
          if (state.id && existingIds.has(state.id)) {
            updateState.run(state.name, state.category, state.color, state.position, state.id, project.id);
          } else {
            insertState.run(uid("ts"), project.id, state.name, state.category, state.color, state.position);
          }
        }
      }
      if (input?.members !== undefined) {
        this.#writeMembers(project.id, input.members, project.ownerId);
      }
      this.db.prepare(`UPDATE task_projects SET name = ?, description = ?, color = ?, default_access = ?, agents = ?, archived = ?, updated_at = ? WHERE id = ?`)
        .run(name, description, color, defaultAccess, JSON.stringify(agents), archived ? 1 : 0, now, project.id);
      const next = this.rawProject(project.id);
      const afterSnap = this.#projectSnapshot(next);
      const changes = [];
      if (beforeSnap.name !== afterSnap.name) changes.push({ field: "name", from: beforeSnap.name, to: afterSnap.name });
      if (beforeSnap.description !== afterSnap.description) changes.push({ field: "description", from: snippet(beforeSnap.description), to: snippet(afterSnap.description) });
      if (beforeSnap.color !== afterSnap.color) changes.push({ field: "color", from: beforeSnap.color, to: afterSnap.color });
      if (beforeSnap.defaultAccess !== afterSnap.defaultAccess) changes.push({ field: "defaultAccess", from: beforeSnap.defaultAccess, to: afterSnap.defaultAccess });
      if (!sameJson(beforeSnap.agents, afterSnap.agents)) changes.push({ field: "agents", from: beforeSnap.agents, to: afterSnap.agents });
      if (beforeSnap.archived !== afterSnap.archived) changes.push({ field: "archived", from: beforeSnap.archived, to: afterSnap.archived });
      if (!sameJson(beforeSnap.states, afterSnap.states)) changes.push({ field: "states", from: beforeSnap.states.map((s) => s.name), to: afterSnap.states.map((s) => s.name) });
      if (!sameJson(beforeSnap.members, afterSnap.members)) changes.push({ field: "members", from: beforeSnap.members.map((m) => `${m.name}:${m.role}`), to: afterSnap.members.map((m) => `${m.name}:${m.role}`) });
      const c = changes.length ? this.#recordCommit({
        project: next,
        action: "project.updated",
        actor: user,
        message: `Aggiornato progetto ${next.key} (${changes.map((ch) => ch.field).join(", ")})`,
        changes,
        snapshot: afterSnap,
        at: now,
      }) : null;
      return { updated: next, commit: c };
    });
    if (commit) this.#logCommit(commit);
    this.emit({ action: "project-updated", projectId: updated.id, key: updated.key, commitId: commit?.id || "" });
    return this.projectView(updated, user);
  }

  deleteProject(idOrKey, user) {
    const project = this.rawProject(idOrKey);
    if (!project || !this.canRead(project, user)) throw new TaskError("Progetto non trovato.", 404);
    if (!this.canManage(project, user)) throw new TaskError("Solo il proprietario o un amministratore può eliminare il progetto.", 403);
    const now = new Date().toISOString();
    const beforeSnap = this.#projectSnapshot(project);
    const taskCount = this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?").get(project.id)?.n || 0;
    const commit = this.tx(() => {
      const c = this.#recordCommit({
        project,
        action: "project.deleted",
        actor: user,
        message: `Eliminato progetto ${project.key} · ${project.name}`,
        changes: [{ field: "tasksDeleted", from: taskCount, to: 0 }],
        snapshot: beforeSnap,
        at: now,
      });
      this.db.prepare("UPDATE thread_plans SET task_id = '' WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)").run(project.id);
      this.db.prepare("DELETE FROM task_projects WHERE id = ?").run(project.id);
      return c;
    });
    this.#logCommit(commit);
    this.emit({ action: "project-deleted", projectId: project.id, key: project.key, commitId: commit.id });
    return { deleted: true, id: project.id, key: project.key, commitId: commit.id };
  }

  /* ---------- tasks ---------- */

  rawTask(idOrKey) {
    const ref = String(idOrKey ?? "").trim();
    if (!ref) return null;
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ? OR key = ? COLLATE NOCASE").get(ref, ref);
    return taskRow(row);
  }

  resolveState(projectId, stateRef) {
    const states = this.statesOf(projectId);
    if (!states.length) throw new TaskError("Il progetto non ha stati configurati.", 400);
    if (!stateRef) {
      return states.find((s) => s.category === "unstarted") || states[0];
    }
    const text = String(stateRef).trim();
    const byId = states.find((s) => s.id === text);
    if (byId) return byId;
    const lower = text.toLowerCase();
    const byName = states.find((s) => s.name.toLowerCase() === lower);
    if (byName) return byName;
    const byCat = states.find((s) => s.category === lower);
    if (byCat) return byCat;
    throw new TaskError(`Stato non trovato nel progetto: ${text}`);
  }

  resolveAssignee(input, existing = { assigneeKind: "", assigneeId: "" }) {
    if (input?.assignee === null || input?.assignee === "" || input?.assigneeId === "" || input?.assigneeKind === "") {
      if (input?.assignee !== undefined || input?.assigneeId !== undefined || input?.assigneeKind !== undefined) {
        return { assigneeKind: "", assigneeId: "" };
      }
    }
    let kind = input?.assigneeKind !== undefined ? String(input.assigneeKind || "").trim().toLowerCase() : existing.assigneeKind;
    let id = input?.assigneeId !== undefined ? String(input.assigneeId || "").trim() : existing.assigneeId;

    // Convenience shorthand for agents/API: `assignee: "ag_..."` or `"user:..."` or `"agent:..."` or agent/user name.
    if (input?.assignee !== undefined && input?.assigneeId === undefined) {
      const ref = String(input.assignee || "").trim();
      if (!ref || ref.toLowerCase() === "none" || ref.toLowerCase() === "unassigned") {
        return { assigneeKind: "", assigneeId: "" };
      }
      if (ref.startsWith("agent:")) {
        kind = "agent"; id = ref.slice(6).trim();
      } else if (ref.startsWith("user:")) {
        kind = "user"; id = ref.slice(5).trim();
      } else {
        const agent = this.store.agent(ref) || this.store.agents().find((a) => a.name.toLowerCase() === ref.toLowerCase());
        if (agent) { kind = "agent"; id = agent.id; }
        else {
          const person = this.store.panelUser(ref) || this.store.panelUsers().find((u) => u.name.toLowerCase() === ref.toLowerCase() || u.email.toLowerCase() === ref.toLowerCase());
          if (person) { kind = "user"; id = person.id; }
          else throw new TaskError(`Assegnatario non trovato: ${ref}`);
        }
      }
    }

    if (!id) return { assigneeKind: "", assigneeId: "" };
    if (kind === "agent") {
      const agent = this.store.agent(id);
      if (!agent) throw new TaskError(`Agente assegnatario non trovato: ${id}`);
      return { assigneeKind: "agent", assigneeId: agent.id };
    }
    if (kind === "user") {
      const person = this.store.panelUser(id);
      if (!person) throw new TaskError(`Utente assegnatario non trovato: ${id}`);
      return { assigneeKind: "user", assigneeId: person.id };
    }
    // Auto-detect kind when only id was provided.
    if (this.store.agent(id)) return { assigneeKind: "agent", assigneeId: id };
    if (this.store.panelUser(id)) return { assigneeKind: "user", assigneeId: id };
    throw new TaskError(`Assegnatario non valido: ${id}`);
  }

  assigneeInfo(kind, id) {
    if (!kind || !id) return null;
    if (kind === "agent") {
      const agent = this.store.agent(id);
      return agent ? { kind: "agent", id: agent.id, name: agent.name, color: agent.color || "#e8a33d" } : { kind: "agent", id, name: id, color: "#858aa0" };
    }
    const person = this.store.panelUser(id);
    return person ? { kind: "user", id: person.id, name: person.name || person.email || person.id, email: person.email || "", avatar: person.avatar || "" }
      : { kind: "user", id, name: id, email: "", avatar: "" };
  }

  plansForTasks(taskIds, { includeItems = false } = {}) {
    const out = new Map();
    if (!taskIds.length) return out;
    const rows = this.db.prepare(`SELECT * FROM thread_plans WHERE task_id IN (SELECT value FROM json_each(?))
      ORDER BY status NOT IN ('active', 'blocked'), updated_at DESC, id`).all(JSON.stringify(taskIds));
    const planIds = rows.map((row) => row.id);
    const reasoningTasks = includeItems && planIds.length
      ? Map.groupBy(this.store.plans.tasks(planIds), (item) => item.planId)
      : new Map();
    for (const row of rows) {
      const raw = this.store.plans.raw(row.channel_id, row.id);
      if (!raw) continue;
      const plan = this.store.plans.withDependencies(raw);
      const agent = this.store.agent(plan.agentId);
      const summary = {
        id: plan.id,
        name: plan.name,
        status: plan.status,
        done: plan.done,
        total: plan.items.length,
        next: plan.next,
        blockedReason: plan.blockedReason || "",
        waitingOn: plan.waitingOn || [],
        revision: plan.revision,
        agentId: plan.agentId,
        agentName: agent?.name || plan.agentId,
        color: agent?.color || "#264cd6",
        channelId: plan.channelId,
        updatedAt: plan.updatedAt,
        ...(includeItems ? { items: plan.items, tasksWithReasoning: reasoningTasks.get(plan.id) || [] } : {}),
      };
      if (!out.has(row.task_id)) out.set(row.task_id, []);
      out.get(row.task_id).push(summary);
    }
    return out;
  }

  taskSummariesByIds(taskIds) {
    const out = new Map();
    const ids = [...new Set((taskIds || []).filter(Boolean))];
    if (!ids.length) return out;
    const rows = this.db.prepare(`
      SELECT t.id, t.key, t.title, t.project_id AS projectId, t.state_id AS stateId,
             p.key AS projectKey, p.name AS projectName, p.color AS projectColor,
             s.name AS stateName, s.category AS stateCategory, s.color AS stateColor
      FROM tasks t
      JOIN task_projects p ON p.id = t.project_id
      JOIN task_states s ON s.id = t.state_id
      WHERE t.id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(ids));
    for (const row of rows) {
      out.set(row.id, {
        id: row.id,
        key: row.key,
        title: row.title,
        projectId: row.projectId,
        projectKey: row.projectKey,
        projectName: row.projectName,
        projectColor: row.projectColor,
        stateId: row.stateId,
        stateName: row.stateName,
        stateCategory: row.stateCategory,
        stateColor: row.stateColor || CATEGORY_COLORS[row.stateCategory] || "#4a5270",
      });
    }
    return out;
  }

  enrichTasks(tasks, { includePlanItems = false } = {}) {
    if (!tasks.length) return [];
    const taskIds = tasks.map((t) => t.id);
    const projectIds = [...new Set(tasks.map((t) => t.projectId))];
    const projects = new Map(this.db.prepare("SELECT * FROM task_projects WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(projectIds)).map((row) => [row.id, projectRow(row)]));
    const states = new Map(this.db.prepare("SELECT * FROM task_states WHERE project_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(projectIds)).map((row) => [row.id, stateRow(row)]));
    const subRows = this.db.prepare(`
      SELECT t.parent_id AS parentId, COUNT(*) AS total,
             SUM(CASE WHEN s.category = 'completed' THEN 1 ELSE 0 END) AS done
      FROM tasks t JOIN task_states s ON s.id = t.state_id
      WHERE t.parent_id IN (SELECT value FROM json_each(?))
      GROUP BY t.parent_id
    `).all(JSON.stringify(taskIds));
    const subtasks = new Map(subRows.map((r) => [r.parentId, { total: Number(r.total) || 0, done: Number(r.done) || 0 }]));
    const commentRows = this.db.prepare("SELECT task_id AS taskId, COUNT(*) AS n FROM task_comments WHERE task_id IN (SELECT value FROM json_each(?)) GROUP BY task_id").all(JSON.stringify(taskIds));
    const comments = new Map(commentRows.map((r) => [r.taskId, Number(r.n) || 0]));
    const plansByTask = this.plansForTasks(taskIds, { includeItems: includePlanItems });
    const parentIds = [...new Set(tasks.map((t) => t.parentId).filter(Boolean))];
    const parents = this.taskSummariesByIds(parentIds);

    return tasks.map((task) => {
      const project = projects.get(task.projectId);
      const state = states.get(task.stateId);
      const sub = subtasks.get(task.id) || { total: 0, done: 0 };
      return {
        ...task,
        projectKey: project?.key || "",
        projectName: project?.name || "",
        projectColor: project?.color || "#264cd6",
        state: state || { id: task.stateId, name: "", category: "unstarted", color: "#4a5270", position: 0 },
        assignee: this.assigneeInfo(task.assigneeKind, task.assigneeId),
        parent: task.parentId ? parents.get(task.parentId) || null : null,
        subtaskCount: sub.total,
        subtaskDoneCount: sub.done,
        commentCount: comments.get(task.id) || 0,
        plans: plansByTask.get(task.id) || [],
      };
    });
  }

  listTasks(filters = {}, actor) {
    const visible = this.listProjects(actor, { includeArchived: Boolean(filters.includeArchived) });
    const visibleIds = new Set(visible.map((p) => p.id));
    if (!visibleIds.size) return [];

    const clauses = ["t.project_id IN (SELECT value FROM json_each(?))"];
    const params = [JSON.stringify([...visibleIds])];

    if (filters.project || filters.projectId) {
      const project = this.rawProject(filters.project || filters.projectId);
      if (!project || !visibleIds.has(project.id)) return [];
      clauses.push("t.project_id = ?");
      params.push(project.id);
    }
    if (filters.stateId) {
      clauses.push("t.state_id = ?");
      params.push(String(filters.stateId));
    } else if (filters.state) {
      const st = String(filters.state).trim();
      clauses.push("(t.state_id = ? OR LOWER(s.name) = LOWER(?) OR LOWER(s.category) = LOWER(?))");
      params.push(st, st, st);
    }
    if (filters.category) {
      clauses.push("s.category = ?");
      params.push(String(filters.category).trim().toLowerCase());
    }
    if (filters.includeDone === false) {
      clauses.push("s.category NOT IN ('completed', 'canceled')");
    }
    if (filters.priority !== undefined && filters.priority !== "" && filters.priority !== "all") {
      clauses.push("t.priority = ?");
      params.push(parsePriority(filters.priority));
    }
    if (filters.assigneeKind && filters.assigneeId) {
      clauses.push("t.assignee_kind = ? AND t.assignee_id = ?");
      params.push(String(filters.assigneeKind), String(filters.assigneeId));
    } else if (filters.assignee === "unassigned") {
      clauses.push("t.assignee_id = ''");
    } else if (filters.assignee) {
      try {
        const resolved = this.resolveAssignee({ assignee: filters.assignee });
        if (resolved.assigneeId) {
          clauses.push("t.assignee_kind = ? AND t.assignee_id = ?");
          params.push(resolved.assigneeKind, resolved.assigneeId);
        }
      } catch {
        return [];
      }
    }
    if (filters.parentId) {
      const parent = this.rawTask(filters.parentId);
      if (!parent) return [];
      clauses.push("t.parent_id = ?");
      params.push(parent.id);
    }
    if (filters.threadId) {
      clauses.push("t.thread_id = ?");
      params.push(String(filters.threadId));
    }
    if (filters.label) {
      const label = String(filters.label).trim().toLowerCase();
      clauses.push("EXISTS (SELECT 1 FROM json_each(t.labels) WHERE LOWER(value) = ?)");
      params.push(label);
    }
    if (filters.q || filters.query) {
      const needle = `%${String(filters.q || filters.query).trim().toLowerCase()}%`;
      clauses.push("(LOWER(t.key) LIKE ? OR LOWER(t.title) LIKE ? OR LOWER(t.description) LIKE ? OR LOWER(t.labels) LIKE ?)");
      params.push(needle, needle, needle, needle);
    }

    const limit = Math.min(500, Math.max(1, Number(filters.limit) || 250));
    const rows = this.db.prepare(`
      SELECT t.*
      FROM tasks t
      JOIN task_states s ON s.id = t.state_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY s.position ASC, t.position ASC, t.number DESC
      LIMIT ?
    `).all(...params, limit).map(taskRow);
    return this.enrichTasks(rows);
  }

  getTask(idOrKey, actor) {
    const task = this.rawTask(idOrKey);
    if (!task) throw new TaskError("Task non trovato.", 404);
    const project = this.rawProject(task.projectId);
    if (!project || !this.canActorRead(project, actor)) throw new TaskError("Task non trovato.", 404);
    const [enriched] = this.enrichTasks([task], { includePlanItems: true });
    const subtasksRaw = this.db.prepare(`
      SELECT t.* FROM tasks t JOIN task_states s ON s.id = t.state_id
      WHERE t.parent_id = ? ORDER BY s.position ASC, t.position ASC, t.number ASC
    `).all(task.id).map(taskRow);
    const subtasks = this.enrichTasks(subtasksRaw);
    const comments = this.db.prepare("SELECT * FROM task_comments WHERE task_id = ? ORDER BY created_at ASC, id ASC")
      .all(task.id).map(commentRow).map((c) => ({
        ...c,
        author: this.assigneeInfo(c.authorKind, c.authorId) || { kind: c.authorKind, id: c.authorId, name: c.authorName },
      }));
    const outgoing = this.db.prepare("SELECT * FROM task_relations WHERE task_id = ?").all(task.id);
    const incoming = this.db.prepare("SELECT * FROM task_relations WHERE other_task_id = ?").all(task.id);
    const relatedIds = [...outgoing.map((r) => r.other_task_id), ...incoming.map((r) => r.task_id)];
    const summaries = this.taskSummariesByIds(relatedIds);
    const relations = [];
    for (const row of outgoing) {
      const target = summaries.get(row.other_task_id);
      if (!target) continue;
      const otherProject = this.rawProject(target.projectId);
      if (!otherProject || !this.canActorRead(otherProject, actor)) continue;
      relations.push({ id: row.id, type: row.type, task: target, createdAt: row.created_at });
    }
    for (const row of incoming) {
      const target = summaries.get(row.task_id);
      if (!target) continue;
      const otherProject = this.rawProject(target.projectId);
      if (!otherProject || !this.canActorRead(otherProject, actor)) continue;
      const inverseType = row.type === "blocks" ? "blocked_by" : row.type === "duplicate_of" ? "duplicated_by" : "related";
      relations.push({ id: row.id, type: inverseType, task: target, createdAt: row.created_at });
    }
    const commits = this.db.prepare("SELECT * FROM task_commits WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50").all(task.id).map(commitRow);
    const commitCount = this.db.prepare("SELECT COUNT(*) AS n FROM task_commits WHERE task_id = ?").get(task.id)?.n || 0;
    return {
      ...enriched,
      project: this.projectView(project, actor),
      states: this.statesOf(project.id),
      subtasks,
      comments,
      relations,
      commits,
      commitCount,
      canWrite: this.canActorWrite(project, actor),
      canManage: actor?.kind !== "agent" && this.canManage(project, actor?.user || actor),
    };
  }

  #assertNoParentCycle(taskId, parentId) {
    if (!parentId) return;
    if (parentId === taskId) throw new TaskError("Un task non può essere padre di sé stesso.");
    let cur = parentId;
    const seen = new Set([taskId]);
    for (let depth = 0; depth < 32 && cur; depth++) {
      if (seen.has(cur)) throw new TaskError("Ciclo rilevato nella gerarchia dei sub-task.");
      seen.add(cur);
      const row = this.db.prepare("SELECT parent_id FROM tasks WHERE id = ?").get(cur);
      cur = row?.parent_id || "";
    }
  }

  createTask(input, actor) {
    const projectRef = input?.projectId || input?.project || input?.projectKey;
    const project = this.rawProject(projectRef);
    if (!project || !this.canActorRead(project, actor)) throw new TaskError("Progetto non trovato.", 404);
    if (!this.canActorWrite(project, actor)) throw new TaskError("Non hai i permessi di scrittura su questo progetto.", 403);

    const title = singleLine(input?.title, 200, "Titolo del task");
    const description = multiLine(input?.description, 32000, "Descrizione");
    const state = this.resolveState(project.id, input?.stateId || input?.state);
    const priority = parsePriority(input?.priority, 0);
    const { assigneeKind, assigneeId } = this.resolveAssignee(input);
    const labels = cleanLabels(input?.labels) || [];
    const dueDate = cleanDueDate(input?.dueDate ?? input?.due_date);
    const artifactFolders = cleanArtifactFolders(input?.artifactFolders ?? input?.artifact_folders) || [];
    const threadId = String(input?.threadId ?? input?.thread_id ?? "").trim().slice(0, 160);

    let parentId = "";
    const parentRef = input?.parentId ?? input?.parent;
    if (parentRef) {
      const parent = this.rawTask(parentRef);
      if (!parent) throw new TaskError("Task padre non trovato.", 404);
      const parentProject = this.rawProject(parent.projectId);
      if (!parentProject || !this.canActorRead(parentProject, actor)) throw new TaskError("Task padre non accessibile.", 403);
      parentId = parent.id;
    }

    const now = new Date().toISOString();
    const completedAt = state.category === "completed" ? now : "";
    const id = uid("tk");
    const creatorKind = actor?.kind === "agent" ? "agent" : "user";
    const creatorId = actor?.id || actor?.user?.id || "";
    const creatorName = actor?.name || actor?.agent?.name || actor?.user?.name || actor?.user?.email || "";

    const { created, commit } = this.tx(() => {
      const row = this.db.prepare("SELECT key, next_number FROM task_projects WHERE id = ?").get(project.id);
      const number = Number(row.next_number) || 1;
      const key = `${row.key}-${number}`;
      this.db.prepare("UPDATE task_projects SET next_number = ?, updated_at = ? WHERE id = ?").run(number + 1, now, project.id);
      const maxPos = this.db.prepare("SELECT COALESCE(MAX(position), 0) AS m FROM tasks WHERE project_id = ? AND state_id = ?").get(project.id, state.id)?.m || 0;
      const position = typeof input?.position === "number" && Number.isFinite(input.position) ? input.position : maxPos + 1000;
      this.db.prepare(`
        INSERT INTO tasks (id, project_id, number, key, title, description, state_id, position, priority,
          assignee_kind, assignee_id, labels, due_date, parent_id, thread_id, artifact_folders,
          created_by_kind, created_by_id, created_by_name, created_at, updated_at, completed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, project.id, number, key, title, description, state.id, position, priority,
        assigneeKind, assigneeId, JSON.stringify(labels), dueDate, parentId || null, threadId, JSON.stringify(artifactFolders),
        creatorKind, creatorId, creatorName, now, now, completedAt);
      const next = this.rawTask(id);
      const snap = this.#taskSnapshot(next, project);
      const changes = [
        { field: "state", from: "", to: snap.state },
        ...(snap.priority !== "none" ? [{ field: "priority", from: "", to: snap.priority }] : []),
        ...(snap.assignee ? [{ field: "assignee", from: "", to: snap.assignee }] : []),
        ...(snap.labels.length ? [{ field: "labels", from: [], to: snap.labels }] : []),
        ...(snap.dueDate ? [{ field: "dueDate", from: "", to: snap.dueDate }] : []),
        ...(snap.parentKey ? [{ field: "parent", from: "", to: snap.parentKey }] : []),
        ...(snap.threadId ? [{ field: "thread", from: "", to: snap.threadId }] : []),
      ];
      const c = this.#recordCommit({
        project,
        task: next,
        action: "task.created",
        actor,
        message: `Creato ${next.key} · ${next.title}`,
        changes,
        snapshot: snap,
        at: now,
      });
      return { created: next, commit: c };
    });

    this.#logCommit(commit);
    this.emit({ action: "task-created", projectId: project.id, taskId: created.id, key: created.key, commitId: commit.id });
    return this.getTask(created.id, actor);
  }

  #computePosition(projectId, stateId, taskId, { position, beforeTaskId, afterTaskId }) {
    if (typeof position === "number" && Number.isFinite(position)) return position;
    const siblings = this.db.prepare("SELECT id, position FROM tasks WHERE project_id = ? AND state_id = ? AND id != ? ORDER BY position ASC, number DESC")
      .all(projectId, stateId, taskId);
    if (beforeTaskId) {
      const idx = siblings.findIndex((s) => s.id === beforeTaskId);
      if (idx === 0) return siblings[0].position - 1000;
      if (idx > 0) return (siblings[idx - 1].position + siblings[idx].position) / 2;
    }
    if (afterTaskId) {
      const idx = siblings.findIndex((s) => s.id === afterTaskId);
      if (idx >= 0 && idx < siblings.length - 1) return (siblings[idx].position + siblings[idx + 1].position) / 2;
      if (idx >= 0) return siblings[idx].position + 1000;
    }
    return (siblings.at(-1)?.position || 0) + 1000;
  }

  updateTask(idOrKey, input, actor) {
    const task = this.rawTask(idOrKey);
    if (!task) throw new TaskError("Task non trovato.", 404);
    const project = this.rawProject(task.projectId);
    if (!project || !this.canActorRead(project, actor)) throw new TaskError("Task non trovato.", 404);
    if (!this.canActorWrite(project, actor)) throw new TaskError("Non hai i permessi di scrittura su questo progetto.", 403);

    const title = input?.title !== undefined ? singleLine(input.title, 200, "Titolo del task") : task.title;
    const description = input?.description !== undefined ? multiLine(input.description, 32000, "Descrizione") : task.description;
    const targetState = (input?.stateId !== undefined || input?.state !== undefined)
      ? this.resolveState(project.id, input.stateId ?? input.state)
      : this.resolveState(project.id, task.stateId);
    const stateChanged = targetState.id !== task.stateId;
    const priority = input?.priority !== undefined ? parsePriority(input.priority, task.priority) : task.priority;
    const { assigneeKind, assigneeId } = this.resolveAssignee(input, task);
    const labels = input?.labels !== undefined ? cleanLabels(input.labels) : task.labels;
    const dueDate = (input?.dueDate !== undefined || input?.due_date !== undefined)
      ? cleanDueDate(input.dueDate ?? input.due_date) : task.dueDate;
    const artifactFolders = (input?.artifactFolders !== undefined || input?.artifact_folders !== undefined)
      ? cleanArtifactFolders(input.artifactFolders ?? input.artifact_folders) : task.artifactFolders;
    const threadId = (input?.threadId !== undefined || input?.thread_id !== undefined)
      ? String(input.threadId ?? input.thread_id ?? "").trim().slice(0, 160) : task.threadId;

    let parentId = task.parentId;
    if (input?.parentId !== undefined || input?.parent !== undefined) {
      const parentRef = input.parentId ?? input.parent;
      if (!parentRef) {
        parentId = "";
      } else {
        const parent = this.rawTask(parentRef);
        if (!parent) throw new TaskError("Task padre non trovato.", 404);
        const parentProject = this.rawProject(parent.projectId);
        if (!parentProject || !this.canActorRead(parentProject, actor)) throw new TaskError("Task padre non accessibile.", 403);
        this.#assertNoParentCycle(task.id, parent.id);
        parentId = parent.id;
      }
    }

    const now = new Date().toISOString();
    let completedAt = task.completedAt;
    if (stateChanged) {
      completedAt = targetState.category === "completed" ? now : "";
    }

    const positionRequested = input?.position !== undefined || input?.beforeTaskId !== undefined || input?.afterTaskId !== undefined;
    const nextPosition = (stateChanged || positionRequested)
      ? this.#computePosition(project.id, targetState.id, task.id, {
        position: input?.position,
        beforeTaskId: input?.beforeTaskId,
        afterTaskId: input?.afterTaskId,
      })
      : task.position;

    const beforeSnap = this.#taskSnapshot(task, project);
    const oldState = this.statesOf(project.id).find((s) => s.id === task.stateId);
    const nextAssignee = this.assigneeInfo(assigneeKind, assigneeId);
    const nextParent = parentId ? this.rawTask(parentId) : null;
    const changes = [];
    if (stateChanged) changes.push({ field: "state", from: oldState?.name || task.stateId, to: targetState.name });
    else if (positionRequested && nextPosition !== task.position) changes.push({ field: "position", from: task.position, to: nextPosition });
    if (title !== task.title) changes.push({ field: "title", from: task.title, to: title });
    if (description !== task.description) changes.push({ field: "description", from: snippet(task.description), to: snippet(description) });
    if (priority !== task.priority) changes.push({ field: "priority", from: PRIORITIES[task.priority] || "none", to: PRIORITIES[priority] || "none" });
    if (assigneeKind !== task.assigneeKind || assigneeId !== task.assigneeId) changes.push({ field: "assignee", from: beforeSnap.assignee, to: nextAssignee?.name || "" });
    if (!sameJson(labels, task.labels)) changes.push({ field: "labels", from: task.labels, to: labels });
    if (dueDate !== task.dueDate) changes.push({ field: "dueDate", from: task.dueDate, to: dueDate });
    if (parentId !== task.parentId) changes.push({ field: "parent", from: beforeSnap.parentKey, to: nextParent?.key || "" });
    if (threadId !== task.threadId) changes.push({ field: "thread", from: task.threadId, to: threadId });
    if (!sameJson(artifactFolders, task.artifactFolders)) changes.push({ field: "artifactFolders", from: task.artifactFolders, to: artifactFolders });

    if (!changes.length) return this.getTask(task.id, actor);

    const onlyThread = changes.length === 1 && changes[0].field === "thread";
    const onlyPos = changes.length === 1 && changes[0].field === "position";
    const commitAction = stateChanged || onlyPos ? "task.moved" : onlyThread ? (threadId ? "thread.linked" : "thread.unlinked") : "task.updated";
    const otherFields = changes.filter((c) => c.field !== "state" && c.field !== "position").map((c) => c.field);
    const commitMessage = stateChanged
      ? `Spostato ${task.key}: ${oldState?.name || task.stateId} → ${targetState.name}${otherFields.length ? ` (+${otherFields.join(", ")})` : ""}`
      : onlyPos
        ? `Riordinato ${task.key} in ${targetState.name}`
        : onlyThread
          ? (threadId ? `Collegato thread a ${task.key}` : `Scollegato thread da ${task.key}`)
          : `Aggiornato ${task.key} (${changes.map((c) => c.field).join(", ")})`;

    const commit = this.tx(() => {
      this.db.prepare(`
        UPDATE tasks
        SET title = ?, description = ?, state_id = ?, position = ?, priority = ?,
            assignee_kind = ?, assignee_id = ?, labels = ?, due_date = ?, parent_id = ?,
            thread_id = ?, artifact_folders = ?, updated_at = ?, completed_at = ?
        WHERE id = ?
      `).run(title, description, targetState.id, nextPosition, priority,
        assigneeKind, assigneeId, JSON.stringify(labels), dueDate, parentId || null,
        threadId, JSON.stringify(artifactFolders), now, completedAt, task.id);
      const next = this.rawTask(task.id);
      return this.#recordCommit({
        project,
        task: next,
        action: commitAction,
        actor,
        message: commitMessage,
        changes,
        snapshot: this.#taskSnapshot(next, project),
        at: now,
      });
    });

    this.#logCommit(commit);
    this.emit({ action: stateChanged ? "task-moved" : "task-updated", projectId: project.id, taskId: task.id, key: task.key, commitId: commit.id });
    return this.getTask(task.id, actor);
  }

  deleteTask(idOrKey, actor) {
    const task = this.rawTask(idOrKey);
    if (!task) throw new TaskError("Task non trovato.", 404);
    const project = this.rawProject(task.projectId);
    if (!project || !this.canActorRead(project, actor)) throw new TaskError("Task non trovato.", 404);
    if (!this.canActorWrite(project, actor)) throw new TaskError("Non hai i permessi di scrittura su questo progetto.", 403);
    const now = new Date().toISOString();
    const beforeSnap = this.#taskSnapshot(task, project);
    const commit = this.tx(() => {
      const c = this.#recordCommit({
        project,
        task,
        action: "task.deleted",
        actor,
        message: `Eliminato ${task.key} · ${task.title}`,
        changes: [{ field: "state", from: beforeSnap.state, to: "deleted" }],
        snapshot: beforeSnap,
        at: now,
      });
      this.db.prepare("UPDATE thread_plans SET task_id = '' WHERE task_id = ?").run(task.id);
      this.db.prepare("DELETE FROM tasks WHERE id = ?").run(task.id);
      return c;
    });
    this.#logCommit(commit);
    this.emit({ action: "task-deleted", projectId: project.id, taskId: task.id, key: task.key, commitId: commit.id });
    return { deleted: true, id: task.id, key: task.key, commitId: commit.id };
  }

  /* ---------- comments ---------- */

  addComment(taskIdOrKey, body, actor) {
    const task = this.rawTask(taskIdOrKey);
    if (!task) throw new TaskError("Task non trovato.", 404);
    const project = this.rawProject(task.projectId);
    if (!project || !this.canActorRead(project, actor)) throw new TaskError("Task non trovato.", 404);
    if (!this.canActorWrite(project, actor)) throw new TaskError("Non hai i permessi di scrittura su questo progetto.", 403);
    const text = multiLine(body, 16000, "Commento", { required: true });
    const now = new Date().toISOString();
    const id = uid("tc");
    const authorKind = actor?.kind === "agent" ? "agent" : "user";
    const authorId = actor?.id || actor?.user?.id || "";
    const authorName = actor?.name || actor?.agent?.name || actor?.user?.name || actor?.user?.email || "";
    const commit = this.tx(() => {
      this.db.prepare("INSERT INTO task_comments (id, task_id, author_kind, author_id, author_name, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, task.id, authorKind, authorId, authorName, text, now, now);
      this.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now, task.id);
      return this.#recordCommit({
        project,
        task,
        action: "comment.added",
        actor,
        message: `Commento su ${task.key}: ${snippet(text, 90)}`,
        changes: [{ field: "comment", from: "", to: snippet(text, 180) }],
        snapshot: this.#taskSnapshot(this.rawTask(task.id), project),
        at: now,
      });
    });
    this.#logCommit(commit);
    this.emit({ action: "comment-added", projectId: project.id, taskId: task.id, key: task.key, commitId: commit.id });
    const created = commentRow(this.db.prepare("SELECT * FROM task_comments WHERE id = ?").get(id));
    return { ...created, author: this.assigneeInfo(created.authorKind, created.authorId) || { kind: created.authorKind, id: created.authorId, name: created.authorName } };
  }

  updateComment(taskIdOrKey, commentId, body, actor) {
    const task = this.rawTask(taskIdOrKey);
    if (!task) throw new TaskError("Task non trovato.", 404);
    const project = this.rawProject(task.projectId);
    if (!project || !this.canActorWrite(project, actor)) throw new TaskError("Accesso negato.", 403);
    const comment = commentRow(this.db.prepare("SELECT * FROM task_comments WHERE id = ? AND task_id = ?").get(commentId, task.id));
    if (!comment) throw new TaskError("Commento non trovato.", 404);
    const actorKind = actor?.kind === "agent" ? "agent" : "user";
    const actorId = actor?.id || actor?.user?.id || "";
    const isAuthor = comment.authorKind === actorKind && comment.authorId === actorId;
    const isManager = actorKind === "user" && this.canManage(project, actor?.user || actor);
    if (!isAuthor && !isManager) throw new TaskError("Puoi modificare solo i tuoi commenti.", 403);
    const text = multiLine(body, 16000, "Commento", { required: true });
    const now = new Date().toISOString();
    const commit = this.tx(() => {
      this.db.prepare("UPDATE task_comments SET body = ?, updated_at = ? WHERE id = ?").run(text, now, comment.id);
      this.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now, task.id);
      if (text === comment.body) return null;
      return this.#recordCommit({
        project,
        task,
        action: "comment.updated",
        actor,
        message: `Modificato commento su ${task.key}`,
        changes: [{ field: "comment", from: snippet(comment.body, 140), to: snippet(text, 140) }],
        snapshot: this.#taskSnapshot(this.rawTask(task.id), project),
        at: now,
      });
    });
    if (commit) this.#logCommit(commit);
    this.emit({ action: "comment-updated", projectId: project.id, taskId: task.id, key: task.key, commitId: commit?.id || "" });
    const updated = commentRow(this.db.prepare("SELECT * FROM task_comments WHERE id = ?").get(comment.id));
    return { ...updated, author: this.assigneeInfo(updated.authorKind, updated.authorId) || { kind: updated.authorKind, id: updated.authorId, name: updated.authorName } };
  }

  deleteComment(taskIdOrKey, commentId, actor) {
    const task = this.rawTask(taskIdOrKey);
    if (!task) throw new TaskError("Task non trovato.", 404);
    const project = this.rawProject(task.projectId);
    if (!project || !this.canActorWrite(project, actor)) throw new TaskError("Accesso negato.", 403);
    const comment = commentRow(this.db.prepare("SELECT * FROM task_comments WHERE id = ? AND task_id = ?").get(commentId, task.id));
    if (!comment) throw new TaskError("Commento non trovato.", 404);
    const actorKind = actor?.kind === "agent" ? "agent" : "user";
    const actorId = actor?.id || actor?.user?.id || "";
    const isAuthor = comment.authorKind === actorKind && comment.authorId === actorId;
    const isManager = actorKind === "user" && this.canManage(project, actor?.user || actor);
    if (!isAuthor && !isManager) throw new TaskError("Puoi eliminare solo i tuoi commenti.", 403);
    const now = new Date().toISOString();
    const commit = this.tx(() => {
      this.db.prepare("DELETE FROM task_comments WHERE id = ?").run(comment.id);
      this.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now, task.id);
      return this.#recordCommit({
        project,
        task,
        action: "comment.deleted",
        actor,
        message: `Eliminato commento su ${task.key}`,
        changes: [{ field: "comment", from: snippet(comment.body, 140), to: "" }],
        snapshot: this.#taskSnapshot(this.rawTask(task.id), project),
        at: now,
      });
    });
    this.#logCommit(commit);
    this.emit({ action: "comment-deleted", projectId: project.id, taskId: task.id, key: task.key, commitId: commit.id });
    return { deleted: true, id: comment.id };
  }

  /* ---------- relations ---------- */

  addRelation(taskIdOrKey, otherIdOrKey, type, actor) {
    const task = this.rawTask(taskIdOrKey);
    const other = this.rawTask(otherIdOrKey);
    if (!task || !other) throw new TaskError("Task non trovato.", 404);
    if (task.id === other.id) throw new TaskError("Un task non può essere collegato a sé stesso.");
    const project = this.rawProject(task.projectId);
    const otherProject = this.rawProject(other.projectId);
    if (!project || !this.canActorRead(project, actor) || !otherProject || !this.canActorRead(otherProject, actor)) {
      throw new TaskError("Task non trovato.", 404);
    }
    if (!this.canActorWrite(project, actor)) throw new TaskError("Non hai i permessi di scrittura su questo progetto.", 403);
    const relType = String(type || "").trim().toLowerCase();
    if (!RELATION_TYPES.includes(relType)) throw new TaskError("Tipo di relazione non valido (usa blocks, blocked_by, related, duplicate_of).");

    let leftId = task.id, rightId = other.id, storedType = relType;
    if (relType === "blocked_by") {
      leftId = other.id; rightId = task.id; storedType = "blocks";
    } else if (relType === "related" && leftId > rightId) {
      [leftId, rightId] = [rightId, leftId];
    }

    const now = new Date().toISOString();
    const id = uid("tr");
    const commit = this.tx(() => {
      const exists = this.db.prepare("SELECT id FROM task_relations WHERE task_id = ? AND other_task_id = ? AND type = ?").get(leftId, rightId, storedType);
      if (!exists) {
        this.db.prepare("INSERT INTO task_relations (id, task_id, other_task_id, type, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(id, leftId, rightId, storedType, now);
        this.db.prepare("UPDATE tasks SET updated_at = ? WHERE id IN (?, ?)").run(now, task.id, other.id);
        return this.#recordCommit({
          project,
          task,
          action: "relation.added",
          actor,
          message: `Relazione su ${task.key}: ${relType} ${other.key}`,
          changes: [{ field: "relation", from: "", to: `${relType} ${other.key}` }],
          snapshot: this.#taskSnapshot(this.rawTask(task.id), project),
          at: now,
        });
      }
      return null;
    });
    if (commit) this.#logCommit(commit);
    this.emit({ action: "relation-added", projectId: project.id, taskId: task.id, key: task.key, commitId: commit?.id || "" });
    return this.getTask(task.id, actor);
  }

  removeRelation(taskIdOrKey, relationIdOrSpec, actor) {
    const task = this.rawTask(taskIdOrKey);
    if (!task) throw new TaskError("Task non trovato.", 404);
    const project = this.rawProject(task.projectId);
    if (!project || !this.canActorWrite(project, actor)) throw new TaskError("Accesso negato.", 403);
    let removed = 0;
    const now = new Date().toISOString();
    let commit = null;
    this.tx(() => {
      let relLabel = "";
      if (typeof relationIdOrSpec === "string") {
        const existing = this.db.prepare("SELECT * FROM task_relations WHERE id = ? AND (task_id = ? OR other_task_id = ?)").get(relationIdOrSpec, task.id, task.id);
        if (existing) {
          const otherId = existing.task_id === task.id ? existing.other_task_id : existing.task_id;
          const otherTask = this.rawTask(otherId);
          const dirType = existing.task_id === task.id ? existing.type : (existing.type === "blocks" ? "blocked_by" : existing.type === "duplicate_of" ? "duplicated_by" : "related");
          relLabel = `${dirType} ${otherTask?.key || otherId}`;
          removed = this.db.prepare("DELETE FROM task_relations WHERE id = ?").run(existing.id).changes;
        }
      } else if (relationIdOrSpec && typeof relationIdOrSpec === "object") {
        const other = this.rawTask(relationIdOrSpec.other);
        if (!other) throw new TaskError("Task collegato non trovato.", 404);
        const relType = String(relationIdOrSpec.relation || relationIdOrSpec.type || "").trim().toLowerCase();
        relLabel = `${relType} ${other.key}`;
        if (relType === "blocked_by") {
          removed = this.db.prepare("DELETE FROM task_relations WHERE task_id = ? AND other_task_id = ? AND type = 'blocks'").run(other.id, task.id).changes;
        } else if (relType === "related") {
          const [a, b] = task.id < other.id ? [task.id, other.id] : [other.id, task.id];
          removed = this.db.prepare("DELETE FROM task_relations WHERE task_id = ? AND other_task_id = ? AND type = 'related'").run(a, b).changes;
        } else {
          removed = this.db.prepare("DELETE FROM task_relations WHERE task_id = ? AND other_task_id = ? AND type = ?").run(task.id, other.id, relType).changes;
        }
      }
      if (removed) {
        this.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now, task.id);
        commit = this.#recordCommit({
          project,
          task,
          action: "relation.removed",
          actor,
          message: `Rimossa relazione da ${task.key}: ${relLabel}`,
          changes: [{ field: "relation", from: relLabel, to: "" }],
          snapshot: this.#taskSnapshot(this.rawTask(task.id), project),
          at: now,
        });
      }
    });
    if (!removed) throw new TaskError("Relazione non trovata.", 404);
    if (commit) this.#logCommit(commit);
    this.emit({ action: "relation-removed", projectId: project.id, taskId: task.id, key: task.key, commitId: commit?.id || "" });
    return this.getTask(task.id, actor);
  }

  /* ---------- native Plans <-> Tasks integration ---------- */

  /**
   * Resolves the task id to attach to a thread plan:
   * - Explicit empty string "" -> no task linked.
   * - Explicit key/id -> verified against actor read/write access.
   * - Omitted (undefined) -> auto-links if the thread is bound to an accessible open task.
   */
  resolveTaskForPlan(channelId, taskRef, actor) {
    if (taskRef === "") return "";
    if (taskRef !== undefined && taskRef !== null) {
      const task = this.rawTask(taskRef);
      if (!task) throw new TaskError(`Task non trovato: ${taskRef}`, 404);
      const project = this.rawProject(task.projectId);
      if (!project || !this.canActorRead(project, actor)) throw new TaskError(`Task non accessibile: ${taskRef}`, 403);
      return task.id;
    }
    if (!channelId) return "";
    const linked = this.db.prepare(`
      SELECT t.* FROM tasks t JOIN task_states s ON s.id = t.state_id
      WHERE t.thread_id = ? AND s.category NOT IN ('completed', 'canceled')
      ORDER BY t.updated_at DESC
    `).all(String(channelId)).map(taskRow);
    const accessible = linked.filter((t) => {
      const project = this.rawProject(t.projectId);
      return project && this.canActorRead(project, actor);
    });
    return accessible.length === 1 ? accessible[0].id : "";
  }

  /**
   * When an active plan starts on a task whose state is Backlog or Todo (unstarted),
   * automatically move the task into the project's first "started" state (In Progress).
   * In Review and Done always stay explicit.
   */
  onPlanStarted(taskId, { plan = null, actor = null } = {}) {
    if (!taskId) return null;
    const task = this.rawTask(taskId);
    if (!task) return null;
    const project = this.rawProject(task.projectId);
    const states = this.statesOf(task.projectId);
    const current = states.find((s) => s.id === task.stateId);
    if (!current || !["backlog", "unstarted"].includes(current.category)) return null;
    const started = states.find((s) => s.category === "started");
    if (!started) return null;
    const now = new Date().toISOString();
    const planLabel = plan?.name ? ` «${plan.name}»` : "";
    const commit = this.tx(() => {
      const maxPos = this.db.prepare("SELECT COALESCE(MAX(position), 0) AS m FROM tasks WHERE project_id = ? AND state_id = ?").get(task.projectId, started.id)?.m || 0;
      this.db.prepare("UPDATE tasks SET state_id = ?, position = ?, updated_at = ? WHERE id = ?")
        .run(started.id, maxPos + 1000, now, task.id);
      if (!project) return null;
      return this.#recordCommit({
        project,
        task,
        action: "plan.started",
        actor: actor || (plan?.agentId ? { kind: "agent", id: plan.agentId } : null),
        message: `Avvio piano${planLabel} su ${task.key}: ${current.name} → ${started.name}`,
        changes: [
          ...(plan?.name ? [{ field: "plan", from: "", to: plan.name }] : []),
          { field: "state", from: current.name, to: started.name },
        ],
        snapshot: this.#taskSnapshot(this.rawTask(task.id), project),
        at: now,
      });
    });
    if (commit) this.#logCommit(commit);
    this.emit({ action: "task-auto-started", projectId: task.projectId, taskId: task.id, key: task.key, commitId: commit?.id || "" });
    return { taskId: task.id, key: task.key, stateId: started.id, stateName: started.name, commitId: commit?.id || "" };
  }

  recordPlanLink(taskId, plan, actor = null, { autoStart = true } = {}) {
    if (!taskId || !plan) return null;
    const task = this.rawTask(taskId);
    if (!task) return null;
    const project = this.rawProject(task.projectId);
    if (!project) return null;
    if (autoStart && plan.status === "active") {
      const started = this.onPlanStarted(taskId, { plan, actor });
      if (started) return started;
    }
    const now = new Date().toISOString();
    const commit = this.tx(() => {
      this.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now, task.id);
      return this.#recordCommit({
        project,
        task,
        action: "plan.linked",
        actor: actor || (plan.agentId ? { kind: "agent", id: plan.agentId } : null),
        message: `Collegato piano «${plan.name}» a ${task.key}`,
        changes: [{ field: "plan", from: "", to: plan.name }],
        snapshot: this.#taskSnapshot(this.rawTask(task.id), project),
        at: now,
      });
    });
    this.#logCommit(commit);
    this.emit({ action: "plan-linked", projectId: project.id, taskId: task.id, key: task.key, commitId: commit.id });
    return { taskId: task.id, key: task.key, commitId: commit.id };
  }

  recordPlanEvent(taskId, plan, event, actor = null, detail = "") {
    if (!taskId || !plan) return null;
    const task = this.rawTask(taskId);
    if (!task) return null;
    const project = this.rawProject(task.projectId);
    if (!project) return null;
    const labels = {
      completed: `Completato piano «${plan.name}» su ${task.key}`,
      blocked: `Bloccato piano «${plan.name}» su ${task.key}${detail ? `: ${snippet(detail, 100)}` : ""}`,
      resumed: `Ripreso piano «${plan.name}» su ${task.key}`,
      closed: `Chiuso piano «${plan.name}» su ${task.key}`,
    };
    const now = new Date().toISOString();
    const commit = this.tx(() => {
      this.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now, task.id);
      return this.#recordCommit({
        project,
        task,
        action: `plan.${event}`,
        actor: actor || (plan.agentId ? { kind: "agent", id: plan.agentId } : null),
        message: labels[event] || `Piano «${plan.name}» (${event}) su ${task.key}`,
        changes: [{ field: "plan", from: "", to: `${plan.name} (${detail ? `${event}: ${snippet(detail, 100)}` : event})` }],
        snapshot: this.#taskSnapshot(this.rawTask(task.id), project),
        at: now,
      });
    });
    this.#logCommit(commit);
    this.emit({ action: `plan-${event}`, projectId: project.id, taskId: task.id, key: task.key, commitId: commit.id });
    return { taskId: task.id, key: task.key, commitId: commit.id };
  }

  recordPlanUnlink(taskId, plan, actor = null) {
    if (!taskId || !plan) return null;
    const task = this.rawTask(taskId);
    if (!task) return null;
    const project = this.rawProject(task.projectId);
    if (!project) return null;
    const now = new Date().toISOString();
    const commit = this.tx(() => {
      this.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now, task.id);
      return this.#recordCommit({
        project,
        task,
        action: "plan.unlinked",
        actor: actor || (plan.agentId ? { kind: "agent", id: plan.agentId } : null),
        message: `Scollegato piano «${plan.name}» da ${task.key}`,
        changes: [{ field: "plan", from: plan.name, to: "" }],
        snapshot: this.#taskSnapshot(this.rawTask(task.id), project),
        at: now,
      });
    });
    this.#logCommit(commit);
    this.emit({ action: "plan-unlinked", projectId: project.id, taskId: task.id, key: task.key, commitId: commit.id });
    return { taskId: task.id, key: task.key, commitId: commit.id };
  }

  /* ---------- immutable commits / audit log ---------- */

  listTaskCommits(taskIdOrKey, actor, { limit = 50 } = {}) {
    const cap = Math.min(200, Math.max(1, Number(limit) || 50));
    const task = this.rawTask(taskIdOrKey);
    if (task) {
      const project = this.rawProject(task.projectId);
      if (!project || !this.canActorRead(project, actor)) throw new TaskError("Task non trovato.", 404);
      return this.db.prepare("SELECT * FROM task_commits WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(task.id, cap).map(commitRow);
    }
    // Allow inspecting the immutable audit history of a deleted task if the project is still readable.
    const ref = String(taskIdOrKey ?? "").trim();
    if (!ref) throw new TaskError("Task non trovato.", 404);
    const sample = this.db.prepare("SELECT project_id, task_id FROM task_commits WHERE task_id = ? OR task_key = ? COLLATE NOCASE ORDER BY rowid DESC LIMIT 1").get(ref, ref);
    if (!sample) throw new TaskError("Task non trovato.", 404);
    const project = this.rawProject(sample.project_id);
    if (!project || !this.canActorRead(project, actor)) throw new TaskError("Task non trovato.", 404);
    return this.db.prepare("SELECT * FROM task_commits WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(sample.task_id, cap).map(commitRow);
  }

  listProjectCommits(projectIdOrKey, actor, { limit = 80, taskKey = "" } = {}) {
    const project = this.rawProject(projectIdOrKey);
    if (!project || !this.canActorRead(project, actor)) throw new TaskError("Progetto non trovato.", 404);
    const cap = Math.min(200, Math.max(1, Number(limit) || 80));
    const key = String(taskKey || "").trim();
    if (key) {
      return this.db.prepare("SELECT * FROM task_commits WHERE project_id = ? AND task_key = ? COLLATE NOCASE ORDER BY created_at DESC, rowid DESC LIMIT ?").all(project.id, key, cap).map(commitRow);
    }
    return this.db.prepare("SELECT * FROM task_commits WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(project.id, cap).map(commitRow);
  }

  tasksForThread(channelId, actor) {
    const id = String(channelId || "").trim();
    if (!id) return [];
    const rows = this.db.prepare(`
      SELECT t.* FROM tasks t JOIN task_states s ON s.id = t.state_id
      WHERE t.thread_id = ?
      ORDER BY s.category IN ('completed', 'canceled') ASC, t.updated_at DESC
      LIMIT 10
    `).all(id).map(taskRow);
    const visible = rows.filter((t) => {
      const project = this.rawProject(t.projectId);
      return project && !project.archived && this.canActorRead(project, actor);
    });
    return this.enrichTasks(visible);
  }

  stateSummary(user) {
    const projects = this.listProjects(user, { includeArchived: false });
    let open = 0, inProgress = 0;
    for (const p of projects) {
      open += p.counts.open;
      inProgress += p.counts.inProgress;
    }
    return { projects: projects.length, open, inProgress };
  }
}
