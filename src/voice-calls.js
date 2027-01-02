import { agentPersona } from "./character.js";
import { VoiceLink, peakOf } from "./discord-voice.js";
import { SONIOX_PREFERRED, speakable } from "./voice.js";
import { parseCustomModelId } from "./custom-endpoints.js";
import { subscriptionProviderOf } from "./harnesses.js";
import { dshPlace, modelKeyBackend } from "./hermes-keys.js";
import { localVoiceFor } from "./local-voice.js";
import { L, promptLanguageOf, tf, withPromptLanguage } from "./prompt-lang.js";

/**
 * Agents in Discord voice channels, live: each joins with its own bot, people are heard through
 * Fish Audio's realtime speech to text (one stream per speaker), the agent answers with its own
 * model and persona, and speaks through Fish Audio's streaming speech. Agents of this Cora hear
 * each other as the words they said, without a round trip through speech to text.
 */

// The Fish voices an agent can be given in its Voice panel: Italian voices that are not clones of public figures.
// The first of each gender is the one Seb chose on 16/11 (NOT-43); every male voice is in the pool, so men never share one.
// gain brings a voice Fish makes quieter up to the loudness of the others.
export const FISH_CATALOG = [
  { id: "b525ef2064b549189d4ab19715da62c4", name: "Italian", gender: "male", description: "Maschile, misurata e professionale." },
  { id: "12c4a1ac13a5400894585c0ad9bc046b", name: "Oracolo", gender: "female", description: "Femminile, morbida e gentile.", gain: 2.5 },
  { id: "e103dbb3b9994a04a7feb84b4cf16e98", name: "Gianluca", gender: "male", description: "Maschile, calda e sincera, ritmo calmo." },
  { id: "e2d4a9a392274479aba57d8c7226d8fd", name: "Voce Narrativa Chiara", gender: "male", description: "Maschile, calma e chiara." },
  { id: "59ac2b0ad66641b5ab4666d3ed89e5d4", name: "Lorenzo", gender: "male", description: "Maschile, giovane, da assistente vocale." },
  { id: "f4fb80fb198b4aa1abf4d275b8e4da79", name: "Voce Chiara e Motivazionale", gender: "male", description: "Maschile, chiara e calma." },
  { id: "906b32c36ba047a3b095713a14a4ba68", name: "Voce Giovane Chiara", gender: "male", description: "Maschile, giovane, da spiegazioni tecniche." },
  { id: "6edde7ee3b284cce80f0c06d8b0014e9", name: "Giorgia", gender: "female", description: "Femminile, chiara e sicura." },
  { id: "d17f68089d2f4e7b81ee3ffbfeb13f2a", name: "Catera", gender: "female", description: "Femminile, calma e serena." },
  { id: "ab43c9e43e4b4b65bf43735360718b95", name: "Assuntazza", gender: "female", description: "Femminile, calma e misurata." },
  { id: "0e36e185d0654d5bac3d24331562a0cc", name: "Giulia", gender: "female", description: "Femminile, giovane, da assistente vocale." },
  { id: "5fe29da74b3a4c20b3d6beb745f019a2", name: "Mio", gender: "female", description: "Femminile, morbida e rilassata.", gain: 2.5 },
];
// The automatic voices of each gender, in order: agents without a voice of their own take them in the order
// they were made, so two agents of the same gender never sound alike (Seb, 16/11: Nico and Radix apart).
export const FISH_VOICES = {
  male: [
    "b525ef2064b549189d4ab19715da62c4",
    "59ac2b0ad66641b5ab4666d3ed89e5d4",
    "e2d4a9a392274479aba57d8c7226d8fd",
    "e103dbb3b9994a04a7feb84b4cf16e98",
    "906b32c36ba047a3b095713a14a4ba68",
    "f4fb80fb198b4aa1abf4d275b8e4da79",
  ],
  female: ["12c4a1ac13a5400894585c0ad9bc046b"],
};

/** A voice Fish makes quieter than the others is raised to their loudness: 16-bit PCM in chunks, clipped at full scale. */
export function voiceGain(voice) {
  const gain = FISH_CATALOG.find((item) => item.id === voice)?.gain || 1;
  if (gain === 1) return (pcm) => pcm;
  let carry = null;
  return (pcm) => {
    const data = carry ? Buffer.concat([carry, pcm]) : pcm;
    const even = data.length - (data.length % 2);
    carry = even < data.length ? Buffer.from(data.subarray(even)) : null;
    const out = Buffer.alloc(even);
    for (let index = 0; index < even; index += 2) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(data.readInt16LE(index) * gain))), index);
    return out;
  };
}
const FISH_IDS = new Set(FISH_CATALOG.map((voice) => voice.id));

/** The Fish voice picked for an agent: its own setting, or the panel's choice when it is a Fish voice. */
export function chosenVoice(agent) {
  return agent?.fishVoice || (FISH_IDS.has(agent?.voice) ? agent.voice : "");
}
const SAMPLE_RATE = 48000;
const HISTORY = 30;
const MAX_REPLY = 280;
// Agents may answer each other this many times in a row; then they wait for a person to speak.
export const AGENT_CHAIN = 6;
// Audio quieter than this is a stream of silence, not speech.
const VOICE_PEAK = 300;
// Discord sends nothing while a person is silent: after this long without audio the speech to text
// is given silence in real time, so its own turn detection hears the pause as it happens.
const SILENCE_PUMP_AFTER_MS = 20;
const SILENCE_PUMP_TICK_MS = 20;
const SILENCE_PUMP_MAX_MS = 4000;
const FINALIZE_AFTER_MS = 1500;
const IDLE_SPEAKER_MS = 120000;
const DAVE_QUIET_MS = 10000;
const DEAF_EAR_MS = 3000;
const VOICED_GAP_MS = 2000;
const EMPTY_CALL_MS = 180000;
// A person still in the channel, and the ear has had no audio from them for this long: logged once, until audio returns.
const LISTEN_GAP_MS = 30000;
const REPLY_TIMEOUT_MS = 45000;
// What an agent knows in a call: reloaded at most this often on a person's words, waited for this long before an answer.
const CONTEXT_REFRESH_MS = 15000;
const CONTEXT_FRESH_MS = 60000;
const CONTEXT_WAIT_MS = 1500;
const CONTEXT_CHARS = 4500;
// The thread the agent was called from has its own room in the prompt: what was written there comes first.
const ORIGIN_CHARS = 4000;
// The transcript is written in batches, the audio never kept.
const TRANSCRIPT_FLUSH_MS = 8000;
const TRANSCRIPT_BACKLOG = 400;

const fold = (text) => String(text || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
// The words a person uses only to acknowledge, to test the line or to fill a silence: not a request.
const FILLERS = new Set(["mm", "mmm", "mmh", "mhm", "hmm", "eh", "ah", "oh", "beh", "boh", "ok", "okay", "okei", "grazie", "mille", "ciao", "ecco", "allora", "pronto", "ascolta", "ascoltate", "ascoltami", "senti", "dimmi", "perfetto", "certo", "bene", "buono", "giusto", "esatto", "test", "ti", "mi", "ci", "sei", "sono", "qui", "eccomi", "sento", "sentite", "sentito", "presente", "anche", "ora", "che", "come", "va", "vabbe", "un", "il", "la", "di", "dunque", "hmm"]);
const BARGE_MS = 350;
// Before audible playback begins (thinking / TTS warmup), require sustained speech so brief noise does not silently drop a reply.
const PRE_AUDIO_BARGE_MS = 600;
// Faster semantic barge-in when an explicit verbal interrupt arrives before audible playback begins.
const PRE_AUDIO_SEMANTIC_BARGE_MS = 220;
// While live STT partials stay a passive backchannel ("sì, ok, perfetto, vai"), hold acoustic barge-in so TTS is not cut.
const BACKCHANNEL_HOLD_MS = 1400;
// Brief hold when a backchannel prefix has a single non-cue trailing word (guards mid-word ASR hypotheses like "penso" -> "perfetto").
const TENTATIVE_PARTIAL_HOLD_MS = 420;
// Live partials older than this are ignored during barge-in decisions.
const PARTIAL_FRESH_MS = 1800;
// The person must still be making sound this recently for the cut to be theirs and not a leftover turn.
const BARGE_SILENCE_MS = 220;
const WORK_DEDUPE_MS = 120000;
const ANNOUNCEMENT_TTL_MS = 180000;
const ANNOUNCEMENT_RETRY_MS = 400;
const BACKEND_SUMMARY_TIMEOUT_MS = 12000;
// An answer a person cut off stays owed this long: the agent picks it up again instead of losing the request.
const CUT_MEMORY_MS = 90000;
// Remember what an agent just said aloud before being interrupted so it does not repeat itself.
const RECENT_SPOKEN_MS = 45000;
const SPEECH_SPEED = 1.3;
// Soniox speaks between 0.7 and 1.3 and loses its rhythm when pushed: a little faster than natural.
const SONIOX_SPEECH_SPEED = 1.15;

// A refusal or a request to wait changes what the agents do: never a murmur, whatever else it says.
const MEANINGFUL = new Set(["no", "non", "aspetta", "stop", "fermo", "fermati", "smetti", "basta"]);

const INTERRUPT_WORDS = new Set([
  ...MEANINGFUL,
  "aspettate", "aspettami", "ferma", "fermatevi", "smettete", "scusa", "scusami",
  "piano", "cambia", "anzi", "alt", "zitto", "zitti", "taci", "silenzio", "blocca", "annulla",
  "ma", "pero", "wait", "hold", "pause", "quiet", "actually", "sorry", "cancel", "but", "however", "change", "nevermind", "never",
  "cosa", "come", "perche", "quando", "dove", "chi", "quale", "quali", "quanto", "quanti",
  "puoi", "potresti", "controlla", "controllami", "cerca", "apri", "guarda", "spiega", "parlami", "fammi",
  "what", "why", "how", "when", "where", "who", "which", "can", "could", "check", "search", "open", "explain",
]);

const INTERRUPT_PHRASES = [
  "un attimo", "un secondo", "hold on", "excuse me", "never mind",
  "lascia stare", "va via", "dimmi una", "tell me",
];

const BACKCHANNEL_WORDS = new Set([
  "si", "sii", "ok", "okay", "okei", "va", "bene", "vabbe", "perfetto", "certo", "esatto",
  "giusto", "capito", "chiaro", "bravo", "ottimo", "grande", "dai", "vai", "continua", "avanti",
  "dimmi", "ecco", "gia", "d", "accordo", "daccordo", "mm", "mmm", "mmh", "mhm", "mh",
  "uh", "uhm", "ah", "eh", "oh", "beh", "hum", "hmm", "grazie", "mille", "esattamente", "corretto", "benissimo", "buono",
  "yes", "yeah", "yep", "yup", "huh", "right", "sure", "got", "it", "cool", "nice", "good",
  "great", "fine", "go", "on", "ahead", "continue", "true", "exactly", "understood", "thanks", "thank", "you", "alright",
]);

function isBackchannelTokens(words) {
  if (!words.length || words.length > 4) return false;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (!BACKCHANNEL_WORDS.has(w)) return false;
    if (w === "d" && words[i + 1] !== "accordo") return false;
    if (w === "va" && words[i + 1] !== "bene") return false;
    if (w === "it" && words[i - 1] !== "got") return false;
    if (w === "you" && words[i - 1] !== "thank") return false;
    if (w === "go" && words[i + 1] !== "on" && words[i + 1] !== "ahead") return false;
  }
  return true;
}

/**
 * Semantic barge-in classifier (IT + EN): distinguishes passive backchannels/continuers
 * ("sì, ok, perfetto, vai", "uh-huh, got it") from real verbal interruptions ("no, aspetta",
 * "sì ma...", questions, named agents, or multi-word speech).
 */
export function classifyBargeIn(text, { agents = [], askedQuestion = false } = {}) {
  const folded = fold(text);
  const words = folded.match(/[\p{L}\p{N}]+/gu) || [];
  if (!words.length) return { kind: "unknown", reason: "empty" };
  if (askedQuestion) return { kind: "interrupt", reason: "answer" };
  if (agents.length && namedAgent(text, agents)) return { kind: "interrupt", reason: "named_agent" };
  const joined = words.join(" ");
  if (words.some((word) => INTERRUPT_WORDS.has(word))) return { kind: "interrupt", reason: "cue" };
  if (INTERRUPT_PHRASES.some((phrase) => joined.includes(phrase))) return { kind: "interrupt", reason: "cue" };
  if (isBackchannelTokens(words)) return { kind: "backchannel", reason: "ack" };
  if (words.length >= 2 && words.length <= 4 && isBackchannelTokens(words.slice(0, -1))) {
    return { kind: "tentative", reason: "trailing_word" };
  }
  return { kind: "interrupt", reason: "speech" };
}

/** What a person says only to acknowledge or to test the line: it is not a request and does not cut an agent. */
export function isNoise(text) {
  const words = fold(text).match(/[\p{L}\p{N}]+/gu) || [];
  if (!words.length || words.length > 6) return false;
  if (words.some((word) => MEANINGFUL.has(word))) return false;
  return words.every((word) => FILLERS.has(word));
}

/** The same job asked twice in a call, written a little differently, gets the same key. */
export function workKey(task) {
  return fold(task).replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
}

/** Two jobs are the same when one is the other with a few more words, or they share most of their words. */
export function sameWork(one, other) {
  if (!one || !other) return false;
  if (one === other) return true;
  const a = new Set(one.split(" ").filter(Boolean));
  const b = new Set(other.split(" ").filter(Boolean));
  // A different number is a different job: NOT-4 is not NOT-43, build 12 is not build 123.
  const numbers = (words) => [...words].filter((word) => /\d/.test(word)).sort().join(" ");
  if (numbers(a) && numbers(b) && numbers(a) !== numbers(b)) return false;
  if (one.includes(other) || other.includes(one)) return true;
  if (a.size < 3 || b.size < 3) return false;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / new Set([...a, ...b]).size >= 0.75;
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** One call, told apart from a later call in the same channel. */
const callIdOf = (call) => `${call.channelId}:${call.startedAt}`;

/** The words of a turn without case, accents or punctuation: an early guess and the final text compare on these. */
export function sameWords(text) {
  return (fold(text).match(/[\p{L}\p{N}]+/gu) || []).join(" ");
}

/** The agent named first in what was said, if any: «Radix, che ne pensi?» goes to Radix. */
export function namedAgent(text, agents) {
  const said = fold(text);
  let best = null;
  for (const agent of agents) {
    const name = fold(agent.name).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!name) continue;
    const match = new RegExp(`(^|[^\\p{L}\\p{N}])${name.replace(/ /g, "\\s+")}($|[^\\p{L}\\p{N}])`, "u").exec(said);
    if (match && (!best || match.index < best.index)) best = { agent, index: match.index };
  }
  return best?.agent || null;
}

/** A Fish voice for an agent that has not chosen one: stable, of its gender, different between agents where it can be. */
export function fishVoiceFor(agent, taken = []) {
  if (chosenVoice(agent)) return chosenVoice(agent);
  const pool = FISH_VOICES[agent.gender === "female" ? "female" : "male"];
  let hash = 0;
  for (const char of String(agent.id)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  for (let step = 0; step < pool.length; step += 1) {
    const voice = pool[(hash + step) % pool.length];
    if (!taken.includes(voice)) return voice;
  }
  return pool[hash % pool.length];
}

/**
 * One voice per agent everywhere, in calls and in voice messages. Agents of the same gender without a
 * voice of their own take the gender's voices in the order they were made, skipping the ones colleagues
 * picked in the panel: who else is in a call never changes an agent's voice, and two agents differ.
 */
export function agentVoice(agent, agents = []) {
  if (chosenVoice(agent)) return chosenVoice(agent);
  const kind = (entry) => (entry.gender === "female" ? "female" : "male");
  const peers = agents.filter((entry) => entry.id !== agent.id && kind(entry) === kind(agent));
  const picked = new Set(peers.map(chosenVoice).filter(Boolean));
  const free = FISH_VOICES[kind(agent)].filter((voice) => !picked.has(voice));
  const pool = free.length ? free : FISH_VOICES[kind(agent)];
  const order = [...peers.filter((entry) => !chosenVoice(entry)), agent]
    .sort((one, other) => String(one.createdAt || "").localeCompare(String(other.createdAt || "")) || String(one.id).localeCompare(String(other.id)));
  return pool[order.findIndex((entry) => entry.id === agent.id) % pool.length];
}

/**
 * The Soniox voice an agent speaks with when Soniox is connected: its own choice in the panel (a Soniox
 * voice, not a Fish one), else a voice of its gender native in its language, the measured Italian ones
 * first, different from its colleagues' in the order the agents were made.
 */
export function sonioxVoiceFor(agent, agents = [], catalog = [], language = "it") {
  const own = (entry) => (entry?.voice && !FISH_IDS.has(entry.voice) ? entry.voice : "");
  if (own(agent)) return own(agent);
  const kind = (entry) => (entry.gender === "female" ? "female" : "male");
  const rank = (voice) => { const at = SONIOX_PREFERRED.indexOf(voice.id); return at < 0 ? SONIOX_PREFERRED.length : at; };
  const known = catalog.length ? catalog : SONIOX_PREFERRED.map((id) => ({ id, gender: ["Giulia", "Valeria"].includes(id) ? "female" : "male", languages: ["it"] }));
  const ofKind = known.filter((voice) => voice.gender === kind(agent));
  const native = ofKind.filter((voice) => voice.languages?.includes(language));
  const neutral = ofKind.filter((voice) => !voice.languages?.length);
  const all = (native.length ? native : neutral.length ? neutral : ofKind.length ? ofKind : known).slice().sort((one, other) => rank(one) - rank(other));
  const peers = agents.filter((entry) => entry.id !== agent.id && kind(entry) === kind(agent));
  const picked = new Set(peers.map(own).filter(Boolean));
  const free = all.filter((voice) => !picked.has(voice.id));
  const pool = free.length ? free : all;
  if (!pool.length) return "";
  const order = [...peers.filter((entry) => !own(entry)), agent]
    .sort((one, other) => String(one.createdAt || "").localeCompare(String(other.createdAt || "")) || String(one.id).localeCompare(String(other.id)));
  return pool[order.findIndex((entry) => entry.id === agent.id) % pool.length].id;
}

/**
 * A reply may end with a job the agent takes on: a line «LAVORO: …». That line is never spoken;
 * it becomes a task the agent works on in its written conversation while the call goes on.
 */
export function splitWork(text) {
  const raw = String(text || "");
  const match = /^[ \t*_>-]*LAVORO(?:\s+per\s+([^\s:][^:\n]{0,40}?))?\s*:\s*/im.exec(raw);
  if (!match) return { said: raw, task: "", for: "" };
  const task = raw.slice(match.index + match[0].length).replace(/\s+/g, " ").trim().slice(0, 2000);
  return { said: raw.slice(0, match.index), task, for: (match[1] || "").trim() };
}

// A line «ESCI» at the end of a reply: the agent says goodbye and leaves the call.
const LEAVE_LINE = /^[ \t*_>-]*ESCI[.!]?[ \t]*$/im;

/** What a voice says of a model's answer: plain words, a few sentences at most. */
export function spokenReply(text, agentName = "") {
  let spoken = speakable(String(text || "").replace(/<think>[\s\S]*?<\/think>/gi, " "));
  if (agentName) spoken = spoken.replace(new RegExp(`^${agentName}\\s*:\\s*`, "i"), "");
  if (/^pass\.?$/i.test(spoken.trim())) return "";
  if (spoken.length > MAX_REPLY) {
    const cut = spoken.slice(0, MAX_REPLY);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
    spoken = end > MAX_REPLY / 3 ? cut.slice(0, end + 1) : cut;
  }
  return spoken.trim();
}

const DIRECTIVE_START_RE = /^[ \t*_>-]*(?:LAVORO(?:\s+per\s+[^:\n]{1,40})?\s*:|ESCI[.!]?[ \t]*(?:\n|$))/i;
const DIRECTIVE_PREFIX_WORDS = ["lavoro", "esci", "pass"];

function mayBeDirectivePrefix(fragment, agentPrefix = "") {
  const clean = String(fragment || "").replace(/^[ \t*_>-]+/, "").toLowerCase();
  if (!clean) return true;
  if (clean.startsWith("<think") || "<think>".startsWith(clean)) return true;
  for (const word of DIRECTIVE_PREFIX_WORDS) {
    if (word.startsWith(clean) || clean.startsWith(word)) return true;
  }
  if (agentPrefix && (agentPrefix.startsWith(clean) || clean.startsWith(agentPrefix))) return true;
  return false;
}

function hasUnclosedInlineToken(text) {
  if ((text.match(/```/g) || []).length % 2 === 1) return true;
  if (/\[[^\]]*$/.test(text) || /\[[^\]]+\]\([^)]*$/.test(text)) return true;
  if (/<[@#][!&]?\d*$/.test(text) || /https?:\/\/\S*$/.test(text)) return true;
  return false;
}

/**
 * Incremental filter for LLM -> TTS voice streaming: emits clean speakable clauses as soon as
 * they are safe, while suppressing <think>, PASS, agent-name prefixes, LAVORO: directives,
 * ESCI lines, markdown, and capping total spoken text to maxReply characters.
 */
export function createSpeechStreamer({ agentName = "", maxReply = MAX_REPLY, onChunk = () => {} } = {}) {
  const nameRe = agentName ? new RegExp(`^${agentName.replace(/[.*+?^$()|[\]\\]/g, "\\/** Estimate how much of an agent's reply was already spoken aloud before an interruption. */")}\\s*:\\s*`, "i") : null;
  const agentPrefix = agentName ? `${agentName.toLowerCase()}:` : "";
  let pending = "";
  let inThink = false;
  let strippedName = !nameRe;
  let emittedAny = false;
  let emittedLen = 0;
  let emittedParts = [];
  let stopped = false;

  const emitClean = (rawSegment) => {
    if (stopped || !rawSegment) return;
    let piece = speakable(rawSegment);
    if (!piece) return;
    if (!emittedAny && /^pass\.?$/i.test(piece)) return;
    const remaining = maxReply - emittedLen;
    if (remaining <= 0) {
      stopped = true;
      return;
    }
    if (piece.length > remaining) {
      const cut = piece.slice(0, remaining);
      const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "), cut.lastIndexOf(" "));
      piece = (end > Math.floor(remaining / 3) ? cut.slice(0, end + 1) : cut).trim();
      stopped = true;
    }
    if (!piece) return;
    emittedAny = true;
    emittedLen += (emittedParts.length ? 1 : 0) + piece.length;
    emittedParts.push(piece);
    onChunk(piece);
    if (emittedLen >= maxReply) stopped = true;
  };

  const stripThink = () => {
    while (pending) {
      if (inThink) {
        const close = pending.toLowerCase().indexOf("</think>");
        if (close === -1) {
          if (pending.length > 16) pending = pending.slice(-16);
          return false;
        }
        pending = pending.slice(close + 8);
        inThink = false;
      }
      const open = pending.toLowerCase().indexOf("<think>");
      if (open === -1) return true;
      const before = pending.slice(0, open);
      pending = pending.slice(open + 7);
      inThink = true;
      if (before.trim()) emitClean(before);
    }
    return true;
  };

  const flushSafeLines = () => {
    while (!stopped) {
      const nl = pending.indexOf("\n");
      if (nl === -1) break;
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (!strippedName) {
        const trimmedLine = line.trimStart();
        if (trimmedLine) {
          strippedName = true;
          const cleaned = nameRe ? trimmedLine.replace(nameRe, "") : trimmedLine;
          if (DIRECTIVE_START_RE.test(cleaned)) { stopped = true; pending = ""; return; }
          if (!/^pass\.?$/i.test(cleaned.trim())) emitClean(cleaned);
          continue;
        }
      }
      if (DIRECTIVE_START_RE.test(line)) {
        stopped = true;
        pending = "";
        return;
      }
      if (!emittedAny && /^\s*pass\.?\s*$/i.test(line)) continue;
      emitClean(line);
    }
  };

  const flushCurrentLine = () => {
    if (stopped || !pending) return;
    if (!strippedName) {
      const trimmed = pending.trimStart();
      if (!trimmed) return;
      if (nameRe && nameRe.test(trimmed)) {
        pending = trimmed.replace(nameRe, "");
        strippedName = true;
      } else if (mayBeDirectivePrefix(trimmed, agentPrefix) && trimmed.length < Math.max(12, agentPrefix.length + 2)) {
        return;
      } else {
        strippedName = true;
      }
    }
    if (DIRECTIVE_START_RE.test(pending)) {
      stopped = true;
      pending = "";
      return;
    }
    const trimmed = pending.trimStart();
    if (!trimmed) return;
    if (mayBeDirectivePrefix(trimmed, "") && trimmed.length < 14) return;
    if (hasUnclosedInlineToken(pending)) return;

    const sentenceMatch = /^([\s\S]*?[.!?])\s+/.exec(pending);
    if (sentenceMatch && speakable(sentenceMatch[1]).length >= 8) {
      emitClean(sentenceMatch[1]);
      pending = pending.slice(sentenceMatch[0].length);
      return;
    }
    if (!emittedAny) {
      const clauseMatch = /^([\s\S]*?[,;:])\s+/.exec(pending);
      if (clauseMatch && speakable(clauseMatch[1]).length >= 20) {
        emitClean(clauseMatch[1]);
        pending = pending.slice(clauseMatch[0].length);
        return;
      }
    }
    if (pending.length >= 64) {
      const cut = pending.lastIndexOf(" ", 64);
      if (cut >= 24) {
        emitClean(pending.slice(0, cut));
        pending = pending.slice(cut + 1);
      }
    }
  };

  return {
    push(delta) {
      if (stopped || typeof delta !== "string" || !delta) return;
      pending += delta;
      if (!stripThink()) return;
      flushSafeLines();
      flushCurrentLine();
    },
    finish() {
      if (!stopped && !inThink && pending.trim()) {
        const cleaned = splitWork(pending.replace(new RegExp(LEAVE_LINE.source, "gim"), "")).said;
        let tail = cleaned;
        if (!strippedName && nameRe) tail = tail.trimStart().replace(nameRe, "");
        if (!(!emittedAny && /^pass\.?$/i.test(speakable(tail)))) emitClean(tail);
      }
      pending = "";
      return { emittedAny, emittedText: emittedParts.join(" ").trim(), stopped };
    },
    get emittedAny() { return emittedAny; },
    get emittedText() { return emittedParts.join(" ").trim(); },
  };
}

/** Estimate how much of an agent's reply was already spoken aloud before an interruption. */
export function estimateSpoken(text, { firstAudioAt = 0, stoppedAt = 0, audioBytes = 0, sampleRate = 24000, speed = 1 } = {}) {
  const clean = String(text || "").trim();
  if (!clean) return { spoken: "", remaining: "", ratio: 1 };
  if (!firstAudioAt || !stoppedAt || stoppedAt <= firstAudioAt) return { spoken: "", remaining: clean, ratio: 0 };
  const playedMs = Math.max(0, stoppedAt - firstAudioAt);
  const bytesPerMs = (Math.max(8000, Number(sampleRate) || 24000) * 2) / 1000;
  const audioMs = audioBytes > 0 ? audioBytes / bytesPerMs : 0;
  const safeSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1;
  const charMs = (clean.length / (15 * safeSpeed)) * 1000;
  const expectedMs = Math.max(audioMs, charMs, 350);
  const ratio = Math.max(0, Math.min(1, playedMs / expectedMs));
  if (ratio >= 0.85) return { spoken: clean, remaining: "", ratio };
  if (ratio <= 0.05) return { spoken: "", remaining: clean, ratio };
  const target = Math.max(1, Math.min(clean.length, Math.round(clean.length * ratio)));
  const spaceBefore = clean.lastIndexOf(" ", target);
  const spaceAfter = clean.indexOf(" ", target);
  let split = target;
  if (spaceBefore > 0 && target - spaceBefore <= 10) split = spaceBefore;
  else if (spaceAfter > 0 && spaceAfter - target <= 6) split = spaceAfter;
  const spoken = clean.slice(0, split).trim();
  const remaining = clean.slice(split).trim();
  return { spoken, remaining, ratio };
}

class Call {
  constructor({ guildId = "", channelId, name, now = Date.now, platform = "discord", workEnabled = true, allowedSpeakers = [], workAuthor = null, onVisualState = null, onSpoken = null, onLeaveRequest = null }) {
    this.guildId = guildId;
    this.channelId = channelId;
    this.name = name;
    this.platform = platform;
    this.workEnabled = Boolean(workEnabled);
    this.allowedSpeakers = Array.isArray(allowedSpeakers) ? allowedSpeakers.map((entry) => String(entry || "").trim()).filter(Boolean) : [];
    this.workAuthor = workAuthor;
    this.onVisualState = onVisualState;
    this.onSpoken = onSpoken;
    this.onLeaveRequest = onLeaveRequest;
    this.pendingWorks = new Set();
    this.announcements = [];
    this.drainingAnnouncements = false;
    this.members = new Map();
    this.speakers = new Map();
    this.history = [];
    this.chain = 0;
    this.speaking = null;
    this.thinking = null;
    this.pending = null;
    this.works = [];
    this.cut = null;
    this.recentSpoken = null;
    this.lastInterrupted = null;
    this.farewell = false;
    const at = now();
    this.lastHumanAt = at;
    this.startedAt = at;
    // Per person, the last time each agent actually received their audio or a speaking signal.
    this.inbound = new Map();
    this.speakingAt = new Map();
    // Last decoded packet on each agent's link, whoever sent it.
    this.linkAudioAt = new Map();
    this.listenStall = new Map();
    this.dave = null;
    this.transcript = { channelId: "", opening: null, lines: [], timer: null, writing: null, ended: false, closed: false };
    // The threads the agents were called from: each one reads the call as it goes.
    this.origins = new Set();
    // Persistent Soniox TTS WebSocket pool for zero-handshake turns.
    this.sonioxPool = null;
  }
}

export class VoiceCalls {
  constructor({ store, bots, llm, fish, voice = null, localVoice = null, log = () => {}, emit = () => {}, language = () => "it", makeLink = (options) => new VoiceLink(options), agentChain = AGENT_CHAIN, dispatch = null, listenGapMs = LISTEN_GAP_MS, now = Date.now, context = null, transcript = null, origin = null }) {
    this.store = store;
    // What the agent knows as its written turns do (memories, threads, plans), and where each call is written down.
    this.context = context;
    this.transcript = transcript;
    // The last messages of the thread an agent was called from, as its written turns read them there.
    this.origin = origin;
    this.bots = bots;
    this.llm = llm;
    this.fish = fish;
    // Soniox speaks in calls and voice messages when it is connected (Seb, 30/11); Fish keeps listening.
    this.voice = voice;
    // Optional local zero-cost STT+TTS gateway (takes precedence when active).
    this.localVoice = localVoice;
    this.log = log;
    this.emit = emit;
    this.language = language;
    this.makeLink = makeLink;
    this.agentChain = agentChain;
    this.listenGapMs = listenGapMs;
    this.now = now;
    // Hands a job taken on in a call to the agent's written conversation, where it works with its tools.
    this.dispatch = dispatch;
    this.calls = new Map();
    this.sweeper = setInterval(() => this.sweep(), 15000);
    this.sweeper.unref?.();
  }

  get localActive() {
    return Boolean(this.localVoice?.active);
  }

  get sttProvider() {
    return this.localActive ? "local" : "fish";
  }

  get enabled() {
    return Boolean(this.localActive || this.fish?.enabled);
  }

  callOf(agentId) {
    for (const call of this.calls.values()) if (call.members.has(agentId)) return call;
    return null;
  }

  status() {
    return [...this.calls.values()].map((call) => ({
      channelId: call.channelId, guildId: call.guildId, name: call.name, startedAt: call.startedAt,
      agents: [...call.members.values()].map((member) => ({ id: member.agent.id, name: member.agent.name, speaking: call.speaking?.agentId === member.agent.id })),
      speakers: [...call.speakers.values()].map((speaker) => ({ userId: speaker.userId, name: speaker.name })),
      turns: call.history.length,
    }));
  }

  /**
   * An agent joins a voice channel with its own bot: the one named, or the one the person who
   * asked is in. Returns where it is.
   */
  async join(agent, { channelId = "", requesterId = "", allowedGuild = () => true, origin = "" } = {}) {
    if (!this.enabled) this.refreshKey?.();
    if (!this.enabled) throw new Error("Fish Audio is not connected and Local Voice is off: enable Local Voice in Settings → Local Voice or add FISH_AUDIO_API_KEY / FISH_AUDIO_CORA");
    const client = this.bots?.client(agent.id);
    if (!client?.user) throw new Error(`${agent.name} has no Discord bot of its own connected: voice calls need it`);
    let target = String(channelId || "");
    if (!target && requesterId) target = client.voiceChannelOf(requesterId)?.channelId || "";
    if (!target) throw new Error("say which voice channel, or join one yourself first");
    const info = client.channelInfo(target);
    if (!info || ![2, 13].includes(info.type)) throw new Error("that is not a voice channel this agent's bot can see");
    if (!allowedGuild(info.guildId)) throw new Error("that server is not one this Cora works in");
    const current = this.callOf(agent.id);
    if (current?.channelId === target) {
      if (origin) {
        current.members.get(agent.id).origin = origin;
        current.origins.add(String(origin));
      }
      return this.where(current, agent);
    }
    if (current) await this.leave(agent);
    let call = this.calls.get(target);
    if (!call) {
      call = new Call({ guildId: info.guildId, channelId: target, name: info.name, now: () => this.now() });
      this.calls.set(target, call);
    }
    const link = this.makeLink({ client, guildId: info.guildId, channelId: target, log: (text) => this.log({ type: "error", agentId: agent.id, channelId: target, text }) });
    const member = { agent, link, userId: client.user.id, voice: await this.voiceOf(agent), joinedAt: Date.now(), origin: String(origin || "") };
    call.members.set(agent.id, member);
    if (member.origin) call.origins.add(member.origin);
    try {
      await link.open();
    } catch (error) {
      call.members.delete(agent.id);
      if (!call.members.size) this.calls.delete(target);
      throw error;
    }
    link.on("audio", (userId, pcm) => this.heard(call, member, userId, pcm));
    link.on("speaking", (userId) => this.markSignal(call, member, userId, "speaking"));
    link.on("connection", (before, after) => {
      this.log({ type: "voice", agentId: agent.id, channelId: target, text: `voce ${agent.name}: connessione ${before} → ${after}` });
    });
    link.on("quiet", (userId) => this.quiet(call, member, userId));
    link.on("dave", (message) => this.daveSaid(call, member, message));
    link.on("closed", (reason) => {
      if (call.members.get(agent.id)?.link === link) this.drop(call, agent.id, reason);
    });
    this.log({ type: "voice", agentId: agent.id, channelId: target, text: `${agent.name} è entrato nel canale vocale «${call.name}»` });
    this.ensureTtsPool(call);
    this.openTranscript(call, member);
    this.refreshContext(call, member);
    this.changed();
    return this.where(call, agent);
  }

  where(call, agent) {
    return { channel_id: call.channelId, channel_name: call.name, agents: [...call.members.values()].map((member) => member.agent.name), people: this.people(call).map((person) => person.name || person.userId), joined: call.members.has(agent.id) };
  }

  /** The people in the channel, as the first agent's bot sees them: everyone but this Cora's own agents. */
  people(call) {
    const own = new Set([...call.members.values()].map((member) => member.userId));
    const any = call.members.values().next().value;
    return (any?.link.client.voiceMembers(call.channelId) || []).filter((person) => !own.has(person.userId));
  }

  /** Attach an active Google Meet session to the live voice pipeline (STT, LLM, TTS, barge-in, LAVORO:). */
  async joinMeet(agent, { sessionId, link, name = "Google Meet", origin = "", work = false, allowedSpeakers = [], workAuthor = null, onVisualState = null, onSpoken = null, onLeaveRequest = null } = {}) {
    if (!this.enabled) this.refreshKey?.();
    if (!this.enabled) throw new Error("Fish Audio is not connected and Local Voice is off: enable Local Voice in Settings → Local Voice or add FISH_AUDIO_API_KEY / FISH_AUDIO_CORA");
    const channelId = `meet:${sessionId}`;
    const existing = this.calls.get(channelId);
    if (existing?.members.has(agent.id)) {
      this.updateMeet(sessionId, { work, allowedSpeakers, workAuthor });
      return { channel_id: channelId, channel_name: existing.name, joined: true };
    }
    const call = existing || new Call({
      channelId, name, now: () => this.now(), platform: "meet",
      workEnabled: Boolean(work), allowedSpeakers, workAuthor, onVisualState, onSpoken, onLeaveRequest,
    });
    // Meet writes its own full transcript artifact and voice thread at call end.
    call.transcript.closed = true;
    if (!existing) this.calls.set(channelId, call);
    const member = { agent, link, userId: link.userId || `meet-agent:${agent.id}`, voice: await this.voiceOf(agent), joinedAt: Date.now(), origin: String(origin || "") };
    call.members.set(agent.id, member);
    if (member.origin) call.origins.add(member.origin);
    try {
      await link.open();
    } catch (error) {
      call.members.delete(agent.id);
      if (!call.members.size) this.calls.delete(channelId);
      throw error;
    }
    const onAudio = (userId, pcm) => this.heard(call, member, userId, pcm);
    const onSpeaking = (userId) => this.markSignal(call, member, userId, "speaking");
    const onQuiet = (userId) => this.quiet(call, member, userId);
    const onClosed = (reason) => {
      if (call.members.get(agent.id)?.link === link) this.drop(call, agent.id, reason);
    };
    member.meetListeners = [["audio", onAudio], ["speaking", onSpeaking], ["quiet", onQuiet], ["closed", onClosed]];
    for (const [ev, fn] of member.meetListeners) link.on(ev, fn);
    this.log({ type: "voice", agentId: agent.id, channelId, text: `${agent.name} parla dal vivo in Google Meet («${call.name}»)` });
    this.ensureTtsPool(call);
    this.refreshContext(call, member);
    this.syncVisualState(call);
    this.changed();
    return { channel_id: channelId, channel_name: call.name, joined: true };
  }

  updateMeet(sessionId, { work, allowedSpeakers, workAuthor } = {}) {
    const call = this.calls.get(`meet:${sessionId}`);
    if (!call) return false;
    if (typeof work === "boolean") call.workEnabled = work;
    if (Array.isArray(allowedSpeakers)) call.allowedSpeakers = allowedSpeakers.map((entry) => String(entry || "").trim()).filter(Boolean);
    if (workAuthor !== undefined) call.workAuthor = workAuthor;
    return true;
  }

  leaveMeet(sessionId, agentId, { closeLink = false } = {}) {
    const call = this.calls.get(`meet:${sessionId}`);
    if (!call) return false;
    const member = call.members.get(agentId);
    if (!member) return false;
    if (member.meetListeners) {
      for (const [ev, fn] of member.meetListeners) member.link.off?.(ev, fn);
      member.meetListeners = null;
    }
    if (closeLink) member.link.close("left");
    this.drop(call, agentId, "left");
    return true;
  }

  syncVisualState(call) {
    if (!call?.onVisualState) return;
    const state = call.speaking
      ? "speaking"
      : (call.thinking || call.pendingWorks.size > 0)
        ? "working"
        : [...call.speakers.values()].some((speaker) => speaker.inTurn)
          ? "listening"
          : "idle";
    try { call.onVisualState(state); } catch {}
  }

  speakerAllowed(call, speakerName) {
    if (!call.workEnabled) return false;
    if (!call.allowedSpeakers.length) return false;
    const candidate = fold(speakerName).trim();
    if (!candidate) return false;
    const tokens = candidate.split(/\s+/).filter(Boolean);
    return call.allowedSpeakers.some((allowed) => {
      const target = fold(allowed).trim();
      return Boolean(target) && (candidate === target || tokens.includes(target) || candidate.includes(target));
    });
  }

  anySpeakerInTurn(call) {
    if (!call?.speakers) return false;
    for (const speaker of call.speakers.values()) {
      if (speaker.inTurn) return true;
    }
    return false;
  }

  findWork(call, { workId = "", agentId = "", task = "" } = {}) {
    if (!call?.works?.length) return null;
    if (workId) {
      const exact = call.works.find((entry) => entry.id === workId);
      if (exact) return exact;
    }
    const key = task ? workKey(task) : "";
    for (let i = call.works.length - 1; i >= 0; i -= 1) {
      const entry = call.works[i];
      if (agentId && entry.agentId !== agentId) continue;
      if (!key || sameWork(entry.key, key)) return entry;
    }
    return null;
  }

  async workCompleted({ callChannelId, agentId, fromAgentId = "", workId = "", task = "", summary = "", status = "done" } = {}) {
    const call = this.calls.get(callChannelId);
    if (!call) return;
    if (workId) call.pendingWorks?.delete(workId);
    this.syncVisualState(call);
    const work = this.findWork(call, { workId, agentId, task });
    const clean = speakable(summary).trim();
    const state = ["done", "waiting", "failed", "stopped"].includes(status) ? status : "done";
    if (work) {
      work.status = state;
      work.completedAt = this.now();
      if (clean) work.summary = clean.slice(0, 600);
    }
    if (state === "stopped") return;
    const member = call.members.get(agentId)
      || (fromAgentId ? call.members.get(fromAgentId) : null)
      || (work?.delegatorId ? call.members.get(work.delegatorId) : null);
    if (!member) return;
    const delegated = member.agent.id !== agentId;
    const workerName = work?.agentName || this.store?.agent?.(agentId)?.name || "";
    const langCode = this.language(member.agent);
    let line = clean;
    if (!line) {
      if (state === "waiting") {
        line = langCode === "en"
          ? "I need your choice in chat to continue the task."
          : "Mi serve una tua scelta in chat per continuare il lavoro.";
      } else if (state === "failed") {
        line = langCode === "en"
          ? "I could not complete that task, details are in chat."
          : "Non sono riuscito a completare quel lavoro, trovi i dettagli in chat.";
      } else {
        return;
      }
    }
    const needsSummary = line.length > 160 || delegated || state === "waiting" || state === "failed";
    if (needsSummary && typeof this.think === "function" && this.llm && (typeof this.llm.chat === "function" || typeof this.llm.runAgent === "function")) {
      try {
        const lang = langCode === "en" ? "English" : "Italian";
        const place = call.platform === "meet" ? "Google Meet" : "voice";
        const outcome = state === "waiting"
          ? "The background task paused and needs the user's decision in chat."
          : state === "failed"
            ? "The background task failed with an error."
            : delegated && workerName
              ? `Your colleague ${workerName} completed the delegated background task.`
              : "The background task completed.";
        const brief = await this.think(
          member.agent,
          {
            system: `You are ${member.agent.name} in a live ${place} call. ${outcome} Summarize the update in ONE short natural spoken sentence in ${lang} (max 24 words), plain speech only, no markdown or links.`,
            prompt: `Task: ${String(task || work?.task || "").slice(0, 200)}\nStatus: ${state}\nResult: ${line.slice(0, 1200)}\nOne short spoken update:`,
          },
          AbortSignal.timeout(BACKEND_SUMMARY_TIMEOUT_MS),
        );
        line = spokenReply(brief, member.agent.name) || line;
      } catch {
        // Keep cleaned fallback text when summarizer fails.
      }
    }
    const spoken = spokenReply(line, member.agent.name);
    if (!spoken) return;
    call.announcements ||= [];
    call.announcements.push({ agentId: member.agent.id, workId: workId || work?.id || "", task: task || work?.task || "", status: state, text: spoken, at: this.now() });
    this.log({ type: "voice", agentId: member.agent.id, channelId: call.channelId, text: `[backend→voce] ${member.agent.name}: aggiornamento lavoro (${state}) accodato` });
    this.drainAnnouncements(call);
  }

  drainAnnouncements(call) {
    if (!call || call.drainingAnnouncements || !call.announcements?.length) return;
    if (!this.calls.has(call.channelId)) { call.announcements.length = 0; return; }
    if (call.speaking || call.thinking || this.anySpeakerInTurn(call)) {
      if (!call.announcementTimer) {
        call.announcementTimer = setTimeout(() => {
          call.announcementTimer = null;
          this.drainAnnouncements(call);
        }, ANNOUNCEMENT_RETRY_MS);
        call.announcementTimer.unref?.();
      }
      return;
    }
    const next = call.announcements.shift();
    if (!next || this.now() - next.at > ANNOUNCEMENT_TTL_MS) return void this.drainAnnouncements(call);
    const work = next.workId ? this.findWork(call, { workId: next.workId }) : null;
    if (work?.announced) return void this.drainAnnouncements(call);
    const member = call.members.get(next.agentId);
    if (!member) return void this.drainAnnouncements(call);
    call.drainingAnnouncements = true;
    this.speak(call, member, next.text, 0, null, { announcement: true, workId: next.workId })
      .catch((error) => this.log({ type: "error", agentId: next.agentId, channelId: call.channelId, text: `voice announce: ${error.message}` }))
      .finally(() => {
        call.drainingAnnouncements = false;
        this.drainAnnouncements(call);
      });
  }

  async leave(agent) {
    const call = this.callOf(agent.id);
    if (!call) return { left: false };
    const member = call.members.get(agent.id);
    member.link.close("left");
    this.drop(call, agent.id, "left");
    return { left: true, channel_id: call.channelId, channel_name: call.name };
  }

  drop(call, agentId, reason) {
    const member = call.members.get(agentId);
    if (!member) return;
    call.members.delete(agentId);
    if (call.speaking?.agentId === agentId) this.stopSpeaking(call);
    if (call.thinking?.agentId === agentId) call.thinking.controller.abort();
    // The speakers were heard through this agent's bot: hand them to whoever stays.
    for (const speaker of [...call.speakers.values()]) if (speaker.ear === agentId) this.closeSpeaker(call, speaker);
    if (!call.members.size) {
      for (const speaker of [...call.speakers.values()]) this.closeSpeaker(call, speaker);
      clearTimeout(call.announcementTimer);
      call.announcementTimer = null;
      call.sonioxPool?.close?.();
      call.sonioxPool = null;
      this.calls.delete(call.channelId);
      call.transcript.ended = true;
      this.flushTranscript(call);
    }
    this.log({ type: "voice", agentId, channelId: call.channelId, text: `${member.agent.name} è uscito dal canale vocale «${call.name}» (${reason})` });
    this.changed();
  }

  changed() {
    this.emit({ type: "voice-calls", calls: this.status() });
  }

  /** The first agent in the call is the ear: one stream per person, never one per agent. */
  ear(call) {
    const members = [...call.members.values()].sort((a, b) => a.joinedAt - b.joinedAt);
    return members.find((member) => !member.deafSince) || members[0] || null;
  }

  /**
   * Every bot in the call receives every person. When another bot hears a person speak for a few seconds
   * and the ear heard nothing of it (lost packets, DAVE), the ear has gone deaf: the next bot takes over
   * and feeds the same speech-to-text stream.
   */
  voiced(call, member, userId) {
    const now = this.now();
    member.voiced ||= new Map();
    let run = member.voiced.get(userId);
    if (!run || now - run.last > VOICED_GAP_MS) {
      run = { first: now, last: now };
      member.voiced.set(userId, run);
    }
    run.last = now;
    const ear = this.ear(call);
    if (!ear || ear === member || member.deafSince || now - run.first < DEAF_EAR_MS) return;
    const heard = ear.voiced?.get(userId)?.last || 0;
    if (heard >= run.first - 500) return;
    ear.deafSince = now;
    const next = this.ear(call);
    if (next === ear) return;
    for (const speaker of call.speakers.values()) if (speaker.ear === ear.agent.id) speaker.ear = next.agent.id;
    const name = this.personName(call, userId) || userId;
    this.log({ type: "error", agentId: ear.agent.id, channelId: call.channelId, text: `voice: il bot di ${ear.agent.name} non riceve più la voce di ${name} (il bot di ${member.agent.name} la sente da ${Math.round((now - run.first) / 1000)} s): ora ascolta il bot di ${next.agent.name}` });
  }

  /** DAVE drops packets it cannot decrypt without an error: failures are counted and written once per burst. */
  daveSaid(call, member, message) {
    if (this.ear(call) !== member) return;
    const now = this.now();
    if (/Failed to decrypt/i.test(message)) {
      if (!call.dave) {
        call.dave = { since: now, lastAt: now, failures: 0 };
        this.log({ type: "error", agentId: member.agent.id, channelId: call.channelId, text: `voice: DAVE non decifra i pacchetti in arrivo sul bot di ${member.agent.name} (${message})` });
      }
      call.dave.failures += 1;
      call.dave.lastAt = now;
    } else if (/errored|Invalidating|reinitialized|reset|downgraded/i.test(message)) {
      this.log({ type: "voice", agentId: member.agent.id, channelId: call.channelId, text: `DAVE sul bot di ${member.agent.name}: ${message}` });
    }
  }

  checkDave(call, now = this.now()) {
    if (!call.dave || now - call.dave.lastAt < DAVE_QUIET_MS) return;
    this.log({ type: "voice", channelId: call.channelId, text: `DAVE: ${call.dave.failures} pacchetti non decifrati in ${Math.round((call.dave.lastAt - call.dave.since) / 1000)} s, poi di nuovo regolare` });
    call.dave = null;
  }

  isOwnAgent(call, userId) {
    return [...call.members.values()].some((member) => member.userId === userId);
  }

  heard(call, member, userId, pcm) {
    this.markSignal(call, member, userId, "audio");
    if (this.isOwnAgent(call, userId)) return;
    if (peakOf(pcm) >= VOICE_PEAK) this.voiced(call, member, userId);
    if (this.ear(call) !== member) return;
    let speaker = call.speakers.get(userId);
    if (!speaker) {
      if (peakOf(pcm) < VOICE_PEAK) return;
      speaker = this.openSpeaker(call, member, userId);
      if (!speaker) return;
    }
    speaker.lastAt = Date.now();
    if (peakOf(pcm) >= VOICE_PEAK) speaker.lastSoundAt = speaker.lastAt;
    clearTimeout(speaker.finalizer);
    if (speaker.ready) {
      this.feed(speaker, pcm);
      speaker.fedAt = speaker.lastAt;
    } else speaker.queued.push(pcm);
    this.pumpSilence(speaker);
  }

  /** While a person is silent the recogniser keeps hearing time pass, as silence, until it closes the turn. */
  pumpSilence(speaker) {
    if (speaker.pump) return;
    speaker.pump = setInterval(() => {
      const now = Date.now();
      if (!speaker.open || now - speaker.lastAt > SILENCE_PUMP_MAX_MS) {
        clearInterval(speaker.pump);
        speaker.pump = null;
        return;
      }
      if (!speaker.ready || now - speaker.lastAt < SILENCE_PUMP_AFTER_MS) return;
      const ms = Math.min(now - (speaker.fedAt || speaker.lastAt), 200);
      if (ms < SILENCE_PUMP_TICK_MS) return;
      this.feed(speaker, Buffer.alloc(Math.round(SAMPLE_RATE * ms / 1000) * 2));
      speaker.fedAt = (speaker.fedAt || speaker.lastAt) + ms;
    }, SILENCE_PUMP_TICK_MS);
    speaker.pump.unref?.();
  }

  feed(speaker, pcm) {
    try {
      speaker.stt.sendAudio(pcm);
    } catch (error) {
      this.log({ type: "error", channelId: speaker.channelId, text: `voice: audio for ${speaker.name || speaker.userId} not sent (${error.code || error.message})` });
    }
  }

  quiet(call, member, userId) {
    const speaker = call.speakers.get(userId);
    if (!speaker?.ready || this.ear(call) !== member) return;
    // The silence is already being given in real time; if the recogniser still holds the turn, it is closed.
    this.pumpSilence(speaker);
    clearTimeout(speaker.finalizer);
    speaker.finalizer = setTimeout(() => {
      if (speaker.open && speaker.inTurn) try { speaker.stt.finalize(); } catch {}
    }, FINALIZE_AFTER_MS);
  }

  personName(call, userId) {
    const any = call.members.values().next().value;
    if (call.platform === "meet" && typeof any?.link?.speakerName === "function") return any.link.speakerName();
    const person = any?.link.client.voiceMembers(call.channelId).find((entry) => entry.userId === userId);
    return person?.name || "";
  }

  openSpeaker(call, member, userId) {
    const name = this.personName(call, userId) || "qualcuno";
    let stt;
    try {
      const sttOptions = { sampleRate: SAMPLE_RATE, language: this.store?.settings?.language || "auto", reference: `${call.channelId}:${userId}`.slice(0, 256), history: this.sttContext(call), terms: [...call.members.values()].map((entry) => entry.agent.name.slice(0, 32)).slice(0, 100) };
      stt = this.sttProvider === "local" ? this.localVoice.openStt(sttOptions) : this.fish.openStt(sttOptions);
    } catch (error) {
      this.log({ type: "error", channelId: call.channelId, text: `voice: ${error.message}` });
      return null;
    }
    const speaker = { userId, name, ear: member.agent.id, channelId: call.channelId, stt, ready: false, open: true, queued: [], inTurn: false, lastAt: Date.now(), fedAt: 0, pump: null, lastSoundAt: 0, finalizer: null, bargeTimer: null, bargeAt: 0, early: null, partialText: "", partialAt: 0, hasPartials: false, tentativeAt: 0 };
    call.speakers.set(userId, speaker);
    stt.on("speech_start", () => {
      speaker.inTurn = true;
      speaker.partialText = "";
      speaker.partialAt = 0;
      speaker.tentativeAt = 0;
      this.syncVisualState(call);
      this.pendingBarge(call, speaker);
    });
    stt.on("user_turn_taken", () => this.pendingBarge(call, speaker));
    stt.on("partial", (event) => this.onPartial(call, speaker, event));
    stt.on("interim", (event) => this.onPartial(call, speaker, event));
    stt.on("transcript", (event) => { if (event && event.is_final !== true) this.onPartial(call, speaker, event); });
    // The recogniser expects the turn to be over: the answer starts now, and is kept only if the words stay the same.
    stt.on("eager_end_of_turn", (event) => {
      if (call.platform === "meet") speaker.name = this.personName(call, userId) || speaker.name;
      const text = String(event.text || "").trim();
      if (text && speaker.inTurn && (call.speaking || call.thinking)) this.onPartial(call, speaker, { text });
      this.prepare(call, speaker, text);
    });
    stt.on("turn_resumed", () => this.dropEarly(speaker));
    stt.on("committed", (event) => {
      speaker.inTurn = false;
      speaker.partialText = "";
      speaker.partialAt = 0;
      speaker.tentativeAt = 0;
      this.syncVisualState(call);
      speaker.bargeAt = 0;
      clearTimeout(speaker.bargeTimer);
      speaker.bargeTimer = null;
      clearTimeout(speaker.finalizer);
      const text = String(event.text || "").trim();
      const early = speaker.early;
      speaker.early = null;
      if (event.user_turn === false || !text) {
        early?.controller.abort();
        if (call.announcements?.length) this.drainAnnouncements(call);
        return;
      }
      if (call.platform === "meet") speaker.name = this.personName(call, userId) || speaker.name;
      this.turn(call, { userId, name: speaker.name, text, agent: null }, early);
    });
    stt.on("providerError", (error) => this.log({ type: "error", channelId: call.channelId, text: `voice: speech to text for ${name} reported ${error.code || "an error"}${error.recoverable ? " (recoverable)" : ""}` }));
    stt.on("finish", () => {
      if (call.speakers.get(userId) !== speaker) return;
      speaker.open = false;
      clearTimeout(speaker.bargeTimer);
      clearInterval(speaker.pump);
      this.dropEarly(speaker);
      call.speakers.delete(userId);
      this.log({ type: "error", channelId: call.channelId, text: `voice: speech to text for ${name} closed by ${this.sttProvider === "local" ? "local voice server" : "Fish"}; it reopens with the next sound` });
    });
    stt.on("failure", (error) => {
      speaker.open = false;
      clearTimeout(speaker.bargeTimer);
      clearInterval(speaker.pump);
      this.dropEarly(speaker);
      if (call.speakers.get(userId) === speaker) call.speakers.delete(userId);
      if (error.code !== "aborted") this.log({ type: "error", channelId: call.channelId, text: `voice: speech to text for ${name} stopped (${error.status || error.code})` });
    });
    stt.ready.then(() => {
      speaker.ready = true;
      for (const pcm of speaker.queued.splice(0)) this.feed(speaker, pcm);
      if (call.speaking) try { stt.setAgentSpeaking(true); } catch {}
    }).catch(() => {});
    this.log({ type: "voice", channelId: call.channelId, text: `ascolto ${name} nel canale vocale «${call.name}»` });
    return speaker;
  }

  closeSpeaker(call, speaker) {
    speaker.open = false;
    clearTimeout(speaker.finalizer);
    clearTimeout(speaker.bargeTimer);
    clearInterval(speaker.pump);
    this.dropEarly(speaker);
    if (call.speakers.get(speaker.userId) === speaker) call.speakers.delete(speaker.userId);
    speaker.stt.end().catch(() => {}).finally(() => speaker.stt.abort());
  }

  sttContext(call) {
    return call.history.slice(-8).map((turn) => ({ role: turn.agent ? "assistant" : "user", text: turn.text.slice(0, 2000) }));
  }

  /** Threshold before user sound interrupts: fast once audible speech plays, firmer before first audio. */
  bargeThreshold(call) {
    return call.speaking && call.speaking.firstAudioAt > 0 ? BARGE_MS : PRE_AUDIO_BARGE_MS;
  }

  semanticVerdict(call, text) {
    const agents = [...call.members.values()].map((entry) => entry.agent);
    return classifyBargeIn(text, { agents, askedQuestion: this.askedQuestion(call) });
  }

  effectiveBargeThreshold(call, speaker) {
    const base = this.bargeThreshold(call);
    const freshPartial = speaker.partialText && this.now() - (speaker.partialAt || 0) <= PARTIAL_FRESH_MS ? speaker.partialText : "";
    if (!freshPartial) return base;
    const verdict = this.semanticVerdict(call, freshPartial);
    if (verdict.kind === "backchannel") return Math.max(base, BACKCHANNEL_HOLD_MS);
    if (verdict.kind === "tentative") {
      const tentativeWait = speaker.tentativeAt && speaker.bargeAt
        ? Math.max(0, (speaker.tentativeAt - speaker.bargeAt) + TENTATIVE_PARTIAL_HOLD_MS)
        : base + TENTATIVE_PARTIAL_HOLD_MS;
      return Math.min(BACKCHANNEL_HOLD_MS, Math.max(base, tentativeWait));
    }
    if (verdict.kind === "interrupt") {
      return call.speaking && call.speaking.firstAudioAt > 0 ? 0 : PRE_AUDIO_SEMANTIC_BARGE_MS;
    }
    return base;
  }

  /** Consume live STT partial transcripts for semantic barge-in: hold on backchannels, cut immediately on real interrupts. */
  onPartial(call, speaker, event) {
    const text = String(event?.text || event?.transcript || "").trim();
    speaker.hasPartials = true;
    if (!text) return;
    speaker.partialText = text;
    speaker.partialAt = this.now();
    if (!call.speaking && !call.thinking) return;
    const activeSpeech = speaker.inTurn || speaker.bargeAt > 0 || (Date.now() - (speaker.lastSoundAt || 0) <= BARGE_SILENCE_MS * 2);
    if (!activeSpeech) return;
    const verdict = this.semanticVerdict(call, text);
    if (verdict.kind === "backchannel") {
      speaker.tentativeAt = 0;
      if (speaker.bargeAt) this.pendingBarge(call, speaker);
      return;
    }
    if (verdict.kind === "tentative") {
      if (!speaker.tentativeAt) speaker.tentativeAt = this.now();
      if (this.now() - speaker.tentativeAt >= TENTATIVE_PARTIAL_HOLD_MS) {
        clearTimeout(speaker.bargeTimer);
        speaker.bargeTimer = null;
        speaker.bargeAt = 0;
        speaker.tentativeAt = 0;
        this.bargeIn(call, speaker, { reason: "semantic:speech", text });
        return;
      }
      if (speaker.bargeAt) this.pendingBarge(call, speaker);
      return;
    }
    if (verdict.kind === "interrupt") {
      speaker.tentativeAt = 0;
      const audible = Boolean(call.speaking && call.speaking.firstAudioAt > 0);
      const elapsed = speaker.bargeAt ? (Date.now() - speaker.bargeAt) : 0;
      const instant = audible || verdict.reason === "cue" || verdict.reason === "named_agent" || verdict.reason === "answer" || elapsed >= PRE_AUDIO_SEMANTIC_BARGE_MS;
      if (instant) {
        clearTimeout(speaker.bargeTimer);
        speaker.bargeTimer = null;
        speaker.bargeAt = 0;
        this.bargeIn(call, speaker, { reason: `semantic:${verdict.reason}`, text });
      } else {
        this.pendingBarge(call, speaker);
      }
    }
  }

  /** A short "mm-hmm" does not cut an agent: it stops only if the person keeps talking over it. */
  pendingBarge(call, speaker) {
    if (!call.speaking && !call.thinking) return;
    clearTimeout(speaker.bargeTimer);
    if (!speaker.bargeAt) speaker.bargeAt = Date.now();
    const threshold = this.effectiveBargeThreshold(call, speaker);
    const waitMs = Math.max(10, threshold - (Date.now() - speaker.bargeAt));
    speaker.bargeTimer = setTimeout(() => {
      speaker.bargeTimer = null;
      this.checkBarge(call, speaker);
    }, waitMs);
    speaker.bargeTimer.unref?.();
  }

  /**
   * The cut is proven by sound (or semantic interrupt on live partials): the person must have been talking
   * for the active barge threshold and still be talking now. Passive backchannels hold longer so TTS finishes cleanly.
   */
  checkBarge(call, speaker) {
    if (!call.speaking && !call.thinking) return;
    const since = speaker.bargeAt;
    if (!since) return;
    const threshold = this.effectiveBargeThreshold(call, speaker);
    const talking = Date.now() - (speaker.lastSoundAt || 0) <= BARGE_SILENCE_MS;
    if (talking && Date.now() - since >= threshold) {
      speaker.bargeAt = 0;
      speaker.tentativeAt = 0;
      this.bargeIn(call, speaker);
      return;
    }
    // Still a murmur, backchannel, or the sound stopped: look again only while the person keeps making sound.
    if (talking && Date.now() - since < threshold) {
      speaker.bargeTimer = setTimeout(() => {
        speaker.bargeTimer = null;
        this.checkBarge(call, speaker);
      }, Math.max(10, threshold - (Date.now() - since)));
      speaker.bargeTimer.unref?.();
      return;
    }
    speaker.bargeAt = 0;
  }

  /**
   * The answer to a turn the recogniser expects to be over, thought before the turn is committed.
   * Nothing is said or logged: the committed turn uses it only when its words and the call are unchanged.
   */
  prepare(call, speaker, text) {
    if (!text || call.speaking || (isNoise(text) && !this.askedQuestion(call)) || !this.calls.has(call.channelId)) {
      this.dropEarly(speaker);
      return;
    }
    const turn = { userId: speaker.userId, name: speaker.name, text, agent: null };
    const agent = this.responder(call, turn);
    if (!agent) {
      this.dropEarly(speaker);
      return;
    }
    const key = sameWords(text);
    const existing = speaker.early;
    if (existing && !existing.controller.signal.aborted && existing.agentId === agent.id && existing.key === key
      && existing.history === call.history.length && existing.last === call.history.at(-1) && existing.works === call.works.length) {
      return;
    }
    this.dropEarly(speaker);
    this.prewarmSpeech(call);
    const controller = new AbortController();
    const deltas = [];
    let onDeltaListener = null;
    const early = {
      key, agentId: agent.id, history: call.history.length, last: call.history.at(-1), works: call.works.length,
      controller, reply: null, at: Date.now(),
      attach(fn) {
        onDeltaListener = fn;
        for (const chunk of deltas.splice(0)) fn(chunk);
      },
    };
    early.reply = this.think(agent, this.prompt(call, agent, turn), controller.signal, {
      onDelta: (chunk) => {
        if (onDeltaListener) onDeltaListener(chunk);
        else deltas.push(chunk);
      },
    });
    early.reply.catch(() => {});
    speaker.early = early;
  }

  dropEarly(speaker) {
    speaker.early?.controller.abort();
    speaker.early = null;
  }

  /** A prepared answer is still the right one: same words, same agent, nothing else said or started meanwhile. */
  earlyFits(call, early, turn, agent) {
    return Boolean(early && !early.controller.signal.aborted && early.agentId === agent.id && early.key === sameWords(turn.text)
      && early.history === call.history.length - 1 && early.last === call.history.at(-2) && early.works === call.works.length);
  }

  /** A person started talking over an agent: the agent stops, and what it was preparing is dropped. */
  bargeIn(call, speaker, meta = null) {
    const now = this.now();
    const speaking = call.speaking;
    const thinking = call.thinking;
    if (speaking) {
      const est = estimateSpoken(speaking.text, {
        firstAudioAt: speaking.firstAudioAt,
        stoppedAt: now,
        audioBytes: speaking.audioBytes,
        speed: speaking.speed,
      });
      if (est.spoken) {
        call.recentSpoken = { agentId: speaking.agentId, text: est.spoken, full: speaking.text, at: now };
        call.lastInterrupted = { agentId: speaking.agentId, name: speaking.name, spoken: est.spoken, at: now };
      }
      if (speaking.resumed || est.ratio >= 0.85 || !est.remaining) {
        if (call.cut?.agentId === speaking.agentId) call.cut = null;
      } else {
        call.cut = { agentId: speaking.agentId, said: speaking.text, spoken: est.spoken, remaining: est.remaining, at: now };
      }
      const said = speaking.text ? ` mentre diceva «${speaking.text.slice(0, 80)}»` : "";
      const why = meta?.reason ? ` (${meta.reason})` : "";
      this.log({ type: "voice", channelId: call.channelId, text: `${speaker.name} interrompe ${speaking.name}${said}${why}` });
      this.stopSpeaking(call);
    } else if (thinking) {
      if (thinking.resuming) {
        if (call.cut?.agentId === thinking.agentId) call.cut = null;
      } else if (!call.cut || call.cut.agentId !== thinking.agentId) {
        call.cut = { agentId: thinking.agentId, said: "", spoken: "", remaining: "", at: now };
      }
    }
    if (thinking) thinking.controller.abort();
  }

  /** The answer this agent owes because a person cut it off, while it is still fresh. */
  pendingCut(call, agent = null) {
    const cut = call.cut;
    if (!cut || this.now() - cut.at > CUT_MEMORY_MS || !call.members.has(cut.agentId)) return null;
    return !agent || cut.agentId === agent.id ? cut : null;
  }

  /** What this agent just spoke aloud right before being interrupted, so it avoids repeating itself. */
  recentSpokenFor(call, agent) {
    const recent = call.recentSpoken;
    if (!recent || recent.agentId !== agent?.id || this.now() - recent.at > RECENT_SPOKEN_MS) return null;
    return recent;
  }

  stopSpeaking(call) {
    const speaking = call.speaking;
    if (!speaking) return;
    call.speaking = null;
    speaking.tts?.abort();
    speaking.speech?.stop();
    this.setAgentSpeaking(call, false);
    this.syncVisualState(call);
  }

  setAgentSpeaking(call, value) {
    for (const speaker of call.speakers.values()) {
      if (speaker.ready && speaker.open) try { speaker.stt.setAgentSpeaking(value); } catch {}
    }
  }

  /** Who answers what was just said: the agent named; for a person, otherwise the last agent who spoke. */
  responder(call, turn) {
    const agents = [...call.members.values()].map((member) => member.agent).filter((agent) => agent.id !== turn.agent?.id);
    if (!agents.length) return null;
    const named = namedAgent(turn.text, agents);
    if (turn.agent) {
      if (call.chain >= this.agentChain) return null;
      // An agent answers another only when named, or when it is the only other one in the call.
      return named || (agents.length === 1 ? agents[0] : null);
    }
    if (named) return named;
    const last = [...call.history].reverse().find((entry) => entry.agent && call.members.has(entry.agent.id));
    return last ? call.members.get(last.agent.id).agent : this.ear(call).agent;
  }

  turn(call, turn, early = null) {
    if (!this.calls.has(call.channelId)) return void early?.controller.abort();
    // Committed backchannel while an agent is still speaking: never cut TTS and do not treat as a new turn.
    if (!turn.agent && call.speaking && this.semanticVerdict(call, turn.text).kind === "backchannel") {
      this.log({ type: "voice", channelId: call.channelId, text: `[voce] ${turn.name}: ${turn.text.slice(0, 120)} (backchannel mentre ${call.speaking.name} parla, continua)` });
      early?.controller.abort();
      return;
    }
    call.history.push({ ...turn, at: Date.now() });
    if (call.history.length > HISTORY) call.history.splice(0, call.history.length - HISTORY);
    if (!turn.agent) {
      call.chain = 0;
      call.lastHumanAt = Date.now();
    } else call.chain += 1;
    this.log({ type: "voice", agentId: turn.agent?.id, channelId: call.channelId, text: `[voce] ${turn.agent?.name || turn.name}: ${turn.text.slice(0, 300)}` });
    this.record(call, turn);
    // What a person says changes which memories and threads matter: each agent reloads them in the background.
    if (!turn.agent) for (const member of call.members.values()) if (!member.context || this.now() - member.context.at > CONTEXT_REFRESH_MS) this.refreshContext(call, member);
    // A murmur or a test of the line is not a request: it neither cuts the agent nor is answered, and starts no work.
    if (!turn.agent && isNoise(turn.text) && !this.askedQuestion(call)) {
      this.log({ type: "voice", channelId: call.channelId, text: `[voce] ${turn.name}: ${turn.text.slice(0, 120)} (riscontro, ignorato)` });
      early?.controller.abort();
      // A murmur after cutting an agent off is no new request: the agent resumes the answer it owes.
      const cut = this.pendingCut(call);
      if (cut && !call.speaking && !call.thinking) {
        const agent = call.members.get(cut.agentId).agent;
        this.log({ type: "voice", agentId: agent.id, channelId: call.channelId, text: `${agent.name} riprende la risposta interrotta` });
        this.answer(call, agent, null, { resuming: true }).catch((error) => {
          if (error.name !== "AbortError" || error.message?.includes("timed out")) this.log({ type: "error", agentId: agent.id, channelId: call.channelId, text: `voice: ${error.message}` });
        });
      } else if (call.announcements?.length) {
        this.drainAnnouncements(call);
      }
      return;
    }
    // While agents say goodbye to a request to leave, their words start no exchange among them.
    if (turn.agent && call.farewell) return void early?.controller.abort();
    if (turn.agent && turn.leaving) {
      early?.controller.abort();
      this.farewells(call, turn.agent).catch((error) => this.log({ type: "error", channelId: call.channelId, text: `voice: ${error.message}` }));
      return;
    }
    for (const speaker of call.speakers.values()) {
      if (speaker.ready && speaker.open && turn.agent) try { speaker.stt.addContext([{ role: "assistant", text: turn.text.slice(0, 2000) }]); } catch {}
    }
    const agent = this.responder(call, turn);
    const ready = agent && this.earlyFits(call, early, turn, agent) ? early : null;
    if (early && !ready) early.controller.abort();
    if (!agent) return;
    // One answer at a time: what is being prepared for an older turn gives way to the newer one.
    if (call.thinking) call.thinking.controller.abort();
    if (call.speaking && !turn.agent) {
      const stoppedAt = this.now();
      const est = estimateSpoken(call.speaking.text, {
        firstAudioAt: call.speaking.firstAudioAt,
        stoppedAt,
        audioBytes: call.speaking.audioBytes,
        speed: call.speaking.speed,
      });
      if (est.spoken) {
        call.recentSpoken = { agentId: call.speaking.agentId, text: est.spoken, full: call.speaking.text, at: stoppedAt };
        call.lastInterrupted = { agentId: call.speaking.agentId, name: call.speaking.name, spoken: est.spoken, at: stoppedAt };
      }
      this.stopSpeaking(call);
    }
    this.answer(call, agent, ready).catch((error) => {
      if (error.name !== "AbortError" || error.message?.includes("timed out")) this.log({ type: "error", agentId: agent.id, channelId: call.channelId, text: `voice: ${error.message}` });
    });
  }

  /**
   * A person asked an agent to leave and it went: each colleague still in the call hears it too, and leaves
   * as well when the request was also for them (everyone, or them by name); otherwise it stays silent.
   */
  async farewells(call, gone) {
    const request = [...call.history].reverse().find((entry) => !entry.agent);
    if (!request) return;
    call.farewell = true;
    try {
      for (const member of [...call.members.values()]) {
        if (member.agent.id === gone.id || !call.members.has(member.agent.id) || !this.calls.has(call.channelId)) continue;
        // A person spoke again: what they say now comes first.
        if ([...call.history].reverse().find((entry) => !entry.agent) !== request) break;
        await this.answer(call, member.agent, null, { farewell: gone });
      }
    } finally {
      call.farewell = false;
    }
  }

  /** A bare «ok» right after a question is the answer, not a murmur. */
  askedQuestion(call) {
    for (let index = call.history.length - 1; index >= 0; index -= 1) {
      const entry = call.history[index];
      if (entry.agent) return /[?]\s*$/.test(String(entry.text || "").trim());
    }
    return false;
  }

  prompt(call, agent, extra = null, options = {}) {
    return withPromptLanguage(promptLanguageOf(agent?.language) || this.language(agent), () => this.promptIn(call, agent, extra, options));
  }

  promptIn(call, agent, extra = null, { insist = false, farewell = null, resuming = false } = {}) {
    const latest = extra || call.history.at(-1);
    const others = [...call.members.values()].filter((member) => member.agent.id !== agent.id).map((member) => member.agent.name);
    const people = this.people(call).map((person) => person.name).filter(Boolean);
    const isMeet = call.platform === "meet";
    const groupMeet = Boolean(isMeet && latest && !latest.agent && people.length > 1 && !namedAgent(latest.text, [agent]) && !this.askedQuestion(call));
    // A person spoke last and this agent was picked to answer: they get words, never silence (unless multi-person Meet not addressing the agent).
    const toMe = Boolean(latest && !latest.agent && !groupMeet);
    const canWork = Boolean(this.dispatch && call.workEnabled !== false && (!isMeet || (call.allowedSpeakers.length > 0 && (!latest || latest.agent || this.speakerAllowed(call, latest.name)))));
    const canDelegate = !isMeet || Boolean(call.workAuthor?.isOwner);
    const language = this.language(agent);
    const cut = this.pendingCut(call, agent);
    const recent = !cut ? this.recentSpokenFor(call, agent) : null;
    const peerCut = !cut && !recent && call.lastInterrupted && call.lastInterrupted.agentId !== agent.id && this.now() - call.lastInterrupted.at <= RECENT_SPOKEN_MS ? call.lastInterrupted : null;
    const known = String(call.members.get(agent.id)?.context?.text || "").trim().slice(0, CONTEXT_CHARS);
    const origin = String(call.members.get(agent.id)?.context?.origin || "").trim().slice(-ORIGIN_CHARS);
    const system = [
      L`Sei ${agent.name}.`,
      agentPersona(agent, tf) ? L`## Chi sei\n${agentPersona(agent, tf).slice(0, 1500)}` : "",
      agent.core?.trim() ? L`## La tua scheda\n${agent.core.trim().slice(0, 1800)}` : "",
      origin ? L`## Il thread da cui ti hanno chiamato\nTi hanno chiamato in questa chiamata da un thread: la chiamata ne continua il discorso. Questi sono i suoi ultimi messaggi, comprese le tue risposte scritte; dove la tua memoria dice altro, vale il thread:\n${origin}` : "",
      known ? L`## Cosa sai e cosa stai facendo\nUn estratto della tua memoria, dei tuoi thread e dei tuoi piani, gli stessi che hai quando lavori per scritto:\n${known}` : "",
      [
        L`## Ora`,
        isMeet
          ? L`Sei in una chiamata Google Meet dal vivo («${call.name}»).`
          : L`Sei in una chiamata vocale dal vivo su Discord, nel canale «${call.name}».`,
        L`Nella chiamata: ${[...people, ...others].join(", ") || L`nessun altro per ora`}${others.length ? L` (${others.join(", ")} ${others.length === 1 ? L`è un agente` : L`sono agenti`} come te)` : ""}.`,
        L`Quello che scrivi viene detto subito ad alta voce dalla tua voce: rispondi con parole parlate, in ${{ en: L`inglese`, es: L`spagnolo`, de: L`tedesco`, fr: L`francese`, pt: L`portoghese` }[language] || L`italiano`} se non ti parlano in un'altra lingua, una o due frasi brevi, al massimo una ventina di parole.`,
        L`Niente elenchi, markdown, link, emoji o didascalie: solo quello che diresti a voce. Non scrivere il tuo nome davanti alla risposta.`,
        L`Rispondi subito, senza lunghi ragionamenti interni: vai dritto alle parole da dire a voce.`,
        L`Parli solo per te.`,
        toMe
          ? L`Una persona ti sta parlando: rispondi sempre a voce, anche solo «sì, ci sono» o una frase breve. Qui PASS non è ammesso.`
          : groupMeet
            ? L`Ci sono più persone in riunione: rispondi a voce solo se parlano con te, ti chiamano per nome o è utile il tuo intervento; se parlano tra loro, rispondi esattamente PASS.`
            : L`Non riempire i silenzi e non confermare la tua presenza a un collega. Se non c'è niente da dire, PASS.`,
        cut
          ? (resuming
            ? L`La persona ti ha interrotto mentre ${cut.said ? `dicevi «${cut.said.slice(0, 280)}»${cut.spoken ? ` (avevi già detto circa «${cut.spoken.slice(0, 180)}»)` : ""}` : L`preparavi la risposta`}: ha fatto solo un breve cenno, quindi continua in breve solo dalla parte mancante, senza ripetere ciò che hai già detto e senza chiedere di ripetere.`
            : L`La persona ti ha interrotto mentre ${cut.said ? `dicevi «${cut.said.slice(0, 280)}»${cut.spoken ? ` (avevi già detto circa «${cut.spoken.slice(0, 180)}»)` : ""}` : L`preparavi la risposta`}. Rispondi solo a quello che ha appena detto adesso; non ripetere ciò che stavi dicendo prima, a meno che non te lo chieda esplicitamente.`)
          : recent
            ? L`Hai appena detto ad alta voce prima di essere interrotto: «${recent.text.slice(0, 220)}». Non ripeterlo: rispondi solo all'ultima frase.`
            : peerCut
              ? L`${peerCut.name} è stato interrotto poco fa mentre diceva: «${peerCut.spoken.slice(0, 220)}». Non ripetere ciò che ha già detto.`
              : L`Rispondi all'ultima richiesta e basta: non ripetere quello che hai già detto.`,
        L`A voce dai numeri, cifre, importi, date e fatti solo se sono scritti ${origin ? L`nel thread da cui ti hanno chiamato o ` : ""}in quello che sai qui, con le stesse parole: non stimarli, non calcolarli e non ricordarli a memoria. Se non li trovi scritti, di' «lo verifico e te lo scrivo»${canWork ? L` e aggiungi la riga «LAVORO:» con la domanda` : ""}.`,
        L`Parla poco: niente riassunti, niente spiegazioni non richieste, niente aggiornamenti a voce sui lavori in corso (i risultati vanno per scritto).`,
        ...(canWork ? [
          L`In chiamata coordini il lavoro: parli e intanto lavori. Se una persona ti chiede un lavoro (cercare, controllare, scrivere, aggiustare, rilasciare…), non farlo a voce e non inventare risultati: di' solo «ci lavoro» o poche parole, poi aggiungi in fondo una riga a parte che comincia con «LAVORO:» seguita dal compito completo e comprensibile da solo, come lo scriverebbe chi te lo chiede, con il nome del progetto. ${origin ? L`Il lavoro resta nel thread da cui ti hanno chiamato: metti la sigla di una issue (es. NOT-43, REF-73) solo se la persona l'ha detta a voce, e solo allora Cora lo porta nel thread di quella issue.` : L`Metti la sigla della issue a cui si riferisce, se ne ha una (es. NOT-43, REF-73): Cora lo porta nel thread di quella issue; se quella issue o quel progetto non ha un thread, gliene apre uno, e non lo scrive mai nel thread di un altro argomento.`} Quella riga non viene detta: diventa il compito che svolgi con tutti i tuoi strumenti mentre la chiamata continua, e lì scrivi i risultati.`,
          ...(canDelegate
            ? [L`Se il lavoro è per un collega, in chiamata o fuori, scrivi «LAVORO per Nome:» e il compito va a lui.`]
            : [L`In questa chiamata i compiti partono in fascia standard (senza computer né delega a colleghi): non assegnare lavori a colleghi.`]),
          L`Non creare un lavoro se nessuno te l'ha chiesto o se è già tra quelli avviati: una richiesta uguale a una già avviata non si riapre.`,
          L`Una domanda su cosa stai facendo, su come va o su chi c'è non è un lavoro: rispondi a voce in una frase con quello che trovi in «Cosa sai e cosa stai facendo», senza riga LAVORO.`,
          L`Quello che sai qui è solo un estratto. Se ti chiedono di un lavoro, di un tema o di un fatto che non trovi qui, non dire mai che non esiste, che non lo conosci o che non hai niente di aperto: di' che controlli per scritto e aggiungi la riga «LAVORO:» con la domanda, così la risposta la dai per scritto con i tuoi strumenti.`,
        ] : [
          L`In chiamata non puoi usare strumenti né fare lavori: se ti chiedono un lavoro, dillo e proponi di scriverlo in chat.`,
          L`Quello che sai qui è solo un estratto. Se ti chiedono di qualcosa che non trovi qui, non dire mai che non esiste o che non lo conosci: di' che controlli e che rispondi per scritto.`,
        ]),
        ...(call.works.length ? [L`Lavori già avviati da questa chiamata (li svolgete nella conversazione scritta):\n${call.works.slice(-8).map((work) => {
          const state = work.status === "done"
            ? L`completato`
            : work.status === "waiting"
              ? L`in attesa di scelta in chat`
              : work.status === "failed"
                ? L`fallito`
                : work.status === "stopped"
                  ? L`fermato`
                  : L`in corso`;
          const detail = work.summary ? ` — ${work.summary.slice(0, 220)}` : "";
          return `- [${state}] ${work.agentName}, per ${work.by}: ${work.task.slice(0, 180)}${detail}`;
        }).join("\n")}`] : []),
        L`Se una persona vi chiede di uscire o di staccarvi dalla chiamata, saluta in poche parole e aggiungi in fondo una riga a parte con «ESCI».`,
        ...(farewell ? [L`${farewell.name} è appena uscito perché una persona gliel'ha chiesto. Se quella richiesta era anche per te (per tutti, oppure ti nomina), saluta in tre parole e aggiungi in fondo la riga «ESCI»; se era solo per ${farewell.name}, rispondi esattamente PASS.`] : []),
        ...(toMe ? [] : [L`Se un collega ha già risposto, non aggiungere niente: PASS.`, L`Se la frase non era per te o non hai niente da aggiungere, rispondi esattamente PASS.`]),
      ].join("\n"),
    ].filter(Boolean).join("\n\n");
    const lines = [...call.history, ...(extra ? [extra] : [])].map((entry) => entry.agent?.id === agent.id ? L`Tu: ${entry.text}` : `${entry.agent?.name || entry.name}: ${entry.text}`);
    const nudge = insist ? L`

Hai risposto PASS, ma la persona ha parlato a te: rispondi a voce con parole vere, anche solo una frase breve.` : "";
    const prompt = L`Conversazione finora (l'ultima frase è la più recente):\n${lines.join("\n")}${nudge}\n\nLa tua risposta a voce:`;
    return { system, prompt };
  }

  /**
   * What the agent knows and is doing, as its written turns see it: memories that bear on what is said,
   * its latest threads, its open plans. Loaded in the background; one load at a time per agent.
   */
  refreshContext(call, member) {
    if ((!this.context && !this.origin) || !member) return Promise.resolve();
    if (member.contextLoading) return member.contextLoading;
    const query = call.history.filter((entry) => !entry.agent).slice(-4).map((entry) => entry.text).join(" ") || call.name;
    const loading = Promise.resolve()
      .then(() => Promise.all([
        this.context ? this.context(member.agent, { query, channelId: member.origin || call.channelId }) : "",
        this.origin && member.origin ? this.origin(member.agent, member.origin, { callId: callIdOf(call) }) : "",
      ]))
      .then(([text, origin]) => { member.context = { text: String(text || ""), origin: String(origin || ""), at: this.now() }; })
      .catch((error) => this.log({ type: "error", agentId: member.agent.id, channelId: call.channelId, text: `voice: context not loaded (${error.message})` }))
      .finally(() => { if (member.contextLoading === loading) member.contextLoading = null; });
    member.contextLoading = loading;
    return loading;
  }

  /** Before an answer: a load under way, or a stale context, is waited for briefly; the answer never waits long. */
  async contextFor(call, agent) {
    const member = call.members.get(agent.id);
    if ((!this.context && !this.origin) || !member) return;
    const loading = member.contextLoading || (!member.context || this.now() - member.context.at > CONTEXT_FRESH_MS ? this.refreshContext(call, member) : null);
    if (!loading) return;
    let timer;
    await Promise.race([loading, new Promise((resolve) => { timer = setTimeout(resolve, CONTEXT_WAIT_MS); timer.unref?.(); })]);
    clearTimeout(timer);
  }

  /** Every call is written down, word for word, in a thread of its own: the audio is never kept. */
  openTranscript(call, member) {
    const transcript = call.transcript;
    if (!this.transcript || transcript.channelId || transcript.opening) return;
    const opening = Promise.resolve()
      .then(() => this.transcript.open({ agent: member.agent, origin: member.origin, callChannelId: call.channelId, callName: call.name, startedAt: call.startedAt, agentIds: [...call.members.keys()] }))
      .then((channelId) => {
        transcript.channelId = String(channelId || "");
        if (transcript.channelId) this.log({ type: "voice", agentId: member.agent.id, channelId: call.channelId, text: `trascrizione della chiamata «${call.name}» nel thread ${transcript.channelId}` });
      })
      .catch((error) => this.log({ type: "error", agentId: member.agent.id, channelId: call.channelId, text: `voice: transcript not opened (${error.message})` }))
      .finally(() => {
        transcript.opening = null;
        if (transcript.channelId) this.flushTranscript(call);
        else if (transcript.ended) transcript.lines.length = 0;
      });
    transcript.opening = opening;
  }

  record(call, entry) {
    if (!this.transcript) return;
    const transcript = call.transcript;
    transcript.lines.push({ at: entry.at || Date.now(), name: entry.agent?.name || entry.name || "?", agentId: entry.agent?.id || null, userId: entry.agent ? null : String(entry.userId || ""), text: String(entry.text || "") });
    if (transcript.lines.length > TRANSCRIPT_BACKLOG) transcript.lines.splice(0, transcript.lines.length - TRANSCRIPT_BACKLOG);
    if (!transcript.timer) {
      transcript.timer = setTimeout(() => this.flushTranscript(call), TRANSCRIPT_FLUSH_MS);
      transcript.timer.unref?.();
    }
  }

  /** The lines heard since the last batch go to the call's thread, in order; the last batch closes it. */
  flushTranscript(call) {
    const transcript = call.transcript;
    clearTimeout(transcript.timer);
    transcript.timer = null;
    if (!this.transcript || !transcript.channelId) return transcript.writing || Promise.resolve();
    const ended = transcript.ended && !transcript.closed;
    if (!transcript.lines.length && !ended) return transcript.writing || Promise.resolve();
    const lines = transcript.lines.splice(0);
    if (ended) transcript.closed = true;
    const endedAt = ended ? Date.now() : 0;
    transcript.writing = (transcript.writing || Promise.resolve())
      .then(() => this.transcript.write(transcript.channelId, lines, { ended, startedAt: call.startedAt, endedAt, callName: call.name }))
      .catch((error) => this.log({ type: "error", channelId: call.channelId, text: `voice: transcript not written (${error.message})` }))
      .then(() => this.mirror(call, lines, { ended, endedAt }));
    return transcript.writing;
  }

  /**
   * The same lines go to the threads the agents were called from, as passive context: the agent that works
   * there in writing reads what was said in the call. The call ends there with one line and the transcript's link.
   */
  mirror(call, lines, { ended = false, endedAt = 0 } = {}) {
    if (!this.transcript?.mirror || !call.origins.size) return Promise.resolve();
    const origins = [...call.origins].filter((id) => id && id !== call.transcript.channelId);
    if (!origins.length || (!lines.length && !ended)) return Promise.resolve();
    return Promise.resolve()
      .then(() => this.transcript.mirror(origins, lines, { ended, callId: callIdOf(call), callName: call.name, transcriptId: call.transcript.channelId, startedAt: call.startedAt, endedAt }))
      .catch((error) => this.log({ type: "error", channelId: call.channelId, text: `voice: call not written in its threads (${error.message})` }));
  }

  /**
   * The model an agent answers with in a call: explicit per-agent voice override, else the space-wide
   * voice override, else the agent's own model, else the space default.
   */
  voiceModel(agent) {
    const settings = this.store.settings;
    return agent.voiceModel || settings.voiceModel || agent.model || settings.defaultModel;
  }

  /**
   * Tool-less spoken turns on a CLI-wrapped custom endpoint (e.g. pi/custom/ep_…/model) talk to the
   * exact same endpoint directly over HTTP without spawning a CLI wrapper.
   */
  voiceDirectModel(model) {
    const parsed = parseCustomModelId(model);
    if (parsed && parsed.harness !== "custom") return `custom/${parsed.endpointId}/${parsed.modelName}`;
    return model;
  }

  voiceEffort(model) {
    const explicit = this.store?.settings?.voiceEffort;
    if (["none", "low", "medium"].includes(explicit)) return explicit;
    if (parseCustomModelId(model) || String(model || "").startsWith("custom/")) return "none";
    if (dshPlace(model) === "deepseek") return "none";
    return "low";
  }

  voiceTarget(agent) {
    const settings = this.store.settings || {};
    let source = "default";
    let model = settings.defaultModel || "";
    if (agent.voiceModel) { source = "agentVoice"; model = agent.voiceModel; }
    else if (settings.voiceModel) { source = "settingsVoice"; model = settings.voiceModel; }
    else if (agent.model) { source = "agent"; model = agent.model; }

    const runModel = this.voiceDirectModel(model);
    const account = subscriptionProviderOf(runModel);
    const service = account === "pi" ? String(runModel || "").split("/")[1] || "" : "";
    const compatibleSub = (id, { requireReady = false, fromModel = "" } = {}) => {
      if (!id || !account) return "";
      if (typeof this.store?.subscription === "function") {
        const sub = this.store.subscription(id);
        if (!sub || sub.provider !== account) return "";
        if (account === "pi" && service && sub.service !== service) return "";
        if (sub.resident && settings.useResidentSubscriptions === false) return "";
        if (requireReady && sub.status !== "ready") return "";
        return id;
      }
      if (fromModel && subscriptionProviderOf(fromModel) !== account) return "";
      return id;
    };
    let subscriptionId = "";
    if (source === "agent") subscriptionId = compatibleSub(agent.subscriptionId);
    else if (source === "default") subscriptionId = compatibleSub(settings.defaultSubscriptionId);
    else if (source === "settingsVoice") {
      subscriptionId = compatibleSub(settings.voiceSubscriptionId) || compatibleSub(agent.subscriptionId, { requireReady: true, fromModel: agent.model });
    } else if (source === "agentVoice") {
      subscriptionId = compatibleSub(agent.subscriptionId, { fromModel: agent.model });
    }

    const backend = modelKeyBackend(runModel);
    const compatibleCred = (id, fromModel = "") => {
      if (!id || !backend) return "";
      if (typeof this.store?.credential === "function") {
        const cred = this.store.credential(id);
        return cred && cred.provider === backend ? id : "";
      }
      if (fromModel && modelKeyBackend(fromModel) !== backend) return "";
      return id;
    };
    let credentialId = "";
    if (source === "agent") credentialId = compatibleCred(agent.credentialId);
    else if (source === "default") credentialId = compatibleCred(settings.defaultCredentialId);
    else if (source === "settingsVoice") {
      credentialId = compatibleCred(settings.voiceCredentialId) || compatibleCred(agent.credentialId, agent.model);
    } else if (source === "agentVoice") {
      credentialId = compatibleCred(agent.credentialId, agent.model);
    }
    return { model, runModel, subscriptionId, credentialId, source };
  }

  async think(agent, { system, prompt }, signal, { onDelta = null } = {}) {
    const { runModel: model, subscriptionId, credentialId } = this.voiceTarget(agent);
    const effort = this.voiceEffort(model);
    const timeout = AbortSignal.timeout(REPLY_TIMEOUT_MS);
    const both = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const voiceTelemetry = { agentId: agent.id, traceId: "", turnId: "", channelId: "", role: "agent", callKind: "voice", isFallback: false };
    const direct = typeof this.llm.canDirectVoiceChat === "function"
      ? this.llm.canDirectVoiceChat(model, { credentialId })
      : !this.llm.isAgentic(model);
    if (!direct) {
      const result = await this.llm.runAgent({ model, subscriptionId: subscriptionId || undefined, credentialId, system, prompt, tools: [], execute: null, timeoutMs: REPLY_TIMEOUT_MS, effort, signal: both, host: agent.ollamaHost || "", telemetry: voiceTelemetry });
      return result.text;
    }
    const result = await this.llm.chat({
      model,
      messages: [{ role: "system", content: system }, { role: "user", content: prompt }],
      tools: [],
      effort,
      signal: both,
      host: agent.ollamaHost || "",
      credentialId,
      telemetry: voiceTelemetry,
      deferCost: true,
      ...(typeof onDelta === "function" ? { onDelta } : {}),
    });
    return result.text;
  }

  async answer(call, agent, early = null, { farewell = null, resuming = false } = {}) {
    const controller = early?.controller || new AbortController();
    const thinking = { agentId: agent.id, controller, resuming: Boolean(resuming) };
    call.thinking = thinking;
    this.syncVisualState(call);
    const started = Date.now();
    const ahead = early ? started - early.at : null;
    // A job, or leaving, comes only from a person: what was asked, by whom, in the last human words.
    const asker = [...call.history].reverse().find((entry) => !entry.agent);
    const lastIsHuman = Boolean(call.history.at(-1) && !call.history.at(-1).agent);
    // Leaving comes only from a person: their last words, or a colleague's goodbye to them.
    const mayLeave = lastIsHuman || Boolean(farewell);
    const hadCut = Boolean(this.pendingCut(call, agent));
    const groupMeet = Boolean(call.platform === "meet" && lastIsHuman && this.people(call).length > 1 && !namedAgent(asker?.text, [agent]) && !this.askedQuestion(call));
    this.prewarmSpeech(call);
    let streamSession = null;
    const streamer = createSpeechStreamer({
      agentName: agent.name,
      maxReply: MAX_REPLY,
      onChunk: (chunk) => {
        if (controller.signal.aborted || !this.calls.has(call.channelId)) return;
        const liveMember = call.members.get(agent.id);
        if (!liveMember) return;
        if (!streamSession) {
          streamSession = this.beginSpeakStream(call, liveMember, {
            aheadMs: ahead,
            resumed: hadCut,
            isResume: Boolean(resuming),
          });
        }
        streamSession?.push(chunk);
      },
    });
    let text;
    let reply;
    let leaving = false;
    let thoughtMs = 0;
    try {
      if (!early) await this.contextFor(call, agent);
      if (controller.signal.aborted) {
        streamSession?.abort();
        return;
      }
      if (early && typeof early.attach === "function") early.attach((delta) => streamer.push(delta));
      const raw = String(await (early
        ? early.reply
        : this.think(agent, this.prompt(call, agent, null, { farewell, resuming }), controller.signal, { onDelta: (delta) => streamer.push(delta) })) || "");
      streamer.finish();
      thoughtMs = Date.now() - started;
      leaving = mayLeave && LEAVE_LINE.test(raw);
      if (!mayLeave && LEAVE_LINE.test(raw)) this.log({ type: "voice", agentId: agent.id, channelId: call.channelId, text: `${agent.name} voleva uscire ma nessuna persona gliel'ha chiesto: resta` });
      reply = splitWork(raw.replace(new RegExp(LEAVE_LINE.source, "gim"), ""));
      text = spokenReply(reply.said, agent.name);
      // A person spoke to this agent and got PASS: it is asked once more, plainly, to answer.
      if (!text && !streamSession && !reply.task && !leaving && lastIsHuman && !groupMeet && !controller.signal.aborted) {
        const again = String(await this.think(agent, this.prompt(call, agent, null, { insist: true, resuming }), controller.signal) || "");
        thoughtMs = Date.now() - started;
        leaving = LEAVE_LINE.test(again);
        reply = splitWork(again.replace(new RegExp(LEAVE_LINE.source, "gim"), ""));
        text = spokenReply(reply.said, agent.name);
      }
    } catch (error) {
      streamSession?.abort();
      throw error;
    } finally {
      if (call.thinking === thinking) {
        call.thinking = null;
        this.syncVisualState(call);
      }
    }
    if (controller.signal.aborted) {
      streamSession?.abort();
      return;
    }
    if (reply.task && this.dispatch && lastIsHuman && asker) {
      if (call.platform === "meet" && !this.speakerAllowed(call, asker.name)) {
        const why = !call.workEnabled
          ? "toggle operazioni spento"
          : !call.allowedSpeakers.length
            ? "nessun nome autorizzato configurato"
            : `speaker "${asker.name}" non autorizzato`;
        this.log({ type: "voice", agentId: agent.id, channelId: call.channelId, text: `Meet: operazione bloccata (${why}): ${reply.task.slice(0, 160)}` });
      } else {
        this.startWork(call, agent, asker, reply.task, reply.for);
        if (!text && !streamSession) text = this.language(agent) === "en" ? "On it." : "Ci lavoro.";
      }
    }
    const member = call.members.get(agent.id);
    const exitCall = async () => {
      if (call.platform === "meet" && call.onLeaveRequest) return void await call.onLeaveRequest();
      await this.leave(agent);
    };
    if (streamSession) {
      const finalText = text || streamer.emittedText;
      await streamSession.finish({ finalText, thoughtMs, leaving });
      if (leaving && call.members.get(agent.id) === member) await exitCall();
      return;
    }
    if (!text) {
      if (!resuming && call.cut?.agentId === agent.id) call.cut = null;
      if (leaving && member) return void await exitCall();
      this.log({ type: "voice", agentId: agent.id, channelId: call.channelId, text: `${agent.name} non risponde (PASS, pensato in ${((Date.now() - started) / 1000).toFixed(1)} s)` });
      return;
    }
    if (!member || !this.calls.has(call.channelId)) return;
    await this.speak(call, member, text, thoughtMs || (Date.now() - started), ahead, { leaving, resumed: hadCut, isResume: Boolean(resuming) });
    // Asked by a person to leave: it says goodbye, then goes.
    if (leaving && call.members.get(agent.id) === member) await exitCall();
  }


  /** The job goes to the agent's written conversation as the person's own request: their permissions, the agent's tools. */
  startWork(call, agent, asker, task, workerName = "") {
    const member = call.members.get(agent.id);
    if (!member) return;
    const isMeetCall = call.platform === "meet";
    const ownerLive = Boolean(call.workAuthor?.isOwner);
    const wanted = isMeetCall && !ownerLive ? "" : fold(workerName).trim();
    const worker = (wanted && (this.store.agents?.() || []).find((entry) => entry.enabled !== false && fold(entry.name) === wanted)) || agent;
    const key = workKey(task);
    // The same job is opened once per call, whoever took it first: a colleague does not take it again.
    const again = call.works.find((entry) => sameWork(entry.key, key) && Date.now() - entry.at < WORK_DEDUPE_MS);
    if (again) {
      const holder = again.agentId === worker.id ? `${worker.name} ha già questo lavoro` : `${again.agentName} ha già questo lavoro`;
      this.log({ type: "voice", agentId: worker.id, channelId: call.channelId, text: `${holder}, aperto ${Math.round((Date.now() - again.at) / 1000)} s fa: non lo riapro (${task.slice(0, 200)})` });
      return;
    }
    const workId = `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const work = {
      id: workId, key, agentId: worker.id, agentName: worker.name, delegatorId: agent.id, delegatorName: agent.name,
      by: asker.name, byId: asker.userId, task, said: asker.text, at: Date.now(), channelId: member.origin || call.channelId,
      status: "running", summary: "", completedAt: 0, announced: false,
    };
    call.works.push(work);
    if (call.works.length > 20) call.works.shift();
    const isMeet = call.platform === "meet";
    call.pendingWorks?.add(workId);
    this.syncVisualState(call);
    const who = worker === agent ? `${agent.name} prende` : `${agent.name} passa a ${worker.name}`;
    this.log({ type: "voice", agentId: worker.id, channelId: call.channelId, text: `${who} un lavoro dalla chiamata per ${asker.name}: ${task.slice(0, 300)}` });
    Promise.resolve()
      .then(() => this.dispatch({
        agent: worker, from: agent, fromAgentId: agent.id, channelId: work.channelId, fromOrigin: Boolean(member.origin),
        speakerId: isMeet ? (ownerLive ? (call.workAuthor?.userId || asker.userId) : asker.userId) : asker.userId,
        speakerName: asker.name, said: asker.text, task, callName: call.name, callChannelId: call.channelId,
        platform: call.platform, announce: true, workId, ownerAuthorized: isMeet ? ownerLive : undefined,
      }))
      .catch((error) => {
        work.status = "failed";
        work.summary = String(error?.message || "errore avvio lavoro").slice(0, 200);
        work.completedAt = this.now();
        call.pendingWorks?.delete(workId);
        this.syncVisualState(call);
        this.log({ type: "error", agentId: agent.id, channelId: call.channelId, text: `voice: work not started (${error.message})` });
        if (this.calls.has(call.channelId)) {
          this.workCompleted({
            callChannelId: call.channelId, agentId: worker.id, fromAgentId: agent.id, workId, task,
            status: "failed", summary: error?.message || "",
          }).catch(() => {});
        }
      });
  }

  /** Who makes the agents' voice: local gateway when active, else Soniox when connected, else Fish. */
  get speechProvider() {
    if (this.localActive) return "local";
    return this.voice?.enabled ? "soniox" : "fish";
  }

  async voiceOf(agent, provider = this.speechProvider) {
    const agents = this.store?.agents?.() || [];
    if (provider === "local") {
      const catalog = await this.localVoice.voices().catch(() => []);
      return localVoiceFor(agent, agents, catalog, this.language(agent));
    }
    if (provider === "fish") return agentVoice(agent, agents);
    const catalog = await this.voice.voices().catch(() => []);
    return sonioxVoiceFor(agent, agents, catalog, this.language(agent));
  }

  /** Ensure a persistent Soniox WebSocket pool is warm for the lifetime of a live call. */
  ensureTtsPool(call) {
    if (!call || this.speechProvider !== "soniox") return null;
    if (typeof this.voice?.openTtsPool !== "function") return null;
    if (!call.sonioxPool || call.sonioxPool.closed) {
      try {
        call.sonioxPool = this.voice.openTtsPool();
      } catch {
        return null;
      }
    }
    call.sonioxPool.warm?.();
    return call.sonioxPool;
  }

  /** Keep the persistent Soniox transport warm while the LLM thinks (never opens a billable TTS stream early). */
  prewarmSpeech(call) {
    if (!call || this.speechProvider !== "soniox") return;
    this.ensureTtsPool(call);
  }

  /** A speech stream in the agent's voice, on local voice, Soniox (pooled in calls), or Fish. */
  openSpeech(agent, voice, { language = "", latency = "normal", provider = this.speechProvider, call = null } = {}) {
    const tongue = language || this.language(agent);
    const speed = this.speechSpeed(agent, provider);
    if (provider === "local") return this.localVoice.openTts({ voice, language: tongue, speed });
    if (provider === "soniox") {
      if (call) {
        const pool = this.ensureTtsPool(call);
        if (pool) return pool.openStream({ voice, language: tongue, speed });
      }
      return this.voice.openTts({ voice, language: tongue, speed });
    }
    return this.fish.openTts({ voice, language: tongue, latency, speed });
  }

  /** Voice messages speak with the call's voice when Local Voice or Fish is connected. */
  get speaks() {
    if (!this.localActive && !this.fish?.enabled) this.refreshKey?.();
    return Boolean(this.localActive || this.fish?.enabled);
  }

  /** Voice messages are heard by Local Voice when active (with optional cloud fallback), else Fish. */
  async transcribe(bytes, options) {
    if (this.localActive) {
      try {
        return await this.localVoice.transcribe(bytes, options);
      } catch (error) {
        if (!this.localVoice.fallback) throw error;
        if (this.fish?.enabled) return this.fish.transcribe(bytes, options);
        if (this.voice?.enabled) return this.voice.transcribe(bytes, options);
        throw error;
      }
    }
    return this.fish.transcribe(bytes, options);
  }

  /** A voice message said as the agent says it in a call: 24 kHz mono PCM. */
  async speech(agent, text, language = "") {
    const run = async (provider) => {
      const voice = await this.voiceOf(agent, provider);
      const label = provider === "local" ? "Voce locale" : provider === "soniox" ? "Soniox" : "Fish";
      const tts = this.openSpeech(agent, voice, { language, latency: "normal", provider });
      const chunks = [];
      const louder = provider === "fish" ? voiceGain(voice) : (pcm) => pcm;
      tts.on("audio", (pcm) => chunks.push(louder(pcm)));
      try {
        await tts.ready;
        tts.sendText(text);
        tts.flush();
        await tts.end();
      } catch (error) {
        tts.abort?.();
        throw new Error(`${label}: ${error.status || error.code || error.message}`);
      }
      const pcm = Buffer.concat(chunks);
      if (pcm.length < 480) throw new Error(`${label}: no audio`);
      return pcm;
    };
    const primary = this.speechProvider;
    try {
      return await run(primary);
    } catch (error) {
      if (primary !== "local" || !this.localVoice?.fallback) throw error;
      const fallbackProvider = this.voice?.enabled ? "soniox" : this.fish?.enabled ? "fish" : "";
      if (!fallbackProvider) throw error;
      return run(fallbackProvider);
    }
  }

  /** How fast the voice speaks: the agent's own, else the space's, else the measured default. */
  speechSpeed(agent, provider = this.speechProvider) {
    const fallback = provider === "local" ? 1 : provider === "soniox" ? SONIOX_SPEECH_SPEED : SPEECH_SPEED;
    const wanted = Number(agent?.voiceSpeed ?? this.store?.settings?.voiceSpeed ?? fallback);
    return Number.isFinite(wanted) && wanted >= 0.5 && wanted <= 2 ? wanted : fallback;
  }

  /**
   * Incremental streaming speech session: pipes text chunks into a warm Soniox/Fish TTS stream
   * while the LLM is still generating, so audio starts playing on the first clause.
   */
  beginSpeakStream(call, member, { aheadMs = null, resumed = false, isResume = false } = {}) {
    this.stopSpeaking(call);
    const { agent, link } = member;
    if (!isResume && call.cut?.agentId === agent.id) call.cut = null;
    const provider = this.speechProvider;
    const speed = this.speechSpeed(agent, provider);
    const tts = this.openSpeech(agent, member.voice, { latency: "balanced", provider, call });
    const started = Date.now();
    const speech = link.speak();
    const speaking = { agentId: agent.id, name: agent.name, tts, speech, text: "", startedAt: started, firstAudioAt: 0, audioBytes: 0, speed, resumed: Boolean(isResume) };
    call.speaking = speaking;
    this.setAgentSpeaking(call, true);
    this.syncVisualState(call);
    let firstAudio = 0;
    const louder = provider === "fish" ? voiceGain(member.voice) : (pcm) => pcm;
    tts.on("audio", (pcm) => {
      if (!firstAudio) {
        firstAudio = Date.now() - started;
        speaking.firstAudioAt = this.now();
      }
      speaking.audioBytes += pcm.length;
      if (call.speaking === speaking) speech.write(louder(pcm));
    });
    let chunkCount = 0;
    let streamFailed = null;
    let writeChain = Promise.resolve(tts.ready).catch((err) => { streamFailed = err; });
    return {
      push: (chunk) => {
        if (!chunk || call.speaking !== speaking) return;
        const piece = chunkCount > 0 ? ` ${chunk}` : chunk;
        chunkCount += 1;
        speaking.text = speaking.text ? `${speaking.text} ${chunk}` : chunk;
        writeChain = writeChain.then(() => {
          if (streamFailed || call.speaking !== speaking) return;
          tts.sendText(piece);
          if (provider === "fish") tts.flush();
        }).catch((err) => { streamFailed = err; });
      },
      abort: () => {
        if (call.speaking === speaking) this.stopSpeaking(call);
        else {
          try { tts.abort?.(); } catch {}
          try { speech.stop?.(); } catch {}
        }
      },
      finish: async ({ finalText = "", thoughtMs = 0, leaving = false } = {}) => {
        const text = finalText || speaking.text;
        if (text) speaking.text = text;
        try {
          await writeChain;
          if (streamFailed) throw streamFailed;
          if (call.speaking !== speaking) return;
          if (provider === "fish") tts.flush();
          await tts.end();
          speech.end();
          const how = await speech.done;
          if (call.speaking !== speaking) return;
          call.speaking = null;
          this.setAgentSpeaking(call, false);
          this.syncVisualState(call);
          if (how === "played") {
            if (call.cut?.agentId === agent.id) call.cut = null;
            if (call.recentSpoken?.agentId === agent.id) call.recentSpoken = null;
          }
          this.log({ type: "voice", agentId: agent.id, channelId: call.channelId, text: `${agent.name} ha parlato (pensato in ${(thoughtMs / 1000).toFixed(1)} s${aheadMs !== null ? `, iniziato ${(aheadMs / 1000).toFixed(1)} s prima della fine del turno` : ""}${resumed ? ", dopo un'interruzione" : ""}, prima voce dopo ${(firstAudio / 1000).toFixed(1)} s, stream, ${how})` });
          if (how === "played") {
            try { call.onSpoken?.({ at: Date.now(), agentId: agent.id, name: agent.name, text }); } catch {}
            this.turn(call, { userId: member.userId, name: agent.name, text, agent, ...(leaving ? { leaving: true } : {}) });
          }
          if (call.announcements.length) this.drainAnnouncements(call);
        } catch (error) {
          if (call.speaking === speaking) {
            call.speaking = null;
            speaking.speech?.stop();
            this.setAgentSpeaking(call, false);
            this.syncVisualState(call);
          }
          if (error?.code !== "aborted") throw new Error(`${agent.name} could not speak: ${error?.status || error?.code || error?.message}`);
        }
      },
    };
  }

  async speak(call, member, text, thoughtMs = 0, aheadMs = null, { leaving = false, resumed = false, isResume = false, announcement = false, workId = "" } = {}) {
    this.stopSpeaking(call);
    const { agent, link } = member;
    if (!isResume && call.cut?.agentId === agent.id) call.cut = null;
    const speed = this.speechSpeed(agent);
    const tts = this.openSpeech(agent, member.voice, { latency: "balanced", call });
    const started = Date.now();
    const speaking = { agentId: agent.id, name: agent.name, tts, speech: null, text, startedAt: started, firstAudioAt: 0, audioBytes: 0, speed, resumed: Boolean(isResume) };
    call.speaking = speaking;
    this.setAgentSpeaking(call, true);
    this.syncVisualState(call);
    let firstAudio = 0;
    try {
      const speech = link.speak();
      speaking.speech = speech;
      const louder = voiceGain(member.voice);
      tts.on("audio", (pcm) => {
        if (!firstAudio) {
          firstAudio = Date.now() - started;
          speaking.firstAudioAt = this.now();
        }
        speaking.audioBytes += pcm.length;
        if (call.speaking === speaking) speech.write(louder(pcm));
      });
      await tts.ready;
      tts.sendText(text);
      tts.flush();
      await tts.end();
      speech.end();
      const how = await speech.done;
      if (call.speaking !== speaking) return;
      call.speaking = null;
      this.setAgentSpeaking(call, false);
      this.syncVisualState(call);
      if (how === "played") {
        if (call.cut?.agentId === agent.id) call.cut = null;
        if (call.recentSpoken?.agentId === agent.id) call.recentSpoken = null;
      }
      this.log({ type: "voice", agentId: agent.id, channelId: call.channelId, text: `${agent.name} ha parlato (pensato in ${(thoughtMs / 1000).toFixed(1)} s${aheadMs !== null ? `, iniziato ${(aheadMs / 1000).toFixed(1)} s prima della fine del turno` : ""}${resumed ? ", dopo un'interruzione" : ""}, prima voce dopo ${(firstAudio / 1000).toFixed(1)} s, ${how})` });
      if (how === "played") {
        try { call.onSpoken?.({ at: Date.now(), agentId: agent.id, name: agent.name, text }); } catch {}
        if (!announcement) this.turn(call, { userId: member.userId, name: agent.name, text, agent, ...(leaving ? { leaving: true } : {}) });
        else {
          const entry = { userId: member.userId, name: agent.name, text, agent, at: Date.now(), announcement: true };
          call.history.push(entry);
          if (call.history.length > HISTORY) call.history.splice(0, call.history.length - HISTORY);
          if (workId) {
            const doneWork = this.findWork(call, { workId });
            if (doneWork) doneWork.announced = true;
          }
          this.record(call, entry);
          for (const speaker of call.speakers.values()) {
            if (speaker.ready && speaker.open) try { speaker.stt.addContext([{ role: "assistant", text: text.slice(0, 2000) }]); } catch {}
          }
        }
      }
      if (!announcement && call.announcements.length) this.drainAnnouncements(call);
    } catch (error) {
      if (call.speaking === speaking) {
        call.speaking = null;
        speaking.speech?.stop();
        this.setAgentSpeaking(call, false);
        this.syncVisualState(call);
      }
      if (error.code !== "aborted") throw new Error(`${agent.name} could not speak: ${error.status || error.code || error.message}`);
    }
  }

  /** Last inbound audio and speaking signal from a person, per agent that received it. */
  markSignal(call, member, userId, kind) {
    const at = this.now();
    if (kind === "audio") call.linkAudioAt.set(member.agent.id, at);
    if (this.isOwnAgent(call, userId)) return;
    const map = kind === "speaking" ? call.speakingAt : call.inbound;
    const entry = map.get(userId) || { by: new Map() };
    entry.by.set(member.agent.id, at);
    map.set(userId, entry);
  }

  /**
   * One line when a person is still in the channel and the ear stops hearing their voice,
   * and one when it returns. The gap counts the voice the ear decoded, not the packets it got:
   * a silent microphone keeps sending packets, and a mute, a dead pipe or an ear that no longer
   * hears while another agent does are told apart by the details on the line.
   */
  noteListening(call, now) {
    const ear = this.ear(call);
    if (!ear) return;
    const present = new Set(this.people(call).map((person) => person.userId));
    for (const userId of [...call.listenStall.keys()]) if (!present.has(userId)) call.listenStall.delete(userId);
    for (const person of this.people(call)) {
      const voiceAt = ear.voiced?.get(person.userId)?.last || 0;
      const quietFor = now - (voiceAt || call.startedAt);
      const stall = call.listenStall.get(person.userId);
      if (quietFor >= this.listenGapMs) {
        if (stall) continue;
        call.listenStall.set(person.userId, { since: voiceAt || call.startedAt });
        const text = this.listenText("fermo", call, person, quietFor, ear, now);
        this.log({ type: "voice", channelId: call.channelId, text });
        console.log(text);
      } else if (stall) {
        call.listenStall.delete(person.userId);
        const text = this.listenText("ripreso", call, person, now - stall.since, ear, now);
        this.log({ type: "voice", channelId: call.channelId, text });
        console.log(text);
      }
    }
  }

  listenText(kind, call, person, ms, ear, now) {
    const health = typeof ear.link.listenHealth === "function" ? ear.link.listenHealth() : {};
    const seconds = Math.max(0, Math.round(ms / 1000));
    const ping = (value) => (Number.isFinite(value) ? `${value} ms` : "assente");
    const flags = [
      `ear ${ear.agent.name}`,
      `connessione ${health.status || "sconosciuta"}`,
      `ping ws ${ping(health.ws)}`,
      `ping udp ${ping(health.udp)}`,
      `mute ${person.selfMute || person.mute ? "sì" : "no"}`,
      `sordità ${person.selfDeaf || person.deaf ? "sì" : "no"}`,
      `scartati ${health.drops || 0}`,
    ];
    const anyAt = call.linkAudioAt.get(ear.agent.id) || 0;
    flags.push(anyAt ? `ultimo pacchetto ${Math.max(0, Math.round((now - anyAt) / 1000))} s fa` : "nessun pacchetto in ingresso");
    const voiceAt = ear.voiced?.get(person.userId)?.last || 0;
    flags.push(voiceAt ? `ultima voce ${Math.max(0, Math.round((now - voiceAt) / 1000))} s fa` : "nessuna voce");
    const speaking = call.speakingAt.get(person.userId)?.by.get(ear.agent.id) || 0;
    const earAudio = call.inbound.get(person.userId)?.by.get(ear.agent.id) || 0;
    if (speaking > earAudio + 1000) flags.push("segnale di parola senza pacchetti");
    for (const member of call.members.values()) {
      if (member.agent.id === ear.agent.id) continue;
      const heardAt = call.inbound.get(person.userId)?.by.get(member.agent.id) || 0;
      if (heardAt > earAudio + 1000) flags.push(`${member.agent.name} riceve audio`);
      const status = typeof member.link.listenHealth === "function" ? member.link.listenHealth().status : "";
      if (status && status !== (health.status || "sconosciuta")) flags.push(`${member.agent.name} ${status}`);
    }
    const who = person.name || person.userId;
    const detail = flags.join(", ");
    if (kind === "fermo") return `ascolto fermo: ${who} nel canale «${call.name}» da ${seconds} s senza audio (${detail})`;
    return `ascolto ripreso: ${who} nel canale «${call.name}» dopo ${seconds} s (${detail})`;
  }

  /** Speakers gone quiet for long are closed; a call with no person left for a while ends. */
  sweep() {
    const now = this.now();
    for (const call of [...this.calls.values()]) {
      for (const speaker of [...call.speakers.values()]) {
        if (now - speaker.lastAt <= IDLE_SPEAKER_MS || speaker.inTurn) continue;
        this.closeSpeaker(call, speaker);
        this.log({ type: "voice", channelId: call.channelId, text: `chiudo l'ascolto di ${speaker.name}: nessun audio da ${Math.round((now - speaker.lastAt) / 1000)} s` });
      }
      this.checkDave(call, now);
      if (this.people(call).length) call.lastHumanAt = Math.max(call.lastHumanAt, now - 1);
      else if (now - call.lastHumanAt > EMPTY_CALL_MS) {
        for (const member of [...call.members.values()]) this.leave(member.agent).catch(() => {});
      }
      this.noteListening(call, now);
    }
  }

  stop() {
    clearInterval(this.sweeper);
    for (const call of [...this.calls.values()]) for (const member of [...call.members.values()]) this.leave(member.agent).catch(() => {});
  }
}
