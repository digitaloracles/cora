import { encryptionRequired } from "./encrypted-space.js";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { avatarVersion, drawnAvatar } from "./avatar.js";
import { sanitizeCharacter } from "./character.js";
import { DEFAULT_DESKTOP_MEMORY_GB, DESKTOP_MEMORY_MAX_GB, DESKTOP_MEMORY_MIN_GB, normalizeDesktopMemoryGb, parseDesktopMemoryGb, plainKeys } from "./box.js";
import { cleanGithubOrg } from "./github-apps.js";
import { HARNESSES, PI_SERVICES, SUBSCRIPTION_PROVIDERS, isSubscriptionProvider, subscriptionProviderOf } from "./harnesses.js";
import { modelKeyBackend } from "./hermes-keys.js";
import { VOICE_LANGUAGES } from "./voice.js";
import { aggregateMeters } from "./usage.js";
import { ThreadPlans } from "./thread-plans.js";
import { Tasks } from "./tasks.js";
import { EFFORTS } from "./reasoning.js";

export const SHARED = "_shared";
export const TURN_ACTIVITY_TYPES = new Set(["tool", "say", "pass", "routine-start", "routine-end", "progress-review"]);
const TURN_ACTIVITY_LIST = [...TURN_ACTIVITY_TYPES];
export const CONTEXT_LIMITS = { fileChars: 30000, totalChars: 60000, files: 20 };
/** The providers a model id can name (provider/model). */
export const MODEL_PROVIDERS = [...new Set([...SUBSCRIPTION_PROVIDERS, "ollama", "orcarouter", "custom", "hermes", "deepseek", "pi"])];

function checkModel(value) {
  const model = cleanText(value, 160).trim();
  if (!model) return "";
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1 || !MODEL_PROVIDERS.includes(model.slice(0, slash)) || /\s/.test(model)) {
    throw new ValidationError(`modello non valido: usa provider/modello, con provider fra ${MODEL_PROVIDERS.join(", ")}`);
  }
  if (model.startsWith("custom/") && !/^custom\/ep_[a-f0-9]{12}\/\S+$/.test(model)) {
    throw new ValidationError("modello custom non valido: usa custom/<endpoint>/<modello>");
  }
  return model;
}

export const DEFAULT_MODEL = "ollama/deepseek-v4.1-flash";
export const DEFAULT_DECISION_MODEL = "ollama/gpt-oss:20b";

const DEFAULT_SETTINGS = {
  guildIds: [],
  ownerIds: [],
  conversationIdleMinutes: 30,
  conversationReleaseHours: 24,
  maxRepliesPerRound: 2,
  historySize: 30,
  defaultModel: DEFAULT_MODEL,
  defaultSubscriptionId: "",
  defaultCredentialId: "",
  voiceModel: "",
  voiceSubscriptionId: "",
  voiceCredentialId: "",
  voiceEffort: "",
  decisionModel: DEFAULT_DECISION_MODEL,
  decisionSubscriptionId: "",
  decisionCredentialId: "",
  decisionBackups: [],
  // Goal mode is off until it yields to the owner: a goal it cannot drop fights whoever asked for it.
  goalMode: false,
  useResidentSubscriptions: true,
  // Cora keeps the harness CLIs at their latest version by itself.
  harnessAutoUpdate: true,
  sleepHour: 4,
  transport: "discord",
  // Every platform switched on; the one in `transport` is the primary. Empty: the primary alone.
  transports: [],
  telegramChatIds: [],
  telegramOwnerIds: [],
  slackChannelIds: [],
  slackMutedChannelIds: [],
  slackOwnerIds: [],
  slackTeamId: "",
  // The Ollama servers of this machine: one per card when there is more than one.
  ollamaHosts: [],
  sshKeys: [],
  language: "it",
  // Where notices from usecora.space (waitlist sign-ups) are posted: a channel with this name.
  noticeChannel: "waitlist",
  // People in the chats the owner lets put agents to work on their computers: { id: "<transport>:<user id>", name, agents: ["*"] | [agent ids] }.
  permissions: [],
  // The company brain: the librarian's model ("" = the default model), the embedding model of its search, and its hours.
  brainModel: "",
  brainSubscriptionId: "",
  brainCredentialId: "",
  // Tried in order when the librarian's model fails (disconnected, out of credits, refused key): { model, subscriptionId, credentialId }.
  brainBackups: [],
  brainEmbedModel: "bge-m3",
  librarianHour: 3,
  reviewHour: 8,
  // The room the artifacts may take, in GB: 0 is half the disk they live on.
  artifactQuotaGb: 0,
  // The GitHub organization the agents' own apps are made in; empty means the owner's account.
  githubOrg: "",
};
const SSH_PORT_BASE = 2201;
export const TRANSPORTS = ["discord", "telegram", "slack"];

/** The platforms switched on, the primary always among them. */
function cleanTransports(value, primary) {
  const list = [...new Set((Array.isArray(value) ? value : []).filter((kind) => TRANSPORTS.includes(kind)))];
  return list.includes(primary) ? list : [primary, ...list];
}

// A person in the chats, as Cora knows them: the platform and their user id there.
const CHAT_PERSON = /^(discord|telegram|slack):[\w.-]{1,40}$/;

const AGENT_DEFAULTS = {
  // Who the agent answers to: a real person in the chats ("discord:<user id>"); empty means the owner of the space.
  ownerId: "",
  ownerIds: [],
  coOwnerIds: [],
  brainSource: "internal",
  brainOwnerId: "",
  // What Cora draws the picture from: empty means the agent's id.
  avatarSeed: "",
  color: "#e8a33d",
  personality: "",
  // An optional character sheet: six traits and two style axes. Off or absent keeps the free text alone. On, the sheet is the prompt and the free text stays stored.
  character: null,
  core: "",
  model: "",
  subscriptionId: "",
  // A person's own API key for Hermes on Ollama Cloud or DeepSeek. Empty means the space key.
  credentialId: "",
  ollamaHost: "",
  chattiness: 0.5,
  channelIds: [],
  // The platforms switched on where this agent is off: it neither hears nor speaks there.
  platformsOff: [],
  enabled: true,
  tools: true,
  desktopMemoryGb: DEFAULT_DESKTOP_MEMORY_GB,
  think: false,
  effort: "",
};

/** How an agent speaks of itself, and the voice it gets; empty means not said. */
export const GENDERS = ["male", "female", "neutral"];

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, position INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS avatars (agent_id TEXT PRIMARY KEY, data BLOB NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, provider TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, provider TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS custom_endpoints (id TEXT PRIMARY KEY, protocol TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS context_documents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, content TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '', updated_by TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS panel_users (
  id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', avatar TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL, source TEXT NOT NULL, blocked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS panel_sessions (
  hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES panel_users(id), expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS panel_sessions_user ON panel_sessions(user_id);
CREATE TABLE IF NOT EXISTS access_domains (domain TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS access_emails (email TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS access_audit (
  id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS access_audit_at ON access_audit(at);
CREATE TABLE IF NOT EXISTS routines (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS routine_runs (
  id TEXT PRIMARY KEY, routine_id TEXT NOT NULL, agent_id TEXT NOT NULL, started_at TEXT NOT NULL,
  ended_at TEXT, status TEXT NOT NULL, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS routine_runs_agent_at ON routine_runs(agent_id, started_at DESC);
CREATE INDEX IF NOT EXISTS routine_runs_at ON routine_runs(started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS routine_runs_active ON routine_runs(routine_id) WHERE ended_at IS NULL;
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  pinned INTEGER NOT NULL DEFAULT 0,
  by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS memories_owner ON memories(owner, created_at);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, content='memories', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF text ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO memories_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TABLE IF NOT EXISTS diary (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS diary_agent ON diary(agent_id, created_at);
CREATE TABLE IF NOT EXISTS core_history (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  author_id TEXT,
  author_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  agent_id TEXT,
  content TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_channel_at ON messages(channel_id, at);
CREATE INDEX IF NOT EXISTS messages_at ON messages(at);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(author_name, content, content='messages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, author_name, content) VALUES (new.rowid, new.author_name, new.content);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, author_name, content) VALUES ('delete', old.rowid, old.author_name, old.content);
END;
CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS traces (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  channel_id TEXT,
  model TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT NOT NULL,
  step_count INTEGER NOT NULL DEFAULT 0,
  tools TEXT NOT NULL DEFAULT '',
  system_hash TEXT,
  prompt TEXT NOT NULL DEFAULT '',
  steps TEXT NOT NULL DEFAULT '[]',
  output TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS traces_agent ON traces(agent_id, started_at);
CREATE TABLE IF NOT EXISTS trace_systems (hash TEXT PRIMARY KEY, text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, device TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS artifact_folders (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, head TEXT NOT NULL DEFAULT '', data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS artifact_commits (id TEXT PRIMARY KEY, folder_id TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS artifact_commits_folder ON artifact_commits(folder_id, created_at);
CREATE TABLE IF NOT EXISTS artifact_objects (sha TEXT PRIMARY KEY, size INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS artifact_uploads (folder_id TEXT NOT NULL, agent_id TEXT NOT NULL, sha TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (folder_id, agent_id, sha));
CREATE TABLE IF NOT EXISTS artifact_shares (id TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE, folder_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS artifact_events (id INTEGER PRIMARY KEY AUTOINCREMENT, folder_id TEXT NOT NULL, share_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS artifact_events_folder ON artifact_events (folder_id, at);
CREATE TABLE IF NOT EXISTS vault_secrets (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS vault_requests (token_hash TEXT PRIMARY KEY, status TEXT NOT NULL, expires_at INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS vault_sends (token_hash TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, status TEXT NOT NULL, expires_at INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS vault_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS vault_events_kind ON vault_events (kind, name);
CREATE TABLE IF NOT EXISTS decider_calls (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  op TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  agent_id TEXT NOT NULL DEFAULT '',
  channel_id TEXT NOT NULL DEFAULT '',
  trace_id TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS decider_calls_at ON decider_calls (at DESC);
CREATE INDEX IF NOT EXISTS decider_calls_trace ON decider_calls (trace_id);
CREATE TABLE IF NOT EXISTS llm_calls (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL DEFAULT '',
  trace_id TEXT NOT NULL DEFAULT '',
  turn_id TEXT NOT NULL DEFAULT '',
  channel_id TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'agent',
  call_kind TEXT NOT NULL DEFAULT 'turn',
  harness TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  endpoint_id TEXT NOT NULL DEFAULT '',
  endpoint_name TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  upstream_model TEXT NOT NULL DEFAULT '',
  is_fallback INTEGER NOT NULL DEFAULT 0,
  fallback_reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ok',
  http_status INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  ttft_ms INTEGER,
  prefill_ms INTEGER,
  gen_ms INTEGER,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  tokens_cached INTEGER NOT NULL DEFAULT 0,
  tokens_reasoning INTEGER NOT NULL DEFAULT 0,
  tok_s_gen REAL,
  tok_s_prefill REAL,
  tok_s_source TEXT NOT NULL DEFAULT 'none',
  cost_usd REAL,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS llm_calls_agent_at ON llm_calls (agent_id, started_at DESC);
CREATE INDEX IF NOT EXISTS llm_calls_agent_role_at ON llm_calls (agent_id, role, started_at DESC);
CREATE INDEX IF NOT EXISTS llm_calls_trace ON llm_calls (trace_id);
CREATE INDEX IF NOT EXISTS llm_calls_turn ON llm_calls (turn_id);
`;
export const TRACES_KEPT_PER_AGENT = 300;

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

export function newId(prefix) {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

/** How fast a voice speaks in a call (0.5–2, 1 natural); null leaves it to the next level down. */
export function cleanVoiceSpeed(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0.5 || number > 2) return null;
  return Math.round(number * 100) / 100;
}

function cleanIds(value, pattern = /^\d{5,25}$/) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => String(item).trim()).filter((item) => pattern.test(item)))];
}

/** A Discord channel id, a Telegram chat as tg:<chat id>, or a Slack conversation as sl:<channel>[:<thread ts>]. */
const CHANNEL_ID = /^(\d{5,25}|tg:-?\d{1,20}(@ag_[a-z0-9]{1,40})?|sl:[A-Z0-9]{5,}(:\d{10}\.\d{1,8})?|web(-[\w-]+)?)$/;

/** An http(s) address with nothing after it: empty when it is not one. */
function cleanUrl(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  try {
    const url = new URL(text);
    return /^https?:$/.test(url.protocol) ? url.origin : "";
  } catch {
    return "";
  }
}

/** A panel user as an account record keeps them: id and display name only. */
function panelPerson(person) {
  if (!person?.id) return null;
  return { id: String(person.id).slice(0, 64), name: cleanText(person.name || "", 80).replace(/[\r\n]/g, " ").trim() };
}

function cleanText(value, max) {
  return String(value ?? "").slice(0, max);
}

/** FTS5 query from free text: every word quoted (no syntax injection), any of them may match. */
export function ftsQuery(text) {
  const words = String(text || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 2)
    .slice(0, 40);
  return [...new Set(words)].map((word) => `"${word.replace(/"/g, "\"\"")}"`).join(" OR ");
}

/**
 * The picture's version, and the address Slack and Discord fetch it from: under
 * this space's public address, so none without one (the panel still shows it).
 */
function avatarFields(agent, base) {
  const version = avatarVersion(agent);
  return { avatarVersion: version, avatarUrl: base ? `${base}/avatars/${agent.id}.png?v=${version}` : "" };
}

export function sanitizeAgent(input, previous = {}, { avatarBase = "" } = {}) {
  const merged = { ...AGENT_DEFAULTS, ...previous, ...input };
  const name = cleanText(merged.name, 32).replace(/[\r\n]/g, " ").trim();
  if (!name) throw new ValidationError("name is required");
  if (/discord|clyde/i.test(name)) throw new ValidationError("Discord does not allow 'discord' or 'clyde' in a webhook name");
  const requestedOwners = input.ownerIds !== undefined ? input.ownerIds : input.ownerId !== undefined ? [input.ownerId] : [merged.ownerId, ...(merged.ownerIds || [])];
  const owners = [...new Set((Array.isArray(requestedOwners) ? requestedOwners : []).filter(id => CHAT_PERSON.test(String(id))).map(String))].slice(0, 20);
  // A character written as a partial update keeps the scores it did not mention.
  const character = merged.character && previous.character && merged.character !== previous.character
    ? { ...previous.character, ...merged.character, scores: { ...(previous.character.scores || {}), ...(merged.character.scores || {}) } }
    : merged.character;
  const agent = {
    id: previous.id || input.id || newId("ag"),
    name,
    avatarSeed: cleanText(merged.avatarSeed, 40).replace(/[^\w-]/g, ""),
    // An uploaded picture is set apart (Store.setAvatarImage): here only its fingerprint rides along.
    avatarUpload: /^[0-9a-f]{16}$/.test(previous.avatarUpload || "") ? previous.avatarUpload : "",
    color: /^#[0-9a-fA-F]{6}$/.test(merged.color) ? merged.color : AGENT_DEFAULTS.color,
    personality: cleanText(merged.personality, 8000),
    character: sanitizeCharacter(character),
    core: cleanText(merged.core, 4000),
    model: checkModel(merged.model),
    subscriptionId: cleanText(merged.subscriptionId, 80).trim(),
    credentialId: /^key_[a-f0-9]{12}$/.test(String(merged.credentialId || "")) ? String(merged.credentialId) : "",
    // Who takes over, in order, when its own model hits a limit or fails: any harness, any account.
    fallbacks: cleanBrainBackups(merged.fallbacks, AGENT_FALLBACKS),
    ownerId: owners[0] || "",
    ownerIds: owners,
    coOwnerIds: [...new Set((Array.isArray(merged.coOwnerIds) ? merged.coOwnerIds : []).map(id => cleanText(id, 160).trim()).filter(id => id && id !== merged.brainOwnerId))].slice(0, 20),
    brainSource: merged.brainSource === "external" ? "external" : "internal",
    brainOwnerId: cleanText(merged.brainOwnerId, 160).trim(),
    // Sealed: only its own card, diary and memories, and only what it is given by name.
    sealed: Boolean(merged.sealed),
    // Ollama decides the card when it starts, so one server per card is how an agent picks one.
    ollamaHost: cleanUrl(merged.ollamaHost),
    chattiness: clampNumber(merged.chattiness, 0, 1, 0.5),
    channelIds: cleanIds(merged.channelIds, CHANNEL_ID),
    platformsOff: [...new Set((Array.isArray(merged.platformsOff) ? merged.platformsOff : []).filter((kind) => TRANSPORTS.includes(kind)))],
    enabled: Boolean(merged.enabled),
    tools: Boolean(merged.tools),
    desktopMemoryGb: (() => {
      if (input.desktopMemoryGb !== undefined) {
        const parsed = parseDesktopMemoryGb(input.desktopMemoryGb);
        if (parsed === null) throw new ValidationError(`la memoria del desktop deve essere un intero tra ${DESKTOP_MEMORY_MIN_GB} e ${DESKTOP_MEMORY_MAX_GB} GB`);
        return parsed;
      }
      return normalizeDesktopMemoryGb(previous.desktopMemoryGb);
    })(),
    think: Boolean(merged.think),
    effort: EFFORTS.includes(merged.effort) ? merged.effort : merged.think && merged.effort === undefined ? "high" : "",
    // Its voice (a Soniox voice id) and the language it speaks; empty means the instance's language and Soniox's first voice for it.
    gender: GENDERS.includes(merged.gender) ? merged.gender : "",
    voice: cleanText(merged.voice, 40).replace(/[^\w .-]/g, "").trim(),
    voiceLanguage: VOICE_LANGUAGES.includes(merged.voiceLanguage) ? merged.voiceLanguage : "",
    voiceSpeed: cleanVoiceSpeed(merged.voiceSpeed),
    voiceModel: merged.voiceModel ? checkModel(merged.voiceModel) : "",
    // The language its instructions are written in (src/prompt-lang.js); empty means the instance's language.
    language: ["it", "en", "es", "de"].includes(merged.language) ? merged.language : "",
    lastSleepAt: previous.lastSleepAt || null,
    sshPort: previous.sshPort || null,
    createdAt: previous.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  // A model with no key of its own does not keep one hanging off it.
  if (!modelKeyBackend(agent.model)) agent.credentialId = "";
  if (/^(?:custom|[^/]+\/custom)\/ep_[a-f0-9]{12}\//.test(agent.model)) agent.subscriptionId = "";
  const own = `${agent.model}|${agent.subscriptionId}|${agent.credentialId}`;
  agent.fallbacks = agent.fallbacks.filter((entry) => `${entry.model}|${entry.subscriptionId}|${entry.credentialId}` !== own);
  return { ...agent, ...avatarFields(agent, avatarBase) };
}

const PERSON_ID = /^(discord:\d{5,25}|telegram:\d{1,20}|slack:[UW][A-Z0-9]{4,})$/;
const AGENT_ID = /^ag_[0-9a-f]{12}$/;

/** One permission per person; one with no agent left is no permission. "*" means every agent, now and later. */
const SUBSCRIPTION_ID = /^sub_[a-f0-9]{12}$/;
const CREDENTIAL_ID = /^key_[a-f0-9]{12}$/;
const BRAIN_BACKUPS = 3;
const AGENT_FALLBACKS = 4;

function cleanAccountId(value, pattern) {
  const id = String(value || "").trim();
  return pattern.test(id) ? id : "";
}

/** The librarian's backup models, in the order they are tried; an entry without a model is dropped. */
function cleanBrainBackups(list, limit = BRAIN_BACKUPS) {
  const seen = new Set();
  const backups = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const model = entry?.model ? checkModel(entry.model) : "";
    if (!model) continue;
    const backup = { model, subscriptionId: cleanAccountId(entry.subscriptionId, SUBSCRIPTION_ID), credentialId: cleanAccountId(entry.credentialId, CREDENTIAL_ID) };
    const key = `${backup.model}|${backup.subscriptionId}|${backup.credentialId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    backups.push(backup);
    if (backups.length === limit) break;
  }
  return backups;
}

/** The librarian's models in the order they are tried: its own first, then the backups. */
export function brainChain(settings) {
  const usesDefault = !settings.brainModel;
  const first = {
    model: settings.brainModel || settings.defaultModel || "",
    subscriptionId: settings.brainSubscriptionId || (usesDefault ? settings.defaultSubscriptionId || "" : ""),
    credentialId: settings.brainCredentialId || (usesDefault ? settings.defaultCredentialId || "" : ""),
  };
  const seen = new Set();
  return [first, ...(settings.brainBackups || [])].filter((entry) => {
    const key = `${entry.model}|${entry.subscriptionId || ""}|${entry.credentialId || ""}`;
    if (!entry.model || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function decisionChain(settings) {
  const first = { model: settings.decisionModel || DEFAULT_SETTINGS.decisionModel, subscriptionId: settings.decisionSubscriptionId || "", credentialId: settings.decisionCredentialId || "" };
  const seen = new Set();
  return [first, ...(settings.decisionBackups || [])].filter((entry) => {
    const key = `${entry.model}|${entry.subscriptionId || ""}|${entry.credentialId || ""}`;
    if (!entry.model || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The models an agent's reply is tried on: its own first, then its own fallbacks, then the
 * space's backups (the brain's, then the decision maker's), each model and account once.
 */
export function replyChain(settings, agent) {
  const usesDefault = !agent?.model;
  const own = {
    model: agent?.model || settings.defaultModel || "",
    subscriptionId: agent?.subscriptionId || (usesDefault ? settings.defaultSubscriptionId || "" : ""),
    credentialId: agent?.credentialId || (usesDefault ? settings.defaultCredentialId || "" : ""),
    own: true,
  };
  const seen = new Set();
  return [own, ...(agent?.fallbacks || []), ...(settings.brainBackups || []), ...(settings.decisionBackups || [])].filter((entry) => {
    const key = `${entry.model}|${entry.subscriptionId || ""}|${entry.credentialId || ""}`;
    if (!entry.model || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function cleanPermissions(list) {
  const seen = new Set();
  const grants = [];
  for (const grant of Array.isArray(list) ? list : []) {
    const id = String(grant?.id || "");
    if (!PERSON_ID.test(id) || seen.has(id)) continue;
    const agents = [...new Set((Array.isArray(grant.agents) ? grant.agents : []).map(String).filter((agent) => agent === "*" || AGENT_ID.test(agent)))];
    const excludedAgents = agents.includes("*") ? [...new Set((Array.isArray(grant.excludedAgents) ? grant.excludedAgents : []).map(String).filter((agent) => AGENT_ID.test(agent)))].slice(0, 50) : [];
    const works = (agent) => agents.includes(agent) || (agents.includes("*") && !excludedAgents.includes(agent));
    // Talk only: the agent answers this person, and takes no work from them. Work already includes talk.
    const talk = [...new Set((Array.isArray(grant.talk) ? grant.talk : []).map(String).filter((agent) => AGENT_ID.test(agent) && !works(agent)))].slice(0, 50);
    if (!agents.length && !talk.length) continue;
    seen.add(id);
    grants.push({ id, name: cleanText(grant.name, 80).trim(), agents: agents.includes("*") ? ["*"] : agents.slice(0, 50), ...(excludedAgents.length ? { excludedAgents } : {}), ...(talk.length ? { talk } : {}) });
  }
  return grants.slice(0, 100);
}

function cleanIdleMinutes(value) {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 5 || value > Math.floor(Number.MAX_SAFE_INTEGER / 60000)) {
    throw new ValidationError("Inserisci un numero intero di minuti, almeno 5, oppure scegli ∞ Nessun avviso.");
  }
  return value;
}

function cleanReleaseHours(value) {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > Math.floor(Number.MAX_SAFE_INTEGER / 3600000)) {
    throw new ValidationError("Inserisci un numero intero di ore, almeno 1, oppure scegli ∞ Ascolto senza scadenza.");
  }
  return value;
}

export function sanitizeSettings(input, previous = DEFAULT_SETTINGS) {
  const merged = { ...DEFAULT_SETTINGS, ...previous, ...input };
  return {
    guildIds: cleanIds(merged.guildIds),
    ownerIds: cleanIds(merged.ownerIds),
    voiceSpeed: cleanVoiceSpeed(merged.voiceSpeed),
    conversationIdleMinutes: cleanIdleMinutes(merged.conversationIdleMinutes),
    conversationReleaseHours: cleanReleaseHours(merged.conversationReleaseHours),
    maxRepliesPerRound: Math.round(clampNumber(merged.maxRepliesPerRound, 1, 6, 2)),
    historySize: Math.round(clampNumber(merged.historySize, 5, 100, 30)),
    defaultModel: checkModel(merged.defaultModel) || DEFAULT_SETTINGS.defaultModel,
    defaultSubscriptionId: cleanAccountId(merged.defaultSubscriptionId, SUBSCRIPTION_ID),
    defaultCredentialId: cleanAccountId(merged.defaultCredentialId, CREDENTIAL_ID),
    voiceModel: merged.voiceModel ? checkModel(merged.voiceModel) : "",
    voiceSubscriptionId: merged.voiceModel && subscriptionProviderOf(merged.voiceModel) ? cleanAccountId(merged.voiceSubscriptionId, SUBSCRIPTION_ID) : "",
    voiceCredentialId: merged.voiceModel && modelKeyBackend(merged.voiceModel) ? cleanAccountId(merged.voiceCredentialId, CREDENTIAL_ID) : "",
    voiceEffort: ["none", "low", "medium"].includes(merged.voiceEffort) ? merged.voiceEffort : "",
    decisionModel: checkModel(merged.decisionModel) || DEFAULT_SETTINGS.decisionModel,
    decisionSubscriptionId: cleanAccountId(merged.decisionSubscriptionId, SUBSCRIPTION_ID),
    decisionCredentialId: cleanAccountId(merged.decisionCredentialId, CREDENTIAL_ID),
    decisionBackups: cleanBrainBackups(merged.decisionBackups),
    goalMode: Boolean(merged.goalMode),
    useResidentSubscriptions: Boolean(merged.useResidentSubscriptions),
    harnessAutoUpdate: merged.harnessAutoUpdate !== false,
    sleepHour: Math.round(clampNumber(merged.sleepHour, 0, 23, 4)),
    transport: TRANSPORTS.includes(merged.transport) ? merged.transport : "discord",
    transports: cleanTransports(merged.transports, TRANSPORTS.includes(merged.transport) ? merged.transport : "discord"),
    telegramChatIds: cleanIds(merged.telegramChatIds, /^-?\d{1,20}$/),
    telegramOwnerIds: cleanIds(merged.telegramOwnerIds, /^\d{1,20}$/),
    slackChannelIds: cleanIds(merged.slackChannelIds, /^[A-Z0-9]{5,}$/),
    slackMutedChannelIds: cleanIds(merged.slackMutedChannelIds, /^[A-Z0-9]{5,}$/),
    slackOwnerIds: cleanIds(merged.slackOwnerIds, /^[UW][A-Z0-9]{4,}$/),
    slackTeamId: cleanText(merged.slackTeamId, 24).trim(),
    ollamaHosts: (Array.isArray(merged.ollamaHosts) ? merged.ollamaHosts : []).slice(0, 8).map((host) => ({
      url: cleanUrl(host?.url),
      label: cleanText(host?.label, 60).trim(),
      gpu: cleanText(host?.gpu, 80).trim(),
    })).filter((host) => host.url),
    language: ["it", "en", "es", "de"].includes(merged.language) ? merged.language : "it",
    noticeChannel: cleanText(merged.noticeChannel, 100).trim().replace(/^#/, ""),
    sshKeys: plainKeys(Array.isArray(merged.sshKeys) ? merged.sshKeys.join("\n") : merged.sshKeys).slice(0, 30),
    permissions: cleanPermissions(merged.permissions),
    brainModel: merged.brainModel ? checkModel(merged.brainModel) : "",
    brainSubscriptionId: cleanAccountId(merged.brainSubscriptionId, SUBSCRIPTION_ID),
    brainCredentialId: cleanAccountId(merged.brainCredentialId, CREDENTIAL_ID),
    brainBackups: cleanBrainBackups(merged.brainBackups),
    brainEmbedModel: cleanText(merged.brainEmbedModel, 80).replace(/[^\w.:/-]/g, "").trim(),
    librarianHour: Math.round(clampNumber(merged.librarianHour, 0, 23, 3)),
    reviewHour: Math.round(clampNumber(merged.reviewHour, 0, 23, 8)),
    artifactQuotaGb: Math.round(clampNumber(merged.artifactQuotaGb, 0, 1000000, 0)),
    githubOrg: cleanGithubOrg(merged.githubOrg),
  };
}

export function sanitizeRoutine(input, previous = {}) {
  const merged = { enabled: true, ...previous, ...input };
  const kind = previous.id ? previous.kind || "routine" : merged.kind || "routine";
  if (!["routine", "reminder"].includes(kind)) throw new ValidationError("tipo di attività non valido");
  const name = cleanText(merged.name, 80).trim();
  if (!name) throw new ValidationError("name is required");
  const schedule = kind === "routine" ? cleanText(merged.schedule, 80).trim() : "";
  if (kind === "routine" && !schedule) throw new ValidationError("schedule is required");
  const runAt = kind === "reminder" ? String(merged.runAt || "") : "";
  if (kind === "reminder") {
    const valid = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(runAt) && Number.isFinite(Date.parse(runAt));
    if (!valid || new Date(runAt.slice(0, 10)).toISOString().slice(0, 10) !== runAt.slice(0, 10)) throw new ValidationError("indica data e ora del reminder con il fuso orario");
  }
  const prompt = cleanText(merged.prompt, 8000).trim();
  if (!prompt) throw new ValidationError("prompt is required");
  const channelId = String(merged.channelId || "").trim();
  if (!CHANNEL_ID.test(channelId)) throw new ValidationError("channelId is required");
  return {
    id: previous.id || newId("rt"), kind,
    agentId: String(previous.agentId || merged.agentId),
    name,
    schedule,
    runAt: runAt ? new Date(runAt).toISOString() : null,
    channelId,
    prompt,
    enabled: Boolean(merged.enabled),
    lastRunAt: previous.lastRunAt || null,
    lastStatus: previous.lastStatus || null,
    lastOutput: previous.lastOutput || "",
    lastVerification: previous.lastVerification || null,
    archivedAt: previous.archivedAt || null,
    archiveReason: previous.archiveReason || "",
    createdAt: previous.createdAt || new Date().toISOString(),
    updatedAt: new Date(Math.max(Date.now(), Date.parse(previous.updatedAt || "") + 1 || 0)).toISOString(),
  };
}

function memoryRow(row) {
  return {
    id: row.id,
    text: row.text,
    source: row.source,
    pinned: Boolean(row.pinned),
    by: row.by,
    createdAt: row.created_at,
    updatedAt: row.updated_at || undefined,
  };
}


function threadSessionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    agentId: row.agent_id,
    channelId: row.channel_id,
    kind: row.kind,
    status: row.status,
    pid: row.pid || 0,
    boot: row.boot || "",
    host: row.host || "",
    machine: row.machine || "",
    traceId: row.trace_id || "",
    startedAt: row.started_at,
    heartbeatAt: row.heartbeat_at,
    endedAt: row.ended_at,
    error: row.error || "",
    replaces: row.replaces || "",
    tokensIn: row.tokens_in || 0,
    tokensOut: row.tokens_out || 0,
  };
}

function messageRow(row) {
  return {
    id: row.id,
    channelId: row.channel_id,
    at: row.at,
    authorId: row.author_id,
    authorName: row.author_name,
    kind: row.kind,
    agentId: row.agent_id,
    content: row.content,
    ...(row.meta ? JSON.parse(row.meta) : {}),
  };
}

function llmCallRow(row) {
  return {
    id: row.id,
    agentId: row.agent_id,
    traceId: row.trace_id,
    turnId: row.turn_id,
    channelId: row.channel_id,
    role: row.role,
    callKind: row.call_kind,
    harness: row.harness,
    provider: row.provider,
    endpointId: row.endpoint_id,
    endpointName: row.endpoint_name,
    model: row.model,
    upstreamModel: row.upstream_model,
    isFallback: Boolean(row.is_fallback),
    fallbackReason: row.fallback_reason || "",
    status: row.status,
    httpStatus: row.http_status || 0,
    error: row.error || "",
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms || 0,
    ttftMs: row.ttft_ms == null ? null : row.ttft_ms,
    prefillMs: row.prefill_ms == null ? null : row.prefill_ms,
    genMs: row.gen_ms == null ? null : row.gen_ms,
    tokensIn: row.tokens_in || 0,
    tokensOut: row.tokens_out || 0,
    tokensCached: row.tokens_cached || 0,
    tokensReasoning: row.tokens_reasoning || 0,
    tokSGen: row.tok_s_gen == null ? null : row.tok_s_gen,
    tokSPrefill: row.tok_s_prefill == null ? null : row.tok_s_prefill,
    tokSSource: row.tok_s_source || "none",
    costUsd: row.cost_usd == null ? null : row.cost_usd,
    meta: row.meta ? JSON.parse(row.meta) : null,
  };
}

function traceRow(row, full) {
  const trace = {
    id: row.id,
    agentId: row.agent_id,
    kind: row.kind,
    channelId: row.channel_id,
    model: row.model,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    status: row.status,
    stepCount: row.step_count,
    tools: row.tools ? row.tools.split(",") : [],
    tokensIn: row.tokens_in || 0,
    tokensOut: row.tokens_out || 0,
    meter: row.meter ? JSON.parse(row.meter) : null,
    goal: row.goal || "",
    turnId: row.turn_id || row.id,
    attemptIndex: Number(row.attempt_index) || 0,
    parentTraceId: row.parent_trace_id || "",
    primaryModel: row.primary_model || row.model || "",
    isFallback: Boolean(row.is_fallback),
    fallbackReason: row.fallback_reason || "",
    output: full ? row.output : row.output.slice(0, 240),
    error: row.error,
  };
  if (full) Object.assign(trace, { system: row.system || "", prompt: row.prompt, steps: JSON.parse(row.steps), requestOrigin: row.request_origin ? JSON.parse(row.request_origin) : null });
  return trace;
}

/** Everything cora keeps, in one SQLite file (~/.cora/cora.db). */
export class Store {
  constructor(home) {
    this.home = home;
    this.avatarBase = "";
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.path = join(home, "cora.db");
    this.db = new DatabaseSync(this.path);
    try { chmodSync(this.path, 0o600); } catch {}
    this.db.exec(SCHEMA);
    this.plans = new ThreadPlans(this.db);
    this.tasks = new Tasks(this);
    this.db.exec(`CREATE TABLE IF NOT EXISTS thread_sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  pid INTEGER NOT NULL DEFAULT 0,
  boot TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL DEFAULT '',
  trace_id TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  ended_at TEXT,
  error TEXT NOT NULL DEFAULT '',
  replaces TEXT NOT NULL DEFAULT '',
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS thread_sessions_lookup ON thread_sessions(agent_id, channel_id, started_at);
CREATE INDEX IF NOT EXISTS traces_channel ON traces(channel_id, started_at);
CREATE INDEX IF NOT EXISTS thread_sessions_channel ON thread_sessions(channel_id, started_at);`);
    try { this.db.exec("ALTER TABLE thread_sessions ADD COLUMN machine TEXT NOT NULL DEFAULT ''"); } catch {}
    try { this.db.exec("ALTER TABLE messages ADD COLUMN meta TEXT"); } catch {}
    // Older databases have no token counts: their traces simply read as zero.
    for (const column of ["tokens_in", "tokens_out"]) {
      try { this.db.exec(`ALTER TABLE traces ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`); } catch {}
    }
    try { this.db.exec("ALTER TABLE traces ADD COLUMN meter TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE traces ADD COLUMN request_origin TEXT"); } catch {}
    // The goal a task worked toward: the column is new, so older traces get it back from their "Obiettivo" notes.
    try {
      this.db.exec("ALTER TABLE traces ADD COLUMN goal TEXT NOT NULL DEFAULT ''");
      this.backfillGoals();
    } catch {}
    for (const ddl of [
      "ALTER TABLE traces ADD COLUMN turn_id TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE traces ADD COLUMN attempt_index INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE traces ADD COLUMN parent_trace_id TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE traces ADD COLUMN primary_model TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE traces ADD COLUMN is_fallback INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE traces ADD COLUMN fallback_reason TEXT NOT NULL DEFAULT ''",
    ]) {
      try { this.db.exec(ddl); } catch {}
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS traces_agent_turn ON traces(agent_id, turn_id); CREATE INDEX IF NOT EXISTS traces_agent_fallback ON traces(agent_id, is_fallback, started_at);");
    // Turns cut short by the restart: the long tasks among them are picked up again (Orchestrator.resumeInterrupted).
    this.interruptedAtStart = this.db.prepare("SELECT id FROM traces WHERE status = 'running'").all().map((row) => row.id);
    this.db.prepare("UPDATE traces SET status = 'interrupted', ended_at = COALESCE(ended_at, ?) WHERE status = 'running'").run(new Date().toISOString());
    this.db.exec("DELETE FROM settings WHERE key LIKE 'value:%' AND value = 'null'");
    this.q = {};
    const settingsRow = this.db.prepare("SELECT value FROM settings WHERE key = 'settings'").get();
    const savedSettings = settingsRow ? JSON.parse(settingsRow.value) : {};
    this.cachedSettings = sanitizeSettings(savedSettings, DEFAULT_SETTINGS);
    // Agents saved before a platform could be switched off for them are on every platform.
    this.cachedAgents = this.db.prepare("SELECT data FROM agents ORDER BY position").all().map((row) => ({ platformsOff: [], desktopMemoryGb: DEFAULT_DESKTOP_MEMORY_GB, ...JSON.parse(row.data) }));
    this.cachedRoutines = this.db.prepare("SELECT data FROM routines ORDER BY rowid").all().map((row) => JSON.parse(row.data));
    this.recoverRoutineRuns();
    this.importRoutineHistory();
    this.tx(() => {
      for (const record of this.subscriptions()) {
        if (!record.legacyHost) continue;
        delete record.legacyHost;
        Object.assign(record, { status: "disconnected", email: "", plan: "", issue: "", label: HARNESSES[record.provider]?.label || record.provider, updatedAt: new Date().toISOString() });
        this.stmt("UPDATE subscriptions SET data = ? WHERE id = ?").run(JSON.stringify(record), record.id);
      }
      for (const agent of this.cachedAgents) {
        let changed = false;
        if (!Object.hasOwn(agent, "subscriptionId")) { agent.subscriptionId = ""; changed = true; }
        if (!Object.hasOwn(agent, "credentialId")) { agent.credentialId = ""; changed = true; }
        if (changed) this.writeAgent(agent);
      }
    });
    if (Object.hasOwn(savedSettings, "sharedMemory")) this.moveSharedMemory(savedSettings.sharedMemory);
  }

  /**
   * Older versions kept a free "shared memory" text in the settings. It is a
   * context file now, which every agent already reads: moved once, under the
   * same name, then gone from the settings. It is inserted as it is, so an
   * instance already at the file limit keeps the text; one over the size limit
   * gets it switched off rather than lost.
   */
  moveSharedMemory(text) {
    const content = String(text || "").trim().slice(0, CONTEXT_LIMITS.fileChars);
    if (content) {
      const documents = this.contextDocuments();
      const taken = new Set(documents.map((document) => document.name.toLowerCase()));
      let name = "Memoria condivisa.md";
      for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `Memoria condivisa ${n}.md`;
      const active = documents.filter((document) => document.enabled).reduce((total, document) => total + document.content.length, 0);
      const at = new Date().toISOString();
      this.stmt("INSERT INTO context_documents(id,name,content,enabled,created_at,updated_at,created_by,updated_by) VALUES (?,?,?,?,?,?,?,?)")
        .run(newId("ctx"), name, content, active + content.length <= CONTEXT_LIMITS.totalChars ? 1 : 0, at, at, "", "");
    }
    this.updateSettings({});
  }

  stmt(sql) {
    if (!this.q[sql]) this.q[sql] = this.db.prepare(sql);
    return this.q[sql];
  }

  tx(fn) {
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    try { this.db.close(); } catch {}
  }

  /** A consistent copy of the whole database, taken while Cora runs (VACUUM INTO). */
  backup(path) {
    this.db.prepare("VACUUM INTO ?").run(path);
  }

  flush() {}

  /* ---------- settings ---------- */
  get settings() { return this.cachedSettings; }

  /** Small JSON values kept next to the settings (e.g. the Telegram chats cora has seen). */
  value(key, fallback = null) {
    const row = this.stmt("SELECT value FROM settings WHERE key = ?").get(`value:${key}`);
    return row ? JSON.parse(row.value) : fallback;
  }

  setValue(key, value) {
    if (value === null || value === undefined) {
      this.stmt("DELETE FROM settings WHERE key = ?").run(`value:${key}`);
      return;
    }
    this.stmt("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(`value:${key}`, JSON.stringify(value));
  }

  valuesByPrefix(prefix) {
    return this.stmt("SELECT key, value FROM settings WHERE key LIKE ?")
      .all(`value:${prefix}%`)
      .map((row) => ({ key: row.key.slice(6), value: JSON.parse(row.value) }));
  }

  updateSettings(input) {
    // A new primary alone moves Cora when it lived on one platform, and joins the others when it lived on several.
    if (input && input.transport !== undefined && input.transports === undefined) {
      const before = this.cachedSettings?.transports || [];
      input = { ...input, transports: before.length > 1 ? [...before, input.transport] : [input.transport] };
    }
    this.cachedSettings = sanitizeSettings(input, this.cachedSettings);
    this.stmt("INSERT INTO settings(key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(this.cachedSettings));
    return this.cachedSettings;
  }

  /* ---------- shared context documents ---------- */
  contextDocuments() {
    return this.stmt("SELECT * FROM context_documents ORDER BY rowid").all().map((row) => ({
      id: row.id, name: row.name, content: row.content, enabled: Boolean(row.enabled), revision: row.revision,
      createdAt: row.created_at, updatedAt: row.updated_at, createdBy: row.created_by, updatedBy: row.updated_by,
    }));
  }

  contextDocument(id) {
    return this.contextDocuments().find((document) => document.id === id) || null;
  }

  assertContentWriteAllowed() {
    if (encryptionRequired(this)) throw Object.assign(new Error("La cifratura è obbligatoria: questo contenuto deve essere salvato in una sessione cifrata."), { status: 409 });
  }

  saveContextDocument(input, { id = "", userId = "" } = {}) {
    this.assertContentWriteAllowed();
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new ValidationError("file di contesto non valido");
    const previous = id ? this.contextDocument(id) : null;
    if (id && !previous) throw new ValidationError("file di contesto non trovato");
    if (previous && input.expectedRevision !== undefined && input.expectedRevision !== previous.revision) {
      const error = new ValidationError("il file è stato modificato da un'altra persona: annulla e riaprilo prima di salvare");
      error.status = 409;
      throw error;
    }
    const all = this.contextDocuments();
    if (!previous && all.length >= CONTEXT_LIMITS.files) throw new ValidationError("puoi salvare al massimo 20 file di contesto");
    const name = input.name ?? previous?.name;
    if (typeof name !== "string" || name.trim().length > 120 || !/^[^\/\\\x00-\x1f]+\.(md|txt|markdown)$/i.test(name.trim())) throw new ValidationError("usa un nome file .md o .txt senza percorsi");
    const content = input.content ?? previous?.content;
    if (typeof content !== "string" || !content.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content)) throw new ValidationError("inserisci un file di testo non vuoto");
    if (content.length > CONTEXT_LIMITS.fileChars) throw new ValidationError("il file supera il limite di 30.000 caratteri");
    const enabled = input.enabled ?? previous?.enabled ?? true;
    if (typeof enabled !== "boolean") throw new ValidationError("stato del file di contesto non valido");
    if (all.some((document) => document.id !== id && document.name.toLowerCase() === name.trim().toLowerCase())) throw new ValidationError("esiste già un file con questo nome");
    const activeChars = all.filter((document) => document.enabled && document.id !== id).reduce((total, document) => total + document.content.length, 0);
    if (enabled && activeChars + content.length > CONTEXT_LIMITS.totalChars) throw new ValidationError("il contesto attivo supera il limite di 60.000 caratteri");
    const at = new Date().toISOString();
    const documentId = previous?.id || newId("ctx");
    this.stmt(`INSERT INTO context_documents(id,name,content,enabled,created_at,updated_at,created_by,updated_by) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,content=excluded.content,enabled=excluded.enabled,revision=context_documents.revision+1,updated_at=excluded.updated_at,updated_by=excluded.updated_by`)
      .run(documentId, name.trim(), content, enabled ? 1 : 0, previous?.createdAt || at, at, previous?.createdBy || userId, userId);
    return this.contextDocument(documentId);
  }

  deleteContextDocument(id) {
    return this.stmt("DELETE FROM context_documents WHERE id = ?").run(id).changes > 0;
  }

  /* ---------- instance membership and individual panel sessions ---------- */
  accessPolicy() {
    return {
      domains: this.stmt("SELECT domain FROM access_domains ORDER BY domain").all().map((row) => row.domain),
      emails: this.stmt("SELECT email FROM access_emails ORDER BY email").all().map((row) => row.email),
    };
  }

  updateAccessPolicy(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new ValidationError("elenco accessi non valido");
    const { domains, emails } = input;
    const previous = this.accessPolicy();
    const normalize = (values, type) => {
      if (!Array.isArray(values) || values.length > (type === "domain" ? 30 : 100)) throw new ValidationError("elenco accessi non valido");
      return [...new Set(values.map((value) => {
        const clean = String(value).trim().toLowerCase().replace(type === "domain" ? /^@/ : /^$/, "");
        const pattern = type === "domain" ? /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/ : /^[^\s@]{1,64}@[a-z0-9.-]+\.[a-z]{2,63}$/;
        if (clean.length > 254 || !pattern.test(clean)) throw new ValidationError(type === "domain" ? "dominio non valido" : "indirizzo email non valido");
        return clean;
      }))];
    };
    const next = { domains: normalize(domains ?? previous.domains, "domain"), emails: normalize(emails ?? previous.emails, "email") };
    this.tx(() => {
      this.stmt("DELETE FROM access_domains").run();
      for (const domain of next.domains) this.stmt("INSERT INTO access_domains VALUES (?)").run(domain);
      this.stmt("DELETE FROM access_emails").run();
      for (const email of next.emails) this.stmt("INSERT INTO access_emails VALUES (?)").run(email);
      for (const user of this.panelUsers()) {
        if (!this.allowsPanelUser({ ...user, emailVerified: true })) this.stmt("DELETE FROM panel_sessions WHERE user_id = ?").run(user.id);
      }
    });
    return this.accessPolicy();
  }

  panelUser(id) {
    const row = this.stmt("SELECT * FROM panel_users WHERE id = ?").get(String(id || ""));
    return row ? { id: row.id, name: row.name, email: row.email, avatar: row.avatar, role: row.role, source: row.source,
      blocked: Boolean(row.blocked), createdAt: row.created_at, lastSeenAt: row.last_seen_at } : null;
  }

  panelUsers() {
    return this.stmt("SELECT id FROM panel_users ORDER BY role DESC, last_seen_at DESC").all().map((row) => this.panelUser(row.id));
  }

  sharingPeople(viewer) {
    const users = this.panelUsers().filter((person) => !person.blocked && this.allowsPanelUser({ ...person, emailVerified: true }));
    const cloudOwner = users.some((person) => person.role === "owner" && person.source !== "local");
    return users.filter((person) => person.id !== viewer?.id && !(cloudOwner && person.id === "local-owner" && person.source === "local"))
      .map(({ id, name, email, role, avatar }) => ({ id, name: name || email, email, role, avatar }));
  }

  allowsPanelUser(identity) {
    if (!identity?.id || this.panelUser(identity.id)?.blocked) return false;
    if (identity.role === "owner") return true;
    if (!identity.emailVerified) return false;
    const email = String(identity.email || "").toLowerCase();
    const domain = email.split("@")[1];
    if (!domain || email.split("@").length !== 2) return false;
    return Boolean(this.stmt("SELECT 1 FROM access_domains WHERE domain = ?").get(domain) || this.stmt("SELECT 1 FROM access_emails WHERE email = ?").get(email));
  }

  registerPanelUser(identity) {
    if (!this.allowsPanelUser(identity)) throw new ValidationError("accesso non autorizzato a questa istanza");
    const now = Date.now();
    this.stmt(`INSERT INTO panel_users (id,name,email,avatar,role,source,created_at,last_seen_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,email=excluded.email,avatar=excluded.avatar,role=excluded.role,source=excluded.source,last_seen_at=excluded.last_seen_at`)
      .run(cleanText(identity.id,160), cleanText(identity.name,120), cleanText(identity.email,254).toLowerCase(), cleanText(identity.avatar,1000), identity.role === "owner" ? "owner" : "member", identity.source === "cloud" ? "cloud" : "local", now, now);
    return this.panelUser(identity.id);
  }

  createPanelSession(hash, userId, expiresAt) {
    this.stmt("DELETE FROM panel_sessions WHERE expires_at < ?").run(Date.now());
    this.stmt("INSERT INTO panel_sessions (hash,user_id,expires_at) VALUES (?,?,?)").run(hash, userId, expiresAt);
  }

  panelSessionExpiry(hash) {
    return this.stmt("SELECT expires_at FROM panel_sessions WHERE hash = ?").get(hash)?.expires_at ?? null;
  }

  panelSession(hash) {
    const session = this.stmt("SELECT user_id,expires_at FROM panel_sessions WHERE hash = ?").get(hash);
    if (!session || session.expires_at < Date.now()) return null;
    const user = this.panelUser(session.user_id);
    if (!user || !this.allowsPanelUser({ ...user, emailVerified: true })) return null;
    if (Date.now() - user.lastSeenAt > 60000) this.stmt("UPDATE panel_users SET last_seen_at = ? WHERE id = ?").run(Date.now(), user.id);
    return user;
  }

  deletePanelSession(hash) {
    this.stmt("DELETE FROM panel_sessions WHERE hash = ?").run(hash);
  }

  blockPanelUser(id, blocked) {
    const user = this.panelUser(id);
    if (!user) throw new ValidationError("utente non trovato");
    if (user.role === "owner") throw new ValidationError("non puoi revocare l'accesso dell'owner");
    this.stmt("UPDATE panel_users SET blocked = ? WHERE id = ?").run(blocked ? 1 : 0, id);
    if (blocked) this.stmt("DELETE FROM panel_sessions WHERE user_id = ?").run(id);
    return this.panelUser(id);
  }

  auditAccess(userId, action) {
    this.stmt("INSERT INTO access_audit(user_id,action,at) VALUES (?,?,?)").run(userId, action, Date.now());
  }

  accessAudit() {
    return this.stmt(`SELECT a.*,u.name,u.email FROM access_audit a LEFT JOIN panel_users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 40`).all()
      .map((row) => ({ id: row.id, userId: row.user_id, name: row.name || "", email: row.email || "", action: row.action, at: row.at }));
  }

  /* ---------- subscription identities; credentials belong to the official CLIs ---------- */
  subscriptions() {
    return this.stmt("SELECT data FROM subscriptions ORDER BY rowid").all().map((row) => JSON.parse(row.data));
  }

  /**
   * The person an agent answers to, a real one in the chats: their id there, the platform and
   * the name they last wrote with. Null when it is the owner of the space.
   */
  agentOwner(agent) {
    const id = CHAT_PERSON.test(String(agent?.ownerId || "")) ? agent.ownerId : "";
    if (!id) return null;
    const transport = id.slice(0, id.indexOf(":"));
    const userId = id.slice(transport.length + 1);
    const channels = transport === "telegram" ? "channel_id LIKE 'tg:%'" : transport === "slack" ? "channel_id LIKE 'sl:%'"
      : "channel_id NOT LIKE 'tg:%' AND channel_id NOT LIKE 'sl:%' AND channel_id NOT LIKE 'web%'";
    const name = this.stmt(`SELECT author_name FROM messages WHERE author_id = ? AND kind IN ('owner', 'human') AND ${channels} ORDER BY at DESC LIMIT 1`).get(userId)?.author_name;
    return { id, transport, userId, name: name || userId };
  }

  /** Who an agent's owner is in the chats, as "transport:user id": empty when the owner of the space is. */
  agentOwnerChats(agent) {
    return [...new Set([agent?.ownerId, ...(agent?.ownerIds || [])].filter(id => CHAT_PERSON.test(String(id))))];
  }

  agentOwners(agent) { return this.agentOwnerChats(agent).map(ownerId => this.agentOwner({ ownerId })); }

  subscription(id) {
    const row = this.stmt("SELECT data FROM subscriptions WHERE id = ?").get(id);
    return row ? JSON.parse(row.data) : null;
  }

  residentSubscription(provider) {
    return this.subscriptions().find((record) => record.provider === provider && record.resident) || null;
  }

  ensureResidentSubscriptions(providers = SUBSCRIPTION_PROVIDERS.filter((provider) => !HARNESSES[provider].managedOnly)) {
    for (const provider of providers) {
      if (this.residentSubscription(provider)) continue;
      const record = this.createSubscription({ provider, label: HARNESSES[provider].label });
      record.resident = true;
      this.stmt("UPDATE subscriptions SET data = ? WHERE id = ?").run(JSON.stringify(record), record.id);
    }
  }

  createSubscription({ provider, label, service = "", connectedBy = null }) {
    if (!isSubscriptionProvider(provider)) throw new ValidationError("provider subscription non valido");
    // A Pi account signs in to one service, chosen when it is added.
    if (provider === "pi" && !Object.hasOwn(PI_SERVICES, service)) throw new ValidationError("scegli il servizio da collegare a Pi");
    const name = cleanText(label, 80).replace(/[\r\n]/g, " ").trim();
    if (!name) throw new ValidationError("nome subscription richiesto");
    const at = new Date().toISOString();
    const record = { id: newId("sub"), provider, ...(provider === "pi" ? { service } : {}), label: name, status: "disconnected", email: "", plan: "", connectedBy: panelPerson(connectedBy), createdAt: at, updatedAt: at };
    this.stmt("INSERT INTO subscriptions(id, provider, data) VALUES (?, ?, ?)").run(record.id, provider, JSON.stringify(record));
    return record;
  }

  updateSubscription(id, input) {
    const record = this.subscription(id);
    if (!record) return null;
    const next = { ...record, updatedAt: new Date().toISOString() };
    if (input.status !== undefined) {
      if (!["disconnected", "connecting", "ready", "error"].includes(input.status)) throw new ValidationError("stato subscription non valido");
      next.status = input.status;
    }
    for (const key of ["email", "plan"]) if (input[key] !== undefined) next[key] = cleanText(input[key], key === "email" ? 254 : 80);
    // Who signed this account in, so the panel can say whose it is: "your account", "Sara's account".
    if (input.connectedBy !== undefined) next.connectedBy = panelPerson(input.connectedBy);
    if (input.issue !== undefined) next.issue = input.issue === "isolation" ? "isolation" : "";
    if (input.status === "ready" || input.status === "connecting") next.issue = "";
    this.stmt("UPDATE subscriptions SET data = ? WHERE id = ?").run(JSON.stringify(next), id);
    return next;
  }

  deleteSubscription(id) {
    if (this.agents().some((agent) => agent.subscriptionId === id)) throw new ValidationError("subscription usata da un agente");
    const removed = this.stmt("DELETE FROM subscriptions WHERE id = ?").run(id).changes > 0;
    if (removed) {
      const s = this.settings;
      const patch = {};
      if (s.defaultSubscriptionId === id) patch.defaultSubscriptionId = "";
      if (s.decisionSubscriptionId === id) patch.decisionSubscriptionId = "";
      if (s.brainSubscriptionId === id) patch.brainSubscriptionId = "";
      if (s.voiceSubscriptionId === id) patch.voiceSubscriptionId = "";
      if (Object.keys(patch).length) this.updateSettings(patch);
    }
    return removed;
  }

  /**
   * The ready account Cora resolves when no explicit subscriptionId is given for a model:
   * the server's resident account while enabled and ready, otherwise (in single-owner spaces)
   * a ready managed account for that provider (and service, for Pi).
   */
  defaultSubscriptionFor(model, { ownerScoped = false, settings = this.settings } = {}) {
    const provider = subscriptionProviderOf(model);
    if (!provider) return null;
    const resident = settings.useResidentSubscriptions ? this.residentSubscription(provider) : null;
    if (resident?.status === "ready") return resident;
    if (ownerScoped) return null;
    const service = provider === "pi" ? String(model || "").split("/")[1] || "" : "";
    const ready = this.subscriptions().filter((record) => !record.resident
      && record.provider === provider
      && record.status === "ready"
      && (provider !== "pi" || !service || record.service === service));
    return ready.length === 1 ? ready[0] : null;
  }

  /* ---------- a person's own API keys; the value stays sealed ---------- */
  credentials() {
    return this.stmt("SELECT data FROM credentials ORDER BY rowid").all().map((row) => JSON.parse(row.data));
  }

  credential(id) {
    const row = this.stmt("SELECT data FROM credentials WHERE id = ?").get(id);
    return row ? JSON.parse(row.data) : null;
  }

  saveCredential(record) {
    this.stmt("INSERT INTO credentials(id, provider, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, data = excluded.data")
      .run(record.id, record.provider, JSON.stringify(record));
  }

  deleteCredential(id) {
    return this.stmt("DELETE FROM credentials WHERE id = ?").run(id).changes > 0;
  }

  /* ---------- custom OpenAI- and Anthropic-compatible endpoints ---------- */
  customEndpoints() {
    return this.stmt("SELECT data FROM custom_endpoints ORDER BY rowid").all().map((row) => JSON.parse(row.data));
  }

  customEndpoint(id) {
    const row = this.stmt("SELECT data FROM custom_endpoints WHERE id = ?").get(id);
    return row ? JSON.parse(row.data) : null;
  }

  saveCustomEndpoint(record) {
    this.stmt("INSERT INTO custom_endpoints(id, protocol, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET protocol = excluded.protocol, data = excluded.data")
      .run(record.id, record.protocol, JSON.stringify(record));
  }

  deleteCustomEndpoint(id) {
    return this.stmt("DELETE FROM custom_endpoints WHERE id = ?").run(id).changes > 0;
  }

  /** A keyed model (Hermes on an end, or DeepSeek Harness) may name one of that provider's keys, or none: none means the space key. */
  checkAgentCredential(agent) {
    const backend = modelKeyBackend(agent.model);
    if (!backend || !agent.credentialId) return;
    const record = this.credential(agent.credentialId);
    if (!record || record.provider !== backend) throw new ValidationError("chiave incompatibile con il modello");
  }

  /** Each fallback names an account of its own harness, or resolves to a ready one when omitted. */
  checkAgentFallbacks(agent, previous = {}, { ownerScoped = false } = {}) {
    const before = new Set((previous.fallbacks || []).map((entry) => `${entry.model}|${entry.subscriptionId}|${entry.credentialId}`));
    agent.fallbacks.forEach((entry, index) => {
      if (before.has(`${entry.model}|${entry.subscriptionId}|${entry.credentialId}`)) return;
      const problem = (text) => new ValidationError(`riserva ${index + 1}: ${text}`);
      const subProvider = subscriptionProviderOf(entry.model);
      const provider = subProvider || entry.model.split("/")[0];
      if (entry.subscriptionId) {
        const subscription = this.subscription(entry.subscriptionId);
        if (!subProvider || !subscription || subscription.provider !== provider || (subscription.resident && !this.settings.useResidentSubscriptions)) throw problem("account incompatibile con il modello");
        if (provider === "pi" && subscription.service !== entry.model.split("/")[1]) throw problem("account incompatibile con il modello");
      } else if (subProvider) {
        const available = this.defaultSubscriptionFor(entry.model, { ownerScoped });
        if (available && !available.resident) entry.subscriptionId = available.id;
        else if (!available && HARNESSES[subProvider]?.managedOnly) throw problem("scegli una subscription collegata per questo modello");
      }
      if (entry.credentialId) {
        const record = this.credential(entry.credentialId);
        if (!record || record.provider !== modelKeyBackend(entry.model)) throw problem("chiave incompatibile con il modello");
      }
    });
  }

  checkAgentSubscription(agent, { unchanged = false, ownerScoped = false } = {}) {
    const usesDefault = !agent.model;
    const model = agent.model || this.settings.defaultModel;
    const provider = subscriptionProviderOf(model) || model.split("/")[0];
    const needsSubscription = Boolean(subscriptionProviderOf(model));
    if (!agent.subscriptionId) {
      if (!needsSubscription) return;
      if (usesDefault && this.settings.defaultSubscriptionId) {
        const inherited = this.subscription(this.settings.defaultSubscriptionId);
        const compatible = inherited && inherited.provider === provider
          && !(inherited.resident && !this.settings.useResidentSubscriptions)
          && (provider !== "pi" || inherited.service === model.split("/")[1]);
        if (compatible && (inherited.status === "ready" || unchanged)) return;
      }
      const available = this.defaultSubscriptionFor(model, { ownerScoped });
      if (!available) {
        if (!unchanged) throw new ValidationError("scegli una subscription collegata per questo modello");
        return;
      }
      if (!available.resident && !usesDefault) agent.subscriptionId = available.id;
      return;
    }
    const subscription = this.subscription(agent.subscriptionId);
    if (!needsSubscription || !subscription || subscription.provider !== provider || (subscription.resident && !this.settings.useResidentSubscriptions)) throw new ValidationError("subscription incompatibile con il modello");
    // A Pi account is signed in to one service: Claude's models need the Claude one.
    if (provider === "pi" && subscription.service !== model.split("/")[1]) throw new ValidationError("subscription incompatibile con il modello");
    if (subscription.status !== "ready" && !unchanged) throw new ValidationError("collega la subscription prima di usarla");
  }

  /**
   * Validates and resolves subscription choices on PUT /api/settings: changing defaultModel,
   * decisionModel, brainModel or their backups onto a subscription provider resolves to a ready
   * resident or managed account (in single-owner spaces) and refuses empty/broken bindings when
   * no ready account exists.
   */
  resolveSettingsSubscriptions(input, { ownerScoped = false } = {}) {
    const previous = this.settings;
    const changes = { ...input };
    const slots = [
      { modelKey: "defaultModel", subKey: "defaultSubscriptionId", credKey: "defaultCredentialId", allowEmptyModel: false },
      { modelKey: "decisionModel", subKey: "decisionSubscriptionId", credKey: "decisionCredentialId", allowEmptyModel: false },
      { modelKey: "brainModel", subKey: "brainSubscriptionId", credKey: "brainCredentialId", allowEmptyModel: true },
      { modelKey: "voiceModel", subKey: "voiceSubscriptionId", credKey: "voiceCredentialId", allowEmptyModel: true },
    ];
    for (const { modelKey, subKey, credKey } of slots) {
      if (changes[modelKey] !== undefined && changes[subKey] === undefined) {
        const nextProvider = subscriptionProviderOf(changes[modelKey]);
        const prevProvider = subscriptionProviderOf(previous[modelKey]);
        if (nextProvider !== prevProvider) changes[subKey] = "";
      }
      if (changes[modelKey] !== undefined && changes[credKey] === undefined) {
        if (modelKeyBackend(changes[modelKey]) !== modelKeyBackend(previous[modelKey])) changes[credKey] = "";
      }
    }
    const next = sanitizeSettings(changes, previous);
    for (const { modelKey, subKey, credKey, allowEmptyModel } of slots) {
      const modelChanged = next[modelKey] !== previous[modelKey];
      const subChanged = next[subKey] !== previous[subKey];
      if (!modelChanged && !subChanged) continue;
      const model = next[modelKey];
      if (allowEmptyModel && !model) {
        changes[subKey] = "";
        next[subKey] = "";
        if (credKey) { changes[credKey] = ""; next[credKey] = ""; }
        continue;
      }
      const subProvider = subscriptionProviderOf(model);
      if (next[subKey]) {
        const sub = this.subscription(next[subKey]);
        if (!subProvider || !sub || sub.provider !== subProvider || (sub.resident && !next.useResidentSubscriptions)) {
          throw new ValidationError("subscription incompatibile con il modello");
        }
        if (subProvider === "pi" && sub.service !== model.split("/")[1]) {
          throw new ValidationError("subscription incompatibile con il modello");
        }
        if (subChanged && sub.status !== "ready") {
          throw new ValidationError("collega la subscription prima di usarla");
        }
      } else if (subProvider) {
        const available = this.defaultSubscriptionFor(model, { ownerScoped, settings: next });
        if (!available) throw new ValidationError("scegli una subscription collegata per questo modello");
        if (!available.resident) {
          next[subKey] = available.id;
          changes[subKey] = available.id;
        }
      }
    }
    for (const listKey of ["decisionBackups", "brainBackups"]) {
      if (changes[listKey] === undefined) continue;
      const before = new Set((previous[listKey] || []).map((entry) => `${entry.model}|${entry.subscriptionId}|${entry.credentialId}`));
      next[listKey].forEach((entry, index) => {
        if (before.has(`${entry.model}|${entry.subscriptionId}|${entry.credentialId}`)) return;
        const problem = (text) => new ValidationError(`riserva ${index + 1}: ${text}`);
        const subProvider = subscriptionProviderOf(entry.model);
        const provider = subProvider || entry.model.split("/")[0];
        if (entry.subscriptionId) {
          const subscription = this.subscription(entry.subscriptionId);
          if (!subProvider || !subscription || subscription.provider !== provider || (subscription.resident && !next.useResidentSubscriptions)) throw problem("account incompatibile con il modello");
          if (provider === "pi" && subscription.service !== entry.model.split("/")[1]) throw problem("account incompatibile con il modello");
        } else if (subProvider) {
          const available = this.defaultSubscriptionFor(entry.model, { ownerScoped, settings: next });
          if (available && !available.resident) entry.subscriptionId = available.id;
          else if (!available && (HARNESSES[subProvider]?.managedOnly || !next.useResidentSubscriptions)) throw problem("scegli una subscription collegata per questo modello");
        }
        if (entry.credentialId) {
          const record = this.credential(entry.credentialId);
          if (!record || record.provider !== modelKeyBackend(entry.model)) throw problem("chiave incompatibile con il modello");
        }
      });
      changes[listKey] = next[listKey];
    }
    return changes;
  }

  /* ---------- agents ---------- */
  agents() { return this.cachedAgents; }

  /**
   * Where the agents' pictures are reached from outside, for Slack and Discord to
   * fetch: this space's public address, or none. Every agent's address is written
   * again from it, so a picture from before (a link elsewhere) gives way to Cora's.
   */
  setAvatarBase(base) {
    this.avatarBase = String(base || "").replace(/\/+$/, "");
    this.tx(() => {
      for (const [index, agent] of this.cachedAgents.entries()) {
        const dressed = { ...agent, ...avatarFields(agent, this.avatarBase) };
        if (dressed.avatarUrl === agent.avatarUrl && dressed.avatarVersion === agent.avatarVersion) continue;
        this.cachedAgents[index] = dressed;
        this.writeAgent(dressed);
      }
    });
  }

  /** The picture an agent shows, as a PNG: the one uploaded for it, or Cora's drawing. */
  avatar(agentId) {
    const agent = this.agent(agentId);
    if (!agent) return null;
    const row = agent.avatarUpload ? this.stmt("SELECT data FROM avatars WHERE agent_id = ?").get(agentId) : null;
    return row ? Buffer.from(row.data) : drawnAvatar(agent.avatarSeed || agent.id, agent.color);
  }

  /** Keep an uploaded picture (a PNG) for an agent, or drop it (null) to go back to the drawn one. */
  setAvatarImage(agentId, image) {
    const index = this.cachedAgents.findIndex((agent) => agent.id === agentId);
    if (index < 0) return null;
    const avatarUpload = image ? createHash("sha256").update(image).digest("hex").slice(0, 16) : "";
    const agent = { ...this.cachedAgents[index], avatarUpload, updatedAt: new Date().toISOString() };
    Object.assign(agent, avatarFields(agent, this.avatarBase));
    this.tx(() => {
      if (image) {
        this.stmt("INSERT INTO avatars (agent_id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at")
          .run(agentId, image, agent.updatedAt);
      } else this.stmt("DELETE FROM avatars WHERE agent_id = ?").run(agentId);
      this.writeAgent(agent);
    });
    this.cachedAgents[index] = agent;
    return agent;
  }

  agent(id) { return this.cachedAgents.find((agent) => agent.id === id) || null; }

  writeAgent(agent) {
    const position = this.cachedAgents.findIndex((item) => item.id === agent.id);
    this.stmt("INSERT INTO agents(id, position, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET position = excluded.position, data = excluded.data")
      .run(agent.id, position < 0 ? this.cachedAgents.length : position, JSON.stringify(agent));
  }

  createAgent(input, { ownerScoped = false } = {}) {
    const agent = sanitizeAgent(input, {}, { avatarBase: this.avatarBase });
    if (agent.core) this.assertContentWriteAllowed();
    this.checkAgentSubscription(agent, { ownerScoped });
    this.checkAgentCredential(agent);
    this.checkAgentFallbacks(agent, {}, { ownerScoped });
    if (this.cachedAgents.some((other) => other.name.toLowerCase() === agent.name.toLowerCase())) {
      throw new ValidationError("an agent with this name already exists");
    }
    this.cachedAgents.push(agent);
    this.writeAgent(agent);
    return agent;
  }

  updateAgent(id, input, { ownerScoped = false } = {}) {
    const index = this.cachedAgents.findIndex((agent) => agent.id === id);
    if (index < 0) return null;
    const agent = sanitizeAgent(input, this.cachedAgents[index], { avatarBase: this.avatarBase });
    const previous = this.cachedAgents[index];
    if (agent.core !== previous.core) this.assertContentWriteAllowed();
    this.checkAgentSubscription(agent, { unchanged: (agent.subscriptionId || "") === (previous.subscriptionId || "") && subscriptionProviderOf(agent.model || this.settings.defaultModel) === subscriptionProviderOf(previous.model || this.settings.defaultModel), ownerScoped });
    this.checkAgentCredential(agent);
    this.checkAgentFallbacks(agent, previous, { ownerScoped });
    if (this.cachedAgents.some((other) => other.id !== id && other.name.toLowerCase() === agent.name.toLowerCase())) {
      throw new ValidationError("an agent with this name already exists");
    }
    this.cachedAgents[index] = agent;
    this.writeAgent(agent);
    return agent;
  }

  deleteAgent(id) {
    const before = this.cachedAgents.length;
    for (const routine of this.routines(id)) this.deleteRoutine(routine.id);
    this.cachedAgents = this.cachedAgents.filter((agent) => agent.id !== id);
    this.tx(() => {
      this.stmt("DELETE FROM agents WHERE id = ?").run(id);
      this.stmt("DELETE FROM avatars WHERE agent_id = ?").run(id);
      this.stmt("DELETE FROM memories WHERE owner = ?").run(id);
      this.stmt("DELETE FROM diary WHERE agent_id = ?").run(id);
      this.stmt("DELETE FROM core_history WHERE agent_id = ?").run(id);
      this.stmt("UPDATE tasks SET assignee_kind = '', assignee_id = '' WHERE assignee_kind = 'agent' AND assignee_id = ?").run(id);
      this.plans.forgetTraces(this.stmt("SELECT id FROM traces WHERE agent_id = ?").all(id).map((row) => row.id));
      this.stmt("DELETE FROM traces WHERE agent_id = ?").run(id);
      this.stmt("DELETE FROM llm_calls WHERE agent_id = ?").run(id);
      this.stmt("DELETE FROM trace_systems WHERE hash NOT IN (SELECT system_hash FROM traces WHERE system_hash IS NOT NULL)").run();
    });
    return this.cachedAgents.length !== before;
  }

  /** The host port of an agent's SSH server, fixed once given so saved connections keep working. */
  sshPort(agentId) {
    const agent = this.agent(agentId);
    if (!agent) return null;
    if (agent.sshPort) return agent.sshPort;
    const used = new Set(this.cachedAgents.map((item) => item.sshPort).filter(Boolean));
    let port = SSH_PORT_BASE;
    while (used.has(port)) port += 1;
    agent.sshPort = port;
    this.writeAgent(agent);
    return port;
  }

  setCore(agentId, text, by = "manual") {
    this.assertContentWriteAllowed();
    const agent = this.agent(agentId);
    if (!agent) return null;
    const clean = cleanText(text, 4000);
    if (agent.core && agent.core !== clean) {
      this.stmt("INSERT INTO core_history(agent_id, text, at, by) VALUES (?, ?, ?, ?)").run(agentId, agent.core, new Date().toISOString(), by);
      this.stmt("DELETE FROM core_history WHERE agent_id = ? AND id NOT IN (SELECT id FROM core_history WHERE agent_id = ? ORDER BY id DESC LIMIT 15)").run(agentId, agentId);
    }
    agent.core = clean;
    agent.updatedAt = new Date().toISOString();
    this.writeAgent(agent);
    return agent;
  }

  coreHistory(agentId) {
    return this.stmt("SELECT text, at, by FROM core_history WHERE agent_id = ? ORDER BY id").all(agentId).map((row) => ({ ...row }));
  }

  markSlept(agentId, at) {
    const agent = this.agent(agentId);
    if (!agent) return;
    agent.lastSleepAt = at;
    this.writeAgent(agent);
  }

  /* ---------- memories ---------- */
  memories(key) {
    return this.stmt("SELECT * FROM memories WHERE owner = ? ORDER BY created_at, rowid").all(key).map(memoryRow);
  }

  memoryCount(key) {
    return this.stmt("SELECT COUNT(*) AS n FROM memories WHERE owner = ?").get(key).n;
  }

  addMemory(key, text, source = "manual", { pinned = false, by = "" } = {}) {
    this.assertContentWriteAllowed();
    const clean = cleanText(text, 1000).trim();
    if (!clean) throw new ValidationError("memory text is required");
    const duplicate = this.stmt("SELECT * FROM memories WHERE owner = ? AND lower(text) = lower(?)").get(key, clean);
    if (duplicate) return memoryRow(duplicate);
    const memory = { id: newId("mem"), text: clean, source, pinned: Boolean(pinned), by: cleanText(by, 64), createdAt: new Date().toISOString() };
    this.stmt("INSERT INTO memories(id, owner, text, source, pinned, by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(memory.id, key, memory.text, memory.source, memory.pinned ? 1 : 0, memory.by, memory.createdAt);
    return memory;
  }

  findMemory(id) {
    const row = this.stmt("SELECT * FROM memories WHERE id = ?").get(String(id));
    return row ? { key: row.owner, memory: memoryRow(row) } : null;
  }

  updateMemory(key, memoryId, patch) {
    this.assertContentWriteAllowed();
    const row = this.stmt("SELECT * FROM memories WHERE id = ? AND owner = ?").get(memoryId, key);
    if (!row) return null;
    let text = row.text;
    if (patch.text !== undefined) {
      text = cleanText(patch.text, 1000).trim();
      if (!text) throw new ValidationError("memory text is required");
    }
    const pinned = patch.pinned === undefined ? row.pinned : (patch.pinned ? 1 : 0);
    this.stmt("UPDATE memories SET text = ?, pinned = ?, updated_at = ? WHERE id = ?").run(text, pinned, new Date().toISOString(), memoryId);
    return memoryRow(this.stmt("SELECT * FROM memories WHERE id = ?").get(memoryId));
  }

  moveMemory(fromKey, memoryId, toKey) {
    const result = this.stmt("UPDATE memories SET owner = ?, updated_at = ? WHERE id = ? AND owner = ?").run(toKey, new Date().toISOString(), memoryId, fromKey);
    return result.changes ? this.findMemory(memoryId).memory : null;
  }

  deleteMemory(key, memoryId) {
    return this.stmt("DELETE FROM memories WHERE id = ? AND owner = ?").run(memoryId, key).changes > 0;
  }

  /** Full-text search over the facts of the given owners, best first (FTS5 bm25). */
  searchMemories(keys, text, limit = 10, { includePinned = true } = {}) {
    const match = ftsQuery(text);
    if (!match || !keys.length) return [];
    const placeholders = keys.map(() => "?").join(",");
    const pinnedFilter = includePinned ? "" : "AND m.pinned = 0";
    return this.db.prepare(`
      SELECT m.*, bm25(memories_fts) AS rank FROM memories_fts
      JOIN memories m ON m.rowid = memories_fts.rowid
      WHERE memories_fts MATCH ? AND m.owner IN (${placeholders}) ${pinnedFilter}
      ORDER BY rank LIMIT ?`).all(match, ...keys, limit).map((row) => ({ ...memoryRow(row), owner: row.owner }));
  }

  /* ---------- diary ---------- */
  diary(agentId) {
    return this.stmt("SELECT id, text, created_at FROM diary WHERE agent_id = ? ORDER BY created_at").all(agentId)
      .map((row) => ({ id: row.id, text: row.text, createdAt: row.created_at }));
  }

  addDiary(agentId, text) {
    this.assertContentWriteAllowed();
    const clean = cleanText(text, 4000).trim();
    if (!clean) return null;
    const entry = { id: newId("day"), text: clean, createdAt: new Date().toISOString() };
    this.stmt("INSERT INTO diary(id, agent_id, text, created_at) VALUES (?, ?, ?, ?)").run(entry.id, agentId, entry.text, entry.createdAt);
    return entry;
  }

  deleteDiary(agentId, entryId) {
    return this.stmt("DELETE FROM diary WHERE id = ? AND agent_id = ?").run(entryId, agentId).changes > 0;
  }

  /* ---------- message archive ---------- */
  appendArchive(channelId, item) {
    this.assertContentWriteAllowed();
    const meta = {};
    if (item.traceId) meta.traceId = item.traceId;
    if (item.file) meta.file = item.file;
    if (item.request) meta.request = item.request;
    if (item.action) meta.action = item.action;
    if (item.passive) meta.passive = true;
    if (item.voice) meta.voice = true;
    if (item.voiceOnly) meta.voiceOnly = true;
    if (item.replyMode) meta.replyMode = item.replyMode;
    if (item.spokenIn) meta.spokenIn = item.spokenIn;
    if (item.meetUnauthenticated) meta.meetUnauthenticated = true;
    if (item.call?.id) meta.call = { id: String(item.call.id), name: String(item.call.name || "") };
    if (item.callWork?.callChannelId) meta.callWork = {
      callChannelId: String(item.callWork.callChannelId),
      agentId: String(item.callWork.agentId || ""),
      ...(item.callWork.fromAgentId ? { fromAgentId: String(item.callWork.fromAgentId) } : {}),
      workId: String(item.callWork.workId || ""),
      task: String(item.callWork.task || ""),
      platform: String(item.callWork.platform || ""),
    };
    this.stmt("INSERT OR IGNORE INTO messages(id, channel_id, at, author_id, author_name, kind, agent_id, content, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(String(item.id), String(channelId), Number(item.at) || Date.now(), item.authorId || null, String(item.authorName || "?"), String(item.kind || "human"), item.agentId || null, cleanText(item.content, 4000), Object.keys(meta).length ? JSON.stringify(meta) : null);
  }

  hasMessage(id) {
    return Boolean(this.stmt("SELECT 1 FROM messages WHERE id = ?").get(String(id)));
  }

  archivedMessage(channelId, id) {
    const row = this.stmt("SELECT * FROM messages WHERE id = ? AND channel_id = ?").get(String(id), String(channelId));
    return row ? messageRow(row) : null;
  }

  /** When a person (not an agent) last wrote in each of these channels, in ms. */
  lastPersonMessages(channelIds) {
    const ids = [...new Set(channelIds.map(String))];
    if (!ids.length) return new Map();
    const rows = this.db.prepare(`SELECT channel_id, MAX(at) AS last FROM messages WHERE channel_id IN (${ids.map(() => "?").join(",")}) AND kind IN ('owner', 'human') GROUP BY channel_id`).all(...ids);
    return new Map(rows.map((row) => [row.channel_id, row.last]));
  }

  /** The last messages of one channel, oldest first. */
  recentMessages(channelId, limit = 50) {
    return this.stmt("SELECT * FROM (SELECT * FROM messages WHERE channel_id = ? ORDER BY at DESC LIMIT ?) ORDER BY at").all(String(channelId), limit).map(messageRow);
  }

  /** The channels where an agent spoke most recently, each with its latest messages since `since`. */
  recentElsewhere(agentId, channelIds, since, { channels = 2, perChannel = 8 } = {}) {
    if (!channelIds.length) return [];
    const placeholders = channelIds.map(() => "?").join(",");
    const rows = this.db.prepare(`SELECT channel_id, MAX(at) AS last FROM messages WHERE agent_id = ? AND at > ? AND channel_id IN (${placeholders})
      GROUP BY channel_id ORDER BY last DESC LIMIT ?`).all(String(agentId), since, ...channelIds.map(String), channels);
    return rows.map((row) => ({
      channelId: row.channel_id,
      messages: this.stmt("SELECT * FROM (SELECT * FROM messages WHERE channel_id = ? AND at > ? ORDER BY at DESC LIMIT ?) ORDER BY at").all(row.channel_id, since, perChannel).map(messageRow),
    })).reverse();
  }

  /** The people who wrote in these channels (or in every channel whose id starts with `prefix`), once per name they wrote under. */
  people(channelIds, prefix = "") {
    const where = [];
    const params = [];
    if (channelIds.length) {
      where.push(`channel_id IN (${channelIds.map(() => "?").join(",")})`);
      params.push(...channelIds.map(String));
    }
    if (prefix) {
      where.push("channel_id >= ? AND channel_id < ?");
      params.push(prefix, `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`);
    }
    if (!where.length) return [];
    return this.db.prepare(`SELECT DISTINCT author_id AS id, author_name AS name FROM messages
      WHERE (${where.join(" OR ")}) AND kind IN ('owner', 'human') AND author_id IS NOT NULL AND author_id != ''`).all(...params);
  }

  /** Everyone who wrote in a chat (not the panel), once per platform and person, newest first: who the owner can give permissions to. */
  speakers(limit = 200, { channelIds = null, agentId = "", transport = "" } = {}) {
    const scope = [], params = [];
    if (channelIds) {
      if (channelIds.length) { scope.push(`channel_id IN (${channelIds.map(() => "?").join(",")})`); params.push(...channelIds); }
      if (agentId) { scope.push("channel_id LIKE ?"); params.push(`tg:%@${agentId}`); }
      if (!scope.length) return [];
    }
    return this.db.prepare(`SELECT CASE WHEN channel_id LIKE 'tg:%' THEN 'telegram' WHEN channel_id LIKE 'sl:%' THEN 'slack' ELSE 'discord' END AS transport,
      author_id AS userId, author_name AS name, MAX(at) AS last, COUNT(*) AS messages FROM messages
      WHERE kind IN ('owner', 'human') AND author_id IS NOT NULL AND author_id != '' AND channel_id NOT LIKE 'web%'
      ${scope.length ? `AND (${scope.join(" OR ")})` : ""}
      GROUP BY transport, author_id HAVING (? = '' OR transport = ?) ORDER BY last DESC LIMIT ?`).all(...params, transport, transport, limit);
  }

  hasAgentPermission(contact, agentId) {
    return this.settings.permissions.some((grant) => grant.id === contact && (grant.agents.includes(agentId) || (grant.agents.includes("*") && !grant.excludedAgents?.includes(agentId))));
  }

  /** Whether an agent answers this chat person: allowed to give it work, or only to talk with it. */
  mayTalkToAgent(contact, agentId) {
    return this.hasAgentPermission(contact, agentId) || this.settings.permissions.some((grant) => grant.id === contact && grant.talk?.includes(agentId));
  }

  /** The newest request in each panel room that the owner has not answered yet (requests on Discord or Telegram are answered there). */
  pendingRequests() {
    return this.stmt(`SELECT m.* FROM messages m WHERE (m.channel_id = 'web' OR m.channel_id LIKE 'web-%') AND m.kind = 'agent' AND m.meta LIKE '%"request"%'
      AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.channel_id = m.channel_id AND o.kind = 'owner' AND o.at > m.at)
      ORDER BY m.at DESC LIMIT 20`).all().map(messageRow);
  }

  /** Every name a person signed with in a chat or the panel: what an exported agent must not carry. */
  personNames(limit = 2000) {
    const chat = this.stmt("SELECT DISTINCT author_name AS name FROM messages WHERE kind IN ('owner', 'human') AND author_name != '' LIMIT ?").all(limit).map((row) => row.name);
    const panel = this.panelUsers().flatMap((user) => [user.name, String(user.email || "").split("@")[0]]);
    return [...new Set([...chat, ...panel].map((name) => String(name || "").trim()).filter(Boolean))];
  }

  /** How the owner signs on Discord, for messages written in the panel. */
  ownerName() {
    return this.stmt("SELECT author_name FROM messages WHERE kind = 'owner' ORDER BY at DESC LIMIT 1").get()?.author_name || "";
  }

  searchMessages(channelIds, text, limit = 10, before = Number.MAX_SAFE_INTEGER) {
    const match = ftsQuery(text);
    if (!match || !channelIds.length) return [];
    const placeholders = channelIds.map(() => "?").join(",");
    return this.db.prepare(`
      SELECT m.*, bm25(messages_fts) AS rank FROM messages_fts
      JOIN messages m ON m.rowid = messages_fts.rowid
      WHERE messages_fts MATCH ? AND m.channel_id IN (${placeholders}) AND m.at < ?
      ORDER BY rank LIMIT ?`).all(match, ...channelIds, before, limit).map(messageRow);
  }

  messagesSince(channelIds, since, limit = 400) {
    if (!channelIds.length) return [];
    const placeholders = channelIds.map(() => "?").join(",");
    return this.db.prepare(`
      SELECT * FROM (SELECT * FROM messages WHERE channel_id IN (${placeholders}) AND at > ? ORDER BY at DESC LIMIT ?)
      ORDER BY at`).all(...channelIds, since, limit).map(messageRow);
  }

  archivedChannels() {
    return this.stmt("SELECT DISTINCT channel_id FROM messages").all().map((row) => row.channel_id);
  }

  /* ---------- routines ---------- */
  routines(agentId) {
    return this.cachedRoutines.filter((routine) => !routine.archivedAt && (!agentId || routine.agentId === agentId));
  }

  routine(id, { archived = false } = {}) { return this.cachedRoutines.find((routine) => routine.id === id && (archived || !routine.archivedAt)) || null; }

  writeRoutine(routine) {
    this.stmt("INSERT INTO routines(id, agent_id, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
      .run(routine.id, routine.agentId, JSON.stringify(routine));
  }

  createRoutine(agentId, input) {
    this.assertContentWriteAllowed();
    const routine = sanitizeRoutine({ ...input, agentId });
    this.cachedRoutines.push(routine);
    this.writeRoutine(routine);
    return routine;
  }

  updateRoutine(id, input) {
    this.assertContentWriteAllowed();
    const index = this.cachedRoutines.findIndex((routine) => routine.id === id);
    if (index < 0 || this.cachedRoutines[index].archivedAt) return null;
    this.cachedRoutines[index] = sanitizeRoutine(input, this.cachedRoutines[index]);
    if (this.cachedRoutines[index].kind === "reminder" && input.runAt !== undefined) {
      Object.assign(this.cachedRoutines[index], { lastRunAt: null, lastStatus: null, lastOutput: "", lastVerification: null });
    }
    this.writeRoutine(this.cachedRoutines[index]);
    return this.cachedRoutines[index];
  }

  recordRoutineRun(id, status, output, { runId, snapshot, traceId, verification = null } = {}) {
    const routine = this.routine(id, { archived: true });
    const previous = runId ? this.routineRun(runId) : null;
    const source = snapshot || routine;
    if (!source && !previous) return null;
    const at = new Date().toISOString();
    const run = { ...(previous || this.routineRunSnapshot(source)), status, output: cleanText(output, 20000), endedAt: at, verification,
      traceId: traceId || previous?.traceId || null };
    this.writeRoutineRun(run);
    if (routine && (!snapshot || routine.updatedAt === snapshot.updatedAt || (routine.lastStatus === "running" && routine.lastRunAt === run.startedAt))) {
      Object.assign(routine, { lastRunAt: run.startedAt, lastStatus: status, lastOutput: cleanText(output, 4000), lastVerification: verification });
      this.writeRoutine(routine);
    }
    return run;
  }

  deleteRoutine(id, reason = "cancelled") {
    const routine = this.routine(id);
    if (!routine) return false;
    Object.assign(routine, { enabled: false, archivedAt: new Date().toISOString(), archiveReason: reason, agentName: this.agent(routine.agentId)?.name || routine.agentName || "" });
    this.writeRoutine(routine);
    return true;
  }

  routineRunSnapshot(routine) {
    return { id: newId("run"), routineId: routine.id, agentId: routine.agentId, agentName: this.agent(routine.agentId)?.name || "",
      kind: routine.kind || "routine", name: routine.name, prompt: routine.prompt, schedule: routine.schedule, runAt: routine.runAt || null,
      channelId: routine.channelId, routineUpdatedAt: routine.updatedAt, startedAt: new Date().toISOString(), endedAt: null,
      status: "running", output: "", verification: null, traceId: null };
  }

  writeRoutineRun(run) {
    this.stmt(`INSERT INTO routine_runs(id,routine_id,agent_id,started_at,ended_at,status,data) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET ended_at=excluded.ended_at,status=excluded.status,data=excluded.data`)
      .run(run.id, run.routineId, run.agentId, run.startedAt, run.endedAt, run.status, JSON.stringify(run));
  }

  routineRun(id) {
    const row = this.stmt("SELECT data FROM routine_runs WHERE id = ?").get(id);
    return row ? JSON.parse(row.data) : null;
  }

  pendingRoutineRuns() {
    return this.stmt("SELECT data FROM routine_runs WHERE ended_at IS NULL").all().map((row) => JSON.parse(row.data));
  }

  beginRoutineRun(routine, { manual = false, resumeRunId = "" } = {}) {
    this.assertContentWriteAllowed();
    const active = this.stmt("SELECT data FROM routine_runs WHERE routine_id = ? AND ended_at IS NULL").get(routine.id);
    if (active && JSON.parse(active.data).id !== resumeRunId) return null;
    const run = active ? JSON.parse(active.data) : this.routineRunSnapshot(routine);
    Object.assign(run, { status: "running", manual: active ? run.manual : manual });
    this.writeRoutineRun(run);
    Object.assign(routine, { lastRunAt: run.startedAt, lastStatus: "running" });
    this.writeRoutine(routine);
    return run;
  }

  attachRoutineTrace(runId, traceId) {
    const run = this.routineRun(runId);
    if (!run || run.endedAt) return;
    run.traceId = traceId;
    this.writeRoutineRun(run);
  }

  recoverRoutineRuns() {
    for (const run of this.pendingRoutineRuns()) {
      run.status = "interrupted";
      this.writeRoutineRun(run);
      const routine = this.routine(run.routineId);
      if (routine) { routine.lastStatus = "interrupted"; this.writeRoutine(routine); }
    }
  }

  importRoutineHistory() {
    if (this.value("routineHistoryImported", false)) return;
    this.tx(() => {
      for (const row of this.stmt("SELECT * FROM traces WHERE kind = 'routine' AND ended_at IS NOT NULL").all()) {
        const name = /È il momento della tua routine "([^"]+)"/.exec(row.prompt)?.[1];
        const routine = this.cachedRoutines.find((item) => item.agentId === row.agent_id && item.channelId === row.channel_id && item.name === name);
        const source = routine || { id: "legacy_" + row.id, agentId: row.agent_id, name: name || "Routine", channelId: row.channel_id,
          prompt: /Compito:\n([\s\S]*?)\n\n/.exec(row.prompt)?.[1] || "", schedule: "" };
        this.writeRoutineRun({ ...this.routineRunSnapshot(source), id: "run_" + row.id, startedAt: row.started_at, endedAt: row.ended_at,
          status: ["error", "stopped", "interrupted"].includes(row.status) ? row.status : row.output && !/^PASS\W*$/i.test(row.output) ? "posted" : "nothing",
          output: cleanText(row.output || row.error, 20000), traceId: row.id, historical: true });
      }
      for (const routine of this.cachedRoutines) {
        if (!routine.lastRunAt || this.stmt("SELECT 1 FROM routine_runs WHERE routine_id = ? LIMIT 1").get(routine.id)) continue;
        this.writeRoutineRun({ ...this.routineRunSnapshot(routine), startedAt: routine.lastRunAt, endedAt: routine.lastRunAt,
          status: routine.lastStatus || "unknown", output: routine.lastOutput || "", historical: true });
      }
      this.setValue("routineHistoryImported", true);
    });
  }

  routineHistory({ agentIds = null, agentId = "", routineId = "", kind = "", query = "", limit = 20, offset = 0 } = {}) {
    const conditions = [], args = [];
    if (agentIds) { conditions.push(agentIds.length ? `agent_id IN (${agentIds.map(() => "?").join(",")})` : "0"); args.push(...agentIds); }
    if (agentId) { conditions.push("agent_id = ?"); args.push(agentId); }
    if (routineId) { conditions.push("routine_id = ?"); args.push(routineId); }
    if (kind) { conditions.push("json_extract(data, '$.kind') = ?"); args.push(kind); }
    if (query.trim()) { conditions.push("instr(lower(json_extract(data, '$.name') || ' ' || json_extract(data, '$.prompt') || ' ' || json_extract(data, '$.output')), lower(?)) > 0"); args.push(query.trim().slice(0, 200)); }
    const where = conditions.length ? " WHERE " + conditions.join(" AND ") : "";
    limit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
    offset = Math.max(0, Math.min(1000000, Math.floor(Number(offset) || 0)));
    const total = this.stmt("SELECT count(*) AS n FROM routine_runs" + where).get(...args).n;
    const items = this.stmt("SELECT data FROM routine_runs" + where + " ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?").all(...args, limit, offset).map((row) => {
      const run = JSON.parse(row.data);
      return { ...run, traceAvailable: Boolean(run.traceId && this.stmt("SELECT 1 FROM traces WHERE id = ?").get(run.traceId)),
        verificationAvailable: Boolean(run.verification?.traceId && this.stmt("SELECT 1 FROM traces WHERE id = ?").get(run.verification.traceId)) };
    });
    return { items, total, limit, offset };
  }

  routineArchive({ agentIds = null, agentId = "", routineId = "", kind = "", query = "", limit = 20, offset = 0 } = {}) {
    const matches = this.cachedRoutines.filter((routine) => routine.archivedAt && (!agentIds || agentIds.includes(routine.agentId)) && (!agentId || routine.agentId === agentId) && (!routineId || routine.id === routineId) && (!kind || (routine.kind || "routine") === kind)
      && `${routine.name} ${routine.prompt} ${routine.lastOutput}`.toLowerCase().includes(query.trim().slice(0, 200).toLowerCase()))
      .sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
    limit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
    offset = Math.max(0, Math.min(1000000, Math.floor(Number(offset) || 0)));
    return { items: matches.slice(offset, offset + limit), total: matches.length, limit, offset };
  }

  /* ---------- reasoning traces ---------- */
  /** The system prompt (it carries the owner's instructions) is stored once and shared by the traces that used it. */
  /** The goal of each trace written before goals had a column, read from its own notes. */
  backfillGoals() {
    const update = this.db.prepare("UPDATE traces SET goal = ? WHERE id = ?");
    for (const row of this.db.prepare("SELECT id, steps FROM traces WHERE goal = '' AND steps LIKE '%Obiettivo%'").all()) {
      let goal = "";
      try {
        for (const step of JSON.parse(row.steps)) {
          const match = step.type === "note" && /^Obiettivo(?: aggiornato su quello che hanno detto)?: (.+)$/s.exec(String(step.text || ""));
          if (match) goal = match[1].trim();
        }
      } catch {}
      if (goal) update.run(goal.slice(0, 600), row.id);
    }
  }

  /**
   * What each goal of an agent cost: every turn that worked toward it (a task resumed
   * after a restart is the same goal), the tokens they used, and how the last one ended.
   */
  goalUsage(agentId, limit = 30) {
    return this.stmt(`SELECT goal, channel_id, COUNT(*) AS turns, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out,
        MIN(started_at) AS first, MAX(started_at) AS last,
        json_group_array(json_object('model', model, 'meter', json(meter))) AS meters,
        (SELECT status FROM traces l WHERE l.agent_id = t.agent_id AND l.goal = t.goal AND IFNULL(l.channel_id, '') = IFNULL(t.channel_id, '') ORDER BY l.started_at DESC LIMIT 1) AS status
      FROM traces t WHERE agent_id = ? AND goal <> '' GROUP BY goal, channel_id ORDER BY last DESC LIMIT ?`).all(agentId, limit)
      .map((row) => ({ goal: row.goal, channelId: row.channel_id, turns: row.turns, tokensIn: row.tokens_in || 0, tokensOut: row.tokens_out || 0, meter: aggregateMeters(JSON.parse(row.meters)), first: row.first, last: row.last, status: row.status }));
  }

  saveTrace(trace) {
    this.assertContentWriteAllowed();
    const tools = [...new Set(trace.steps.filter((step) => step.type === "tool").map((step) => step.name))].join(",");
    let systemHash = null;
    if (trace.system) {
      systemHash = createHash("sha256").update(trace.system).digest("hex");
      this.stmt("INSERT OR IGNORE INTO trace_systems(hash, text) VALUES (?, ?)").run(systemHash, trace.system);
    }
    this.stmt(`INSERT OR REPLACE INTO traces(id, agent_id, kind, channel_id, model, started_at, ended_at, status, step_count, tools, system_hash, prompt, steps, output, error, tokens_in, tokens_out, goal, meter, request_origin, turn_id, attempt_index, parent_trace_id, primary_model, is_fallback, fallback_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      trace.id, trace.agentId, trace.kind, trace.channelId || null, trace.model || "", trace.startedAt, trace.endedAt || null, trace.status,
      trace.steps.length + (trace.dropped || 0), tools, systemHash, trace.prompt || "", JSON.stringify(trace.steps), trace.output || "", trace.error || "",
      Number(trace.tokensIn) || 0, Number(trace.tokensOut) || 0, String(trace.goal || "").slice(0, 600),
      trace.meter ? JSON.stringify(trace.meter) : null, trace.requestOrigin ? JSON.stringify(trace.requestOrigin) : null,
      String(trace.turnId || trace.id || ""), Math.max(0, Number(trace.attemptIndex) || 0), String(trace.parentTraceId || ""),
      String(trace.primaryModel || trace.model || ""), trace.isFallback ? 1 : 0, String(trace.fallbackReason || "").slice(0, 400),
    );
    if (trace.status !== "running" && Math.random() < 0.05) this.pruneTraces(trace.agentId);
  }

  /** Turns kept per agent from Settings › Pulizia e backup; 0 keeps every turn. */
  tracesKept() {
    const kept = this.value("storagePolicy", {})?.turns;
    return Number.isInteger(kept) && kept >= 0 ? kept : TRACES_KEPT_PER_AGENT;
  }

  pruneTraces(agentId) {
    const kept = this.tracesKept();
    if (kept === 0) return;
    const gone = this.stmt("SELECT id FROM traces WHERE agent_id = ? ORDER BY started_at DESC LIMIT -1 OFFSET ?").all(agentId, kept).map(({ id }) => id);
    if (!gone.length) return;
    // A deleted turn takes the plan-step reasoning that pointed at it.
    this.plans.forgetTraces(gone);
    for (let i = 0; i < gone.length; i += 500) {
      this.stmt("DELETE FROM traces WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(gone.slice(i, i + 500)));
    }
    this.stmt("DELETE FROM trace_systems WHERE hash NOT IN (SELECT system_hash FROM traces WHERE system_hash IS NOT NULL)").run();
  }

  traces(agentId, limit = 50, { goal = null } = {}) {
    if (goal !== null) {
      return this.stmt("SELECT id, agent_id, kind, channel_id, model, started_at, ended_at, status, step_count, tools, output, error, tokens_in, tokens_out, goal, meter, turn_id, attempt_index, parent_trace_id, primary_model, is_fallback, fallback_reason FROM traces WHERE agent_id = ? AND goal = ? ORDER BY started_at DESC LIMIT ?")
        .all(agentId, goal, limit).map((row) => traceRow(row, false));
    }
    return this.stmt("SELECT id, agent_id, kind, channel_id, model, started_at, ended_at, status, step_count, tools, output, error, tokens_in, tokens_out, goal, meter, turn_id, attempt_index, parent_trace_id, primary_model, is_fallback, fallback_reason FROM traces WHERE agent_id = ? ORDER BY started_at DESC LIMIT ?")
      .all(agentId, limit).map((row) => traceRow(row, false));
  }

  latestHumanMessage(channelId, before = Number.MAX_SAFE_INTEGER) {
    const row = this.stmt("SELECT * FROM messages WHERE channel_id = ? AND kind IN ('owner', 'human') AND at <= ? ORDER BY at DESC LIMIT 1").get(String(channelId), before);
    return row ? messageRow(row) : null;
  }

  /** The latest human messages of one channel up to `before`, newest first. */
  latestHumanMessages(channelId, before = Number.MAX_SAFE_INTEGER, limit = 20) {
    return this.stmt("SELECT * FROM messages WHERE channel_id = ? AND kind IN ('owner', 'human') AND at <= ? ORDER BY at DESC LIMIT ?").all(String(channelId), before, limit).map(messageRow);
  }

  agentThreadTraces(agentId, channelId, since = 0, limit = 4) {
    return this.stmt("SELECT * FROM traces WHERE agent_id = ? AND channel_id = ? AND kind = 'chat' AND status IN ('done', 'pass') AND started_at >= ? ORDER BY started_at DESC LIMIT ?")
      .all(agentId, channelId, new Date(since).toISOString(), limit).map((row) => traceRow(row, true));
  }

  recentTraces(limit = 12) {
    return this.stmt("SELECT id, agent_id, kind, channel_id, model, started_at, ended_at, status, step_count, tools, output, error, tokens_in, tokens_out, goal, meter, turn_id, attempt_index, parent_trace_id, primary_model, is_fallback, fallback_reason FROM traces ORDER BY started_at DESC LIMIT ?")
      .all(limit).map((row) => traceRow(row, false));
  }

  recentTracesSince(sinceIso = "", limit = 250) {
    if (sinceIso) {
      return this.stmt("SELECT id, agent_id, kind, channel_id, model, started_at, ended_at, status, step_count, tools, output, error, tokens_in, tokens_out, goal, meter, turn_id, attempt_index, parent_trace_id, primary_model, is_fallback, fallback_reason FROM traces WHERE started_at >= ? ORDER BY started_at DESC LIMIT ?")
        .all(sinceIso, limit).map((row) => traceRow(row, false));
    }
    return this.stmt("SELECT id, agent_id, kind, channel_id, model, started_at, ended_at, status, step_count, tools, output, error, tokens_in, tokens_out, goal, meter, turn_id, attempt_index, parent_trace_id, primary_model, is_fallback, fallback_reason FROM traces ORDER BY started_at DESC LIMIT ?")
      .all(limit).map((row) => traceRow(row, false));
  }

  countGoalStallsSince(sinceIso = "", filterTrace = () => true) {
    const sql = sinceIso
      ? "SELECT id, agent_id, kind, channel_id, steps FROM traces WHERE started_at >= ? AND (steps LIKE '%\"goalStalled\":true%' OR steps LIKE '%stallo su vincolo non modificabile%')"
      : "SELECT id, agent_id, kind, channel_id, steps FROM traces WHERE steps LIKE '%\"goalStalled\":true%' OR steps LIKE '%stallo su vincolo non modificabile%'";
    const rows = sinceIso ? this.stmt(sql).all(sinceIso) : this.stmt(sql).all();
    let count = 0;
    for (const row of rows) {
      if (!filterTrace({ id: row.id, agentId: row.agent_id, kind: row.kind, channelId: row.channel_id || "" })) continue;
      try {
        const steps = JSON.parse(row.steps || "[]");
        count += steps.filter((step) => step?.type === "note" && (step.goalStalled || String(step.text || "").includes("stallo su vincolo non modificabile"))).length;
      } catch {
        count += 1;
      }
    }
    return count;
  }

  /**
   * What every agent spent, one row per agent per local day: the heatmap reads
   * this straight. Days with nothing simply do not appear.
   */
  usageByDay(days = 365, timezone = "Europe/Rome") {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const rows = this.stmt("SELECT agent_id, started_at, tokens_in, tokens_out FROM traces WHERE started_at >= ? AND (tokens_in > 0 OR tokens_out > 0)").all(since);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
    const totals = new Map();
    for (const row of rows) {
      const key = `${row.agent_id}|${day.format(new Date(row.started_at))}`;
      const seen = totals.get(key) || { agentId: row.agent_id, day: key.split("|")[1], tokensIn: 0, tokensOut: 0, turns: 0 };
      seen.tokensIn += row.tokens_in || 0;
      seen.tokensOut += row.tokens_out || 0;
      seen.turns += 1;
      totals.set(key, seen);
    }
    return [...totals.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  }

  trace(id) {
    const row = this.stmt("SELECT t.*, s.text AS system FROM traces t LEFT JOIN trace_systems s ON s.hash = t.system_hash WHERE t.id = ?").get(String(id));
    return row ? traceRow(row, true) : null;
  }


  /* ---------- thread sessions ---------- */
  openThreadSession({ agentId, channelId, kind, boot, host, machine = "", replaces = "", pid = 0 }) {
    const id = newId("ts");
    const now = new Date().toISOString();
    this.stmt(`INSERT INTO thread_sessions(id, agent_id, channel_id, kind, status, pid, boot, host, machine, trace_id, started_at, heartbeat_at, ended_at, error, replaces, tokens_in, tokens_out)
      VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, '', ?, ?, NULL, '', ?, 0, 0)`).run(
      id, String(agentId), String(channelId), String(kind || "chat"), Number(pid) || 0, String(boot || ""), String(host || ""), String(machine || ""), now, now, String(replaces || ""),
    );
    return this.threadSession(id);
  }

  threadSession(id) {
    return threadSessionRow(this.stmt("SELECT * FROM thread_sessions WHERE id = ?").get(String(id || "")));
  }

  activeThreadSession(agentId, channelId) {
    return threadSessionRow(this.stmt("SELECT * FROM thread_sessions WHERE agent_id = ? AND channel_id = ? AND status = 'active' ORDER BY started_at DESC LIMIT 1").get(String(agentId), String(channelId)));
  }

  activeThreadSessions() {
    return this.stmt("SELECT * FROM thread_sessions WHERE status = 'active' ORDER BY started_at DESC").all().map(threadSessionRow);
  }

  threadSessions(limit = 400) {
    return this.stmt("SELECT * FROM thread_sessions ORDER BY started_at DESC LIMIT ?").all(Math.max(1, Math.min(1000, Number(limit) || 400))).map(threadSessionRow);
  }

  threadParticipantIds(channelId) {
    return this.stmt("SELECT agent_id FROM thread_sessions WHERE channel_id = ? UNION SELECT agent_id FROM traces WHERE channel_id = ? UNION SELECT agent_id FROM thread_plans WHERE channel_id = ?")
      .all(String(channelId), String(channelId), String(channelId)).map((row) => row.agent_id);
  }

  /** Every thread with its newest sessions (live ones always) and how many it had in all. */
  threadSessionsByChannel(perChannel = 12, agentIds = null) {
    if (agentIds && !agentIds.length) return [];
    const scope = agentIds ? ` WHERE agent_id IN (${agentIds.map(() => "?").join(",")})` : "";
    return this.stmt(`SELECT * FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY started_at DESC) AS rank, COUNT(*) OVER (PARTITION BY channel_id) AS total
      FROM thread_sessions${scope}) WHERE rank <= ? OR status = 'active' ORDER BY started_at DESC`)
      .all(...(agentIds || []), Math.max(1, Math.min(200, Number(perChannel) || 12)))
      .map((row) => ({ ...threadSessionRow(row), total: row.total || 0 }));
  }

  /**
   * The turns taken before sessions were recorded become finished sessions, once:
   * the history then starts with the first conversation, not with the release.
   */
  backfillThreadSessions() {
    const first = this.stmt("SELECT MIN(started_at) AS at FROM thread_sessions WHERE id NOT LIKE 'bf_%'").get()?.at || "9999";
    const result = this.stmt(`INSERT OR IGNORE INTO thread_sessions(id, agent_id, channel_id, kind, status, pid, boot, host, machine, trace_id, started_at, heartbeat_at, ended_at, error, replaces, tokens_in, tokens_out)
      SELECT 'bf_' || t.id, t.agent_id, t.channel_id, t.kind,
        CASE t.status WHEN 'error' THEN 'error' WHEN 'stopped' THEN 'stopped' WHEN 'interrupted' THEN 'interrupted' WHEN 'running' THEN 'interrupted' ELSE 'done' END,
        0, '', '', '', t.id, t.started_at, COALESCE(t.ended_at, t.started_at), COALESCE(t.ended_at, t.started_at), substr(t.error, 1, 500), '', t.tokens_in, t.tokens_out
      FROM traces t
      WHERE t.channel_id IS NOT NULL AND t.channel_id <> '' AND t.channel_id <> 'web' AND t.channel_id NOT LIKE 'web-%'
        AND t.kind IN ('chat', 'routine', 'reminder') AND t.started_at < ?
        AND NOT EXISTS (SELECT 1 FROM thread_sessions s WHERE s.trace_id = t.id)`).run(first);
    return Number(result.changes || 0);
  }

  touchThreadSession(id) {
    this.stmt("UPDATE thread_sessions SET heartbeat_at = ? WHERE id = ? AND status = 'active'").run(new Date().toISOString(), String(id));
  }

  noteThreadSessionPid(id, pid) {
    this.stmt("UPDATE thread_sessions SET pid = ?, heartbeat_at = ? WHERE id = ? AND status = 'active'").run(Number(pid) || 0, new Date().toISOString(), String(id));
  }

  noteThreadSessionTrace(id, traceId, tokensIn = 0, tokensOut = 0) {
    this.stmt("UPDATE thread_sessions SET trace_id = ?, tokens_in = ?, tokens_out = ? WHERE id = ?").run(String(traceId || ""), Number(tokensIn) || 0, Number(tokensOut) || 0, String(id));
  }

  closeThreadSession(id, { status = "done", error = "" } = {}) {
    this.stmt("UPDATE thread_sessions SET status = ?, error = ?, ended_at = ? WHERE id = ? AND status = 'active'").run(
      String(status || "done"), String(error || "").slice(0, 500), new Date().toISOString(), String(id),
    );
  }

  /** The turns of every agent in one channel, newest first, with their steps but not the prompt. */
  channelTraces(channelId, limit = 60, agentIds = null) {
    if (agentIds && !agentIds.length) return [];
    const scope = agentIds ? ` AND agent_id IN (${agentIds.map(() => "?").join(",")})` : "";
    return this.stmt(`SELECT id, agent_id, kind, channel_id, model, started_at, ended_at, status, step_count, tools, output, error, tokens_in, tokens_out, goal, meter, steps FROM traces WHERE channel_id = ?${scope} ORDER BY started_at DESC LIMIT ?`)
      .all(String(channelId), ...(agentIds || []), Math.max(1, Math.min(200, Number(limit) || 60)))
      .map((row) => ({ ...traceRow(row, false), output: row.output || "", steps: JSON.parse(row.steps || "[]") }));
  }

  traceBrief(id) {
    const row = this.stmt("SELECT id, output, error, tokens_in, tokens_out, status FROM traces WHERE id = ?").get(String(id || ""));
    if (!row) return null;
    return { id: row.id, output: row.output || "", error: row.error || "", tokensIn: row.tokens_in || 0, tokensOut: row.tokens_out || 0, status: row.status };
  }


  /* ---------- push notifications ---------- */
  addPushSubscription({ endpoint, keys }, device = "", userId = "") {
    if (!/^https?:\/\/\S+$/.test(String(endpoint || "")) || !keys?.p256dh || !keys?.auth) throw new ValidationError("subscription non valida");
    this.stmt("INSERT INTO push_subscriptions(endpoint, p256dh, auth, device, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device")
      .run(String(endpoint), String(keys.p256dh), String(keys.auth), cleanText(device, 200), new Date().toISOString());
    if (userId) this.setValue(`pushOwner:${createHash("sha256").update(String(endpoint)).digest("hex")}`, String(userId));
  }

  removePushSubscription(endpoint) {
    this.stmt("DELETE FROM push_subscriptions WHERE endpoint = ?").run(String(endpoint));
  }

  pushSubscriptions() {
    return this.stmt("SELECT * FROM push_subscriptions").all().map((row) => {
      const userId = this.value(`pushOwner:${createHash("sha256").update(row.endpoint).digest("hex")}`, "");
      return { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth }, device: row.device, ...(userId ? { userId } : {}) };
    });
  }

  /* ---------- artifacts ---------- */
  artifactFolders() {
    return this.stmt("SELECT head, data FROM artifact_folders ORDER BY path").all().map((row) => ({ ...JSON.parse(row.data), head: row.head }));
  }

  artifactFolder(id) {
    const row = this.stmt("SELECT head, data FROM artifact_folders WHERE id = ?").get(String(id));
    return row ? { ...JSON.parse(row.data), head: row.head } : null;
  }

  artifactFolderByPath(path) {
    const row = this.stmt("SELECT head, data FROM artifact_folders WHERE path = ?").get(String(path));
    return row ? { ...JSON.parse(row.data), head: row.head } : null;
  }

  /** Writes a folder's description; its head moves only through moveArtifactHead. */
  writeArtifactFolder(folder) {
    const { head, ...data } = folder;
    this.stmt("INSERT INTO artifact_folders (id, path, head, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET path = excluded.path, data = excluded.data")
      .run(folder.id, folder.path, head || "", JSON.stringify(data));
  }

  /** Compare-and-swap: the head moves only if it is still the one the caller saw. */
  moveArtifactHead(folderId, expected, next) {
    return this.stmt("UPDATE artifact_folders SET head = ? WHERE id = ? AND head = ?").run(next, folderId, expected || "").changes === 1;
  }

  deleteArtifactFolder(id) {
    this.tx(() => {
      this.stmt("DELETE FROM artifact_commits WHERE folder_id = ?").run(id);
      this.stmt("DELETE FROM artifact_uploads WHERE folder_id = ?").run(id);
      this.stmt("DELETE FROM artifact_shares WHERE folder_id = ?").run(id);
      this.stmt("DELETE FROM artifact_events WHERE folder_id = ?").run(id);
      this.stmt("DELETE FROM artifact_folders WHERE id = ?").run(id);
    });
  }

  artifactCommits(folderId, { limit = 200, status = "" } = {}) {
    const rows = status
      ? this.stmt("SELECT data FROM artifact_commits WHERE folder_id = ? AND status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(folderId, status, limit)
      : this.stmt("SELECT data FROM artifact_commits WHERE folder_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(folderId, limit);
    return rows.map((row) => JSON.parse(row.data));
  }

  artifactCommitsByStatus(status) {
    return this.stmt("SELECT data FROM artifact_commits WHERE status = ? ORDER BY created_at DESC").all(status).map((row) => JSON.parse(row.data));
  }

  artifactCommit(id) {
    const row = this.stmt("SELECT data FROM artifact_commits WHERE id = ?").get(String(id));
    return row ? JSON.parse(row.data) : null;
  }

  writeArtifactCommit(commit) {
    this.stmt("INSERT INTO artifact_commits (id, folder_id, status, created_at, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data")
      .run(commit.id, commit.folderId, commit.status, commit.createdAt, JSON.stringify(commit));
  }

  /** Every tree any commit points at: what the collector must keep. */
  artifactTrees() {
    return this.stmt("SELECT DISTINCT json_extract(data, '$.tree') AS tree FROM artifact_commits").all().map((row) => row.tree).filter(Boolean);
  }

  addArtifactObject(sha, size) {
    this.stmt("INSERT OR IGNORE INTO artifact_objects (sha, size, created_at) VALUES (?, ?, ?)").run(sha, size, Date.now());
  }

  artifactObjects() {
    return this.stmt("SELECT sha, size, created_at FROM artifact_objects").all().map((row) => ({ sha: row.sha, size: row.size, createdAt: row.created_at }));
  }

  artifactBytes() {
    return Number(this.stmt("SELECT COALESCE(SUM(size), 0) AS total FROM artifact_objects").get().total);
  }

  removeArtifactObject(sha) {
    this.stmt("DELETE FROM artifact_objects WHERE sha = ?").run(sha);
  }

  addArtifactUpload(folderId, agentId, sha) {
    this.stmt("INSERT INTO artifact_uploads (folder_id, agent_id, sha, at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET at = excluded.at").run(folderId, agentId, sha, Date.now());
  }

  /** What this agent already sent for this folder lately: a push cut short resumes from there. */
  artifactUploads(folderId, agentId, since) {
    this.stmt("DELETE FROM artifact_uploads WHERE at < ?").run(Date.now() - 7 * 86400000);
    return new Set(this.stmt("SELECT sha FROM artifact_uploads WHERE folder_id = ? AND agent_id = ? AND at >= ?").all(folderId, agentId, since).map((row) => row.sha));
  }

  artifactShares(folderId = "") {
    const rows = folderId ? this.stmt("SELECT data FROM artifact_shares WHERE folder_id = ? ORDER BY rowid").all(folderId) : this.stmt("SELECT data FROM artifact_shares ORDER BY rowid").all();
    return rows.map((row) => JSON.parse(row.data));
  }

  artifactShare(id) {
    const row = this.stmt("SELECT data FROM artifact_shares WHERE id = ?").get(String(id));
    return row ? JSON.parse(row.data) : null;
  }

  artifactShareByLabel(label) {
    const row = this.stmt("SELECT data FROM artifact_shares WHERE label = ?").get(String(label));
    return row ? JSON.parse(row.data) : null;
  }

  writeArtifactShare(share) {
    this.stmt("INSERT INTO artifact_shares (id, label, folder_id, status, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET label = excluded.label, status = excluded.status, data = excluded.data")
      .run(share.id, share.label, share.folderId, share.status, JSON.stringify(share));
  }

  deleteArtifactShare(id) {
    this.stmt("DELETE FROM artifact_shares WHERE id = ?").run(id);
  }

  /** One thing that happened on a shared folder: who opened, viewed or downloaded what, and changes to its links. */
  addArtifactEvent(event) {
    this.stmt("INSERT INTO artifact_events (folder_id, share_id, at, kind, data) VALUES (?, ?, ?, ?, ?)")
      .run(event.folderId, event.shareId || "", event.at, event.kind, JSON.stringify(event));
    if (Math.random() < 0.01) this.stmt("DELETE FROM artifact_events WHERE at < ?").run(event.at - 180 * 86400000);
  }

  /** The folder's log, newest first; `before` pages back, `shareId` keeps one link. */
  artifactEvents(folderId, { shareId = "", before = 0, limit = 200 } = {}) {
    const rows = this.stmt(`SELECT id, data FROM artifact_events WHERE folder_id = ?${shareId ? " AND share_id = ?" : ""}${before ? " AND id < ?" : ""} ORDER BY id DESC LIMIT ?`)
      .all(...[folderId, shareId || null, before || null].filter((value) => value !== null), Math.min(Number(limit) || 200, 1000));
    return rows.map((row) => ({ id: row.id, ...JSON.parse(row.data) }));
  }

  /** Views and downloads per link of a folder, and when each was last opened. */
  artifactEventCounts(folderId) {
    const out = {};
    for (const row of this.stmt("SELECT share_id, kind, COUNT(*) AS n, MAX(at) AS last FROM artifact_events WHERE folder_id = ? GROUP BY share_id, kind").all(folderId)) {
      const entry = out[row.share_id] ||= { views: 0, downloads: 0, visits: 0, last: 0 };
      if (row.kind === "view") entry.views += row.n;
      else if (row.kind === "download") entry.downloads += row.n;
      else if (row.kind === "open") entry.visits += row.n;
      if (["view", "download", "open"].includes(row.kind)) entry.last = Math.max(entry.last, row.last);
    }
    return out;
  }

  /* ---------- vault ---------- */
  /** One thing that happened in the vault: a secret stored, asked for, used by an agent, sent, opened. */
  addVaultEvent(event) {
    this.stmt("INSERT INTO vault_events (at, kind, name, data) VALUES (?, ?, ?, ?)").run(event.at, event.kind, event.name || "", JSON.stringify(event));
    if (Math.random() < 0.01) this.stmt("DELETE FROM vault_events WHERE at < ?").run(event.at - 365 * 86400000);
  }

  /** The vault's log, newest first; `name` keeps one secret, `before` pages back. */
  vaultEvents({ name = "", before = 0, limit = 200 } = {}) {
    const rows = this.stmt(`SELECT id, data FROM vault_events WHERE 1 = 1${name ? " AND name = ?" : ""}${before ? " AND id < ?" : ""} ORDER BY id DESC LIMIT ?`)
      .all(...[name || null, before || null].filter((value) => value !== null), Math.min(Number(limit) || 200, 1000));
    return rows.map((row) => ({ id: row.id, ...JSON.parse(row.data) }));
  }

  /** The secrets named by the vault's log lines of these kinds about one artifact folder, however old. */
  vaultEventNames({ folder, kinds }) {
    const list = [...kinds].map(String);
    if (!list.length) return [];
    return this.stmt(`SELECT DISTINCT name FROM vault_events WHERE kind IN (${list.map(() => "?").join(", ")}) AND json_extract(data, '$.folder') = ? ORDER BY name`)
      .all(...list, String(folder || "")).map((row) => row.name).filter(Boolean);
  }

  vaultSecrets() {
    return this.stmt("SELECT data FROM vault_secrets ORDER BY name").all().map((row) => JSON.parse(row.data));
  }

  vaultSecret(name) {
    const row = this.stmt("SELECT data FROM vault_secrets WHERE name = ?").get(String(name));
    return row ? JSON.parse(row.data) : null;
  }

  writeVaultSecret(secret) {
    this.stmt("INSERT INTO vault_secrets (id, name, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data").run(secret.id, secret.name, JSON.stringify(secret));
  }

  deleteVaultSecret(name) {
    this.stmt("DELETE FROM vault_secrets WHERE name = ?").run(String(name));
  }

  vaultRequests() {
    this.stmt("DELETE FROM vault_requests WHERE expires_at < ?").run(Date.now() - 30 * 86400000);
    return this.stmt("SELECT data FROM vault_requests ORDER BY expires_at DESC").all().map((row) => JSON.parse(row.data));
  }

  vaultRequest(hash) {
    const row = this.stmt("SELECT data FROM vault_requests WHERE token_hash = ?").get(hash);
    return row ? JSON.parse(row.data) : null;
  }

  writeVaultRequest(hash, request) {
    this.stmt("INSERT INTO vault_requests (token_hash, status, expires_at, data) VALUES (?, ?, ?, ?) ON CONFLICT(token_hash) DO UPDATE SET status = excluded.status, data = excluded.data")
      .run(hash, request.status, request.expiresAt, JSON.stringify(request));
  }

  /** Fills an open request once: the second sender, or a late one, finds it closed. */
  closeVaultRequest(hash, request) {
    return this.stmt("UPDATE vault_requests SET status = ?, data = ? WHERE token_hash = ? AND status = 'open' AND expires_at > ?").run(request.status, JSON.stringify(request), hash, Date.now()).changes === 1;
  }

  vaultSends() {
    this.stmt("DELETE FROM vault_sends WHERE expires_at < ?").run(Date.now() - 30 * 86400000);
    return this.stmt("SELECT data FROM vault_sends ORDER BY expires_at DESC").all().map((row) => JSON.parse(row.data));
  }

  vaultSend(hash) {
    const row = this.stmt("SELECT data FROM vault_sends WHERE token_hash = ?").get(hash);
    return row ? JSON.parse(row.data) : null;
  }

  vaultSendById(id) {
    const row = this.stmt("SELECT token_hash, data FROM vault_sends WHERE id = ?").get(String(id));
    return row ? { hash: row.token_hash, send: JSON.parse(row.data) } : null;
  }

  writeVaultSend(hash, send) {
    this.stmt("INSERT INTO vault_sends (token_hash, id, status, expires_at, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(token_hash) DO UPDATE SET status = excluded.status, expires_at = excluded.expires_at, data = excluded.data")
      .run(hash, send.id, send.status, send.expiresAt, JSON.stringify(send));
  }

  /* ---------- activity log ---------- */
  appendActivity(entry) {
    if (!entry || TURN_ACTIVITY_TYPES.has(entry.type)) return;
    try {
      this.stmt("INSERT INTO activity(at, data) VALUES (?, ?)").run(entry.at || new Date().toISOString(), JSON.stringify(entry));
      if (Math.random() < 0.01) this.stmt("DELETE FROM activity WHERE id < (SELECT MAX(id) - 5000 FROM activity)").run();
    } catch {}
  }

  recentActivity(limit = 200) {
    const placeholders = TURN_ACTIVITY_LIST.map(() => "?").join(", ");
    return this.stmt(`SELECT data FROM activity WHERE COALESCE(json_extract(data, '$.type'), '') NOT IN (${placeholders}) ORDER BY id DESC LIMIT ?`)
      .all(...TURN_ACTIVITY_LIST, limit)
      .map((row) => JSON.parse(row.data))
      .reverse();
  }

  /* ---------- decider health log ---------- */
  appendDeciderCall(record) {
    try {
      this.stmt(`INSERT OR REPLACE INTO decider_calls(id, at, op, model, outcome, elapsed_ms, agent_id, channel_id, trace_id, data)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        record.id, Number(record.at) || Date.now(), String(record.op || ""), String(record.model || ""),
        String(record.outcome || "error"), Math.max(0, Math.round(Number(record.elapsedMs) || 0)),
        String(record.agentId || ""), String(record.channelId || ""), String(record.traceId || ""),
        JSON.stringify(record),
      );
      if (Math.random() < 0.02) {
        this.stmt("DELETE FROM decider_calls WHERE id NOT IN (SELECT id FROM decider_calls ORDER BY at DESC LIMIT 5000)").run();
      }
    } catch {}
  }

  attachDeciderCallTrace(callId, traceId) {
    try {
      const row = this.stmt("SELECT data FROM decider_calls WHERE id = ?").get(String(callId));
      if (!row) return;
      const data = JSON.parse(row.data);
      data.traceId = String(traceId);
      this.stmt("UPDATE decider_calls SET trace_id = ?, data = ? WHERE id = ?").run(String(traceId), JSON.stringify(data), String(callId));
    } catch {}
  }

  markDeciderCallPause(callId, reason = "loop") {
    try {
      const row = this.stmt("SELECT data FROM decider_calls WHERE id = ?").get(String(callId));
      if (!row) return;
      const data = JSON.parse(row.data);
      data.triggeredPause = String(reason || "loop");
      this.stmt("UPDATE decider_calls SET data = ? WHERE id = ?").run(JSON.stringify(data), String(callId));
    } catch {}
  }

  recentDeciderCalls({ since = 0, limit = 2000 } = {}) {
    const cap = Math.min(5000, Math.max(1, Number(limit) || 2000));
    const rows = since > 0
      ? this.stmt("SELECT data FROM decider_calls WHERE at >= ? ORDER BY at DESC LIMIT ?").all(Math.round(since), cap)
      : this.stmt("SELECT data FROM decider_calls ORDER BY at DESC LIMIT ?").all(cap);
    return rows.map((row) => JSON.parse(row.data));
  }

  /* ---------- llm performance telemetry ---------- */
  recordLlmCall(record) {
    if (!record || !record.id) return null;
    try {
      this.stmt(`INSERT OR REPLACE INTO llm_calls(
          id, agent_id, trace_id, turn_id, channel_id, role, call_kind, harness, provider,
          endpoint_id, endpoint_name, model, upstream_model, is_fallback, fallback_reason,
          status, http_status, error, started_at, ended_at, duration_ms,
          ttft_ms, prefill_ms, gen_ms, tokens_in, tokens_out, tokens_cached, tokens_reasoning,
          tok_s_gen, tok_s_prefill, tok_s_source, cost_usd, meta
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        String(record.id),
        String(record.agentId || ""),
        String(record.traceId || ""),
        String(record.turnId || ""),
        String(record.channelId || ""),
        record.role === "control" ? "control" : "agent",
        String(record.callKind || "turn").slice(0, 40),
        String(record.harness || "").slice(0, 40),
        String(record.provider || "").slice(0, 40),
        String(record.endpointId || "").slice(0, 40),
        String(record.endpointName || "").slice(0, 120),
        String(record.model || "").slice(0, 200),
        String(record.upstreamModel || "").slice(0, 160),
        record.isFallback ? 1 : 0,
        String(record.fallbackReason || "").slice(0, 240),
        String(record.status || "ok"),
        Number(record.httpStatus) || 0,
        String(record.error || "").slice(0, 240),
        Math.round(Number(record.startedAt) || Date.now()),
        Math.round(Number(record.endedAt) || Date.now()),
        Math.max(0, Math.round(Number(record.durationMs) || 0)),
        record.ttftMs == null ? null : Math.max(0, Math.round(Number(record.ttftMs))),
        record.prefillMs == null ? null : Math.max(0, Math.round(Number(record.prefillMs))),
        record.genMs == null ? null : Math.max(0, Math.round(Number(record.genMs))),
        Math.max(0, Math.round(Number(record.tokensIn) || 0)),
        Math.max(0, Math.round(Number(record.tokensOut) || 0)),
        Math.max(0, Math.round(Number(record.tokensCached) || 0)),
        Math.max(0, Math.round(Number(record.tokensReasoning) || 0)),
        record.tokSGen == null || !Number.isFinite(Number(record.tokSGen)) ? null : Number(record.tokSGen),
        record.tokSPrefill == null || !Number.isFinite(Number(record.tokSPrefill)) ? null : Number(record.tokSPrefill),
        String(record.tokSSource || "none"),
        record.costUsd == null || !Number.isFinite(Number(record.costUsd)) ? null : Number(record.costUsd),
        record.meta ? JSON.stringify(record.meta) : null,
      );
      if (record.agentId && Math.random() < 0.01) this.pruneLlmCalls(record.agentId);
      return record;
    } catch {
      return null;
    }
  }

  pruneLlmCalls(agentId, { maxRows = 20000, maxAgeDays = 90 } = {}) {
    try {
      const cutoff = Date.now() - maxAgeDays * 86400000;
      this.stmt("DELETE FROM llm_calls WHERE agent_id = ? AND started_at < ?").run(String(agentId), cutoff);
      this.stmt("DELETE FROM llm_calls WHERE agent_id = ? AND id NOT IN (SELECT id FROM llm_calls WHERE agent_id = ? ORDER BY started_at DESC LIMIT ?)").run(String(agentId), String(agentId), maxRows);
    } catch {}
  }

  llmCallsForAgent(agentId, { sinceMs = 0, role = null, limit = 5000 } = {}) {
    const cap = Math.min(20000, Math.max(1, Number(limit) || 5000));
    const where = ["agent_id = ?"];
    const params = [String(agentId)];
    if (sinceMs > 0) { where.push("started_at >= ?"); params.push(Math.round(sinceMs)); }
    if (role === "agent" || role === "control") { where.push("role = ?"); params.push(role); }
    params.push(cap);
    const rows = this.stmt(`SELECT * FROM llm_calls WHERE ${where.join(" AND ")} ORDER BY started_at DESC LIMIT ?`).all(...params);
    return rows.map(llmCallRow);
  }

  llmCallsForTrace(traceId) {
    return this.stmt("SELECT * FROM llm_calls WHERE trace_id = ? ORDER BY started_at ASC").all(String(traceId)).map(llmCallRow);
  }

  tracesForAnalytics(agentId, { sinceIso = "", limit = 2000 } = {}) {
    const cap = Math.min(5000, Math.max(1, Number(limit) || 2000));
    if (sinceIso) {
      return this.stmt("SELECT id, agent_id, kind, channel_id, model, started_at, ended_at, status, step_count, tools, '' AS output, error, tokens_in, tokens_out, goal, meter, turn_id, attempt_index, parent_trace_id, primary_model, is_fallback, fallback_reason FROM traces WHERE agent_id = ? AND started_at >= ? ORDER BY started_at DESC LIMIT ?")
        .all(String(agentId), sinceIso, cap).map((row) => traceRow(row, false));
    }
    return this.stmt("SELECT id, agent_id, kind, channel_id, model, started_at, ended_at, status, step_count, tools, '' AS output, error, tokens_in, tokens_out, goal, meter, turn_id, attempt_index, parent_trace_id, primary_model, is_fallback, fallback_reason FROM traces WHERE agent_id = ? ORDER BY started_at DESC LIMIT ?")
      .all(String(agentId), cap).map((row) => traceRow(row, false));
  }
}
