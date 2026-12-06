import { L } from "./prompt-lang.js";
import { randomBytes } from "node:crypto";

export const PAGE_ACTIONS = ["tabs", "open", "read", "snapshot", "click", "type", "key", "scroll", "back", "reload", "eval", "close"];
const WAIT_MS = { open: 45000, read: 20000, snapshot: 30000, eval: 20000 };

/**
 * The pages beside the panel in the Cora app on the person's computer, driven by an agent:
 * a command goes down the app's event stream, the app does it on the page (with the
 * agent's cursor over it) and posts the result back. Only an app that said it can
 * (X-Cora-Pages) receives them, and only the most recent one of that person.
 */
export class AppPages {
  constructor({ log = () => {}, timeoutMs = 0, local = false, boxPorts = null } = {}) {
    this.log = log;
    this.timeoutMs = timeoutMs;
    // A space on this computer, where the app runs too: an agent's desktop ports can open there.
    this.local = local;
    this.boxPorts = boxPorts;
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
    if (!stream) return Promise.reject(new Error("no Cora app is open on the person's computer with the pages beside the panel: ask them to open the Cora app"));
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

  /** What the app says it shows beside the panel: its tabs, and whether its window is on screen. */
  report(deviceId, userId, state) {
    const streams = [...this.streams].filter((stream) => stream.deviceId === deviceId && stream.user?.id === userId);
    if (!streams.length) return false;
    const tabs = (Array.isArray(state?.tabs) ? state.tabs : []).slice(0, 40).map((tab, index) => ({ tab: index + 1, title: String(tab?.title || "").slice(0, 200), url: String(tab?.url || "").slice(0, 500), shown: Boolean(tab?.shown) }));
    for (const stream of streams) stream.pages = { tabs, window: Boolean(state?.window), at: Date.now() };
    return true;
  }

  /** For the agent: whether the browser beside the panel is open, and what it shows. */
  describe(userId, { agent = null, nameOf = () => "" } = {}) {
    const stream = this.streamFor(userId);
    if (!stream) return L`Adesso è chiuso: l'app Cora non è aperta sul computer di questa persona, quindi app_browser non può fare nulla finché non la apre.`;
    const tabs = stream.pages?.tabs || [];
    if (!tabs.length) return L`Adesso è chiuso: l'app Cora è aperta, ma accanto al pannello non c'è nessuna scheda. app_browser con open ne apre una e gliela mostra.`;
    const whose = (url) => {
      const id = /\/box\/(ag_[a-z0-9]+)\//.exec(url)?.[1];
      if (!id) return "";
      return id === agent?.id ? L` — è il TUO desktop, come lo vede lui` : L` — è il desktop di ${nameOf(id) || L`un agente`}`;
    };
    const lines = tabs.map((tab) => `${tab.tab}. ${tab.title || L`(senza titolo)`} · ${tab.url || L`vuota`}${tab.shown ? L` (in vista)` : ""}${whose(tab.url)}`);
    const hidden = stream.pages.window ? "" : L` (la finestra di Cora è nascosta: si riapre alla tua prima azione)`;
    return `${tabs.length === 1 ? L`Adesso è aperto${hidden}, con una scheda:` : L`Adesso è aperto${hidden}, con ${tabs.length} schede:`}\n${lines.join("\n")}`;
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

/** Whose app takes an agent's commands: the person asking in the panel, or the space owner when they write from a chat. */
export function pagesUser(store, requester) {
  return store.panelUser?.(requester?.id) || store.panelUsers?.().find((user) => user.role === "owner" && !user.blocked) || null;
}

/** An address on the loopback (an agent's own 127.0.0.1:<port>), split into its port and the rest. */
export function loopbackAddress(text) {
  const raw = String(text || "").trim();
  let url;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`); } catch { return null; }
  if (!["http:", "https:"].includes(url.protocol)) return null;
  if (!["127.0.0.1", "localhost", "0.0.0.0", "[::1]"].includes(url.hostname.toLowerCase())) return null;
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return { port, path: `${url.pathname}${url.search}${url.hash}`, host: `${url.hostname}:${port}` };
}

/** The section of the system prompt that tells the agent what the person has open beside the panel. */
export function pagesPrompt({ appPages, store, requester, agent }) {
  const user = pagesUser(store, requester);
  if (!appPages || !user) return "";
  const state = appPages.describe(user.id, { agent, nameOf: (id) => store.agent?.(id)?.name || "" });
  return [
    L`## Il browser accanto al pannello
È il browser dell'app Cora sul computer di ${user.name || L`chi ti scrive`}, accanto al pannello: lo guarda lui, sul suo schermo. Non è il tuo desktop e non è la tua Chromium. Quando ti chiede di aprire, mostrare, guardare o cliccare qualcosa «nel browser accanto», «nell'app», «qui», «da me» o «fammi vedere», usa app_browser e lavora lì: lui vede il tuo cursore muoversi. Usa il tuo computer solo per il lavoro che resta sul tuo desktop.
Un indirizzo 127.0.0.1 o localhost del tuo desktop (un sito che hai avviato tu) aprilo con app_browser così com'è: Cora lo porta dal tuo desktop alla sua app.`,
    state,
    L`Questo è lo stato all'inizio del turno: app_browser con action tabs ti dice quello di adesso.`,
  ].join("\n");
}
