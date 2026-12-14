import { AsyncLocalStorage } from "node:async_hooks";
import de from "./prompt-lang/de.js";
import en from "./prompt-lang/en.js";
import es from "./prompt-lang/es.js";
import it from "./prompt-lang/it.js";

/**
 * The language an agent's instructions are written in. Cora's prompts are written in Italian (L``)
 * or, for the demo's company cards, in English (LE``); every other language reads them from
 * src/prompt-lang/<lang>.js, keyed by the source text with {0}, {1}… where the values go.
 * The language follows the agent's turn through async calls: withPromptLanguage(lang, fn).
 */
export const PROMPT_LANGUAGES = ["it", "en", "es", "de"];
const DICTIONARIES = { it, en, es, de };
const current = new AsyncLocalStorage();
const missing = new Set();

export const promptLanguageOf = (value) => {
  const code = String(value || "").slice(0, 2).toLowerCase();
  return PROMPT_LANGUAGES.includes(code) ? code : "";
};

// «a» and «in» are on no list: Italian uses them as much as English and German, so they tell nothing apart.
const WORDS = {
  it: "il lo la le gli un una uno di del della dei delle e è con per su nel nella nei sul sulla che non ora più tutti tutte tutto aggiornato aggiornata aggiornati versione prezzo pagina sito link acquisto pulsanti pulsante ecco qui file nuovo nuova questo questa questi queste perché perche quando chi puoi posso possiamo sono siamo hanno anche già grazie ciao controlla dimmi scrivi risposta bozza".split(" "),
  en: "the an of and is are with for on to now all every updated update version price page site link buy button buttons here file new your this that you can we would should what which why how did does have there they about but just please thanks if my".split(" "),
  es: "el la los las un una de del y es con para en ahora todo todos todas actualizado actualizada versión precio página sitio enlace compra botones botón aquí archivo nuevo nueva".split(" "),
  de: "der die das ein eine und ist mit für auf im jetzt alle aktualisiert aktualisierte version preis seite link kauf kaufen schaltfläche hier datei neu neue ich du wir nicht bitte danke auch noch schon habe kann kannst uns".split(" "),
};

/**
 * Strips quoted passages, code blocks, inline code and transport wrappers (Discord/Telegram
 * reply prefixes, embeds, attachments) so language detection reads only the speaker's own prose.
 */
export function stripQuoted(text) {
  const unwrapped = String(text || "")
    .replace(/^\(in risposta a [^\n:]{1,120}: "[\s\S]{0,160}?"\)\s*/i, " ")
    .replace(/\[(?:allegato|embed|sticker):[^\]]*\]/gi, " ");
  const kept = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of unwrapped.split(/\r?\n/)) {
    const open = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
    if (fenceChar) {
      if (new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`).test(line)) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (open) {
      const seq = open[1];
      const rest = open[2] || "";
      const singleLineInline = seq[0] === "`" ? rest.includes("`") : rest.includes(seq);
      if (!singleLineInline) {
        fenceChar = seq[0];
        fenceLen = seq.length;
        continue;
      }
    }
    if (/^[ \t]*>>>(?:[ \t]|$)/.test(line)) break;
    if (/^[ \t]*>/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n")
    .replace(/(?<!`)(`+)(?!`)([^\n]*?)(?<!`)\1(?!`)/g, " ")
    .replace(/«[^»]*»/g, " ")
    .replace(/“[^”]*”/g, " ")
    .replace(/(?<![\p{L}\p{N}])"(?:[^"\n]|\n(?!\n))+"(?![\p{L}\p{N}])/gu, " ");
}

const scoreLanguage = (text) => {
  const tokens = String(text || "").toLowerCase().replace(/\bhttps?:\/\/\S+/g, " ").match(/[\p{L}\p{N}_]+/gu) || [];
  const words = tokens.filter((token) => !/[\p{N}_]/u.test(token));
  const score = Object.fromEntries(PROMPT_LANGUAGES.map((lang) => [lang, words.filter((word) => WORDS[lang].includes(word)).length]));
  const [first, second] = Object.entries(score).sort((a, b) => b[1] - a[1]);
  return first[1] >= 2 && first[1] >= 2 * second[1] ? first[0] : "";
};

const splitProse = (prose) => {
  const trimmed = prose.trim();
  if (!trimmed) return null;
  const paragraphs = trimmed.split(/\r?\n[ \t]*\r?\n+/).map((part) => part.trim()).filter(Boolean);
  if (paragraphs.length >= 2) return { opening: paragraphs[0], rest: paragraphs.slice(1).join("\n\n"), paragraphs };
  const nl = trimmed.indexOf("\n");
  if (nl > 0) {
    const firstLine = trimmed.slice(0, nl).trim();
    const rest = trimmed.slice(nl + 1).trim();
    if (firstLine.endsWith(":") && rest) return { opening: firstLine, rest, paragraphs: [firstLine, rest] };
  }
  return { opening: trimmed, rest: "", paragraphs: [trimmed] };
};

/** The language a text is written in, among Cora's four, or "" when its words do not say it clearly. Links, ids, hashes, versions, quotes and code blocks are ignored. */
export const textLanguage = (text) => {
  const prose = stripQuoted(text);
  const split = splitProse(prose);
  if (!split) return "";
  if (split.rest) {
    const openLang = scoreLanguage(split.opening);
    const restLang = scoreLanguage(split.rest);
    if (openLang && restLang && openLang !== restLang) return openLang;
  }
  return scoreLanguage(prose);
};

export const hasLanguageParagraph = (text, lang) => {
  if (!lang) return false;
  const split = splitProse(stripQuoted(text));
  return Boolean(split && split.paragraphs.length >= 2 && split.paragraphs.some((part) => scoreLanguage(part) === lang));
};

const REQUESTED_LANG_PATTERNS = [
  ["en", /\b(?:in|into|to|en|auf)\s+(?:inglese|english|ingl[eé]s|englisch)\b/i],
  ["it", /\b(?:in|into|to|en|auf)\s+(?:italiano|italian|italienisch)\b/i],
  ["es", /\b(?:in|into|to|en|auf)\s+(?:spagnolo|spanish|espa[nñ]ol|spanisch)\b/i],
  ["de", /\b(?:in|into|to|en|auf)\s+(?:tedesco|german|alem[aá]n|deutsch)\b/i],
];
const LANGUAGE_WRITE_CUE = /\b(?:traduci\w*|tradurr\w*|traduzion\w*|translat\w*|traduc\w*|übersetz\w*|scrivi\w*|scriver\w*|scrivigl\w*|write|prepara\w*|rispondi\w*|rispond\w*|reply|respond|answer|responde\w*|antworte\w*|parla\w*|speak|talk)\b/i;
const LANGUAGE_DRAFT_NOUN = /\b(?:bozz[ae]|draft\w*)\b/i;
const LANGUAGE_INSPECT_CUE = /\b(?:guarda|vedi|leggi|controlla|verifica|analizza|check|read|look|review|inspect)\b/i;
const LANGUAGE_NEGATE_OR_COMPLAINT = /\b(?:non|not|no|don't|do not|never|mai|nicht|senza|without|perch[eé]|why|por\s+qu[eé]|warum|hai\s+(?:risposto|scritto|parlato)|ha\s+(?:risposto|scritto|parlato)|replied|answered|wrote)\b/i;

/** Returns the target language explicitly requested by a message (e.g. "prepara una risposta in inglese"), ignoring negations, complaints and read-only references. */
export function requestedLanguage(text) {
  const prose = stripQuoted(text);
  for (const clause of prose.split(/[.!?\n;,]+/)) {
    const part = clause.trim();
    if (!part || LANGUAGE_NEGATE_OR_COMPLAINT.test(part)) continue;
    const isRequest = LANGUAGE_WRITE_CUE.test(part) || (LANGUAGE_DRAFT_NOUN.test(part) && !LANGUAGE_INSPECT_CUE.test(part));
    if (!isRequest) continue;
    for (const [lang, pattern] of REQUESTED_LANG_PATTERNS) {
      if (pattern.test(part)) return lang;
    }
  }
  return "";
}

export const withPromptLanguage = (lang, fn) => current.run(promptLanguageOf(lang) || "it", fn);
export const promptLanguage = () => current.getStore() || "it";

/** The key of a template: its fixed parts, with {n} where the n-th value goes. */
export const templateKey = (strings) => strings.reduce((key, part, i) => (i ? `${key}{${i - 1}}${part}` : part), "");
const fill = (template, values) => template.replace(/\{(\d+)\}/g, (match, i) => (Number(i) < values.length ? String(values[Number(i)]) : match));
const keys = new WeakMap();

function render(source, strings, values) {
  const lang = promptLanguage();
  if (lang === source) return strings.reduce((text, part, i) => (i ? text + String(values[i - 1]) + part : part), "");
  let key = keys.get(strings);
  if (key === undefined) { key = templateKey(strings); keys.set(strings, key); }
  const translated = DICTIONARIES[lang]?.[key];
  if (translated == null) {
    missing.add(`${lang}\u0000${key}`);
    return strings.reduce((text, part, i) => (i ? text + String(values[i - 1]) + part : part), "");
  }
  return fill(translated, values);
}

/** An Italian prompt text, in the language of the current agent turn. */
export const L = (strings, ...values) => render("it", strings, values);
/** An English prompt text (the demo's company cards), in the language of the current agent turn. */
export const LE = (strings, ...values) => render("en", strings, values);

function plain(sourceLang, text, values) {
  const lang = promptLanguage();
  const source = String(text ?? "");
  if (lang === sourceLang) return fill(source, values);
  const translated = DICTIONARIES[lang]?.[source];
  if (translated == null) { missing.add(`${lang}\u0000${source}`); return fill(source, values); }
  return fill(translated, values);
}

/** A plain Italian text with {n} placeholders (tables, shared modules), translated and filled. */
export const tf = (text, ...values) => plain("it", text, values);
/** A plain English text with {n} placeholders (the demo's archetypes), translated and filled. */
export const te = (text, ...values) => plain("en", text, values);

/** The prompts asked for in a language that has no text for them yet (tests). */
export const missingPrompts = () => [...missing].map((item) => { const [lang, key] = item.split("\u0000"); return { lang, key }; });
export const clearMissingPrompts = () => missing.clear();

/** The locale dates and times are written in, for the current agent turn. */
export const promptLocale = () => ({ it: "it-IT", en: "en-GB", es: "es-ES", de: "de-DE" })[promptLanguage()];
