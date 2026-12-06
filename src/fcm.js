import { createPrivateKey, sign } from "node:crypto";

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const DEFAULT_TOKEN_URL = "https://oauth2.googleapis.com/token";
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const b64url = (value) => Buffer.from(value).toString("base64url");

function parseServiceAccount(input) {
  const data = typeof input === "string" ? JSON.parse(input) : input;
  if (!data || typeof data !== "object") throw new Error("FCM service account must be a JSON object");
  const projectId = String(data.project_id || "").trim();
  const clientEmail = String(data.client_email || "").trim();
  const privateKey = String(data.private_key || "").trim();
  if (!projectId || !clientEmail || !privateKey) throw new Error("FCM service account needs project_id, client_email and private_key");
  return {
    projectId,
    clientEmail,
    key: createPrivateKey(privateKey),
    tokenUrl: String(data.token_uri || DEFAULT_TOKEN_URL).trim() || DEFAULT_TOKEN_URL,
  };
}

function stringifyData(data, tag) {
  const out = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (value === undefined || value === null) continue;
    out[String(key)] = typeof value === "string" ? value : JSON.stringify(value);
  }
  if (tag && !out.tag) out.tag = String(tag).slice(0, 64);
  return out;
}

function parseErrorReason(status, text) {
  let parsed = null;
  try { parsed = JSON.parse(text || "{}"); } catch {}
  const error = parsed?.error;
  if (!error || typeof error !== "object") return "";
  const details = Array.isArray(error.details) ? error.details : [];
  for (const detail of details) {
    if (typeof detail?.errorCode === "string" && detail.errorCode) return detail.errorCode;
  }
  const code = typeof error.status === "string" ? error.status : "";
  const message = typeof error.message === "string" ? error.message : "";
  if (status === 400 && code === "INVALID_ARGUMENT" && /registration token/i.test(message)) return "INVALID_TOKEN";
  return code || message;
}

/**
 * Firebase Cloud Messaging HTTP v1 with a GCP service account JSON: signs an RS256 OAuth2 assertion,
 * caches the bearer token until 5 minutes before expiry, and posts high-priority Android notifications.
 */
export class Fcm {
  constructor({ serviceAccount, timeoutMs = 15000, endpoint = "", tokenUrl = "" }) {
    const parsed = parseServiceAccount(serviceAccount);
    this.projectId = parsed.projectId;
    this.clientEmail = parsed.clientEmail;
    this.key = parsed.key;
    this.tokenUrl = tokenUrl || parsed.tokenUrl;
    this.endpoint = endpoint || `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/messages:send`;
    this.timeoutMs = timeoutMs;
    this.token = null;
    this.pendingToken = null;
  }

  jwt(now = Date.now()) {
    const iat = Math.floor(now / 1000);
    const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iss: this.clientEmail, scope: SCOPE, aud: this.tokenUrl, iat, exp: iat + 3600 }))}`;
    const signature = sign("RSA-SHA256", Buffer.from(unsigned), this.key);
    return `${unsigned}.${b64url(signature)}`;
  }

  async accessToken(now = Date.now()) {
    if (this.token && now < this.token.expiresAt - REFRESH_MARGIN_MS) return this.token.value;
    if (this.pendingToken) return this.pendingToken;
    this.pendingToken = (async () => {
      const body = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: this.jwt(now),
      });
      const response = await fetch(this.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`OAuth token error ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
      const json = JSON.parse(text || "{}");
      if (!json.access_token) throw new Error("OAuth response missing access_token");
      const expiresIn = Math.max(60, Number(json.expires_in) || 3600);
      this.token = { value: String(json.access_token), expiresAt: Date.now() + expiresIn * 1000 };
      return this.token.value;
    })();
    try { return await this.pendingToken; }
    finally { this.pendingToken = null; }
  }

  async post(payload, bearer) {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    return { status: response.status, reason: response.ok ? "" : parseErrorReason(response.status, text) };
  }

  /** Sends one alert to an Android device token; returns HTTP status and FCM error code if any. */
  async send(deviceToken, { title, body = "", tag = "", data = {} }) {
    const cleanTag = tag ? String(tag).slice(0, 64) : "";
    const payload = {
      message: {
        token: String(deviceToken),
        notification: { title: String(title).slice(0, 80), body: String(body).slice(0, 400) },
        data: stringifyData(data, cleanTag),
        android: {
          priority: "HIGH",
          ...(cleanTag ? { collapse_key: cleanTag } : {}),
          notification: {
            channel_id: "cora_alerts",
            ...(cleanTag ? { tag: cleanTag } : {}),
            sound: "default",
          },
        },
      },
    };
    try {
      let bearer = await this.accessToken();
      let result = await this.post(payload, bearer);
      if (result.status === 401) {
        this.token = null;
        bearer = await this.accessToken();
        result = await this.post(payload, bearer);
      }
      return result;
    } catch (error) {
      return { status: 0, reason: error.message };
    }
  }

  close() {
    this.token = null;
    this.pendingToken = null;
  }
}

/** Whether FCM says the registration token will never work again. */
export const goneFcmToken = ({ status, reason }) => status === 404 || ["UNREGISTERED", "SENDER_ID_MISMATCH", "INVALID_TOKEN"].includes(reason);
