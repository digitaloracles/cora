import { encryptionRequired } from "./encrypted-space.js";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ThreadState } from "./thread-state.js";
import { OpenChoices } from "./open-choices.js";
import { ThreadSessions, killPid, noteChildPid, noteSessionTrace, pidAlive, recoverHarness, sessionFailure } from "./thread-sessions.js";
import { ProcessUsage } from "./process-usage.js";
import { escapeSlack, isDirectChannel } from "./slack.js";
import { TRANSPORT_LABELS, discordLink, isSlackChannel, slackLink, isTelegramChannel, slackChannel, slackIds, telegramBotAgent, telegramChannel, telegramChatId, transportOf } from "./channels.js";
import { SALOTTO, isAppThread, isWebRoom, isSalotto, ownerRoom, privateRoom, roomAgentId } from "./rooms.js";
import { AppThreads } from "./app-threads.js";
import { MEMORY_TOOLS } from "./tools.js";
import { userName } from "./telegram.js";
import { asksToStop } from "./brain.js";
import { VOICE_MESSAGE, obfuscated } from "./discord.js";
import { AUDIO_LIMIT_BYTES, VOICE_LANGUAGES, speechParts } from "./voice.js";
import { imageMime } from "./images.js";
import { issueKeys, sharesTopic, spokenKeys, topicPlace } from "./thread-topics.js";
import { L, withPromptLanguage } from "./prompt-lang.js";
import { detectHarnessUpdateError, formatHarnessUpdateMessage } from "./harness-updates.js";

const HUMAN_DEBOUNCE_MS = 1200;
const MAX_THREAD_HANDOFF_DEPTH = 2;
// After a restart, unanswered human messages this recent are picked up again.
const CATCH_UP_MS = 15 * 60 * 1000;
const SLACK_THREAD_CATCH_UP_MS = 24 * 60 * 60 * 1000;
/** How long a round holds its channel before the agents still working carry on in the background. */
const RELEASE_AFTER_MS = 20000;
const IMAGE_LIMIT_BYTES = 5 * 1024 * 1024;
// What a voice message becomes in the chat; the archive keeps 4000 characters of a message.
const TRANSCRIPT_LIMIT = 3500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Slack message subtypes that still carry words for the agents.
const SLACK_SUBTYPES = new Set(["bot_message", "file_share", "me_message", "thread_broadcast"]);

const isAudio = (type) => String(type || "").startsWith("audio/");
const slackAudio = (file) => isAudio(file.mimetype) || file.subtype === "slack_audio" || file.media_display_type === "audio";
const slackClip = (file) => file.subtype === "slack_audio";
const slackAudioLabel = (file) => slackClip(file) ? "[messaggio vocale]" : `[file audio: ${file.name || "audio"}]`;
const slackFileLabel = (file) => String(file.mimetype || "").startsWith("image/") ? "[immagine]" : slackAudio(file) ? slackAudioLabel(file) : `[allegato: ${file.name || "file"}]`;
const slackShares = (event) => (event.attachments || []).filter((item) => item?.is_share || item?.is_msg_unfurl);

function normalize(text) {
  return String(text || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

const escapeName = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * "@Name" outside code turns into the real mention `<@id>` (the same markup on
 * Discord and Slack) for each person in `people`, longest names first so
 * "@Anna Maria" is not taken for "@Anna".
 */
function tagPeople(parts, people) {
  const named = [...people].filter(([, id]) => id).sort(([a], [b]) => b.length - a.length);
  for (const [name, id] of named) {
    const tagged = new RegExp(`(^|[^\\p{L}\\p{N}_@.])@${escapeName(name)}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, "giu");
    for (let index = 0; index < parts.length; index += 2) parts[index] = parts[index].replace(tagged, `$1<@${id}>`);
  }
}

export function mentions(text, name) {
  const escaped = normalize(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}])@?${escaped}([^\\p{L}\\p{N}]|$)`, "u").test(normalize(text));
}

/**
 * Whether a text tags this name: "@Name", which is how a real mention reads here. Only a tag calls an
 * agent; writing its name, even to someone ("Sarax, …", "Sarax is not listening"), calls nobody.
 */
export function tagged(text, name) {
  const escaped = normalize(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}_])@${escaped}([^\\p{L}\\p{N}]|$)`, "u").test(normalize(text));
}

function colleagueCalled(text, name) {
  const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_@.])@${escapeName(name)}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, "iu");
  return String(text || "").split(/(```[\s\S]*?```|`[^`\n]*`)/g).some((part, index) => index % 2 === 0 && pattern.test(part));
}

/**
 * A voice message cannot carry an "@": there the name said to someone is the call ("Ada, …", "ci sei,
 * Ada?"), within the words heard, not a name said in passing.
 */
export function spokenTo(text, name) {
  const heard = /\[messaggio vocale: «([\s\S]*)»\]/.exec(String(text || ""))?.[1] || "";
  const escaped = normalize(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Boolean(heard) && new RegExp(`(^|[^\\p{L}\\p{N}_@])${escaped}\\s*[,:!?]|^\\s*${escaped}([^\\p{L}\\p{N}]|$)`, "u").test(normalize(heard));
}


/**
 * Leaving a conversation is structural. "Fermati" stops a task and does not
 * end listening. Only an explicit exit does, and only for the agents that exit
 * names. A model hint cannot disconnect anyone else, nor someone told to go on.
 */
const LISTEN_EXIT = /(?:smettere\s+di\s+ascoltare|smetti(?:te)?(?:\s+\p{L}+){0,4}\s+di\s+ascoltare|non\s+ascoltare\s+piu|esci(?:te)?\s+dalla\s+conversazione|scollegat(?:i|evi)|disconnettiti|basta\s+ascoltare|chiudi\s+l'ascolto|non\s+restare\s+in\s+ascolto|lascia(?:te)?\s+(?:questa\s+)?conversazione|stop\s+listening|leave\s+(?:this\s+)?conversation)/u;

export function listenExit(text) {
  const value = normalize(text)
    .replace(/«[^»]*»|"[^\"]*"|“[^”]*”/g, " ")
    .replace(/\b(?:non|senza)(?:\s+\p{L}+){0,6}\s+(?:smettere|smetti\w*|scolleg\w*|disconnett\w*|uscir\w*|esci\w*|stop\s+listening|leave\s+(?:this\s+)?conversation)\b/gu, " ");
  return LISTEN_EXIT.test(value);
}

/**
 * The answer to the inactivity question. "Devo rimanere in ascolto?" answered "no" or with a
 * goodbye is an exit for whoever was listening; anything that asks to stay, or says more, is not.
 */
const IDLE_STAY = /\b(?:si|resta|restate|rimani|rimanete|ascolta|ascoltate|continua|continuate|procedi|aspetta|yes|stay|keep|wait)\b/u;
const IDLE_DECLINE = /^(?:no|nope|non\s+serve|non\s+c'?e\s+bisogno|puoi\s+andare|potete\s+andare|vai\s+pure|andate\s+pure|ciao|a\s+dopo|a\s+domani|alla\s+prossima|basta|bye|goodbye|no\s+thanks|you\s+can\s+go)\b/u;

export function idleDecline(text) {
  const value = normalize(text).replace(/<@!?\d+>|@\S+/g, " ").replace(/[^\p{L}\p{N}'\s]/gu, " ").replace(/\s+/g, " ").trim();
  return Boolean(value) && IDLE_DECLINE.test(value) && !IDLE_STAY.test(value);
}

function mentionPositions(text, name) {
  const escaped = escapeName(name);
  const positions = [];
  const patterns = [
    new RegExp(`(^|[^\\p{L}\\p{N}_])@${escaped}(?![\\p{L}\\p{N}])`, "giu"),
    new RegExp(`(^|[^\\p{L}\\p{N}_@])${escaped}\\s*[,:!?]`, "giu"),
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text))) positions.push(match.index + match[1].length);
  }
  return positions;
}

function mentionWindows(text, agents) {
  const marks = [];
  for (const agent of agents) for (const at of mentionPositions(text, agent.name)) marks.push({ id: agent.id, at });
  marks.sort((a, b) => a.at - b.at);
  const windows = new Map(agents.map((agent) => [agent.id, ""]));
  for (let index = 0; index < marks.length; index += 1) {
    const start = index === 0 ? 0 : marks[index].at;
    const end = index + 1 < marks.length ? marks[index + 1].at : text.length;
    const id = marks[index].id;
    windows.set(id, `${windows.get(id) || ""} ${text.slice(start, end)}`);
  }
  return windows;
}

export function listenersLeaving(message, agents) {
  const text = String(message || "");
  if (!listenExit(text)) return [];
  const called = agents.filter((agent) => tagged(text, agent.name) || spokenTo(text, agent.name));
  if (!called.length) return agents.map((agent) => agent.id);
  const windows = mentionWindows(text, called);
  return called.filter((agent) => listenExit(windows.get(agent.id) || "")).map((agent) => agent.id);
}

function keepsWorkingInThreads(text) {
  const spoken = /\[messaggio vocale: «([\s\S]*)»\]/.exec(text)?.[1];
  const value = normalize(spoken ?? text).replace(/`[^`]*`|«[^»]*»|"[^"]*"|“[^”]*”/g, " ");
  const quietHere = /\b(?:non\s+(?:parlare|scrivere|rispondere|postare)\s+qui|(?:do not|don't)\s+(?:speak|write|reply|post)\s+here)\b/u;
  const threadWork = /\b(?:(?:lavora|continua|scrivi|rispondi)\s+(?:solo\s+)?(?:nei|nel)\s+thread|(?:work|continue|write|reply)\s+(?:only\s+)?in\s+(?:the\s+)?threads?)\b/u;
  return quietHere.test(value) && threadWork.test(value) && !listenExit(value);
}

function explicitIds(content, agents, voice = false) {
  return agents.filter((agent) => tagged(content, agent.name) || (voice && spokenTo(content, agent.name))).map((agent) => agent.id);
}

function lastCalled(history, agents) {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (entry.kind !== "owner" && entry.kind !== "human") continue;
    const ids = explicitIds(entry.content, agents, entry.voice);
    if (ids.length) return ids;
  }
  return [];
}


/** The answers an agent offers, as one row of Discord buttons; the press says which agent asked and which answer. */
function choiceButtons(agent, choices) {
  return [{ type: 1, components: choices.slice(0, 5).map((label, index) => ({ type: 2, style: index ? 2 : 1, label: label.slice(0, 80), custom_id: `cora:choice:${agent.id}:${index}` })) }];
}

/** The same answers as a Telegram inline keyboard, one button per row so long labels stay whole. */
function choiceKeyboard(agent, choices) {
  return choices.slice(0, 5).map((label, index) => [{ text: label.slice(0, 64), callback_data: `cora:choice:${agent.id}:${index}` }]);
}

/** The same answers as Slack buttons, for the actions block under the question. */
function choiceSlackButtons(agent, choices) {
  return choices.slice(0, 5).map((label, index) => ({
    type: "button", text: { type: "plain_text", text: label.slice(0, 75), emoji: true }, action_id: `cora:choice:${agent.id}:${index}`, value: String(index), ...(index ? {} : { style: "primary" }),
  }));
}

function discordConversationMessage(raw, archived = null) {
  return (raw.type === undefined || raw.type === 0 || raw.type === 19)
    && Boolean(raw.content?.trim() || raw.attachments?.length || raw.embeds?.length || raw.sticker_items?.length
      || Boolean(archived?.content?.trim()));
}

/** A person's message that reached a bot without Message Content: no words, nothing attached, yet it may name an agent. */
function blankHumanMessage(raw) {
  return (raw.type === undefined || raw.type === 0 || raw.type === 19) && !raw.author?.bot && !raw.webhook_id
    && !raw.content?.trim() && !raw.attachments?.length && !raw.embeds?.length && !raw.sticker_items?.length;
}

function describeMessage(raw, nameFor = () => null) {
  const parts = [];
  if (raw.content) {
    const mentioned = new Map((raw.mentions || []).map((user) => [user.id, user.global_name || user.username]));
    parts.push(raw.content.replace(/<@!?(\d+)>/g, (match, id) => {
      const name = nameFor(id) || mentioned.get(id);
      return name ? `@${name}` : match;
    }));
  }
  for (const attachment of raw.attachments || []) {
    parts.push(`[allegato: ${attachment.filename} ${attachment.url}]`);
  }
  for (const embed of raw.embeds || []) {
    const text = [embed.title, embed.description].filter(Boolean).join(" — ");
    if (text) parts.push(`[embed: ${text.slice(0, 400)}]`);
  }
  for (const sticker of raw.sticker_items || []) parts.push(`[sticker: ${sticker.name}]`);
  if (raw.referenced_message?.content) {
    const ref = raw.referenced_message;
    parts.unshift(`(in risposta a ${ref.author?.global_name || ref.author?.username}: "${ref.content.slice(0, 160)}")`);
  }
  return parts.join(" ").slice(0, 3000) || "(messaggio vuoto)";
}

export class Orchestrator {
  constructor({ store, discord, brain, log, bots = null, channels, telegram = null, tgBots = null, slack = null, skBots = null, voice = null, emit = () => {}, filesDir = null, notifier = null, watching = () => false }) {
    this.notifier = notifier;
    this.voice = voice;
    this.appThreads = new AppThreads(store);
    // Messages being read right now (a voice message takes seconds): the other bots' copies wait for nothing.
    this.arriving = new Set();
    this.readingMentions = new Set();
    this.watching = watching;
    this.requestsByAgent = new Map();
    this.bots = bots;
    this.channels = channels;
    this.telegram = telegram;
    this.tgBots = tgBots;
    this.slack = slack;
    this.skBots = skBots;
    this.emit = emit;
    this.choices = new OpenChoices({ store });
    this.filesDir = filesDir;
    this.store = store;
    this.discord = discord;
    this.brain = brain;
    this.log = log;
    this.states = new Map();
    // Discord DM channels, each owned by the one agent whose bot received the message.
    this.dmAgent = new Map();
    this.routineRuns = new Set();
    // One worker per agent and conversation; colleagues keep independent tasks.
    this.threadWork = new ThreadState();
    this.sessions = new ThreadSessions(this.store);
    this.processUsage = new ProcessUsage();
    this.sessions.reap();
    if (!this.store.value("threadBackfill", 0)) {
      const added = this.store.backfillThreadSessions();
      this.store.setValue("threadBackfill", 1);
      if (added) this.log?.({ type: "info", text: `storico thread: ${added} turni passati recuperati` });
    }
    this.engagements = {};
    const savedEngagements = this.store.value("conversationEngagements", {});
    let prunedEngagements = false;
    for (const [channelId, focus] of Object.entries(savedEngagements && typeof savedEngagements === "object" ? savedEngagements : {})) {
      if (focus?.ids?.length) this.engagements[channelId] = focus;
      else prunedEngagements = true;
    }
    if (prunedEngagements) this.store.setValue("conversationEngagements", this.engagements);
    this.reminding = new Set();
    store.plans.onReady = (plan, source, requestId) => this.queueReadyPlan(plan, source, requestId);
    // The names people go by, by server (or "slack"): who wrote or was tagged since the start, on top of the archive.
    this.knownPeople = new Map();
    // A task can take hours: after this long the channel is free again for the others while the agent keeps working.
    this.releaseAfterMs = RELEASE_AFTER_MS;
    // When an agent called by name could not hear: one offer per agent and channel every half hour.
    this.offered = new Map();
    this.instanceUrl = "";
  }

  saveEngagement(channelId, focus) {
    if (focus?.ids?.length) this.engagements[channelId] = focus;
    else delete this.engagements[channelId];
    this.store.setValue("conversationEngagements", this.engagements);
  }

  state(channelId) {
    let state = this.states.get(channelId);
    if (!state) {
      state = { id: channelId, history: [], seen: new Set(), humanQueue: new Map(), mainBlind: false, focus: this.engagements[channelId] || null, generation: 0, ownerOrigin: false, running: false, pending: false, timer: null, loading: null };
      this.states.set(channelId, state);
    }
    return state;
  }

  allowedGuild(guildId) {
    return this.store.settings.guildIds.includes(guildId);
  }

  channelMeta(channelId) {
    if (this.dmAgentId(channelId)) {
      return { id: channelId, kind: transportOf(channelId), name: "DM", guildId: null, guildName: "", parentId: null, where: "in privato con te", place: "in un messaggio privato", note: "messaggio privato" };
    }
    return this.channels.info(channelId);
  }

  dmAgentId(channelId) {
    return this.dmAgent.get(channelId) || telegramBotAgent(channelId) || null;
  }

  agentsFor(channelId) {
    if (isAppThread(channelId)) {
      const ids = this.appThreads.agentIds(channelId);
      return ids.map((id) => this.store.agent(id)).filter((agent) => agent?.enabled);
    }
    if (isWebRoom(channelId)) {
      const only = roomAgentId(channelId);
      return this.store.agents().filter((agent) => agent.enabled && (!only || agent.id === only) && (only || !agent.sealed) && (!this.brain.knowledge?.ownerMemory || only || channelId === ownerRoom(this.brain.knowledge.ownerId(agent))));
    }
    const dm = this.dmAgentId(channelId);
    if (dm) {
      const agent = this.store.agent(dm);
      return agent?.enabled ? [agent] : [];
    }
    const transport = transportOf(channelId);
    const info = transport === "discord" ? this.channels.discordInfo(channelId) : transport === "slack" ? this.channels.info(channelId) : null;
    return this.store.agents().filter((agent) => {
      if (!agent.enabled || !this.channels.agentOn(agent, transport)) return false;
      const chosen = agent.channelIds.filter((id) => transportOf(id) === transport);
      // Listening everywhere stops at a channel a sealed agent was put in alone.
      if (!chosen.length) return !agent.sealed && !this.brain.knowledge?.sealedChannel(channelId, info?.parentId ?? undefined);
      return chosen.includes(channelId) || Boolean(info?.parentId && chosen.includes(info.parentId));
    });
  }

  async conversationAgents(channelId) {
    let agents = this.agentsFor(channelId);
    const state = this.states.get(channelId);
    const transport = transportOf(channelId);
    if (transport === "discord" && !this.dmAgentId(channelId) && this.bots) {
      const access = await Promise.allSettled(agents.map((agent) => this.bots.canRead(agent, channelId, { requireOwn: state?.mainBlind })));
      agents = agents.filter((agent, index) => access[index].status === "fulfilled" && access[index].value);
    } else if (transport === "slack" && this.skBots) {
      const info = this.channels.info(channelId);
      const access = await Promise.allSettled(agents.map((agent) => !this.skBots.client(agent.id) || this.skBots.inChannel(agent.id, info.channelId)));
      agents = agents.filter((agent, index) => access[index].status === "fulfilled" && access[index].value);
    }
    const focus = state?.focus || this.engagements[channelId];
    const reachable = new Set(agents.map((agent) => agent.id));
    return this.store.agents().map((agent) => ({ id: agent.id, reachable: reachable.has(agent.id), engaged: Boolean(focus?.ids.includes(agent.id)) }));
  }

  async unreachableColleagues(agent, channelId, text) {
    if (!["discord", "slack"].includes(transportOf(channelId))) return [];
    const called = (this.brain.agentDirectory?.(agent) || []).filter((other) => other.id !== agent.id && colleagueCalled(text, other.name));
    if (!called.length) return [];
    const reachable = await this.conversationAgents(channelId);
    return called.filter((other) => !reachable.some((entry) => entry.id === other.id && entry.reachable));
  }

  isOwner(userId) {
    const owners = this.store.settings.ownerIds;
    return !owners.length || owners.includes(userId);
  }

  /**
   * A private message from Cora to the owner, on the platform in use: a DM from
   * the main Discord bot or Slack app, or a Telegram message. False when there is
   * no owner to reach there.
   */
  async messageOwner(text) {
    const { settings } = this.store;
    const active = this.channels.active;
    if (active === "slack") {
      const owner = settings.slackOwnerIds[0];
      if (!owner || !this.slack?.user) return false;
      const opened = await this.slack.request("conversations.open", { users: owner });
      await this.slack.say(opened.channel.id, { content: text });
      return true;
    }
    if (active === "telegram") {
      const owner = settings.telegramOwnerIds[0];
      if (!owner || !this.telegram?.user) return false;
      await this.telegram.say(owner, { content: text });
      return true;
    }
    const owner = settings.ownerIds[0];
    if (!owner || !this.discord.user) return false;
    const dm = await this.discord.request("POST", "/users/@me/channels", { body: { recipient_id: owner } });
    await this.discord.say(dm.id, { content: text });
    return true;
  }

  async messagePerson(text, personId) {
    const match = /^(discord|slack|telegram):(.+)$/.exec(String(personId || ""));
    if (!match) return false;
    const [, transport, id] = match;
    if (transport === "slack") {
      if (!this.slack?.user) return false;
      const opened = await this.slack.request("conversations.open", { users: id });
      await this.slack.say(opened.channel.id, { content: text });
    } else if (transport === "telegram") {
      if (!this.telegram?.user) return false;
      await this.telegram.say(id, { content: text });
    } else {
      if (!this.discord.user) return false;
      const dm = await this.discord.request("POST", "/users/@me/channels", { body: { recipient_id: id } });
      await this.discord.say(dm.id, { content: text });
    }
    return true;
  }

  /**
   * Whether the owner lets the person who wrote this put the agent to work on
   * its computer, as if they had asked themselves (Settings → Permissions).
   */
  authorized(item, agent, state) {
    if (item?.meetUnauthenticated) return false;
    if (item?.kind !== "human" || !item.authorId) return false;
    const transport = transportOf(state.id);
    if (transport === "web") return false;
    const id = `${transport}:${item.authorId}`;
    // The person an agent belongs to answers for it: their word counts as the owner's for their own agents.
    if (this.ownsAgent(item, agent, state)) return true;
    return this.store.hasAgentPermission(id, agent.id);
  }

  /** Whether this message comes from the person the agent belongs to (not the owner of the space). */
  ownsAgent(item, agent, state) {
    if (item?.meetUnauthenticated) return false;
    if (!item?.authorId || !agent) return false;
    return this.store.agentOwnerChats(agent).includes(`${transportOf(state.id)}:${item.authorId}`);
  }

  nameForUser(userId) {
    const agentId = this.bots?.agentIdForUser(userId);
    if (agentId) return this.store.agent(agentId)?.name || null;
    if (userId && userId === this.discord.user?.id) return this.discord.user.username;
    return null;
  }

  classify(raw) {
    const agents = this.store.agents();
    const username = raw.author?.username || "";
    const ownBot = raw.author?.id && this.bots?.agentIdForUser(raw.author.id);
    if (ownBot) return { kind: "agent", agentId: ownBot, authorName: this.store.agent(ownBot)?.name || username };
    if (raw.webhook_id) {
      const agent = agents.find((item) => item.name === username);
      if (agent && (this.discord.isAgentWebhook(raw) || !this.discord.ownWebhookIds.size)) {
        return { kind: "agent", agentId: agent.id, authorName: agent.name };
      }
      return { kind: "bot", authorName: username || "webhook" };
    }
    if (raw.author?.id && raw.author.id === this.discord.user?.id) {
      const match = /^\*\*(.+?)\*\* · /.exec(raw.content || "");
      const agent = match && agents.find((item) => item.name === match[1]);
      if (agent) return { kind: "agent", agentId: agent.id, authorName: agent.name, strip: match[0].length };
      return { kind: "bot", authorName: raw.author.global_name || username };
    }
    if (raw.author?.bot) return { kind: "bot", authorName: raw.author.global_name || username };
    const authorName = raw.member?.nick || raw.author?.global_name || username || "qualcuno";
    return { kind: this.isOwner(raw.author?.id) ? "owner" : "human", authorName };
  }

  toItem(raw) {
    const who = this.classify(raw);
    let content = describeMessage(raw, (id) => this.nameForUser(id));
    if (who.strip) content = content.slice(who.strip);
    // People or bots named with a real Discord mention who are not agents (e.g. "@GROG ci sei?").
    const others = (raw.mentions || []).filter((user) => !this.bots?.agentIdForUser(user.id)).map((user) => user.global_name || user.username);
    // Who an agent can tag in this channel: the people, and the other bots with an account of their own (another
    // agent like GROG), never a webhook, Cora or its agents.
    const where = String(raw.channel_id || "");
    const ownBot = (id) => !id || id === this.discord.user?.id || Boolean(this.bots?.agentIdForUser(id));
    if (who.kind === "owner" || who.kind === "human" || (who.kind === "bot" && !raw.webhook_id && !ownBot(raw.author?.id))) {
      this.learnPerson(where, raw.author?.id, [who.authorName, raw.author?.global_name, raw.author?.username]);
    }
    for (const user of raw.mentions || []) {
      if (!ownBot(user.id)) this.learnPerson(where, user.id, [user.member?.nick, user.global_name, user.username]);
    }
    return {
      id: raw.id,
      at: Date.parse(raw.timestamp || "") || Date.now(),
      authorId: raw.author?.id,
      authorName: who.authorName,
      kind: who.kind,
      agentId: who.agentId || null,
      content,
      others,
    };
  }

  push(state, item) {
    if (this.brain.knowledge?.afterReset(item) === false) return false;
    if (state.seen.has(item.id)) return false;
    state.seen.add(item.id);
    state.history.push(item);
    const keep = this.store.settings.historySize;
    if (state.history.length > keep * 2) {
      const removed = state.history.splice(0, state.history.length - keep);
      for (const old of removed) state.seen.delete(old.id);
    }
    return true;
  }

  /** Load the channel's recent messages once; `exclude` keeps out the message being handled, which Discord may already list. */
  async ensureHistory(state, { exclude = null } = {}) {
    if (state.loaded) return;
    if (isWebRoom(state.id) || isTelegramChannel(state.id) || isSlackChannel(state.id) || this.dmAgentId(state.id)) {
      if (!state.loading) {
        const existing = state.history;
        state.history = [];
        state.seen = new Set();
        for (const item of [...this.store.recentMessages(state.id, this.store.settings.historySize), ...existing]) this.push(state, item);
        state.loading = this.slackBackfill(state, exclude)
          .catch((error) => this.log({ type: "error", channelId: state.id, text: `cronologia Slack: ${error.message}` }))
          .finally(() => { state.loaded = true; });
      }
      await state.loading;
      return;
    }
    if (!state.loading) {
      state.loading = this.discord.fetchMessages(state.id, this.store.settings.historySize)
        .catch(async (error) => {
          // A private channel the main bot cannot read: another agent's bot may be in it, and
          // only the agents whose bots are in it can speak there. A passing network error is not that.
          if ([401, 403, 404].includes(error.status) || /\b40[134]\b/.test(error.message)) state.mainBlind = true;
          const viaBot = await this.bots?.fetchMessages(state.id, this.store.settings.historySize);
          if (viaBot) return viaBot;
          throw error;
        })
        .then(async (messages) => {
          const archived = new Map(this.store.recentMessages(state.id, this.store.settings.historySize).map((item) => [item.id, item]));
          // A voice message comes back as the words it was heard as, not as its attachment.
          const items = [];
          let blank = 0;
          for (let raw of messages) {
            const kept = archived.get(raw.id);
            if (!kept && blankHumanMessage(raw)) raw = await this.readAsMentioned(raw, state.id) || raw;
            if (!discordConversationMessage(raw, kept)) continue;
            if (raw.id === exclude || this.arriving.has(raw.id)) continue;
            // A bot without Message Content reads other people's messages as empty: the archive keeps their words.
            const unread = !raw.content?.trim() && Boolean(kept?.content?.trim());
            if (unread) blank += 1;
            const item = { ...this.toItem(raw), ...(kept?.passive ? { passive: true } : {}), ...(kept?.voice || kept?.voiceOnly ? kept : {}), ...(unread ? { content: kept.content } : {}) };
            if (!kept && Date.now() - item.at < CATCH_UP_MS) await this.arrive(raw.id, () => this.hearDiscord(state, item, raw));
            items.push(item);
          }
          if (blank) this.log({ type: "warning", channelId: state.id, text: `cronologia: Discord ha dato ${blank} messaggi senza testo, le parole vengono dall'archivio` });
          // What was said in a voice call is never posted on Discord: the archive keeps it as the thread's context.
          const listed = new Set(items.map((item) => item.id));
          const calls = [...archived.values()].filter((item) => item.call?.id && !listed.has(item.id));
          const existing = state.history;
          state.history = [];
          state.seen = new Set();
          for (const item of [...items, ...calls, ...existing]) this.push(state, item);
          state.history.sort((a, b) => a.at - b.at);
        })
        .catch((error) => this.log({ type: "error", channelId: state.id, text: `history: ${error.message}` }))
        .finally(() => { state.loaded = true; });
    }
    await state.loading;
  }

  /**
   * The archive holds only what Cora heard: a thread written before an agent's app was
   * in the channel, or while Cora was away, is read from Slack once, as context only.
   */
  async slackBackfill(state, exclude = null) {
    const slack = slackIds(state.id);
    if (!slack || slack.channelId.startsWith("D") || !this.channels.on("slack")) return;
    const events = await this.slackHistory(slack.channelId, this.store.settings.historySize, slack.threadTs);
    if (!events?.length) return;
    const client = this.slack?.user ? this.slack : await this.skBots?.clientIn(slack.channelId) || this.slack;
    if (!client) return;
    const skip = exclude instanceof Set ? exclude : new Set(exclude ? [exclude] : []);
    let added = 0;
    for (const event of events) {
      if (slack.threadTs ? event.thread_ts !== slack.threadTs && event.ts !== slack.threadTs : event.thread_ts && event.thread_ts !== event.ts) continue;
      if (event.subtype && !SLACK_SUBTYPES.has(event.subtype)) continue;
      if (this.skBots?.isOwnMessage(event) || this.slack?.isOwnMessage(event) || this.skBots?.agentIdForBot(event.bot_id)) continue;
      const id = `sl_${slack.channelId}_${event.ts}`;
      if (skip.has(id) || this.arriving.has(id) || state.seen.has(id)) continue;
      // A thread's first message is archived with the channel: here it is context only.
      const opening = slack.threadTs && event.ts === slack.threadTs;
      if (!opening && this.store.hasMessage(id)) continue;
      const item = await this.slackItem({ ...event, channel: slack.channelId }, client, { images: false });
      if (!this.push(state, item)) continue;
      if (!this.store.hasMessage(id)) this.store.appendArchive(state.id, item);
      added += 1;
    }
    if (added) state.history.sort((a, b) => a.at - b.at);
  }

  /** The one agent a person's message names, when that agent has a bot of its own to read it with. */
  mentionedAgent(raw) {
    const targets = (raw.mentions || []).map((user) => this.bots?.agentIdForUser(user.id)).filter(Boolean);
    const agent = !raw.author?.bot && targets.length === 1 ? this.store.agent(targets[0]) : null;
    return agent?.enabled ? agent : null;
  }

  /**
   * Discord gives a bot without Message Content the words of a message only when it names that bot:
   * read a blank message that names an agent again with that agent's own bot, which sees its words.
   */
  async readAsMentioned(raw, channelId) {
    const agent = this.mentionedAgent(raw);
    const own = agent && this.bots?.client(agent.id);
    if (!own) return null;
    try {
      const message = await own.request("GET", `/channels/${channelId}/messages/${raw.id}`);
      return message?.content?.trim() ? { ...message, guild_id: message.guild_id || raw.guild_id } : null;
    } catch (error) {
      if (error.status !== 403 && error.status !== 404) this.log({ type: "warning", channelId, text: `rilettura del messaggio ${raw.id}: ${error.message}` });
      return null;
    }
  }

  async attachImages(item, raw) {
    const images = [];
    for (const attachment of raw.attachments || []) {
      if (!String(attachment.content_type || "").startsWith("image/") || attachment.size > IMAGE_LIMIT_BYTES) continue;
      try {
        const response = await fetch(attachment.url, { signal: AbortSignal.timeout(15000) });
        if (response.ok) images.push(Buffer.from(await response.arrayBuffer()).toString("base64"));
      } catch {}
      if (images.length >= 2) break;
    }
    if (images.length) item.images = images;
  }

  async onMessage(raw, viaAgentId = null) {
    if (encryptionRequired(this.store)) return;
    const guildId = raw.guild_id || this.channels.discordInfo(raw.channel_id)?.guildId;
    if (!guildId || !this.allowedGuild(guildId)) return;
    // Only real messages and replies: joins, pins, boosts and the like have no text for the agents.
    // A blank one that names an agent is a message this bot may not read: the named agent's bot reads it below.
    const target = this.mentionedAgent(raw);
    const unreadable = blankHumanMessage(raw) && target && viaAgentId !== target.id;
    if (!discordConversationMessage(raw) && !unreadable) return;
    if (this.discord.isOwnMessage(raw) || this.bots?.isOwnMessage(raw)) return;
    // What an agent's own bot posts is already in the history (Cora posted it); the gateway echo can arrive first.
    if (raw.author?.id && this.bots?.agentIdForUser(raw.author.id)) return;
    const state = this.state(raw.channel_id);
    if (state.seen.has(raw.id) || this.store.hasMessage(raw.id) || this.arriving.has(raw.id)) return;
    if (target && viaAgentId !== target.id) {
      // A different gateway is a wake-up signal. The addressed bot reads the message itself.
      // Its own gateway delivery can still win while the REST read is in flight.
      if (this.readingMentions.has(raw.id)) return;
      this.readingMentions.add(raw.id);
      try {
        const own = this.bots.client(target.id);
        if (!own) return;
        const message = await own.request("GET", `/channels/${state.id}/messages/${raw.id}`);
        await this.onMessage({ ...message, guild_id: guildId }, target.id);
      } catch (error) {
        if (error.status !== 403 && error.status !== 404) throw error;
      } finally {
        this.readingMentions.delete(raw.id);
      }
      return;
    }
    await this.arrive(raw.id, async () => {
      if (target && !this.channels.discordInfo(state.id)) await this.threadFor(target, state.id);
      await this.ensureHistory(state, { exclude: raw.id });
      const item = this.toItem(raw);
      if (item.kind === "owner" || item.kind === "human") {
        await this.attachImages(item, raw);
        await this.hearDiscord(state, item, raw);
      }
      await this.ingest(state, item);
    });
  }

  /** One delivery of a message at a time: while it is being read, another bot's copy is the same message. */
  async arrive(id, work) {
    if (this.arriving.has(id)) return;
    this.arriving.add(id);
    try {
      await work();
    } finally {
      this.arriving.delete(id);
    }
  }

  /** The languages a voice message here is likely in: the agents' own and the instance's. */
  languagesFor(state) {
    return [...new Set([...this.agentsFor(state.id).map((agent) => agent.voiceLanguage), this.store.settings.language || "it"].filter(Boolean))];
  }

  /**
   * A voice message, heard: Fish writes down what was said (Soniox only where Fish is not
   * connected) and the agents read those words where the attachment was. The message is
   * marked as spoken, and a spoken message gets a spoken answer. With neither it stays an attachment.
   * An audio file someone uploaded (a recording, a song) is not a voice message: it stays an
   * attachment the agents can download, its words are added beside it, and the answer is written.
   */
  async hear(state, item, { placeholder, filename, size = 0, read, file = false }) {
    if (item.kind !== "owner" && item.kind !== "human") return;
    const ears = this.callVoice?.speaks ? this.callVoice : this.voice?.enabled ? this.voice : null;
    if (!ears) return;
    let line;
    try {
      if (size > AUDIO_LIMIT_BYTES) throw new Error("è troppo lungo");
      const audio = await read();
      if (!audio?.length) throw new Error("non riesco a scaricarlo");
      const heard = await ears.transcribe(audio, { filename, languages: this.languagesFor(state), reference: item.id });
      item.spokenIn = heard.language;
      const words = heard.text.length > TRANSCRIPT_LIMIT ? `${heard.text.slice(0, TRANSCRIPT_LIMIT)}…` : heard.text;
      if (file) line = words ? `[trascrizione del file audio: «${words}»]` : "[file audio senza parole]";
      else line = words ? `[messaggio vocale: «${words}»]` : "[messaggio vocale senza parole]";
    } catch (error) {
      this.log({ type: "error", channelId: state.id, text: `${file ? "file audio" : "vocale"}: ${error.message}` });
      line = file
        ? `[file audio che non sono riuscito a trascrivere: ${error.message.slice(0, 160)}]`
        : `[messaggio vocale che non sono riuscito ad ascoltare: ${error.message.slice(0, 160)}]`;
    }
    if (file) {
      delete item.spokenIn;
      item.content = item.content.includes(placeholder) ? item.content.replace(placeholder, () => `${placeholder} ${line}`) : `${item.content} ${placeholder} ${line}`.trim();
      return;
    }
    item.voice = true;
    item.content = item.content.includes(placeholder) ? item.content.replace(placeholder, () => line) : `${item.content} ${line}`.trim();
    item.replyMode = await this.brain.voiceReplyMode(item.content, { channelId: state?.id || "" });
  }

  /** A Discord voice message, or an audio file uploaded to a message. */
  async hearDiscord(state, item, raw) {
    const attachments = raw.attachments || [];
    const spoken = Boolean(raw.flags & VOICE_MESSAGE);
    const audio = spoken ? attachments[0] : attachments.find((attachment) => isAudio(attachment.content_type));
    if (!audio?.url) return;
    await this.hear(state, item, {
      placeholder: `[allegato: ${audio.filename} ${audio.url}]`, filename: audio.filename, size: audio.size, file: !spoken,
      read: async () => {
        const response = await fetch(audio.url, { signal: AbortSignal.timeout(30000) });
        return response.ok ? Buffer.from(await response.arrayBuffer()) : null;
      },
    });
  }

  /**
   * A direct message to an agent's own bot: that one agent answers, in the DM,
   * as a private conversation. DMs need no server, so they are heard even where
   * the agent listens to no channel.
   */
  async onDirectMessage(agentId, raw) {
    if (encryptionRequired(this.store)) return;
    const agent = this.store.agent(agentId);
    if (!agent?.enabled) return;
    if (!discordConversationMessage(raw)) return;
    // Ignore bots and anything our own agents posted (the DM echoes the agent's own reply back).
    if (raw.author?.bot || this.bots?.agentIdForUser(raw.author?.id) || this.discord.isOwnMessage(raw)) return;
    this.dmAgent.set(raw.channel_id, agentId);
    const state = this.state(raw.channel_id);
    await this.arrive(raw.id, async () => {
      await this.ensureHistory(state);
      const item = this.toItem(raw);
      if (item.kind !== "owner" && item.kind !== "human") return;
      await this.attachImages(item, raw);
      await this.hearDiscord(state, item, raw);
      await this.ingest(state, item);
    });
  }

  /**
   * Run when the Discord connection comes up: messages written while Cora was
   * down are archived, and a recent human message nobody answered gets answered.
   */
  async catchUp() {
    if (this.channels.on("slack")) await this.catchUpSlack();
    if (!this.channels.on("discord")) return;
    // Also the channels only an agent's own bot sees: the main bot is not in them, the agents are.
    for (const channel of this.channels.known().filter((item) => item.kind === "discord")) {
      const state = this.state(channel.id);
      if (state.running || state.nextRoundAt) continue;
      state.loaded = false;
      state.loading = null;
      await this.ensureHistory(state);
      const missed = state.history.filter((item) => !this.store.hasMessage(item.id));
      for (const item of missed) this.store.appendArchive(state.id, item);
      await this.wakeIfMissed(state, missed);
    }
  }

  /** The last message nobody answered, when it is still recent, starts a round. */
  async wakeIfMissed(state, missed) {
    const last = state.history[state.history.length - 1];
    if (!last || !missed.includes(last) || Date.now() - last.at > CATCH_UP_MS) return;
    const human = ["owner", "human"].includes(last.kind);
    const botCall = last.kind === "bot" && this.agentsFor(state.id).some((agent) => tagged(last.content, agent.name));
    if (!human && !botCall) return;
    this.log({ type: "message", channelId: state.id, author: last.authorName, kind: last.kind, text: `(arrivato mentre ero spenta) ${last.content.slice(0, 280)}` });
    if (human) {
      await this.address(state, last);
      state.humanQueue.set(last.id, last);
    }
    state.generation += 1;
    state.ownerOrigin = last.kind === "owner";
    this.schedule(state, HUMAN_DEBOUNCE_MS);
  }

  /**
   * Who a human message is for: the agents it names, or else the ones the
   * human was just talking to. Addressed messages keep the others quiet.
   */
  async address(state, item) {
    const listening = this.agentsFor(state.id);
    const available = listening.filter((agent) => !this.brain.knowledge || this.brain.knowledge.acceptsMessage(agent, item, state.id));
    if (!state.focus) state.focus = this.engagements[state.id] || null;
    // Someone it may not take messages from does not end its conversation with the others.
    const kept = (state.focus?.ids || []).filter((id) => listening.some((agent) => agent.id === id) && !available.some((agent) => agent.id === id));
    if (state.focus) {
      const ids = state.focus.ids.filter((id) => available.some((agent) => agent.id === id));
      const turn = (state.focus.turn || ids).filter((id) => ids.includes(id));
      state.focus = { ...state.focus, ids, turn };
    }
    const previous = state.focus?.ids || [];
    if (item.threadHandoff?.agentId) {
      const targetId = item.threadHandoff.agentId;
      const accepted = available.some((agent) => agent.id === targetId);
      const ids = [...new Set([...previous, ...(accepted ? [targetId] : [])])].filter((id) => available.some((agent) => agent.id === id));
      const now = Number(item.at) || Date.now();
      const turn = accepted ? [targetId] : [];
      if (kept.length && !ids.length) state.focus = { ...state.focus, ids: kept, turn: kept };
      else state.focus = ids.length ? { ids: [...ids, ...kept], turn, at: now, remindedAt: 0, owner: item.kind === "owner" || Boolean(state.focus?.owner) } : null;
      this.saveEngagement(state.id, state.focus);
      item.addressed = accepted ? [targetId] : [];
      item.deaf = [];
      item.refused = [];
      item.handledBy = [];
      item.toOthers = false;
      item.disengaged = [];
      return;
    }
    const calls = (agent) => tagged(item.content, agent.name) || (item.voice && spokenTo(item.content, agent.name));
    // A pressed answer is called to the agent that offered it.
    const named = available.filter((agent) => calls(agent) || item.choiceFor === agent.id).map((agent) => agent.id);
    const candidates = available.filter((agent) => previous.includes(agent.id) || named.includes(agent.id));
    const addressedForExit = named.length ? candidates.filter((agent) => named.includes(agent.id)) : candidates;
    const windows = addressedForExit.length > 1 ? mentionWindows(item.content, addressedForExit) : new Map();
    const recipientsForExit = addressedForExit.filter((agent) => !keepsWorkingInThreads(windows.get(agent.id) || item.content));
    const decision = recipientsForExit.length ? await this.brain.disengagement({ message: item.content, agents: recipientsForExit, history: state.history.filter((entry) => entry.id !== item.id), reminded: Boolean(state.focus?.remindedAt), channelId: state.id }) : null;
    const exits = decision === null ? listenersLeaving(item.content, recipientsForExit) : recipientsForExit.filter((agent) => decision.includes(agent.id)).map((agent) => agent.id);
    // A "no" to the inactivity question lets go of whoever it was asked for, or of those it tags.
    const declined = decision === null && !exits.length && state.focus?.remindedAt && idleDecline(item.content) ? recipientsForExit.filter((agent) => previous.includes(agent.id)).map((agent) => agent.id) : [];
    const leaving = exits.length ? exits : declined;
    // The answer to an agent's question comes from whoever it asked: the owner, the person the agent belongs to,
    // or the person whose request it was. After a restart the question still open in this thread says who is waiting.
    if (!state.request) {
      const open = this.choices.open().findLast((record) => record.channelId === state.id);
      if (open) state.request = { agentId: open.agentId, at: Date.parse(open.askedAt), ...(open.personId ? { personId: open.personId } : {}) };
    }
    const askedBy = state.request ? this.store.agent(state.request.agentId) : null;
    const askedThem = Boolean(state.request?.personId && item.authorId && String(item.authorId) === state.request.personId && (item.kind === "owner" || item.kind === "human"));
    const asked = state.request && !item.others?.length && (item.kind === "owner" || this.ownsAgent(item, askedBy, state) || askedThem) ? state.request : null;
    if (asked) {
      state.request = null;
      if (!item.choiceFor) this.closeChoice((record) => record.agentId === asked.agentId && record.channelId === state.id, { answer: item.content, by: item.authorName, via: "text" });
    }
    const direct = roomAgentId(state.id) || this.dmAgentId(state.id);
    // In a thread opened in the app a message that names nobody is for the agents of the thread.
    const members = isAppThread(state.id) ? available.map((agent) => agent.id) : [];
    const inferred = lastCalled(state.history, available).filter((id) => previous.includes(id));
    const remembered = (state.focus?.turn || []).filter((id) => previous.includes(id));
    const partners = inferred.length ? inferred : (remembered.length ? remembered : previous);
    const recipients = named.length ? named : asked ? [asked.agentId] : partners.length ? partners : direct ? [direct] : members;
    const ids = [...new Set([...previous, ...recipients])].filter((id) => !leaving.includes(id) && available.some((agent) => agent.id === id));
    const now = Number(item.at) || Date.now();
    const turn = (named.length ? named : partners).filter((id) => ids.includes(id));
    if (kept.length && !ids.length) state.focus = { ...state.focus, ids: kept, turn: kept };
    else state.focus = ids.length ? { ids: [...ids, ...kept], turn, at: now, remindedAt: 0, owner: item.kind === "owner" || Boolean(state.focus?.owner) } : null;
    this.saveEngagement(state.id, state.focus);
    item.addressed = recipients.filter((id) => available.some((agent) => agent.id === id));
    // Called by name where they do not listen, or while switched off: they cannot answer, so Cora says why.
    item.deaf = direct || isAppThread(state.id) ? [] : this.store.agents().filter((agent) => !available.some((candidate) => candidate.id === agent.id) && calls(agent)).map((agent) => agent.id);
    // Of those, the ones that do listen here but may not take this person's messages.
    item.refused = item.deaf.filter((id) => listening.some((agent) => agent.id === id));
    item.handledBy = [...leaving];
    item.toOthers = !named.length && Boolean(item.others?.length);
    item.disengaged = leaving;
    for (const id of leaving) {
      this.acknowledge(state, id, [...state.humanQueue.keys()]);
      const agent = this.store.agent(id);
      if (agent) await this.postAs(agent, state, this.store.settings.language === "en" ? "I have stopped listening to this conversation." : "Ho smesso di ascoltare questa conversazione.", undefined, undefined, { passive: true, ...this.replyDelivery(item) }).catch((error) => this.log({ type: "error", agentId: id, channelId: state.id, text: `disingaggio: ${error.message}` }));
    }
  }

  acknowledge(state, agentId, ids) {
    for (const id of ids) {
      const item = state.humanQueue.get(id);
      if (!item || (item.addressed?.length && !item.addressed.includes(agentId))) continue;
      item.handledBy ??= [];
      if (!item.handledBy.includes(agentId)) item.handledBy.push(agentId);
      if (!item.addressed?.length || item.addressed.every((recipient) => item.handledBy.includes(recipient) || !this.store.agent(recipient)?.enabled)) state.humanQueue.delete(id);
    }
  }

  async checkEngagements(now = Date.now()) {
    this.releaseIdleEngagements(now);
    const minutes = this.store.settings.conversationIdleMinutes;
    if (minutes === null) return;
    const inactivityMs = minutes * 60000;
    for (const [channelId, focus] of Object.entries(this.engagements)) {
      if (!focus?.ids?.length || focus.remindedAt || now - focus.at < inactivityMs || this.reminding.has(channelId) || !this.channels.isActive(channelId)) continue;
      const channel = this.channelMeta(channelId);
      if (channel.guildId && !this.allowedGuild(channel.guildId)) continue;
      this.reminding.add(channelId);
      try {
        for (const id of focus.ids) {
          const agent = this.agentsFor(channelId).find((candidate) => candidate.id === id);
          if (!agent) continue;
          // An agent at work in this conversation is not idle here; work elsewhere does not postpone the question.
          if (this.states.get(channelId)?.working?.has(agent.id) || this.threadWork.has(channelId, agent.id)) continue;
          if (transportOf(channelId) === "discord" && !this.dmAgentId(channelId) && this.bots && !await this.bots.canRead(agent, channelId)) continue;
          if (this.engagements[channelId] !== focus || this.store.settings.conversationIdleMinutes !== minutes) break;
          const hours = this.store.settings.conversationReleaseHours;
          const text = withPromptLanguage(this.brain.agentLanguage(agent), () => hours ? L`Sono passati ${minutes} minuti dall'ultimo messaggio. Devo rimanere in ascolto di questa conversazione? Resto collegato finché non mi chiedi di uscire o finché nessuno scrive per ${hours} ore; dopo basta chiamarmi.` : L`Sono passati ${minutes} minuti dall'ultimo messaggio. Devo rimanere in ascolto di questa conversazione? Resto collegato finché non mi chiedi esplicitamente di uscire.`);
          try { await this.postAs(agent, this.state(channelId), text, undefined, undefined, { passive: true }); }
          finally {
            // A question that cannot be delivered counts as asked: it waits for the next message instead of retrying every minute.
            if (this.engagements[channelId] === focus) {
              focus.remindedAt = now;
              this.store.setValue("conversationEngagements", this.engagements);
            }
          }
          break;
        }
      } catch (error) { this.log({ type: "error", channelId, text: `ascolto: ${error.message}` }); }
      finally { this.reminding.delete(channelId); }
    }
  }

  /** A conversation silent for the configured hours lets its agents go, without a word: it moves to the history, and calling an agent there engages it again. */
  releaseIdleEngagements(now = Date.now()) {
    const hours = this.store.settings.conversationReleaseHours;
    if (hours === null || hours === undefined) return [];
    const released = [];
    for (const [channelId, focus] of Object.entries(this.engagements)) {
      if (!focus?.ids?.length || now - focus.at < hours * 3600000 || this.reminding.has(channelId)) continue;
      const state = this.states.get(channelId);
      if (state?.running || state?.pending || focus.ids.some((id) => state?.working?.has(id) || this.threadWork.has(channelId, id))) continue;
      const reason = withPromptLanguage(this.store.settings.language, () => L`Piano archiviato dopo lo sgancio per inattività.`);
      this.store.plans.archiveIdle(channelId, focus.ids, reason, now);
      delete this.engagements[channelId];
      if (state) state.focus = null;
      released.push(channelId);
      this.log({ type: "agent", channelId, text: `smette di ascoltare ${this.channelMeta(channelId)?.name || channelId} dopo ${hours} ore senza messaggi` });
    }
    if (released.length) this.store.setValue("conversationEngagements", this.engagements);
    return released;
  }

  /** Human routing is serialized before the message becomes visible to working agents. */
  async ingest(state, item) {
    const pending = state.ingesting || Promise.resolve();
    const ingestion = pending.catch(() => {}).then(async () => {
      if (state.seen.has(item.id)) return;
      const human = item.kind === "owner" || item.kind === "human";
      if (human) await this.address(state, item);
      if (!this.push(state, item)) return;
      this.store.appendArchive(state.id, item);
      this.log({ type: "message", channelId: state.id, author: item.authorName, kind: item.kind, text: item.content.slice(0, 300) });
      if (human && item.deaf?.length) this.offerListening(state, item).catch((error) => this.log({ type: "error", channelId: state.id, text: `ascolto: ${error.message}` }));
      if (human) {
        if (item.addressed.some((id) => !item.handledBy.includes(id)) || (!item.disengaged.length && (roomAgentId(state.id) || this.dmAgentId(state.id)))) state.humanQueue.set(item.id, item);
        state.generation += 1;
        state.ownerOrigin = item.kind === "owner";
        this.schedule(state, item.threadHandoff ? 0 : HUMAN_DEBOUNCE_MS);
      } else if (item.kind === "bot") {
        const called = this.agentsFor(state.id).some((agent) => tagged(item.content, agent.name));
        if (called) state.ownerOrigin = false;
        if (called) this.schedule(state, HUMAN_DEBOUNCE_MS);
      }
    });
    state.ingesting = ingestion;
    this.brain.incoming?.set(state.id, ingestion);
    try { await ingestion; }
    finally { if (this.brain.incoming?.get(state.id) === ingestion) this.brain.incoming.delete(state.id); }
  }

  /* ---------- Telegram ---------- */
  isTelegramOwner(userId) {
    const owners = this.store.settings.telegramOwnerIds;
    return !owners.length || owners.includes(String(userId));
  }

  /** Until an owner is set, the person in a private chat or the group's creator becomes it. */
  async claimTelegramOwner(chat, from, client = this.telegram) {
    if (this.store.settings.telegramOwnerIds.length || !from?.id) return;
    let ownerId = null;
    if (chat.type === "private") ownerId = String(from.id);
    else {
      try {
        const admins = await client.request("getChatAdministrators", { chat_id: chat.id });
        const creator = admins.find((member) => member.status === "creator");
        if (creator) ownerId = String(creator.user.id);
      } catch {}
    }
    if (!ownerId || this.store.settings.telegramOwnerIds.length) return;
    this.store.updateSettings({ telegramOwnerIds: [ownerId] });
    this.log({ type: "settings", text: `proprietario Telegram impostato (${chat.type === "private" ? "chat privata" : "creatore del gruppo"})` });
  }

  telegramText(message) {
    const parts = [];
    let text = message.text || message.caption || "";
    const entities = message.entities || message.caption_entities || [];
    for (const entity of [...entities].sort((a, b) => b.offset - a.offset)) {
      if (entity.type !== "mention") continue;
      const handle = text.slice(entity.offset, entity.offset + entity.length);
      const agentId = this.tgBots?.agentIdForUsername(handle);
      const agent = agentId && this.store.agent(agentId);
      if (agent) text = `${text.slice(0, entity.offset)}@${agent.name}${text.slice(entity.offset + entity.length)}`;
    }
    if (text) parts.push(text);
    if (message.photo) parts.push("[foto]");
    if (message.document) parts.push(`[allegato: ${message.document.file_name || "file"}]`);
    if (message.voice) parts.push("[messaggio vocale]");
    if (message.audio) parts.push(`[file audio: ${message.audio.file_name || "audio"}]`);
    if (message.video || message.video_note) parts.push("[video]");
    if (message.sticker) parts.push(`[sticker ${message.sticker.emoji || ""}]`.replace(" ]", "]"));
    if (message.location) parts.push(`[posizione: ${message.location.latitude}, ${message.location.longitude}]`);
    const ref = message.reply_to_message;
    if (ref && (ref.text || ref.caption)) {
      let who = userName(ref.from);
      let quoted = String(ref.text || ref.caption);
      const ownBot = this.tgBots?.agentIdForUser(ref.from?.id);
      if (ownBot) who = this.store.agent(ownBot)?.name || who;
      else if (ref.from?.id && String(ref.from.id) === String(this.telegram.user?.id)) {
        const [first, ...rest] = quoted.split("\n");
        if (this.store.agents().some((agent) => agent.name === first)) {
          who = first;
          quoted = rest.join("\n");
        }
      }
      parts.unshift(`(in risposta a ${who}: "${quoted.slice(0, 160)}")`);
    }
    return parts.join(" ").slice(0, 3000) || "(messaggio vuoto)";
  }

  /**
   * A Telegram message, heard by the main bot or by an agent's own bot. A private chat with an
   * agent's bot is a conversation only that agent answers (tg:<chat>@<agent>); a group is heard
   * by any of them, once.
   */
  async onTelegramMessage(message, viaAgentId = null) {
    if (encryptionRequired(this.store)) return;
    if (!this.channels.on("telegram") || !message?.chat) return;
    const chatId = String(message.chat.id);
    const privateWith = viaAgentId && message.chat.type === "private" ? viaAgentId : null;
    if (!privateWith && !this.store.settings.telegramChatIds.includes(chatId)) return;
    const client = (viaAgentId && this.tgBots?.client(viaAgentId)) || this.telegram;
    const from = message.from || {};
    if (from.is_bot && (String(from.id) === String(this.telegram.user?.id) || this.tgBots?.agentIdForUser(from.id))) return;
    if (privateWith && !this.store.agent(privateWith)?.enabled) return;
    // Anyone can write to an agent's bot: a private chat with one never makes its writer the
    // owner, nor counts as the owner's while none is set. The owner's own chats are chosen in Settings.
    if (!privateWith) await this.claimTelegramOwner(message.chat, from, client);
    const channelId = telegramChannel(chatId, privateWith || "");
    if (privateWith) this.dmAgent.set(channelId, privateWith);
    const state = this.state(channelId);
    await this.ensureHistory(state);
    const owner = this.isTelegramOwner(from.id) && !(privateWith && !this.store.settings.telegramOwnerIds.length);
    const kind = from.is_bot ? "bot" : owner ? "owner" : "human";
    const item = {
      id: `tg_${chatId}${privateWith ? `@${privateWith}` : ""}_${message.message_id}`,
      at: (message.date || Date.now() / 1000) * 1000,
      authorId: String(from.id || ""),
      authorName: userName(from),
      kind,
      agentId: null,
      content: this.telegramText(message),
    };
    if (kind === "owner" || kind === "human") {
      for (const source of [message, message.reply_to_message].filter(Boolean)) {
        const document = source.document;
        const imageDocument = document && (/^image\/(?:png|jpe?g|webp|gif)$/i.test(document.mime_type || "") || /\.(?:png|jpe?g|webp|gif)$/i.test(document.file_name || ""));
        if (!source.photo?.length && !imageDocument) continue;
        const picture = source.photo?.length
          ? [...source.photo].sort((a, b) => (b.file_size || b.width * b.height || 0) - (a.file_size || a.width * a.height || 0)).find((size) => !size.file_size || size.file_size <= IMAGE_LIMIT_BYTES)
          : !document.file_size || document.file_size <= IMAGE_LIMIT_BYTES ? document : null;
        const data = picture?.file_id && await client.download(picture.file_id, IMAGE_LIMIT_BYTES).catch(() => null);
        if (data && imageMime(data)) (item.images ||= []).push(data.toString("base64"));
        else item.content += " [Cora: immagine non disponibile: download non riuscito, file troppo grande o formato non supportato. Non inventarne il contenuto.]";
      }
    }
    const audio = message.voice || message.audio;
    if (audio?.file_id) {
      await this.hear(state, item, {
        placeholder: message.voice ? "[messaggio vocale]" : `[file audio: ${audio.file_name || "audio"}]`,
        filename: message.voice ? "voice.ogg" : audio.file_name || "audio.mp3", size: audio.file_size, file: !message.voice,
        read: () => client.download(audio.file_id, AUDIO_LIMIT_BYTES),
      });
    }
    await this.ingest(state, item);
  }

  /**
   * One of the answers an agent offered with ask_owner, pressed on Telegram: like on Discord it
   * reaches that agent as the presser's message, and the keyboard gives way to the answer chosen.
   * The press arrives at the bot that posted the question, the main one or the agent's own.
   */
  async onTelegramChoice(query, viaAgentId = null) {
    const data = String(query?.data || "");
    const match = /^cora:choice:(ag_[a-f0-9]{12}):(\d)$/.exec(data);
    const message = query?.message;
    if (!match || !message?.chat) return;
    const client = (viaAgentId && this.tgBots?.client(viaAgentId)) || this.telegram;
    this.pressed ??= new Set();
    if (query.id && this.pressed.has(`tg:${query.id}`)) return;
    if (query.id) { this.pressed.add(`tg:${query.id}`); if (this.pressed.size > 500) this.pressed.delete(this.pressed.values().next().value); }
    const english = this.store.settings.language === "en";
    const toast = (text) => client.request("answerCallbackQuery", { callback_query_id: query.id, ...(text ? { text } : {}) }).catch(() => {});
    if (encryptionRequired(this.store) || !this.channels.on("telegram")) return toast();
    const chatId = String(message.chat.id);
    const privateWith = viaAgentId && message.chat.type === "private" ? viaAgentId : null;
    if (!privateWith && !this.store.settings.telegramChatIds.includes(chatId)) return toast();
    const agent = this.store.agent(match[1]);
    if (!agent || (privateWith && privateWith !== agent.id)) return toast(english ? "That agent is no longer here." : "Questo agente non c'è più.");
    const from = query.from || {};
    if (from.is_bot) return toast();
    const channelId = telegramChannel(chatId, privateWith || "");
    if (privateWith) this.dmAgent.set(channelId, privateWith);
    const state = this.state(channelId);
    const owner = this.isTelegramOwner(from.id) && !(privateWith && !this.store.settings.telegramOwnerIds.length);
    const kind = owner ? "owner" : "human";
    const authorName = userName(from);
    if (kind !== "owner" && !this.authorized({ kind, authorId: String(from.id || "") }, agent, state)) {
      return toast(english ? `Only the owner or someone allowed to work with ${agent.name} can answer.` : `Può rispondere solo il proprietario o chi ha il permesso di far lavorare ${agent.name}.`);
    }
    const buttons = (message.reply_markup?.inline_keyboard || []).flat();
    const label = String(buttons.find((button) => button.callback_data === data)?.text || "").trim();
    if (!label) return toast(english ? "That answer is no longer available." : "Questa risposta non è più disponibile.");
    await toast();
    // The question keeps its formatting: the answer is appended after it, so its entities still fit.
    const question = String(message.text ?? message.caption ?? "");
    const chosen = `\n→ ${label}`;
    const text = `${question}${chosen} (${authorName})`;
    const entities = [...(message.entities || message.caption_entities || []), { type: "bold", offset: question.length + 3, length: label.length }];
    const edit = message.text !== undefined
      ? client.request("editMessageText", { chat_id: message.chat.id, message_id: message.message_id, text: text.slice(0, 4096), entities, link_preview_options: { is_disabled: true } })
      : client.request("editMessageCaption", { chat_id: message.chat.id, message_id: message.message_id, caption: text.slice(0, 1024), caption_entities: entities });
    await edit.catch(() => client.request("editMessageReplyMarkup", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {}));
    this.closeButtonChoice(agent.id, channelId, "messageId", message.message_id, { answer: label, by: authorName, via: "telegram" });
    this.log({ type: "message", agentId: agent.id, channelId, text: `${authorName} ha scelto «${label}» per ${agent.name}` });
    await this.ensureHistory(state);
    await this.ingest(state, {
      id: `tg_${chatId}${privateWith ? `@${privateWith}` : ""}_cb${query.id}`,
      at: Date.now(),
      authorId: String(from.id || ""),
      authorName,
      kind,
      agentId: null,
      content: label,
      choiceFor: agent.id,
    });
  }

  /**
   * One of the answers an agent offered with ask_owner, pressed on Slack: like on Discord and Telegram it
   * reaches that agent as the presser's message, and the buttons give way to the answer chosen. Slack
   * delivers the press to the app that posted the question, over its own socket.
   */
  async onSlackChoice(payload, viaAgentId = null) {
    const action = (payload?.actions || []).find((entry) => /^cora:choice:/.test(String(entry?.action_id || "")));
    const match = /^cora:choice:(ag_[a-f0-9]{12}):(\d)$/.exec(String(action?.action_id || ""));
    const message = payload?.message;
    const channel = String(payload?.channel?.id || payload?.container?.channel_id || "");
    if (!match || !message?.ts || !channel) return;
    const client = (viaAgentId && this.skBots?.client(viaAgentId)) || this.slack;
    if (!client?.user) return;
    const key = `sl:${channel}:${message.ts}:${action.action_ts || payload.trigger_id || ""}`;
    this.pressed ??= new Set();
    if (this.pressed.has(key)) return;
    this.pressed.add(key);
    if (this.pressed.size > 500) this.pressed.delete(this.pressed.values().next().value);
    const english = this.store.settings.language === "en";
    const user = payload.user || {};
    const threadTs = message.thread_ts && message.thread_ts !== message.ts ? message.thread_ts : "";
    const notice = (text) => client.request("chat.postEphemeral", { channel, user: user.id, text, ...(threadTs ? { thread_ts: threadTs } : {}) }).catch(() => {});
    if (encryptionRequired(this.store) || !this.channels.on("slack") || !user.id) return;
    const direct = isDirectChannel(channel);
    const privateWith = direct ? viaAgentId : null;
    if (direct ? !privateWith : !this.store.settings.slackChannelIds.includes(channel)) return;
    const agent = this.store.agent(match[1]);
    if (!agent || (privateWith && privateWith !== agent.id)) return notice(english ? "That agent is no longer here." : "Questo agente non c'è più.");
    const channelId = slackChannel(channel, threadTs);
    if (privateWith) this.dmAgent.set(channelId, privateWith);
    const state = this.state(channelId);
    const kind = this.isSlackOwner(user.id) ? "owner" : "human";
    if (kind !== "owner" && !this.authorized({ kind, authorId: String(user.id) }, agent, state)) {
      return notice(english ? `Only the owner or someone allowed to work with ${agent.name} can answer.` : `Può rispondere solo il proprietario o chi ha il permesso di far lavorare ${agent.name}.`);
    }
    const blocks = message.blocks || [];
    const button = blocks.flatMap((block) => block.type === "actions" ? block.elements || [] : []).find((element) => element.action_id === action.action_id);
    const label = String(button?.text?.text || "").trim();
    if (!label) return notice(english ? "That answer is no longer available." : "Questa risposta non è più disponibile.");
    const authorName = await client.userName(user.id);
    // The question keeps its words; the buttons give way to the answer and who chose it.
    const sections = blocks.filter((block) => block.type !== "actions");
    const chosen = `→ *${escapeSlack(label)}* (${escapeSlack(authorName)})`;
    await client.request("chat.update", {
      channel, ts: message.ts,
      text: `${message.text || ""}\n${chosen}`.slice(0, 3900),
      blocks: [...sections, { type: "section", text: { type: "mrkdwn", text: chosen } }],
    }).catch((error) => this.log({ type: "warning", agentId: agent.id, channelId, text: `pulsante Slack: la domanda non si aggiorna (${error.slack || error.message})` }));
    this.closeButtonChoice(agent.id, channelId, "ts", message.ts, { answer: label, by: authorName, via: "slack" });
    this.log({ type: "message", agentId: agent.id, channelId, text: `${authorName} ha scelto «${label}» per ${agent.name}` });
    await this.ensureHistory(state);
    await this.ingest(state, {
      id: `sl_${channel}_cb${String(action.action_ts || Date.now()).replace(/\D/g, "")}`,
      at: Date.now(),
      authorId: String(user.id),
      authorName,
      kind,
      agentId: null,
      content: label,
      choiceFor: agent.id,
    });
  }

  /* ---------- Slack ---------- */
  isSlackOwner(userId) {
    const owners = this.store.settings.slackOwnerIds;
    return !owners.length || owners.includes(String(userId));
  }

  /** Until an owner is set, the workspace's own owner takes the role the first time they write. */
  async claimSlackOwner(event, client) {
    if (this.store.settings.slackOwnerIds.length || !event.user) return;
    const info = await client.userInfo(event.user).catch(() => null);
    if (!info?.owner || this.store.settings.slackOwnerIds.length) return;
    this.store.updateSettings({ slackOwnerIds: [String(event.user)] });
    this.log({ type: "settings", text: `proprietario Slack impostato (${info.name})` });
  }

  /** Slack writes ids where people read names: mentions, channels and links come back as words. */
  async slackWords(raw, client, where = "") {
    let text = String(raw || "");
    for (const [match, userId] of [...text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)]) {
      const agentId = this.skBots?.agentIdForUser(userId);
      const name = agentId ? this.store.agent(agentId)?.name : await client.userName(userId);
      if (name && !agentId && where) this.learnPerson(where, userId, [name]);
      if (name) text = text.split(match).join(`@${name}`);
    }
    return text
      .replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1")
      .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "$2 ($1)")
      .replace(/<(https?:\/\/[^>]+)>/g, "$1")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
      .trim();
  }

  /**
   * A forwarded message, or a Slack message link Slack unfolds, has no text of its own:
   * its words, author and files travel in an attachment.
   */
  async slackText(event, client) {
    const parts = [];
    const where = event.channel ? `sl:${event.channel}` : "";
    const text = await this.slackWords(event.text, client, where);
    if (text) parts.push(text);
    for (const file of event.files || []) parts.push(slackFileLabel(file));
    for (const shared of slackShares(event)) {
      const words = await this.slackWords(shared.text, client, where) || (shared.files?.length ? "" : String(shared.fallback || "").trim());
      const body = [words, ...(shared.files || []).map(slackFileLabel)].filter(Boolean).join(" ");
      const author = shared.author_name || shared.author_subname || "";
      parts.push(`[messaggio inoltrato${author ? ` di ${author}` : ""}: ${body || "senza testo"}]`);
    }
    return parts.join(" ").slice(0, 3000) || "(messaggio vuoto)";
  }

  async slackItem(event, client, { images = true } = {}) {
    const bot = Boolean(event.bot_id || event.subtype === "bot_message");
    const item = {
      id: `sl_${event.channel}_${event.ts}`,
      at: Math.round(Number(event.ts) * 1000) || Date.now(),
      authorId: String(event.user || event.bot_id || ""),
      authorName: bot ? String(event.username || "bot") : await client.userName(event.user),
      kind: bot ? "bot" : this.isSlackOwner(event.user) ? "owner" : "human",
      agentId: null,
      content: await this.slackText(event, client),
    };
    const files = [...(event.files || []), ...slackShares(event).flatMap((shared) => shared.files || [])];
    // A message heard brings its first picture when a person sent it; a thread being read brings as many as asked, from anyone.
    const wanted = images === true ? (item.kind === "owner" || item.kind === "human" ? 1 : 0) : Math.max(0, Math.floor(Number(images) || 0));
    const pictures = files.filter((file) => String(file.mimetype || "").startsWith("image/") && (!file.size || file.size <= IMAGE_LIMIT_BYTES)).slice(0, wanted);
    const data = [];
    for (const picture of pictures) {
      const bytes = await client.download(picture, IMAGE_LIMIT_BYTES).catch(() => null);
      if (bytes) data.push(bytes.toString("base64"));
    }
    if (data.length) item.images = data;
    return item;
  }

  /** A Slack audio clip (or audio file), read with the token of the app that heard it. */
  async hearSlack(state, item, event, client) {
    const audio = (event.files || []).find(slackAudio);
    if (!audio) return;
    await this.hear(state, item, { placeholder: slackAudioLabel(audio), filename: audio.name || "audio.webm", size: audio.size, file: !slackClip(audio), read: () => client.download(audio, AUDIO_LIMIT_BYTES) });
  }

  /**
   * A message in a Slack conversation, delivered by whichever agent's app is in
   * it: in a private channel only those agents can answer. A reply inside a
   * thread belongs to that thread, where agents speak only when summoned.
   */
  async onSlackMessage(event, viaAgentId = null) {
    if (encryptionRequired(this.store)) return;
    if (!this.channels.on("slack") || !event?.channel) return;
    // Edits, deletions, joins and the rest carry no new words for the agents.
    if (event.subtype && !SLACK_SUBTYPES.has(event.subtype)) return;
    if (!this.store.settings.slackChannelIds.includes(event.channel)) return;
    const client = (viaAgentId && this.skBots?.client(viaAgentId)) || this.slack;
    if (!client?.user) return;
    // What our own apps post is already in the history: the socket echoes it back.
    if (this.skBots?.isOwnMessage(event) || this.slack?.isOwnMessage(event) || this.skBots?.agentIdForBot(event.bot_id)) return;
    const threadTs = event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : "";
    const state = this.state(slackChannel(event.channel, threadTs));
    const id = `sl_${event.channel}_${event.ts}`;
    // Every app in the channel hears the same message: the first delivery wins.
    if (state.seen.has(id) || this.store.hasMessage(id)) return;
    await this.arrive(id, async () => {
      await this.ensureHistory(state, { exclude: id });
      await this.claimSlackOwner(event, client);
      const item = await this.slackItem(event, client);
      await this.hearSlack(state, item, event, client);
      await this.ingest(state, item);
    });
  }

  /** A direct message to an agent's own Slack app: a private conversation only that agent answers. */
  async onSlackDirect(agentId, event) {
    if (encryptionRequired(this.store)) return;
    if (!this.channels.on("slack") || !event?.channel) return;
    const agent = this.store.agent(agentId);
    if (!agent?.enabled) return;
    if (event.subtype && event.subtype !== "file_share") return;
    const client = this.skBots?.client(agentId);
    if (!client || event.bot_id || this.skBots?.isOwnMessage(event)) return;
    const id = slackChannel(event.channel);
    this.dmAgent.set(id, agentId);
    const state = this.state(id);
    if (state.seen.has(`sl_${event.channel}_${event.ts}`) || this.store.hasMessage(`sl_${event.channel}_${event.ts}`)) return;
    await this.ensureHistory(state, { exclude: `sl_${event.channel}_${event.ts}` });
    const item = await this.slackItem(event, client);
    if (item.kind !== "owner" && item.kind !== "human") return;
    await this.hearSlack(state, item, event, client);
    await this.ingest(state, item);
  }

  /**
   * Slack delivers only what happens while the socket is open: on connect, pick
   * up what was missed, in the channels and in the threads that moved meanwhile.
   */
  async catchUpSlack() {
    await this.channels.refreshSlackCatalog().catch(() => {});
    const client = this.slack?.user ? this.slack : this.skBots?.client(this.store.agents()[0]?.id) || this.slack;
    for (const channel of this.channels.list()) {
      const info = this.channels.info(channel.id);
      if (!info?.channelId || info.threadTs) continue;
      const messages = await this.slackHistory(info.channelId, this.store.settings.historySize);
      if (!messages?.length) continue;
      await this.catchUpSlackConversation(channel.id, info.channelId, messages.filter((event) => !event.thread_ts || event.thread_ts === event.ts), client);
      const since = Date.now() - SLACK_THREAD_CATCH_UP_MS;
      const moved = messages.filter((event) => event.reply_count && Number(event.latest_reply) * 1000 > since);
      for (const parent of moved) {
        const replies = await this.slackHistory(info.channelId, this.store.settings.historySize, parent.ts);
        const missed = (replies || []).filter((event) => event.ts !== parent.ts && event.thread_ts === parent.ts);
        if (missed.length) await this.catchUpSlackConversation(slackChannel(info.channelId, parent.ts), info.channelId, missed, client);
      }
    }
  }

  async catchUpSlackConversation(id, channelId, events, client) {
    const state = this.state(id);
    if (state.running || state.nextRoundAt) return;
    // What is being caught up must stay new here, so that someone answers it.
    await this.ensureHistory(state, { exclude: new Set(events.map((event) => `sl_${channelId}_${event.ts}`)) });
    const missed = [];
    for (const event of events) {
      if (event.subtype && !SLACK_SUBTYPES.has(event.subtype)) continue;
      if (this.skBots?.isOwnMessage(event) || this.slack?.isOwnMessage(event) || this.skBots?.agentIdForBot(event.bot_id)) continue;
      const item = await this.slackItem({ ...event, channel: channelId }, client);
      if (state.seen.has(item.id) || this.store.hasMessage(item.id) || !this.push(state, item)) continue;
      this.store.appendArchive(state.id, item);
      missed.push(item);
    }
    if (!missed.length) return;
    state.history.sort((a, b) => a.at - b.at);
    await this.wakeIfMissed(state, missed);
  }

  /** Recent messages of a Slack conversation, read by any app that is in it. */
  async slackHistory(channelId, limit, threadTs = "", latest = "") {
    if (this.slack?.user) {
      try { return await this.slack.fetchMessages(channelId, limit, threadTs, latest); } catch {}
    }
    return this.skBots?.fetchMessages(channelId, limit, threadTs, latest) || null;
  }

  schedule(state, delay) {
    clearTimeout(state.timer);
    state.nextRoundAt = Date.now() + delay;
    state.timer = setTimeout(() => {
      state.nextRoundAt = 0;
      this.runRound(state);
    }, delay);
  }

  /** True when no channel has a round running or scheduled, and no agent is still working. */
  quiet() {
    return !this.threadWork.size && [...this.states.values()].every((state) => !state.running && !state.nextRoundAt && !state.pending && !state.working?.size);
  }

  /** True while the agent is on a task anywhere: its own work is not silence. */
  /** Any message in the conversation restarts the inactivity interval, the agent's own included. */
  restartInactivity(state, agentId, at) {
    const focus = state.focus;
    if (!focus?.ids?.includes(agentId)) return;
    focus.at = at;
    this.saveEngagement(state.id, focus);
  }

  async runRound(state) {
    if (state.running) {
      state.pending = true;
      return;
    }
    state.running = true;
    try {
      // Agents on a long task keep working after this; the channel answers the others meanwhile.
      const round = this.round(state).catch((error) => this.log({ type: "error", channelId: state.id, text: `round: ${error.message}` }));
      await Promise.race([round, sleep(this.releaseAfterMs)]);
    } finally {
      state.running = false;
      if (state.pending) {
        state.pending = false;
        this.schedule(state, 300);
      }
    }
  }

  pickCandidates(state, last, agents) {
    if (last.toOthers) return { forced: [], optional: [] };
    const fromHuman = last.kind === "owner" || last.kind === "human";
    const pool = agents.filter((agent) => agent.id !== last.agentId && !last.handledBy?.includes(agent.id) && !last.disengaged?.includes(agent.id));
    // In a room or a DM of one agent, whatever a person writes is for it.
    if (fromHuman && (roomAgentId(state.id) || this.dmAgentId(state.id))) return { forced: pool, optional: [] };
    // Everywhere else an agent speaks only when called, in a channel as in a thread: named by a person (or still in
    // the conversation that person is having with it), called directly by another agent or bot. Nobody called,
    // nobody answers; colleague calls are reviewed for progress before another worker starts.
    return { forced: pool.filter((agent) => (fromHuman ? last.addressed?.includes(agent.id) : (last.handoffResult ? last.addressed?.includes(agent.id) : colleagueCalled(last.content, agent.name)))), optional: [] };
  }

  async round(state) {
    state.working ??= new Set();
    await this.brain.settleChannel(state.id);
    // An agent still on a task gets new messages through its inbox, never a second turn.
    let eligible = this.agentsFor(state.id);
    if (transportOf(state.id) === "discord" && !this.dmAgentId(state.id) && this.bots) {
      const access = await Promise.allSettled(eligible.map((agent) => this.bots.canRead(agent, state.id, { requireOwn: state.mainBlind })));
      eligible = eligible.filter((agent, index) => access[index].status === "fulfilled" && access[index].value);
    }
    // A message that calls nobody is for nobody, except in a room or a DM of one agent.
    const direct = Boolean(roomAgentId(state.id) || this.dmAgentId(state.id));
    for (const [id, item] of state.humanQueue) {
      if (item.planReady && !this.readyPlanCurrent(state, item, item.addressed[0])) {
        state.humanQueue.delete(id);
        continue;
      }
      for (const recipient of item.addressed || []) {
        if (!eligible.some((agent) => agent.id === recipient)) this.acknowledge(state, recipient, [id]);
      }
      if (item.toOthers || (!direct && !item.addressed?.length)
        || (item.addressed?.length && item.addressed.every((id) => item.handledBy?.includes(id)))) state.humanQueue.delete(id);
    }
    const agents = eligible.filter((agent) => !state.working.has(agent.id));
    if (!agents.length) return;
    const pending = [...state.humanQueue.values()];
    const available = (item) => agents.some((agent) => (!item.addressed?.length || item.addressed.includes(agent.id)) && !item.handledBy?.includes(agent.id));
    const queued = pending.find((item) => !item.planReady && available(item)) || pending.find(available);
    if (pending.length && !queued) return;
    const last = queued || state.history[state.history.length - 1];
    if (!last || last.passive) return;
    const { forced, optional } = this.pickCandidates(state, last, agents.filter((agent) => !this.brain.knowledge || this.brain.knowledge.acceptsMessage(agent, last, state.id)));
    if (!forced.length && !optional.length) return;

    const generation = state.generation;
    const channel = this.turnChannel(state.id);
    const snapshot = state.history.slice(-this.store.settings.historySize);
    const limitOptional = Math.max(0, this.store.settings.maxRepliesPerRound - forced.length);
    let postedOptional = 0;
    let posted = 0;
    let queue = Promise.resolve();

    const typeNow = () => this.typing(state.id, [...forced, ...optional]);
    const typing = setInterval(typeNow, 8000);
    typeNow();
    const turn = async (agent, isForced) => {
      state.working.add(agent.id);
      if (last.kind === "agent" && state.focus?.ids.includes(last.agentId) && !state.focus.ids.includes(agent.id)) {
        state.focus = { ...state.focus, ids: [...state.focus.ids, agent.id] };
        this.saveEngagement(state.id, state.focus);
      }
      try {
        return await work(agent, isForced);
      } finally {
        state.working.delete(agent.id);
      }
    };
    const work = async (agent, isForced) => {
      // An agent already working here receives steering, while a colleague gets its own worker.
      // Someone the owner authorized gets the computer the owner would: no "can I?" in between.
      const authorized = this.authorized(queued, agent, state);
      if (this.threadWork.has(state.id, agent.id) || this.sessions.blocking(agent.id, state.id)) return;
      if (!["owner", "human"].includes(last.kind)) {
        const cancellation = () => this.store.value("cancelledColleagueReturns", {})[state.id]?.[agent.id] || 0;
        const cancelledBefore = cancellation();
        if (cancelledBefore && Number(last.at) <= cancelledBefore) {
          this.acknowledge(state, agent.id, [last.id]);
          return;
        }
        const verdict = await this.brain.colleagueProgress(agent, state.id, state.history, last);
        if (state.generation !== generation || cancellation() !== cancelledBefore || !state.focus?.ids.includes(agent.id)) {
          this.acknowledge(state, agent.id, [last.id]);
          return;
        }
        if (verdict.pause) {
          this.acknowledge(state, agent.id, [last.id]);
          if (verdict.fresh) await this.notice(state.id, verdict.message);
          return;
        }
      } else this.brain.clearProgressPause(agent.id, state.id);
      if (queued?.planReady && !this.readyPlanCurrent(state, queued, agent.id)) {
        this.acknowledge(state, agent.id, [queued.id]);
        return;
      }
      const planOrigin = queued?.planReady ? this.readyPlanOrigin(state, queued, agent) : null;
      const mayUseComputer = queued?.planReady ? Boolean(planOrigin) : queued ? queued.kind === "owner" || authorized || queued.delegated : state.ownerOrigin;
      // The invocation authority must outlive the in-memory queue and reply steering.
      const origin = mayUseComputer ? queued || snapshot.findLast((item) => item.kind === "owner") : (queued?.meetUnauthenticated ? queued : null);
      const requestOrigin = planOrigin || this.requestOrigin(origin);
      const computer = Boolean(agent.tools && mayUseComputer && !this.threadWork.has(state.id, agent.id));
      this.acknowledge(state, agent.id, [...state.humanQueue.values()].filter((item) => item.id === queued?.id || (!queued?.planReady && snapshot.includes(item))).map((item) => item.id));
      const delegationAuthorized = queued?.planReady ? planOrigin?.kind === "owner" : queued ? queued.kind === "owner" || Boolean(queued.delegated) : state.ownerOrigin;
      const started = Date.now();
      if (computer) this.threadWork.set(state.id, agent.id);
      let lastCallSaid = "";
      const say = (text, target = state.id, { voice = false, endConversation = false, replyTo = queued, traceId } = {}) => {
        if (queued?.callWork && text) lastCallSaid = String(text);
        return this.postDirect(agent, state, target, text, { voice, endConversation, traceId, ...(target === state.id ? this.replyDelivery(replyTo) : {}), delegationAuthorized });
      };
      // An agent at work shows it the way a person does: the typing indicator, kept alive
      // for as long as the turn lasts. Where the platform has none — Slack gives bots
      // nothing — it marks the message it took instead. No line in the channel either way.
      const working = this.showWorking(state, agent, last);
      let result;
      let turnFailed = false;
      try {
        const occupied = await this.withSession(agent, state.id, "chat", () => {
          return this.brain.chatTurn({
            agent, history: snapshot, channel, forced: isForced, computer, authorized: authorized && computer, requestAuthorized: Boolean(mayUseComputer), requestOrigin, belongsTo: this.ownsAgent(queued, agent, state),
            computerDenied: Boolean(agent.tools && !mayUseComputer),
            replyTo: queued,
            postFile: (file, caption, { replyTo = queued, traceId } = {}) => this.postAs(agent, state, caption, file, traceId, { ...this.replyDelivery(replyTo), delegationAuthorized }),
            say,
            // Everything already in the channel when the turn starts is old news, not just what the prompt shows.
            inbox: this.inbox(state, state.history.slice(), agent.id),
            onMessageHandled: (ids) => { this.acknowledge(state, agent.id, ids); },
          });
        });
        if (occupied.busy) return;
        result = occupied.value;
        if (result.stopped) this.cancelColleagueReturns(state.id, agent.id);
      } catch (error) {
        turnFailed = true;
        this.log({ type: "error", agentId: agent.id, channelId: state.id, text: error.message, ...(error.traceId ? { traceId: error.traceId } : {}) });
        if (error.answeredMessageIds?.length) this.acknowledge(state, agent.id, error.answeredMessageIds);
        const handled = [...new Set([queued?.id, ...(error.handledMessageIds || [])].filter(Boolean))];
        const update = this.harnessUpdateFailure(agent, state, error, queued?.content || "");
        if (isForced) result = update
          ? { text: update.text, action: update.action, traceId: error.traceId, handledMessageIds: handled }
          : { text: error.userMessage || `(non riesco a rispondere: ${error.message.slice(0, 180)})`, traceId: error.traceId, handledMessageIds: handled };
        else {
          if (queued?.callWork) {
            this.callVoice?.workCompleted?.({ ...queued.callWork, status: "failed", summary: error.userMessage || error.message }).catch(() => {});
          }
          if (error.handledMessageIds?.length) this.acknowledge(state, agent.id, error.handledMessageIds);
          return;
        }
      } finally {
        working.stop();
        if (computer) this.threadWork.delete(state.id, agent.id);
      }
      if (!result.text) {
        this.returnSpokenResult(state, agent, queued, result, started);
        if (queued?.callWork) {
          const status = result.stopped ? "stopped" : result.asked ? "waiting" : turnFailed ? "failed" : "done";
          this.callVoice?.workCompleted?.({ ...queued.callWork, status, summary: result.stopped ? "" : lastCallSaid }).catch(() => {});
        }
        this.acknowledge(state, agent.id, result.handledMessageIds || []);
        return;
      }
      queue = queue.then(async () => {
        if (!isForced && (state.generation !== generation || postedOptional >= limitOptional)) return;
        if (!isForced) postedOptional += 1;
        if (posted > 0) await sleep(700 + Math.random() * 1500);
        try {
          await this.postAs(agent, state, result.text, undefined, result.traceId, { ...this.replyDelivery(result.replyTo || queued), delegationAuthorized, returnToAgentId: !result.stopped && !result.asked ? this.colleagueRequester(queued, state) : "", ...(result.action ? { action: result.action } : {}) });
          posted += 1;
          if (queued?.callWork) {
            const status = result.stopped ? "stopped" : result.asked ? "waiting" : turnFailed ? "failed" : "done";
            this.callVoice?.workCompleted?.({ ...queued.callWork, status, summary: result.stopped ? "" : result.text }).catch(() => {});
          }
        } catch (error) {
          this.log({ type: "error", agentId: agent.id, channelId: state.id, text: `post: ${error.message}` });
        } finally {
          this.acknowledge(state, agent.id, result.handledMessageIds || []);
        }
      });
      await queue;
    };
    try {
      await Promise.all([...forced.map((agent) => turn(agent, true)), ...optional.map((agent) => turn(agent, false))]);
      await queue;
    } finally {
      clearInterval(typing);
    }
    if (state.humanQueue.size) this.schedule(state, 300);
    else if (posted && state.generation === generation) this.schedule(state, 2500 + Math.random() * 4000);
  }

  /**
   * A notice from Cora herself in a conversation (an artifact proposed or reviewed):
   * archived as passive, so it wakes nobody. A private conversation with an agent's
   * own bot has no voice of Cora's and gets nothing.
   */
  /**
   * A job taken on in a voice call: it becomes the person's own request to the agent, written where the
   * work belongs, while the call goes on. The thread of the issue it names, when the agent works there,
   * otherwise the conversation the agent was called into the call from. Returns where it went.
   */
  async fromCall({ agent, from = null, fromAgentId = "", channelId, fromOrigin = false, callChannelId = "", speakerId, speakerName, said = "", task, callName = "", platform = "discord", announce = false, workId = "", ownerAuthorized = undefined }) {
    if (!agent?.id || !task || !speakerId) throw new Error("nothing to hand over");
    const listens = (id) => this.agentsFor(id).some((candidate) => candidate.id === agent.id);
    // Where the agent was called from, else the voice channel's own chat (or the agent's private chat for Meet).
    let target = platform === "meet"
      ? [channelId, privateRoom(agent.id)].find((id) => id && !String(id).startsWith("meet:") && listens(id)) || ""
      : [channelId, callChannelId].find((id) => id && transportOf(id) === "discord" && listens(id)) || "";
    if (!target) throw new Error(`${agent.name} does not work in the conversation of this call`);
    if (transportOf(target) === "discord") {
      const words = `${task} ${said}`;
      const map = this.brain.threadMap ? this.brain.threadMap(agent, target) : { topic: [], others: new Map() };
      // Called from a thread, the job stays there: only an issue key the person said aloud sends it elsewhere,
      // never one the voice model wrote into the task by itself (Seb, 1/12).
      const called = Boolean(fromOrigin && target === channelId);
      const keys = called ? spokenKeys(said, map) : issueKeys(words);
      // A thread keeps only its own topic: its issue, or without a key a word of its title. A channel keeps a job no thread claims.
      // An exact issue key goes to that issue's thread anywhere; a guess from words stays inside the same channel.
      const belongs = keys.length ? keys.some((key) => map.topic.includes(key)) : called || !map.current || sharesTopic(words, map.current.name);
      if (!belongs || !map.current) {
        const here = this.channelMeta(target);
        const thread = keys.flatMap((key) => (map.owners || map.others).get(key) || []).find((candidate) => listens(candidate.id))
          || (keys.length ? null : topicPlace(this.channels.listFor(agent).filter((place) => listens(place.id)), here, words));
        if (thread) target = thread.id;
        // Never in another topic's thread: the job gets a thread of its own, beside it.
        else if (!belongs) target = await this.callThread(agent, target, keys[0] && !task.includes(keys[0]) ? `${keys[0]} · ${task}` : task, listens);
      }
      const channel = this.channelMeta(target);
      if (channel.guildId && !this.allowedGuild(channel.guildId)) throw new Error("that server is not one this Cora works in");
    }
    const state = this.state(target);
    await this.ensureHistory(state);
    const place = callName ? `«${callName}»` : platform === "meet" ? "Google Meet" : "vocale";
    const via = from && from.id !== agent.id ? `, passato da ${from.name}` : "";
    await this.notice(target, `🎙️ Dalla chiamata ${place}${via}: ${speakerName} chiede a ${agent.name}: ${task}`.slice(0, 1500)).catch(() => {});
    const isOwnerKind = platform === "meet" ? Boolean(ownerAuthorized) : this.isOwner(speakerId);
    const item = {
      id: `call_${randomBytes(8).toString("hex")}`,
      at: Date.now(),
      authorId: speakerId,
      authorName: speakerName,
      kind: isOwnerKind ? "owner" : "human",
      agentId: null,
      content: `@${agent.name} ${task}\n[chiesto a voce nella chiamata ${place}${via}${said ? `: «${String(said).slice(0, 600)}»` : ""}]`,
      others: [],
      ...(platform === "meet" && !isOwnerKind ? { meetUnauthenticated: true } : {}),
      ...(announce && callChannelId ? { callWork: { callChannelId, agentId: agent.id, fromAgentId: fromAgentId || from?.id || agent.id, workId, task, platform } } : {}),
    };
    await this.ingest(state, item);
    return target;
  }

  /** A new thread for a job from a call, beside the topic thread it does not belong to; its parent channel if no thread opens. */
  async callThread(agent, currentId, title, listens) {
    const name = String(title).replace(/\s+/g, " ").trim().slice(0, 90);
    try {
      return (await this.openThread(agent, currentId, { name })).id;
    } catch (error) {
      const parentId = this.channelMeta(currentId).parentId;
      this.log({ type: "error", agentId: agent.id, channelId: currentId, text: `voice: no thread for «${name}» (${error.message})` });
      if (parentId && listens(parentId)) return parentId;
      throw new Error(`no place for «${name}» outside the thread of another issue`);
    }
  }

  /**
   * A call's transcript gets a thread of its own («🎙️ Vocale · …») beside the conversation that called the
   * agent in; without one, the voice channel's own chat. Only words are kept, never the audio.
   */
  async callTranscript({ agent, origin = "", callChannelId = "", callName = "", startedAt = Date.now(), agentIds = [] }) {
    const timeZone = this.brain?.timezone || "Europe/Rome";
    const when = new Intl.DateTimeFormat("it-IT", { timeZone, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(startedAt));
    const name = `🎙️ Vocale · ${String(callName || "chiamata").replace(/\s+/g, " ").trim().slice(0, 60)} · ${when}`;
    // A call is written down in a thread of the panel, never in the chat it came from (Seb, 30/11).
    try {
      const ids = [...new Set([agent?.id, ...agentIds].filter((id) => id && this.store.agent(id)))];
      const ownerId = this.memoryOwner?.(agent) || this.store.panelUsers().find((person) => person?.role === "owner")?.id || "";
      return this.appThreads.create({ name, agentIds: ids, ownerId, kind: "voice", origin, callChannelId }).id;
    } catch (error) {
      this.log({ type: "error", agentId: agent?.id, channelId: origin || callChannelId, text: `voice: no transcript thread (${error.message})` });
      return "";
    }
  }

  /**
   * Lines of a call, kept in the archive as said by each person or agent: recall and context find them.
   * In a panel thread they also appear live; in a Discord thread (older calls) they are posted there.
   */
  async writeTranscript(channelId, lines, { ended = false, startedAt = 0, endedAt = 0 } = {}) {
    if (!channelId) return;
    const timeZone = this.brain?.timezone || "Europe/Rome";
    const clock = new Intl.DateTimeFormat("it-IT", { timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const inPanel = isAppThread(channelId);
    const state = inPanel ? this.state(channelId) : null;
    const rendered = [];
    for (const line of lines) {
      const text = String(line.text || "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const at = Number(line.at) || Date.now();
      rendered.push(`\`${clock.format(new Date(at))}\` **${line.name}**: ${text}`);
      const item = {
        id: `voice_${randomBytes(8).toString("hex")}`, at, authorId: line.agentId ? null : line.userId || null, authorName: line.name,
        kind: line.agentId ? "agent" : this.isOwner(line.userId) ? "owner" : "human", agentId: line.agentId || null, content: text, ...(inPanel ? { passive: true, voice: true } : {}),
      };
      try {
        this.store.appendArchive(channelId, item);
      } catch (error) {
        this.log({ type: "error", channelId, text: `voice: transcript not archived (${error.message})` });
        continue;
      }
      if (inPanel) {
        this.push(state, item);
        this.emit({ type: "web-message", room: channelId, item });
      }
    }
    const minutes = ended && startedAt ? Math.max(1, Math.round(((endedAt || Date.now()) - startedAt) / 60000)) : 0;
    const closing = `Fine della chiamata${minutes ? `, ${minutes} min` : ""}. Restano solo le parole: l'audio non viene salvato.`;
    if (inPanel) {
      if (ended) await this.notice(channelId, closing);
      return;
    }
    if (ended) rendered.push(`— ${closing}`);
    const chunks = [];
    for (const line of rendered) {
      if (chunks.length && chunks.at(-1).length + line.length + 1 <= 1800) chunks[chunks.length - 1] += `\n${line}`;
      else chunks.push(line.slice(0, 1900));
    }
    for (const chunk of chunks) await this.discord.post(channelId, { username: "Cora", content: chunk });
  }

  /**
   * A call's lines in the threads its agents were called from, kept as passive context and never posted:
   * the agent that works there in writing reads them. When the call ends, one line there says so, with the transcript's link.
   */
  async mirrorCall(channelIds, lines, { ended = false, callId = "", callName = "", transcriptId = "", startedAt = 0, endedAt = 0 } = {}) {
    if (!callId) return;
    const call = { id: callId, name: String(callName || "") };
    const en = this.store.settings.language === "en";
    const label = call.name || (en ? "voice" : "vocale");
    for (const channelId of new Set(channelIds.filter(Boolean))) {
      const state = this.state(channelId);
      for (const line of lines) {
        const text = String(line.text || "").replace(/\s+/g, " ").trim();
        if (!text) continue;
        const item = {
          id: `vcall_${randomBytes(8).toString("hex")}`, at: Number(line.at) || Date.now(), authorId: line.agentId ? null : line.userId || null,
          authorName: line.name, kind: line.agentId ? "agent" : this.isOwner(line.userId) ? "owner" : "human", agentId: line.agentId || null,
          content: `[${en ? "on the call" : "in chiamata"} «${label}»] ${text}`, passive: true, call,
        };
        try {
          this.store.appendArchive(channelId, item);
        } catch (error) {
          this.log({ type: "error", channelId, text: `voice: call line not archived (${error.message})` });
          continue;
        }
        this.push(state, item);
        if (isWebRoom(channelId)) this.emit({ type: "web-message", room: channelId, item });
      }
      if (state.loaded) state.history.sort((a, b) => a.at - b.at);
      if (!ended) continue;
      const minutes = startedAt ? Math.max(1, Math.round(((endedAt || Date.now()) - startedAt) / 60000)) : 0;
      const link = transcriptId ? this.panelLink(channelId, `chat/${transcriptId}`) : "";
      const closing = en
        ? `🎙️ The call «${label}» is over${minutes ? `, ${minutes} min` : ""}. What was said is in this thread's context for its agents.${link ? ` Transcript: ${link}` : ""}`
        : `🎙️ Fine della chiamata «${label}»${minutes ? `, ${minutes} min` : ""}. Quello che vi siete detti è nel contesto di questo thread per i suoi agenti.${link ? ` Trascrizione: ${link}` : ""}`;
      await this.notice(channelId, closing)
        .catch((error) => this.log({ type: "error", channelId, text: `voice: end of call not noted (${error.message})` }));
    }
  }

  async notice(channelId, text) {
    const content = String(text || "").slice(0, 1500);
    if (!content || this.dmAgent.has(channelId)) return [];
    if (isWebRoom(channelId)) {
      const state = this.state(channelId);
      const item = { id: `web_${randomBytes(8).toString("hex")}`, at: Date.now(), authorId: null, authorName: "Cora", kind: "bot", content, passive: true };
      this.push(state, item);
      this.store.appendArchive(state.id, item);
      this.emit({ type: "web-message", room: state.id, item });
      return [item];
    }
    const chatId = telegramChatId(channelId);
    if (chatId) return (this.telegramClientFor(channelId) || this.telegram).say(chatId, { content, name: "Cora", markdown: true });
    if (slackIds(channelId)) {
      const info = this.channels.info(channelId);
      return this.slackSay(info.channelId, { content, name: "Cora", threadTs: info.threadTs });
    }
    return this.discord.post(channelId, { username: "Cora", content });
  }

  /**
   * An agent called by name where it does not listen: it says so itself, with its own bot when that
   * bot is in the channel (the main one may not see a private channel), and Cora's bot otherwise.
   * On Discord the owner of the space or the agent's own owner gets a button that puts it to listen
   * here, and the agent then answers what it was asked; the notice always says exactly where to do
   * it in the panel too.
   */
  async offerListening(state, item, now = Date.now()) {
    const english = this.store.settings.language === "en";
    for (const id of item.deaf || []) {
      const agent = this.store.agent(id);
      const refused = Boolean(item.refused?.includes(id));
      const key = refused ? `${state.id}:${id}:${item.authorId}` : `${state.id}:${id}`;
      if (!agent || (this.offered.get(key) || 0) > now - 30 * 60000) continue;
      this.offered.set(key, now);
      const transport = transportOf(state.id);
      if (refused) {
        // The agent says it itself with its own bot: Cora's bot may not be in a private channel.
        const own = agent.enabled && transport === "discord" && !this.dmAgentId(state.id) ? await this.ownBotIn(agent, state.id) : null;
        let told = false;
        const tgBot = agent.enabled && transport === "telegram" ? this.tgBots?.client(agent.id) : null;
        if (tgBot) {
          try {
            await tgBot.say(telegramChatId(state.id), { content: this.permissionNotice(agent, item, english, state.id, true), markdown: true });
            told = true;
          } catch (error) {
            this.log({ type: "warning", agentId: agent.id, channelId: state.id, text: `avviso permessi non inviato dal bot di ${agent.name}: ${error.message}` });
          }
        }
        if (own) {
          try {
            await own.say(state.id, { content: this.permissionNotice(agent, item, english, state.id, true) });
            told = true;
          } catch (error) {
            this.log({ type: "warning", agentId: agent.id, channelId: state.id, text: `avviso permessi non inviato dal bot di ${agent.name}: ${error.message}` });
          }
        }
        if (!told) await this.notice(state.id, this.permissionNotice(agent, item, english, state.id)).catch((error) => {
          // Not said: the next message from this person tries again instead of waiting half an hour.
          this.offered.delete(key);
          this.log({ type: "warning", agentId: agent.id, channelId: state.id, text: `avviso permessi non inviato: ${error.message}` });
        });
        await this.tellOwnerRefused(agent, item, state, own, english);
        continue;
      }
      const here = this.channelMeta(state.id)?.name;
      const where = agent.channelIds.filter((channelId) => transportOf(channelId) === transport).map((channelId) => this.channelMeta(channelId)?.name).filter(Boolean).map((name) => `#${name}`);
      const link = this.panelLink(state.id, `agent/${agent.id}/impostazioni/ascolto`);
      // Switched off on this whole platform, not just away from this channel.
      const away = agent.enabled && !this.channels.agentOn(agent, transport);
      const platform = TRANSPORT_LABELS[transport] || transport;
      const own = agent.enabled && transport === "discord" && !this.dmAgentId(state.id) ? await this.ownBotIn(agent, state.id) : null;
      const owner = this.store.agentOwner(agent)?.name || "";
      const who = english ? `the owner of the space${owner ? ` or ${owner}` : ""}` : `il proprietario dello spazio${owner ? ` o ${owner}` : ""}`;
      const channel = here ? `#${here}` : (english ? "this channel" : "questo canale");
      const answers = where.length ? (english ? `: I answer in ${where.join(", ")}` : `: rispondo in ${where.join(", ")}`) : "";
      const why = !agent.enabled
        ? (english ? `**${agent.name}** is switched off, so it cannot answer.` : `**${agent.name}** è spento, quindi non può rispondere.`)
        : away ? (english ? `**${agent.name}** is not on ${platform}.` : `**${agent.name}** non è su ${platform}.`)
        : own ? (english ? `I am not listening in ${channel}${answers}.` : `Non sono in ascolto in ${channel}${answers}.`)
        : (english ? `**${agent.name}** is not listening in this channel${where.length ? `: it answers in ${where.join(", ")}` : ""}.` : `**${agent.name}** non è in ascolto in questo canale${where.length ? `: risponde in ${where.join(", ")}` : ""}.`);
      const steps = english
        ? `open ${agent.name} in the panel → Listening, ${away ? `turn "On ${platform}" on, ` : ""}select ${channel} under "On ${platform}" and press Save${link ? `: ${link}` : ""}`
        : `apri ${agent.name} nel pannello → Ascolto, ${away ? `accendi «Su ${platform}», ` : ""}seleziona ${channel} sotto «Su ${platform}» e premi Salva${link ? `: ${link}` : ""}`;
      if (agent.enabled && transport === "discord" && !this.dmAgentId(state.id)) {
        const button = (english ? `Let ${agent.name} listen here` : `Metti ${agent.name} in ascolto qui`).slice(0, 80);
        const content = `${why} ${english ? `To have ${own ? "me" : "it"} answer here, ${who} can press «${button}», or ${steps}.` : `Per far${own ? "mi" : "lo"} rispondere qui ${who} può premere «${button}», oppure ${steps}.`}`;
        const components = [{ type: 1, components: [{ type: 2, style: 1, label: button, custom_id: `cora:listen:${agent.id}:${item.id}` }] }];
        let sent = false;
        for (const client of [own, this.discord].filter(Boolean)) {
          try {
            await client.say(state.id, { content, components });
            sent = true;
            break;
          } catch (error) {
            this.log({ type: "warning", agentId: client === own ? agent.id : undefined, channelId: state.id, text: `pulsante di ascolto non inviato${client === own ? ` dal bot di ${agent.name}` : ""}: ${error.message}` });
          }
        }
        if (sent) continue;
      }
      const how = !agent.enabled
        ? (english ? `Switch it on in the panel${link ? `: ${link}` : ""}.` : `Lo riaccendi dal pannello${link ? `: ${link}` : ""}.`)
        : away ? (english ? `To have it answer here, open it in the panel${link ? ` (${link})` : ""} and turn ${platform} on under Listening.` : `Per farlo rispondere qui aprilo nel pannello${link ? ` (${link})` : ""} e accendi ${platform} in Ascolto.`)
        : (english ? `To have it answer here, ${steps}.` : `Per farlo rispondere qui ${steps}.`);
      await this.notice(state.id, `${why} ${how}`);
    }
  }

  /** With its own bot, the agent tells the person it belongs to, in private, who it turned away and where. */
  async tellOwnerRefused(agent, item, state, own, english) {
    const match = /^discord:(\d+)$/.exec(String(agent.ownerId || ""));
    own = own || (agent.enabled ? this.bots?.client?.(agent.id) : null);
    if (!own || !match || (transportOf(state.id) === "discord" && match[1] === String(item.authorId))) return;
    const who = item.authorName || (english ? "Someone" : "Qualcuno");
    const here = this.channelMeta(state.id)?.name || own?.channelInfo?.(state.id)?.name;
    const where = here ? `#${here}` : (english ? "a channel" : "un canale");
    const link = this.panelLink(state.id, `agent/${agent.id}/impostazioni/autorizzazioni`);
    const content = english
      ? `${who} tried to talk to me in ${where}, but has no permission to work with me, so I did not answer. You can grant it under Permissions in the panel${link ? `: ${link}` : ""}.`
      : `${who} ha provato a parlarmi in ${where}, ma non ha il permesso di farmi lavorare e non ho risposto. Puoi darglielo in Autorizzazioni nel pannello${link ? `: ${link}` : ""}.`;
    try {
      const dm = await own.request("POST", "/users/@me/channels", { body: { recipient_id: match[1] } });
      await own.say(dm.id, { content });
    } catch (error) {
      this.log({ type: "warning", agentId: agent.id, channelId: state.id, text: `avviso privato a chi possiede ${agent.name} non inviato: ${error.message}` });
    }
  }

  /** The agent's own Discord bot, when it is connected and can read this channel. */
  async ownBotIn(agent, channelId) {
    const client = this.bots?.client?.(agent.id);
    if (!client) return null;
    try { return await this.bots.canRead(agent, channelId) ? client : null; }
    catch { return null; }
  }

  /**
   * It listens here, but the person who called it has no permission on it: who can grant it, and
   * where. `own`: the agent says it itself, in first person.
   */
  permissionNotice(agent, item, english, channelId = "", own = false) {
    const ownerId = this.brain.knowledge?.ownerId?.(agent);
    const person = ownerId ? this.store.panelUser(ownerId) : null;
    const owner = person && !person.blocked ? person.name || person.email : (own ? this.store.agentOwner(agent)?.name || "" : "");
    const who = item.authorName || (english ? "this person" : "questa persona");
    const link = this.panelLink(channelId, `agent/${agent.id}/impostazioni/autorizzazioni`);
    if (own) {
      const sorry = english ? `Sorry${item.authorName ? ` ${item.authorName}` : ""}, I cannot answer you` : `Scusa${item.authorName ? ` ${item.authorName}` : ""}, non posso risponderti`;
      return english
        ? `${sorry}: ${owner ? `I only work for ${owner} and for whoever has their permission` : "you have no permission to work with me"}. ${owner || "My owner"} can grant it under Permissions in the panel${link ? `: ${link}` : ""}.`
        : `${sorry}: ${owner ? `lavoro solo per ${owner} e per chi ha il suo permesso` : "non hai il permesso di farmi lavorare"}. ${owner ? `Te lo può dare ${owner}` : "Te lo può dare chi mi gestisce"} in Autorizzazioni nel pannello${link ? `: ${link}` : ""}.`;
    }
    return english
      ? `**${agent.name}** does not answer ${who}: they have no permission to work with it. ${owner || "Its owner"} can grant it under Permissions in the panel${link ? `: ${link}` : ""}.`
      : `**${agent.name}** non risponde a ${who}: non ha il permesso di farlo lavorare. ${owner ? `Glielo può dare ${owner}` : "Glielo può dare il suo proprietario"} in Autorizzazioni nel pannello${link ? `: ${link}` : ""}.`;
  }

  /**
   * One of the answers an agent offered with ask_owner, pressed on Discord: it reaches that agent
   * as the message of the person who pressed, and the buttons give way to the answer chosen. The owner,
   * the person the agent belongs to and whoever has permission to work with it may answer.
   */
  async onChoice(interaction, client = this.discord) {
    const match = /^cora:choice:(ag_[a-f0-9]{12}):(\d)$/.exec(String(interaction?.data?.custom_id || ""));
    if (!match) return;
    this.pressed ??= new Set();
    if (interaction.id && this.pressed.has(interaction.id)) return;
    if (interaction.id) { this.pressed.add(interaction.id); if (this.pressed.size > 500) this.pressed.delete(this.pressed.values().next().value); }
    const english = this.store.settings.language === "en";
    const user = interaction.member?.user || interaction.user || {};
    const channelId = String(interaction.channel_id || "");
    const agent = this.store.agent(match[1]);
    if (!agent || !channelId) return client.answerInteraction(interaction, { content: english ? "That agent is no longer here." : "Questo agente non c'è più." });
    const guildId = interaction.guild_id || this.channels.discordInfo(channelId)?.guildId;
    if (guildId && !this.allowedGuild(guildId)) return;
    const raw = { id: String(interaction.id), type: 0, channel_id: channelId, guild_id: guildId, author: user, member: interaction.member, content: "", mentions: [], attachments: [], timestamp: new Date().toISOString() };
    const state = this.state(channelId);
    const who = this.classify(raw);
    if (who.kind !== "owner" && !this.authorized({ kind: who.kind, authorId: user.id }, agent, state)) {
      return client.answerInteraction(interaction, { content: english ? `Only the owner or someone allowed to work with ${agent.name} can answer.` : `Può rispondere solo il proprietario o chi ha il permesso di far lavorare ${agent.name}.` });
    }
    const buttons = (interaction.message?.components || []).flatMap((row) => row.components || []);
    const label = String(buttons.find((button) => button.custom_id === interaction.data.custom_id)?.label || "").trim();
    if (!label) return client.answerInteraction(interaction, { content: english ? "That answer is no longer available." : "Questa risposta non è più disponibile." });
    const question = String(interaction.message?.content || "").trim();
    await client.answerInteraction(interaction, { update: true, content: `${question}\n→ **${label}**${who.authorName ? ` (${who.authorName})` : ""}`.slice(0, 2000), components: [] });
    this.closeButtonChoice(agent.id, channelId, "messageId", interaction.message?.id, { answer: label, by: who.authorName, via: "discord" });
    this.log({ type: "message", agentId: agent.id, channelId, text: `${who.authorName} ha scelto «${label}» per ${agent.name}` });
    await this.ensureHistory(state);
    await this.ingest(state, { ...this.toItem({ ...raw, content: label }), choiceFor: agent.id });
  }

  /** A link into the panel for a notice: on Discord in angle brackets, so no preview card covers the words. */
  panelLink(channelId, path) {
    if (!this.instanceUrl) return "";
    const url = `${this.instanceUrl}/#/${path}`;
    return transportOf(channelId) === "discord" ? `<${url}>` : url;
  }

  /**
   * A button pressed on a message of Cora's bot or of an agent's own bot (answered by the bot it
   * arrived through): the owner of the space or the agent's own owner may put it to listen.
   */
  async onInteraction(interaction, client = this.discord) {
    if (/^cora:choice:/.test(String(interaction?.data?.custom_id || ""))) return this.onChoice(interaction, client);
    const match = /^cora:listen:(ag_[a-f0-9]{12}):(\d+)$/.exec(String(interaction?.data?.custom_id || ""));
    if (!match) return;
    // The same press reaches every connection of the bot it was made on: it is handled once.
    this.pressed ??= new Set();
    if (interaction.id && this.pressed.has(interaction.id)) return;
    if (interaction.id) { this.pressed.add(interaction.id); if (this.pressed.size > 500) this.pressed.delete(this.pressed.values().next().value); }
    const english = this.store.settings.language === "en";
    const userId = interaction.member?.user?.id || interaction.user?.id || "";
    const channelId = String(interaction.channel_id || "");
    const agent = this.store.agent(match[1]);
    if (!this.isOwner(userId) && !(agent && userId && this.store.agentOwnerChats(agent).includes(`discord:${userId}`))) {
      return client.answerInteraction(interaction, { content: english ? "Only the owner of the space or the agent's owner can do that." : "Lo può fare solo il proprietario dello spazio o dell'agente." });
    }
    if (!agent || !channelId) return client.answerInteraction(interaction, { content: english ? "That agent is no longer here." : "Questo agente non c'è più." });
    const chosen = agent.channelIds.filter((id) => transportOf(id) === "discord");
    const listening = {
      // Away from Discord altogether, it comes back for this channel only.
      ...(agent.platformsOff.includes("discord") ? { platformsOff: agent.platformsOff.filter((kind) => kind !== "discord"), channelIds: [...new Set([...agent.channelIds, channelId])] } : {}),
      ...(chosen.length && !chosen.includes(channelId) ? { channelIds: [...new Set([...agent.channelIds, channelId])] } : {}),
    };
    if (Object.keys(listening).length) this.store.updateAgent(agent.id, { ...agent, ...listening });
    const who = interaction.member?.user?.global_name || interaction.member?.user?.username || interaction.user?.username || "";
    this.log({ type: "agent", agentId: agent.id, text: `${agent.name} ora ascolta ${this.channelMeta(channelId)?.name || channelId}${who ? ` (da Discord, ${who})` : ""}` });
    await client.answerInteraction(interaction, { update: true, content: english ? `✅ **${agent.name}** is listening here now.` : `✅ **${agent.name}** ora è in ascolto qui.` });
    // The message that called it gets its answer now.
    const state = this.state(channelId);
    const item = state.history.find((entry) => entry.id === match[2]);
    if (item) {
      item.addressed = [...new Set([...(item.addressed || []), agent.id])];
      item.handledBy = (item.handledBy || []).filter((id) => id !== agent.id);
      state.focus = { ids: [...new Set([...(state.focus?.ids || []), agent.id])], turn: [...new Set([...(state.focus?.turn || state.focus?.ids || []), agent.id])], at: Date.now(), remindedAt: 0, owner: true };
      this.saveEngagement(state.id, state.focus);
      state.humanQueue.set(item.id, item);
      state.ownerOrigin = item.kind === "owner";
      state.generation += 1;
      this.schedule(state, 0);
    }
  }

  /** A notice from usecora.space, posted as "Cora" in the channel named in settings.noticeChannel. */
  async cloudNotice(fields) {
    const english = this.store.settings.language === "en";
    const who = [fields.email, fields.company ? `(${fields.company})` : ""].filter(Boolean).join(" ");
    const text = fields.type === "waitlist"
      ? (english ? `📬 New sign-up on the usecora.space waitlist: **${who}**` : `📬 Nuova iscrizione alla lista d'attesa di usecora.space: **${who}**`)
      : String(fields.text || "").slice(0, 1500);
    if (!text) return;
    const name = String(this.store.settings.noticeChannel || "").replace(/^#/, "").toLowerCase();
    const channel = name ? this.channels?.list().find((item) => ["discord", "slack"].includes(item.kind) && String(item.name).toLowerCase() === name) : null;
    this.log({ type: "settings", channelId: channel?.id, text: text.replace(/\*\*/g, "") });
    if (!channel) return;
    if (channel.kind === "slack") {
      await this.slackSay(this.channels.info(channel.id).channelId, { content: text, name: "Cora" });
      return;
    }
    await this.discord.post(channel.id, { username: "Cora", content: text });
  }

  /**
   * Pick up recently interrupted tasks in the same place, with the same agents.
   * An owner-requested update can interrupt a turn before it uses its first tool.
   */
  resumeInterrupted({ withinMs = 8 * 3600 * 1000, manualRestart = false } = {}) {
    const pendingRuns = this.store.pendingRoutineRuns();
    const ids = [...new Set([...(this.store.interruptedAtStart || []), ...pendingRuns.map((run) => run.traceId).filter(Boolean)])];
    this.store.interruptedAtStart = [];
    const resumed = [];
    for (const id of ids) {
      const trace = this.store.trace(id);
      if (!trace || !["chat", "routine", "reminder"].includes(trace.kind) || !trace.channelId) continue;
      const pendingRun = pendingRuns.find((run) => run.traceId === trace.id);
      if (!pendingRun && Date.now() - Date.parse(trace.startedAt) > withinMs) continue;
      const agent = this.store.agent(trace.agentId);
      if (!agent?.enabled) continue;
      if (!pendingRun && !manualRestart && (!agent.tools || !trace.tools.some((name) => !MEMORY_TOOLS.has(name)))) continue;
      if (!isWebRoom(trace.channelId) && !this.channels?.isActive(trace.channelId)) continue;
      const latest = this.store.recentMessages(trace.channelId, this.store.settings.historySize).findLast((item) =>
        item.at > Date.parse(trace.startedAt) && item.kind === "owner" &&
        (mentions(item.content, agent.name) || !this.store.agents().some((other) => mentions(item.content, other.name))));
      if (latest && asksToStop(latest.content)) continue;
      const routine = ["routine", "reminder"].includes(trace.kind) ? this.routineForTrace(trace) : null;
      if (["routine", "reminder"].includes(trace.kind) && (!routine?.enabled || (pendingRun && pendingRun.routineUpdatedAt !== routine.updatedAt))) continue;
      resumed.push(trace.id);
      this.resumeTask(agent, trace, routine).catch((error) => this.log({ type: "error", agentId: agent.id, channelId: trace.channelId, text: `ripresa: ${error.message}` }));
    }
    return resumed;
  }

  routineForTrace(trace) {
    const id = /\[Attività programmata: (rt_[a-f0-9]+)\]/.exec(trace.prompt || "")?.[1];
    if (id) return this.store.routine(id);
    const run = this.store.pendingRoutineRuns().find((item) => item.traceId === trace.id);
    if (run) return this.store.routine(run.routineId);
    const name = /È il momento della tua routine "([^"]+)"/.exec(trace.prompt || "")?.[1];
    return this.store.routines(trace.agentId).find((routine) => routine.channelId === trace.channelId && routine.name === name) || null;
  }

  requestOrigin(item) {
    if (!item) return {};
    return {
      id: item.id, kind: item.kind, authorId: item.authorId, delegated: Boolean(item.delegated),
      ...(item.meetUnauthenticated ? { meetUnauthenticated: true } : {}),
      ...(item.threadHandoff ? { threadHandoffDepth: Number(item.threadHandoff.depth) || 1 } : {}),
    };
  }

  recoveredRequestAuthorized(origin, agent, state) {
    if (!origin || origin.meetUnauthenticated) return false;
    if (origin.id && this.store.archivedMessage(state.id, origin.id)?.meetUnauthenticated) return false;
    if (origin.kind === "agent") return Boolean(origin.delegated);
    if (origin.kind === "owner" && origin.authorId) {
      switch (transportOf(state.id)) {
        case "discord": if (this.isOwner(origin.authorId)) return true; break;
        case "slack": if (this.isSlackOwner(origin.authorId)) return true; break;
        case "telegram": if (this.isTelegramOwner(origin.authorId)) return true; break;
        case "web": return true;
      }
      return this.authorized({ ...origin, kind: "human" }, agent, state);
    }
    return this.authorized(origin, agent, state);
  }

  async resumeTask(agent, trace, routine = null) {
    if (routine) {
      const run = this.store.pendingRoutineRuns().find((item) => item.routineId === routine.id);
      return this.runRoutine(routine, { resumeTrace: trace, resumeRunId: run?.id || "" });
    }
    if (Object.hasOwn(this.engagements, trace.channelId) && !this.engagements[trace.channelId]?.ids.includes(agent.id)) {
      this.store.saveTrace({ ...trace, status: "stopped", endedAt: new Date().toISOString(), error: "The agent was explicitly disengaged from this conversation." });
      return;
    }
    if (!isWebRoom(trace.channelId) && !isTelegramChannel(trace.channelId) && !this.dmAgentId(trace.channelId) && this.bots && !await this.bots.canRead(agent, trace.channelId)) {
      this.store.saveTrace({ ...trace, status: "stopped", endedAt: new Date().toISOString(), error: "The agent no longer has access to this channel." });
      this.log({ type: "warning", agentId: agent.id, channelId: trace.channelId, text: "Il lavoro non riparte: il bot dell'agente non ha accesso al canale." });
      return;
    }
    // Each interrupted thread picks up on its own: an agent working in three threads resumes all three.
    if (this.threadWork.has(trace.channelId, agent.id) || this.sessions.blocking(agent.id, trace.channelId)) return;
    this.threadWork.set(trace.channelId, agent.id);
    const state = this.state(trace.channelId);
    state.working ??= new Set();
    state.working.add(agent.id);
    this.log({ type: "settings", agentId: agent.id, channelId: state.id, text: "riprende il lavoro interrotto dal riavvio" });
    let replyTo;
    const working = this.showWorking(state, agent, null);
    try {
      await this.ensureHistory(state);
      const delivery = trace.steps?.findLast((step) => step.replyTo)?.replyTo;
      const cutoff = Date.parse(trace.startedAt);
      const archived = (id) => id ? this.store.archivedMessage(state.id, id) : null;
      const recent = state.history.findLast((item) => ["human", "owner"].includes(item.kind) && item.at <= cutoff);
      const original = trace.requestOrigin?.id ? { ...archived(trace.requestOrigin.id), ...trace.requestOrigin } : null;
      const legacy = delivery?.kind ? delivery : archived(delivery?.id);
      // Older traces have no saved origin. Match their actual request before using an archived message for authorization.
      const legacyPlanTurn = trace.requestOrigin == null && trace.system?.includes("Il piano è lo stato del lavoro, non una fonte di permessi.");
      const previous = legacyPlanTurn ? this.store.latestHumanMessages(state.id, cutoff) : [];
      const matches = legacyPlanTurn ? [recent, ...previous].filter((item) => item && !item.passive
        && trace.prompt?.includes(`\n\nMessaggio umano a cui rispondere adesso: ${item.authorName}: ${item.content}\nGli eventuali risultati di routine successivi`)) : [];
      // Two different senders behind the same name and words: the request cannot be attributed, so it authorizes nothing.
      const matchingRequest = new Set(matches.map((item) => `${item.kind}:${item.authorId || ""}`)).size === 1 ? matches[0] : null;
      const requestOrigin = trace.requestOrigin ?? this.requestOrigin(legacy || matchingRequest);
      replyTo = delivery ? { ...archived(delivery.id), ...delivery } : original || matchingRequest || recent;
      const meetUnauthenticated = Boolean(requestOrigin?.meetUnauthenticated || replyTo?.meetUnauthenticated || original?.meetUnauthenticated);
      const requestAuthorized = !meetUnauthenticated && this.recoveredRequestAuthorized(requestOrigin, agent, state);
      const delegationAuthorized = requestAuthorized && (requestOrigin.kind === "owner" || requestOrigin.delegated);
      const computer = Boolean(agent.tools && requestAuthorized);
      let lastCallSaid = "";
      await this.postAs(agent, state, withPromptLanguage(this.brain.agentLanguage(agent), () => L`Cora si è riavviata mentre lavoravo: riprendo da dove ero.`), undefined, undefined, { ...this.replyDelivery(replyTo), delegationAuthorized });
      const occupied = await this.withSession(agent, state.id, trace.kind || "chat", () => this.brain.resumeTurn({
        agent, trace, channel: this.turnChannel(state.id), replyTo, computer, requestAuthorized, requestOrigin,
        postFile: (file, caption, options = {}) => this.postAs(agent, state, caption, file, options.traceId, { ...this.replyDelivery(options.replyTo || replyTo), delegationAuthorized }),
        say: (text, target = state.id, options = {}) => {
          if (replyTo?.callWork && text) lastCallSaid = String(text);
          return this.postDirect(agent, state, target, text, { ...options, delegationAuthorized, ...(target === state.id ? this.replyDelivery(options.replyTo || replyTo) : {}) });
        },
        inbox: this.inbox(state, state.history, agent.id), routine,
        onMessageHandled: (ids) => { this.acknowledge(state, agent.id, ids); },
      }));
      if (occupied.busy) return;
      const result = occupied.value;
      if (result.text) {
        await this.postAs(agent, state, result.text, undefined, result.traceId, { ...this.replyDelivery(result.replyTo || replyTo), returnToAgentId: !result.stopped && !result.asked ? this.colleagueRequester(replyTo, state) : "", delegationAuthorized });
        if (replyTo?.callWork) {
          const status = result.stopped ? "stopped" : result.asked ? "waiting" : "done";
          this.callVoice?.workCompleted?.({ ...replyTo.callWork, status, summary: result.stopped ? "" : result.text }).catch(() => {});
        }
      } else {
        this.returnSpokenResult(state, agent, replyTo, result, Date.parse(trace.startedAt));
        if (replyTo?.callWork) {
          const status = result.stopped ? "stopped" : result.asked ? "waiting" : "done";
          this.callVoice?.workCompleted?.({ ...replyTo.callWork, status, summary: result.stopped ? "" : lastCallSaid }).catch(() => {});
        }
      }
      this.acknowledge(state, agent.id, result.handledMessageIds || []);
    } catch (error) {
      if (replyTo?.callWork) {
        this.callVoice?.workCompleted?.({ ...replyTo.callWork, status: "failed", summary: error.userMessage || error.message }).catch(() => {});
      }
      if (error.handledMessageIds?.length) this.acknowledge(state, agent.id, error.handledMessageIds);
      const update = this.harnessUpdateFailure(agent, state, error, replyTo?.content || "");
      if (update) await this.postAs(agent, state, update.text, undefined, error.traceId, { ...this.replyDelivery(replyTo), action: update.action }).catch(() => {});
      else if (error.userMessage) await this.postAs(agent, state, error.userMessage, undefined, error.traceId, this.replyDelivery(replyTo)).catch(() => {});
      throw error;
    } finally {
      working.stop();
      state.working.delete(agent.id);
      this.threadWork.delete(state.id, agent.id);
      if (state.humanQueue.size) this.schedule(state, 300);
    }
  }

  /** Messages people wrote in the channel after a turn started, each handed out once: how a busy agent gets steered. */
  inbox(state, seenItems, agentId = "") {
    const agent = agentId ? this.store.agent(agentId) : null;
    // A person it may not take messages from does not steer the work it is doing for someone else.
    const refused = (item) => Boolean(agent && this.brain.knowledge && ["owner", "human"].includes(item.kind) && !this.brain.knowledge.acceptsMessage(agent, item, state.id));
    const colleagueReport = (item) => item.kind === "agent" && !item.passive && !item.request
      && item.addressed?.includes(agentId) && !item.handledBy?.includes(agentId) && state.humanQueue.has(item.id);
    const seen = new Set(seenItems.filter((item) => !colleagueReport(item)).map((item) => item.id));
    return () => {
      const signals = [...state.humanQueue.values()].filter((item) => item.planReady && item.addressed.includes(agentId) && this.readyPlanCurrent(state, item, agentId));
      const fresh = [...state.history, ...signals].filter((item) => !seen.has(item.id) && (item.kind === "owner" || item.kind === "human" || colleagueReport(item)));
      for (const item of fresh) seen.add(item.id);
      return fresh.filter((item) => !refused(item));
    };
  }

  /** Agents with their own bot type as themselves; the others share the main bot's indicator. */
  typing(channelId, agents) {
    if (isWebRoom(channelId)) {
      this.emit({ type: "web-typing", room: channelId, agentIds: agents.map((agent) => agent.id) });
      return;
    }
    const chatId = telegramChatId(channelId);
    if (chatId) {
      let shared = false;
      for (const agent of agents) {
        const own = this.telegramClientFor(channelId) || this.tgBots?.client(agent.id);
        if (own) own.typing(chatId);
        else shared = true;
      }
      if (shared) this.telegram.typing(chatId);
      return;
    }
    // Slack shows no typing indicator for a bot user, so there is nothing to send.
    if (isSlackChannel(channelId)) return;
    let shared = false;
    for (const agent of agents) {
      const own = this.bots?.client(agent.id);
      if (own) own.typing(channelId);
      else shared = true;
    }
    if (shared) this.discord.typing(channelId);
  }

  /**
   * Show that this agent is on it, in the way its home allows: the typing
   * indicator refreshed while the turn runs, or on Slack a mark on the message
   * that started it, taken back when the answer arrives.
   */
  showWorking(state, agent, item) {
    const slack = slackIds(state.id);
    if (slack) {
      const ts = String(item?.id || "").startsWith("sl_") ? String(item.id).split("_").pop() : "";
      const client = this.skBots?.client(agent.id) || this.slack;
      if (!ts || !client) return { stop() {} };
      client.react(slack.channelId, ts).catch(() => {});
      return { stop: () => client.unreact(slack.channelId, ts).catch(() => {}) };
    }
    const beat = () => this.typing(state.id, [agent]);
    beat();
    // Discord's indicator lasts about ten seconds, Telegram's about five.
    const timer = setInterval(beat, isTelegramChannel(state.id) ? 4000 : 7000);
    if (timer.unref) timer.unref();
    return { stop: () => clearInterval(timer) };
  }

  endListening(state, agentId) {
    const focus = state.focus || this.engagements[state.id];
    const ids = (focus?.ids || []).filter((id) => id !== agentId);
    state.focus = ids.length ? { ...focus, ids, turn: (focus.turn || []).filter((id) => id !== agentId) } : null;
    this.saveEngagement(state.id, state.focus);
    this.acknowledge(state, agentId, [...state.humanQueue.keys()]);
  }

  async assertColleagueCalls(agent, channelId, text) {
    const unavailable = await this.unreachableColleagues(agent, channelId, text);
    if (unavailable.length) throw new Error(`Message not sent: ${unavailable.map((other) => other.name).join(", ")} cannot receive calls in this conversation. Do not wait for a reply or move the task to another thread. Check list_agents; ask the owner if their involvement is required.`);
  }

  async postDirect(agent, current, target, text, options = {}) {
    const destination = target || current.id;
    if (destination === current.id) await this.assertColleagueCalls(agent, destination, text);
    if (options.endConversation) {
      if (target && target !== current.id) throw new Error("only the current conversation can be ended");
      this.endListening(current, agent.id);
    }
    if (!target || target === current.id) return this.postAs(agent, current, text, undefined, undefined, options);
    let info = this.channels.listFor(agent).find((channel) => channel.id === target);
    // A thread under a channel it may write to counts too, even one opened since the list was made.
    if (!info && transportOf(target) === "discord") info = await this.threadFor(agent, target);
    const allowed = (!agent.sealed && target === (this.brain.knowledge?.ownerMemory ? ownerRoom(this.brain.knowledge.ownerId(agent)) : SALOTTO)) || target === privateRoom(agent.id) || telegramBotAgent(target) === agent.id || this.appThreads.agentIds(target).includes(agent.id) || Boolean(info);
    if (!allowed || !this.channels.isActive(target)) throw new Error("destination not authorized; use list_channels");
    const state = this.state(target);
    if (transportOf(target) === "discord") {
      if (!info?.guildId || !this.allowedGuild(info.guildId)) throw new Error("destination not authorized");
      const own = this.bots?.client(agent.id);
      await (own || this.discord).fetchMessages(target, 1);
    }
    await this.assertColleagueCalls(agent, target, text);
    return this.postAs(agent, state, text, undefined, undefined, { ...options, passive: true });
  }

  /**
   * A thread an agent may write in: under a channel it may write to. Looked up on Discord when the
   * cache does not have it yet (just opened, or archived), and remembered.
   */
  async threadFor(agent, threadId) {
    if (transportOf(threadId) !== "discord" || !/^\d{5,30}$/.test(String(threadId))) return null;
    const listed = this.channels.listFor(agent);
    const known = listed.find((channel) => channel.id === threadId);
    if (known) return known;
    const client = this.bots?.client(agent.id) || this.discord;
    let thread = null;
    try { thread = await client.request("GET", `/channels/${threadId}`); } catch { return null; }
    if (![10, 11, 12].includes(thread?.type)) return null;
    const parent = listed.find((channel) => channel.id === thread.parent_id && !channel.thread);
    if (!parent || !this.allowedGuild(parent.guildId)) return null;
    client.guilds?.get(parent.guildId)?.threads.set(thread.id, { ...thread, guild_id: parent.guildId });
    return { id: thread.id, name: thread.name, kind: "discord", guildId: parent.guildId, guildName: parent.guildName, thread: true, parentId: parent.id };
  }

  /**
   * A Discord channel or thread an agent may write to, read with its own bot (the main one only when the
   * agent has none), as say does: by id or link, its latest messages, those before one, or around a linked one.
   * A Slack conversation or thread is read from Slack, a Telegram chat from the archive.
   */
  async readChannel(agent, target, { limit = 30, before = "", around = "", images = 0 } = {}) {
    const value = String(target || "").trim();
    const slack = slackLink(value) || (isSlackChannel(value) ? { ...slackIds(value), messageTs: "" } : null);
    if (slack) return this.readSlack(agent, slack, { limit, before, images });
    if (isTelegramChannel(value)) return this.readArchived(agent, value, { limit, before });
    const link = discordLink(target);
    const channelId = link?.channelId || String(target || "").trim();
    if (!/^\d{5,30}$/.test(channelId)) throw new Error("give a Discord channel or thread id, or its discord.com/channels link");
    if (link?.guildId && !this.allowedGuild(link.guildId)) throw new Error("channel not authorized: it is in another Discord server");
    const info = this.channels.listFor(agent).find((channel) => channel.id === channelId) || await this.threadFor(agent, channelId);
    if (!info?.guildId || transportOf(channelId) !== "discord" || !this.allowedGuild(info.guildId)) throw new Error("channel not authorized: choose a channel from list_channels or a thread under one");
    const count = Math.max(1, Math.min(100, Math.round(Number(limit) || 30)));
    const anchor = String(around || link?.messageId || "");
    const older = String(before || "");
    const query = new URLSearchParams({ limit: String(count) });
    if (/^\d{5,30}$/.test(older)) query.set("before", older);
    else if (/^\d{5,30}$/.test(anchor)) query.set("around", anchor);
    const client = this.bots?.client(agent.id) || this.discord;
    const raw = await client.request("GET", `/channels/${channelId}/messages?${query}`);
    // A bot without Message Content reads other people's messages as empty: the archive keeps their words.
    const archived = new Map(this.store.recentMessages(channelId, 500).map((item) => [item.id, item]));
    const read = await Promise.all((Array.isArray(raw) ? raw : []).map(async (message) =>
      (!archived.has(message.id) && blankHumanMessage(message) && await this.readAsMentioned(message, channelId)) || message));
    let budget = Math.max(0, Math.floor(Number(images) || 0));
    const messages = [];
    for (const message of read.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)).filter((message) => discordConversationMessage(message, archived.get(message.id)))) {
      const item = this.toItem(message);
      const kept = archived.get(message.id);
      const shown = !message.content?.trim() && kept?.content?.trim() ? { ...item, content: kept.content } : item;
      if (budget > 0) {
        await this.attachImages(shown, message);
        if (shown.images) shown.images = shown.images.slice(0, budget);
        budget -= shown.images?.length || 0;
      }
      messages.push(shown);
    }
    const parentId = info.thread ? info.parentId || "" : "";
    return {
      id: channelId, name: info.name || "", guildId: info.guildId, thread: Boolean(info.thread), parentId,
      parentName: parentId ? this.channels.listFor(agent).find((channel) => channel.id === parentId)?.name || "" : "",
      around: query.has("around") ? anchor : "", messages,
    };
  }

  /**
   * A Slack conversation the agent is in, or a thread inside it, read from Slack: the whole thread
   * from its first message (also what was written before the agent joined), or the channel's latest
   * messages up to a linked one. The archive answers when Slack cannot.
   */
  async readSlack(agent, { channelId, threadTs = "", messageTs = "" }, { limit, before = "", images = 0 } = {}) {
    if (!this.channels.on("slack")) throw new Error("Slack is not switched on here");
    const parentId = slackChannel(channelId);
    const listed = this.channels.listFor(agent);
    const parent = listed.find((channel) => channel.id === parentId);
    if (!parent && this.dmAgentId(parentId) !== agent.id) throw new Error("channel not authorized: choose a Slack channel from list_channels or a thread under one");
    let thread = threadTs;
    if (!thread && messageTs) {
      // A link to a thread's first message opens the thread; one to a plain message reads the channel around it.
      const replies = await this.slackHistory(channelId, 2, messageTs).catch(() => null);
      if ((replies || []).some((event) => event.ts !== messageTs && event.thread_ts === messageTs)) thread = messageTs;
    }
    const id = thread ? slackChannel(channelId, thread) : parentId;
    const older = /(\d{10}\.\d{1,8})$/.exec(String(before || ""))?.[1] || "";
    const count = Math.max(1, Math.min(100, Math.round(Number(limit) || (thread ? 100 : 30))));
    const events = thread
      ? await this.slackHistory(channelId, 2000, thread).catch(() => null)
      : await this.slackHistory(channelId, older ? count + 1 : count, "", older || messageTs).catch(() => null);
    let messages;
    if (events) {
      const client = this.skBots?.client(agent.id) || (this.slack?.user ? this.slack : await this.skBots?.clientIn(channelId)) || this.slack;
      const kept = events
        .filter((event) => (thread ? event.ts === thread || event.thread_ts === thread : !event.thread_ts || event.thread_ts === event.ts))
        .filter((event) => !event.subtype || SLACK_SUBTYPES.has(event.subtype))
        .filter((event) => !older || Number(event.ts) < Number(older))
        .sort((a, b) => Number(a.ts) - Number(b.ts))
        .slice(-count);
      messages = [];
      // The pictures in what is read come with it, up to the budget asked, with the token of the app that reads.
      let budget = Math.max(0, Math.floor(Number(images) || 0));
      for (const event of kept) {
        const item = await this.slackItem({ ...event, channel: channelId }, client, { images: Math.min(4, budget) });
        budget -= item.images?.length || 0;
        const speaker = this.skBots?.agentIdForBot(event.bot_id) || (this.slack?.isOwnMessage(event) ? this.store.agents().find((other) => other.name === event.username)?.id : null);
        const who = speaker && this.store.agent(speaker);
        messages.push(who ? { ...item, kind: "agent", agentId: who.id, authorName: who.name } : item);
      }
    } else {
      const archived = this.store.recentMessages(id, 500);
      const cut = older ? Number(older) * 1000 : Infinity;
      messages = archived.filter((item) => item.at < cut).slice(-count);
    }
    const info = this.channels.info(parentId);
    return {
      id, name: info?.name || channelId, thread: Boolean(thread), parentId: thread ? parentId : "",
      parentName: thread ? info?.name || "" : "", around: messageTs && !thread ? messageTs : "", messages, ...(events ? {} : { source: "archive" }),
    };
  }

  /** A Telegram chat the agent is in: bots get no history from Telegram, so it is what Cora heard. */
  async readArchived(agent, channelId, { limit, before = "" } = {}) {
    const allowed = this.channels.listFor(agent).some((channel) => channel.id === channelId) || telegramBotAgent(channelId) === agent.id;
    if (!allowed || !this.channels.isActive(channelId)) throw new Error("channel not authorized: choose a channel from list_channels");
    const count = Math.max(1, Math.min(100, Math.round(Number(limit) || 30)));
    const archived = this.store.recentMessages(channelId, 2000);
    const end = before ? archived.findIndex((item) => item.id === String(before)) : -1;
    const messages = (end >= 0 ? archived.slice(0, end) : archived).slice(-count);
    return { id: channelId, name: this.channels.info(channelId)?.name || channelId, thread: false, parentId: "", parentName: "", around: "", messages, source: "archive" };
  }

  /**
   * A Discord thread an agent opens through Cora, under a channel it may write to (beside the
   * current thread when it is in one), by its own bot when that bot reads the channel.
   */
  async openThread(agent, currentId, { name, channelId = "" } = {}) {
    const title = String(name || "").trim().slice(0, 100);
    if (!title) throw new Error("the thread needs a name");
    const listed = this.channels.listFor(agent);
    let parentId = String(channelId || currentId || "");
    const here = listed.find((channel) => channel.id === parentId) || (transportOf(parentId) === "discord" ? await this.threadFor(agent, parentId) : null);
    if (here?.thread) parentId = here.parentId;
    const parent = listed.find((channel) => channel.id === parentId && !channel.thread);
    if (!parent || transportOf(parentId) !== "discord" || !this.allowedGuild(parent.guildId)) throw new Error("a thread opens only under a Discord channel from list_channels");
    const own = this.bots?.client(agent.id);
    const client = own && (await this.bots.canRead(agent, parentId).catch(() => false)) ? own : this.discord;
    const thread = await client.request("POST", `/channels/${parentId}/threads`, { body: { name: title, type: 11, auto_archive_duration: 10080 } });
    for (const cache of [this.discord, own]) cache?.guilds?.get(parent.guildId)?.threads.set(thread.id, { ...thread, guild_id: parent.guildId, parent_id: thread.parent_id || parentId, type: thread.type ?? 11 });
    this.log({ type: "message", agentId: agent.id, channelId: parentId, text: `${agent.name} ha aperto il thread «${thread.name}»` });
    return { id: thread.id, name: thread.name, kind: "discord", guildId: parent.guildId, thread: true, parentId };
  }

  resolveThreadHandoffAuthority({ agent, fromChannelId, requester = null, requestOrigin = null, replyTo = null } = {}) {
    if (!agent?.id) throw new Error("invalid thread handoff agent");
    const prevDepth = Number(replyTo?.threadHandoff?.depth || requestOrigin?.threadHandoffDepth || 0);
    if (prevDepth >= MAX_THREAD_HANDOFF_DEPTH) throw new Error("maximum thread handoff depth reached; continue in the current thread");
    if (requestOrigin?.meetUnauthenticated || replyTo?.meetUnauthenticated) throw new Error("unauthenticated request cannot hand off a thread");
    const fromTransport = transportOf(fromChannelId || "");
    const fromState = fromChannelId ? this.state(fromChannelId) : { id: "" };
    const originKind = requester?.kind === "owner" ? "owner" : (requestOrigin?.kind || (requester?.kind === "authorized" ? "human" : ""));
    const originId = String(requester?.id || requestOrigin?.authorId || replyTo?.authorId || "");
    const originName = String(requester?.name || replyTo?.authorName || (originKind === "owner" ? "owner" : "user"));
    if (originKind === "owner") {
      const authorId = fromTransport === "discord" && originId ? originId : (this.store.settings.ownerIds[0] || originId || "owner");
      return { kind: "owner", authorId, authorName: originName, delegated: false, depth: prevDepth + 1 };
    }
    if (originKind === "human" && originId) {
      if (fromTransport === "discord") {
        const probe = { kind: "human", authorId: originId };
        if (!this.isOwner(originId) && !this.authorized(probe, agent, { id: fromChannelId })) {
          throw new Error("requester is not authorized for this agent");
        }
        return { kind: "human", authorId: originId, authorName: originName, delegated: false, depth: prevDepth + 1 };
      }
      const owns = this.ownsAgent({ authorId: originId }, agent, fromState)
        || Boolean(this.brain.knowledge?.ownerMemory && this.brain.knowledge.proprietorIds(agent).includes(originId));
      if (!owns) throw new Error("cross-transport non-owner thread handoff is not authorized");
      const discordOwner = this.store.agentOwnerChats(agent).find((entry) => entry.startsWith("discord:"))?.slice("discord:".length) || "";
      if (!discordOwner) throw new Error("requester has no linked Discord identity for thread handoff");
      return { kind: "human", authorId: discordOwner, authorName: originName, delegated: false, depth: prevDepth + 1 };
    }
    if (requestOrigin?.delegated) {
      const discordOwner = this.store.agentOwnerChats(agent).find((entry) => entry.startsWith("discord:"))?.slice("discord:".length) || "";
      const authorId = (this.brain.knowledge?.ownerMemory ? discordOwner : "") || this.store.settings.ownerIds[0] || originId;
      if (!authorId) throw new Error("delegated thread handoff has no authorized owner identity");
      return { kind: "human", authorId, authorName: originName || "delegated", delegated: true, depth: prevDepth + 1 };
    }
    throw new Error("thread handoff requires an authorized requester");
  }

  canHandoffThread(options) {
    this.resolveThreadHandoffAuthority(options);
    return true;
  }

  /**
   * Immediately start the agent's real turn in a newly opened Discord thread, inheriting the
   * current turn's authorization without going through a future reminder.
   */
  async handoffThread({ agent, fromChannelId, thread, task, requester = null, requestOrigin = null, replyTo = null, traceId = "", announced = false } = {}) {
    const taskText = String(task || "").trim().slice(0, 4000);
    if (!taskText) throw new Error("thread handoff needs a task");
    if (!thread?.id) throw new Error("invalid thread handoff target");
    const authority = this.resolveThreadHandoffAuthority({ agent, fromChannelId, requester, requestOrigin, replyTo });
    const channel = this.channelMeta(thread.id);
    if (channel.guildId && !this.allowedGuild(channel.guildId)) throw new Error("that server is not one this Cora works in");
    if (!this.agentsFor(thread.id).some((candidate) => candidate.id === agent.id)) throw new Error(`${agent.name} does not listen to the new thread`);
    if (transportOf(thread.id) === "discord" && this.bots && !await this.bots.canRead(agent, thread.id)) {
      throw new Error(`${agent.name}'s Discord bot cannot read the new thread`);
    }
    const targetState = this.state(thread.id);
    const fromLabel = fromChannelId ? this.channels.label(fromChannelId) : "";
    const item = {
      id: `handoff_${randomBytes(8).toString("hex")}`,
      at: Date.now(),
      authorId: authority.authorId,
      authorName: authority.authorName,
      kind: authority.kind,
      agentId: null,
      ...(authority.delegated ? { delegated: true } : {}),
      content: `@${agent.name} ${taskText}${fromLabel ? `\n[lavoro spostato da ${fromLabel}]` : ""}`,
      others: [],
      threadHandoff: {
        fromChannelId: fromChannelId || "",
        fromChannelName: fromLabel,
        fromTraceId: traceId || "",
        agentId: agent.id,
        depth: authority.depth,
      },
    };
    if (item.kind !== "owner" && !item.delegated && !this.authorized(item, agent, targetState)) {
      throw new Error("requester is not authorized in the target thread");
    }
    if (this.brain.knowledge && !this.brain.knowledge.acceptsMessage(agent, item, thread.id)) {
      throw new Error(`${agent.name} cannot accept a thread handoff for this requester`);
    }
    await this.ensureHistory(targetState);
    if (!announced) {
      await this.notice(thread.id, `🧵 Lavoro spostato${fromLabel ? ` da ${fromLabel}` : ""} per ${agent.name}: ${taskText}`.slice(0, 1500)).catch(() => {});
    }
    await this.ingest(targetState, item);
    if (!item.addressed?.includes(agent.id)) {
      throw new Error(`${agent.name} could not be addressed in the new thread`);
    }
    this.log({ type: "message", agentId: agent.id, channelId: thread.id, text: `handoff thread${fromLabel ? ` da ${fromLabel}` : ""}: ${taskText.slice(0, 240)}` });
    return {
      messageId: item.id,
      threadId: thread.id,
      threadName: thread.name,
      parentId: thread.parentId || "",
      url: thread.guildId ? `https://discord.com/channels/${thread.guildId}/${thread.id}` : "",
      task: taskText.slice(0, 500),
      depth: authority.depth,
    };
  }

  /** The names a chat person was heard by since Cora started (a Discord nickname, a username), in every conversation of that platform. */
  personNames(transport, id) {
    const places = transport === "slack" || transport === "discord" ? [...this.knownPeople.keys()].filter((where) => where.startsWith("sl:") === (transport === "slack")) : [];
    return [...new Set(places.flatMap((where) => [...(this.knownPeople.get(where)?.get(id) || [])]))];
  }

  learnPerson(where, id, names) {
    if (!where || !id) return;
    if (!this.knownPeople.has(where)) this.knownPeople.set(where, new Map());
    const people = this.knownPeople.get(where);
    if (!people.has(id)) people.set(id, new Set());
    for (const name of names) if (String(name || "").trim()) people.get(id).add(String(name).trim());
  }

  /**
   * The channel as an agent's turn sees it, with whom it can tag there: one name per person,
   * written as Cora turns it into a real mention, the owner first.
   */
  turnChannel(channelId) {
    const channel = this.channelMeta(channelId);
    const transport = transportOf(channelId);
    if (transport !== "discord" && transport !== "slack") return channel;
    const owners = new Set(transport === "slack" ? this.store.settings.slackOwnerIds : this.store.settings.ownerIds);
    const byId = new Map();
    for (const [name, id] of this.peopleFor({ id: channelId })) if (id && !byId.has(id)) byId.set(id, name);
    const people = [...byId].map(([id, name]) => ({ name, owner: owners.has(id) })).sort((a, b) => Number(b.owner) - Number(a.owner)).slice(0, 25);
    return { ...channel, people };
  }

  /**
   * The people of this conversation, [id, name]: who wrote in it or was tagged in it; for a thread also in its
   * channel, for a channel also in its threads. Never the rest of the server or of the workspace.
   */
  presentPeople(state) {
    const slack = slackIds(state.id);
    const parentId = slack ? "" : this.channelMeta(state.id)?.parentId;
    const threads = slack || parentId ? [] : (this.channels?.list?.() || []).filter((channel) => channel.thread && channel.parentId === state.id).map((channel) => channel.id);
    const keys = slack ? [`sl:${slack.channelId}`] : [...new Set([state.id, parentId, ...threads].filter(Boolean).map(String))];
    const found = this.store.people(keys, slack ? `sl:${slack.channelId}:` : "").map((row) => [String(row.id), row.name]);
    for (const key of keys) for (const [id, names] of this.knownPeople.get(key) || []) for (const name of names) found.push([String(id), name]);
    return found;
  }

  /**
   * Who a message in this channel can tag, name → id: the people of this conversation (presentPeople), never
   * someone who only wrote elsewhere on the server. Agents are tagged through their own bots instead, and a name
   * two people share tags nobody.
   */
  peopleFor(state) {
    if (transportOf(state.id) !== "slack" && !this.channelMeta(state.id).guildId) return new Map();
    const found = this.presentPeople(state);
    const agents = new Set(this.store.agents().map((agent) => normalize(agent.name)));
    // By name as written in the chat, and by the same name in any case or accent: null when two people share it.
    const names = new Map();
    const ids = new Map();
    for (const [id, name] of found) {
      const key = normalize(name);
      if (agents.has(key)) continue;
      ids.set(key, ids.has(key) && ids.get(key) !== id ? null : id);
      names.set(name, key);
    }
    return new Map([...names].map(([name, key]) => [name, ids.get(key)]));
  }

  async discordMentions(agent, state, text) {
    const parts = String(text || "").split(/(```[\s\S]*?```|`[^`\n]*`)/g);
    for (const other of this.agentsFor(state.id)) {
      if (other.id === agent.id) continue;
      const id = this.bots?.client(other.id)?.user?.id;
      if (!id) continue;
      const name = other.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const tagged = new RegExp(`(^|[^\\p{L}\\p{N}_@.])@${name}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, "giu");
      if (!parts.some((part, index) => index % 2 === 0 && tagged.test(part))) continue;
      if (!await this.bots.canRead(other, state.id)) continue;
      for (let index = 0; index < parts.length; index += 2) {
        parts[index] = parts[index].replace(tagged, `$1<@${id}>`);
      }
    }
    if (parts.some((part, index) => index % 2 === 0 && part.includes("@"))) tagPeople(parts, this.peopleFor(state));
    return parts.join("");
  }

  replyDelivery(item) {
    if (item?.replyMode === "text") return { replyMode: "text" };
    return item?.voice ? { replyMode: item.replyMode === "both" ? "both" : "voice", language: item.spokenIn || "" } : {};
  }

  async postAs(agent, state, text, file, traceId, { voice = false, replyMode, language = "", traceId: deliveryTraceId, ...options } = {}) {
    traceId ||= replyMode === "voice" ? deliveryTraceId : undefined;
    if (replyMode === "voice" && text) {
      const files = file ? await this.deliver(agent, state, "", file, traceId, options) : [];
      const spoken = await this.speak(agent, state, text, language, { ...options, archive: true, traceId });
      if (spoken.error) {
        state.voiceFailures ??= new Map();
        if (Date.now() - (state.voiceFailures.get(agent.id) || 0) > 60000) {
          state.voiceFailures.set(agent.id, Date.now());
          await this.deliver(agent, state, this.store.settings.language === "en" ? "I couldn't send the voice message. Please retry or ask for a written reply." : "Non riesco a inviare il vocale. Riprova oppure chiedimi una risposta scritta.", undefined, traceId, { passive: true });
        }
        throw new Error(`voice message not delivered: ${spoken.error}`);
      }
      const sent = [...files, ...spoken.messages];
      sent.voice = spoken;
      return sent;
    }
    const sent = await this.deliver(agent, state, text, file, traceId, options);
    if ((replyMode === "both" || (!replyMode && voice)) && text) sent.voice = await this.speak(agent, state, text, language);
    return sent;
  }

  async speak(agent, state, text, language = "", { archive = false, traceId, ...options } = {}) {
    const callVoice = Boolean(this.callVoice?.speaks && (await this.voice?.hasEncoder?.()));
    if (!this.voice?.enabled && !callVoice) return { error: "No voice provider is connected: configure Local Voice or Soniox in Settings" };
    const parts = speechParts(text);
    if (!parts.length) return { error: "nothing in this message can be said aloud" };
    try {
      const tongue = (VOICE_LANGUAGES.includes(language) && language) || agent.voiceLanguage || this.store.settings.language || "it";
      // The same voice as in a voice call: Fish when it is connected, Soniox otherwise.
      const voice = callVoice ? "" : await this.voice.voiceFor(agent, tongue);
      const messages = [];
      for (const [index, part] of parts.entries()) {
        const note = callVoice
          ? await this.voice.noteFromPcm(await this.callVoice.speech(agent, part, tongue), 24000)
          : await this.voice.voiceNote(part, { voice, language: tongue });
        const content = parts.length === 1 ? text : part;
        const metadata = { ...options, traceId, text: archive ? content : "", voiceOnly: archive, continuation: index > 0 };
        const sent = await this.postVoice(agent, state, note, metadata);
        if (!sent?.length) throw new Error("the platform returned no voice message");
        if (archive && !isWebRoom(state.id)) this.recordReply(agent, state, content, undefined, traceId, sent, { ...metadata, voiceOnly: true });
        messages.push(...sent);
      }
      return { messages };
    } catch (error) {
      this.log({ type: "error", agentId: agent.id, channelId: state.id, text: `voce: ${error.message}` });
      return { error: error.message };
    }
  }

  async postVoice(agent, state, note, { text = "", traceId, voiceOnly = false, ...options } = {}) {
    const clip = { name: this.store.settings.language === "en" ? "voice-message.mp3" : "messaggio-vocale.mp3", data: note.mp3, type: "audio/mpeg" };
    if (isWebRoom(state.id)) return this.postWeb(agent, state, text, clip, traceId, voiceOnly ? { ...options, voiceOnly } : { passive: true, silent: true });
    const chatId = telegramChatId(state.id);
    if (chatId) {
      const own = this.telegramClientFor(state.id) || this.tgBots?.client(agent.id);
      if (own && (telegramBotAgent(state.id) || !this.telegram.token || await this.tgBots.inChat(agent.id, chatId))) {
        try { return await own.voiceNote(chatId, note); }
        catch (error) { this.log({ type: "warning", agentId: agent.id, channelId: state.id, text: `vocale col bot Telegram suo: ${error.message}; lo mando col bot principale` }); }
      }
      return this.telegram.voiceNote(chatId, { ...note, name: agent.name });
    }
    if (slackIds(state.id)) {
      const info = this.channels.info(state.id);
      const own = this.skBots?.client(agent.id);
      if (own && (info.direct || await this.skBots.inChannel(agent.id, info.channelId))) return [await own.upload(info.channelId, clip, { threadTs: info.threadTs })];
      if (!this.slack?.user) throw new Error("no Slack app in this conversation");
      return [await this.slack.upload(info.channelId, clip, { threadTs: info.threadTs, name: agent.name, avatarUrl: agent.avatarUrl })];
    }
    // Discord: a real voice message needs the agent's own bot (webhooks cannot send one); otherwise an audio file.
    const own = this.bots?.client(agent.id);
    const shared = () => this.discord.post(state.id, { username: agent.name, avatarUrl: agent.avatarUrl, content: "", file: clip });
    if (!own && this.bots?.token(agent)) throw new Error("agent Discord bot is not connected");
    if (!own) return shared();
    if (note.ogg) {
      try { return await own.voiceNote(state.id, note); }
      catch (error) { this.log({ type: "warning", agentId: agent.id, channelId: state.id, text: `vocale Discord: ${error.message}; lo mando come file audio` }); }
    }
    try { return await own.say(state.id, { content: "", file: clip }); }
    catch (error) {
      if (this.dmAgent.has(state.id) || state.mainBlind || this.channelMeta(state.id).parentId) throw error;
      return shared();
    }
  }

  harnessUpdateFailure(agent, state, error, retryMessage = "") {
    const model = String(agent?.model || this.store.settings.defaultModel || "");
    const providerHint = model.includes("/") ? model.split("/", 1)[0] : "";
    const info = detectHarnessUpdateError(error, { providerHint });
    if (!info) return null;
    const inPanel = isWebRoom(state.id);
    return {
      text: formatHarnessUpdateMessage(info, { language: this.store.settings.language, inPanel }),
      action: {
        kind: "harness-update",
        provider: info.provider,
        product: info.product,
        ...(info.currentVersion ? { currentVersion: info.currentVersion } : {}),
        ...(info.requiredVersion ? { requiredVersion: info.requiredVersion } : {}),
        ...(retryMessage ? { retryMessage: String(retryMessage).slice(0, 1500) } : {}),
      },
    };
  }

  async deliver(agent, state, text, file, traceId, { ping = "", tgMention = null, request, action, components, keyboard, slackButtons, passive = false, delegationAuthorized = false, returnToAgentId = "" } = {}) {
    if (isWebRoom(state.id)) return this.postWeb(agent, state, text, file, traceId, { request, action, passive, delegationAuthorized, returnToAgentId });
    const chatId = telegramChatId(state.id);
    const slack = slackIds(state.id);
    const unavailable = await this.unreachableColleagues(agent, state.id, text);
    if (unavailable.length) {
      const parts = String(text || "").split(/(```[\s\S]*?```|`[^`\n]*`)/g);
      for (let index = 0; index < parts.length; index += 2) {
        for (const other of unavailable) parts[index] = parts[index].replace(new RegExp(`(^|[^\\p{L}\\p{N}_@.])@${escapeName(other.name)}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, "giu"), "$1" + other.name);
      }
      const names = unavailable.map((other) => other.name).join(", ");
      const warning = this.store.settings.language === "en" ? `Cora: ${names} cannot receive calls in this conversation; no call was delivered to them.` : `Cora: ${names} non può ricevere richiami in questa conversazione; nessun richiamo gli è stato consegnato.`;
      text = `${parts.join("")}\n\n${warning}`;
    }
    // The ping (a mention of the owner) goes out with the message but stays out of the archive and the agents' transcripts.
    const body = chatId ? text || "" : slack ? await this.slackMentions(agent, state, text) : await this.discordMentions(agent, state, text);
    const content = ping && body ? `${ping} ${body}` : body;
    let sent;
    if (chatId) sent = await this.postTelegram(agent, chatId, content, file, state.id, keyboard, tgMention);
    else if (slack) sent = await this.postSlack(agent, state, content, file, slackButtons);
    else {
      const own = this.bots?.client(agent.id);
      const shared = () => this.discord.post(state.id, { username: agent.name, avatarUrl: agent.avatarUrl, content, file, components });
      if (!own && this.bots?.token(agent)) throw new Error("agent Discord bot is not connected");
      if (!own) sent = await shared();
      else {
        try { sent = await own.say(state.id, { content, file, components }); }
        catch (error) {
          const channel = this.channelMeta(state.id);
          if (error.status !== 403 || error.sentCount || state.mainBlind || this.dmAgent.has(state.id) || channel.parentId || !channel.guildId || !this.allowedGuild(channel.guildId)) throw error;
          await own.fetchMessages(state.id, 1);
          await this.discord.fetchMessages(state.id, 1);
          this.log({ type: "warning", agentId: agent.id, channelId: state.id, text: "Il bot dell'agente non può scrivere qui; rispondo con la sua identità tramite il bot principale autorizzato." });
          sent = await shared();
        }
      }
    }
    if (text) this.recordReply(agent, state, text, file, traceId, sent, { request, passive, delegationAuthorized, returnToAgentId });
    return sent;
  }

  recordReply(agent, state, text, file, traceId, sent, { request, passive = false, delegationAuthorized = false, voiceOnly = false, continuation = false, returnToAgentId = "" } = {}) {
    const last = sent.at(-1);
    const chatId = telegramChatId(state.id);
    const slack = slackIds(state.id);
    if (text) {
      const item = {
        id: chatId && last?.message_id ? `tg_${chatId}_${last.message_id}`
          : slack && last?.ts ? `sl_${slack.channelId}_${last.ts}`
          : last?.id || `local_${Date.now()}`,
        at: Date.now(),
        authorId: null,
        authorName: agent.name,
        kind: "agent",
        agentId: agent.id,
        content: file ? `${text} [file: ${file.name}]` : text,
        traceId,
        request,
        passive,
        ...(returnToAgentId ? { returnToAgentId, handoffResult: true } : {}),
        ...(voiceOnly ? { voiceOnly: true } : {}),
      };
      this.push(state, item);
      this.store.appendArchive(state.id, item);
      this.restartInactivity(state, agent.id, item.at);
      if (!passive && !continuation) {
        this.queueColleagues(state, item, delegationAuthorized);
      }
    }
  }

  returnSpokenResult(state, agent, request, result, since) {
    const returnToAgentId = !result.stopped && !result.asked && result.spoken ? this.colleagueRequester(request, state) : "";
    if (!returnToAgentId) return;
    const item = state.history.findLast((message) => message.agentId === agent.id && message.at >= since && !message.passive && !message.request);
    if (!item || item.handoffResult) return;
    Object.assign(item, { returnToAgentId, handoffResult: true });
    this.queueColleagues(state, item, Boolean(request.delegated));
  }

  cancelColleagueReturns(channelId, agentId) {
    const cancelled = this.store.value("cancelledColleagueReturns", {});
    cancelled[channelId] = { ...cancelled[channelId], [agentId]: Date.now() };
    this.store.setValue("cancelledColleagueReturns", cancelled);
  }

  colleagueRequester(item, state) {
    if (item?.kind !== "agent" || !item.delegated || item.handoffResult) return "";
    const cancelledAt = this.store.value("cancelledColleagueReturns", {})[state.id]?.[item.agentId] || 0;
    return cancelledAt && Number(item.at) <= cancelledAt ? "" : item.agentId || "";
  }

  queueReadyPlan(plan, source, requestId) {
    const state = this.state(plan.channelId);
    if (!state.focus?.ids.includes(plan.agentId)) return;
    const agent = this.store.agent(plan.agentId);
    if (!agent?.enabled) return;
    const id = `plan-ready:${plan.id}:${plan.revision}:${source.id}:${source.revision}`;
    const content = withPromptLanguage(this.brain.agentLanguage(agent), () => L`I prerequisiti del passo ${plan.next} sono completati. Riprendi il piano se la richiesta attuale lo autorizza.`);
    const item = { id, kind: "agent", authorName: "Cora", agentId: source.agentId, content, at: Date.now(),
      addressed: [plan.agentId], handoffResult: true, planReady: { id: plan.id, revision: plan.revision, requestId } };
    state.humanQueue.set(id, item);
    this.schedule(state, 300);
  }

  readyPlanCurrent(state, item, agentId) {
    const plan = this.store.plans.open(state.id, agentId);
    const stoppedAt = this.store.value("cancelledColleagueReturns", {})[state.id]?.[agentId] || 0;
    const agent = this.store.agent(agentId);
    return agent?.enabled && state.focus?.ids.includes(agentId) && plan?.id === item.planReady.id && plan.revision === item.planReady.revision
      && plan.next && Date.parse(plan.updatedAt) > stoppedAt && this.store.plans.canShare(agentId, item.agentId)
      && (!this.brain.knowledge || this.brain.knowledge.acceptsMessage(agent, item, state.id));
  }

  readyPlanOrigin(state, item, agent) {
    const id = item.planReady.requestId;
    if (!id) return null;
    const request = state.history.find((entry) => entry.id === id) || this.store.archivedMessage(state.id, id);
    if (request?.meetUnauthenticated) return null;
    const person = this.requestPerson(request, state.id);
    if (!person?.messageId || person.channelId !== state.id) return null;
    if (isWebRoom(state.id) && this.store.panelUser(person.id)?.blocked !== false) return null;
    const origin = { kind: person.kind, authorId: person.id, id: person.messageId };
    if (this.brain.knowledge && !this.brain.knowledge.acceptsMessage(agent, origin, state.id)) return null;
    return this.recoveredRequestAuthorized(origin, agent, state) ? origin : null;
  }

  queueColleagues(state, item, authorized = false) {
    if (!state.focus?.ids.includes(item.agentId)) return;
    const called = this.agentsFor(state.id).filter((agent) => agent.id !== item.agentId
      && (colleagueCalled(item.content, agent.name) || (item.handoffResult && item.returnToAgentId === agent.id && state.focus.ids.includes(agent.id))));
    if (!called.length) return;
    item.addressed = called.map((agent) => agent.id);
    item.delegated = authorized;
    state.humanQueue.set(item.id, item);
    this.schedule(state, 300);
  }

  /** An agent naming another one turns into a real Slack mention, so that agent is pinged. */
  async slackMentions(agent, state, text) {
    const parts = String(text || "").split(/(```[\s\S]*?```|`[^`\n]*`)/g);
    const info = this.channels.info(state.id);
    for (const other of this.agentsFor(state.id)) {
      if (other.id === agent.id) continue;
      const id = this.skBots?.client(other.id)?.user?.id;
      if (!id || !(await this.skBots.inChannel(other.id, info.channelId))) continue;
      const name = other.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const tagged = new RegExp(`(^|[^\\p{L}\\p{N}_@.])@${name}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, "giu");
      for (let index = 0; index < parts.length; index += 2) {
        parts[index] = parts[index].replace(tagged, `$1<@${id}>`);
      }
    }
    if (parts.some((part, index) => index % 2 === 0 && part.includes("@"))) tagPeople(parts, this.peopleFor(state));
    return parts.join("");
  }

  /** As the agent's own Slack app when it is in the conversation, otherwise through the main app with its name and avatar. */
  async postSlack(agent, state, text, file, buttons = null) {
    const info = this.channels.info(state.id);
    const payload = { content: text || "", file, threadTs: info.threadTs, ...(buttons ? { buttons } : {}) };
    const own = this.skBots?.client(agent.id);
    if (own && (info.direct || await this.skBots.inChannel(agent.id, info.channelId))) {
      try {
        return await own.say(info.channelId, payload);
      } catch (error) {
        if (error.sentCount || info.direct) throw error;
        this.skBots.forgetMembership(agent.id);
        this.log({ type: "warning", agentId: agent.id, channelId: state.id, text: `app Slack sua: ${error.message}; scrivo con l'app principale` });
      }
    }
    return this.slackSay(info.channelId, { ...payload, name: agent.name, avatarUrl: agent.avatarUrl }, agent.id);
  }

  /**
   * Words for a Slack conversation through the main app when it is in there,
   * otherwise through another agent's app that is: the main app is often in no channel at all.
   */
  async slackSay(channelId, payload, except = "") {
    if (this.slack?.user) {
      try { return await this.slack.say(channelId, payload); }
      catch (error) { if (error.sentCount || !["channel_not_found", "not_in_channel"].includes(error.slack)) throw error; }
    }
    const other = await this.skBots?.clientIn(channelId, except);
    if (!other) throw new Error("no Slack app in this conversation");
    return other.say(channelId, payload);
  }

  /** As the agent's own Telegram bot when it is in the chat, otherwise through the main bot with its name on top. */
  /** The bot a Telegram chat is answered through: an agent's own private chat only by that bot. */
  telegramClientFor(channelId) {
    const privateBot = telegramBotAgent(channelId);
    return privateBot ? this.tgBots?.client(privateBot) || null : null;
  }

  async postTelegram(agent, chatId, text, file, channelId = "", keyboard = null, mention = null) {
    if (telegramBotAgent(channelId)) {
      const bot = this.telegramClientFor(channelId);
      if (!bot) throw new Error("il bot Telegram di questo agente non è collegato");
      return bot.say(chatId, { content: text || "", file, keyboard, mention });
    }
    const own = this.tgBots?.client(agent.id);
    // Without a main bot, an agent's own bot is the only voice there is.
    const main = Boolean(this.telegram.token);
    if (own && (!main || await this.tgBots.inChat(agent.id, chatId))) {
      try {
        return await own.say(chatId, { content: text || "", file, keyboard, mention });
      } catch (error) {
        if (!main) throw error;
        this.tgBots.forgetMembership(agent.id);
        this.log({ type: "warning", agentId: agent.id, channelId: telegramChannel(chatId), text: `bot Telegram suo: ${error.message}; scrivo col bot principale` });
      }
    }
    return this.telegram.say(chatId, { content: text || "", file, name: agent.name, keyboard, mention });
  }

  /** A message in a panel room: archived like a Discord one and pushed live to the panel. */
  /** Where the panel shows a room: the salotto, a thread in app, or the agent's private chat. */
  webRoomUrl(id, agent) {
    if (isSalotto(id)) return "/#/salotto";
    if (isAppThread(id)) return `/#/chat/${id}`;
    return `/#/agent/${agent.id}/chat`;
  }

  postWeb(agent, state, text, file, traceId, { request, action, passive = false, silent = false, delegationAuthorized = false, voiceOnly = false, continuation = false, returnToAgentId = "" } = {}) {
    const item = {
      id: `web_${randomBytes(8).toString("hex")}`,
      at: Date.now(),
      authorId: null,
      authorName: agent.name,
      kind: "agent",
      agentId: agent.id,
      content: file ? `${text || ""} [file: ${file.name}]`.trim() : text,
      traceId,
      file: file ? this.saveWebFile(file, agent) : undefined,
      request,
      ...(action ? { action } : {}),
      passive,
      ...(returnToAgentId ? { returnToAgentId, handoffResult: true } : {}),
      ...(voiceOnly ? { voiceOnly: true } : {}),
    };
    this.push(state, item);
    this.store.appendArchive(state.id, item);
    this.restartInactivity(state, agent.id, item.at);
    if (text && !passive && !continuation) {
      this.queueColleagues(state, item, delegationAuthorized);
    }
    this.emit({ type: "web-message", room: state.id, item });
    // Nobody has the panel open: the reply reaches the owner's phone.
    if (this.notifier?.enabled && !this.watching() && !item.request && !silent) {
      const url = this.webRoomUrl(state.id, agent);
      this.notifier.notify({ userId: this.appThreads.get(state.id)?.ownerId || this.memoryOwner?.(agent) || "", title: agent.name, body: voiceOnly ? `🎙 ${file?.name}` : text || `📎 ${file?.name}`, url, tag: state.id }).catch(() => {});
    }
    return [item];
  }

  /**
   * An agent asking the owner something. The question lands where the
   * conversation is: in a Discord, Telegram or Slack channel it mentions the owner and
   * offers the answers as buttons (as text in voice); in a
   * panel room it shows quick answers and goes out as a push. Without a
   * conversation it goes to the agent's private room. The owner's next message
   * there, typed or tapped, is the answer and goes to this agent.
   */
  async askOwner(agent, { question, choices = [] }, { channelId, replyTo, traceId } = {}) {
    const text = String(question || "").trim().slice(0, 1500);
    if (!text) throw new Error("empty question");
    const now = Date.now();
    const recent = (this.requestsByAgent.get(agent.id) || []).filter((at) => now - at < 24 * 3600 * 1000);
    if (recent.length && now - recent[recent.length - 1] < 60000) throw new Error("you asked the owner something less than a minute ago: wait for the answer");
    if (recent.length >= 30) throw new Error("daily limit of requests reached");
    recent.push(now);
    this.requestsByAgent.set(agent.id, recent);
    const here = channelId && (isWebRoom(channelId) || this.channels?.isActive(channelId));
    const state = this.state(here ? channelId : privateRoom(agent.id));
    await this.ensureHistory(state);
    const clean = [...new Set((Array.isArray(choices) ? choices : []).map((choice) => String(choice).trim().slice(0, 40)).filter(Boolean))].slice(0, 4);
    const request = { choices: clean };
    const english = this.store.settings.language === "en";
    let item, ref = null, asked = "";
    if (isWebRoom(state.id)) {
      [item] = await this.postAs(agent, state, text, undefined, traceId, { request, ...this.replyDelivery(replyTo) });
      this.emit({ type: "request", agentId: agent.id });
      if (this.notifier?.enabled) {
        const url = this.webRoomUrl(state.id, agent);
        const recipients = isAppThread(state.id) ? [this.appThreads.get(state.id)?.ownerId || ""] : this.brain.knowledge?.ownerMemory && state.id === privateRoom(agent.id) ? this.brain.knowledge.proprietorIds(agent).filter(id => { const person = this.store.panelUser(id); return person && !person.blocked && this.store.allowsPanelUser({ ...person, emailVerified: true }); }) : [this.memoryOwner?.(agent) || ""];
        for (const userId of recipients) this.notifier.notify({ userId, title: english ? `${agent.name} asks you` : `${agent.name} ti chiede`, body: replyTo?.voice && replyTo.replyMode !== "text" && replyTo.replyMode !== "both" ? (english ? "Voice message" : "Messaggio vocale") : text, url, tag: `request-${agent.id}` }).catch(() => {});
      }
    } else {
      const slack = slackIds(state.id);
      const person = this.askedPerson(agent, state, replyTo);
      const owner = person?.id || "";
      asked = owner;
      // On Discord, Telegram and Slack the answers are buttons: a press is the answer, typed or not. A reply in voice only says them.
      const delivery = this.replyDelivery(replyTo);
      const pressable = clean.length && delivery.replyMode !== "voice";
      const markup = !pressable ? {} : slack ? { slackButtons: choiceSlackButtons(agent, clean) } : telegramChatId(state.id) ? { keyboard: choiceKeyboard(agent, clean) } : { components: choiceButtons(agent, clean) };
      const body = clean.length && !pressable ? `${text}\n${english ? "Answers" : "Risposte"}: ${clean.join(" · ")}` : text;
      // Telegram has no <@id> markup: a group gets a real mention of the owner, a private chat is already theirs.
      const tgChat = telegramChatId(state.id);
      const tgMention = tgChat && owner && Number(tgChat) < 0 ? { id: owner, name: person.name || this.store.ownerName() || (english ? "Owner" : "Proprietario") } : null;
      const sent = await this.postAs(agent, state, body, undefined, traceId, { ping: owner && !tgChat ? `<@${owner}>` : "", tgMention, request, ...markup, ...delivery });
      item = state.history.findLast((entry) => entry.agentId === agent.id && entry.request === request);
      const last = Array.isArray(sent) ? sent.at(-1) : null;
      ref = slack ? { ts: String(last?.ts || ""), channel: String(last?.channel || "") }
        : telegramChatId(state.id) ? { messageId: String(last?.message_id || ""), content: String(last?.text ?? last?.caption ?? "") }
        : { messageId: String(last?.id || ""), webhook: Boolean(last?.webhook_id), botId: String(last?.author?.id || ""), content: String(last?.content || "") };
    }
    if (clean.length) {
      const record = this.choices.add({ agentId: agent.id, channelId: state.id, question: text, choices: clean, ref: ref || { messageId: String(item?.id || "") }, personId: asked });
      this.emit({ type: "choice", agentId: agent.id, channelId: state.id, id: record.id, status: "open" });
    }
    state.request = { agentId: agent.id, at: Date.now(), ...(asked ? { personId: String(asked) } : {}) };
    this.log({ type: "request", agentId: agent.id, channelId: state.id, text: text.slice(0, 300), ...(traceId ? { traceId } : {}) });
    return { id: item?.id, where: this.channels?.label(state.id) || state.id, here: Boolean(here) };
  }

  /**
   * The person a request comes from: its author, or, when a colleague passed it on, the person who started that
   * chain (each agent's turn keeps in its trace the message it answers).
   */
  requestPerson(item, channelId, hops = 0) {
    if (!item || hops > 5) return null;
    const person = item.kind === "owner" || item.kind === "human" || (!item.kind && !item.agentId);
    if (person) return item.authorId ? { id: String(item.authorId), name: String(item.authorName || ""), kind: item.kind || "human", messageId: item.id, channelId, ...(item.meetUnauthenticated ? { meetUnauthenticated: true } : {}) } : null;
    if (item.kind !== "agent" || !item.traceId) return null;
    const trace = this.brain?.traces?.get?.(item.traceId) || this.store.trace(item.traceId);
    const origin = trace?.requestOrigin;
    if (!origin?.id) return null;
    const where = String(trace.channelId || channelId || "");
    const message = this.states.get(where)?.history?.find((entry) => entry.id === origin.id) || (where ? this.store.archivedMessage(where, origin.id) : null);
    return this.requestPerson(message ? { ...message, ...origin } : origin, where, hops + 1);
  }

  /**
   * Whom an agent's question tags: the person who started the request, when they may decide for the agent (an owner
   * of the space, one of the agent's owners, someone allowed to put it to work) and are in this conversation;
   * otherwise the agent's own owner when they are in it, else the owner of the space (not on Telegram, where a
   * question without a requester mentions nobody). Never someone who is not in the conversation.
   */
  askedPerson(agent, state, replyTo) {
    const transport = transportOf(state.id);
    const settings = this.store.settings;
    const spaceOwners = ((transport === "slack" ? settings.slackOwnerIds : transport === "telegram" ? settings.telegramOwnerIds : settings.ownerIds) || []).map(String);
    const here = new Map();
    for (const [id, name] of this.presentPeople(state)) if (!here.has(id)) here.set(id, name);
    const origin = this.requestPerson(replyTo, state.id);
    if (origin && !origin.meetUnauthenticated && here.has(origin.id)) {
      const decides = origin.kind === "owner" || spaceOwners.includes(origin.id) || this.ownsAgent({ authorId: origin.id }, agent, state) || this.authorized({ kind: "human", authorId: origin.id }, agent, state);
      if (decides) return { id: origin.id, name: origin.name || here.get(origin.id) || "" };
    }
    const own = this.store.agentOwnerChats(agent).filter((id) => id.startsWith(`${transport}:`)).map((id) => id.slice(transport.length + 1)).find((id) => here.has(id));
    if (own) return { id: own, name: here.get(own) || "" };
    if (transport === "telegram" || !spaceOwners[0]) return null;
    return { id: spaceOwners[0], name: here.get(spaceOwners[0]) || "" };
  }

  /** A button pressed in the chat: the question it belongs to, found by its message, or else the agent's open one in that thread. */
  closeButtonChoice(agentId, channelId, key, value, answer) {
    const ref = String(value || "");
    const own = ref && this.choices.all().some((record) => record.channelId === channelId && record.ref?.[key] === ref);
    return this.closeChoice((record) => record.channelId === channelId && (own ? record.ref?.[key] === ref : record.agentId === agentId), answer);
  }

  closeChoice(match, answer) {
    const record = this.choices.resolve(match, answer);
    if (record) this.emit({ type: "choice", agentId: record.agentId, channelId: record.channelId, id: record.id, status: record.status });
    return record;
  }

  /** The person sets a question aside in the native app: it leaves every app, and the agent hears nothing. */
  dismissChoice(id, { user, authorName = "" } = {}) {
    const english = this.store.settings.language === "en";
    const by = String(authorName || user?.name || user?.email || this.store.ownerName() || "").slice(0, 80);
    const record = this.closeChoice((entry) => entry.id === String(id || ""), { by, via: "app", status: "dismissed" });
    if (!record) throw Object.assign(new Error(english ? "This question is closed." : "Questa domanda è chiusa."), { status: 409 });
    return { id: record.id, status: record.status };
  }

  /**
   * One of the answers an agent offered with ask_owner, pressed in the native app: like a button on Discord,
   * Telegram or Slack it reaches that agent as the owner's message, and the question in the chat shows the answer
   * chosen in place of its buttons. In a panel room it is the owner's message there.
   */
  async answerChoice(id, index, { user, authorName = "" }) {
    const fail = (message, status) => Object.assign(new Error(message), { status });
    const english = this.store.settings.language === "en";
    const record = this.choices.get(String(id || ""));
    if (!record) throw fail(english ? "Question not found." : "Domanda non trovata.", 404);
    if (record.status !== "open") throw fail(record.answer ? (english ? `Already answered: ${record.answer}` : `Già risposta: ${record.answer}`) : (english ? "This question is closed." : "Questa domanda è chiusa."), 409);
    const label = record.choices[Number(index)];
    if (!Number.isInteger(Number(index)) || !label) throw fail(english ? "That answer is not among the choices." : "Questa risposta non è tra le scelte.", 400);
    const agent = this.store.agent(record.agentId);
    if (!agent) throw fail(english ? "That agent is no longer here." : "Questo agente non c'è più.", 410);
    const by = String(authorName || user?.name || user?.email || this.store.ownerName() || "").slice(0, 80);
    if (!this.closeChoice((entry) => entry.id === record.id, { answer: label, by, via: "app" })) throw fail(english ? "This question is closed." : "Questa domanda è chiusa.", 409);
    this.log({ type: "message", agentId: agent.id, channelId: record.channelId, text: `${by} ha scelto «${label}» per ${agent.name} dall'app` });
    if (isWebRoom(record.channelId)) {
      await this.onWebMessage({ room: record.channelId, text: label, user, choiceFor: agent.id });
      return { id: record.id, answer: label };
    }
    await this.showChoice(record, agent, label, by).catch((error) => this.log({ type: "warning", agentId: agent.id, channelId: record.channelId, text: `scelta dall'app: la domanda non si aggiorna (${error.message})` }));
    const transport = transportOf(record.channelId);
    const settings = this.store.settings;
    const authorId = String((transport === "telegram" ? settings.telegramOwnerIds : transport === "slack" ? settings.slackOwnerIds : settings.ownerIds)?.[0] || "app");
    const state = this.state(record.channelId);
    await this.ensureHistory(state);
    await this.ingest(state, { id: `app_${record.id}`, at: Date.now(), authorId, authorName: by, kind: "owner", agentId: null, content: label, choiceFor: agent.id });
    return { id: record.id, answer: label };
  }

  /** The question in the chat gives way to the answer chosen in the app, as it does when a button is pressed there. */
  async showChoice(record, agent, label, by) {
    const ref = record.ref || {};
    const question = String(ref.content || record.question);
    const chatId = telegramChatId(record.channelId);
    const slack = slackIds(record.channelId);
    if (chatId) {
      if (!ref.messageId) return;
      const text = `${question}\n→ ${label} (${by})`.slice(0, 4096);
      const entities = [{ type: "bold", offset: question.length + 3, length: label.length }];
      const clients = [this.telegramClientFor(record.channelId), this.tgBots?.client(agent.id), this.telegram].filter((client, index, all) => client?.request && all.indexOf(client) === index);
      let last;
      for (const client of clients) {
        try { return await client.request("editMessageText", { chat_id: chatId, message_id: Number(ref.messageId), text, entities, link_preview_options: { is_disabled: true } }); }
        catch (error) { last = error; }
      }
      if (last) throw last;
      return;
    }
    if (slack) {
      if (!ref.ts) return;
      const chosen = `→ *${escapeSlack(label)}* (${escapeSlack(by)})`;
      const payload = { channel: ref.channel || slack.channelId, ts: ref.ts, text: `${question}\n${chosen}`.slice(0, 3900),
        blocks: [{ type: "section", text: { type: "mrkdwn", text: escapeSlack(question).slice(0, 2900) } }, { type: "section", text: { type: "mrkdwn", text: chosen } }] };
      const clients = [this.skBots?.client(agent.id), this.slack].filter((client, index, all) => client?.request && all.indexOf(client) === index);
      let last;
      for (const client of clients) {
        try { return await client.request("chat.update", payload); }
        catch (error) { last = error; }
      }
      if (last) throw last;
      return;
    }
    if (!ref.messageId) return;
    const body = { content: `${question}\n→ **${label}** (${by})`.slice(0, 2000), components: [], allowed_mentions: { parse: [] } };
    if (ref.webhook) {
      const parentId = this.discord.channelInfo?.(record.channelId)?.parentId;
      const hook = await this.discord.webhookFor(parentId || record.channelId);
      if (!hook) throw new Error("no webhook");
      return this.discord.request("PATCH", `/webhooks/${hook.id}/${hook.token}/messages/${ref.messageId}${parentId ? `?thread_id=${record.channelId}` : ""}`, { body, auth: false });
    }
    const own = this.bots?.client(agent.id);
    const client = own && ref.botId && own.user?.id === ref.botId ? own : this.discord;
    return client.request("PATCH", `/channels/${record.channelId}/messages/${ref.messageId}`, { body });
  }

  saveWebFile(file, agent = null) {
    if (!this.filesDir) return undefined;
    mkdirSync(this.filesDir, { recursive: true, mode: 0o700 });
    const id = randomBytes(12).toString("hex");
    const name = String(file.name || "file").replace(/[^\w.\- ]+/g, "_").slice(0, 120);
    writeFileSync(join(this.filesDir, id), file.data, { mode: 0o600 });
    writeFileSync(join(this.filesDir, `${id}.json`), JSON.stringify({ name, type: file.type || "application/octet-stream", ...(this.memoryOwner && agent ? { ownerId: this.memoryOwner(agent), agentId: agent.id } : {}) }), { mode: 0o600 });
    return { id, name, type: file.type || "application/octet-stream" };
  }

  /** The owner writing from the panel: same flow as a Discord message from the owner. */
  async onWebMessage({ room, text, user, clientId = null, choiceFor = "" }) {
    if (encryptionRequired(this.store)) throw Object.assign(new Error("La cifratura è obbligatoria: apri una sessione cifrata dal pannello."), { status: 409 });
    const content = String(text || "").trim().slice(0, 3000);
    if (!content) return null;
    const state = this.state(room);
    // The panel names each message it sends: the same name sent again is the same message, not a second one.
    const sent = clientId ? (state.webClientIds ||= new Map()) : null;
    if (sent?.has(clientId)) return { ...(await sent.get(clientId)), clientId };
    const posting = this.postWebMessage(state, room, content, user, clientId, choiceFor);
    if (sent) {
      sent.set(clientId, posting);
      posting.catch(() => sent.delete(clientId));
      while (sent.size > 200) sent.delete(sent.keys().next().value);
    }
    const item = await posting;
    return clientId && item ? { ...item, clientId } : item;
  }

  async postWebMessage(state, room, content, user, clientId, choiceFor = "") {
    await this.ensureHistory(state);
    const item = {
      id: `web_${randomBytes(8).toString("hex")}`,
      at: Date.now(),
      authorId: user?.id || "panel",
      authorName: user?.name || user?.email || this.store.ownerName() || "Proprietario",
      kind: "owner",
      agentId: null,
      content,
      ...(choiceFor ? { choiceFor } : {}),
    };
    await this.ingest(state, item);
    this.emit({ type: "web-message", room, item: clientId ? { ...item, clientId } : item });
    this.schedule(state, 400);
    return item;
  }


  /**
   * Hold the one session of this agent in this thread. A second call is busy:
   * the message stays in the history and reaches the live turn as a steer.
   * Credits or a system error close this instance and open one other, then stop.
   */
  async withSession(agent, channelId, kind, fn) {
    const holder = { session: this.sessions.begin({ agentId: agent.id, channelId, kind }) };
    if (!holder.session) return { busy: true };
    // A closed thread someone writes in again is open again.
    const closed = this.store.value("closedThreads", []);
    if (closed.includes(channelId)) this.store.setValue("closedThreads", closed.filter((id) => id !== channelId));
    let failed = null;
    let replacements = 0;
    const replace = async (error, decision, trace) => {
      let row = this.store.threadSession(holder.session.id);
      if (!decision.restart || replacements || row?.status !== "active") return false;
      if (trace?.id) remember({ traceId: trace.id });
      if (row.pid) {
        killPid(row.pid);
        const until = Date.now() + 2500;
        while (pidAlive(row.pid) && Date.now() < until) await sleep(50);
        if (pidAlive(row.pid)) return false;
      }
      row = this.store.threadSession(holder.session.id);
      if (row?.status !== "active") return false;
      this.sessions.finish(holder.session, { status: "error", error: String(error.message || error).slice(0, 500) });
      const next = this.sessions.begin({ agentId: agent.id, channelId, kind, replaces: row.id });
      if (!next) return false;
      holder.session = next;
      replacements += 1;
      this.log({ type: "warning", agentId: agent.id, channelId, text: `recupero harness: nuova istanza autorizzata: ${decision.reason}` });
      return true;
    };
    const remember = (value) => {
      const traceId = typeof value === "string" ? value : value?.traceId;
      if (!traceId || !holder.session?.id) return;
      const brief = this.store.traceBrief(traceId);
      this.store.noteThreadSessionTrace(holder.session.id, traceId, brief?.tokensIn || 0, brief?.tokensOut || 0);
    };
    const once = () => recoverHarness.run(replace, () => noteSessionTrace.run(remember, () => noteChildPid.run((pid) => this.sessions.notePid(holder.session.id, pid), fn)));
    try {
      try {
        const value = await once();
        remember(value);
        return { busy: false, value };
      } catch (error) {
        const row = this.store.threadSession(holder.session.id);
        if (error.traceId) remember({ traceId: error.traceId });
        if (row?.status === "stopped" || error.harnessRecoveryChecked || !sessionFailure(error)) {
          failed = error;
          throw error;
        }
        const pid = row?.pid;
        this.sessions.finish(holder.session, { status: "error", error: String(error.message || error).slice(0, 500) });
        if (pid) killPid(pid);
        this.log({ type: "warning", agentId: agent.id, channelId, text: "istanza in errore, ne apro un'altra" });
        holder.session = this.sessions.begin({ agentId: agent.id, channelId, kind, replaces: row?.id || "" });
        if (!holder.session) {
          failed = error;
          throw error;
        }
        replacements += 1;
        try {
          const value = await once();
          remember(value);
          return { busy: false, value };
        } catch (again) {
          failed = again;
          throw again;
        }
      }
    } finally {
      this.sessions.finish(holder.session, failed ? { status: "error", error: String(failed.message || failed).slice(0, 500) } : {});
    }
  }

  liveTrace(agentId, channelId) {
    const live = this.brain?.traces?.live;
    if (!live) return null;
    for (const trace of live.values()) {
      if (trace.agentId === agentId && trace.channelId === channelId && trace.status === "running") return trace;
    }
    return null;
  }

  /**
   * The names of the threads, remembered: Discord forgets an archived thread, and
   * after a restart the gateway only lists the open ones, so a number would show.
   */
  threadNames(ids, known) {
    const names = this.store.value("threadNames", {});
    let changed = false;
    for (const [id, saved] of Object.entries(names)) {
      if (!obfuscated(saved)) continue;
      delete names[id];
      changed = true;
    }
    for (const channel of known.values()) {
      if (!(channel.thread || channel.parentId) || !channel.name) continue;
      const saved = names[channel.id];
      if (saved?.name === channel.name && saved?.parentId === (channel.parentId || "")) continue;
      names[channel.id] = { name: channel.name, parentId: channel.parentId || "", guildId: channel.guildId || "", thread: true };
      changed = true;
    }
    if (changed) this.store.setValue("threadNames", names);
    this.nameMisses ||= new Map();
    const missing = this.discord?.token ? ids.filter((id) => !known.has(id) && !names[id] && transportOf(id) === "discord" && /^\d{5,}$/.test(id)
      && Date.now() - (this.nameMisses.get(id) || 0) > 10 * 60 * 1000).slice(0, 10) : [];
    for (const id of missing) {
      // Asked once in the background: the page shows the name at its next refresh.
      this.nameMisses.set(id, Date.now());
      this.lookupChannel(id).then((channel) => {
        if (obfuscated(channel)) return;
        const name = channel?.name || (channel?.type === 1 ? `@${channel.recipients?.[0]?.global_name || channel.recipients?.[0]?.username || "privato"}` : "");
        if (!name) return;
        const saved = this.store.value("threadNames", {});
        saved[id] = { name, parentId: channel.parent_id || "", guildId: channel.guild_id || "", thread: [10, 11, 12].includes(channel.type), direct: channel.type === 1 };
        this.store.setValue("threadNames", saved);
        this.nameMisses.delete(id);
      }).catch(() => {});
    }
    return names;
  }

  /** A channel as Discord describes it: Cora's bot first, then each agent's own bot, which may be the only one inside. */
  async lookupChannel(id) {
    let failure = null;
    let hidden = null;
    try {
      const channel = await this.discord.request("GET", `/channels/${id}`);
      if (!obfuscated(channel)) return channel;
      hidden = channel;
    } catch (error) { failure = error; }
    for (const agent of this.store.agents()) {
      const own = this.bots?.client?.(agent.id);
      if (!own?.request) continue;
      try {
        const channel = await own.request("GET", `/channels/${id}`);
        if (!obfuscated(channel)) return channel;
        hidden ||= channel;
      } catch {}
    }
    if (hidden) return hidden;
    throw failure;
  }

  /** The server a Discord channel belongs to when it was never seen: the only server, or the main one. */
  defaultGuild() {
    const guilds = [...(this.discord?.guilds?.keys?.() || [])];
    return guilds.length === 1 ? guilds[0] : "";
  }

  async threadBoard({ agentIds = null, emptyThreadIds = [], usage: sample = true } = {}) {
    const allowed = agentIds ? new Set(agentIds) : null;
    const visibleAgent = (id) => !allowed || allowed.has(id);
    const emptyVisible = new Set(emptyThreadIds.filter((id) => !this.store.threadParticipantIds(id).length && !this.engagements?.[id]?.ids?.length));
    const labels = this.store.value("threadLabels", {});
    const closed = new Set(this.store.value("closedThreads", []));
    const known = new Map((this.channels?.known?.() || this.channels?.list?.() || []).map((channel) => [channel.id, channel]));
    const sessions = this.store.threadSessionsByChannel(12, agentIds);
    const planned = new Map(this.store.plans.channels(agentIds).map(({ id, updatedAt }) => [id, updatedAt]));
    const ids = [...new Set([...Object.keys(labels), ...sessions.map((session) => session.channelId), ...planned.keys()])];
    const names = this.threadNames(ids, known);
    const groups = new Map();
    const ensure = (id) => {
      if (groups.has(id)) return groups.get(id);
      const channel = known.get(id);
      const saved = names[id];
      const slack = slackIds(id);
      const kind = channel?.kind || (slack ? "slack" : isWebRoom(id) ? "web" : transportOf(id) === "telegram" ? "telegram" : "discord");
      const info = !channel && !saved && (kind === "web" || kind === "telegram") ? this.channels?.info?.(id) : null;
      const guildId = channel?.guildId || saved?.guildId || (saved?.direct ? "@me" : "");
      const parentId = channel?.parentId || saved?.parentId || (slack?.threadTs ? slackChannel(slack.channelId) : "");
      const app = this.appThreads.get(id);
      const group = {
        id,
        name: app?.name || labels[id] || channel?.name || saved?.name || info?.name || id,
        kind,
        thread: Boolean(app || channel?.thread || channel?.parentId || saved?.thread || slack?.threadTs),
        parentId,
        parentName: parentId ? (known.get(parentId)?.name || "") : "",
        guildId,
        link: kind === "discord" && /^\d{5,}$/.test(id) && (guildId || this.defaultGuild()) ? `https://discord.com/channels/${guildId || this.defaultGuild()}/${id}` : "",
        direct: Boolean(saved?.direct || (kind === "telegram" && (/@/.test(id) || (channel?.chatType || info?.chatType) === "private"))),
        total: 0,
        lastAt: "",
        closed: closed.has(id),
        open: Boolean(channel || app) && !closed.has(id),
        flows: [],
        ...(app ? { app: true, agentIds: app.agentIds, createdAt: app.createdAt, ...(app.kind === "voice" ? { voice: true } : {}) } : {}),
      };
      groups.set(id, group);
      return group;
    };
    for (const channel of known.values()) if (channel.thread || channel.parentId) ensure(channel.id);
    for (const id of Object.keys(labels)) ensure(id);
    for (const record of this.appThreads.list()) {
      const group = ensure(record.id);
      const last = this.store.recentMessages(record.id, 1)[0];
      const at = last ? new Date(last.at).toISOString() : record.createdAt;
      if (at > group.lastAt) group.lastAt = at;
    }
    for (const [id, updatedAt] of planned) ensure(id).lastAt = updatedAt;
    const engagements = this.engagements || {};
    for (const [id, focus] of Object.entries(engagements)) if (focus?.ids?.length && !closed.has(id) && (slackIds(id)?.threadTs || transportOf(id) === "telegram")) ensure(id);
    const measured = [];
    for (const session of sessions) {
      const group = ensure(session.channelId);
      group.total = Math.max(group.total, session.total || 0);
      const at = session.endedAt || session.startedAt || "";
      if (at > group.lastAt) group.lastAt = at;
      const agent = this.store.agent(session.agentId);
      const live = session.status === "active" ? this.liveTrace(session.agentId, session.channelId) : null;
      const liveFull = live?.full?.() || null;
      const brief = !liveFull && session.traceId ? this.store.traceBrief(session.traceId) : null;
      const step = liveFull ? [...(liveFull.steps || [])].reverse().find((item) => ["thinking", "text", "tool", "note"].includes(item.type)) : null;
      const flow = {
        id: session.id,
        agentId: session.agentId,
        agentName: agent?.name || session.agentId,
        color: agent?.color || "#f2a93b",
        status: session.status,
        kind: session.kind,
        startedAt: session.startedAt,
        heartbeatAt: session.heartbeatAt,
        endedAt: session.endedAt,
        error: session.error || brief?.error || "",
        traceId: liveFull?.id || session.traceId || "",
        tokensIn: liveFull?.tokensIn || brief?.tokensIn || session.tokensIn || 0,
        tokensOut: liveFull?.tokensOut || brief?.tokensOut || session.tokensOut || 0,
        reasoning: step ? (step.type === "tool" ? step.name : String(step.text || "").slice(0, 280)) : String(liveFull?.output || brief?.output || "").slice(0, 280),
      };
      group.flows.push(flow);
      if (session.status === "active" && this.sessions.ownPid(session)) measured.push([flow, session.pid]);
    }
    // A thread stays live while an agent is engaged in it, as on Discord: it leaves the live list only when they disengage.
    for (const group of groups.values()) {
      const ids = group.closed ? [] : (engagements[group.id]?.ids || []).filter(visibleAgent);
      group.listening = ids.map((id) => this.store.agent(id)).filter(Boolean).map((agent) => ({ id: agent.id, name: agent.name, color: agent.color || "#f2a93b" }));
      if (group.thread && !group.closed && (group.listening.length || (group.kind === "slack" && !group.flows.length))) group.open = true;
      // A Telegram chat has no threads of its own: the chat is the conversation, live while an agent is engaged in it.
      if (group.kind === "telegram") group.open = !group.closed && group.listening.length > 0;
      // Without anyone listening or working, a conversation that has had sessions belongs to the history; a new empty one stays live.
      const fresh = allowed ? emptyVisible.has(group.id) : !group.flows.length;
      if (!group.app) group.open = !group.closed && Boolean(group.listening.length || group.flows.some((flow) => flow.status === "active") || (fresh && group.open));
    }
    const usage = sample ? await this.processUsage.sample(measured.map(([, pid]) => pid)).catch(() => new Map()) : new Map();
    for (const [flow, pid] of measured) if (usage.has(pid)) flow.usage = usage.get(pid);
    const parents = [...known.values()].filter((channel) => !channel.thread && !channel.parentId && (channel.kind === "discord" || channel.kind === "slack"))
      .map((channel) => ({ id: channel.id, name: channel.name, kind: channel.kind }));
    return { threads: [...groups.values()].filter((group) => !allowed || group.app || group.flows.length || group.listening.length || planned.has(group.id) || emptyVisible.has(group.id)), parents, machine: this.processUsage.machine() };
  }

  /** One thread whole: its flows and every turn the agents took in it, with their steps. */
  async threadDetail(id, scope = {}) {
    const board = await this.threadBoard(scope);
    const thread = board.threads.find((item) => item.id === id);
    if (!thread) return null;
    const live = [...(this.brain?.traces?.live?.values?.() || [])].filter((trace) => trace.channelId === id && (!scope.agentIds || scope.agentIds.includes(trace.agentId))).map((trace) => trace.full());
    const stored = this.store.channelTraces(id, 60, scope.agentIds).filter((trace) => !live.some((item) => item.id === trace.id));
    const traces = [...live.map(({ prompt, system, ...trace }) => trace), ...stored]
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
      .map((trace) => {
        const agent = this.store.agent(trace.agentId);
        return { ...trace, agentName: agent?.name || trace.agentId, color: agent?.color || "#f2a93b" };
      });
    const plans = this.store.plans.list(id, scope.agentIds);
    const tasksByPlan = Map.groupBy(this.store.plans.tasks(plans.map((plan) => plan.id)), (task) => task.planId);
    const tasksByTrace = Map.groupBy(this.store.plans.traceTasks(traces.map((trace) => trace.id)), (task) => task.traceId);
    return {
      thread,
      traces: traces.map((trace) => ({ ...trace, planTasks: tasksByTrace.get(trace.id) || [] })),
      plans: plans.map((plan) => ({
        ...plan, agentName: this.store.agent(plan.agentId)?.name || plan.agentId, tasksWithReasoning: tasksByPlan.get(plan.id) || [],
      })),
    };
  }

  async createPlatformThread({ parentId, name }) {
    const clean = String(name || "").trim().slice(0, 100);
    if (!clean) throw Object.assign(new Error("manca il nome"), { status: 400 });
    const parent = (this.channels?.list?.() || []).find((channel) => channel.id === parentId && !channel.thread && !channel.parentId);
    if (!parent) throw Object.assign(new Error("canale non trovato"), { status: 404 });
    if (parent.kind === "discord") {
      const thread = await this.discord.request("POST", `/channels/${parentId}/threads`, { body: { name: clean, type: 11, auto_archive_duration: 10080 } });
      const guild = this.discord.guilds?.get(parent.guildId);
      guild?.threads?.set(thread.id, { ...thread, guild_id: parent.guildId, parent_id: parentId, type: thread.type || 11 });
      return { id: thread.id, name: thread.name || clean, kind: "discord", thread: true, parentId };
    }
    if (parent.kind === "slack") {
      const ids = slackIds(parent.id);
      if (!ids || (!this.slack?.user && !this.skBots)) throw Object.assign(new Error("Slack non è collegato"), { status: 409 });
      const sent = await this.slackSay(ids.channelId, { content: clean, name: "Cora" });
      const ts = sent?.[0]?.ts;
      if (!ts) throw Object.assign(new Error("Slack non ha aperto il thread"), { status: 502 });
      const id = slackChannel(ids.channelId, ts);
      const labels = this.store.value("threadLabels", {});
      labels[id] = clean;
      this.store.setValue("threadLabels", labels);
      return { id, name: clean, kind: "slack", thread: true, parentId: parent.id };
    }
    throw Object.assign(new Error("un thread si crea su Discord o Slack"), { status: 400 });
  }

  /** Only a thread is renamed or closed here: a whole Discord or Slack channel is not. */
  async platformThread(id) {
    const thread = (await this.threadBoard()).threads.find((item) => item.id === id);
    if (!thread) throw Object.assign(new Error("thread non trovato"), { status: 404 });
    if (!thread.thread) throw Object.assign(new Error("è un canale, non un thread"), { status: 400 });
    return thread;
  }

  async renamePlatformThread(id, name) {
    const clean = String(name || "").trim().slice(0, 100);
    if (!clean || !id) throw Object.assign(new Error("manca il nome"), { status: 400 });
    await this.platformThread(id);
    if (transportOf(id) === "discord" && /^\d{5,}$/.test(id)) {
      await this.discord.request("PATCH", `/channels/${id}`, { body: { name: clean } });
    }
    const labels = this.store.value("threadLabels", {});
    labels[id] = clean;
    this.store.setValue("threadLabels", labels);
    return { id, name: clean };
  }

  stopThread(id, agentId = "") {
    for (const recipient of agentId ? [agentId] : this.states.get(id)?.focus?.ids || []) this.cancelColleagueReturns(id, recipient);
    const sessions = this.store.activeThreadSessions().filter((session) => session.channelId === id && (!agentId || session.agentId === agentId));
    for (const session of sessions) {
      this.sessions.stop(session.agentId, session.channelId);
      this.brain?.activeTurns?.get(session.channelId, session.agentId)?.stop?.();
      this.threadWork.delete(session.channelId, session.agentId);
      this.states.get(session.channelId)?.working?.delete(session.agentId);
    }
    return { stopped: sessions.length };
  }

  /** A thread in app closed: its sessions stop and the agents let go of it; a new message opens it again. */
  async closeAppThread(id) {
    if (!this.appThreads.get(id)) throw Object.assign(new Error("thread non trovato"), { status: 404 });
    this.stopThread(id);
    const closed = new Set(this.store.value("closedThreads", []));
    closed.add(id);
    this.store.setValue("closedThreads", [...closed]);
    if (this.engagements?.[id]) {
      delete this.engagements[id];
      this.store.setValue("conversationEngagements", this.engagements);
    }
    const state = this.states.get(id);
    if (state) state.focus = null;
    return { id, closed: true };
  }

  reopenAppThread(id) {
    if (!this.appThreads.get(id)) throw Object.assign(new Error("thread non trovato"), { status: 404 });
    const closed = this.store.value("closedThreads", []);
    if (closed.includes(id)) this.store.setValue("closedThreads", closed.filter((item) => item !== id));
    return { id, closed: false };
  }

  async closePlatformThread(id) {
    await this.platformThread(id);
    this.stopThread(id);
    if (transportOf(id) === "discord" && /^\d{5,}$/.test(String(id))) {
      await this.discord.request("PATCH", `/channels/${id}`, { body: { archived: true } }).catch(() => {});
    }
    const closed = new Set(this.store.value("closedThreads", []));
    closed.add(id);
    this.store.setValue("closedThreads", [...closed]);
    if (this.engagements?.[id]) {
      delete this.engagements[id];
      this.store.setValue("conversationEngagements", this.engagements);
    }
    return { id, closed: true };
  }


  async runEmail(agent, email, channel) {
    if (this.threadWork.has(channel.id, agent.id) || this.sessions.blocking(agent.id, channel.id)) return "busy";
    this.threadWork.set(channel.id, agent.id);
    const state = this.state(channel.id);
    state.working ??= new Set();
    state.working.add(agent.id);
    this.email.status(agent, email, "working", channel.id);
    try {
      const occupied = await this.withSession(agent, channel.id, "email", () => this.brain.emailTurn({ agent, email, channel,
        say: (text, target = channel.id, options = {}) => this.postDirect(agent, state, target, text, { ...options, passive: true }),
        inbox: this.inbox(state, state.history, agent.id),
        onMessageHandled: (ids) => this.acknowledge(state, agent.id, ids),
      }));
      if (occupied.busy) return "busy";
      const result = occupied.value;
      if (result.text && result.text !== "PASS") await this.postAs(agent, state, result.text, undefined, result.traceId, { passive: true });
      this.email.status(agent, email, result.stopped ? "stopped" : "processed", channel.id);
      return "processed";
    } catch (error) {
      this.email.status(agent, email, "error", channel.id);
      this.log({ type: "error", agentId: agent.id, channelId: channel.id, text: "Email processing failed." });
      return "error";
    } finally {
      state.working.delete(agent.id);
      this.threadWork.delete(channel.id, agent.id);
      if (state.humanQueue.size) this.schedule(state, 300);
    }
  }

  async runRoutine(routine, { manual = false, resumeTrace = null, resumeRunId = "" } = {}) {
    if (encryptionRequired(this.store)) return { status: "encrypted-only" };
    routine = this.store.routine(routine.id);
    if (!routine) return { status: "archived" };
    if (this.routineRuns.has(routine.id)) return { status: "busy" };
    const agent = this.store.agent(routine.agentId);
    if (!agent) return { status: "missing-agent" };
    const pendingRun = this.store.pendingRoutineRuns().find((run) => run.routineId === routine.id);
    if (resumeTrace && !manual) {
      const latest = this.store.recentMessages(routine.channelId, this.store.settings.historySize).findLast((item) => item.at > Date.parse(resumeTrace.startedAt) && item.kind === "owner"
        && (mentions(item.content, agent.name) || !this.store.agents().some((other) => mentions(item.content, other.name))));
      if (latest && asksToStop(latest.content)) {
        this.store.updateRoutine(routine.id, { enabled: false });
        this.store.recordRoutineRun(routine.id, "stopped", "Il proprietario ha chiesto di fermarsi prima della ripresa.", { runId: pendingRun?.id });
        return { status: "stopped" };
      }
    }
    if (pendingRun && !resumeRunId) {
      if (pendingRun.status !== "interrupted" || !manual) return { status: "busy" };
      if (pendingRun.traceId && pendingRun.routineUpdatedAt === routine.updatedAt) {
        resumeTrace = this.store.trace(pendingRun.traceId);
        resumeRunId = pendingRun.id;
      } else this.store.recordRoutineRun(routine.id, "interrupted", "Esecuzione interrotta prima di registrare una traccia; nuova prova richiesta manualmente.", { runId: pendingRun.id });
    }
    const channel = this.turnChannel(routine.channelId);
    if (!this.channels.isActive(routine.channelId)) {
      this.store.recordRoutineRun(routine.id, "error", `il canale è su ${TRANSPORT_LABELS[transportOf(routine.channelId)]}, ma ora Cora vive altrove`, { runId: pendingRun?.id });
      return { status: "error" };
    }
    if (channel.guildId && !this.allowedGuild(channel.guildId)) {
      this.store.recordRoutineRun(routine.id, "error", "channel is in a server cora does not use", { runId: pendingRun?.id });
      return { status: "error" };
    }
    // Due in the first seconds after a start, it waits for the agent's own bot to finish connecting instead of failing.
    if (this.bots && transportOf(routine.channelId) === "discord") await this.bots.ready(agent);
    if (!isWebRoom(routine.channelId) && !isTelegramChannel(routine.channelId) && !this.dmAgentId(routine.channelId) && this.bots && !await this.bots.canRead(agent, routine.channelId)) {
      this.store.recordRoutineRun(routine.id, "blocked", "Il bot dell'agente non ha accesso a questo canale.", { runId: pendingRun?.id });
      return { status: "blocked" };
    }
    if (this.store.routine(routine.id)?.updatedAt !== routine.updatedAt) return { status: "stopped" };
    // One session per agent in this thread. A colleague keeps a separate one; another thread does not matter.
    const busyWith = (this.threadWork.has(routine.channelId, agent.id) || this.sessions.blocking(agent.id, routine.channelId)) ? "un compito già attivo in questo thread" : null;
    if (busyWith) {
      this.store.recordRoutineRun(routine.id, "skipped", `saltata: stava già lavorando a ${busyWith}`);
      this.log({ type: "routine-skip", agentId: agent.id, channelId: routine.channelId, text: `${routine.name}: stava già lavorando` });
      return { status: "busy" };
    }
    const snapshot = { ...routine };
    const run = this.store.beginRoutineRun(routine, { manual, resumeRunId });
    if (!run) return { status: "busy" };
    this.routineRuns.add(routine.id);
    this.threadWork.set(routine.channelId, agent.id);
    const state = this.state(routine.channelId);
    state.working ??= new Set();
    state.working.add(agent.id);

    const typing = setInterval(() => this.typing(routine.channelId, [agent]), 8000);
    try {
      await this.ensureHistory(state);
      const occupied = await this.withSession(agent, routine.channelId, snapshot.kind === "reminder" ? "reminder" : "routine", () => this.brain[resumeTrace ? "resumeTurn" : "routineTurn"]({
        agent, routine: snapshot, history: state.history, channel, trace: resumeTrace,
        replyTo: resumeTrace?.steps?.findLast((step) => step.replyTo)?.replyTo,
        postFile: (file, caption, { replyTo, traceId } = {}) => this.postAs(agent, state, caption, file, traceId, { passive: true, ...this.replyDelivery(replyTo) }),
        say: (text, target = state.id, { voice = false, replyTo, traceId } = {}) => this.postDirect(agent, state, target, text, { passive: true, voice, traceId, ...(target === state.id ? this.replyDelivery(replyTo) : {}) }),
        inbox: this.inbox(state, state.history, agent.id),
        onTrace: (traceId) => this.store.attachRoutineTrace(run.id, traceId),
        onMessageHandled: (ids) => { this.acknowledge(state, agent.id, ids); },
      }));
      if (occupied.busy) {
        this.store.recordRoutineRun(routine.id, "skipped", "saltata: sessione già attiva", { runId: run.id, snapshot });
        return { status: "busy" };
      }
      const result = occupied.value;
      if (result.text) {
        await this.postAs(agent, state, result.text, undefined, result.traceId, { passive: true, ...this.replyDelivery(result.replyTo) });
      }
      this.acknowledge(state, agent.id, result.handledMessageIds || []);
      const current = this.store.routine(routine.id);
      const expectedUpdatedAt = result.routineUpdatedAt || snapshot.updatedAt;
      const externallyChanged = (!current && !result.routineSelfArchived) || (current && current.updatedAt !== expectedUpdatedAt);
      let verification = null;
      let status = result.stopped || externallyChanged ? "stopped" : result.text ? "posted" : "nothing";
      if (snapshot.kind === "reminder" && status !== "stopped") {
        if (result.routineSelfArchived) {
          status = "completed";
        } else if (result.routineSelfRescheduled) {
          status = result.text ? "posted" : "nothing";
        } else {
          verification = await this.brain.verifyReminder({ agent, routine: snapshot, result, delivered: Boolean(result.text) });
          const latest = this.store.routine(routine.id);
          status = !latest || latest.updatedAt !== expectedUpdatedAt ? "stopped" : verification.met ? "completed" : verification.blocked ? "blocked" : "unverified";
        }
      }
      this.store.tx(() => {
        this.store.recordRoutineRun(routine.id, status, result.text || "PASS", { runId: run.id, snapshot, traceId: result.traceId, verification });
        if (status === "completed" && !result.routineSelfArchived) this.store.deleteRoutine(routine.id, "completed");
      });
      if (["blocked", "unverified"].includes(status) && !result.asked) await this.postAs(agent, state, this.store.settings.language === "en"
        ? `Reminder kept open: ${verification.reason || "success has not been verified."}` : `Reminder non archiviato: ${verification.reason || "il successo non è stato verificato."}`, undefined, undefined, { passive: true });
      return { status, verification };
    } catch (error) {
      this.store.recordRoutineRun(routine.id, "error", error.message, { runId: run.id, snapshot });
      this.log({ type: "error", agentId: agent.id, channelId: routine.channelId, text: `routine «${routine.name}»: ${error.message}`, ...(error.traceId ? { traceId: error.traceId } : {}) });
      return { status: "error", error: error.message };
    } finally {
      clearInterval(typing);
      this.routineRuns.delete(routine.id);
      state.working.delete(agent.id);
      this.threadWork.delete(routine.channelId, agent.id);
      if (state.humanQueue.size) this.schedule(state, 300);
    }
  }
}
