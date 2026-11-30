import { randomBytes } from "node:crypto";

export const PAGE_ACTIONS = ["tabs", "open", "read", "snapshot", "click", "type", "key", "scroll", "back", "reload", "eval", "close"];
const WAIT_MS = { open: 45000, read: 20000, snapshot: 30000, eval: 20000 };

/**
 * The pages beside the panel in the Cora app on the person's Mac, driven by an agent:
 * a command goes down the app's event stream, the app does it on the page (with the
 * agent's cursor over it) and posts the result back. Only an app that said it can
 * (X-Cora-Pages) receives them, and only the most recent one of that person.
 */
export class AppPages {
  constructor({ log = () => {}, timeoutMs = 0 } = {}) {
    this.log = log;
    this.timeoutMs = timeoutMs;
    this.streams = new Set();
    this.pending = new Map();
  }

  attach(stream) {
    stream.connectedAt = Date.now();
    this.streams.add(stream);
    return () => this.streams.delete(stream);
  }

  /** The app that takes commands for this person: the last one to connect. */
  streamFor(userId) {
    return [...this.streams].filter((stream) => stream.user?.id === userId && !stream.res.writableEnded).sort((a, b) => b.connectedAt - a.connectedAt)[0] || null;
  }

  available(userId) {
    return Boolean(this.streamFor(userId));
  }

  /** Sends one command and waits for what the app answers. */
  command(userId, { agent, action, args = {} }) {
    if (!PAGE_ACTIONS.includes(action)) return Promise.reject(new Error(`unknown action ${action}: use one of ${PAGE_ACTIONS.join(", ")}`));
    const stream = this.streamFor(userId);
    if (!stream) return Promise.reject(new Error("no Cora app is open on the person's Mac with the pages beside the panel: ask them to open the Cora app"));
    const id = `pc_${randomBytes(8).toString("hex")}`;
    const wait = this.timeoutMs || WAIT_MS[action] || 15000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`the Cora app did not answer within ${Math.round(wait / 1000)} s`));
      }, wait);
      timer.unref?.();
      this.pending.set(id, { deviceId: stream.deviceId, userId, resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
      const event = { type: "page-command", id, action, args, agent: { id: agent.id, name: agent.name || "", color: agent.color || "#e8a33d" } };
      stream.res.write(`data: ${JSON.stringify(event)}\n\n`);
    });
  }

  /** What the app answered: only the device the command went to may answer it. */
  answer(id, deviceId, body) {
    const waiting = this.pending.get(id);
    if (!waiting || waiting.deviceId !== deviceId) return false;
    this.pending.delete(id);
    if (body?.error) waiting.reject(new Error(String(body.error).slice(0, 2000)));
    else waiting.resolve(body?.result ?? null);
    return true;
  }
}
