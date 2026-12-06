import { createECDH, createHash, createCipheriv, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";
import { goneToken } from "./apns.js";
import { goneFcmToken } from "./fcm.js";
import { isWebRoom, roomAgentId } from "./rooms.js";

const RECORD_SIZE = 4096;
const AGENT_GAP_MS = 60 * 1000;
const AGENT_DAILY = 20;

const b64url = (value) => Buffer.from(value).toString("base64url");

/**
 * The VAPID key pair, derived from one secret kept in hush (CORA_VAPID_KEY):
 * the same secret always gives the same key, so subscriptions survive restarts.
 */
export function vapidKeys(secret) {
  let seed = createHash("sha256").update(`cora-vapid:${secret}`).digest();
  for (;;) {
    try {
      const ecdh = createECDH("prime256v1");
      ecdh.setPrivateKey(seed);
      const publicKey = ecdh.getPublicKey();
      const privateKey = createPrivateKey({
        format: "jwk",
        key: { kty: "EC", crv: "P-256", d: b64url(seed), x: b64url(publicKey.subarray(1, 33)), y: b64url(publicKey.subarray(33, 65)) },
      });
      return { publicKey: b64url(publicKey), privateKey };
    } catch {
      seed = createHash("sha256").update(seed).digest();
    }
  }
}

/** RFC 8291 payload encryption (aes128gcm) for one subscription. */
export function encryptPayload(payload, { p256dh, auth }) {
  const receiver = Buffer.from(p256dh, "base64url");
  const authSecret = Buffer.from(auth, "base64url");
  const ecdh = createECDH("prime256v1");
  const sender = ecdh.generateKeys();
  const shared = ecdh.computeSecret(receiver);
  const salt = randomBytes(16);
  const ikm = Buffer.from(hkdfSync("sha256", shared, authSecret, Buffer.concat([Buffer.from("WebPush: info\0"), receiver, sender]), 32));
  const key = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(sender.length, 20);
  return Buffer.concat([header, sender, body]);
}

function vapidHeader(endpoint, keys, subject) {
  const url = new URL(endpoint);
  const unsigned = `${b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }))}.${b64url(JSON.stringify({ aud: `${url.protocol}//${url.host}`, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }))}`;
  const signature = sign("sha256", Buffer.from(unsigned), { key: keys.privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${unsigned}.${b64url(signature)}, k=${keys.publicKey}`;
}

/** Notifications to the owner's devices that installed the panel and allowed them. */
const hashParts = (url) => String(url || "").split("#")[1]?.replace(/^\//, "").split("/").map((part) => { try { return decodeURIComponent(part); } catch { return part; } }) || [];

/** What a tapped notice opens in the iOS app: the plan, conversation or agent its panel link names, the space it comes from and that link whole. */
export function noticeTarget(url = "/", data = {}, origin = "") {
  const target = { ...data, url };
  const [page, first, second] = hashParts(url);
  if (!target.channelId && page === "thread" && first) target.channelId = first === "t" ? second || "" : first;
  if (!target.agentId && page === "agent" && first) target.agentId = first;
  if (target.channelId && isWebRoom(target.channelId)) {
    if (!target.agentId && roomAgentId(target.channelId)) target.agentId = roomAgentId(target.channelId);
    delete target.channelId;
  }
  for (const key of ["planId", "channelId", "agentId"]) if (!target[key]) delete target[key];
  target.kind ||= target.planId ? "plan" : target.channelId ? "thread" : target.agentId ? "agent" : "panel";
  try {
    const base = new URL(origin);
    // Without PUBLIC_URL the VAPID subject falls back to the project page, which is no space.
    if (/^https?:$/.test(base.protocol) && base.hostname !== "github.com") { target.space = base.origin; target.link = new URL(url || "/", base.origin).href; }
  } catch {}
  return target;
}

export class Push {
  constructor({ store, secret = "", subject = "https://github.com/digitaloracles/cora", log, apns = null, fcm = null }) {
    this.store = store;
    this.keys = secret ? vapidKeys(secret) : null;
    /** Mobile app devices through APNs (iOS) and FCM (Android): set when credentials are configured; the web wires paired devices. */
    this.apns = apns;
    this.fcm = fcm;
    this.appTargets = () => [];
    this.dropAppToken = () => {};
    /** Reads the APNs / FCM credentials again (from the vault, when they change there); at most once a minute. */
    this.loadApns = null;
    this.apnsCheckedAt = 0;
    this.loadFcm = null;
    this.fcmCheckedAt = 0;
    this.subject = subject;
    this.log = log;
    this.sentByAgent = new Map();
  }

  get enabled() {
    const now = Date.now();
    if (this.loadApns && now - this.apnsCheckedAt > 60000) { this.apnsCheckedAt = now; try { this.loadApns(); } catch {} }
    if (this.loadFcm && now - this.fcmCheckedAt > 60000) { this.fcmCheckedAt = now; try { this.loadFcm(); } catch {} }
    return Boolean(this.keys || this.apns || this.fcm);
  }

  providerEnabled(provider = "apns") {
    void this.enabled;
    return provider === "fcm" ? Boolean(this.fcm) : Boolean(this.apns);
  }

  targets(userId = "") {
    return this.appTargets().filter((target) => {
      if (userId && target.userId !== userId) return false;
      const provider = target.provider || "apns";
      return provider === "fcm" ? Boolean(this.fcm) : Boolean(this.apns);
    });
  }

  status(userId = "") {
    return { enabled: Boolean(this.keys), publicKey: this.keys?.publicKey || "", devices: this.store.pushSubscriptions().filter((subscription) => !userId || subscription.userId === userId).length, apps: this.targets(userId).length };
  }

  /** Send to every device; subscriptions the push service has dropped are removed. */
  async notify({ title, body = "", url = "/", tag = "", userId = "", data = {} }) {
    const apps = this.sendApps({ title, body, url, tag, userId, data });
    if (!this.keys) return { sent: await apps };
    const payload = JSON.stringify({ title: String(title).slice(0, 80), body: String(body).slice(0, 400), url, tag });
    let sent = 0;
    await Promise.all(this.store.pushSubscriptions().filter((subscription) => !userId || subscription.userId === userId).map(async (subscription) => {
      try {
        const response = await fetch(subscription.endpoint, {
          method: "POST",
          headers: {
            TTL: "86400",
            Urgency: "normal",
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            Authorization: vapidHeader(subscription.endpoint, this.keys, this.subject),
          },
          body: encryptPayload(payload, subscription.keys),
          signal: AbortSignal.timeout(15000),
        });
        if (response.status === 404 || response.status === 410) this.store.removePushSubscription(subscription.endpoint);
        else if (response.ok) sent += 1;
        else this.log?.({ type: "warning", text: `notifica: il servizio push risponde ${response.status}` });
      } catch (error) {
        this.log?.({ type: "warning", text: `notifica: ${error.message}` });
      }
    }));
    return { sent: sent + await apps };
  }

  /** The same notice to the mobile apps' devices (APNs for iOS, FCM for Android); a dropped token is forgotten, the device stays paired. */
  async sendApps({ title, body, url, tag, userId, data }) {
    if (!this.enabled) return 0;
    const targets = this.targets(userId);
    if (!targets.length) return 0;
    const noticeData = noticeTarget(url, data, this.subject);
    const results = await Promise.all(targets.map(async (target) => {
      const provider = target.provider || "apns";
      if (provider === "fcm") {
        const result = await this.fcm.send(target.token, { title, body, tag, data: noticeData }).catch((error) => ({ status: 0, reason: error.message }));
        if (goneFcmToken(result)) this.dropAppToken(target.token, "fcm");
        else if (result.status !== 200) this.log?.({ type: "warning", text: `notifica Android: FCM risponde ${result.status || "senza risposta"}${result.reason ? ` (${result.reason})` : ""}` });
        return result.status === 200 ? 1 : 0;
      }
      const result = await this.apns.send(target.token, { title, body, tag, data: noticeData }, { environment: target.environment }).catch((error) => ({ status: 0, reason: error.message }));
      if (goneToken(result)) this.dropAppToken(target.token, "apns");
      else if (result.status !== 200) this.log?.({ type: "warning", text: `notifica iOS: APNs risponde ${result.status || "senza risposta"}${result.reason ? ` (${result.reason})` : ""}` });
      return result.status === 200 ? 1 : 0;
    }));
    return results.reduce((sum, value) => sum + value, 0);
  }

  /** An agent asking to notify the owner: at most one a minute and twenty a day each. */
  async fromAgent(agent, { title, message, url, channelId = "" }) {
    if (!this.enabled) return { error: "notifications are not set up" };
    if (!this.store.pushSubscriptions().length && !this.targets().length) return { error: "the owner has not turned notifications on in the panel" };
    const now = Date.now();
    const recent = (this.sentByAgent.get(agent.id) || []).filter((at) => now - at < 24 * 3600 * 1000);
    if (recent.length && now - recent[recent.length - 1] < AGENT_GAP_MS) return { error: "you sent a notification less than a minute ago" };
    if (recent.length >= AGENT_DAILY) return { error: "daily notification limit reached" };
    recent.push(now);
    this.sentByAgent.set(agent.id, recent);
    const result = await this.notify({ userId: this.ownerForAgent?.(agent) || "", title: title ? `${agent.name}: ${title}` : agent.name, body: message, url: url || (channelId && !isWebRoom(channelId) ? `/#/thread/t/${encodeURIComponent(channelId)}` : `/#/agent/${agent.id}/chat`), tag: `agent-${agent.id}-${now}` });
    return result.sent ? { sent: result.sent } : { error: "no device accepted the notification" };
  }
}
