import { encryptedOnly, encryptedFolder } from "./encrypted-space.js";
import { privateRoom } from "./rooms.js";
import { createHash, randomBytes } from "node:crypto";

/** Track meetings and deliver transcripts per agent. Agents of the same owner use
 * one authenticated browser, with exclusive access to its audio during each call.
 */
export const MEET_LINK = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:[?#]\S*)?$/i;
const MEETING_LANGUAGES = ["it", "en", "es", "fr", "de", "pt"];
const ACTIVE = new Set(["starting", "waiting", "joined", "transcribing"]);
const FOLDER = /^meetings\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*){0,3}$/;
const AUDIO_LIMIT = 300 * 1024 * 1024;
const KEEP = 12;
// An invitation is read up to a day ahead; the agent goes in from a minute before the start until fifteen minutes after it.
const CALENDAR_AHEAD = 24 * 3600000, JOIN_EARLY = 60000, JOIN_LATE = 15 * 60000;
/** The Meet link of a calendar event, from its conference or its hangoutLink. */
export function eventMeetLink(event) {
  const entry = (event?.conferenceData?.entryPoints || []).find((item) => item.entryPointType === "video" && MEET_LINK.test(item.uri || ""));
  const link = entry?.uri || event?.hangoutLink || "";
  return MEET_LINK.test(link) ? link.split(/[?#]/)[0] : "";
}
export class MeetError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const WORDS = {
  it: {
    title: "Riunione Google Meet", when: "Quando", length: "Durata", people: "Partecipanti", link: "Link", written: "Trascritta da", unknown: "Persona",
    empty: "Nessuno ha parlato durante la registrazione.", minutes: "min",
    reasons: {
      "sign-in": "l'account Google non è collegato", "invalid-link": "il link non è una riunione Meet valida", refused: "Meet ha rifiutato l'ingresso", "not-admitted": "nessuno lo ha fatto entrare",
      "no-door": "la pagina della riunione non si è aperta", error: "il browser della riunione si è fermato", "nobody-came": "non è arrivato nessuno", stopped: "fermato su richiesta", alone: "sono usciti tutti",
      "call-over": "la riunione è finita", "too-long": "durata massima raggiunta", "page-lost": "la pagina della riunione si è chiusa", crashed: "il desktop ha interrotto la riunione",
    },
  },
  en: {
    title: "Google Meet call", when: "When", length: "Length", people: "Participants", link: "Link", written: "Transcribed by", unknown: "Speaker",
    empty: "Nobody spoke while it was recording.", minutes: "min",
    reasons: {
      "sign-in": "the Google account is not signed in", "invalid-link": "the link is not a valid Meet call", refused: "Meet refused the request to join", "not-admitted": "nobody let it in",
      "no-door": "the call page did not open", error: "the call browser stopped", "nobody-came": "nobody came", stopped: "stopped on request", alone: "everyone left",
      "call-over": "the call ended", "too-long": "maximum length reached", "page-lost": "the call page closed", crashed: "the desktop interrupted the call",
    },
  },
};
const words = (language) => WORDS[language] || WORDS.en;

/** Soniox's tokens as turns: one per stretch of the same voice, split again on a long pause. */
export function turnsFrom(tokens) {
  const turns = [];
  for (const token of tokens || []) {
    const text = String(token.text || "");
    if (!text) continue;
    const speaker = String(token.speaker ?? "");
    const start = Number(token.start_ms ?? 0) / 1000;
    const end = Number(token.end_ms ?? token.start_ms ?? 0) / 1000;
    const last = turns.at(-1);
    if (last && last.speaker === speaker && start - last.end < 20) {
      last.text += text;
      last.end = Math.max(last.end, end);
    } else turns.push({ speaker, start, end, text });
  }
  return turns.map((turn) => ({ ...turn, text: turn.text.replace(/\s+/g, " ").trim() })).filter((turn) => turn.text);
}

/**
 * Who each recorded voice is: the name Meet's captions showed most while that voice spoke.
 * A voice the captions never named is the only other participant when there is exactly one,
 * otherwise a numbered person.
 */
export function nameSpeakers(turns, captions = [], others = [], unknown = "Speaker") {
  const votes = new Map();
  for (const turn of turns) {
    for (const caption of captions) {
      if (caption.at < turn.start - 1 || caption.at > turn.end + 4) continue;
      const tally = votes.get(turn.speaker) || new Map();
      tally.set(caption.speaker, (tally.get(caption.speaker) || 0) + 1);
      votes.set(turn.speaker, tally);
    }
  }
  const names = new Map();
  let numbered = 0;
  for (const speaker of [...new Set(turns.map((turn) => turn.speaker))]) {
    const tally = votes.get(speaker);
    const voted = tally ? [...tally].sort((a, b) => b[1] - a[1])[0][0] : "";
    names.set(speaker, voted || (others.length === 1 ? others[0] : `${unknown} ${++numbered}`));
  }
  return names;
}

const clock = (seconds) => {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  return `${hours ? `${hours}:` : ""}${String(Math.floor((whole % 3600) / 60)).padStart(hours ? 2 : 1, "0")}:${String(whole % 60).padStart(2, "0")}`;
};

export function transcriptMarkdown({ language = "it", timezone = "Europe/Rome", agentName, link, startedAt, endedAt, people = [], turns = [] }) {
  const text = words(language);
  const when = new Intl.DateTimeFormat(language === "it" ? "it-IT" : "en-GB", { dateStyle: "long", timeStyle: "short", timeZone: timezone }).format(new Date(startedAt));
  const head = [
    `# ${text.title} · ${when}`,
    "",
    `- **${text.when}:** ${when}`,
    `- **${text.length}:** ${Math.max(1, Math.round((endedAt - startedAt) / 60000))} ${text.minutes}`,
    ...(people.length ? [`- **${text.people}:** ${people.join(", ")}`] : []),
    `- **${text.link}:** ${link}`,
    `- **${text.written}:** ${agentName}`,
    "",
  ];
  const body = turns.length ? turns.map((turn) => `**${turn.name}** · ${clock(turn.start)}\n${turn.text}`) : [text.empty];
  return `${head.join("\n")}\n${body.join("\n\n")}\n`;
}

export function captionTurns(captions) {
  const turns = [], blocks = new Map();
  for (const { block, at, speaker, text } of captions) {
    if (!speaker || !text || !Number.isFinite(at)) continue;
    const words = text.trim().split(/\s+/);
    let previous = blocks.get(block);
    if (!previous || previous.speaker !== speaker || at - previous.at >= 20) {
      // Meet sometimes appends a new utterance to the same speaker's previous caption.
      // Drop the shared prefix, including punctuation that Meet revised in the meantime.
      const normalize = (word) => word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      const shared = previous && words.length > previous.words.length && previous.words.every((word, i) => normalize(word) === normalize(words[i]));
      previous = { speaker, skip: shared ? previous.words.length : 0, turn: { name: speaker, start: at, text: "" } };
      turns.push(previous.turn);
    }
    previous.turn.text = words.slice(previous.skip).join(" ");
    previous.at = at;
    previous.words = words;
    if (block != null) blocks.set(block, previous);
  }
  return turns.filter((turn) => turn.text);
}

export class Meet {
  constructor({ store, boxes, googleConnector, voice = null, artifacts = null, log = () => {}, emit = () => {}, notice = null, thread = null, instanceUrl = "", timezone = "Europe/Rome", pollMs = 4000, calendarMs = 60000, limits = {} }) {
    this.store = store;
    this.boxes = boxes;
    this.google = googleConnector;
    this.seatsStarting = new Set();
    this.voice = voice;
    this.artifacts = artifacts;
    this.log = log;
    this.emit = emit;
    this.notice = notice;
    this.thread = thread;
    this.instanceUrl = instanceUrl;
    this.timezone = timezone;
    this.pollMs = pollMs;
    this.calendarMs = calendarMs;
    this.calendarTimer = null;
    this.calendarRunning = null;
    this.limits = { waitMinutes: 10, aloneSeconds: 90, maxMinutes: 240, ...limits };
    this.timer = null;
    this.busy = new Set();
    this.starting = new Set();
  }

  get language() { return this.store.settings.language === "it" ? "it" : this.store.settings.language ? "en" : "it"; }

  config(agentId) {
    return { enabled: false, account: null, ...(this.store.value(`meet:${agentId}`) || {}) };
  }

  save(agentId, change) {
    const next = { ...this.config(agentId), ...change };
    this.store.setValue(`meet:${agentId}`, next);
    return next;
  }

  sharedSeat(ownerId) {
    const identity = this.google.meetIdentity(ownerId);
    if (!identity) return null;
    const key = this.google.meetIdentityKey(ownerId);
    const id = "meet_" + createHash("sha256").update(JSON.stringify([key, identity.subject])).digest("hex").slice(0, 32);
    return { id, name: "Google Meet", email: identity.email, displayName: identity.name };
  }

  seatInUse(id) {
    return this.seatsStarting.has(id) || this.store.agents().some((agent) => this.session(agent.id)?.seatId === id);
  }

  inviteAlias(agent, email) {
    const tagFor = (item) => item.name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "") || item.id;
    const tag = tagFor(agent);
    const duplicate = this.store.agents().some((other) => other.id !== agent.id &&
      this.google.meetIdentityKey(other.brainOwnerId) === this.google.meetIdentityKey(agent.brainOwnerId) && tagFor(other) === tag);
    const [local, domain] = email.split("@");
    return `${local.split("+")[0]}+${duplicate ? tag + "-" + agent.id : tag}@${domain}`;
  }

  /** What an agent tells people who want it in a call: the shared address, its own, and whether a calendar invitation brings it in. */
  inviteFor(agent) {
    const seat = this.sharedSeat(agent.brainOwnerId);
    if (!seat) return null;
    return { shared: seat.email, alias: this.inviteAlias(agent, seat.email), calendar: Boolean(this.google.meetIdentity(agent.brainOwnerId)?.calendar) };
  }

  /** The agents sitting in this owner's shared seat, each with the address that invites it. */
  roster(ownerId, agents) {
    const seat = this.sharedSeat(ownerId);
    const key = this.google.meetIdentityKey(ownerId);
    return agents.filter((agent) => this.google.meetIdentityKey(agent.brainOwnerId) === key)
      .map((agent) => ({ id: agent.id, name: agent.name, enabled: this.config(agent.id).enabled, alias: seat ? this.inviteAlias(agent, seat.email) : null }));
  }

  calendarKey(ownerId) { return `meetCalendar:${this.google.meetIdentityKey(ownerId)}`; }

  /** The meetings/ folders the owner can put calendar transcripts in. */
  calendarFolders(user) {
    return (this.artifacts ? this.store.artifactFolders() : []).filter((folder) => FOLDER.test(folder.path) && !encryptedFolder(this.store, folder.id) && this.artifacts.canUpload(folder, user))
      .map((folder) => ({ id: folder.id, path: folder.path, title: folder.title })).sort((a, b) => a.path.localeCompare(b.path));
  }

  setCalendarFolder(user, folder) {
    const path = String(folder || "").trim().toLowerCase();
    if (path && !this.calendarFolders(user).some((item) => item.path === path)) throw new MeetError("Scegli una cartella meetings/ disponibile.", 404);
    this.store.setValue(this.calendarKey(user.id), { ...this.store.value(this.calendarKey(user.id), {}), folder: path });
  }

  /** What Settings › Google Meet shows of the calendar: whether it is read, where transcripts go, the last check and the invitations it found. */
  calendarView(user) {
    const identity = this.google.meetIdentity(user.id);
    const state = this.store.value(this.calendarKey(user.id), {});
    const folders = this.calendarFolders(user);
    const folder = folders.find((item) => item.path === state.folder) ? state.folder : folders[0]?.path || "";
    const names = new Map(this.store.agents().map((agent) => [agent.id, agent.name]));
    return { on: Boolean(identity?.calendar), folder, folders, checkedAt: state.checkedAt || 0, error: state.error || "",
      invitations: (state.invitations || []).filter((item) => names.has(item.agentId)).map((item) => ({ ...item, agent: names.get(item.agentId) })) };
  }

  startCalendar() {
    if (this.calendarTimer) return;
    this.calendarTimer = setInterval(() => { void this.checkCalendars(); }, this.calendarMs);
    this.calendarTimer.unref?.();
    void this.checkCalendars();
  }

  stopCalendar() {
    clearInterval(this.calendarTimer);
    this.calendarTimer = null;
  }

  /** Each owner's shared account calendar, read in turn; a check already running is not started twice. */
  async checkCalendars(now = Date.now()) {
    if (this.calendarRunning) return this.calendarRunning;
    this.calendarRunning = (async () => {
      const owners = new Map();
      for (const agent of this.store.agents()) {
        const key = this.google.meetIdentityKey(agent.brainOwnerId);
        if (!owners.has(key)) owners.set(key, { ownerId: agent.brainOwnerId, agents: [] });
        owners.get(key).agents.push(agent);
      }
      for (const { ownerId, agents } of owners.values()) {
        try { await this.checkCalendar(ownerId, agents, now); }
        catch (error) { this.log({ type: "error", text: `Meet: calendario non letto (${error.message})` }); }
      }
    })();
    try { await this.calendarRunning; } finally { this.calendarRunning = null; }
  }

  /** An event with a Meet link that invites an agent's alias sends that agent in when it starts, once per event. */
  async checkCalendar(ownerId, agents, now) {
    const identity = this.google.meetIdentity(ownerId);
    const seat = this.sharedSeat(ownerId);
    if (!identity?.calendar || !seat) return;
    const key = this.calendarKey(ownerId);
    const state = this.store.value(key, {});
    let events;
    try { events = await this.google.meetEvents(ownerId, { from: now - JOIN_LATE, to: now + CALENDAR_AHEAD }); }
    catch (error) {
      const message = String(error.message || error).slice(0, 300);
      if (message !== state.error) this.log({ type: "error", text: `Meet: calendario di ${seat.email} non letto (${message})` });
      this.store.setValue(key, { ...this.store.value(key, {}), checkedAt: now, error: message });
      return;
    }
    const aliases = new Map(agents.map((agent) => [this.inviteAlias(agent, seat.email), agent]));
    const invitations = [], due = [];
    for (const event of events || []) {
      const link = eventMeetLink(event);
      const start = Date.parse(event.start?.dateTime || ""), end = Date.parse(event.end?.dateTime || "") || start + 3600000;
      if (event.status === "cancelled" || !link || !Number.isFinite(start) || end <= now) continue;
      for (const attendee of event.attendees || []) {
        const agent = aliases.get(String(attendee.email || "").toLowerCase());
        if (!agent || attendee.responseStatus === "declined") continue;
        const invitation = { id: `${event.id}@${start}`, agentId: agent.id, title: String(event.summary || "").slice(0, 200), start, end, link, by: String(event.organizer?.displayName || event.organizer?.email || "").slice(0, 200) };
        invitations.push(invitation);
        if (now >= start - JOIN_EARLY && now < Math.min(end, start + JOIN_LATE)) due.push({ agent, invitation });
      }
    }
    const member = this.store.panelUser(identity.connectedBy);
    const folder = member && !member.blocked ? this.calendarView(member).folder : "";
    for (const { agent, invitation } of due) await this.joinInvited(agent, invitation, { folder, memberUserId: member?.id || "", seat });
    this.store.setValue(key, { ...this.store.value(key, {}), checkedAt: now, error: "", invitations: invitations.slice(0, 20) });
  }

  async joinInvited(agent, invitation, { folder, memberUserId, seat }) {
    const seenKey = `meetInvites:${agent.id}`;
    const seen = this.store.value(seenKey, []);
    if (seen.includes(invitation.id)) return;
    const off = !this.available(agent) ? (agent.enabled && agent.tools ? "Google Meet è spento per questo agente" : "l’agente o il suo computer sono spenti") : "";
    // The shared browser holds one meeting at a time: the invitation waits for the next check.
    if (!off && (this.seatInUse(seat.id) || this.starting.has(agent.id))) return;
    this.store.setValue(seenKey, [invitation.id, ...seen].slice(0, 50));
    const when = new Intl.DateTimeFormat(this.language === "it" ? "it-IT" : "en-GB", { timeStyle: "short", timeZone: this.timezone }).format(new Date(invitation.start));
    const title = invitation.title ? `«${invitation.title}» ` : "";
    const channelId = privateRoom(agent.id);
    try {
      if (off) throw new MeetError(off, 409);
      if (!folder) throw new MeetError("non c’è una cartella meetings/ per la trascrizione: scegline una in Impostazioni → Google Meet.", 409);
      await this.join(agent, { link: invitation.link, folder, by: { kind: "calendar", id: invitation.id, name: invitation.by || "Google Calendar" }, channelId, memberUserId });
      this.log({ type: "meet", agentId: agent.id, text: `${agent.name} entra in ${invitation.link} su invito del calendario` });
      await this.tell({ agentId: agent.id, channelId }, this.language === "it"
        ? `📅 ${agent.name} entra nella riunione ${title}delle ${when} (${invitation.link}), su invito${invitation.by ? ` di ${invitation.by}` : ""}. La trascrizione andrà in **${folder}**.`
        : `📅 ${agent.name} is joining the meeting ${title}at ${when} (${invitation.link})${invitation.by ? `, invited by ${invitation.by}` : ""}. The transcript will go to **${folder}**.`);
    } catch (error) {
      const why = String(error.message || error).replace(/\.$/, "");
      this.log({ type: "error", agentId: agent.id, text: `Meet: ${agent.name} non entra in ${invitation.link} su invito (${why})` });
      await this.tell({ agentId: agent.id, channelId }, this.language === "it"
        ? `📅 ${agent.name} era invitato alla riunione ${title}delle ${when} (${invitation.link}), ma non è entrato: ${why}.`
        : `📅 ${agent.name} was invited to the meeting ${title}at ${when} (${invitation.link}) but did not join: ${why}.`);
    }
  }

  sessions(agentId) { return this.store.value(`meetSessions:${agentId}`, []); }

  session(agentId) { return this.sessions(agentId).find((item) => ACTIVE.has(item.phase)) || null; }

  write(session) {
    const rest = this.sessions(session.agentId).filter((item) => item.id !== session.id);
    this.store.setValue(`meetSessions:${session.agentId}`, [session, ...rest].slice(0, KEEP));
    this.emit({ type: "meet", agentId: session.agentId, session: this.sessionView(session) });
    return session;
  }

  /** Whether the agent may be sent into a call at all: switched on, with a desktop to sit at. */
  available(agent) { return Boolean(agent?.enabled && agent.tools && this.config(agent.id).enabled); }

  folders(agent, user) {
    return (this.artifacts ? this.store.artifactFolders() : []).filter((folder) => FOLDER.test(folder.path) && !encryptedFolder(this.store, folder.id) && this.artifacts.canWrite(folder, agent) && (!user || this.artifacts.canUpload(folder, user))).map((folder) => ({ id: folder.id, path: folder.path, title: folder.title }));
  }

  sessionView(session) {
    if (!session) return null;
    const text = words(this.language);
    return {
      id: session.id, phase: session.phase, reason: session.reason || "", why: session.reason ? text.reasons[session.reason] || session.reason : "",
      link: session.link, folder: session.folder, by: session.by?.name || "", startedAt: session.startedAt, joinedAt: session.joinedAt || 0, endedAt: session.endedAt || 0,
      people: session.people || 0, names: session.names || [], heard: Boolean(session.audioBytes > 4000), transcript: session.transcript || null, error: session.error || "",
    };
  }

  view(agent, user = null) {
    const config = this.config(agent.id);
    const sessions = this.sessions(agent.id);
    const seat = this.sharedSeat(agent.brainOwnerId);
    return {
      enabled: config.enabled,
      language: MEETING_LANGUAGES.includes(agent.voiceLanguage) ? agent.voiceLanguage : this.language,
      account: seat ? { email: seat.email, name: seat.displayName } : null,
      alias: seat ? this.inviteAlias(agent, seat.email) : null,
      desktop: Boolean(agent.tools),
      onAir: Boolean(agent.enabled),
      transcription: Boolean(this.voice?.enabled),
      artifacts: Boolean(this.artifacts),
      folders: this.folders(agent, user),
      active: this.sessionView(sessions.find((item) => ACTIVE.has(item.phase))),
      recent: sessions.filter((item) => !ACTIVE.has(item.phase)).slice(0, 5).map((item) => this.sessionView(item)),
    };
  }

  setEnabled(agent, enabled) {
    if (this.session(agent.id) || this.starting.has(agent.id)) throw new MeetError("Esci prima dalla riunione attiva.", 409);
    if (enabled && !agent.tools) throw new MeetError("Per entrare in una riunione l'agente usa il suo computer: accendi «Usa il suo computer» nel Cervello.", 409);
    this.save(agent.id, { enabled: Boolean(enabled) });
    this.log({ type: "meet", agentId: agent.id, text: `Google Meet ${enabled ? "acceso" : "spento"} per ${agent.name}` });
    return this.view(agent);
  }

  async desk(agent) {
    if (!agent.enabled || encryptedOnly(this.store, agent)) throw new MeetError("Questo agente non può registrare riunioni.", 409);
    if (!agent.tools) throw new MeetError("Questo agente non ha un computer: accendilo nel Cervello.", 409);
    if (!this.config(agent.id).enabled) throw new MeetError("Google Meet è spento per questo agente: accendilo nelle sue impostazioni.", 409);
    try { await this.boxes.ensure(agent); } catch (error) { throw new MeetError(`Il desktop dell'agente non parte: ${error.message}`, 503); }
  }

  async join(agent, options = {}) {
    if (this.starting.has(agent.id)) throw new MeetError("Un ingresso è già in corso.", 409);
    this.starting.add(agent.id);
    try { return await this.startCall(agent, options); }
    finally { this.starting.delete(agent.id); }
  }

  async startCall(agent, { link, folder, language = "", by = null, channelId = "", memberUserId = "", panelOrigin = "" } = {}) {
    const spokenLanguage = language || (MEETING_LANGUAGES.includes(agent.voiceLanguage) ? agent.voiceLanguage : this.language);
    if (!MEETING_LANGUAGES.includes(spokenLanguage)) throw new MeetError("Lingua della riunione non supportata.");
    const url = String(link || "").trim();
    if (!MEET_LINK.test(url)) throw new MeetError("Serve un link di Google Meet, come https://meet.google.com/abc-defg-hij.");
    await this.desk(agent);
    if (!this.artifacts) throw new MeetError("Gli artefatti non sono attivi su questo spazio.", 409);
    if (this.session(agent.id)) throw new MeetError("L'agente è già in una riunione: fallo uscire prima di mandarlo in un'altra.", 409);
    const path = String(folder || "").trim().replace(/^\/+|\/+$/g, "").toLowerCase();
    if (!FOLDER.test(path)) throw new MeetError("La trascrizione va in una cartella meetings/<progetto-o-cliente>, per esempio meetings/acme.");
    const target = this.store.artifactFolderByPath(path);
    if (!target || !this.artifacts.canWrite(target, agent) || encryptedFolder(this.store, target.id)) throw new MeetError("Scegli una cartella meetings/ disponibile per questo agente.", 404);
    this.artifacts.checkMember(target, memberUserId, true);
    const seat = this.sharedSeat(agent.brainOwnerId);
    if (!seat) throw new MeetError("Collega l’account condiviso in Impostazioni → Google Meet.", 409);
    if (this.seatInUse(seat.id)) throw new MeetError("Il browser Meet condiviso è già in uso.", 409);
    this.seatsStarting.add(seat.id);
    try {
      await this.boxes.ensure(seat);
      const who = await this.boxes.meet(seat.id, ["account"], { timeoutMs: 90000 });
      if (who.email?.toLowerCase() !== seat.email || this.sharedSeat(agent.brainOwnerId)?.id !== seat.id)
        throw new MeetError("Verifica l’accesso del browser condiviso in Impostazioni → Google Meet.", 409);
      const session = {
        id: `ms_${randomBytes(6).toString("hex")}`, agentId: agent.id, seatId: seat.id, memberUserId, panelOrigin, language: spokenLanguage, link: url.split(/[?#]/)[0], folder: path, folderId: target.id, by, channelId: String(channelId || ""),
        phase: "starting", reason: "", startedAt: Date.now(), joinedAt: 0, endedAt: 0, people: 0, names: [], audioBytes: 0, account: seat.email, self: who.name || seat.displayName,
      };
      const settings = { url: session.link, account: seat.email, language: spokenLanguage, ...this.limits };
      this.write(session);
      try { await this.boxes.meet(seat.id, ["start", session.id, Buffer.from(JSON.stringify(settings)).toString("base64")]); }
      finally { this.start(); }
      this.log({ type: "meet", agentId: agent.id, text: `${agent.name} entra in ${session.link}` });
      return this.sessionView(session);
    } finally { this.seatsStarting.delete(seat.id); }
  }

  async leave(agent) {
    const session = this.session(agent.id);
    if (!session) throw new MeetError("L'agente non è in nessuna riunione.", 409);
    if (session.phase !== "transcribing") await this.boxes.meet(session.seatId || agent.id, ["stop", session.id]);
    return this.sessionView(session);
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.poll(); }, this.pollMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Calls that were going when Cora stopped are followed again; one caught mid-transcript starts over. */
  resume() {
    let any = false;
    for (const agent of this.store.agents()) {
      const config = this.config(agent.id);
      if (config.setupRoutineId) {
        const routine = this.store.routine(config.setupRoutineId);
        if (routine?.agentId === agent.id && routine.channelId === privateRoom(agent.id)) this.store.deleteRoutine(routine.id, "shared-meet-account");
        this.save(agent.id, { setup: null, setupRoutineId: null, account: null });
      }
      const session = this.session(agent.id);
      if (!session) continue;
      any = true;
      if (session.phase === "transcribing") this.write({ ...session, phase: "joined" });
    }
    if (any) this.start();
  }

  async poll() {
    let any = false;
    for (const agent of this.store.agents()) {
      const session = this.session(agent.id);
      if (!session) continue;
      any = true;
      if (this.busy.has(session.id)) continue;
      this.busy.add(session.id);
      try { await this.follow(agent, session); } catch (error) { this.log({ type: "error", agentId: agent.id, text: `Meet: ${error.message}` }); } finally { this.busy.delete(session.id); }
    }
    if (!any) this.stop();
  }

  async follow(agent, session) {
    if (session.phase === "transcribing") return;
    let state;
    try { state = await this.boxes.meet(session.seatId || agent.id, ["state", session.id], { timeoutMs: 20000 }); } catch (error) {
      // A desktop that is restarting answers nothing for a while; a call nobody can reach for five minutes is over.
      const silent = Date.now() - (session.seenAt || session.startedAt);
      if (silent > 5 * 60000) return this.finish(agent, { ...session, endedAt: Date.now(), reason: "crashed" }, "crashed");
      return;
    }
    const dead = state.phase === "missing" ? Date.now() - session.startedAt > 60000 : !state.alive && !["ended", "failed"].includes(state.phase);
    const next = {
      ...session, seenAt: Date.now(), audioFile: state.audioFile === "audio.flac" ? "audio.flac" : session.audioFile, joinedAt: state.joinedAt || session.joinedAt, people: state.people ?? session.people,
      names: state.names?.length ? state.names : session.names, audioBytes: state.audioBytes ?? session.audioBytes, recordingAt: state.recordingAt || session.recordingAt || 0,
    };
    if (dead) return this.finish(agent, { ...next, endedAt: Date.now() }, "crashed");
    if (state.phase === "ended" || state.phase === "failed") return this.finish(agent, { ...next, endedAt: state.endedAt || Date.now() }, state.reason || "call-over");
    if (["starting", "waiting", "joined"].includes(state.phase) && (state.phase !== session.phase || next.people !== session.people || next.names.length !== session.names.length || next.joinedAt !== session.joinedAt)) {
      if (state.phase === "joined" && session.phase !== "joined") this.log({ type: "meet", agentId: agent.id, text: `${agent.name} è nella riunione ${session.link}` });
      this.write({ ...next, phase: state.phase });
    } else this.store.setValue(`meetSessions:${agent.id}`, this.sessions(agent.id).map((item) => item.id === next.id ? { ...next, phase: session.phase } : item));
  }

  /** After the call: the transcript in Artifacts when anyone was heard, and a word in the conversation that asked. */
  async finish(agent, session, reason) {
    const text = words(this.language);
    if (!session.joinedAt || !session.recordingAt) {
      const done = this.write({ ...session, phase: session.joinedAt ? "ended" : "failed", reason });
      await this.boxes.meet(session.seatId || agent.id, ["clean", session.id]).catch(() => {});
      this.log({ type: "meet", agentId: agent.id, text: `${agent.name}: riunione ${session.link} chiusa senza trascrizione (${text.reasons[reason] || reason})` });
      await this.tell(done, this.language === "it"
        ? `📞 ${agent.name} ${session.joinedAt ? "è uscito dalla riunione" : "non è entrato nella riunione"} ${session.link}: ${text.reasons[reason] || reason}.${session.joinedAt ? " Non c'è niente da trascrivere." : ""}`
        : `📞 ${agent.name} ${session.joinedAt ? "left the call" : "did not get into the call"} ${session.link}: ${text.reasons[reason] || reason}.${session.joinedAt ? " There is nothing to transcribe." : ""}`);
      return done;
    }
    let current = this.write({ ...session, phase: "transcribing", reason });
    try {
      const target = this.store.artifactFolder(session.folderId);
      if (!target || encryptedOnly(this.store, agent) || encryptedFolder(this.store, target.id) || !this.artifacts.canWrite(target, agent)) throw new MeetError("Cartella non disponibile.", 403);
      this.artifacts.checkMember(target, session.memberUserId, true);
      const { captions } = await this.boxes.meet(session.seatId || agent.id, ["captions", session.id], { timeoutMs: 30000 });
      const others = (session.names || []).filter((name) => name && name !== session.self);
      let named;
      if (this.voice?.enabled) {
        const filename = session.audioFile === "audio.flac" ? "audio.flac" : "audio.webm";
        const audio = await this.boxes.readFile(session.seatId || agent.id, `/home/agent/.cora-meet/sessions/${session.id}/${filename}`, AUDIO_LIMIT);
        const heard = await this.voice.transcribeCall(audio, { filename, languages: [session.language || this.language], reference: `cora-meet-${session.id}` });
        const turns = turnsFrom(heard.tokens);
        const names = nameSpeakers(turns, captions, others, text.unknown);
        named = turns.map((turn) => ({ ...turn, name: names.get(turn.speaker) }));
        if (!named.length && captions.length) named = captionTurns(captions);
      } else {
        named = captionTurns(captions);
        if (!named.length) throw new MeetError("Meet non ha restituito sottotitoli. Per trascrivere dalla registrazione, collega Soniox e riprova.");
      }
      const markdown = transcriptMarkdown({ language: this.language, timezone: this.timezone, agentName: agent.name, link: session.link, startedAt: session.recordingAt, endedAt: session.endedAt, people: others, turns: named });
      const stamp = new Intl.DateTimeFormat("sv-SE", { timeZone: this.timezone, dateStyle: "short", timeStyle: "short" }).format(new Date(session.recordingAt)).replace(" ", "-").replace(":", "");
      const name = `${stamp}-${session.id}`;
      const root = `/home/agent/work/meetings/${session.folder.slice("meetings/".length)}/${name}`;
      await this.boxes.writeFile(agent.id, `${root}/transcript.md`, Buffer.from(markdown, "utf8"));
      const pushed = await this.artifacts.push({ agent, folder: session.folder, path: root, to: name, message: `${text.title} ${stamp}: ${named.length ? `${Math.max(1, Math.round((session.endedAt - session.recordingAt) / 60000))} ${text.minutes}` : text.empty}`.slice(0, 280), channelId: session.channelId, memberUserId: session.memberUserId, announceToChannel: false });
      const commit = pushed.commit || pushed.pending || (pushed.nothing && this.store.artifactCommit(target.head));
      if (!commit) throw new Error("Ricevuta artefatto mancante.");
      current = this.write({
        ...current, phase: "ended",
        transcript: { folderId: session.folderId, folder: session.folder, path: `${name}/transcript.md`, commit: commit?.id || "", status: commit?.status || "", turns: named.length, speakers: [...new Set(named.map((turn) => turn.name))], url: `${this.instanceUrl || session.panelOrigin || ""}/#/artefatti/${session.folderId}/c/${commit.id}` },
      });
      await this.boxes.meet(session.seatId || agent.id, ["clean", session.id]).catch(() => {});
      this.log({ type: "meet", agentId: agent.id, text: `${agent.name} ha trascritto la riunione ${session.link} in ${session.folder}/${name}` });
      await this.writeThread(agent, session, named);
      const state = commit?.status === "published" ? (this.language === "it" ? "pubblicata" : "published") : (this.language === "it" ? "in attesa di revisione" : "waiting for review");
      await this.tell(current, this.language === "it"
        ? `📞 ${agent.name} è uscito dalla riunione ${session.link} (${text.reasons[reason] || reason}). Trascrizione in **${session.folder}**, ${state}: ${named.length} ${named.length === 1 ? "intervento" : "interventi"}${others.length ? ` di ${[...new Set(named.map((turn) => turn.name))].join(", ")}` : ""}.${current.transcript.url ? ` ${current.transcript.url}` : ""}`
        : `📞 ${agent.name} left the call ${session.link} (${text.reasons[reason] || reason}). Transcript in **${session.folder}**, ${state}: ${named.length} turns.${current.transcript.url ? ` ${current.transcript.url}` : ""}`);
    } catch (error) {
      // The recording stays on the desktop: the transcript can be made again from the panel.
      current = this.write({ ...current, phase: "ended", error: String(error.message || error).slice(0, 300) });
      this.log({ type: "error", agentId: agent.id, text: `Meet: trascrizione di ${session.link} non riuscita: ${current.error}` });
      await this.tell(current, this.language === "it" ? `📞 ${agent.name} è uscito dalla riunione ${session.link}, ma la trascrizione non è riuscita: ${current.error}. La registrazione resta sul suo desktop: riprova dalle sue impostazioni, in Google Meet.` : `📞 ${agent.name} left the call ${session.link}, but the transcript failed: ${current.error}. The recording stays on its desktop: try again from its settings, under Google Meet.`);
    }
    return current;
  }

  /** Like a voice call, the meeting is written down in a thread of its own beside the conversation that sent the agent. */
  async writeThread(agent, session, turns) {
    if (!this.thread || !session.channelId || !turns.length) return;
    try {
      const lines = turns.map((turn) => ({ at: session.recordingAt + Math.round((Number(turn.start) || 0) * 1000), name: turn.name || words(this.language).unknown, text: turn.text }));
      await this.thread({ agent, origin: session.channelId, callName: "Meet", startedAt: session.recordingAt, endedAt: session.endedAt, lines });
    } catch (error) {
      this.log({ type: "error", agentId: agent.id, text: `Meet: trascrizione non scritta nel thread (${error.message})` });
    }
  }

  /** A transcript that failed is made again from the recording still on the desktop. */
  async retry(agent, id) {
    const session = this.sessions(agent.id).find((item) => item.id === id);
    if (!session || !session.error || session.transcript) throw new MeetError("Non c'è una trascrizione da rifare.", 404);
    if (this.session(agent.id)) throw new MeetError("L'agente è in una riunione: aspetta che finisca.", 409);
    await this.desk(agent);
    if (this.session(agent.id) || this.busy.has(session.id)) throw new MeetError("Trascrizione già in corso.", 409);
    const { error, ...rest } = session;
    this.busy.add(session.id);
    try { return this.sessionView(await this.finish(agent, rest, session.reason || "call-over")); } finally { this.busy.delete(session.id); }
  }

  async tell(session, text) {
    if (session.channelId && this.notice) {
      try { await this.notice(session.channelId, text); } catch (error) { this.log({ type: "error", agentId: session.agentId, text: `Meet chat: ${error.message}` }); }
    }
  }
}
