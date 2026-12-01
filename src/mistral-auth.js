import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { mistralEfforts } from "./reasoning.js";

/**
 * A Mistral Vibe account is a Mistral API key, kept where and as the CLI keeps it when no
 * keyring is used: `MISTRAL_API_KEY='…'` in `$VIBE_HOME/.env` (0600). It comes from the browser
 * sign-in Vibe itself runs (console.mistral.ai creates a key for the account's plan once the
 * owner confirms) or is pasted. Who the key belongs to and its plan come from /api/vibe/whoami,
 * the plan's budget from /v1/billing/budget, and the models Vibe offers with each one's thinking
 * levels from /v1/model-catalog, the catalog the CLI reads.
 */
export const MISTRAL = { console: "https://console.mistral.ai", api: "https://api.mistral.ai" };
const ENV_FILE = ".env";
const KEY_VAR = "MISTRAL_API_KEY";
const KEY_SHAPE = /^[A-Za-z0-9._-]{16,256}$/;
const sleep = (ms, signal) => new Promise((done, fail) => {
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); fail(signal.reason || new Error("aborted")); }, { once: true });
});

export class MistralAuthError extends Error {
  constructor(message) { super(message); this.code = "MISTRAL_AUTH"; }
}

/** A key as a person may paste it: trimmed, and refused when it cannot be one. */
export function mistralKeyShape(value) {
  const key = String(value || "").trim();
  return KEY_SHAPE.test(key) ? key : "";
}

/** One value of a dotenv line, as python-dotenv reads it: quoted or bare, a bare value up to a comment. */
function dotenvValue(raw) {
  const value = raw.trim();
  const quoted = /^(['"])(.*)\1$/.exec(value);
  if (quoted) return quoted[1] === '"' ? quoted[2].replace(/\\(["\\])/g, "$1") : quoted[2];
  return value.replace(/\s+#.*$/, "");
}

/** The key a Vibe home holds, or "". */
export function mistralKey(home) {
  let text = "";
  try { text = readFileSync(join(home, ENV_FILE), "utf8"); } catch { return ""; }
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (match?.[1] === KEY_VAR) return mistralKeyShape(dotenvValue(match[2]));
  }
  return "";
}

/** The .env written whole and owner-only, with the key line replaced (or removed) and every other line kept. */
function writeEnv(home, key) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = join(home, ENV_FILE);
  let lines = [];
  try { lines = readFileSync(path, "utf8").split(/\r?\n/); } catch {}
  lines = lines.filter((line) => line.trim() && /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1] !== KEY_VAR);
  if (key) lines.push(`${KEY_VAR}='${key}'`);
  const data = Buffer.from(lines.length ? `${lines.join("\n")}\n` : "");
  const temporary = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  const fd = openSync(temporary, "w", 0o600);
  try {
    let written = 0;
    while (written < data.length) written += writeSync(fd, data, written, data.length - written);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { chmodSync(temporary, 0o600); renameSync(temporary, path); }
  catch (error) { try { unlinkSync(temporary); } catch {} throw error; }
}

export function mistralSaveKey(home, key) {
  const value = mistralKeyShape(key);
  if (!value) throw new MistralAuthError("Mistral: not an API key");
  writeEnv(home, value);
}

export function mistralForgetKey(home) {
  writeEnv(home, "");
}

async function call(url, { method = "GET", key = "", body, fetchImpl = fetch, signal } = {}) {
  const response = await fetchImpl(url, {
    method,
    headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}), ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data: data && typeof data === "object" ? data : {} };
}

const base64url = (buffer) => buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** An address on the console, under the path the sign-in may use; "" for anything else. */
function consoleUrl(value, under) {
  try {
    const url = new URL(String(value));
    const home = new URL(MISTRAL.console);
    if (url.origin !== home.origin || url.username || url.password) return "";
    if (under && !(url.pathname === under || url.pathname.startsWith(`${under}/`))) return "";
    return url.href;
  } catch { return ""; }
}

/**
 * A browser sign-in, as `vibe` starts one: the console gives the page the owner opens and the
 * address Cora asks until the owner has confirmed; the PKCE verifier stays here.
 */
export async function mistralSignIn({ fetchImpl = fetch, signal } = {}) {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const { status, data } = await call(`${MISTRAL.console}/api/vibe/sign-in`, { method: "POST", body: { code_challenge: challenge, code_challenge_method: "S256" }, fetchImpl, signal });
  const url = consoleUrl(data.sign_in_url, "");
  const pollUrl = consoleUrl(data.poll_url, "/api");
  const expiresAt = Date.parse(String(data.expires_at || ""));
  if (status !== 200 || typeof data.process_id !== "string" || !/^[\w-]{8,64}$/.test(data.process_id) || !url || !pollUrl || !Number.isFinite(expiresAt)) {
    throw new Error(`Mistral: sign-in not started (HTTP ${status})`);
  }
  return { processId: data.process_id, url, pollUrl, expiresAt, verifier };
}

/**
 * The key, once the owner has confirmed in the browser: the console is asked every few seconds
 * until it says completed, then the exchange token and the verifier become the account's key.
 */
export async function mistralSignInKey(attempt, { fetchImpl = fetch, signal, intervalMs = 3000 } = {}) {
  let failures = 0;
  let token = "";
  while (!token) {
    if (Date.now() >= attempt.expiresAt) throw new MistralAuthError("Mistral: the sign-in expired");
    await sleep(Math.min(intervalMs, Math.max(0, attempt.expiresAt - Date.now())), signal);
    let answer;
    try { answer = await call(attempt.pollUrl, { fetchImpl, signal }); }
    catch (error) {
      if (signal?.aborted) throw error;
      if (++failures >= 3) throw new Error("Mistral: sign-in status unavailable");
      continue;
    }
    const { status, data } = answer;
    if (status === 410) throw new MistralAuthError("Mistral: the sign-in expired");
    if (status !== 200) {
      if (++failures >= 3) throw new Error(`Mistral: sign-in status unavailable (HTTP ${status})`);
      continue;
    }
    failures = 0;
    if (data.status === "pending") continue;
    if (data.status === "completed" && typeof data.exchange_token === "string" && data.exchange_token) token = data.exchange_token;
    else if (data.status === "denied") throw new MistralAuthError("Mistral: the sign-in was denied");
    else if (data.status === "expired") throw new MistralAuthError("Mistral: the sign-in expired");
    else throw new MistralAuthError(`Mistral: ${String(data.message || data.status || "sign-in failed").slice(0, 200)}`);
  }
  const { status, data } = await call(`${MISTRAL.console}/api/vibe/sign-in/${encodeURIComponent(attempt.processId)}/exchange`, { method: "POST", body: { exchange_token: token, code_verifier: attempt.verifier }, fetchImpl, signal });
  if (status === 403 && JSON.stringify(data).includes("9004")) throw new MistralAuthError("Mistral: this workspace cannot be used for Mistral Vibe; sign in again and pick another workspace");
  const key = status === 200 ? mistralKeyShape(data.api_key) : "";
  if (!key) throw new MistralAuthError(`Mistral: no API key from the sign-in (HTTP ${status})`);
  return key;
}

/** Whether Mistral takes a key at all: its model list answers only to a key it knows. */
export async function mistralCheckKey(key, { fetchImpl = fetch } = {}) {
  const { status } = await call(`${MISTRAL.api}/v1/models`, { key, fetchImpl });
  if (status === 401 || status === 403) throw new MistralAuthError("Mistral non accetta questa chiave");
  if (status !== 200) throw new Error(`Mistral: HTTP ${status}`);
}

/** The names Vibe gives the plans of a Le Chat account. */
const CHAT_PLANS = { FREE: "Free", INDIVIDUAL: "Pro", EDU: "Student", TEAM: "Team", ENTERPRISE: "Enterprise" };

/** The plan a key bills against, as the panel shows it: Le Chat's plan for a Vibe key, the API's for a workspace key. */
export function mistralPlan(whoami) {
  const kind = String(whoami?.plan_type || "").toUpperCase();
  const name = String(whoami?.plan_name || "").toUpperCase();
  const pretty = (value) => value ? `${value[0]}${value.slice(1).toLowerCase()}` : "";
  if (kind === "CHAT") return `Le Chat ${CHAT_PLANS[name] || pretty(name) || ""}`.trim();
  if (kind === "API") return `API ${pretty(name)}`.trim();
  if (kind === "MISTRAL_CODE") return "Mistral Code";
  return pretty(name) || pretty(kind);
}

/** Who a home's key is: the plan it bills against (Mistral gives no address for a key). */
export async function mistralAccount(home, { fetchImpl = fetch } = {}) {
  const key = mistralKey(home);
  if (!key) return null;
  const { status, data } = await call(`${MISTRAL.console}/api/vibe/whoami`, { key, fetchImpl });
  if (status === 401) throw new MistralAuthError("Mistral: the key is not valid any more");
  if (status === 403) return { email: "", plan: "" };
  if (status !== 200) throw new Error(`Mistral: HTTP ${status}`);
  return { email: "", plan: mistralPlan(data).slice(0, 80) };
}

/**
 * How much of the plan's monthly budget is spent, as the console reports it: Le Chat's Vibe
 * budget for a Vibe key, the API budget for a workspace key.
 */
export async function mistralUsage(home, { kind = "", fetchImpl = fetch } = {}) {
  const key = mistralKey(home);
  if (!key) throw new MistralAuthError("Mistral: not signed in");
  const { status, data } = await call(`${MISTRAL.api}/v1/billing/budget`, { key, fetchImpl });
  if (status === 401) throw new MistralAuthError("Mistral: the key is not valid any more");
  if (status !== 200) throw Object.assign(new Error(`Mistral: HTTP ${status}`), { status });
  const budget = kind === "api" ? data.api_budget : data.vibe_budget || data.api_budget;
  const used = Number(budget?.usage_percentage);
  if (!budget || !(Number(budget.initial_budget) > 0) || !Number.isFinite(used)) return { normalized: true, windows: [] };
  const reset = Date.parse(String(budget.reset_at || ""));
  return { normalized: true, windows: [{ id: "budget", kind: "monthly", usedPercent: Math.max(0, Math.min(100, used)), resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null }] };
}

/**
 * The models Vibe offers a key, as the CLI builds its list from the same catalog: models that
 * call tools, served by Mistral, and not kept for a higher plan; each one with its thinking
 * levels ("none" is Vibe's "off") and the level Vibe starts it on, high when it has it.
 */
export function mistralCatalogModels(catalog) {
  const models = [];
  for (const entry of Array.isArray(catalog?.models) ? catalog.models : []) {
    const name = String(entry?.id || "");
    if (!/^[\w.:-]{1,100}$/.test(name) || models.some((model) => model.name === name)) continue;
    if (entry.requires != null || (entry.provider != null && entry.provider !== "mistral") || entry.capabilities?.function_calling !== true) continue;
    const reasoning = entry.parameters?.reasoning;
    // An image a Cora tool returns reaches the model as an image part of the tool's result: a model that sees, sees it.
    models.push({ name, label: String(entry.label || name).slice(0, 100), vision: entry.capabilities?.vision === true, ...(Array.isArray(reasoning) ? mistralEfforts(reasoning.map((level) => (level === "none" ? "off" : level))) : {}) });
  }
  return models;
}

export async function mistralModels(home, { fetchImpl = fetch } = {}) {
  const key = mistralKey(home);
  if (!key) return [];
  const { status, data } = await call(`${MISTRAL.api}/v1/model-catalog?surface=vibe-code`, { key, fetchImpl });
  if (status === 401) throw new MistralAuthError("Mistral: the key is not valid any more");
  if (status !== 200) throw new Error(`Mistral: HTTP ${status}`);
  return mistralCatalogModels(data);
}
