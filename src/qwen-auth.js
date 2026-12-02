import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import { join } from "node:path";

/**
 * A Qwen Code account signed in with a Qwen subscription (chat.qwen.ai Plus or Pro), kept the
 * way the official CLI keeps it in its home (QWEN_HOME): subscription_credentials.json with the
 * OAuth tokens, refreshed under the CLI's own lock (the proper-lockfile directory beside the
 * file), so Cora and the CLI never spend the same refresh token twice. Cora signs the account
 * in with the device flow the CLI uses and reads who it is; the runs themselves are the CLI's.
 */
export const QWEN_AUTH = { baseUrl: "https://auth.qwen.ai", clientId: "qwen-code-cli" };
const SCOPE = "model:invoke profile:read";
const FILE = "subscription_credentials.json";
const LOCK_STALE_MS = 60000;
const LOCK_WAIT_MS = 60000;
const sleep = (ms, signal) => new Promise((done, fail) => {
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); fail(signal.reason || new Error("aborted")); }, { once: true });
});

export class QwenAuthError extends Error {
  constructor(message) { super(message); this.code = "QWEN_AUTH"; }
}

function readCredentials(home) {
  try {
    const data = JSON.parse(readFileSync(join(home, FILE), "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch { return null; }
}

/** The CLI ignores a file signed in elsewhere: the same service and client are what make it ours. */
const ours = (data) => data?.baseUrl === QWEN_AUTH.baseUrl && data?.clientId === QWEN_AUTH.clientId;

function writeJson(path, value) {
  const temporary = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  const data = Buffer.from(JSON.stringify(value));
  const fd = openSync(temporary, "w", 0o600);
  try {
    let written = 0;
    while (written < data.length) written += writeSync(fd, data, written, data.length - written);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { chmodSync(temporary, 0o600); renameSync(temporary, path); }
  catch (error) { try { unlinkSync(temporary); } catch {} throw error; }
}

/** The CLI's lock on the credentials: a directory beside them, refreshed while held, taken over once stale. */
async function lock(home) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = join(home, `${FILE}.lock`);
  const started = Date.now();
  for (;;) {
    try {
      mkdirSync(path);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let age = 0;
      try { age = Date.now() - statSync(path).mtimeMs; } catch { continue; }
      if (age > LOCK_STALE_MS) { try { rmdirSync(path); } catch {} continue; }
      if (Date.now() - started > LOCK_WAIT_MS) throw new Error("Qwen: credentials lock busy");
      await sleep(250);
    }
  }
  const keep = setInterval(() => { try { const now = new Date(); utimesSync(path, now, now); } catch {} }, LOCK_STALE_MS / 4);
  keep.unref?.();
  return () => { clearInterval(keep); try { rmdirSync(path); } catch {} };
}

async function oauth(path, { form, token, fetchImpl = fetch, signal } = {}) {
  // The service's firewall turns away requests that carry no client of its own; Node's fetch passes.
  const response = await fetchImpl(`${QWEN_AUTH.baseUrl}/api/oauth/${path}`, {
    method: form ? "POST" : "GET",
    headers: { Accept: "application/json", ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data: data && typeof data === "object" ? data : {} };
}

/** A device code to confirm on chat.qwen.ai, as `qwen` asks for one in /auth. */
export async function qwenDevice({ fetchImpl = fetch } = {}) {
  const { status, data } = await oauth("device/code", { form: { client_id: QWEN_AUTH.clientId, scope: SCOPE }, fetchImpl });
  if (status !== 200 || typeof data.device_code !== "string" || typeof data.user_code !== "string" || typeof data.verification_uri_complete !== "string") {
    throw new Error(`Qwen: no device code (HTTP ${status})`);
  }
  return { ...data, interval: Number(data.interval) > 0 ? Number(data.interval) : 5, expiresAt: Date.now() + (Number(data.expires_in) > 0 ? Number(data.expires_in) : 600) * 1000 };
}

/**
 * The page a subscription's code is confirmed on, as the CLI opens it: chat.qwen.ai/authorize with
 * the code and the CLI's own entry. The service's generic verification_uri_complete (/device) only
 * opens the chat.
 */
export function qwenAuthorizeUrl(userCode) {
  const url = new URL("/authorize", "https://chat.qwen.ai");
  url.searchParams.set("user_code", userCode);
  url.searchParams.set("client", "cli");
  url.searchParams.set("entry", "qwen_code");
  url.searchParams.set("paywallScene", "cli");
  return url.toString();
}

/** The tokens, once the owner has confirmed the code; slow_down widens the wait as the service asks. */
export async function qwenPoll(device, { fetchImpl = fetch, signal } = {}) {
  let interval = device.interval * 1000;
  for (;;) {
    if (Date.now() >= device.expiresAt) throw new QwenAuthError("Qwen: the code expired");
    await sleep(Math.min(interval, Math.max(0, device.expiresAt - Date.now())), signal);
    const { status, data } = await oauth("token", { form: { grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: QWEN_AUTH.clientId, device_code: device.device_code }, fetchImpl, signal });
    if (status === 200 && data.access_token && data.refresh_token && Number(data.expires_in) > 0) return data;
    if (data.error === "authorization_pending") continue;
    if (data.error === "slow_down") { interval += 5000; continue; }
    throw new QwenAuthError(`Qwen: ${data.error || `HTTP ${status}`}`);
  }
}

/** The login, written as the CLI writes its own, and the CLI told to use it. */
export async function qwenSaveLogin(home, tokens) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const release = await lock(home);
  try {
    writeJson(join(home, FILE), {
      revision: randomUUID(), baseUrl: QWEN_AUTH.baseUrl, clientId: QWEN_AUTH.clientId,
      tokens: {
        access_token: tokens.access_token, refresh_token: tokens.refresh_token, token_type: "Bearer",
        scope: String(tokens.scope || SCOPE), expires_in: Number(tokens.expires_in), expiresAt: Date.now() + Number(tokens.expires_in) * 1000,
      },
    });
  } finally { release(); }
  const path = join(home, "settings.json");
  let settings = {};
  try { settings = JSON.parse(readFileSync(path, "utf8")) || {}; } catch {}
  settings.security = { ...(settings.security || {}), auth: { ...(settings.security?.auth || {}), selectedType: "qwen-subscription" } };
  writeJson(path, settings);
}

/** Whether a home holds the subscription login, without touching the network. */
export function qwenSignedIn(home) {
  const data = readCredentials(home);
  return Boolean(ours(data) && data.tokens?.access_token && data.tokens?.refresh_token);
}

/**
 * A token good for at least `minSeconds` more, refreshed when needed under the CLI's lock.
 * A refresh token the service no longer takes is dropped as the CLI drops it: signed out.
 */
export async function qwenAccessToken(home, { minSeconds = 120, fetchImpl = fetch } = {}) {
  const fresh = (data) => data?.tokens?.access_token && Number(data.tokens.expiresAt) - Date.now() > minSeconds * 1000;
  const first = readCredentials(home);
  if (!qwenSignedIn(home)) throw new QwenAuthError("Qwen: not signed in");
  if (fresh(first)) return first.tokens.access_token;
  const release = await lock(home);
  try {
    const current = readCredentials(home);
    if (!ours(current) || !current.tokens?.refresh_token) throw new QwenAuthError("Qwen: not signed in");
    if (fresh(current)) return current.tokens.access_token;
    let answer;
    try {
      answer = await oauth("token", { form: { grant_type: "refresh_token", client_id: QWEN_AUTH.clientId, refresh_token: current.tokens.refresh_token }, fetchImpl });
    } catch {
      if (Number(current.tokens.expiresAt) > Date.now() + 30000) return current.tokens.access_token;
      throw new Error("Qwen: refresh failed, network unavailable");
    }
    const { status, data } = answer;
    if (status === 200 && data.access_token && data.refresh_token && Number(data.expires_in) > 0) {
      current.tokens = { ...current.tokens, ...data, token_type: "Bearer", scope: String(data.scope || current.tokens.scope || SCOPE), expiresAt: Date.now() + Number(data.expires_in) * 1000 };
      writeJson(join(home, FILE), current);
      return data.access_token;
    }
    if (data.error === "invalid_grant" || status === 401) {
      delete current.tokens;
      writeJson(join(home, FILE), current);
      throw new QwenAuthError("Qwen: login expired, please sign in again");
    }
    if (Number(current.tokens.expiresAt) > Date.now() + 30000) return current.tokens.access_token;
    throw new Error(`Qwen: refresh failed (HTTP ${status})`);
  } finally { release(); }
}

/** Who the account is: its address and the plan it is a member of. */
export async function qwenAccount(home, { fetchImpl = fetch } = {}) {
  if (!qwenSignedIn(home)) return null;
  const token = await qwenAccessToken(home, { minSeconds: 60, fetchImpl });
  const { status, data } = await oauth("userinfo", { token, fetchImpl });
  if (status === 401 || status === 403) throw new QwenAuthError("Qwen: not authenticated");
  if (status !== 200) throw new Error(`Qwen: HTTP ${status}`);
  const email = typeof data.email === "string" && /@/.test(data.email) ? data.email : "";
  return { email: email.slice(0, 254), plan: String(data.member_type || "").slice(0, 80) };
}
