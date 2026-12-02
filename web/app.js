import { encryptedPasskeySettings } from "./encrypted-passkeys.js";
import { forgetUserPasswords } from "./encrypted-memory.js";
import { encryptedSetting, encryptedSetup, encryptedFolderPanel } from "./encrypted-space.js";
import { EN } from "./i18n.js";
import { CHARACTER_DEFAULT, CHARACTER_TRAITS, characterSheet, characterStyle, characterType, shouldWriteCharacter } from "./character.js";

// The build this page runs: the server serves the panel under /assets/v/<build>/ and reports its current one in the state.
const BUILD = (() => {
  try { return /^\/assets\/v\/([0-9a-f]+)\//.exec(document.querySelector('script[src*="/assets/v/"]')?.getAttribute("src") || "")?.[1] || ""; } catch { return ""; }
})();
const panelAsset = name => BUILD ? `/assets/v/${BUILD}/${name}` : `/assets/${name}`;
const panelWorker = BUILD ? `/sw.js?build=${BUILD}` : "/sw.js";
const LANGS = { it: "Italiano", en: "English" };
const LANG = (() => {
  let saved = "";
  try { saved = localStorage.getItem("cora.lang") || ""; } catch {}
  if (LANGS[saved]) return saved;
  return /^it\b/i.test(navigator.language || "") ? "it" : "en";
})();
const LOCALE = LANG === "it" ? "it-IT" : "en-GB";

/** The UI is written in Italian; in English every fixed text goes through the dictionary. */
function tr(text, vars) {
  let out = LANG === "en" && typeof text === "string" ? EN[text] ?? text : text;
  if (vars) out = String(out).replace(/\{(\w+)\}/g, (_, name) => vars[name] ?? "");
  return out;
}

/** Text that is never translated: names, messages, memories, anything people or agents wrote. */
function raw(text) {
  return document.createTextNode(String(text ?? ""));
}

function setLanguage(lang) {
  try { localStorage.setItem("cora.lang", lang); } catch {}
  location.reload();
}

const PROVIDERS = {
  claude: "Claude (abbonamento)",
  codex: "ChatGPT (abbonamento)",
  grok: "Grok (abbonamento)",
  muse: "Meta Muse (abbonamento)",
  gemini: "Gemini (abbonamento)",
  kimi: "Kimi (abbonamento)",
  qwen: "Qwen (abbonamento)",
  mistral: "Mistral (abbonamento o chiave)",
  ollama: "Ollama Cloud",
  orcarouter: "OrcaRouter",
  hermes: "Hermes Agent",
  deepseek: "DeepSeek Harness",
  pi: "Pi",
};
// Who runs the loop is one choice; which model thinks is another. Cora's own harness
// drives Ollama and the routers; Claude Code, Codex, Grok Build, Muse Code, Kimi Code, Qwen Code, Hermes and DeepSeek Harness drive themselves.
const HARNESSES = {
  cora: { label: "Harness di Cora", hint: "Cora guida il modello e gli passa gli strumenti.", providers: ["ollama", "orcarouter"] },
  claude: { label: "Claude Code", hint: "Claude guida sé stesso con l'account scelto qui sotto.", providers: ["claude"] },
  codex: { label: "Codex", hint: "Codex guida sé stesso con l'account scelto qui sotto.", providers: ["codex"] },
  grok: { label: "Grok Build", hint: "Grok guida sé stesso con l'account scelto qui sotto.", providers: ["grok"] },
  muse: { label: "Muse Code", hint: "Muse guida sé stesso con l'account Meta scelto qui sotto.", providers: ["muse"] },
  gemini: { label: "Antigravity CLI", hint: "Gemini usa l'abbonamento Google AI dell'account scelto qui sotto.", providers: ["gemini"] },
  kimi: { label: "Kimi Code", hint: "Kimi Code guida sé stesso con l'abbonamento Kimi scelto qui sotto.", providers: ["kimi"] },
  qwen: { label: "Qwen Code", hint: "Qwen Code guida sé stesso con l'abbonamento Qwen scelto qui sotto.", providers: ["qwen"] },
  mistral: { label: "Mistral Vibe", hint: "Mistral Vibe guida sé stesso con l'account Mistral scelto qui sotto, collegato con l'accesso Mistral o con una chiave API.", providers: ["mistral"] },
  pi: { label: "Pi", hint: "Pi guida sé stesso: su questa macchina, con una chiave DeepSeek o Ollama Cloud, o con un abbonamento Kimi, Claude o ChatGPT.", providers: ["pi"] },
  hermes: { label: "Hermes", hint: "Hermes guida sé stesso: su questa macchina, su Ollama Cloud, su DeepSeek, su MartLLM o con l'abbonamento Kimi.", providers: ["hermes"] },
  deepseek: { label: "DeepSeek Harness", hint: "dsh, l'harness di DeepSeek, guida sé stesso con la tua chiave DeepSeek o quella dello space.", providers: ["deepseek"] },
};
const harnessOf = (model) => {
  const provider = String(model || "").split("/")[0];
  return Object.keys(HARNESSES).find((key) => HARNESSES[key].providers.includes(provider)) || "cora";
};

/** The version this machine runs a harness at, as Cora last read it: empty when unknown. */
const harnessVersion = (key) => S.data?.harnesses?.find((item) => item.provider === key)?.version || "";
const harnessName = (key) => {
  const version = harnessVersion(key);
  return `${tr(HARNESSES[key]?.label || key)}${version ? ` ${version}` : ""}`;
};

/** What the server knows of a harness's program: its state, and whether the panel can install it. */
const harnessInfo = (key) => S.data?.harnesses?.find((item) => item.provider === HARNESSES[key]?.providers[0]) || null;
const harnessInstallable = (key) => Boolean(harnessInfo(key)?.installable) && S.data?.currentUser?.role === "owner";
const harnessInstalling = (key) => harnessInfo(key)?.state === "installing";

/** The server installs a missing harness; its progress comes back as harness-versions events. */
async function installHarness(key) {
  const provider = HARNESSES[key].providers[0];
  const info = harnessInfo(key);
  if (info) { info.state = "installing"; info.error = ""; }
  refreshHarnessViews();
  const accepted = await guard(api(`/api/harnesses/${provider}/install`, { method: "POST" }));
  if (accepted?.harnesses) S.data.harnesses = accepted.harnesses;
  else if (info) info.state = "missing";
  refreshHarnessViews();
}

function refreshHarnessViews() {
  refreshHarnessPane();
  for (const node of document.querySelectorAll(".brain")) node.refreshHarness?.();
}

/** The makers' own logos, served from the panel's assets (from @lobehub/icons and Simple Icons, the Slack mark from Slack). */
const BRAND_FILES = { soniox: "brand-soniox.png" };
/** Logos drawn in black: a dark theme shows them in white. */
const MONO_BRANDS = new Set(["grok", "hermes", "kimi", "ollama", "openai", "pi", "typesafe"]);
function brandLogo(name, cls = "") {
  return h("img", { class: `ico brand-logo${MONO_BRANDS.has(name) ? " mono" : ""}${cls ? ` ${cls}` : ""}`, src: panelAsset(BRAND_FILES[name] || `brand-${name}.svg`), alt: "", "aria-hidden": "true", draggable: "false" });
}

/** Each harness with its maker and the logo it ships with; Cora's own harness wears the planet. */
const HARNESS_MARKS = {
  cora: { maker: "Cora", planet: true },
  claude: { maker: "Anthropic", brand: "claudecode" },
  codex: { maker: "OpenAI", brand: "codex" },
  grok: { maker: "xAI", brand: "grok" },
  muse: { maker: "Meta", brand: "meta" },
  gemini: { maker: "Google", brand: "antigravity" },
  kimi: { maker: "Moonshot AI", brand: "kimi" },
  qwen: { maker: "Alibaba", brand: "qwen" },
  mistral: { maker: "Mistral AI", brand: "mistral" },
  pi: { maker: "Earendil", brand: "pi" },
  hermes: { maker: "Nous Research", brand: "hermes" },
  deepseek: { maker: "DeepSeek", brand: "deepseek" },
};

function harnessMark(key) {
  const mark = HARNESS_MARKS[key];
  const tile = h("span", { class: "harness-mark", "aria-hidden": "true" });
  if (mark?.planet) tile.append(h("img", { src: panelAsset("cora-mark.svg"), alt: "" }));
  else if (mark?.brand) tile.append(brandLogo(mark.brand));
  else tile.append(h("b", {}, String(HARNESSES[key]?.label || key || "?").slice(0, 1)));
  return tile;
}

/** The action next to a harness that is not here: install it, follow the install, or say it is missing. */
function harnessAction(key, { primary = false } = {}) {
  if (harnessInstalling(key)) return h("span", { class: "harness-installing", role: "status" }, h("span", { class: "subscription-spinner", "aria-hidden": "true" }), h("span", {}, tr("Installazione…")));
  if (harnessInstallable(key)) return btn(primary ? tr("Installa {harness}", { harness: tr(HARNESSES[key].label) }) : harnessInfo(key)?.error ? "Riprova" : "Installa", { icon: "download", cls: primary ? "primary" : "sm primary", onclick: () => installHarness(key) });
  // Cora's own harness has nothing to install: it waits for an Ollama or a router key.
  return tag(key === "cora" ? "da collegare" : "non installato");
}

const PROVIDER_GROUPS = {
  "ollama-local": "Ollama su questa macchina",
  ollama: "Ollama Cloud",
};
/** What Settings → Collegamenti lists, one line per thing that can be connected. */
const CONNECTIONS = [
  ["ollamaLocal", "Ollama su questa macchina"],
  ["ollamaCloud", "Ollama Cloud"],
  ["orcarouter", "OrcaRouter"],
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["grok", "Grok Build"],
  ["muse", "Muse Code"],
  ["gemini", "Antigravity CLI"],
  ["kimi", "Kimi Code"],
  ["qwen", "Qwen Code"],
  ["mistral", "Mistral Vibe"],
  ["hermes", "Hermes Agent"],
  ["pi", "Pi"],
  ["deepseek", "DeepSeek Harness"],
];
const PROVIDER_HINTS = {
  claude: "Claude Code non trovato su questa macchina",
  codex: "Codex non trovato su questa macchina",
  grok: "Grok Build non trovato su questa macchina",
  muse: "Muse Code non trovato su questa macchina",
  gemini: "Antigravity CLI non trovato su questa macchina",
  kimi: "Kimi Code non trovato su questa macchina",
  qwen: "Qwen Code non trovato su questa macchina",
  mistral: "Mistral Vibe non trovato su questa macchina",
  pi: "Pi non trovato su questa macchina",
  ollama: "questa macchina non è collegata a Ollama Cloud, e manca CORA_OLLAMA_API_KEY in hush",
  ollamaLocal: "nessun Ollama in ascolto su questa macchina",
  ollamaCloud: "questa macchina non è collegata a Ollama Cloud, e manca CORA_OLLAMA_API_KEY in hush",
  orcarouter: "manca CORA_ORCAROUTER_API_KEY in hush",
  hermes: "Hermes non trovato su questa macchina",
  deepseek: "serve dsh su questa macchina e una chiave DeepSeek, tua o dello space",
};
const PROVIDER_SHORT = { claude: "Claude", codex: "ChatGPT", grok: "Grok", muse: "Meta", gemini: "Gemini", kimi: "Kimi", qwen: "Qwen", mistral: "Mistral", pi: "Pi", ollama: "Ollama", orcarouter: "OrcaRouter", hermes: "Hermes", deepseek: "DeepSeek" };
/** Each subscription's mark, so two accounts are told apart at a glance. */
const SUBSCRIPTION_ICONS = { claude: "brand:claude", codex: "brand:openai", grok: "brand:grok", muse: "brand:meta", gemini: "brand:gemini", kimi: "brand:kimi", qwen: "brand:qwen", mistral: "brand:mistral", pi: "brand:pi", ollama: "brand:ollama", deepseek: "brand:deepseek", martllm: "grid" };
/** The account's name and the program that uses it, as Settings lists them. */
const SUBSCRIPTION_NAMES = { claude: "Claude", codex: "ChatGPT / Codex", grok: "Grok / Grok Build", muse: "Meta / Muse Code", gemini: "Gemini / Antigravity", kimi: "Kimi / Kimi Code", qwen: "Qwen / Qwen Code", mistral: "Mistral / Mistral Vibe", pi: "Pi" };
/** The services a Pi account signs in to itself, as the server names them. */
const PI_SERVICES = { anthropic: "Claude", "openai-codex": "ChatGPT" };
const PRESETS = [
  ["Ogni mattina 9:00", "0 9 * * *"],
  ["Ogni sera 21:00", "0 21 * * *"],
  ["Lun-ven 8:30", "30 8 * * 1-5"],
  ["Lunedì 10:00", "0 10 * * 1"],
  ["Ogni ora", "0 * * * *"],
  ["Ogni 15 minuti", "*/15 * * * *"],
];
const TABS = [
  ["impostazioni", "Impostazioni", "sliders"],
  ["cervello", "Cervello", "chip"],
  ["chat", "Chat", "chat"],
  ["email", "Email", "mail"],
  ["memoria", "Memoria", "book"],
  ["routine", "Routine e reminder", "clock"],
  ["skill", "Skill", "skill"],
  ["desktop", "Desktop", "monitor"],
  ["ragionamento", "Ragionamento", "bulb"],
  ["attivita", "Attività", "pulse"],
  ["embed", "Embed", "code"],
];
const SALOTTO = "web";
const TRACE_KIND = { chat: "conversazione", routine: "routine", reminder: "reminder", verification: "verifica", sleep: "sonno" };
const TRACE_STATUS = { running: ["in corso", "agent"], done: ["ha risposto", "ok"], pass: ["passa", ""], error: ["errore", "err"], interrupted: ["interrotto", "err"], stopped: ["fermato", ""] };
const TRANSPORTS = {
  discord: { label: "Discord", icon: "hash", brand: "brand:discord" },
  telegram: { label: "Telegram", icon: "send", brand: "brand:telegram" },
  slack: { label: "Slack", icon: "slack", brand: "brand:slack" },
};
const STATE_LABEL = {
  ready: "in onda", connecting: "si collega…", reconnecting: "si ricollega…", idle: "pronto", stopped: "spento",
  "missing-token": "senza token", error: "errore",
};

const ICONS = {
  skill: '<path d="M9.5 4.5a2.5 2.5 0 0 1 5 0V6h3A1.5 1.5 0 0 1 19 7.5v3h-1.5a2.5 2.5 0 0 0 0 5H19v3a1.5 1.5 0 0 1-1.5 1.5h-3v-1.5a2.5 2.5 0 0 0-5 0V20h-3A1.5 1.5 0 0 1 5 18.5v-3h1.5a2.5 2.5 0 0 0 0-5H5v-3A1.5 1.5 0 0 1 6.5 6h3z"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><path d="M12 14v3"/>',
  swap: '<path d="M4 7h16l-4-4M20 17H4l4 4"/>',
  branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10"/><path d="M18 9c0 4.5-4 6-11 8"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M4.5 9v9.5A1.5 1.5 0 0 0 6 20h12a1.5 1.5 0 0 0 1.5-1.5V9"/><path d="M10 13h4"/>',
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h3.8l2 2.5h7.2a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  commit: '<circle cx="12" cy="12" r="3.5"/><path d="M3 12h5.5M15.5 12H21"/>',
  download: '<path d="M12 4v11"/><path d="M7.5 10.5 12 15l4.5-4.5"/><path d="M4.5 19.5h15"/>',
  upload: '<path d="M12 16V5"/><path d="M7.5 9.5 12 5l4.5 4.5"/><path d="M4.5 19.5h15"/>',
  grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  chart: '<path d="M3.5 20.5h17"/><rect x="5" y="12" width="3.5" height="6" rx="1"/><rect x="10.2" y="7.5" width="3.5" height="10.5" rx="1"/><rect x="15.4" y="4" width="3.5" height="14" rx="1"/>',
  chat: '<path d="M21 11.5a8.5 8.5 0 0 1-12.4 7.6L3 21l1.9-5.3A8.5 8.5 0 1 1 21 11.5z"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14a6.5 6.5 0 0 1 3.5 6"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  bulb: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.2v.5h5V16c0-.9.4-1.7 1.1-2.2A6 6 0 0 0 12 3z"/>',
  book: '<path d="M2.5 4.5h6a3.5 3.5 0 0 1 3.5 3.5v12.5a2.5 2.5 0 0 0-2.5-2.5h-7z"/><path d="M21.5 4.5h-6A3.5 3.5 0 0 0 12 8v12.5a2.5 2.5 0 0 1 2.5-2.5h7z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
  phone: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>',
  monitor: '<rect x="2.5" y="3.5" width="19" height="13" rx="2"/><path d="M8 21h8M12 16.5V21"/>',
  pulse: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  sliders: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  logout: '<path d="M15 3.5h3.5a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H15M10 16.5l4.5-4.5L10 7.5M14.5 12H3.5"/>',
  send: '<path d="M21.5 2.5 10.5 13.5M21.5 2.5l-7 19-4-8-8-4z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  list: '<path d="M9 6h11.5M9 12h11.5M9 18h11.5"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>',
  grip: '<circle cx="9" cy="6" r="1.15" fill="currentColor" stroke="none"/><circle cx="15" cy="6" r="1.15" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.15" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.15" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.15" fill="currentColor" stroke="none"/><circle cx="15" cy="18" r="1.15" fill="currentColor" stroke="none"/>',
  graph: '<circle cx="6" cy="7" r="2.5"/><circle cx="17.5" cy="5.5" r="2"/><circle cx="16" cy="17" r="3"/><circle cx="5.5" cy="18" r="1.8"/><path d="M8.3 7.9 13.4 15M8.4 6.6l7.2-.9M17.2 7.5l-.8 6.5M7.3 17.6l5.7-.4"/>',
  trash: '<path d="M3.5 6h17M9 6V4h6v2M18.5 6l-.9 13.1a2 2 0 0 1-2 1.9H8.4a2 2 0 0 1-2-1.9L5.5 6"/>',
  edit: '<path d="M4 20h4L19.5 8.5a2.1 2.1 0 0 0-4-4L4 16z"/>',
  pin: '<path d="M12 16.5V22M8 3.5h8l-1 6 3.5 4.5v2h-13v-2L9 9.5z"/>',
  share: '<circle cx="18" cy="5.5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="18.5" r="2.5"/><path d="m8.2 10.8 7.6-4.1M8.2 13.2l7.6 4.1"/>',
  play: '<path d="M7 4.5v15l12.5-7.5z"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
  refresh: '<path d="M20 11.5A8 8 0 1 0 17.7 17M20 4.5v7h-7"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/>',
  palette: '<path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.8-.8 1.8-1.8 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-1 .8-1.8 1.8-1.8H17a4 4 0 0 0 4-4C21 6.6 17 3 12 3z"/><circle cx="7.5" cy="11.5" r="1"/><circle cx="10.5" cy="7.5" r="1"/><circle cx="15.5" cy="8" r="1"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m4 17.5 5-4.5 4 3.5 2.5-2 4.5 3.5"/>',
  moon: '<path d="M20.5 13.5A8.5 8.5 0 1 1 10.5 3.5a6.5 6.5 0 0 0 10 10z"/>',
  github: '<path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21"/>',
  slack: '<path d="M3.5 9.8h6.3"/><path d="M14.2 3.5v6.3"/><path d="M20.5 14.2h-6.3"/><path d="M9.8 20.5v-6.3"/>',
  hash: '<path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18"/>',
  paste: '<path d="M9 4.5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-12a2 2 0 0 0-2-2h-2"/><rect x="9" y="3" width="6" height="3.5" rx="1"/><path d="M9 11h6M9 15h4"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.8-9.8M16 7l3 3M18.5 4.5l2 2"/>',
  link: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3.2-3.2a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3.2 3.2a4.5 4.5 0 0 0 6.4 6.4l1-1"/>',
  back: '<path d="M15 18.5 8.5 12 15 5.5"/>',
  next: '<path d="m9 18.5 6.5-6.5L9 5.5"/>',
  external: '<path d="M14 3.5h6.5V10M20.5 3.5 11 13M19 14v5.5a1 1 0 0 1-1 1H4.5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1H10"/>',
  power: '<path d="M12 2.5v9M18.4 6.6a9 9 0 1 1-12.8 0"/>',
  chip: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/><path d="M9.5 2.5v4M14.5 2.5v4M9.5 17.5v4M14.5 17.5v4M2.5 9.5h4M2.5 14.5h4M17.5 9.5h4M17.5 14.5h4"/>',
  tool: '<path d="M14.7 6.3a4.2 4.2 0 0 0-5.6 5.3L3 17.7 6.3 21l6.1-6.1a4.2 4.2 0 0 0 5.3-5.6l-2.7 2.7-2.6-.6-.6-2.6z"/>',
  check: '<path d="m4.5 12.5 5 5 10-11"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  face: '<path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3M8 8v2M16 8v2M12 8v5h-2M8 16c2 2 6 2 8 0"/>',
  alert: '<path d="M12 3.5 2 20.5h20z"/><path d="M12 10v4.5M12 17.5v.01"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.5v.01"/>',
  file: '<path d="M14 3H6.5a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V7.5z"/><path d="M14 3v4.5h4.5"/>',
  radio: '<circle cx="12" cy="12" r="2"/><path d="M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8"/>',
  spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/>',
  shield: '<path d="M12 3 4.5 6v6c0 4.5 3.2 7.8 7.5 9 4.3-1.2 7.5-4.5 7.5-9V6z"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  maximize: '<path d="M8 3.5H3.5V8M16 3.5h4.5V8M8 20.5H3.5V16M16 20.5h4.5V16"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20.5 20.5-4.5-4.5"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  "pin-off": '<path d="M12 16.5V22M15 9.5l-1-6H8M9.6 9.1 5.5 14v2h10.5M18.5 14l-.9-1.1M3 3l18 18"/>',
  "arrow-up": '<path d="M12 19.5v-15M5.5 11 12 4.5l6.5 6.5"/>',
  "arrow-down": '<path d="M12 4.5v15M5.5 13l6.5 6.5 6.5-6.5"/>',
  "eye-off": '<path d="M10.6 5.1A10.7 10.7 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-2.9 3.9M6.6 6.6C3.7 8.5 2 12 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2M3 3l18 18"/>',
  code: '<path d="M16 18l6-6-6-6M8 6l-6 6 6 6"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 6 9 7 9-7"/>',
  copy: '<rect x="8.5" y="8.5" width="12" height="12" rx="2"/><path d="M15.5 8.5V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v9A1.5 1.5 0 0 0 5 15.5h3.5"/>',
  terminal: '<rect x="2.5" y="4" width="19" height="16" rx="2"/><path d="m7 9 3 3-3 3M12.5 15H17"/>',
  upgrade: '<circle cx="12" cy="12" r="9"/><path d="M12 16.5v-9M8 11l4-4 4 4"/>',
  arrowUp: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  bell: '<path d="M6 9.5a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15.5 6 9.5z"/><path d="M10 20.5a2.2 2.2 0 0 0 4 0"/>',
  ask: '<circle cx="12" cy="12" r="9"/><path d="M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.3-2.4 3.8M12 17.2v.01"/>',
};

const app = document.getElementById("app");

/**
 * On iOS the standalone PWA's fixed layout is taller than what you can see, and
 * the keyboard covers the bottom. Size the app to the real visible viewport, and
 * while the keyboard is up (an input focused and the viewport much shorter) mark
 * the root so the tab bar hides and the composer rests on the keyboard.
 */
function fitViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const apply = () => {
    document.documentElement.style.setProperty("--app-h", `${Math.round(vv.height)}px`);
    const typing = document.activeElement && document.activeElement.matches("input, textarea");
    const kbd = Boolean(typing) && window.innerHeight - vv.height > 120;
    document.documentElement.classList.toggle("kbd-open", kbd);
  };
  vv.addEventListener("resize", apply);
  vv.addEventListener("scroll", apply);
  document.addEventListener("focusin", apply);
  document.addEventListener("focusout", () => setTimeout(apply, 50));
  apply();
}
fitViewport();
const S = { data: null, activity: [], events: null, timers: [], refreshTimer: null, live: null };

/* ---------- dom ---------- */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "vars") for (const [name, v] of Object.entries(value)) el.style.setProperty(name, v);
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "placeholder" || key === "title" || key === "aria-label") el.setAttribute(key, tr(value));
    else if (key === "href" && String(value).startsWith("#/brain")) el.setAttribute(key, brainHref(value));
    else if (key === "value") el.value = value;
    else if (key === "checked") el.checked = Boolean(value);
    else if (key === "selected") el.selected = Boolean(value);
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(typeof kid === "string" ? tr(kid) : String(kid)));
  }
  return el;
}

function icon(name, cls = "") {
  if (String(name).startsWith("brand:")) return brandLogo(name.slice(6), cls);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", `ico${cls ? ` ${cls}` : ""}`);
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = ICONS[name] || "";
  return svg;
}

function btn(label, { icon: name, cls = "", onclick, href, type = "button", disabled, title, target } = {}) {
  const kids = [name ? icon(name) : null, label ? h("span", {}, label) : null];
  const classes = `btn${label ? "" : " only-icon"}${cls ? ` ${cls}` : ""}`;
  if (href) return h("a", { class: classes, href, target, rel: target ? "noopener" : null, title, "aria-label": label ? null : title }, kids);
  return h("button", { type, class: classes, onclick, disabled, title, "aria-label": label ? null : title }, kids);
}

function panel({ icon: name, title, hint, actions, cls = "", tag = "section" } = {}, ...body) {
  return h(tag, { class: `panel${cls ? ` ${cls}` : ""}` },
    title ? h("header", { class: "panel-head" },
      name ? h("span", { class: "panel-ico" }, icon(name)) : null,
      h("div", { class: "panel-title" }, h("h2", {}, title), hint ? h("p", {}, hint) : null),
      actions ? h("div", { class: "panel-actions" }, actions) : null) : null,
    body.flat(Infinity).filter(Boolean).length ? h("div", { class: "panel-body" }, body) : null);
}

function pageHead(title, subtitle, actions) {
  return h("div", { class: "page-head" },
    h("div", { class: "page-title" }, h("h1", {}, title), subtitle ? h("p", {}, subtitle) : null),
    actions ? h("div", { class: "page-actions" }, actions) : null);
}

function field(label, control, hint, cls = "") {
  return h("label", { class: `field${cls ? ` ${cls}` : ""}` }, h("span", { class: "label" }, label), control, hint ? h("small", {}, hint) : null);
}

/**
 * A field filled by pasting (a code, a key, a token) with «Incolla» beside it: one tap
 * reads the clipboard instead of a long press on a password field. `confirm`, the
 * button that sends the value, stays off while the field is empty (or `ready()` says no).
 */
function pasteField(input, { confirm = null, ready = () => true } = {}) {
  if (!input.pasteSync) input.addEventListener("input", () => input.pasteSync());
  input.pasteSync = () => { if (confirm) confirm.disabled = !ready() || !input.value.trim(); };
  input.pasteSync();
  if (!navigator.clipboard?.readText) return h("div", { class: "paste-field" }, input);
  const paste = btn("Incolla", { icon: "paste", cls: "ghost paste-btn", disabled: input.disabled, onclick: async () => {
    let text = "";
    try { text = (await navigator.clipboard.readText()).trim(); }
    catch { toast("Non riesco a leggere gli appunti: incolla a mano", true); input.focus(); return; }
    if (!text) { toast("Gli appunti sono vuoti", true); input.focus(); return; }
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  } });
  return h("div", { class: "paste-field" }, input, paste);
}

function switchInput(name, label, checked, hint) {
  return h("label", { class: "switch" },
    h("input", { type: "checkbox", name, checked }),
    h("span", { class: "rocker" }),
    h("span", { class: "switch-text" }, label, hint ? h("small", {}, hint) : null));
}

/** An agent's picture, as Cora serves it: drawn for the agent, or the one uploaded. */
const avatarSrc = (agent) => `/avatars/${encodeURIComponent(agent.id)}.png?v=${encodeURIComponent(agent.avatarVersion || "")}`;

function avatar(agent, size = "") {
  // A picture Cora drew has its own circle in the agent's colour: the ring is for an uploaded one.
  const drawn = agent.id && !agent.avatarUpload ? " drawn" : "";
  const el = h("span", { class: `avatar${size ? ` ${size}` : ""}${drawn}`, vars: { "--ring": agent.color || "#f2a93b" } });
  if (agent.id) el.append(h("img", { src: avatarSrc(agent), alt: "", loading: "lazy" }));
  else el.append((agent.name || "?").slice(0, 2));
  return el;
}

function badge(text, cls = "", name = "") {
  return h("span", { class: `badge${cls ? ` ${cls}` : ""}` }, name ? icon(name) : null, text);
}

function tag(text, cls = "") {
  return h("span", { class: `tag${cls ? ` ${cls}` : ""}` }, text);
}

function codeLine(text) {
  return h("div", { class: "code-line" }, h("code", {}, text), btn("", { icon: "copy", cls: "sm ghost", title: "Copia", onclick: () => {
    navigator.clipboard?.writeText(text).then(() => toast("Copiato"), () => toast("Non riesco a copiare: selezionalo a mano", true));
  } }));
}

function empty(name, text, action) {
  return h("div", { class: "empty" }, icon(name), h("p", {}, text), action || null);
}

function skeletonLine(cls = "") {
  return h("span", { class: `skeleton ${cls}`, "aria-hidden": "true" });
}

function skeleton(kind = "rows", count = 3) {
  const content = kind === "quotas"
    ? [h("div", { class: "quota-tabs", "aria-hidden": "true" }, Array.from({ length: 5 }, () => skeletonLine("sk-quota-tab"))),
      h("div", { class: "quota-account-head" }, h("div", { class: "grow stack-sm" }, skeletonLine("sk-label"), skeletonLine("sk-caption"))),
      h("div", { class: "quota-windows" }, Array.from({ length: 2 }, () => h("div", { class: "quota-window" },
        h("div", { class: "quota-window-label" }, skeletonLine("sk-label"), skeletonLine("sk-total")), skeletonLine("sk-quota-meter"), skeletonLine("sk-caption"))))]
    : kind === "heat"
    ? [h("div", { class: "heat-head" }, skeletonLine("sk-label"), skeletonLine("sk-total")),
      skeletonLine("sk-heat"), skeletonLine("sk-caption")]
    : Array.from({ length: count }, (_, index) => kind === "chat"
      ? h("div", { class: `sk-message${index % 2 ? " owner" : ""}` }, skeletonLine("sk-label"), skeletonLine("sk-bubble"))
      : h("div", { class: "sk-row" }, skeletonLine("sk-avatar"), h("div", { class: "grow stack-sm" }, skeletonLine("sk-label"), skeletonLine("sk-caption"))));
  const loading = h("div", { class: `loading-skeleton sk-${kind}`, role: "status", "aria-label": "Caricamento…", "aria-busy": "true" }, content);
  if (kind !== "chat") return loading;
  return h("section", { class: "chat" }, h("div", { class: "chat-log" }, loading), skeletonLine("sk-compose"));
}

/* ---------- api ---------- */
function selectedBrainOwner() { return new URLSearchParams(location.hash.split("?")[1] || "").get("ownerId") || ""; }
function brainHref(href) {
  const ownerId = route()[0] === "brain" ? selectedBrainOwner() : "";
  return ownerId && !href.includes("ownerId=") ? href + (href.includes("?") ? "&" : "?") + new URLSearchParams({ ownerId }) : href;
}
async function api(path, { method = "GET", body } = {}) {
  if (path.startsWith("/api/brain") && route()[0] === "brain" && selectedBrainOwner()) path += (path.includes("?") ? "&" : "?") + new URLSearchParams({ ownerId: selectedBrainOwner() });
  const headers = { "X-Cora": "1" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
  if (response.status === 401 && path !== "/api/login") {
    if (!S.revoked) renderLogin();
    throw new Error("login richiesto");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || response.statusText), { status: response.status });
  return data;
}

function toast(text, error = false) {
  document.querySelector(".toast")?.remove();
  const el = h("div", { class: `toast${error ? " err" : ""}`, role: "status" }, icon(error ? "alert" : "check"), h("span", {}, tr(text)));
  document.body.append(el);
  setTimeout(() => el.remove(), 3200);
}

async function guard(promise, okText) {
  try {
    const result = await promise;
    if (okText) toast(okText);
    return result;
  } catch (error) {
    if (error.message !== "login richiesto") toast(error.message, true);
    return null;
  }
}

function clearTimers() {
  S.timers.forEach((timer) => clearInterval(timer));
  S.timers = [];
  S.heatObserver?.disconnect();
  S.heatObserver = null;
  S.settingsObserver?.disconnect();
  S.settingsObserver = null;
}

function revealSelection(container) {
  if (!container.isConnected || container.scrollWidth <= container.clientWidth) return;
  const selected = container.querySelector(".active");
  if (!selected) return;
  const item = selected.getBoundingClientRect();
  const bounds = container.getBoundingClientRect();
  if (item.right > bounds.right) container.scrollLeft += item.right - bounds.right + 8;
  else if (item.left < bounds.left) container.scrollLeft += item.left - bounds.left - 8;
}

/* ---------- formatting ---------- */
function fmtTime(iso, withDay = false) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(LOCALE, {
    timeZone: S.data?.timezone || "Europe/Rome",
    ...(withDay ? { weekday: "short", day: "numeric", month: "short" } : {}),
    hour: "2-digit", minute: "2-digit",
  }).format(date);
}

function channelName(id) {
  if (!id) return "";
  if (id === SALOTTO) return tr("salotto");
  if (/^web-/.test(id)) return tr("chat con {name}", { name: S.data?.agents.find((agent) => agent.id === id.slice(4))?.name || "?" });
  if (/^tg:/.test(id)) return S.data?.telegram.chats.find((chat) => chat.id === id.slice(3))?.title || "chat Telegram";
  if (/^sl:/.test(id)) {
    const [channelId, threadTs] = id.slice(3).split(":");
    const name = S.data?.slack?.channels.find((channel) => channel.id === channelId)?.name || channelId;
    return threadTs ? tr("thread in #{name}", { name }) : `#${name}`;
  }
  const channel = [...(S.data?.channels || []), ...(S.data?.discordChannels || [])].find((item) => item.id === id);
  return channel ? `#${channel.name}` : `#${id}`;
}

function channelChipLabel(channel) {
  if (channel.kind === "telegram") return channel.name;
  return `${channel.thread ? "↳ " : "#"}${channel.name}`;
}

function modelLabel(model, { short = false } = {}) {
  if (!model) return tr("predefinito · {model}", { model: modelLabel(S.data?.settings.defaultModel || "", { short }) });
  const known = S.data?.models.find((item) => item.id === model);
  const provider = model.split("/")[0];
  const names = short ? PROVIDER_SHORT : PROVIDERS;
  const where = provider === "ollama" && known ? tr(known.local ? "Ollama locale" : "Ollama Cloud") : names[provider] || provider;
  // Pi on this machine is named by the model alone, as Ollama names it.
  return `${where} · ${known?.label || model.split("/").slice(piPlaceOf(model) === "local" ? 2 : 1).join("/")}`;
}

/** The platforms switched on, the primary one (where Cora writes privately to the owner) first. */
function platformsOn() {
  const list = S.data?.transports?.length ? S.data.transports : [S.data?.transport || "discord"];
  return [S.data?.transport, ...list].filter((kind, index, all) => kind && list.includes(kind) && all.indexOf(kind) === index);
}

/** The platforms an agent is on: switched on, and not switched off for it. */
function agentPlatforms(agent) {
  return platformsOn().filter((kind) => !(agent.platformsOff || []).includes(kind));
}

function transportInfo(kind = S.data.transport || "discord") {
  const status = (kind === "telegram" ? S.data.telegram : kind === "slack" ? S.data.slack : S.data.discord) || { state: "missing-token", error: "", user: null };
  let where;
  if (kind === "slack") {
    const names = S.data.settings.slackChannelIds.map((id) => S.data.slack?.channels.find((channel) => channel.id === id)?.name || id);
    where = names.length ? names.map((name) => `#${name}`).join(", ") : "nessun canale acceso";
  } else if (kind === "telegram") {
    const chats = S.data.settings.telegramChatIds.map((id) => S.data.telegram.chats.find((chat) => chat.id === id)?.title || id);
    where = chats.length ? chats.join(", ") : "nessuna chat accesa";
  } else {
    const guilds = (S.data.guilds || []).filter((guild) => S.data.settings?.guildIds?.includes(guild.id)).map((guild) => guild.name);
    where = guilds.length ? guilds.join(", ") : "nessun server acceso";
  }
  return { kind, ...TRANSPORTS[kind], state: status.state, error: status.error, user: status.user, team: status.team, where };
}

function shade(hex) {
  const value = parseInt(hex.slice(1), 16);
  return `rgb(${Math.round(((value >> 16) & 255) * 0.55)}, ${Math.round(((value >> 8) & 255) * 0.55)}, ${Math.round((value & 255) * 0.55)})`;
}

/* ---------- appearance ---------- */
/** The ready-made combinations (DESIGN.md › Themes): id, name, one line, light or dark, and page/sidebar/accent for the preview. */
const THEMES = [
  ["cora", "Cora", "Carta, barra navy e cobalto: il brand di Cora.", "light", ["#fbfaf6", "#121a3a", "#264cd6"]],
  ["giorno", "Giorno", "Tutto chiaro, anche la barra laterale.", "light", ["#fbfaf6", "#f5f3ec", "#264cd6"]],
  ["notte", "Notte", "Blu notte, per quando c'è poca luce.", "dark", ["#121a3a", "#080c1f", "#8fa6ff"]],
  ["studio", "Studio", "Il banco di regia di prima: nero e ambra.", "dark", ["#0f0f0f", "#0a0a0a", "#f2a93b"]],
];
const CUSTOM_PROPS = ["--amber", "--accent-strong", "--on-accent", "--side", "--side-text", "--side-muted", "--side-faint", "--side-line", "--side-raise", "--side-accent", "--side-active", "--side-on-active", "--side-tint"];

const hexRgb = (hex) => { const value = parseInt(hex.slice(1), 16); return [(value >> 16) & 255, (value >> 8) & 255, value & 255]; };
const rgbHex = (rgb) => `#${rgb.map((part) => Math.round(Math.min(255, Math.max(0, part))).toString(16).padStart(2, "0")).join("")}`;
/** `a` moved toward `b` by `t` (0 keeps a, 1 is b). */
const mixHex = (a, b, t) => { const [x, y] = [hexRgb(a), hexRgb(b)]; return rgbHex(x.map((part, index) => part + (y[index] - part) * t)); };
function luminance(hex) {
  const [r, g, b] = hexRgb(hex).map((part) => { const c = part / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
/** The color itself when it reads on `bg`, otherwise moved toward `toward` until it does. */
function readable(color, bg, ratio, toward) {
  for (let t = 0; t <= 1; t += 0.05) { const candidate = mixHex(color, toward, t); if (contrast(candidate, bg) >= ratio) return candidate; }
  return toward;
}

/** A custom theme is three choices, like Slack's: light or dark, the accent and the sidebar. Everything else follows. */
function customColors({ mode = "light", accent = "#264cd6", sidebar = "#121a3a" }) {
  const dark = mode === "dark";
  const surface = dark ? "#17181b" : "#ffffff";
  const main = readable(accent, surface, 3, dark ? "#ffffff" : "#000000");
  const onAccent = contrast(main, "#ffffff") >= contrast(main, "#0f1a3d") ? "#ffffff" : "#0f1a3d";
  const darkSide = luminance(sidebar) < 0.2;
  const sideText = darkSide ? "#f2f4fb" : "#0f1a3d";
  const sideActive = darkSide ? accent : mixHex(accent, sidebar, 0.84);
  return {
    "--amber": main,
    "--accent-strong": mixHex(main, dark ? "#ffffff" : "#000000", 0.3),
    "--on-accent": onAccent,
    "--side": sidebar,
    "--side-text": sideText,
    "--side-muted": mixHex(sideText, sidebar, 0.28),
    "--side-faint": mixHex(sideText, sidebar, 0.48),
    "--side-line": mixHex(sideText, sidebar, 0.86),
    "--side-raise": darkSide ? mixHex(sideText, sidebar, 0.92) : mixHex("#ffffff", sidebar, 0.25),
    "--side-accent": readable(accent, sidebar, 3, darkSide ? "#ffffff" : "#000000"),
    "--side-active": sideActive,
    "--side-on-active": contrast(sideActive, "#ffffff") >= 3 ? "#ffffff" : readable(accent, sideActive, 4.5, "#000000"),
    "--side-tint": darkSide ? "#ffffff" : "#0f1a3d",
  };
}

/** Puts the space's look on the page, and remembers it so the next visit opens in it before the state arrives. */
function applyAppearance(appearance = {}) {
  const root = document.documentElement;
  const preset = THEMES.find(([id]) => id === appearance.theme);
  const theme = preset ? preset[0] : appearance.theme === "custom" ? "custom" : "cora";
  const mode = preset ? preset[3] : theme === "custom" && appearance.mode === "dark" ? "dark" : "light";
  root.setAttribute("data-theme", theme);
  root.setAttribute("data-mode", mode);
  for (const prop of CUSTOM_PROPS) root.style.removeProperty?.(prop);
  const hex = (value, fallback) => /^#[0-9a-f]{6}$/i.test(value || "") ? value.toLowerCase() : fallback;
  if (theme === "custom") for (const [prop, value] of Object.entries(customColors({ mode, accent: hex(appearance.accent, "#264cd6"), sidebar: hex(appearance.sidebar, "#121a3a") }))) root.style.setProperty(prop, value);
  if (typeof getComputedStyle === "function") {
    const bg = getComputedStyle(root).getPropertyValue("--bg").trim();
    document.head?.querySelector('meta[name="theme-color"]')?.setAttribute("content", bg || "#fbfaf6");
  }
  try { localStorage.setItem("cora.appearance", JSON.stringify({ theme, mode, accent: appearance.accent, sidebar: appearance.sidebar })); } catch {}
}

{
  let remembered = {};
  try { remembered = JSON.parse(localStorage.getItem("cora.appearance") || "{}") || {}; } catch {}
  applyAppearance(typeof remembered === "object" ? remembered : {});
}

/** The space's logo, or the Cora mark. */
function brandMark(cls = "") {
  const logo = S.data?.appearance?.logo;
  return h("img", { class: cls || null, src: logo ? `/api/appearance/logo?v=${logo}` : panelAsset("cora-mark.svg"), alt: "" });
}

/** Settings › Aspetto: the theme, or the owner's own colors, and the logo and name in the sidebar. */
function appearancePane() {
  const owner = S.data.currentUser?.role !== "member";
  let current = { ...(S.data.appearance || { theme: "cora" }) };
  const root = h("div", { class: "stack" });
  let pending;
  const save = (changes, row) => {
    current = { ...current, ...changes };
    applyAppearance(current);
    draw();
    clearTimeout(pending);
    pending = setTimeout(async () => {
      const saved = await guard(api("/api/appearance", { method: "PUT", body: changes }));
      if (!saved) return;
      S.data.appearance = saved;
      const line = document.querySelector('.rail-item[data-page="aspetto"] .rail-name small');
      if (line) line.textContent = tr(saved.theme === "custom" ? "Personalizzata" : THEMES.find(([id]) => id === saved.theme)?.[1] || "Cora");
      if (row) flashSaved(row);
    }, 250);
  };
  const preview = ([bg, side, accent], mode) => h("span", { class: "theme-preview", "aria-hidden": "true", vars: { "--p-bg": bg, "--p-side": side, "--p-accent": accent, "--p-line": mode === "dark" ? "rgba(255,255,255,.14)" : "rgba(15,26,61,.12)" } },
    h("i", { class: "p-side" }, h("b"), h("b"), h("b")), h("i", { class: "p-main" }, h("b"), h("b"), h("u")));
  const card = (id, name, hint, mode, swatch) => {
    const on = current.theme === id;
    return h("button", { type: "button", class: `theme-card${on ? " on" : ""}`, role: "radio", "aria-checked": String(on), disabled: !owner, onclick: () => {
      if (current.theme === id) return;
      const changes = { theme: id };
      // Custom colors start from the combination in use, so the first edit is a small step.
      if (id === "custom" && !S.data.appearance?.accent) Object.assign(changes, { mode: "light", accent: "#264cd6", sidebar: "#121a3a" });
      if (id === "custom") { const from = THEMES.find(([key]) => key === current.theme); if (from) Object.assign(changes, { mode: from[3], sidebar: from[4][1], accent: from[4][2] }); }
      save(changes, themeRow);
    } }, preview(swatch, mode), h("span", { class: "theme-name" }, h("b", {}, name), h("small", {}, hint)), on ? icon("check", "theme-check") : null);
  };
  const themeRow = h("div", { class: "set-row stack" });
  const customRow = h("div", { class: "set-rows theme-custom" });
  const colorField = (label, key) => {
    const picker = h("input", { type: "color", value: current[key] || "#264cd6", "aria-label": label, disabled: !owner });
    const text = h("input", { class: "mono", value: current[key] || "", maxlength: "7", spellcheck: "false", "aria-label": label, disabled: !owner });
    const row = setRow(label, key === "accent" ? "Pulsanti, link, schede attive e la voce scelta nella barra." : "Il fondo della barra laterale: il testo diventa chiaro o scuro da solo.", h("span", { class: "color-field" }, picker, text));
    picker.addEventListener("input", () => { text.value = picker.value; save({ [key]: picker.value }, row); });
    text.addEventListener("change", () => {
      const value = text.value.trim().toLowerCase().replace(/^([0-9a-f]{6})$/, "#$1");
      if (!/^#[0-9a-f]{6}$/.test(value)) { toast("Usa un colore esadecimale, per esempio #264cd6", true); text.value = current[key]; return; }
      picker.value = value;
      save({ [key]: value }, row);
    });
    return row;
  };
  const modeRow = () => setRow("Superfici", "Le pagine chiare o scure.", h("span", { class: "chips", role: "radiogroup" },
    [["light", "Chiaro", "sun"], ["dark", "Scuro", "moon"]].map(([mode, label, name]) => h("button", { type: "button", role: "radio", "aria-checked": String(current.mode === mode), class: `chip${current.mode === mode ? " on" : ""}`, disabled: !owner, onclick: () => save({ mode }) }, icon(name), label))));

  const logoInput = h("input", { type: "file", accept: "image/png,image/jpeg,image/webp", hidden: true });
  logoInput.addEventListener("change", async () => {
    const file = logoInput.files?.[0];
    logoInput.value = "";
    if (!file) return;
    if (file.size > 512 * 1024) { toast("Il logo supera 512 KB", true); return; }
    const image = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(file); });
    const saved = await guard(api("/api/appearance/logo", { method: "PUT", body: { image } }), "Logo caricato");
    if (saved) { S.data.appearance = saved; current.logo = saved.logo; draw(); refreshBrand(); }
  });
  const nameInput = h("input", { value: current.name || "", maxlength: "40", placeholder: "Cora", "aria-label": tr("Nome dello spazio"), disabled: !owner });
  const nameRow = setRow("Nome", "Il nome nella barra laterale. Vuoto, resta Cora.", nameInput);
  nameInput.addEventListener("change", async () => {
    const saved = await guard(api("/api/appearance", { method: "PUT", body: { name: nameInput.value } }));
    if (!saved) { nameInput.value = current.name || ""; return; }
    S.data.appearance = saved;
    current.name = saved.name;
    nameInput.value = saved.name;
    flashSaved(nameRow);
    refreshBrand();
  });
  const logoRow = h("div", { class: "set-row" });

  function draw() {
    themeRow.replaceChildren(h("div", { class: "set-text" }, h("b", {}, "Combinazione", h("span", { class: "set-saved", "aria-live": "polite" })), h("small", {}, owner ? "Vale per tutte le persone dello spazio." : "La sceglie il proprietario dello spazio.")),
      h("div", { class: "theme-grid", role: "radiogroup", "aria-label": tr("Combinazione") },
        THEMES.map(([id, name, hint, mode, swatch]) => card(id, name, hint, mode, swatch)),
        card("custom", "Personalizzata", "I tuoi colori: accento, barra, chiaro o scuro.", current.mode, [current.mode === "dark" ? "#121a3a" : "#fbfaf6", current.sidebar || "#121a3a", current.accent || "#264cd6"])));
    customRow.hidden = current.theme !== "custom";
    customRow.replaceChildren(modeRow(), colorField("Accento", "accent"), colorField("Barra laterale", "sidebar"));
    const logo = current.logo;
    logoRow.replaceChildren(h("div", { class: "set-text" }, h("b", {}, "Logo", h("span", { class: "set-saved", "aria-live": "polite" })), h("small", {}, "PNG, JPEG o WebP fino a 512 KB, meglio quadrato. Prende il posto del pianeta di Cora.")),
      h("div", { class: "set-control logo-control" }, h("span", { class: "logo-tile" }, brandMark()),
        btn(logo ? "Cambia logo" : "Carica logo", { icon: "upload", cls: "sm", disabled: !owner, onclick: () => logoInput.click() }),
        logo ? btn("Rimuovi", { icon: "trash", cls: "sm ghost", disabled: !owner, onclick: async () => {
          const saved = await guard(api("/api/appearance/logo", { method: "DELETE" }), "Logo rimosso");
          if (saved) { S.data.appearance = saved; current.logo = ""; draw(); refreshBrand(); }
        } }) : null));
  }
  draw();
  root.append(
    panel({ icon: "palette", title: "Colori", hint: "Una combinazione pronta, o i tuoi colori come su Slack." }, setRows(themeRow), customRow),
    panel({ icon: "image", title: "Logo e nome", hint: "Come si presenta il tuo spazio in cima alla barra laterale." }, setRows(logoRow, nameRow)),
    logoInput);
  return root;
}

/** The sidebar and the phone bar pick up a new logo or name without redrawing the page. */
function refreshBrand() {
  const appearance = S.data?.appearance || {};
  for (const img of document.querySelectorAll(".brand img, .appbar-brand img")) img.src = appearance.logo ? `/api/appearance/logo?v=${appearance.logo}` : panelAsset("cora-mark.svg");
  const name = document.querySelector(".brand b");
  if (name) name.textContent = appearance.name || "Cora";
  const tagline = document.querySelector(".brand small");
  if (tagline) tagline.textContent = tr(appearance.name ? "su Cora" : "agenti residenti");
}

/* ---------- data and live events ---------- */
async function loadState() {
  const harnessProgress = S.data?.harnessProgress;
  const data = await api("/api/state");
  if (S.revoked) return null;
  if (S.data?.harnessProgress !== harnessProgress) {
    data.harnessProgress = S.data.harnessProgress;
    data.harnesses = S.data.harnesses;
  }
  S.data = data;
  if (data.appearance) applyAppearance(data.appearance);
  if (BUILD && data.build && data.build !== BUILD) S.staleBuild = true;
  if (S.quotaPanel?.node.isConnected) S.quotaPanel.apply([...(data.quotaAccounts || data.subscriptions || []), ...(data.providerUsage || [])]);
  updateLamp();
  return S.data;
}

function scheduleRefresh() {
  clearTimeout(S.refreshTimer);
  S.refreshTimer = setTimeout(async () => {
    await guard(loadState());
    S.taskRefresh?.();
    if (route()[0] === "banco") S.bancoRefresh?.();
  }, 900);
}

function subscriptionLoginActive() {
  return [...document.querySelectorAll(".accounts"), ...document.querySelectorAll(".account"), ...document.querySelectorAll(".subscription-picker")].some((node) => node.getAttribute("aria-busy") === "true" || node.classList.contains("connecting") || node.getAttribute("data-state") === "connecting" || (node.classList.contains("subscription-picker") && !node.hidden));
}

function connectorViewActive() {
  return route()[0] === "settings" && route()[1] === "connettori" && Boolean(document.querySelector(".connectors-pane"));
}

function refreshSubscriptionViews() {
  for (const node of [...document.querySelectorAll(".accounts"), ...document.querySelectorAll(".subscription-picker")]) node.refreshSubscription?.();
}

function connectEvents() {
  if (S.events) return;
  S.events = new EventSource("/api/events");
  S.events.onopen = () => {
    if (route()[0] === "settings" && route()[1] === "harness") guard(loadState()).then(refreshHarnessPane);
  };
  S.events.onmessage = (event) => {
    let entry;
    try { entry = JSON.parse(event.data); } catch { return; }
    if (entry.type === "access-revoked") {
      S.revoked = true;
      clearTimeout(S.refreshTimer);
      clearTimers();
      S.live = null;
      S.events?.close();
      S.events = null;
      S.data = null;
      app.replaceChildren(h("div", { class: "login" }, h("div", { class: "login-inner" },
        h("span", { class: "panel-ico" }, icon("shield")), h("h1", {}, "Accesso revocato"),
        h("p", { class: "login-sub" }, "L'owner ha modificato i tuoi permessi. Contattalo per accedere di nuovo."),
        btn("Usa un altro account", { icon: "logout", cls: "primary", href: S.cloud?.logout || "/" }))));
      return;
    }
    if (entry.type === "ollama-pull") {
      S.onPull?.(entry);
      for (const ear of [...OLLAMA_HEARD.pull]) if (ear.node.isConnected) ear.fn(entry);
      return;
    }
    if (entry.type === "ollama-setup") {
      S.onSetup?.(entry);
      for (const ear of [...OLLAMA_HEARD.setup]) if (ear.node.isConnected) ear.fn(entry);
      return;
    }
    if (entry.type === "agent-owners") {
      const view = location.hash;
      guard(loadState()).then(() => {
        if (location.hash !== view || !S.data) return;
        const [page, id] = route();
        if (page === "agent" && !S.data.agents.some(agent => agent.id === id)) { location.hash = "#/agenti"; renderAgents(); }
        else if (page === "brain") renderBrain();
        else if (page === "thread") renderThreads();
        else if (page === "agenti") renderAgents();
        else document.querySelector(".perm-page")?.refreshPermissions();
      });
      return;
    }
    if (entry.type === "subscriptions") return;
    if (entry.type === "plan") {
      if (route()[0] === "thread") S.threadsRefresh?.();
      return;
    }
    if (entry.type === "harness-versions") {
      if (S.data && Array.isArray(entry.harnesses)) {
        S.data.harnesses = entry.harnesses;
        S.data.harnessProgress = entry.progress;
        refreshHarnessViews();
      }
      return;
    }
    if (entry.type === "models") {
      guard(loadState()).then(refreshHarnessViews);
      return;
    }
    if (entry.type === "subscription-usage") {
      if (S.quotaPanel?.node.isConnected) void S.quotaPanel.refresh();
      return;
    }
    if (["web-message", "web-typing", "trace"].includes(entry.type)) {
      pingSideThreads(entry);
      S.live?.(entry);
      app.querySelector(".agent-chat-widget")?.onLiveEntry?.(entry);
      return;
    }
    if (entry.type === "request") {
      guard(loadState()).then(drawRequests);
      return;
    }
    if (entry.type === "mailbox") {
      const agent = S.data?.agents.find((item) => item.id === entry.agentId);
      if (agent) agent.mailbox = entry.mailbox;
      const [page, id, tab] = route();
      if (agent && page === "agent" && id === agent.id) {
        const hero = document.querySelector(".hero:not(.compact) .hero-text");
        if (hero && entry.mailbox?.status === "ready") {
          const link = h("a", { class: "agent-email", href: `#/agent/${agent.id}/email` }, icon("mail"), raw(entry.mailbox.email));
          const previous = hero.querySelector(".agent-email");
          if (previous) previous.replaceWith(link); else hero.append(link);
        }
        if (tab === "email" && !document.activeElement?.matches("input, textarea, select") && !document.querySelector('form[aria-busy="true"]')) renderAgent();
      }
      return;
    }
    if (entry.type === "slack-channels" || entry.type === "telegram-chats") {
      const here = entry.type === "slack-channels" ? route()[1] === "slack" : true;
      if (route()[0] === "settings" && here && !document.activeElement?.matches("input, textarea, select")) {
        const view = location.hash, keepLogin = subscriptionLoginActive();
        guard(loadState()).then(() => {
          if (location.hash !== view) return;
          if (connectorViewActive()) return;
          if (keepLogin) refreshSubscriptionViews(); else renderSettings();
        });
      }
      return;
    }
    if ((entry.type === "discord" || entry.type === "telegram") && entry.state && S.data) {
      S.data[entry.type].state = entry.state;
      S.data[entry.type].error = entry.error;
      updateLamp();
      return;
    }
    S.activity.push(entry);
    if (S.activity.length > 500) S.activity.splice(0, S.activity.length - 500);
    for (const list of document.querySelectorAll(".feed")) {
      if (list.dataset.agent && list.dataset.agent !== entry.agentId) continue;
      list.querySelector(".feed-empty")?.remove();
      list.prepend(feedLine(entry));
    }
    if (["memory", "sleep", "routine-end", "routine-start", "box", "agent", "settings"].includes(entry.type)) scheduleRefresh();
    const [page, agentId, tab] = route();
    if (["memory", "sleep"].includes(entry.type) && page === "agent" && tab === "memoria" && agentId === entry.agentId && !document.activeElement?.matches("textarea, input")) renderAgent();
  };
}

/* ---------- shell ---------- */
function route() {
  const parts = location.hash.replace(/^#\/?/, "").split("?")[0].split("/");
  if (!parts[0]) parts[0] = "agenti";
  return parts;
}

function lamp() {
  return h("span", { class: "onair" }, h("i"), h("span", {}, "…"));
}

function updateLamp() {
  if (!S.data) return;
  const info = transportInfo();
  const cls = info.state === "ready" ? "on" : ["connecting", "reconnecting", "idle"].includes(info.state) ? "wait" : "err";
  for (const el of document.querySelectorAll(".onair")) {
    el.className = `onair ${cls}`;
    el.title = info.error || `${info.label}: ${tr(STATE_LABEL[info.state] || info.state)}`;
    el.lastChild.textContent = info.state === "ready" ? tr("In onda") : tr(STATE_LABEL[info.state] || info.state);
  }
}

function agentDot(agent) {
  return h("i", { class: `dot${agent.enabled ? " on" : ""}`, title: agent.enabled ? "In onda" : "Muto" });
}

function shell(content, { title = "Cora", back = "", mode = "" } = {}) {
  const viewKey = route().join("/");
  const previous = app.querySelector(".content");
  const scroll = S.viewKey === viewKey && previous ? S.scrollTarget || { top: previous.scrollTop, left: previous.scrollLeft } : null;
  S.restoreScroll?.();
  S.viewKey = viewKey;
  clearTimers();
  const [section, current] = route();
  const nav = [
    ["agenti", "Agenti", "users", ["agenti", "agent", "new", "importa"].includes(section)],
    // The salotto opens from the Banco: it is one of the desk's rooms, not a section of its own.
    ["banco", "Banco", "grid", section === "banco" || section === "salotto"],
    // Contesto lives in the Brain: what every agent reads sits next to what the team knows.
    ["brain", "Brain", "bulb", section === "brain" || section === "contesto"],
    ["thread", "Thread", "hash", section === "thread" || section === "chat"],
    ["artefatti", "Artefatti", "archive", section === "artefatti", S.data?.artifacts?.reviews || 0],
    ["settings", "Impostazioni", "sliders", section === "settings" || section === "domini"],
  ];
  const info = S.data ? transportInfo() : { icon: "radio", label: "Cora", where: tr("Caricamento…") };
  app.replaceChildren(h("div", { class: `app${mode ? ` mode-${mode}` : ""}` },
    h("aside", { class: "sidebar" },
      h("div", { class: "side-top" },
        h("a", { class: "brand", href: "#/" }, brandMark(), h("span", {}, h("b", {}, raw(S.data?.appearance?.name || "Cora")), h("small", {}, S.data?.appearance?.name ? "su Cora" : "agenti residenti"))),
        h("a", { class: "side-lamp", href: "#/settings", title: S.data ? `${platformsOn().map((kind) => TRANSPORTS[kind].label).join(" · ")} · ${info.where}` : info.label, "aria-label": tr("Canali") }, lamp())),
      S.data ? sideThreads() : h("div", { class: "side-threads" }, skeleton("rows")),
      h("nav", { class: "side-nav" }, nav.map(([key, label, name, active, count]) => h("a", { href: `#/${key}`, class: active ? "active" : "" }, icon(name), h("span", {}, label), count ? h("i", { class: "nav-count", title: tr("{count} da rivedere", { count }) }, raw(String(count))) : null))),
      h("div", { class: "side-account" }, accountButton("side"))),
    h("header", { class: "appbar" },
      back ? h("a", { class: "icon-btn", href: back, "aria-label": "Indietro" }, icon("back")) : h("a", { class: "appbar-brand", href: "#/", "aria-label": S.data?.appearance?.name || "Cora" }, brandMark()),
      h("h1", {}, title),
      accountButton("bar")),
    h("main", { class: "content" }, h("div", { class: "wrap" }, S.data?.preview ? h("div", { class: "banners" }, previewBanner(S.data.preview)) : null, S.data?.encryptionRequired && (["brain", "thread", "salotto", "contesto"].includes(section) || section === "agent" && ["chat", "memoria", "ragionamento"].includes(route()[2])) ? encryptionWarning("Lo storico precedente all’attivazione può contenere dati in chiaro e resta accessibile.") : null, content)),
    h("nav", { class: "tabbar" }, nav.map(([key, label, name, active, count]) => h("a", { href: `#/${key}`, class: active ? "active" : "" }, icon(name), h("span", {}, label), count ? h("i", { class: "nav-count", "aria-label": tr("{count} da rivedere", { count }) }, raw(String(count))) : null)))));
  updateLamp();
  if (scroll?.top || scroll?.left) restoreScroll(scroll);
}

function restoreScroll(position) {
  const content = app.querySelector(".content");
  let observer;
  let timer;
  const cancel = () => {
    observer?.disconnect();
    clearTimeout(timer);
    for (const event of ["wheel", "touchstart", "pointerdown", "keydown"]) content.removeEventListener(event, cancel);
    S.restoreScroll = null;
    S.scrollTarget = null;
  };
  const apply = () => {
    content.scrollTop = position.top;
    content.scrollLeft = position.left;
    if (Math.abs(content.scrollTop - position.top) < 2) cancel();
  };
  S.scrollTarget = position;
  S.restoreScroll = cancel;
  for (const event of ["wheel", "touchstart", "pointerdown", "keydown"]) content.addEventListener(event, cancel, { passive: true });
  if (typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(apply);
    observer.observe(content, { childList: true, subtree: true });
  }
  timer = setTimeout(cancel, 10000);
  apply();
}

/* ---------- your account ---------- */
/** The signed-in person as a round mark: the picture their sign-in gave, or their initials. */
function userMark(user, size = "") {
  const label = user?.name || user?.email || tr("Owner");
  const initials = label.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "?";
  const el = h("span", { class: `user-mark${size ? ` ${size}` : ""}`, "aria-hidden": "true" }, initials);
  if (/^https:\/\//.test(user?.avatar || "")) {
    const img = h("img", { src: user.avatar, alt: "", referrerpolicy: "no-referrer" });
    img.addEventListener("error", () => img.remove());
    el.append(img);
  }
  return el;
}

/** Who is signed in, top right on a phone and at the foot of the sidebar: it opens the account menu. */
function accountButton(where) {
  const user = S.data?.currentUser;
  const open = S.accountMenu?.where === where;
  const trigger = where === "bar"
    ? h("button", { class: "profile-btn", type: "button", "aria-haspopup": "menu", "aria-expanded": String(open), "aria-label": "Il tuo account" }, userMark(user))
    : h("button", { class: "side-identity", type: "button", "aria-haspopup": "menu", "aria-expanded": String(open) }, userMark(user, "sm"),
      h("span", { class: "grow" }, h("b", {}, raw(user?.name || user?.email || tr("Owner"))), h("small", {}, raw(user?.email || tr("Owner")))),
      icon("next", "up"));
  if (open) S.accountMenu.trigger = trigger;
  // A click from the keyboard has no detail: then the menu takes the focus, a pointer leaves it where it is.
  trigger.addEventListener("click", (event) => (S.accountMenu ? closeAccountMenu(true) : openAccountMenu(trigger, where, !event.detail)));
  return trigger;
}

/** The account menu: who you are here, your access, language, and Esci, which asks before signing out. */
function openAccountMenu(trigger, where, byKeyboard = false) {
  closeAccountMenu();
  const user = S.data?.currentUser;
  const go = (hash) => () => { closeAccountMenu(); location.hash = hash; };
  const item = (label, name, onclick, cls = "") => h("button", { class: `profile-item${cls ? ` ${cls}` : ""}`, type: "button", role: "menuitem", onclick }, icon(name), h("span", {}, label));
  const body = h("div", { class: "profile-body" });
  const showMenu = () => {
    body.replaceChildren(
      item("Accesso", "shield", go("#/settings/accesso")),
      item("Lingua e notifiche", "globe", go("#/settings/preferenze")),
      h("hr"),
      item("Esci", "logout", askToLeave, "out"));
    if (byKeyboard) body.querySelector(".profile-item")?.focus?.();
  };
  const askToLeave = () => {
    const stay = btn("Annulla", { cls: "ghost", onclick: showMenu });
    body.replaceChildren(h("div", { class: "profile-confirm", role: "alertdialog", "aria-label": "Vuoi uscire?" },
      h("b", {}, "Vuoi uscire?"),
      h("p", {}, S.cloud ? "Esci anche da usecora.space: per rientrare rifai il login." : "Per rientrare ti servirà di nuovo la password."),
      h("div", { class: "profile-actions" }, stay, btn("Esci", { icon: "logout", cls: "primary", onclick: () => { closeAccountMenu(); logout(); } }))));
    if (byKeyboard) stay.focus?.();
  };
  const menu = h("div", { class: `profile-menu ${where}`, role: "menu", "aria-label": "Il tuo account" },
    h("div", { class: "profile-head" }, userMark(user, "lg"),
      h("div", { class: "grow" }, h("b", {}, raw(user?.name || user?.email || tr("Owner"))), user?.email ? h("small", {}, raw(user.email)) : null),
      badge(user?.role === "member" ? "Utente" : "Owner", "on")),
    body);
  const box = trigger.getBoundingClientRect?.();
  if (box && where === "bar") menu.style.setProperty("--top", `${Math.round(box.bottom + 8)}px`);
  if (box && where === "side") {
    menu.style.setProperty("--left", `${Math.round(box.left)}px`);
    menu.style.setProperty("--bottom", `${Math.round(window.innerHeight - box.top + 8)}px`);
    menu.style.setProperty("--width", `${Math.round(Math.max(box.width, 300))}px`);
  }
  const scrim = h("div", { class: `profile-scrim ${where}`, onclick: () => closeAccountMenu(true) });
  document.body.append(scrim, menu);
  trigger.setAttribute("aria-expanded", "true");
  S.accountMenu = { where, trigger, menu, scrim };
  showMenu();
}

function closeAccountMenu(refocus = false) {
  const open = S.accountMenu;
  if (!open) return;
  S.accountMenu = null;
  open.menu.remove();
  open.scrim.remove();
  open.trigger.setAttribute("aria-expanded", "false");
  if (refocus) open.trigger.focus?.();
}

async function logout() {
  await forgetUserPasswords(S.data?.currentUser?.id).catch(() => {});
  await guard(api("/api/logout", { method: "POST" }));
  S.events?.close();
  S.events = null;
  // On usecora.space, leaving the panel also signs out there, or the next visit would walk straight back in.
  if (S.cloud) {
    location.href = S.cloud.logout;
    return;
  }
  renderLogin();
}

/* ---------- requests ---------- */
function requestsStrip() {
  return h("div", { class: "requests-slot" }, requestCards());
}

function requestCards() {
  const requests = S.data?.requests || [];
  if (!requests.length) return [];
  return h("section", { class: "requests" },
    h("div", { class: "requests-head" }, icon("ask"), h("b", {}, requests.length === 1 ? "Una richiesta per te" : tr("{count} richieste per te", { count: requests.length }))),
    requests.map((request) => {
      const agent = S.data.agents.find((item) => item.id === request.agentId);
      return h("a", { class: "request-card", href: request.channelId === "web" ? "#/salotto" : `#/agent/${request.agentId}/chat` },
        agent ? avatar(agent, "sm") : null,
        h("span", { class: "grow" }, h("b", {}, raw(agent?.name || "?")), h("span", { class: "row-text" }, raw(request.content))),
        h("span", { class: "row-meta" }, fmtTime(request.at)),
        icon("next", "chev"));
    }));
}

function drawRequests() {
  for (const slot of document.querySelectorAll(".requests-slot")) slot.replaceChildren(...[requestCards()].flat());
}

/* ---------- feed ---------- */
const FEED_ICON = { tool: "tool", say: "chat", message: "chat", pass: "next", memory: "edit", sleep: "moon", "routine-start": "play", "routine-end": "stop", error: "alert", warning: "alert", box: "monitor", discord: "hash", telegram: "send", settings: "sliders", agent: "user" };

function feedLine(entry) {
  const agent = S.data?.agents.find((item) => item.id === entry.agentId);
  const who = entry.agentName || agent?.name || entry.author || "cora";
  let what = entry.text || "";
  if (entry.type === "tool") what = `${entry.tool} ${entry.args || ""}${entry.ok === false ? " ✗" : ""}`;
  if (entry.type === "pass") what = tr("passa");
  if (entry.type === "routine-start") what = tr("routine «{name}»", { name: entry.text });
  if (entry.type === "routine-end") what = tr(entry.ok ? "routine finita «{name}»" : "routine fallita «{name}»", { name: entry.text });
  if (entry.type === "say" && entry.file) what = `${entry.text} 📎`;
  if ((entry.type === "discord" || entry.type === "telegram") && !entry.text) what = entry.state;
  const whoEl = h("span", { class: "who" }, raw(who));
  if (agent?.color && entry.type === "say") whoEl.style.color = shade(agent.color);
  return h("li", { class: entry.type },
    h("span", { class: "feed-ico" }, icon(FEED_ICON[entry.type] || "info")),
    h("div", { class: "feed-text" },
      h("div", { class: "feed-meta" }, h("time", {}, fmtTime(entry.at)), whoEl, entry.channelId ? h("span", { class: "where" }, raw(channelName(entry.channelId))) : null),
      h("span", { class: "what" }, raw(what))),
    entry.traceId && entry.agentId && entry.type !== "tool" ? h("a", { class: "why", href: `#/agent/${entry.agentId}/ragionamento/${entry.traceId}`, title: "Ragionamento", "aria-label": "Ragionamento" }, icon("bulb")) : null);
}

function feed(agentId) {
  const entries = S.activity.filter((entry) => !["discord", "telegram"].includes(entry.type) || entry.text).filter((entry) => !agentId || entry.agentId === agentId).slice(-150).reverse();
  return h("ul", { class: "feed", "data-agent": agentId || null },
    entries.length ? entries.map(feedLine) : h("li", { class: "feed-empty" }, "Silenzio in sala."));
}

/* ---------- dashboard ---------- */
function previewBanner(preview) {
  if (preview.ended) return h("div", { class: "banner err", role: "status" }, icon("alert"), h("span", {}, h("b", {}, "L'anteprima è finita. "), "Scrivici su usecora.space per continuare con i tuoi agenti."));
  if (!preview.startedAt) return h("div", { class: "banner", role: "status" }, icon("info"), h("span", {}, h("b", {}, tr("Anteprima di {minutes} minuti. ", { minutes: preview.minutes })), "Il tempo parte dal tuo primo messaggio a un agente."));
  const left = Math.max(1, Math.ceil((preview.endsAt - Date.now()) / 60000));
  return h("div", { class: "banner", role: "status" }, icon("info"), h("span", {}, h("b", {}, tr(left === 1 ? "Resta 1 minuto di anteprima. " : "Restano {minutes} minuti di anteprima. ", { minutes: left })), "Poi gli agenti smettono di ricevere messaggi."));
}

function banners() {
  // A preview space shows only its clock, already above every page: the company has nothing to configure here.
  if (S.data.preview) return null;
  const out = [];
  const info = transportInfo();
  if (info.state === "missing-token") out.push(h("a", { class: "banner err", href: "#/settings" }, icon("key"), h("span", {}, h("b", {}, info.kind === "telegram" ? "Telegram senza token. " : "Nessuno ascolta Discord. "), info.kind === "telegram" ? "Incolla il token del bot (da BotFather) nelle impostazioni." : "Attiva «Message Content Intent» nella pagina Bot dell'app Discord di almeno un agente: Cora ascolterà con quel bot.")));
  else if (info.state === "error") out.push(h("a", { class: "banner err", href: "#/settings" }, icon("alert"), h("span", {}, h("b", {}, `${info.label}: `), raw(info.error))));
  if (info.kind === "slack" && info.state !== "missing-token" && !S.data.settings.slackChannelIds.length) {
    out.push(h("a", { class: "banner", href: "#/settings/slack" }, icon("info"), h("span", {}, h("b", {}, "Nessun canale Slack acceso. "), "Invita un'app in un canale: compare qui, già acceso.")));
  }
  if (info.kind === "telegram" && info.state !== "missing-token" && !S.data.settings.telegramChatIds.length) {
    out.push(h("a", { class: "banner", href: "#/settings" }, icon("info"), h("span", {}, h("b", {}, "Nessuna chat Telegram accesa. "), "Aggiungi il bot a un gruppo e accendi la chat nelle impostazioni.")));
  }
  if (!S.data.boxImage.ready) out.push(h("div", { class: "banner" }, icon("monitor"), h("span", {}, h("b", {}, "Immagine desktop mancante. "), tr("Va costruita {image} su questa macchina.", { image: S.data.boxImage.name }))));
  return h("div", { class: "banners", hidden: !out.length }, out);
}

function statCard({ icon: name, value, label, sub, href }) {
  return h(href ? "a" : "div", { class: "stat", href },
    h("span", { class: "panel-ico" }, icon(name)),
    h("span", { class: "stat-text" }, h("b", {}, value), h("span", { class: "label" }, label), sub ? h("small", {}, sub) : null));
}

function agentAccount(agent, kind = S.data.transport) {
  if (kind === "slack") return agent.slackBot?.user ? ["App sua", "on"] : ["App principale", ""];
  if (kind === "telegram") return agent.telegramBot?.user ? ["Bot suo", "on"] : ["Bot principale", ""];
  return agent.bot?.user ? ["Bot suo", "on"] : ["Webhook", ""];
}

/** One badge per platform the agent is on, or a single one when it is only in the panel. */
function platformBadges(agent) {
  const kinds = agentPlatforms(agent);
  if (!kinds.length) return [badge("Solo pannello", "", "chat")];
  return kinds.map((kind) => {
    const [account, accountOn] = agentAccount(agent, kind);
    return badge(kinds.length > 1 ? `${TRANSPORTS[kind].label} · ${tr(account)}` : account, accountOn, TRANSPORTS[kind].icon);
  });
}

const LOST_SIGNAL = "lost";

function lostSignal(monitor) {
  monitor.setAttribute("data-lost", "");
  monitor.replaceChildren(h("span", { class: "dark" }, icon("monitor"), "Segnale assente"));
}

/**
 * `shot` is what the card already shows (the picture's address, or LOST_SIGNAL), so drawing it
 * again fetches nothing and the screen never blinks.
 */
function agentCard(agent, index, { shot = "", delay = `${index * 50}ms` } = {}) {
  const running = agent.box?.running;
  const monitor = h("a", { class: "monitor", href: `#/agent/${agent.id}/desktop`, "aria-label": tr("Desktop di {name}", { name: agent.name }) });
  if (running && shot === LOST_SIGNAL) lostSignal(monitor);
  else if (running) {
    const img = h("img", { alt: "", src: shot || `/api/agents/${agent.id}/box/screenshot?t=${Date.now()}` });
    img.addEventListener("error", () => lostSignal(monitor));
    monitor.append(img);
  } else monitor.append(h("span", { class: "dark" }, icon("monitor"), agent.tools ? "Desktop spento" : "Senza computer"));
  const routines = S.data.routines.filter((routine) => routine.agentId === agent.id && routine.enabled).length;
  return h("article", { class: `agent-card${agent.enabled ? "" : " off"}`, "data-key": agent.id, vars: { "--ring": agent.color || "#f2a93b", "--delay": delay } },
    monitor,
    h("a", { class: "agent-ident", href: `#/agent/${agent.id}/impostazioni` },
      avatar(agent),
      h("span", { class: "grow" }, h("b", {}, raw(agent.name)), h("small", { title: modelLabel(agent.model) }, modelLabel(agent.model, { short: true }))),
      icon("next", "chev")),
    h("div", { class: "badges" },
      badge(agent.enabled ? "In onda" : "Muto", agent.enabled ? "on" : "", "radio"),
      badge(running ? "Desktop" : "Spento", running ? "on" : "", "monitor"),
      platformBadges(agent),
      badge(String(routines), routines ? "on" : "", "clock"),
      badge(String(agent.memoryCount), agent.memoryCount ? "on" : "", "book")),
    h("div", { class: "agent-actions" },
      btn("Chat", { icon: "chat", href: `#/agent/${agent.id}/chat`, cls: "sm" }),
      btn("Desktop", { icon: "monitor", href: `#/agent/${agent.id}/desktop`, cls: "sm" }),
      btn("", { icon: "bulb", href: `#/agent/${agent.id}/ragionamento`, cls: "sm", title: "Ragionamento" })));
}

function costLabel(items) {
  const totals = new Map();
  let estimated = false, partial = false;
  for (const item of items) {
    partial ||= Boolean(item.meter?.unpriced || (!item.meter?.costs?.length && /^(deepseek|orcarouter)\//.test(item.model || "")));
    for (const cost of item.meter?.costs || []) {
      const total = totals.get(cost.currency) || { amount: 0, max: 0 };
      total.amount += cost.amount; total.max += cost.maxAmount ?? cost.amount;
      totals.set(cost.currency, total); estimated ||= cost.estimated;
    }
  }
  if (!totals.size) return partial ? tr("Costo non disponibile") : "";
  const money = (amount, currency) => `${amount > 0 && amount < 0.0001 ? "<" : ""}${new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(amount > 0 && amount < 0.0001 ? 0.0001 : amount)} ${currency}`;
  const cost = [...totals].map(([currency, value]) => value.max > value.amount * 1.0000001 ? `${money(value.amount, currency)}–${money(value.max, currency)}` : money(value.amount, currency)).join(" + ");
  return tr(estimated ? "Costo stimato: {cost}" : "Costo: {cost}", { cost }) + (partial ? ` · ${tr("parziale")}` : "");
}

function usageLine(item) {
  const cost = costLabel([item]);
  const steps = item.meter?.modelSteps;
  const sources = [...new Set((item.meter?.costs || []).filter((cost) => cost.estimated).map((cost) => `${cost.source} (${cost.version})`))];
  return h("span", { class: "row-usage" },
    steps !== null && steps !== undefined ? h("span", {}, raw(`${item.meter?.unknownModelSteps ? "≥ " : ""}${tr(steps === 1 ? "1 passaggio del modello" : "{count} passaggi del modello", { count: steps })}`)) : null,
    cost ? h("span", { class: "usage-cost", title: sources.length ? tr("Stima dalle tariffe pubblicate. Un intervallo include le possibili fasce orarie; gli addebiti definitivi sono nel provider.") + " " + sources.join(", ") : undefined }, raw(cost)) : null);
}

function traceRow(trace, { withAgent = false } = {}) {
  const agent = S.data.agents.find((item) => item.id === trace.agentId);
  const [label, cls] = TRACE_STATUS[trace.status] || [trace.status, ""];
  const total = (trace.tokensIn || 0) + (trace.tokensOut || 0);
  const lead = withAgent && agent
    ? avatar(agent, "sm")
    : h("span", { class: "goal-total" }, h("b", {}, total ? shortTokens(total) : "—"), h("small", {}, "token"));
  const spent = total ? `${tr("{in} in · {out} out", { in: shortTokens(trace.tokensIn || 0), out: shortTokens(trace.tokensOut || 0) })} · ` : "";
  return h("a", { class: "row-link", href: `#/agent/${trace.agentId}/ragionamento/${trace.id}`, "data-key": trace.id },
    lead,
    h("span", { class: "grow" },
      h("span", { class: "row-meta" }, withAgent && agent ? h("b", {}, raw(agent.name)) : null, tag(TRACE_KIND[trace.kind] || trace.kind), tag(label, cls), raw(`${spent}${traceWhere(trace)} · ${fmtTime(trace.startedAt, true)} · ${duration(trace)}`)),
      usageLine(trace),
      h("span", { class: "row-text" }, trace.error || trace.output ? raw(trace.error || trace.output) : trace.status === "running" ? "…" : "(niente)"),
      trace.tools?.length ? h("span", { class: "row-tools" }, trace.tools.map((tool) => h("span", {}, icon("tool"), tool))) : null),
    icon("next", "chev"));
}

const BANCO_TABS = [
  ["panoramica", "Panoramica", "grid"],
  ["attivita", "Attività", "pulse"],
  ["ragionamenti", "Ultimi ragionamenti", "bulb"],
];

/**
 * Children that did not change stay the same nodes: only the ones whose content differs are
 * swapped, matched by `data-key`. A redraw then moves nothing the reader is looking at.
 */
function patchChildren(container, nodes) {
  const current = [...container.children];
  const byKey = new Map(current.map((node) => [node.dataset.key, node]));
  const next = nodes.map((node) => {
    const previous = byKey.get(node.dataset.key);
    return previous?.isEqualNode(node) ? previous : node;
  });
  if (next.length === current.length && next.every((node, index) => node.dataset.key === current[index].dataset.key)) {
    next.forEach((node, index) => { if (node !== current[index]) current[index].replaceWith(node); });
  } else container.replaceChildren(...next);
}

/** Puts `next` in place of `node` only when it reads differently. */
function patchNode(node, next) {
  if (!node.isEqualNode(next)) node.replaceWith(next);
  return node.isConnected ? node : next;
}

function bancoStats() {
  const agents = S.data.agents;
  const desktops = agents.filter((agent) => agent.box?.running).length;
  const active = S.data.routines.filter((routine) => routine.enabled);
  const next = active.filter((routine) => routine.nextRunAt).sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt))[0];
  return h("div", { class: "stats banco-stats" },
    statCard({ icon: "radio", value: `${agents.filter((agent) => agent.enabled).length}/${agents.length}`, label: "agenti in onda", href: "#/agenti" }),
    statCard({ icon: "monitor", value: desktops, label: "desktop accesi" }),
    statCard({ icon: "clock", value: active.length, label: "attività programmate", sub: next ? tr("prossima {time} · {name}", { time: fmtTime(next.nextRunAt), name: agents.find((agent) => agent.id === next.agentId)?.name || "" }) : "" }));
}

function bancoAgents(previous) {
  const agents = S.data.agents;
  if (!agents.length) return empty("users", "Ancora nessun agente.", btn("Crea il primo", { icon: "plus", href: "#/new", cls: "primary" }));
  const cards = [...(previous?.querySelectorAll(".agent-card") || [])];
  const shots = new Map(cards.map((card) => {
    const monitor = card.querySelector(".monitor");
    return [card.dataset.key, monitor?.querySelector("img")?.getAttribute("src") || (monitor?.hasAttribute("data-lost") ? LOST_SIGNAL : "")];
  }));
  // A card keeps the entrance delay it was drawn with, so a new order only moves it.
  const delays = new Map(cards.map((card) => [card.dataset.key, card.style.getPropertyValue("--delay")]));
  return h("div", { class: "agent-grid" }, agents.map((agent, index) => agentCard(agent, index, { shot: shots.get(agent.id), ...(previous && { delay: delays.get(agent.id) || "0ms" }) })));
}

/**
 * A fresh desktop picture replaces the old one only once it has loaded: no empty frame in between.
 * A desktop that lost its signal is asked again, and its picture comes back the same way.
 */
function refreshDesktopShots() {
  for (const card of document.querySelectorAll(".agent-card")) {
    const monitor = card.querySelector(".monitor"), img = monitor?.querySelector("img");
    if (!img && !monitor?.hasAttribute("data-lost")) continue;
    const fresh = h("img", { alt: "", src: `/api/agents/${card.dataset.key}/box/screenshot?t=${Date.now()}` });
    fresh.addEventListener("load", () => {
      if (!monitor.isConnected) return;
      monitor.removeAttribute("data-lost");
      if (img?.isConnected) img.replaceWith(fresh); else monitor.replaceChildren(fresh);
    }, { once: true });
  }
}

async function renderDashboard() {
  let current = BANCO_TABS.some(([key]) => key === route()[1]) ? route()[1] : "panoramica";
  let stats = bancoStats(), roster = bancoAgents(), notices = banners() || h("div", { class: "banners", hidden: true });
  // The owner sees what is left on the disk right under the figures, with the manual cleanup.
  const disk = S.data.currentUser?.role === "owner" && !S.data.preview ? storagePane("banco") : null;
  const agentsBody = h("div", { class: "banco-roster" }, roster);
  const traces = h("div", { class: "banco-traces" }, skeleton());
  const panes = new Map([
    ["panoramica", [notices, stats, disk,
      panel({ icon: "users", title: "Agenti", hint: "Ognuno con il suo cervello, la sua memoria e il suo computer.", actions: btn("", { icon: "plus", href: "#/new", title: "Nuovo agente" }) }, agentsBody)]],
    ["attivita", [panel({ icon: "pulse", title: "Attività", hint: "Tutto quello che succede, in diretta.", cls: "teletype" }, feed())]],
    ["ragionamenti", [panel({ icon: "bulb", title: "Ultimi ragionamenti", hint: "Cosa hanno pensato e fatto, turno per turno." }, traces)]],
  ].map(([key, content]) => [key, h("section", { class: "stack banco-pane", role: "tabpanel", id: `banco-${key}`, "aria-labelledby": `banco-tab-${key}` }, content)]));
  const tabs = new Map(BANCO_TABS.map(([key, label, name]) => [key, h("a", {
    href: key === "panoramica" ? "#/banco" : `#/banco/${key}`, id: `banco-tab-${key}`, role: "tab", "aria-controls": `banco-${key}`,
    onclick: (event) => { event.preventDefault(); show(key); },
  }, icon(name), h("span", {}, label))]));
  const root = h("div", { class: "stack banco" },
    h("nav", { class: "tabs banco-tabs", role: "tablist", "aria-label": "Sezioni del Banco" }, [...tabs.values()]),
    requestsStrip(),
    [...panes.values()]);
  let tracesLoaded = false;
  const loadTraces = async () => {
    const recent = await guard(api("/api/traces?limit=20"));
    if (!traces.isConnected || !recent) return;
    const body = recent.length ? h("div", { class: "rows" }, recent.map((trace) => traceRow(trace, { withAgent: true }))) : empty("bulb", "Nessun turno ancora.");
    const rows = traces.querySelector(".rows");
    if (tracesLoaded && rows && body.className === "rows") patchChildren(rows, [...body.children]);
    else traces.replaceChildren(body);
    tracesLoaded = true;
  };
  function show(key) {
    current = key;
    for (const [id, pane] of panes) pane.hidden = id !== key;
    for (const [id, tab] of tabs) { tab.className = id === key ? "active" : ""; tab.setAttribute("aria-selected", String(id === key)); }
    history.replaceState(null, "", key === "panoramica" ? "#/banco" : `#/banco/${key}`);
    if (key === "ragionamenti") void loadTraces();
  }
  shell([root], { title: "Banco" });
  show(current);
  if (disk) void disk.load();
  // Live state reaches the page in place: the open tab, the scroll and every unchanged node stay put.
  S.bancoRefresh = () => {
    if (!root.isConnected) return false;
    stats = patchNode(stats, bancoStats());
    notices = patchNode(notices, banners() || h("div", { class: "banners", hidden: true }));
    const nextRoster = bancoAgents(roster);
    if (roster.classList.contains("agent-grid") && nextRoster.classList.contains("agent-grid")) {
      // The cards came in once with the page; a card that changes later does not rise again.
      roster.classList.add("settled");
      patchChildren(roster, [...nextRoster.children]);
    } else roster = patchNode(roster, nextRoster);
    if (current === "ragionamenti") void loadTraces();
    return true;
  };
  S.timers.push(setInterval(() => { if (!document.hidden) refreshDesktopShots(); }, 20000));
  S.timers.push(setInterval(() => { if (!document.hidden) scheduleRefresh(); }, 30000));
}

/* ---------- token heatmap ---------- */
const MONTH_FORMAT = new Intl.DateTimeFormat(LOCALE, { month: "short", timeZone: "UTC" });
const MONTHS = Array.from({ length: 12 }, (_, month) => MONTH_FORMAT.format(new Date(Date.UTC(2020, month, 1))).replace(/\.$/, ""));
const TOKEN_FORMAT = [0, 1].map((digits) => new Intl.NumberFormat(LOCALE, { minimumFractionDigits: digits, maximumFractionDigits: digits }));

function shortTokens(n) {
  if (n >= 1e9) return `${TOKEN_FORMAT[1].format(n / 1e9)}B`;
  if (n >= 1e6) return `${TOKEN_FORMAT[1].format(n / 1e6)}M`;
  if (n >= 1e3) return `${TOKEN_FORMAT[n >= 1e4 ? 0 : 1].format(n / 1e3)}k`;
  return String(n);
}

function tokenTotal(count) {
  return count === 1 ? "1 token" : tr("{count} token", { count: shortTokens(count) });
}

/** Only recorded history: no empty year before the first use. */
function heatDays(today, firstDay) {
  const end = new Date(`${today}T12:00:00Z`);
  const start = new Date(`${firstDay}T12:00:00Z`);
  const days = [];
  for (let at = new Date(start); at <= end; at.setUTCDate(at.getUTCDate() + 1)) {
    days.push({ key: at.toISOString().slice(0, 10), date: new Date(at) });
  }
  return days;
}

/**
 * Recorded days, a square each, darker to brighter with what was spent. The
 * scale is relative to the busiest day: providers count tokens so differently
 * that an absolute scale would say nothing.
 */
function heatmap(byDay, { today, label = "" } = {}) {
  const firstDay = [...byDay.keys()].filter((day) => day <= today && byDay.get(day)?.tokens > 0).sort()[0];
  if (!firstDay) return empty("chart", "Ancora nessun consumo.");
  const days = heatDays(today, firstDay);
  const peak = Math.max(1, ...days.map((day) => byDay.get(day.key)?.tokens || 0));
  const readout = h("p", { class: "heat-readout" }, label || "\u00a0");
  const tell = (text) => { readout.textContent = text || label || "\u00a0"; };
  const offset = (days[0].date.getUTCDay() + 6) % 7;
  const columns = Math.ceil((days.length + offset) / 7);
  const months = h("div", { class: "heat-months", vars: { "--weeks": String(columns) } });
  const grid = h("div", { class: "heat-grid", vars: { "--weeks": String(columns), "--rows": String(Math.min(7, days.length + offset)) } });
  for (let index = 0; index < offset; index += 1) grid.append(h("i", { class: "heat-cell blank", "aria-hidden": "true" }));
  let lastMonth = -1;
  let labelled = -9;
  for (let index = 0; index < days.length; index += 1) {
    const day = days[index];
    if (index === 0 || (index + offset) % 7 === 0) {
      const column = Math.floor((index + offset) / 7);
      const month = day.date.getUTCMonth();
      // A label needs room: two months whose columns are close would print over each other.
      const show = month !== lastMonth && column - labelled >= 3;
      if (show) labelled = column;
      months.append(h("span", { class: "heat-month" }, show ? MONTHS[month] : ""));
      lastMonth = month;
    }
    const spent = byDay.get(day.key);
    const tokens = spent?.tokens || 0;
    // Five steps, so a quiet day still shows against an empty one.
    const level = !tokens ? 0 : Math.min(4, 1 + Math.floor((tokens / peak) * 3.999));
    const when = `${day.date.getUTCDate()} ${MONTHS[day.date.getUTCMonth()]}`;
    const text = tokens
      ? `${when} · ${tokenTotal(tokens)} · ${spent.turns} ${tr(spent.turns === 1 ? "turno" : "turni")}`
      : `${when} · ${tr("niente")}`;
    grid.append(h("i", {
      class: `heat-cell l${level}`, title: text, "data-day": day.key,
      onpointerenter: () => tell(text),
      onclick: () => tell(text),
    }));
  }
  const scroll = h("div", { class: "heat-scroll" }, h("div", { class: "heat-plot" }, months, grid));
  const dateFormat = new Intl.DateTimeFormat(LOCALE, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const range = firstDay === today ? dateFormat.format(days[0].date) : `${dateFormat.format(days[0].date)} – ${dateFormat.format(days.at(-1).date)}`;
  return h("div", { class: "heat" }, h("p", { class: "heat-range" }, range), scroll, readout);
}

/** The scale, said once for the whole panel instead of under every agent. */
function heatLegend() {
  return h("span", { class: "heat-legend" }, h("small", {}, tr("meno")),
    ...[0, 1, 2, 3, 4].map((level) => h("i", { class: `heat-cell l${level}` })), h("small", {}, tr("pi\u00f9")));
}

/** Daily totals: one map for everyone, one per agent. */
function foldUsage(rows) {
  const all = new Map();
  const byAgent = new Map();
  for (const row of rows || []) {
    const tokens = (row.tokensIn || 0) + (row.tokensOut || 0);
    const total = all.get(row.day) || { tokens: 0, turns: 0 };
    total.tokens += tokens;
    total.turns += row.turns || 0;
    all.set(row.day, total);
    const mine = byAgent.get(row.agentId) || new Map();
    mine.set(row.day, { tokens, turns: row.turns || 0 });
    byAgent.set(row.agentId, mine);
  }
  return { all, byAgent };
}

function usagePanels(agents) {
  const global = h("div", { class: "heat-wrap" }, skeleton("heat"));
  const individual = h("div", { class: "heat-wrap" }, agents.map(() => skeleton("heat")));
  if (!agents.length) individual.append(empty("users", "Ancora nessun agente."));
  api("/api/usage").then((data) => {
    if (!global.isConnected) return;
    const { all, byAgent } = foldUsage(data.usage);
    const spent = [...all.values()].reduce((sum, day) => sum + day.tokens, 0);
    global.replaceChildren(
      h("div", { class: "heat-block" },
        h("div", { class: "heat-head" }, h("b", {}, tr("Tutti insieme")), h("span", { class: "heat-total" }, tokenTotal(spent))),
        heatmap(all, { today: data.today, label: tr("Un quadrato per giorno: tocca per vedere quanto.") })));
    if (agents.length) individual.replaceChildren(...agents.map((agent) => {
      const mine = byAgent.get(agent.id) || new Map();
      const total = [...mine.values()].reduce((sum, day) => sum + day.tokens, 0);
      return h("div", { class: "heat-block" },
        h("div", { class: "heat-head" }, avatar(agent), h("b", {}, raw(agent.name)), h("span", { class: "heat-total" }, tokenTotal(total))),
        heatmap(mine, { today: data.today, label: modelLabel(agent.model, { short: true }) }));
    }));
    const align = (chart) => { if (chart.isConnected) chart.scrollLeft = chart.scrollWidth; };
    if (typeof ResizeObserver !== "undefined") S.heatObserver = new ResizeObserver((entries) => entries.forEach(({ target }) => align(target)));
    for (const body of [global, individual]) for (const chart of body.querySelectorAll(".heat-scroll")) {
      align(chart);
      S.heatObserver?.observe(chart);
    }
  }).catch(() => {
    for (const body of [global, individual]) body.replaceChildren(h("p", { class: "muted" }, "Consumi non disponibili."));
  });
  return { global, individual };
}

/** Whether a model runs on a provider's account: its own CLI, or Hermes and Pi through Kimi's. */
function runsOnAccount(model, provider) {
  const id = String(model || ""), parts = id.split("/");
  return id.startsWith(`${provider}/`) || (provider === "kimi" && (parts[0] === "hermes" || parts[0] === "pi") && parts[1] === "kimi" && parts.length > 2);
}

function quotaAgents(record) {
  return S.data.agents.filter((agent) => {
    const model = agent.model || S.data.settings?.defaultModel;
    if (record.server && record.provider === "martllm") return hermesBackendOf(model) === "martllm" && !agent.credentialId;
    return runsOnAccount(model, record.provider) && (record.server || agent.subscriptionId === record.id || (record.resident && !agent.subscriptionId));
  });
}

function quotaAccounts() {
  return [...new Map([...(S.data.quotaAccounts || S.data.subscriptions || []), ...(S.data.providerUsage || [])].map((record) => [record.id, record])).values()]
    .filter((record) => record.status === "ready" && record.installed !== false && record.usage?.issue !== "AUTH_REQUIRED"
      && (!record.resident || S.data.settings?.useResidentSubscriptions) && (!record.resident || quotaAgents(record).length));
}

function quotaSignature(records) {
  return JSON.stringify([S.data.currentUser?.id, records.map(({ id, provider, label, email }) => [id, provider, label, email]), S.data.agents.map(({ id, name, model, subscriptionId, credentialId }) => [id, name, model, subscriptionId, credentialId])]);
}

function subscriptionUsagePanel() {
  const records = quotaAccounts(), signature = quotaSignature(records);
  if (!records.length) { S.quotaPanel = null; return { node: null, start: () => {} }; }
  if (S.quotaPanel?.signature === signature) { S.quotaPanel.apply(records); return S.quotaPanel; }
  const body = h("div", { class: "quota-accounts" });
  const tabs = h("div", { class: "quota-tabs", role: "tablist", "aria-label": "Abbonamenti" });
  const slots = new Map(), snapshots = new Map(), buttons = new Map();
  const labels = { claude: "Claude", codex: "ChatGPT", gemini: "Gemini", grok: "Grok", muse: "Muse", kimi: "Kimi", qwen: "Qwen", mistral: "Mistral", pi: "Pi", ollama: "Ollama", deepseek: "DeepSeek", martllm: "MartLLM" };
  const names = { ...SUBSCRIPTION_NAMES, ollama: "Ollama Cloud", deepseek: "DeepSeek API", martllm: "MartLLM" };
  const date = (value) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString(LOCALE, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
  const foot = (data) => [h("span", {}, data.fetchedAt ? tr("Lettura {date}", { date: date(data.fetchedAt) }) : tr("Nessuna lettura disponibile")),
    data.nextCheckAt ? h("span", {}, tr("Prossima verifica {date}", { date: date(data.nextCheckAt) })) : null].filter(Boolean);
  const paint = (record, data) => {
    const previous = snapshots.get(record.id);
    if (snapshots.has(record.id) && JSON.stringify(snapshots.get(record.id)) === JSON.stringify(data)) return;
    snapshots.set(record.id, data);
    const slot = slots.get(record.id), windows = data?.windows || [], balances = data?.balances || [];
    if (previous && data && ["windows", "balances", "state", "issue", "stale"].every((key) => JSON.stringify(previous[key]) === JSON.stringify(data[key]))) {
      slot.querySelector(".quota-foot")?.replaceChildren(...foot(data));
      return;
    }
    const loading = !data || data.state === "loading";
    const issues = { connecting: "Collegamento in corso…", AUTH_REQUIRED: "Accesso da verificare in Impostazioni.", RATE_LIMITED: "Il provider richiede una pausa prima della prossima lettura.", "no-data": "Il provider non ha restituito le percentuali.", unavailable: "Consumi temporaneamente non disponibili.", UNSUPPORTED: "Questo account non espone le percentuali." };
    const stale = data?.stale || windows.some((item) => item.resetsAt && Date.parse(item.resetsAt) <= Date.now());
    const state = loading ? h("div", { class: "quota-status", role: "status" }, h("span", { class: "subscription-spinner", "aria-hidden": "true" }), "Lettura delle quote…")
      : data.state !== "ready" || stale ? h("p", { class: "quota-status muted", role: "status" }, issues[data.issue] || (stale ? "Ultima lettura; in attesa di aggiornamento." : "In attesa del servizio quote.")) : null;
    const assigned = quotaAgents(record);
    slot.setAttribute("aria-busy", loading ? "true" : "false");
    slot.replaceChildren(...[
      h("header", { class: "quota-account-head" },
        h("div", { class: "grow" }, h("h3", {}, raw(record.label || names[record.provider])),
          h("p", {}, raw(record.email || names[record.provider]), assigned.length ? raw(` · ${assigned.map((agent) => agent.name).join(", ")}`) : null)),
        badge(record.server ? tr("Account dello spazio") : !assigned.length ? tr("Nessun agente") : assigned.length === 1 ? tr("1 agente") : tr("{count} agenti", { count: assigned.length }))),
      windows.length ? h("div", { class: `quota-windows${stale ? " stale" : ""}` }, windows.map((item) => {
        if (item.state) {
          // Qwen publishes no percentage: its plan, and whether the credits are there or used up until the reset.
          const out = item.state === "exhausted", plan = item.plan || record.plan;
          const label = item.kind === "weekly" ? tr("Settimana") : tr("Crediti");
          return h("div", { class: `quota-window quota-window-state${out ? " exhausted" : ""}` },
            h("div", { class: "quota-window-label" }, h("span", {}, plan ? tr("Piano {plan}", { plan: subscriptionPlanLabel(plan) }) : tr("Tutti i modelli")),
              h("strong", { class: "quota-state" }, out ? tr("Esaurita") : tr("Disponibile"))),
            h("div", { class: "quota-window-meta" }, h("span", {}, label),
              h("span", { title: item.resetsAt || "" }, out ? item.resetsAt ? tr("Fino a {date}", { date: date(item.resetsAt) }) : tr("Reset non indicato da Qwen") : tr("Qwen non pubblica la percentuale"))));
        }
        const available = 100 - Math.min(100, Math.max(0, Number(item.usedPercent) || 0));
        const label = item.kind === "weekly" ? tr("Settimana") : item.kind === "monthly" ? tr("Mese") : item.kind === "session" ? tr("Sessione · 5 ore") : tr("Finestra · {minutes} min", { minutes: item.minutes || "—" });
        const percent = `${available.toLocaleString(LOCALE, { maximumFractionDigits: 1 })}%`;
        return h("div", { class: `quota-window${available <= 0 ? " exhausted" : available <= 20 ? " low" : ""}` },
          h("div", { class: "quota-window-label" }, h("span", {}, item.group ? raw(item.group) : record.provider === "gemini" ? "Gemini" : tr("Tutti i modelli")), h("strong", {}, raw(percent), h("small", {}, "disponibile"))),
          h("progress", { class: "quota-meter", value: available, max: 100, "aria-label": tr("{model} · {window}: {percent} disponibile", { model: item.group || names[record.provider], window: label, percent }) }),
          h("div", { class: "quota-window-meta" }, h("span", {}, label), h("span", { title: item.resetsAt || "" }, item.resetsAt ? tr("Reset {date}", { date: date(item.resetsAt) }) : tr("Reset non disponibile"))));
      })) : null,
      balances.length ? h("div", { class: "quota-balances" }, balances.map((item) => {
        const label = { total: "Saldo disponibile", granted: "Bonus", "topped-up": "Ricariche", included: "Credito incluso", allowance: "Plafond mensile", purchased: "Credito acquistato" }[item.kind];
        return h("div", { class: `quota-balance${item.kind === "total" && Number(item.amount) <= 0 ? " empty" : ""}` }, h("span", {}, label),
          h("strong", {}, raw(Number(item.amount).toLocaleString(LOCALE, { style: "currency", currency: item.currency, currencyDisplay: "code", minimumFractionDigits: 2, maximumFractionDigits: 6 }))));
      })) : null, state,
      data ? h("footer", { class: "quota-foot" }, foot(data)) : null].filter(Boolean));
  };
  const select = (id) => {
    S.quotaAccount = id;
    for (const [key, slot] of slots) { slot.hidden = key !== id; buttons.get(key).classList.toggle("active", key === id); buttons.get(key).setAttribute("aria-selected", key === id ? "true" : "false"); buttons.get(key).setAttribute("tabindex", key === id ? "0" : "-1"); }
    if (tabs.scrollWidth > tabs.clientWidth) requestAnimationFrame(() => revealSelection(tabs));
  };
  for (const record of records) {
    const title = `${labels[record.provider]} · ${record.label}${record.email ? ` · ${record.email}` : ""}`;
    const duplicates = records.filter((item) => item.provider === record.provider);
    const identity = duplicates.length > 1 ? record.email || record.label : "";
    const button = h("button", { class: "quota-tab", type: "button", role: "tab", id: `quota-tab-${record.id}`, "aria-controls": `quota-${record.id}`, "aria-label": title, title,
      onclick: () => select(record.id), onkeydown: (event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const at = records.findIndex((item) => item.id === record.id), next = event.key === "Home" ? 0 : event.key === "End" ? records.length - 1 : (at + (event.key === "ArrowLeft" ? -1 : 1) + records.length) % records.length;
        select(records[next].id); buttons.get(records[next].id).focus();
      } }, icon(SUBSCRIPTION_ICONS[record.provider] || "chip"),
      h("span", { class: "quota-tab-label" }, h("span", {}, raw(labels[record.provider])), identity ? h("small", { class: "quota-tab-account" }, raw(identity)) : null));
    const slot = h("article", { class: "quota-account", id: `quota-${record.id}`, role: "tabpanel", "aria-labelledby": `quota-tab-${record.id}`, "data-subscription": record.id });
    slots.set(record.id, slot); buttons.set(record.id, button); body.append(slot); tabs.append(button); paint(record, record.usage);
  }
  if (records.length) select(records.some((record) => record.id === S.quotaAccount) ? S.quotaAccount : records[0].id);
  else body.append(empty("chart", "Nessun abbonamento attivo.", btn("Collega un account", { href: "#/impostazioni/collegamenti" })));
  let pending = null, requested = false, checkedAt = 0;
  const update = () => {
    if (!body.isConnected || !records.length) return Promise.resolve();
    requested = true;
    if (pending) return pending;
    pending = (async () => {
      do {
        requested = false; checkedAt = Date.now();
        await Promise.all(records.map(async (record) => {
          try { const data = await api(record.server ? `/api/providers/${record.provider}/usage` : `/api/subscriptions/${record.id}/usage`); if (body.isConnected) { const current = [...(S.data.quotaAccounts || S.data.subscriptions || []), ...(S.data.providerUsage || [])].find((item) => item.id === record.id); if (current) current.usage = data; paint(record, data); } }
          catch { if (body.isConnected) paint(record, { ...snapshots.get(record.id), state: "error", issue: "unavailable", stale: true }); }
        }));
      } while (requested && body.isConnected);
    })().finally(() => { pending = null; if (body.isConnected && quotaSignature(quotaAccounts()) !== signature) renderAgents(); });
    return pending;
  };
  const node = panel({ icon: "chart", title: "Quote e saldi", hint: "Aggiornamento ogni minuto.", cls: "subscription-usage" }, records.length ? tabs : null, body);
  node.refreshQuota = update;
  S.quotaPanel = { signature, node, refresh: update, apply: (updated) => {
    if (node.isConnected && quotaSignature(quotaAccounts()) !== signature) { renderAgents(); return; }
    for (const record of updated) if (slots.has(record.id)) paint(record, record.usage);
  },
    start: () => { if (Date.now() - checkedAt >= 60000) void update(); if (tabs.scrollWidth > tabs.clientWidth) requestAnimationFrame(() => revealSelection(tabs)); S.timers.push(setInterval(update, 60000)); } };
  return S.quotaPanel;
}

function usageOverviewMode() {
  if (S.usageView) return S.usageView;
  try { return localStorage.getItem("cora.usageView") === "quotas" ? "quotas" : "usage"; } catch { return "usage"; }
}

function usageOverview(usage, subscriptions) {
  const global = panel({ icon: "chart", title: "Consumi globali", hint: "Tutti gli agenti, giorno per giorno.", actions: heatLegend() }, usage.global);
  const quotas = subscriptions.node;
  // Each agent's heatmap only when asked for, from the top: a fresh page starts without it.
  const byAgent = panel({ icon: "users", title: "Consumi per agente", hint: "Quanti token spende ognuno, giorno per giorno.", actions: heatLegend(), cls: "agent-usage" }, usage.individual);
  byAgent.id = "agent-usage";
  const root = h("div", { class: "usage-overview" }, global, quotas, byAgent);
  const actionsOf = (node) => {
    let actions = node.querySelector(".panel-actions");
    if (!actions) { actions = h("div", { class: "panel-actions" }); node.querySelector(".panel-head").append(actions); }
    return actions;
  };
  const openers = [global, quotas].filter(Boolean).map((node) => {
    const actions = actionsOf(node);
    actions.querySelector(".agent-usage-toggle")?.remove();
    const button = btn("Per agente", { icon: "users", cls: "agent-usage-toggle", onclick: () => {
      S.agentUsageOpen = !S.agentUsageOpen;
      reveal();
      // The button stays in sight: scroll only when the opened panel would start below the fold.
      if (S.agentUsageOpen && byAgent.getBoundingClientRect?.().top > window.innerHeight - 96) byAgent.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    } });
    button.setAttribute("aria-controls", "agent-usage");
    actions.append(button); return button;
  });
  const reveal = () => {
    const open = Boolean(S.agentUsageOpen);
    byAgent.hidden = !open;
    for (const button of openers) {
      button.setAttribute("aria-expanded", String(open));
      button.setAttribute("title", tr(open ? "Nascondi consumi per agente" : "Mostra consumi per agente"));
    }
  };
  reveal();
  if (!quotas) return root;
  const switches = [global, quotas].map((node) => {
    const actions = actionsOf(node);
    actions.querySelector(".usage-toggle")?.remove();
    const button = btn("", { icon: "swap", cls: "ghost usage-toggle", title: "Alterna consumi e quote", onclick: () => {
      S.usageView = global.hidden ? "usage" : "quotas";
      try { localStorage.setItem("cora.usageView", S.usageView); } catch {}
      select(); switches[global.hidden ? 1 : 0].focus({ preventScroll: true });
    } });
    actions.append(button); return button;
  });
  const select = () => {
    const showQuotas = usageOverviewMode() === "quotas";
    global.hidden = showQuotas; quotas.hidden = !showQuotas;
    for (const button of switches) {
      button.setAttribute("aria-pressed", String(showQuotas));
      button.setAttribute("title", tr(showQuotas ? "Mostra consumi globali" : "Mostra quote e saldi"));
    }
    const rail = quotas.querySelector(".quota-tabs");
    if (showQuotas && rail.scrollWidth > rail.clientWidth) requestAnimationFrame(() => revealSelection(rail));
  };
  select(); return root;
}

function renderAgents() {
  const agents = S.data.agents;
  const usage = usagePanels(agents);
  const subscriptions = subscriptionUsagePanel();
  const heading = pageHead("Agenti"); heading.classList.add("agents-page-head");
  shell([
    heading,
    requestsStrip(),
    usageOverview(usage, subscriptions),
    panel({ icon: "users", title: "Gli agenti", cls: "agent-roster", actions: [btn("Importa", { icon: "upload", href: "#/importa", title: "Importa agente" }), btn("Nuovo agente", { icon: "plus", href: "#/new", cls: "primary", title: "Nuovo agente" })] },
      agents.length ? h("div", { class: "rows" }, agents.map((agent) => {
        // One platform: how it writes there; several: where it is.
        const kinds = agentPlatforms(agent);
        const account = kinds.length === 1 ? tr(agentAccount(agent, kinds[0])[0]) : kinds.length ? kinds.map((kind) => TRANSPORTS[kind].label).join(" + ") : tr("Solo pannello");
        return h("a", { class: "row-link", href: `#/agent/${agent.id}/impostazioni` },
          avatar(agent),
          h("span", { class: "grow" },
            h("span", { class: "row-title" }, raw(agent.name), agentDot(agent), agent.sealed ? badge("Sigillato", "", "lock") : null),
            h("span", { class: "row-meta" }, `${modelLabel(agent.model, { short: true })} · ${tr(agent.box?.running ? "desktop acceso" : "desktop spento")} · ${account.toLowerCase()}`)),
          icon("next", "chev"));
      })) : empty("users", "Ancora nessun agente.", btn("Crea il primo", { icon: "plus", href: "#/new", cls: "primary" }))),
  ], { title: "Agenti" });
  subscriptions.start();
}

/* ---------- agent ---------- */
const gbFromBytes = (value) => Math.round((Number(value) || 0) / 1e8) / 10;
const gbFromMib = (value) => Math.round((Number(value) || 0) / 102.4) / 10;

/** How much of a card a model needs: its weights plus room for the conversation. */
const VRAM_NEEDED = (size) => Number(size || 0) * 1.2;

// Under this a model has no weights here: an older Ollama lists the cloud ones it
// proxies without saying so, and promising they fit would be a lie.
const WEIGHTS_AT_LEAST = 100_000_000;

function fitOf(model, card, reclaimable = 0) {
  if (!card || !card.memoryTotal || !model.size || model.size < WEIGHTS_AT_LEAST) return null;
  const freeMib = card.memoryTotal - card.memoryUsed + reclaimable / 1_048_576;
  const neededMib = VRAM_NEEDED(model.size) / 1_048_576;
  if (neededMib <= freeMib) return { kind: "on", text: "entra" };
  // On an Apple M chip the card is the Mac's own memory: what frees it is closing apps.
  if (neededMib <= card.memoryTotal) return { kind: "warn", text: card.unified ? "stretta: chiudi qualche app per liberare memoria" : "stretta: libera la scheda" };
  return { kind: "err", text: card.unified ? "non entra nella memoria della GPU: girerebbe in parte sul processore" : "non entra: girerebbe sul processore" };
}

/**
 * What the card really took of a model that is loaded now: Ollama leaves on the
 * processor whatever did not fit, and even a tenth left behind costs most of the
 * speed, so anything short of all of it is a warning.
 */
function residencyOf(loaded, card) {
  if (!loaded.size) return null;
  const share = Math.round((loaded.vram / loaded.size) * 100);
  if (card?.unified) {
    if (share >= 99) return { kind: "on", text: tr("acceso, tutto sulla GPU") };
    return { kind: "warn", text: tr("acceso, {share}% sulla GPU: il resto gira sul processore", { share }) };
  }
  if (share >= 99) return { kind: "on", text: tr("acceso, tutto sulla scheda") };
  return { kind: "warn", text: tr("acceso, {share}% sulla scheda: il resto gira sul processore", { share }) };
}

/** What this machine runs models on (/api/hardware), shared by every chain: asked when a link opens on it, again after a download or an install. */
const MACHINE = { data: null, asking: null };
function loadMachine({ fresh = false } = {}) {
  if (MACHINE.asking && !fresh) return MACHINE.asking;
  const asking = api("/api/hardware").then((data) => {
    if (MACHINE.asking === asking) MACHINE.data = data || null;
    return MACHINE.data;
  }).catch(() => {
    if (MACHINE.asking === asking) MACHINE.asking = null;
    return MACHINE.data;
  });
  MACHINE.asking = asking;
  return asking;
}

// Downloads and installs report through the event stream: every block on the page that shows them hears it.
const OLLAMA_HEARD = { pull: new Set(), setup: new Set() };
// The outcome of a download outlives the block it was shown in: the chain is drawn again when the
// machine and the models are read, and without this the person never sees it finish.
const LAST_PULL = new Map();
function hearOllama(kind, node, fn) {
  const now = Date.now();
  // A link drawn again leaves its old block behind: that one stops listening once it is off the page.
  for (const ear of OLLAMA_HEARD[kind]) if (!ear.node.isConnected && now - ear.born > 1000) OLLAMA_HEARD[kind].delete(ear);
  OLLAMA_HEARD[kind].add({ node, fn, born: now });
}

/** The Ollama servers of this machine, its cards, and the server and card a link runs on: the first local one unless it chose another. */
function machineView(hardware, url = "") {
  const every = hardware?.hosts || [];
  const hosts = every.some((item) => item.local) ? every.filter((item) => item.local) : every;
  const cards = hardware?.gpus || [];
  const host = hosts.find((item) => item.url === url) || hosts[0] || null;
  const card = host?.gpu ? cards.find((item) => item.uuid === host.gpu) || null : cards.length === 1 ? cards[0] : null;
  // What Ollama holds for the model loaded now is not lost to the next one: it unloads.
  const held = (host?.loaded || []).reduce((sum, item) => sum + (item.vram || 0), 0);
  return { hardware, hosts, cards, host, card, held };
}

/** What a local model makes of this machine: the share the card took when it is loaded now, otherwise whether it fits. */
function verdictOf(name, size, view) {
  const loaded = (view.host?.loaded || []).find((item) => item.name === name);
  return loaded ? residencyOf(loaded, view.card) : fitOf({ size }, view.card, view.held);
}

/** The name Ollama knows a local model by, whichever harness runs it. */
const localName = (id) => String(id || "").replace(/^(ollama|hermes|pi\/local)\//, "");

/** The models a chosen Ollama server holds, written as the model list writes them. */
function hostModels(host, harness) {
  const prefix = { hermes: "hermes", pi: "pi/local" }[harness] || "ollama";
  const provider = prefix.split("/")[0];
  return (host?.models || []).filter((model) => model.local && model.completion).map((model) => ({
    id: `${prefix}/${model.name}`, provider, label: model.name, local: true, size: model.size,
    tools: model.tools, vision: model.vision, thinking: model.thinking,
    ...(harness === "hermes" && model.context > 0 && model.context < HERMES_MIN_CONTEXT ? { usable: false, reason: HERMES_TOO_SHORT } : {}),
  }));
}

/** The cards a local model runs on, with what each has free; the processor when there is none. */
function machineStrip({ hardware, hosts, cards, host, card, held }) {
  if (cards.length) {
    return h("div", { class: "card-strip" }, cards.map((item) => h("div", { class: "card-line" },
      icon("chip"),
      h("b", {}, raw(item.name)),
      card && item.uuid === card.uuid && cards.length > 1 ? badge("in uso da lui", "on", "check") : null,
      h("span", { class: "card-meta" },
        // Apple M: one memory for the Mac and its GPU, of which Metal lends the GPU a share.
        item.unified ? [raw(item.gpuCores ? tr("GPU {cores} core · memoria unificata {ram} GB", { cores: item.gpuCores, ram: gbFromMib(item.ram) }) : tr("memoria unificata {ram} GB", { ram: gbFromMib(item.ram) })), " · "] : null,
        raw(tr(item.unified ? "{free} GB liberi di {total} per i modelli" : "{free} GB liberi di {total}", { free: gbFromMib(item.memoryTotal - item.memoryUsed), total: gbFromMib(item.memoryTotal) })),
        // Without this the verdicts look wrong: a 9 GB model "fits" in 4.5 GB free
        // because the model loaded now is let go when the agent changes model.
        held && card && item.uuid === card.uuid ? [" · ", raw(tr("{held} GB al modello acceso, che si libera cambiando", { held: gbFromBytes(held) }))] : null,
        " · ", raw(tr("carico {load}%", { load: item.load }))))));
  }
  if (host?.local && hardware?.machine?.ram) {
    // No card to show: the machine itself, so the owner knows what a local model would run on.
    const machine = hardware.machine;
    return h("div", { class: "card-strip" }, h("div", { class: "card-line" },
      icon("chip"),
      h("b", {}, raw(machine.cpu || tr("Processore"))),
      h("span", { class: "card-meta" }, raw(tr("{cores} core · RAM {ram} GB", { cores: machine.cores, ram: gbFromMib(machine.ram) })))),
      h("small", { class: "muted" }, tr("Nessuna scheda dedicata: i modelli locali girano sul processore.")));
  }
  return hosts.length ? h("small", { class: "muted" }, "Nessuna scheda dedicata: i modelli locali girano sul processore.") : null;
}

/** No Ollama answering on this machine: whether it is missing or only off, and the owner's button that fixes it. */
function ollamaSetup(setup, onReady) {
  const action = setup.installed ? "start" : "install";
  const status = h("small", { class: "muted", role: "status" });
  const owner = S.data.currentUser?.role === "owner";
  const button = setup.installable && owner ? btn(action === "start" ? "Avvia Ollama" : "Installa Ollama", { icon: action === "start" ? "play" : "upgrade", cls: "primary sm", onclick: async () => {
    const question = action === "start"
      ? tr("Avvio Ollama su questa macchina? L'avanzamento lo vedi qui.")
      : tr("Installo Ollama su questa macchina con lo script ufficiale di ollama.com? L'avanzamento lo vedi qui.");
    if (!confirm(question)) return;
    button.disabled = true;
    status.textContent = tr("comincio…");
    const answer = await guard(api("/api/ollama/install", { method: "POST", body: { action } }), action === "start" ? tr("Avvio Ollama") : tr("Installo Ollama"));
    if (answer?.running) onReady();
    else if (answer?.already) status.textContent = tr("Ollama si sta già installando: l'avanzamento arriva qui.");
    else if (!answer?.started) button.disabled = false;
  } }) : null;
  hearOllama("setup", status, (event) => {
    if (event.done) {
      status.textContent = event.ok ? tr("Ollama {version} è acceso.", { version: event.version }) : tr("Ollama: {error}", { error: event.error });
      if (button) button.disabled = false;
      if (event.ok) onReady();
      return;
    }
    if (button) button.disabled = true;
    status.textContent = event.line;
  });
  const command = h("code", {}, setup.command || "curl -fsSL https://ollama.com/install.sh | sh");
  const how = button ? null
    : setup.installable ? h("span", {}, tr("Solo il proprietario dello spazio lo installa da qui."))
    : h("span", {}, tr("Sul server lancia:"), " ", command);
  return h("div", { class: "notice warn" }, icon("alert"), h("div", { class: "stack-sm" },
    h("span", {}, h("b", {}, setup.installed ? tr("Ollama è installato ma non è acceso.") : tr("Ollama non è installato.")), " ",
      tr("Serve per far girare i modelli su questa macchina.")),
    how,
    button ? h("span", {}, button) : null,
    status));
}

/**
 * The library's models this machine can hold, picked from a list and never typed: only those that
 * fit the card, the biggest that fits with room first, and how many more do not fit.
 */
function ollamaDownloads({ hardware, host, card, held }, { harness, onReady }) {
  const have = new Set((host?.models || []).filter((model) => model.local).map((model) => model.name));
  const wanted = (hardware?.catalog || []).filter((model) => !have.has(model.name) && !have.has(`${model.name}:latest`))
    .filter((model) => harness !== "hermes" || model.context >= HERMES_MIN_CONTEXT);
  const judged = wanted.map((model) => ({ model, fit: fitOf(model, card, held) }));
  const fits = judged.filter((item) => !item.fit || item.fit.kind !== "err");
  const tooBig = judged.length - fits.length;
  const roomy = fits.filter((item) => item.fit?.kind === "on");
  const suggested = roomy.length ? roomy[roomy.length - 1].model.name : "";
  const where = card?.name || host?.label || tr("questa macchina");
  const title = card?.unified ? "Da scaricare per questo Mac" : "Da scaricare per questa macchina";
  const note = tooBig ? h("small", { class: "muted" }, raw(tr("{count} modelli più grandi non entrano nella memoria di {card}.", { count: tooBig, card: where }))) : null;
  if (!fits.length) return note ? h("div", { class: "chain-downloads" }, h("span", { class: "label" }, title), note) : null;
  const ordered = [...fits.filter((item) => item.model.name === suggested), ...fits.filter((item) => item.model.name !== suggested)];
  const select = h("select", { "aria-label": title }, ordered.map(({ model, fit }) => h("option", {
    value: model.name, selected: model.name === suggested,
    "data-badges": JSON.stringify([...(model.name === suggested ? [["consigliato", "on"]] : []), ...(fit ? [[fit.text, fit.kind]] : [])]),
  }, raw(`${model.name} · ${tr("{size} GB · {about}", { size: gbFromBytes(model.size), about: tr(model.about) })}${model.vision ? tr(" · vede") : ""}${model.thinking ? tr(" · ragiona") : ""}`))));
  const status = h("small", { class: "muted", role: "status" });
  const pullKey = `${host?.url || ""}|${harness}`;
  status.textContent = LAST_PULL.get(pullKey) || "";
  const get = btn("Scarica", { icon: "download", cls: "primary sm", onclick: async () => {
    const name = select.value;
    if (!name || !host) return;
    if (!confirm(tr("Scarico {model} su {card}? Ollama lo installa e lo configura da sé; l'avanzamento lo vedi qui.", { model: name, card: where }))) return;
    LAST_PULL.delete(pullKey);
    get.disabled = true;
    status.textContent = tr("comincio…");
    if (!await guard(api("/api/ollama/pull", { method: "POST", body: { model: name, host: host.url } }), tr("Scarico {model}", { model: name }))) get.disabled = false;
  } });
  hearOllama("pull", status, (event) => {
    if (!host || event.host !== host.url) return;
    if (event.done) {
      const line = event.ok ? tr("{model} è pronto.", { model: event.model }) : tr("{model}: {error}", { model: event.model, error: event.error });
      LAST_PULL.set(pullKey, line);
      status.textContent = line;
      get.disabled = false;
      if (event.ok) onReady();
      return;
    }
    get.disabled = true;
    const percent = event.total ? Math.round((event.completed / event.total) * 100) : 0;
    status.textContent = `${event.model}: ${event.status}${event.total ? ` ${percent}%` : ""}`;
  });
  return h("div", { class: "chain-downloads" },
    h("span", { class: "label" }, title),
    h("div", { class: "input-row" }, searchSelect(select, { placeholder: "Cerca un modello" }), get),
    note, status);
}

/** Where a model runs. The two places are a real difference, not a label. */
const PLACES = {
  local: ["Su questa macchina", "I pesi stanno qui: niente esce, e la scheda decide la velocità."],
  cloud: ["Nel cloud", "Il modello gira altrove, con l'account o la chiave che hai collegato."],
};

/** The providers a harness can drive, reduced to the ones this instance actually has. */
const harnessProviders = (harness) => (HARNESSES[harness]?.providers || []).filter((provider) => S.data.providers?.[provider]);

/** A harness can think here when at least one of the things it drives is here. */
const harnessReady = (harness) => harnessProviders(harness).length > 0;

/** In one line, what to do so a harness can run here. */
const HARNESS_NEEDS = {
  claude: "Claude Code non è installato su questa macchina: installalo sul server con l'utente di Cora.",
  codex: "Codex non è installato su questa macchina: installalo sul server con l'utente di Cora.",
  grok: "Grok Build non è installato su questa macchina: installalo sul server con l'utente di Cora.",
  muse: "Muse Code non è installato su questa macchina: installalo sul server con l'utente di Cora.",
  gemini: "Antigravity CLI non è installato su questa macchina: installalo sul server con l'utente di Cora.",
  kimi: "Kimi Code non è installato su questa macchina: installalo sul server con l'utente di Cora (npm i -g @moonshot-ai/kimi-code).",
  qwen: "Qwen Code non è installato su questa macchina: installalo sul server con l'utente di Cora (npm i -g @qwen-code/qwen-code).",
  mistral: "Mistral Vibe non è installato su questa macchina: installalo dal pannello o sul server con l'utente di Cora (curl -LsSf https://mistral.ai/vibe/install.sh | bash).",
  pi: "Pi non è installato su questa macchina: installalo sul server con l'utente di Cora (npm i -g @earendil-works/pi-coding-agent).",
  hermes: "Hermes non è installato su questa macchina: installalo sul server con l'utente di Cora.",
  deepseek: "DeepSeek Harness ha bisogno di dsh sul server (npm i -g @deepseek-ai/dsh) e di una chiave DeepSeek: la tua, oppure quella dello space in Impostazioni → DeepSeek.",
  ollama: "Nessun Ollama su questa macchina e nessuna chiave Ollama Cloud.",
  orcarouter: "Nessuna chiave OrcaRouter.",
};

/**
 * What a harness that cannot think here is missing. Only asked when nothing it drives
 * is available: a missing router is not a reason to call Cora's harness broken.
 */
const harnessMissing = (harness) => (harnessReady(harness) ? [] : (HARNESSES[harness]?.providers || [])
  .map((provider) => tr(HARNESS_NEEDS[provider] || PROVIDER_HINTS[provider] || provider)));

/** Why a model id that nothing on this machine lists cannot be used. */
const MISSING_MODEL = "non è tra i modelli di questa macchina";
// Hermes turns away a model that holds less than this; the server says the same in the list.
const HERMES_MIN_CONTEXT = 64000;
const HERMES_TOO_SHORT = "troppo poco contesto per Hermes, che ne vuole almeno 64K";

/** The harnesses that run on someone's subscription: the account is part of the choice. */
const SUBSCRIPTION_HARNESSES = ["claude", "codex", "grok", "muse", "gemini", "kimi", "qwen", "mistral"];
/** Every account Settings lists, Pi's own sign-ins included. */
const ACCOUNT_HARNESSES = [...SUBSCRIPTION_HARNESSES, "pi"];

const modelsOf = (harness, place) => {
  const providers = harnessProviders(harness);
  return S.data.models.filter((model) => providers.includes(model.provider) && Boolean(model.local) === (place === "local"));
};

// This machine stays a place for Cora's harness while its Ollama is missing or off: that side offers to install it.
const placesOf = (harness) => ["local", "cloud"].filter((place) => modelsOf(harness, place).length || (place === "local" && harness === "cora" && S.data.providers?.ollamaLocal));

/** Where a model id lives, for reopening the panel on the side the agent is already on. */
function placeOfModel(id) {
  const known = S.data.models.find((item) => item.id === id);
  return known?.local ? "local" : "cloud";
}

/** A model this agent may actually be put on: it exists here, has tools, and can be reached. */
const usableModel = (id) => {
  const known = S.data.models.find((item) => item.id === id);
  return Boolean(known && known.tools !== false && known.usable !== false);
};

/**
 * The agent's brain, as two questions instead of one list: on the left who drives
 * the loop, on the right where that harness's model runs and which one it is.
 * A harness this machine cannot run says what it needs; it never falls back to a
 * default that belongs to a different one, and it cannot be saved half-chosen.
 */

/** Hermes or Pi on a keyed endpoint: `hermes|pi/ollama/<model>`, `hermes|pi/deepseek/<model>`, `hermes/martllm/<vendor>/<model>` or `hermes/mistral/<model>`. */
function hermesBackendOf(model) {
  const parts = String(model || "").split("/");
  if ((parts[0] !== "hermes" && parts[0] !== "pi") || parts.length < 3) return "";
  if (parts[0] === "hermes" && (parts[1] === "martllm" || parts[1] === "mistral")) return parts[1];
  return parts[1] === "ollama" || parts[1] === "deepseek" ? parts[1] : "";
}

/** What a keyed end is called in the Brain, and what its rows say they run on. */
const KEYED_ENDS = {
  ollama: { via: "Ollama Cloud", placeholder: "qwen3-coder:480b", empty: "Scrivi il nome del modello, oppure aspetta l'elenco della chiave.", slashes: false },
  deepseek: { via: "DeepSeek", placeholder: "deepseek-flash", empty: "I modelli compaiono appena la chiave risponde.", slashes: false },
  // MartLLM names keep their vendor: deepseek/deepseek-v4.1-flash.
  martllm: { via: "MartLLM", placeholder: "deepseek/deepseek-v4.1-flash", empty: "I modelli compaiono appena la chiave risponde.", slashes: true },
  mistral: { via: "Mistral", placeholder: "mistral-medium-latest", empty: "I modelli compaiono appena la chiave risponde.", slashes: false },
};

/** The key a model id needs: a keyed Hermes or Pi end, or DeepSeek Harness itself. */
function keyBackendOf(model) {
  const parts = String(model || "").split("/");
  if (parts[0] === "hermes" || parts[0] === "pi") return hermesBackendOf(model);
  return parts[0] === "deepseek" ? "deepseek" : "";
}

/** Pi's places that are an account it signs in to, and the service each one is. */
const PI_ACCOUNT_PLACES = { claude: "anthropic", chatgpt: "openai-codex" };

/** Where a Pi model runs: a key's end, Kimi's subscription, or a service Pi signed in to. */
function piPlaceOf(id) {
  const parts = String(id || "").split("/");
  if (parts[0] !== "pi") return "";
  if (parts[1] === "kimi" || parts[1] === "deepseek" || parts[1] === "ollama" || parts[1] === "local") return parts[1];
  return Object.keys(PI_ACCOUNT_PLACES).find((place) => PI_ACCOUNT_PLACES[place] === parts[1]) || "";
}

/** The account a brain needs: the CLI's own, Kimi's for Hermes or Pi on Kimi, or a Pi sign-in. */
function accountOf(harness, place) {
  if (SUBSCRIPTION_HARNESSES.includes(harness)) return { provider: harness, service: "" };
  if ((harness === "hermes" || harness === "pi") && place === "kimi") return { provider: "kimi", service: "" };
  if (harness === "pi" && PI_ACCOUNT_PLACES[place]) return { provider: "pi", service: PI_ACCOUNT_PLACES[place] };
  return { provider: "", service: "" };
}

function hermesPlaceOf(id) {
  if (String(id || "").startsWith("hermes/kimi/")) return "kimi";
  const backend = hermesBackendOf(id);
  if (backend) return backend;
  const rest = String(id || "").split("/").slice(1).join("/");
  if (rest.startsWith("orcarouter/")) return "orcarouter";
  const known = (S.data.models || []).find((item) => item.id === id);
  if (known?.provider === "hermes" && known.local === false) return "ollama";
  return "local";
}

const HERMES_PLACES = {
  local: ["Su questa macchina", "I pesi stanno qui: niente esce, e la scheda decide la velocità.", "chip"],
  ollama: ["Ollama Cloud", "I modelli cloud di Ollama, con la tua chiave o quella dello space.", "layers"],
  deepseek: ["DeepSeek", "I modelli DeepSeek, con la tua chiave o quella dello space.", "spark"],
  martllm: ["MartLLM", "I modelli del marketplace MartLLM, con la tua chiave o quella dello space.", "grid"],
  mistral: ["Mistral", "I modelli dell'API Mistral, con la tua chiave o quella dello space.", "spark"],
  orcarouter: ["OrcaRouter", "I modelli del router, con la chiave dello space.", "swap"],
  kimi: ["Kimi", "I modelli dell'abbonamento Kimi, con l'account scelto qui sotto.", "layers"],
};

/** Where Cora's own harness can find a model, while it has none yet. */
const CORA_PLACES = {
  local: ["Su questa macchina", "Ollama su questo computer: i pesi stanno qui e niente esce.", "chip"],
  ollama: ["Ollama Cloud", "I modelli cloud di Ollama, con la chiave dello space.", "layers"],
  orcarouter: ["OrcaRouter", "I modelli del router, con la chiave dello space.", "swap"],
};

const PI_PLACES = {
  local: ["Su questa macchina", "Ollama su questo computer: i pesi stanno qui e niente esce.", "chip"],
  deepseek: ["DeepSeek", "I modelli DeepSeek, con la tua chiave o quella dello space.", "spark"],
  ollama: ["Ollama Cloud", "I modelli cloud di Ollama, con la tua chiave o quella dello space.", "layers"],
  kimi: ["Kimi", "I modelli dell'abbonamento Kimi, con un account Kimi Code collegato.", "layers"],
  claude: ["Claude", "I modelli del tuo abbonamento Claude, con un account Pi collegato a Claude.", "spark"],
  chatgpt: ["ChatGPT", "I modelli del tuo abbonamento ChatGPT, con un account Pi collegato a ChatGPT.", "chip"],
};

/** A place wears its maker's logo, as the harness chips do; a place with no logo keeps its own icon. */
const PLACE_LOGOS = { ollama: "ollama", deepseek: "deepseek", mistral: "mistral", kimi: "kimi", claude: "claude", chatgpt: "openai" };
const placeMark = (book, key) => (PLACE_LOGOS[key] ? `brand:${PLACE_LOGOS[key]}` : book[key][2]);

function brainPanel(agent) {
  const fallback = S.data.settings.defaultModel || "";
  let harness = harnessOf(agent.model || fallback);
  let place = "";
  let chosen = agent.model || "";
  let hardware = null;
  let problem = "";
  // "" is the space key. A key_* id is the person's own key for that endpoint.
  // null means the person has not chosen yet: their own key if they have one, otherwise the space key.
  const keyChoice = { ollama: null, deepseek: null, martllm: null, mistral: null };
  const startedOn = keyBackendOf(agent.model);
  if (startedOn) keyChoice[startedOn] = agent.credentialId || "";
  const remoteModels = { ollama: [], deepseek: [], martllm: [], mistral: [] };
  const remoteStamp = { ollama: "", deepseek: "", martllm: "", mistral: "" };
  let remoteNote = "";
  let draftSecret = "";
  let draftLabel = "";
  const addOpen = { ollama: false, deepseek: false, martllm: false, mistral: false };
  // The key the agent runs on now, as saved: "" the space key, a key_* id its own, null not on this endpoint.
  const savedKey = (backend) => (startedOn === backend ? agent.credentialId || "" : null);
  let modelQuery = "";
  let queryFocused = false;
  const modelInput = h("input", { type: "hidden", name: "model", value: chosen });
  const hostInput = h("input", { type: "hidden", name: "ollamaHost", value: agent.ollamaHost || "" });
  const custom = h("input", {
    type: "text", name: "modelCustom", autocomplete: "off", autocapitalize: "off", spellcheck: "false",
    placeholder: "provider/modello, es. orcarouter/deepseek/deepseek-v4.1-flash",
  });
  const subscription = subscriptionPicker(agent.subscriptionId);
  const harnessInput = h("div", { class: "harness-pick", role: "radiogroup", "aria-label": "Harness" });
  const harnessHint = h("small", { class: "muted" });
  const right = h("div", { class: "stack-sm brain-side" });

  // The reasoning levels beside the picker follow the model it holds.
  const modelWatchers = [];
  const announceModel = () => { for (const watch of modelWatchers) watch(); };
  custom.addEventListener("input", () => {
    modelInput.disabled = Boolean(custom.value.trim());
    right.classList.toggle("dim", modelInput.disabled);
    announceModel();
  });

  const pick = (id) => {
    chosen = id;
    modelInput.value = id;
    modelInput.disabled = false;
    custom.value = "";
    problem = "";
    right.classList.remove("dim");
    drawRight();
    announceModel();
  };

  /** The model a harness opens on: the agent's own if it belongs here, else the first that works. */
  const opening = (key) => {
    if (agent.model && harnessOf(agent.model) === key && usableModel(agent.model)) return agent.model;
    if (fallback && harnessOf(fallback) === key && usableModel(fallback)) return "";
    for (const where of ["local", "cloud"]) {
      const first = modelsOf(key, where).find((model) => model.tools !== false && model.usable !== false);
      if (first) return first.id;
    }
    return null;
  };

  const chooseHarness = (key) => {
    if (key === harness) return;
    harness = key;
    const next = opening(key);
    chosen = next ?? "";
    modelInput.value = chosen;
    place = next ? placeOfModel(next) : next === "" ? placeOfModel(fallback) : "";
    problem = "";
    drawHarness();
    drawRight();
    announceModel();
  };
  function harnessCard(key) {
    const ready = harnessReady(key);
    const on = key === harness;
    const installing = harnessInstalling(key);
    const error = !ready && !installing ? harnessInfo(key)?.error : "";
    const version = harnessVersion(key);
    const maker = tr(HARNESS_MARKS[key]?.maker || "");
    // Cora's own harness is part of Cora: never shown as missing, only as waiting for a model.
    const builtIn = key === "cora";
    return h("div", { class: `harness-option${on ? " on" : ""}${ready || builtIn ? "" : " missing"}${installing ? " installing" : ""}`, "data-harness": key },
      h("button", { type: "button", class: "harness-choice", role: "radio", "aria-checked": String(on), title: [tr(HARNESSES[key].label), maker, builtIn ? tr("integrato") : version].filter(Boolean).join(" · "), onclick: () => chooseHarness(key) },
        harnessMark(key),
        h("span", { class: "harness-choice-text" },
          h("b", {}, tr(HARNESSES[key].label)),
          h("small", {}, raw([maker, builtIn ? tr("integrato") : version].filter(Boolean).join(" · ")))),
        on ? h("span", { class: "harness-check", "aria-hidden": "true" }, icon("check")) : h("span", { class: "harness-dot", "aria-hidden": "true" })),
      error ? h("small", { class: "harness-error" }, raw(error)) : null,
      ready ? null : h("div", { class: "harness-foot" }, harnessAction(key)));
  }

  function drawHarness() {
    // The ones this machine runs first, in their usual order; then the ones it still lacks.
    const keys = Object.keys(HARNESSES);
    const here = (key) => key === "cora" || harnessReady(key);
    const ready = keys.filter(here);
    const missing = keys.filter((key) => !here(key));
    const group = (label, list) => list.length
      ? h("div", { class: "harness-group" }, h("span", { class: "harness-group-label" }, tr(label), h("span", { class: "harness-count" }, String(list.length))), h("div", { class: "harness-grid" }, ...list.map(harnessCard)))
      : null;
    const later = group("Non ancora pronti", missing);
    harnessInput.replaceChildren(...[group("Pronti su questa macchina", ready),
      later ? h("details", { class: "harness-later", open: missing.includes(harness) ? "" : null }, h("summary", {}, tr("Altri harness ({count})", { count: missing.length })), later) : null].filter(Boolean));
    harnessHint.textContent = tr(HARNESSES[harness].hint);
  }

  function modelRow(model, { subtitle = "", fit = null, selected = false, quiet = false, sees = true }) {
    // Two ways a model cannot be used: no tools, or this machine cannot reach it. Both
    // disable the row; the reason is in words, and once only when a notice above says it.
    const blocked = model.tools === false ? tr("Senza strumenti un agente non può fare nulla")
      : model.usable === false ? tr(model.reason || "non disponibile su questa macchina") : "";
    return h("button", {
      type: "button", class: `row-link model-row${selected ? " on" : ""}`, role: "radio", "aria-checked": String(selected),
      disabled: Boolean(blocked), title: blocked,
      onclick: blocked ? undefined : () => pick(model.id),
    },
      h("div", { class: "row-text full" },
        h("span", { class: "row-title" }, raw(model.label || model.id), selected ? badge("scelto", "on", "check") : null),
        h("span", { class: "row-meta" },
          subtitle ? h("span", {}, raw(subtitle)) : null,
          fit ? badge(fit.text, fit.kind, fit.kind === "on" ? "check" : "alert") : null,
          model.vision && sees ? tag("vede") : null,
          model.tools === false ? tag("senza strumenti") : null,
          model.usable === false ? tag(quiet ? "da collegare" : model.reason || "non disponibile") : null)));
  }

  function defaultRow({ quiet = false } = {}) {
    // The default belongs to one harness and to one side: offering it anywhere else
    // is how "Predefinito (Ollama Cloud)" ended up under Claude Code.
    if (!fallback || harnessOf(fallback) !== harness || placeOfModel(fallback) !== place) return null;
    const known = S.data.models.find((item) => item.id === fallback) || { id: fallback, usable: false, reason: MISSING_MODEL };
    return modelRow({ ...known, id: "", label: tr("Predefinito dell'istanza") }, {
      subtitle: modelLabel(fallback), selected: !chosen, quiet,
    });
  }

  const byName = (a, b) => String(a.label || a.id).localeCompare(String(b.label || b.id), undefined, { numeric: true, sensitivity: "base" });

  /** A long list gets a search field above it; the filter hides rows, so typing never redraws the panel. */
  function modelList(models, rowOf, first = null) {
    const words = new Map();
    const rows = models.map((model) => {
      const row = rowOf(model);
      words.set(row, `${model.label || ""} ${model.id}`.toLowerCase());
      return row;
    });
    const list = h("div", { class: "rows", role: "radiogroup", "aria-label": "Modello" }, first, ...rows);
    if (rows.length <= 8) return [list];
    const none = h("small", { class: "muted model-search-none" }, "Nessun modello con questo nome.");
    const search = h("input", {
      type: "search", placeholder: "Cerca un modello", "aria-label": "Cerca un modello",
      autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: 120, value: modelQuery,
    });
    const apply = () => {
      const terms = modelQuery.toLowerCase().split(/\s+/).filter(Boolean);
      let shown = 0;
      for (const row of rows) {
        const hit = terms.every((term) => words.get(row).includes(term));
        row.hidden = !hit;
        if (hit) shown += 1;
      }
      none.hidden = shown > 0;
    };
    search.addEventListener("input", () => { modelQuery = search.value; apply(); });
    search.addEventListener("focus", () => { queryFocused = true; });
    search.addEventListener("blur", () => { queryFocused = false; });
    apply();
    // The list can redraw under the cursor when the key's catalog arrives: keep typing where it was.
    if (queryFocused) requestAnimationFrame(() => { search.focus(); search.setSelectionRange?.(search.value.length, search.value.length); });
    return [h("label", { class: "search model-search" }, icon("search"), search), list, none];
  }

  function cloudSide() {
    const out = [];
    const models = modelsOf(harness, "cloud");
    // An Ollama on this machine lists the cloud models whether or not it may run them.
    const cloud = S.data.ollamaCloud || {};
    const unpaired = !cloud.signedIn && models.some((model) => model.usable === false);
    if (unpaired) {
      out.push(h("div", { class: "notice warn" }, icon("alert"), h("div", { class: "stack-sm" },
        h("span", {}, h("b", {}, tr("Ollama Cloud non è collegato a questa macchina.")), " ",
          tr("I suoi modelli compaiono perché l'Ollama locale li elenca, ma rispondono solo dopo il collegamento.")),
        cloud.signinUrl ? h("span", {}, btn("Collega Ollama Cloud", { icon: "external", cls: "sm", href: cloud.signinUrl, target: "_blank" })) : null)));
    }
    // Under a subscription the provider is the harness itself: saying it on every row is noise.
    const subtitleOf = (model) => (SUBSCRIPTION_HARNESSES.includes(harness) ? "" : tr(model.via || PROVIDERS[model.provider] || model.provider));
    const sees = !models.every((model) => model.vision);
    // A subscription's models come in the provider's own order; the open catalogs are sorted by name.
    const listed = SUBSCRIPTION_HARNESSES.includes(harness) ? models : [...models].sort(byName);
    const first = defaultRow({ quiet: unpaired });
    if (!listed.length && !first) out.push(h("small", { class: "muted" }, tr("Nessun modello nel cloud per questo harness.")));
    else out.push(...modelList(listed, (model) => modelRow(model, { subtitle: subtitleOf(model), selected: model.id === chosen, quiet: unpaired, sees }), first));
    return out;
  }

  /** No Ollama answering here: say whether it is missing or only off, and offer to fix it. */
  function ollamaSetupNotice(setup) {
    const action = setup.installed ? "start" : "install";
    const status = h("small", { class: "muted", role: "status" });
    const owner = S.data.currentUser?.role === "owner";
    const button = setup.installable && owner ? btn(action === "start" ? "Avvia Ollama" : "Installa Ollama", { icon: action === "start" ? "play" : "upgrade", cls: "primary sm", onclick: async () => {
      const question = action === "start"
        ? tr("Avvio Ollama su questa macchina? L'avanzamento lo vedi qui.")
        : tr("Installo Ollama su questa macchina con lo script ufficiale di ollama.com? L'avanzamento lo vedi qui.");
      if (!confirm(question)) return;
      button.disabled = true;
      status.textContent = tr("comincio…");
      const answer = await guard(api("/api/ollama/install", { method: "POST", body: { action } }), action === "start" ? tr("Avvio Ollama") : tr("Installo Ollama"));
      if (answer?.running) loadHardware();
      else if (answer?.already) status.textContent = tr("Ollama si sta già installando: l'avanzamento arriva qui.");
      else if (!answer?.started) button.disabled = false;
    } }) : null;
    S.onSetup = (event) => {
      if (event.done) {
        status.textContent = event.ok ? tr("Ollama {version} è acceso.", { version: event.version }) : tr("Ollama: {error}", { error: event.error });
        if (button) button.disabled = false;
        if (event.ok) loadHardware();
        return;
      }
      if (button) button.disabled = true;
      status.textContent = event.line;
    };
    const command = h("code", {}, setup.command || "curl -fsSL https://ollama.com/install.sh | sh");
    const how = button ? null
      : setup.installable ? h("span", {}, tr("Solo il proprietario dello spazio lo installa da qui."))
      : h("span", {}, tr("Sul server lancia:"), " ", command);
    return [h("div", { class: "notice warn" }, icon("alert"), h("div", { class: "stack-sm" },
      h("span", {}, h("b", {}, setup.installed ? tr("Ollama è installato ma non è acceso.") : tr("Ollama non è installato.")), " ",
        tr("Serve per far girare i modelli su questa macchina.")),
      how,
      button ? h("span", {}, button) : null,
      status))];
  }

  function localSide() {
    if (!hardware) return [h("small", { class: "muted" }, tr("Guardo la macchina…"))];
    const out = [];
    // Ollama Cloud is the other side of the switch: here only the servers of this machine count.
    const every = hardware.hosts || [];
    const hosts = every.some((item) => item.local) ? every.filter((item) => item.local) : every;
    const cards = hardware.gpus || [];
    const host = hosts.find((item) => item.url === hostInput.value) || hosts[0] || null;
    const card = host?.gpu ? cards.find((item) => item.uuid === host.gpu) : cards.length === 1 ? cards[0] : null;
    // What Ollama holds for the model loaded now is not lost to the next one: it unloads.
    const held = (host?.loaded || []).reduce((sum, item) => sum + (item.vram || 0), 0);

    if (cards.length) {
      out.push(h("div", { class: "card-strip" }, cards.map((item) => h("div", { class: "card-line" },
        icon("chip"),
        h("b", {}, raw(item.name)),
        card && item.uuid === card.uuid && cards.length > 1 ? badge("in uso da lui", "on", "check") : null,
        h("span", { class: "card-meta" },
          // Apple M: one memory for the Mac and its GPU, of which Metal lends the GPU a share.
          item.unified ? [raw(item.gpuCores ? tr("GPU {cores} core · memoria unificata {ram} GB", { cores: item.gpuCores, ram: gbFromMib(item.ram) }) : tr("memoria unificata {ram} GB", { ram: gbFromMib(item.ram) })), " · "] : null,
          raw(tr(item.unified ? "{free} GB liberi di {total} per i modelli" : "{free} GB liberi di {total}", { free: gbFromMib(item.memoryTotal - item.memoryUsed), total: gbFromMib(item.memoryTotal) })),
          // Without this the verdicts below look wrong: a 9 GB model "fits" in 4.5 GB free
          // because the model loaded now is let go when the agent changes model.
          held && card && item.uuid === card.uuid ? [" · ", raw(tr("{held} GB al modello acceso, che si libera cambiando", { held: gbFromBytes(held) }))] : null,
          " · ", raw(tr("carico {load}%", { load: item.load })))))));
    } else if (host?.local && hardware.machine?.ram) {
      // No card to show: the machine itself, so the owner knows what a local model would run on.
      const machine = hardware.machine;
      out.push(h("div", { class: "card-strip" }, h("div", { class: "card-line" },
        icon("chip"),
        h("b", {}, raw(machine.cpu || tr("Processore"))),
        h("span", { class: "card-meta" }, raw(tr("{cores} core · RAM {ram} GB", { cores: machine.cores, ram: gbFromMib(machine.ram) })))),
        h("small", { class: "muted" }, tr("Nessuna scheda dedicata: i modelli locali girano sul processore."))));
    } else if (hosts.length) {
      out.push(h("small", { class: "muted" }, "Nessuna scheda dedicata: i modelli locali girano sul processore."));
    }

    if (host?.local && !host.reachable) {
      out.push(...ollamaSetupNotice(hardware.ollama?.setup || {}));
      return out;
    }

    if (hosts.length > 1) {
      const picker = h("select", {}, hosts.map((item) => h("option", { value: item.url, selected: item.url === (hostInput.value || hosts[0].url) },
        `${item.label || item.url}${item.version ? ` · Ollama ${item.version}` : ""}`)));
      picker.addEventListener("change", () => { hostInput.value = picker.value; drawRight(); });
      out.push(field("Scheda", picker, "Ogni scheda ha il suo Ollama: scegliere il server è come scegliere la scheda."));
    }

    const prefix = harness === "hermes" ? "hermes" : "ollama";
    const installed = (host?.models || []).filter((model) => model.local && model.completion);
    const rows = [...installed.filter((model) => model.tools), ...installed.filter((model) => !model.tools)].map((model) => {
      const id = `${prefix}/${model.name}`;
      const loaded = (host?.loaded || []).find((item) => item.name === model.name);
      const short = harness === "hermes" && model.context > 0 && model.context < HERMES_MIN_CONTEXT;
      return modelRow({ id, label: model.name, tools: model.tools, vision: model.vision, ...(short ? { usable: false, reason: HERMES_TOO_SHORT } : {}) }, {
        subtitle: model.size >= WEIGHTS_AT_LEAST ? tr("{size} GB", { size: gbFromBytes(model.size) }) : tr("non è su questa macchina"),
        fit: loaded ? residencyOf(loaded, card) : fitOf(model, card, held),
        selected: id === chosen,
      });
    });
    out.push(h("div", { class: "field full" }, h("span", { class: "label" }, "Modelli su questa macchina"),
      rows.length ? h("div", { class: "rows", role: "radiogroup", "aria-label": "Modello" }, defaultRow(), ...rows)
        : h("small", { class: "muted" }, "Nessun modello installato qui: scegline uno dall'elenco qui sotto.")));

    const status = h("small", { class: "muted", role: "status" });
    const pulling = new Map();
    const download = async (wanted) => {
      if (!wanted || !host) return;
      if (!confirm(tr("Scarico {model} su {card}? Ollama lo installa e lo configura da sé; l'avanzamento lo vedi qui.", { model: wanted, card: card?.name || host.label || tr("questa macchina") }))) return;
      status.textContent = tr("comincio…");
      pulling.get(wanted)?.setAttribute("disabled", "");
      const answer = await guard(api("/api/ollama/pull", { method: "POST", body: { model: wanted, host: host.url } }), tr("Scarico {model}", { model: wanted }));
      if (!answer) pulling.get(wanted)?.removeAttribute("disabled");
    };

    // The library's models an agent can work with, those that fit first: picking beats typing a name.
    const have = new Set((host?.models || []).filter((model) => model.local).map((model) => model.name));
    const wanted = (hardware.catalog || []).filter((model) => !have.has(model.name) && !have.has(`${model.name}:latest`))
      .filter((model) => harness !== "hermes" || model.context >= HERMES_MIN_CONTEXT);
    const judged = wanted.map((model) => ({ model, fit: fitOf(model, card, held) }));
    const fits = judged.filter((item) => !item.fit || item.fit.kind !== "err");
    const tooBig = judged.length - fits.length;
    // The biggest that fits with room to spare is the one to suggest.
    const roomy = fits.filter((item) => item.fit?.kind === "on");
    const suggested = roomy.length ? roomy[roomy.length - 1].model.name : "";
    const catalogRow = ({ model, fit }) => {
      const get = btn("Scarica", { icon: "download", cls: model.name === suggested ? "primary sm" : "ghost sm", onclick: () => download(model.name) });
      pulling.set(model.name, get);
      return h("div", { class: "model-row catalog-row" },
        h("div", { class: "row-text full" },
          h("span", { class: "row-title" }, raw(model.name), model.name === suggested ? badge("consigliato", "on", "check") : null),
          h("span", { class: "row-meta" },
            h("span", {}, raw(tr("{size} GB · {about}", { size: gbFromBytes(model.size), about: tr(model.about) }))),
            fit ? badge(fit.text, fit.kind, fit.kind === "on" ? "check" : "alert") : null,
            model.vision ? tag("vede") : null,
            model.thinking ? tag("ragiona") : null)),
        get);
    };
    if (host?.reachable && judged.length) {
      out.push(h("div", { class: "field full" }, h("span", { class: "label" }, card?.unified ? "Da scaricare per questo Mac" : "Da scaricare per questa macchina"),
        h("div", { class: "rows catalog" }, [...fits.filter((item) => item.model.name === suggested), ...fits.filter((item) => item.model.name !== suggested)].map(catalogRow)),
        tooBig ? h("small", { class: "muted" }, tr("{count} modelli più grandi non entrano nella memoria di {card}.", { count: tooBig, card: card?.name || tr("questa macchina") })) : null,
        status));
    }

    const name = h("input", { type: "text", placeholder: tr("nome del modello, es. qwen3:14b"), autocomplete: "off", spellcheck: "false" });
    const install = btn("Scarica", { icon: "upgrade", onclick: () => download(name.value.trim()) });
    S.onPull = (event) => {
      if (!host || event.host !== host.url) return;
      if (event.done) {
        status.textContent = event.ok ? tr("{model} è pronto.", { model: event.model }) : tr("{model}: {error}", { model: event.model, error: event.error });
        if (event.ok) loadHardware();
        else pulling.get(event.model)?.removeAttribute("disabled");
        return;
      }
      pulling.get(event.model)?.setAttribute("disabled", "");
      const percent = event.total ? Math.round((event.completed / event.total) * 100) : 0;
      status.textContent = `${event.model}: ${event.status}${event.total ? ` ${percent}%` : ""}`;
    };
    out.push(h("details", { class: "brain-custom" }, h("summary", {}, tr("Scarica un modello per nome")),
      h("div", { class: "stack-sm" }, h("div", { class: "input-row" }, name, install), judged.length ? null : status)));
    return out;
  }


  function resolveKey(backend) {
    if (keyChoice[backend] !== null && keyChoice[backend] !== undefined) return keyChoice[backend];
    const mine = (S.data.credentials || []).filter((item) => item.provider === backend);
    return mine.length ? mine[0].id : "";
  }

  function credentialFor(modelId) {
    const backend = keyBackendOf(modelId);
    return backend ? resolveKey(backend) : "";
  }

  function hermesKeyProblem(modelId) {
    const backend = keyBackendOf(modelId);
    if (!backend) return "";
    const cred = resolveKey(backend);
    if (cred) {
      const own = (S.data.credentials || []).find((item) => item.id === cred && item.provider === backend);
      return own ? "" : tr("Questa chiave non è tua, o non va con questo provider.");
    }
    return S.data.keys?.[backend] ? "" : tr("Aggiungi la tua chiave, oppure configura quella dello space.");
  }

  function ensureRemote(backend) {
    const cred = resolveKey(backend);
    const stamp = `${backend}:${cred}`;
    if (remoteStamp[backend] === stamp) return;
    remoteStamp[backend] = stamp;
    // No key at all: the rows already say so, there is nothing to ask the endpoint.
    if (!cred && !S.data.keys?.[backend]) { remoteModels[backend] = []; remoteNote = ""; return; }
    const path = cred ? `/api/credentials/${cred}/models` : `/api/hermes/models?backend=${backend}`;
    api(path).then((data) => {
      if (remoteStamp[backend] !== stamp) return;
      remoteModels[backend] = data.models || [];
      remoteNote = "";
      if (place === backend) drawRight();
    }).catch((error) => {
      if (remoteStamp[backend] !== stamp) return;
      remoteModels[backend] = [];
      remoteNote = error.message || "";
      if (place === backend && document.activeElement?.tagName !== "INPUT") drawRight();
    });
  }

  function keyBox(backend) {
    const spaceOn = Boolean(S.data.keys?.[backend]);
    const mine = (S.data.credentials || []).filter((item) => item.provider === backend);
    const selected = resolveKey(backend);
    const chooseSpace = () => { keyChoice[backend] = ""; remoteStamp[backend] = ""; drawRight(); };
    const chooseOwn = (id) => { keyChoice[backend] = id; remoteStamp[backend] = ""; drawRight(); };
    const spaceChosen = !selected && spaceOn;
    const inUse = savedKey(backend);
    const using = (id) => (inUse === id ? badge("in uso", "on", "check") : null);
    const spaceRow = h("button", {
      type: "button", class: `row-link hermes-key${spaceChosen ? " on" : ""}`, role: "radio", "aria-checked": String(spaceChosen),
      disabled: !spaceOn, onclick: spaceOn ? chooseSpace : undefined,
    }, h("span", { class: "hermes-key-dot", "aria-hidden": "true" }), h("span", { class: "hermes-key-text" },
      h("span", { class: "hermes-key-name" }, h("span", {}, "Chiave dello space"), using("")),
      h("span", { class: "hermes-key-meta" }, spaceOn ? "pronta in Impostazioni" : "non configurata")));
    const ownRows = mine.map((item) => {
      const on = selected === item.id;
      return h("button", {
        type: "button", class: `row-link hermes-key${on ? " on" : ""}`, role: "radio", "aria-checked": String(on),
        onclick: () => chooseOwn(item.id),
      }, h("span", { class: "hermes-key-dot", "aria-hidden": "true" }), h("span", { class: "hermes-key-text" },
        h("span", { class: "hermes-key-name" }, h("span", {}, raw(item.label || tr("La tua chiave"))), using(item.id)),
        h("span", { class: "hermes-key-meta" }, tr("La tua chiave"), " · ", raw(`···${item.last4 || ""}`))));
    });
    const secret = h("input", {
      type: "password", autocomplete: "new-password", autocapitalize: "off", spellcheck: "false",
      placeholder: "Incolla la chiave API", value: draftSecret, "aria-label": "La tua chiave API",
    });
    secret.addEventListener("input", () => { draftSecret = secret.value; });
    const label = h("input", {
      type: "text", autocomplete: "off", placeholder: "Nome, se ti serve", value: draftLabel, "aria-label": "Nome della chiave",
    });
    label.addEventListener("input", () => { draftLabel = label.value; });
    const add = btn("Aggiungi la tua chiave", { icon: "plus", cls: "sm", onclick: async () => {
      const value = draftSecret.trim();
      if (!value) return;
      const record = await guard(api("/api/credentials", { method: "POST", body: { provider: backend, secret: value, label: draftLabel.trim() } }));
      if (!record) return;
      draftSecret = "";
      draftLabel = "";
      const { models, ...saved } = record;
      S.data.credentials = [...(S.data.credentials || []).filter((item) => item.id !== saved.id), saved];
      keyChoice[backend] = saved.id;
      addOpen[backend] = false;
      remoteModels[backend] = models || [];
      remoteStamp[backend] = `${backend}:${saved.id}`;
      remoteNote = "";
      drawRight();
      toast(tr("Chiave aggiunta: Salva per usarla"));
    } });
    const remove = selected ? btn("Rimuovi", { icon: "trash", cls: "ghost sm", onclick: async () => {
      if (!await guard(api(`/api/credentials/${selected}`, { method: "DELETE" }), "Chiave rimossa")) return;
      S.data.credentials = (S.data.credentials || []).filter((item) => item.id !== selected);
      keyChoice[backend] = "";
      remoteStamp[backend] = "";
      drawRight();
    } }) : null;
    const hasKey = spaceOn || mine.length > 0;
    const cancel = hasKey ? btn("Annulla", { cls: "ghost sm", onclick: () => { addOpen[backend] = false; draftSecret = ""; draftLabel = ""; drawRight(); } }) : null;
    const form = h("div", { class: "stack-sm hermes-key-form" }, h("div", { class: "input-row hermes-key-add" }, pasteField(secret, { confirm: add }), label), h("div", { class: "row" }, add, cancel));
    const open = !hasKey || addOpen[backend] || Boolean(draftSecret);
    const opener = btn("Aggiungi la tua chiave", { icon: "plus", cls: "sm hermes-key-open", onclick: () => { addOpen[backend] = true; drawRight(); } });
    // What is chosen here counts only after Salva: say so, or the agent seems to run on a key it does not use.
    const pending = selected !== inUse && (selected || spaceOn)
      ? h("p", { class: "notice warn hermes-key-pending", role: "status" }, icon("alert"), h("span", {}, inUse === null
        ? tr("L'agente non gira ancora qui: Salva per usare questa chiave.")
        : tr("Scelta non ancora salvata: Salva per usare questa chiave.")))
      : null;
    return h("div", { class: "stack-sm hermes-keys" },
      h("div", { class: "hermes-keys-head" }, h("span", { class: "label" }, "Chiave"), remove),
      h("div", { class: "hermes-key-list", role: "radiogroup", "aria-label": "Chiave" }, spaceRow, ...ownRows),
      pending,
      open ? form : h("div", { class: "row" }, opener));
  }

  /** The account this brain runs on follows the harness and the place: the picker asks for that one. */
  function syncAccount() {
    const { provider, service } = accountOf(harness, place);
    subscription.setProvider(provider && harnessReady(harness) && S.data.providers?.[provider] ? provider : "", service);
  }

  /** Models that run on an account (Hermes or Pi on Kimi, a Pi sign-in): the account first, then its models. */
  function accountSide(prefix) {
    const rows = (S.data.models || []).filter((model) => String(model.id).startsWith(prefix));
    if (chosen && chosen.startsWith(prefix) && !rows.some((model) => model.id === chosen)) rows.push({ id: chosen, label: chosen.slice(prefix.length), tools: true });
    const out = [subscription.node];
    if (rows.length) out.push(...modelList(rows, (model) => modelRow(model, { subtitle: tr(model.via || ""), selected: model.id === chosen })));
    else out.push(h("small", { class: "muted" }, tr("I modelli compaiono appena l'account è collegato.")));
    return out;
  }

  function keyedSide(backend, prefix = "hermes") {
    ensureRemote(backend);
    const placeOf = prefix === "pi" ? piPlaceOf : hermesPlaceOf;
    const known = (S.data.models || []).filter((model) => model.provider === prefix && (model.id.startsWith(`${prefix}/${backend}/`) || (prefix === "hermes" && model.backend === backend)));
    const extra = (remoteModels[backend] || []).flatMap((model) => {
      const id = `${prefix}/${backend}/${model.name}`;
      if (!model.name || known.some((item) => item.id === id)) return [];
      // A catalog that says a model has no tools, or is not on sale now, shows it disabled: the list stays whole.
      const blocked = model.available === false ? "MartLLM non lo offre in questo momento"
        : model.context && model.context < 64000 ? "troppo poco contesto per Hermes, che ne vuole almeno 64K" : "";
      return [{ id, label: model.label || model.name, tools: model.tools !== false, vision: model.vision, via: KEYED_ENDS[backend].via, ...(blocked ? { usable: false, reason: blocked } : {}) }];
    });
    const rows = [...known, ...extra];
    if (chosen && placeOf(chosen) === backend && !rows.some((model) => model.id === chosen)) {
      rows.push({ id: chosen, label: chosen.split("/").slice(2).join("/") || chosen, tools: true });
    }
    rows.sort(byName);
    const out = [keyBox(backend)];
    if (remoteNote) out.push(h("p", { class: "notice warn", role: "status" }, icon("alert"), h("span", {}, tr(remoteNote))));
    if (rows.length) {
      out.push(...modelList(rows, (model) => modelRow(model, {
        subtitle: tr(model.via || KEYED_ENDS[backend].via),
        selected: model.id === chosen,
      })));
    } else {
      out.push(h("small", { class: "muted" }, KEYED_ENDS[backend].empty));
    }
    const typed = h("input", {
      type: "text", class: "hermes-model-name", autocomplete: "off", autocapitalize: "off", spellcheck: "false",
      placeholder: KEYED_ENDS[backend].placeholder, "aria-label": "Nome del modello",
    });
    const useTyped = () => {
      const name = typed.value.trim();
      const bad = KEYED_ENDS[backend].slashes ? /\s|^\/|\/$|\/\// : /[\s/]/;
      if (!name || bad.test(name)) {
        problem = tr(KEYED_ENDS[backend].slashes ? "Il nome del modello non ha spazi: fornitore/modello, come nell'elenco." : "Il nome del modello non ha spazi né barre.");
        drawRight();
        return;
      }
      pick(`${prefix}/${backend}/${name}`);
    };
    const typedRow = h("div", { class: "input-row hermes-typed" }, typed, btn("Usa questo nome", { icon: "check", cls: "sm", onclick: useTyped }));
    out.push(rows.length ? h("details", { class: "brain-custom" }, h("summary", {}, tr("Un modello che non è in elenco")), h("div", { class: "stack-sm" }, typedRow)) : typedRow);
    return out;
  }

  /** The space key Cora's harness needs, saved from here as in Settings → API keys. */
  function spaceKeySide(provider) {
    const name = provider === "orcarouter" ? "OrcaRouter" : "Ollama Cloud";
    if (S.data.currentUser?.role !== "owner") return [h("p", { class: "notice" }, icon("key"), h("span", {}, tr("Chiedi al proprietario di salvare la chiave {provider} in Impostazioni → Chiavi API.", { provider: name })))];
    const key = h("input", { type: "password", autocomplete: "new-password", autocapitalize: "off", spellcheck: "false", "aria-label": tr("Chiave API {provider}", { provider: name }), placeholder: tr("Incolla la chiave API") });
    const status = h("small", { class: "muted", role: "status" });
    const save = btn("Salva chiave", { icon: "check", cls: "primary", onclick: async () => {
      if (!key.value.trim()) { key.focus(); return; }
      save.disabled = true;
      const value = key.value;
      key.value = "";
      status.textContent = tr("Salvo e controllo…");
      const result = await guard(api(`/api/providers/${provider}/key`, { method: "PUT", body: { key: value } }), "Chiave salvata");
      if (!result) { save.disabled = false; status.textContent = ""; return; }
      await guard(loadState());
      place = "";
      drawHarness();
      drawRight();
    } });
    key.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); save.click(); } });
    return [h("div", { class: "field" }, h("span", { class: "label" }, tr("Chiave {provider}", { provider: name })),
      h("div", { class: "input-row" }, key, save),
      h("small", { class: "muted" }, tr("Vale per tutti gli agenti dello space; la cambi in Impostazioni → Chiavi API.")), status)];
  }

  function routerSide() {
    const models = (S.data.models || []).filter((model) => String(model.id).startsWith("hermes/orcarouter/"));
    if (!models.length) return [h("small", { class: "muted" }, "Nessun modello del router.")];
    return [h("div", { class: "rows", role: "radiogroup", "aria-label": "Modello" }, ...models.map((model) => modelRow(model, {
      subtitle: tr(model.via || "OrcaRouter"), selected: model.id === chosen,
    })))];
  }

  function drawRight() {
    const out = [];
    if (harness === "cora" && !harnessReady(harness)) {
      // Cora's harness is part of Cora: it only needs somewhere to find a model.
      const ends = Object.keys(CORA_PLACES);
      if (!ends.includes(place)) place = "local";
      const switcher = h("div", { class: "segmented hermes-places", role: "tablist", "aria-label": "Dove trova il modello" });
      for (const key of ends) {
        switcher.append(h("button", {
          type: "button", role: "tab", class: `hermes-end${place === key ? " on" : ""}`, "aria-selected": String(place === key),
          onclick: () => { place = key; problem = ""; drawRight(); },
        }, icon(CORA_PLACES[key][2]), h("span", {}, tr(CORA_PLACES[key][0]))));
      }
      out.push(h("p", { class: "notice" }, icon("info"), h("span", {}, tr("L'harness di Cora è già qui: gli manca solo un modello. Collegane uno e l'agente può partire."))));
      out.push(h("div", { class: "field" }, h("span", { class: "label" }, "Dove trova il modello"), switcher, h("small", {}, tr(CORA_PLACES[place][1]))));
      if (problem) out.push(h("p", { class: "notice warn", role: "alert" }, icon("alert"), h("span", {}, problem)));
      out.push(...(place === "local" ? localSide() : spaceKeySide(place)));
      right.replaceChildren(...out.filter(Boolean));
      return;
    }
    if (!harnessReady(harness)) {
      // Nothing to choose until the harness exists: no list, no default, no free-text id.
      const installable = harnessInstallable(harness) || harnessInstalling(harness);
      out.push(h("div", { class: "notice warn" }, icon("alert"), h("div", { class: "stack-sm" },
        ...(installable
          ? [h("span", {}, tr("{harness} non è ancora installato su questa macchina: Cora lo installa per te.", { harness: tr(HARNESSES[harness].label) }))]
          : harnessMissing(harness).map((line) => h("span", {}, raw(line)))),
        installable ? h("div", { class: "harness-install-row" }, harnessAction(harness, { primary: true })) : null,
        SUBSCRIPTION_HARNESSES.includes(harness)
          ? h("span", { class: "muted" }, tr("Dopo l'installazione l'account si collega qui, o in Impostazioni → Abbonamenti."))
          : null)));
      right.replaceChildren(...out);
      return;
    }
    if (harness === "pi") {
      const ends = ["deepseek", "ollama", ...(S.data.providers?.kimi ? ["kimi"] : []), "claude", "chatgpt"];
      if (!ends.includes(place)) place = ends.includes(piPlaceOf(chosen || fallback)) ? piPlaceOf(chosen || fallback) : "deepseek";
      const switcher = h("div", { class: `segmented hermes-places${ends.length > 3 ? " four" : ""}${ends.length > 4 ? " five" : ""}`, role: "tablist", "aria-label": "Dove gira Pi" });
      for (const key of ends) {
        switcher.append(h("button", {
          type: "button", role: "tab", class: `hermes-end${place === key ? " on" : ""}`, "aria-selected": String(place === key),
          onclick: () => { place = key; problem = ""; drawRight(); },
        }, icon(PI_PLACES[key][2]), h("span", {}, tr(PI_PLACES[key][0]))));
      }
      out.push(h("div", { class: "field" }, h("span", { class: "label" }, "Dove gira"), switcher, h("small", {}, tr(PI_PLACES[place][1]))));
    } else if (harness === "hermes") {
      const ends = ["local", "ollama", "deepseek", "martllm", "mistral"];
      if (S.data.providers?.kimi) ends.push("kimi");
      if ((S.data.models || []).some((model) => String(model.id).startsWith("hermes/orcarouter/"))) ends.push("orcarouter");
      if (!ends.includes(place)) place = ends.includes(hermesPlaceOf(chosen || fallback)) ? hermesPlaceOf(chosen || fallback) : "local";
      const switcher = h("div", { class: `segmented hermes-places${ends.length > 3 ? " four" : ""}${ends.length > 4 ? " five" : ""}${ends.length > 5 ? " six" : ""}`, role: "tablist", "aria-label": "Dove gira Hermes" });
      for (const key of ends) {
        switcher.append(h("button", {
          type: "button", role: "tab", class: `hermes-end${place === key ? " on" : ""}`, "aria-selected": String(place === key),
          onclick: () => { place = key; problem = ""; drawRight(); },
        }, icon(HERMES_PLACES[key][2]), h("span", {}, tr(HERMES_PLACES[key][0]))));
      }
      out.push(h("div", { class: "field" }, h("span", { class: "label" }, "Dove gira"), switcher, h("small", {}, tr(HERMES_PLACES[place][1]))));
    } else {
      const places = placesOf(harness);
      if (!place || !places.includes(place)) place = places.includes(placeOfModel(chosen || fallback)) ? placeOfModel(chosen || fallback) : places[0] || "cloud";
      if (SUBSCRIPTION_HARNESSES.includes(harness)) out.push(subscription.node);
      if (places.length > 1) {
        const switcher = h("div", { class: "segmented", role: "tablist", "aria-label": "Dove gira il modello" });
        for (const key of places) {
          switcher.append(h("button", {
            type: "button", role: "tab", class: place === key ? "on" : "", "aria-selected": String(place === key),
            onclick: () => { place = key; problem = ""; drawRight(); },
          }, tr(PLACES[key][0])));
        }
        out.push(h("div", { class: "field" }, h("span", { class: "label" }, "Dove gira"), switcher, h("small", {}, tr(PLACES[place][1]))));
      } else if (places.length === 1 && !SUBSCRIPTION_HARNESSES.includes(harness)) {
        out.push(h("small", { class: "muted" }, tr(PLACES[places[0]][1])));
      }
    }

    syncAccount();
    if (problem) out.push(h("p", { class: "notice warn", role: "alert" }, icon("alert"), h("span", {}, problem)));
    if (harness === "deepseek") out.push(keyBox("deepseek"), ...cloudSide());
    else if (harness === "pi" && (place === "deepseek" || place === "ollama")) out.push(...keyedSide(place, "pi"));
    else if (harness === "pi") out.push(...accountSide(place === "kimi" ? "pi/kimi/" : `pi/${PI_ACCOUNT_PLACES[place]}/`));
    else if (harness === "hermes" && place === "kimi") out.push(...accountSide("hermes/kimi/"));
    else if (harness === "hermes" && place === "ollama") out.push(...keyedSide("ollama"));
    else if (harness === "hermes" && place === "deepseek") out.push(...keyedSide("deepseek"));
    else if (harness === "hermes" && place === "martllm") out.push(...keyedSide("martllm"));
    else if (harness === "hermes" && place === "mistral") out.push(...keyedSide("mistral"));
    else if (harness === "hermes" && place === "orcarouter") out.push(...routerSide());
    else out.push(...(place === "local" ? localSide() : cloudSide()));
    const keyedHermes = (harness === "hermes" && (place === "ollama" || place === "deepseek" || place === "martllm" || place === "mistral" || place === "kimi")) || harness === "pi";
    if (!keyedHermes || custom.value.trim()) out.push(h("details", { class: "brain-custom" }, h("summary", {}, tr("Scrivi tu l'id del modello")),
      h("div", { class: "stack-sm" }, custom, h("small", { class: "muted" }, "Se lo scrivi, vince su quello scelto qui sopra."))));
    right.replaceChildren(...out.filter(Boolean));
  }

  const loadHardware = () => api("/api/hardware").then(async (data) => {
    hardware = data;
    if (harness === "cora" && !harnessReady("cora") && (data?.hosts || []).some((host) => host.reachable)) {
      await guard(loadState());
      drawHarness();
      drawRight();
    } else if (place === "local") drawRight();
  }).catch(() => {});

  /** The save is refused here, in words, rather than storing a brain that cannot think. */
  const validate = () => {
    const typed = custom.value.trim();
    if (harness === "cora" && !harnessReady(harness)) problem = tr("L'harness di Cora non ha ancora un modello: collega Ollama o salva una chiave qui sopra.");
    else if (!harnessReady(harness)) problem = tr("{harness} non è installato su questa macchina: scegli un altro harness.", { harness: tr(HARNESSES[harness].label) });
    else if (typed) problem = harnessOf(typed) === harness ? "" : tr("L'id scritto appartiene a un altro harness.");
    else if (!chosen && !(fallback && harnessOf(fallback) === harness && usableModel(fallback))) problem = tr("Scegli un modello: quello predefinito dell'istanza non gira con questo harness.");
    else if (chosen && !usableModel(chosen) && !chosen.startsWith("ollama/") && !chosen.startsWith("hermes/") && !chosen.startsWith("pi/")) problem = tr("Questo modello non è disponibile su questa macchina.");
    else if (accountOf(harness, place).provider && !SUBSCRIPTION_HARNESSES.includes(harness) && (harness === "pi" ? piPlaceOf : hermesPlaceOf)(typed || chosen) !== place) problem = tr("Scegli uno dei modelli di questo account.");
    else problem = hermesKeyProblem(typed || chosen);
    if (problem) { drawRight(); toast(problem, true); right.scrollIntoView({ block: "center", behavior: "smooth" }); return false; }
    return subscription.validate();
  };

  drawHarness();
  drawRight();
  loadHardware();

  const node = h("div", { class: "brain" },
      setRows(setRow("Harness", "Chi guida il modello e gli passa gli strumenti.", h("div", { class: "stack-sm brain-harness" }, harnessInput, harnessHint), { stack: true })),
      h("div", { class: "stack-sm" }, h("span", { class: "label" }, "Modello"), right),
      modelInput, hostInput);
  node.refreshHarness = () => {
    if (!node.isConnected) return;
    if (harnessReady(harness) && !chosen) {
      const next = opening(harness);
      if (next) { chosen = next; modelInput.value = chosen; place = placeOfModel(next); }
    }
    drawHarness();
    drawRight();
    announceModel();
  };
  node.refreshModels = () => {
    if (harness !== "gemini") return;
    if (!chosen) { chosen = opening(harness) || ""; modelInput.value = chosen; place = "cloud"; }
    drawHarness();
    drawRight();
    announceModel();
  };
  return {
    node,
    validate,
    model: () => custom.value.trim() || chosen || fallback,
    onModel: (watch) => modelWatchers.push(watch),
    subscriptionId: () => subscription.value(),
    credentialId: () => credentialFor(custom.value.trim() || chosen),
  };
}

/** The reasoning levels in their order, as the harnesses name them ("off" is Pi's and dsh's "none"). */
const EFFORT_LADDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const EFFORT_NAMES = { off: "Spento", none: "Spento", minimal: "Minimo", low: "Basso", medium: "Medio", high: "Alto", xhigh: "Molto alto", max: "Massimo", ultra: "Ultra" };
const GENERIC_EFFORTS = ["low", "medium", "high"];
const effortRank = (level) => (level === "off" ? 0 : EFFORT_LADDER.indexOf(level));

/** The level a model would really run on: the one asked, else the nearest it has above, else below (as the server does). */
function clampEffort(levels, wanted) {
  if (!wanted || !levels.length) return "";
  if (levels.includes(wanted)) return wanted;
  const twin = { off: "none", none: "off" }[wanted];
  if (twin && levels.includes(twin)) return twin;
  const above = levels.filter((level) => effortRank(level) > effortRank(wanted)).sort((a, b) => effortRank(a) - effortRank(b));
  return above[0] || [...levels].sort((a, b) => effortRank(b) - effortRank(a))[0];
}

/** A model's levels as its harness gives them; an older Antigravity id with the level in it reads its model's. */
function modelEfforts(id) {
  const models = S.data?.models || [];
  let known = models.find((item) => item.id === id);
  const variant = !known && String(id).match(/^gemini\/(.+)-(low|medium|high|xhigh)$/);
  if (variant) known = models.find((item) => item.id === `gemini/${variant[1]}`);
  return { known, levels: Array.isArray(known?.efforts) ? known.efforts : null, fallback: known?.defaultEffort || "", variant: variant ? variant[2] : "" };
}

/**
 * How long an agent thinks before it answers: the levels the chosen model really has, as its
 * harness lists them, and its default in Automatico. It follows the model picked beside it.
 */
function effortSelect(agent, modelOf = () => agent.model || S.data.settings.defaultModel) {
  let wanted = agent.effort || (agent.think ? "high" : "");
  const select = h("select", { name: "effort", "aria-label": tr("Ragionamento") });
  const note = h("span", { class: "effort-note" });
  const draw = () => {
    const id = modelOf();
    const { known, levels, fallback, variant } = modelEfforts(id);
    const list = levels ?? GENERIC_EFFORTS;
    const current = clampEffort(list, wanted);
    const automatic = fallback || variant;
    select.replaceChildren(
      h("option", { value: "", selected: !current }, automatic ? tr("Automatico ({level})", { level: tr(EFFORT_NAMES[automatic]) }) : tr("Automatico")),
      ...list.map((level) => h("option", { value: level, selected: level === current }, EFFORT_NAMES[level] || level)));
    select.disabled = Boolean(levels) && !levels.length;
    const name = known?.label || String(id).split("/").slice(1).join("/") || id;
    const harness = tr(HARNESSES[harnessOf(id)]?.label || "");
    note.textContent = !levels
      ? tr("{harness} non dice quali livelli ha {model}: restano i tre generici.", { harness, model: name })
      : !levels.length
        ? tr("{model} non ha livelli da scegliere: ragiona come decide {harness}.", { model: name, harness })
        : wanted && current !== wanted
          ? tr("{model} non ha «{wanted}»: userà «{level}».", { model: name, wanted: tr(EFFORT_NAMES[wanted] || wanted), level: tr(EFFORT_NAMES[current]) })
          : tr("I livelli di {model}, come li dà {harness}.", { model: name, harness });
  };
  select.addEventListener("change", () => { wanted = select.value; draw(); });
  draw();
  return { select, note, refresh: draw };
}

/**
 * A list to pick from with its search always on top, in place of a native select (which stays,
 * hidden, as the value and its change event). Groups keep their names; the keyboard moves through
 * what the search leaves, Enter picks, Escape closes. An option with data-icon wears that mark
 * (an icon, or brand:<logo>) in its row and in the closed field.
 */
let searchSelectCount = 0;
function searchSelect(select, { placeholder = "Cerca" } = {}) {
  const id = `ss-${++searchSelectCount}`;
  const value = h("span", { class: "search-select-value" });
  const button = h("button", { type: "button", class: "search-select-button", "aria-haspopup": "listbox", "aria-expanded": "false", "aria-controls": `${id}-list` }, value, icon("next"));
  if (select.getAttribute("aria-label")) button.setAttribute("aria-label", select.getAttribute("aria-label"));
  const input = h("input", { type: "search", class: "search-select-input", placeholder, "aria-label": "Cerca", autocomplete: "off", autocapitalize: "off", spellcheck: "false", role: "combobox", "aria-controls": `${id}-list`, "aria-expanded": "true" });
  const list = h("div", { class: "search-select-list", role: "listbox", id: `${id}-list` });
  const pop = h("div", { class: "search-select-pop", hidden: true }, input, list);
  const wrap = h("div", { class: "search-select" }, button, pop);
  select.hidden = true;
  select.tabIndex = -1;
  select.after(wrap);
  wrap.prepend(select);
  let items = [];
  let active = -1;
  const mark = (option) => {
    const name = option?.getAttribute("data-icon");
    return name ? h("span", { class: "search-select-mark", "aria-hidden": "true" }, icon(name)) : null;
  };
  // Verdicts an option carries (data-badges, [[text, kind]]) follow its label in the list.
  const verdicts = (option) => {
    let list = [];
    try { list = JSON.parse(option.getAttribute("data-badges") || "[]"); } catch {}
    return list.length ? h("span", { class: "badges search-select-badges" }, list.map(([text, kind]) => badge(text, kind, kind === "on" ? "check" : kind ? "alert" : ""))) : null;
  };
  let face = null;
  const sync = () => {
    const chosen = select.selectedOptions[0];
    value.textContent = chosen?.textContent || "";
    face?.remove();
    face = mark(chosen);
    if (face) button.prepend(face);
    button.disabled = select.disabled;
  };
  const highlight = () => items.forEach((entry, index) => {
    entry.node.classList.toggle("active", index === active);
    if (index === active) { input.setAttribute("aria-activedescendant", entry.node.id); entry.node.scrollIntoView({ block: "nearest" }); }
  });
  const close = (focus = true) => {
    pop.hidden = true;
    button.setAttribute("aria-expanded", "false");
    wrap.classList.remove("open");
    listen(false);
    if (focus) button.focus();
  };
  const choose = (option) => {
    if (option.disabled) return;
    // An action row (data-action) asks for something, it is not a value: the list keeps the one it had.
    const action = option.getAttribute("data-action");
    const before = select.value;
    const changed = select.value !== option.value;
    select.value = option.value;
    if (!action) sync();
    close();
    if (changed) select.dispatchEvent(new Event("change", { bubbles: true }));
    if (action) { select.value = before; sync(); }
  };
  const draw = () => {
    const terms = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = (option, group) => terms.every((term) => `${option.textContent} ${option.value} ${group}`.toLowerCase().includes(term));
    list.replaceChildren();
    items = [];
    const actions = [];
    for (const child of select.children) {
      const group = child.tagName === "OPTGROUP" ? child.label : "";
      const options = group ? [...child.children] : [child];
      actions.push(...options.filter((option) => option.getAttribute("data-action")));
      const shown = options.filter((option) => !option.getAttribute("data-action") && hits(option, group));
      if (!shown.length) continue;
      if (group) list.append(h("div", { class: "search-select-group", role: "presentation" }, raw(group)));
      for (const option of shown) {
        const node = h("div", { id: `${id}-${items.length}`, role: "option", class: `search-select-option${option.selected ? " on" : ""}`, "aria-selected": String(option.selected), "aria-disabled": option.disabled ? "true" : null,
          onpointerdown: (event) => event.preventDefault(), onclick: () => choose(option) }, mark(option), h("span", {}, raw(option.textContent), verdicts(option)), option.selected ? icon("check") : null);
        items.push({ node, option });
        list.append(node);
      }
    }
    if (!items.length) list.append(h("p", { class: "search-select-none" }, "Nessun risultato."));
    const found = items.length;
    if (actions.length) list.append(h("div", { class: "search-select-rule", role: "separator" }));
    for (const option of actions) {
      const node = h("div", { id: `${id}-${items.length}`, role: "option", class: "search-select-option search-select-action", "aria-selected": "false",
        onpointerdown: (event) => event.preventDefault(), onclick: () => choose(option) }, icon(option.getAttribute("data-action")), h("span", {}, raw(option.textContent)));
      items.push({ node, option });
      list.append(node);
    }
    active = Math.max(0, items.findIndex((entry) => entry.option.selected));
    // Typing looks for a value: Enter takes the first one found, never an action by surprise.
    if (terms.length) active = found ? Math.max(0, items.findIndex((entry) => !entry.option.disabled)) : -1;
    highlight();
  };
  // A finger on the page may be scrolling it to bring the rest of the list into view: on touch
  // only a tap outside closes the list (a scroll ends in pointercancel, not pointerup).
  let touchOutside = null;
  const outside = (event) => {
    if (wrap.contains(event.target)) return;
    if (event.pointerType !== "touch") { if (event.type === "pointerdown") close(false); return; }
    if (event.type === "pointerdown") touchOutside = event.pointerId;
    else if (event.type === "pointerup" && event.pointerId === touchOutside) close(false);
    else touchOutside = null;
  };
  const listen = (on) => ["pointerdown", "pointerup", "pointercancel"].forEach((type) => (on ? document.addEventListener(type, outside, true) : document.removeEventListener(type, outside, true)));
  // Opened by a finger, the search field does not take the focus: on a phone that raises the keyboard over the list.
  // The list comes into view instead; the keyboard rises only when the search field is tapped.
  const open = ({ search = true } = {}) => {
    if (select.disabled) return;
    input.value = "";
    pop.hidden = false;
    wrap.classList.add("open");
    button.setAttribute("aria-expanded", "true");
    draw();
    touchOutside = null;
    if (search) input.focus();
    else pop.scrollIntoView({ block: "nearest" });
    listen(true);
  };
  let opener = "";
  button.addEventListener("pointerdown", (event) => { opener = event.pointerType || ""; });
  button.addEventListener("click", () => {
    const touch = opener === "touch";
    opener = "";
    if (pop.hidden) open({ search: !touch }); else close();
  });
  button.addEventListener("keydown", (event) => { if (["ArrowDown", "ArrowUp"].includes(event.key)) { event.preventDefault(); open(); } });
  input.addEventListener("input", draw);
  input.addEventListener("keydown", (event) => {
    const step = (by) => {
      if (!items.length) return;
      let next = active;
      do { next = (next + by + items.length) % items.length; } while (items[next].option.disabled && next !== active);
      active = next;
      highlight();
    };
    if (event.key === "ArrowDown") { event.preventDefault(); step(1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); step(-1); }
    else if (event.key === "Enter") { event.preventDefault(); if (items[active]) choose(items[active].option); }
    else if (event.key === "Escape") { event.preventDefault(); close(); }
    else if (event.key === "Tab") close(false);
  });
  sync();
  wrap.refresh = sync;
  return wrap;
}

/** Who a link of the chain runs on, in words: the account's email, the server's, or the key. */
function chainAccount(modelId, subscriptionId = "", credentialId = "") {
  // Pi on this machine's Ollama runs on no account and no key.
  if (piPlaceOf(modelId) === "local") return "";
  const provider = String(modelId || "").split("/")[0];
  if (CLI_NAMES[provider]) {
    const record = (S.data.subscriptions || []).find((item) => item.id === subscriptionId);
    return record ? record.email || record.label : tr("Account del server");
  }
  if (keyBackendOf(modelId)) return credentialId ? (S.data.credentials || []).find((item) => item.id === credentialId)?.label || credentialId : tr("Chiave dello space");
  return "";
}

/** The harnesses a fallback can run on here: the ones installed, Cora's own when it has a model. */
const chainHarnesses = () => Object.keys(HARNESSES).filter((key) => (key === "cora" ? (S.data.models || []).some((model) => harnessOf(model.id) === "cora") : harnessReady(key)));

/**
 * The grip that opens a row of an ordered list (the model chain, the backups of the librarian and of
 * the decider): dragged with the mouse or a finger it moves its row anywhere in the list, and the
 * arrow keys do the same once it has the focus. `move(from, to, keyboard)` reorders and answers
 * whether anything moved; `idle` runs when a drag ends where it started.
 */
function reorderGrip({ list, rows, row, index, label, move, idle = () => {} }) {
  const grip = h("button", { type: "button", class: "chain-drag", title: tr("Trascina per riordinare, o usa le frecce"), "aria-label": label }, icon("grip"));
  grip.addEventListener("keydown", (event) => {
    const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    if (!step) return;
    event.preventDefault();
    move(index, index + step, true);
  });
  grip.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button > 0) return;
    event.preventDefault();
    grip.focus?.();
    const items = [...list.querySelectorAll(rows)];
    const place = (y) => {
      for (let at = 0; at < items.length; at += 1) {
        const rect = items[at].getBoundingClientRect?.();
        if (rect && y < rect.top + rect.height / 2) return at;
      }
      return items.length;
    };
    const clear = () => { for (const item of items) item.classList.remove("drop-before", "drop-after"); };
    let to = index;
    row.classList.add("dragging");
    try { grip.setPointerCapture(event.pointerId); } catch {}
    const moved = (moving) => {
      const at = place(moving.clientY);
      to = at > index ? at - 1 : at;
      clear();
      if (to === index) return;
      if (at < items.length) items[at].classList.add("drop-before");
      else items.at(-1)?.classList.add("drop-after");
    };
    const done = () => {
      grip.removeEventListener("pointermove", moved);
      grip.removeEventListener("pointerup", done);
      grip.removeEventListener("pointercancel", done);
      row.classList.remove("dragging");
      clear();
      if (!move(index, to, false)) idle();
    };
    moved(event);
    grip.addEventListener("pointermove", moved);
    grip.addEventListener("pointerup", done);
    grip.addEventListener("pointercancel", done);
  });
  return grip;
}

/** After a row moved from the keyboard, its grip keeps the focus in the row's new place. */
const focusGrip = (list, rows, at) => list.querySelectorAll(rows)[at]?.querySelector(".chain-drag")?.focus();

/**
 * Models as a chain: the first answers; when it hits a limit or fails, the next one takes over.
 * The agent's Brain, the librarian and the decider all edit theirs here, and the first link and
 * every reserve the same way: the harness, where it runs, the model, the account. `source` holds
 * the first link and its `fallbacks`. An agent's chain is saved with its Salva; with `onChange`
 * every change is handed over at once, as Settings save, and when that answers false the chain
 * goes back to `saved()`.
 */
function modelChain(source, {
  reserves = 4,
  allowDefault = true,
  accounts = true,
  labels = { place: "Dove gira il modello principale", model: "Modello principale", account: "Account del modello principale" },
  hint = "Il primo risponde. Se va in limite o in errore, anche a metà lavoro, passa al successivo con quello che è già stato fatto. Trascina la maniglia per cambiare l'ordine.",
  empty = "",
  spaceBackups = true,
  hosts: hostChoice = false,
  onChange = null,
  saved = () => source,
} = {}) {
  let links = [];
  let primary = {};
  const load = (from, opened = null) => {
    primary = { model: from.model || "", subscriptionId: from.subscriptionId || "", credentialId: from.credentialId || "", host: from.ollamaHost || "", open: opened ? opened.has(0) : !from.model };
    links = (from.fallbacks || []).map((entry, at) => ({ model: entry.model || "", subscriptionId: entry.subscriptionId || "", credentialId: entry.credentialId || "", open: Boolean(opened?.has(at + 1)) }));
  };
  load(source);
  const box = h("div", { class: "model-chain", role: "list", "aria-label": tr("Catena dei modelli") });
  // The machine is read again each time a chain opens a link on it, and after a download or an install.
  let machineRead = false;
  const machineReady = () => Promise.all([loadMachine({ fresh: true }), loadState()]).then(() => { if (box.isConnected) draw(); }).catch(() => {});
  const watchers = [];
  const value = () => ({
    primary: { model: primary.model, subscriptionId: primary.subscriptionId || "", credentialId: primary.credentialId || "" },
    fallbacks: links.filter((item) => item.model).map(({ model, subscriptionId = "", credentialId = "" }) => ({ model, subscriptionId, credentialId })),
  });
  // Every change of the chain: the watchers follow the first model, and a chain that saves as it
  // changes hands itself over; a save refused puts back what is saved, with the same links open.
  let saving = Promise.resolve(true);
  const changed = () => {
    for (const watch of watchers) watch();
    if (!onChange) return saving;
    saving = Promise.resolve(onChange(value())).then((ok) => {
      if (ok === false) {
        const opened = new Set([primary, ...links].flatMap((entry, at) => (entry.open ? [at] : [])));
        for (const entry of [primary, ...links]) endJoin(entry);
        load(saved(), opened);
        draw();
        for (const watch of watchers) watch();
      }
      return ok !== false;
    });
    return saving;
  };
  // An account or key still being added for a link is dropped when the link moves elsewhere.
  const endJoin = (entry) => { entry.join?.abandon(); entry.join = null; };
  // The chain is a list of entries: moving one keeps its own state with it, and the first one answers.
  const move = (from, to) => {
    if (from === to) return false;
    const order = [primary, ...links];
    if (from < 0 || from >= order.length || to < 0 || to >= order.length) return false;
    const [moved] = order.splice(from, 1);
    order.splice(to, 0, moved);
    // A first link on the instance's default keeps running on it as a reserve: its id is written in.
    for (const entry of order.slice(1)) if (!entry.model && allowDefault) entry.model = S.data.settings.defaultModel || "";
    primary = order[0];
    links = order.slice(1);
    draw();
    changed();
    return true;
  };

  // A chain that holds one model and no reserves (the instance's default) has nothing to order.
  const lone = reserves === 0;
  const instanceDefault = (index) => (index === 0 && allowDefault ? S.data.settings.defaultModel : "") || "";
  const summary = (index, entry, extra = []) => {
    const key = harnessOf(entry.model || instanceDefault(index));
    return h("span", { class: "chain-summary" },
      lone ? null : h("span", { class: "chain-n", "aria-hidden": "true" }, String(index + 1)),
      harnessMark(key),
      h("span", { class: "chain-text" },
        h("b", {}, raw(entry.model ? modelLabel(entry.model, { short: true }).split(" · ").slice(1).join(" · ") || entry.model : tr("Predefinito dell'istanza"))),
        h("small", {}, raw([tr(HARNESSES[key]?.label || key), accounts ? chainAccount(entry.model, entry.subscriptionId, entry.credentialId) : ""].filter(Boolean).join(" · ")))),
      ...extra);
  };

  // The same editor for the first link and every reserve: harness, where it runs, model, account.
  const editor = (entry, index, first) => {
    const key = harnessOf(entry.model || instanceDefault(index));
    const ready = chainHarnesses();
    const harnesses = Object.keys(HARNESSES).filter((each) => each === key || ready.includes(each));
    const chips = h("div", { class: "chain-harnesses", role: "radiogroup", "aria-label": tr("Harness") },
      ...harnesses.map((each) => h("button", { type: "button", role: "radio", class: `chain-harness${each === key ? " on" : ""}`, "aria-checked": String(each === key), title: harnessName(each), onclick: () => {
        if (each === key) return;
        const firstModel = (S.data.models || []).find((model) => harnessOf(model.id) === each && model.tools !== false && model.usable !== false);
        endJoin(entry);
        Object.assign(entry, { model: firstModel?.id || "", subscriptionId: "", credentialId: "", place: "" });
        draw();
        changed();
      } }, harnessMark(each), h("span", {}, tr(HARNESSES[each].label)))));
    const placeBook = key === "hermes" ? HERMES_PLACES : key === "pi" ? PI_PLACES : key === "cora" ? CORA_PLACES : null;
    const placeOf = (id) => {
      if (!id) return "";
      if (key === "hermes") return hermesPlaceOf(id);
      if (key === "pi") return piPlaceOf(id);
      if (String(id).startsWith("orcarouter/")) return "orcarouter";
      const known = (S.data.models || []).find((model) => model.id === id);
      if (known) return known.local ? "local" : "ollama";
      // With this machine's Ollama off or missing nothing local is listed: a model it does not list stays here, where it can be started.
      const silent = S.data.providers?.ollamaLocal && !(S.data.models || []).some((model) => model.provider === "ollama" && model.local);
      return silent && !/(^|[:-])cloud$/i.test(id) ? "local" : "ollama";
    };
    const places = placeBook ? Object.keys(placeBook).filter((each) => {
      if (each === "kimi") return Boolean(S.data.providers?.kimi);
      if (each === "orcarouter") return (S.data.models || []).some((model) => (key === "hermes" ? String(model.id).startsWith("hermes/orcarouter/") : model.provider === "orcarouter"));
      return true;
    }) : [];
    const place = places.includes(entry.place) ? entry.place : places.includes(placeOf(entry.model)) ? placeOf(entry.model) : places[0] || "";
    // On this machine a link shows what it runs on, what fits there and what to download, as the Brain always did.
    const onMachine = place === "local" && (key === "cora" || key === "hermes" || key === "pi");
    if (onMachine && !machineRead) {
      machineRead = true;
      loadMachine({ fresh: true }).then((data) => { if (data && box.isConnected) draw(); });
    }
    const view = onMachine && MACHINE.data ? machineView(MACHINE.data, first && hostChoice ? primary.host : "") : null;
    // One Ollama per card: the main link picks the server, and so the card. Reserves run on the first one.
    const hostList = view && first && hostChoice && view.hosts.length > 1 ? h("select", { "aria-label": tr("Scheda") },
      ...view.hosts.map((item) => h("option", { value: item.url, selected: item.url === view.host?.url, "data-icon": "chip" },
        raw(`${item.label || item.url}${item.version ? ` · Ollama ${item.version}` : ""}`)))) : null;
    hostList?.addEventListener("change", () => {
      if (hostList.value === view.host?.url) return;
      primary.host = hostList.value;
      draw();
      changed();
    });
    const listed = view && view.host && view.hosts[0] && view.host.url !== view.hosts[0].url ? hostModels(view.host, key) : null;
    const verdicts = view ? (model) => {
      if (!model.local || model.usable === false || !model.size || model.size < WEIGHTS_AT_LEAST) return [];
      const fit = verdictOf(localName(model.id), model.size, view);
      return fit ? [[fit.text, fit.kind]] : [];
    } : null;
    // Where it runs is picked from a list, like the model and the account.
    const placeList = places.length > 1 ? h("select", { "aria-label": tr(first ? labels.place : "Dove gira la riserva {number}", { number: index }) },
      ...places.map((each) => h("option", { value: each, selected: place === each, "data-icon": placeMark(placeBook, each) }, tr(placeBook[each][0])))) : null;
    placeList?.addEventListener("change", () => {
      const each = placeList.value;
      if (each === place) return;
      const firstModel = (S.data.models || []).find((model) => model.tools !== false && model.usable !== false && harnessOf(model.id) === key && (key === "hermes" ? hermesPlaceOf(model.id) : key === "pi" ? piPlaceOf(model.id) : placeOf(model.id)) === each);
      endJoin(entry);
      Object.assign(entry, { model: firstModel?.id || "", subscriptionId: "", credentialId: "", place: each });
      draw();
      changed();
    });
    const models = modelSelect(`model-${first ? "primary" : index}`, entry.model, { allowDefault: first && allowDefault, harness: key, place, models: listed, badges: verdicts });
    models.removeAttribute("name");
    models.setAttribute("aria-label", tr(first ? labels.model : "Modello della riserva {number}", { number: index }));
    // A model of the same harness keeps the account chosen for it; another harness does not.
    const keepsAccount = (before, after) => String(before).split("/")[0] === String(after).split("/")[0] && keyBackendOf(before) === keyBackendOf(after);
    models.addEventListener("change", () => {
      const same = keepsAccount(entry.model, models.value);
      if (!same) endJoin(entry);
      Object.assign(entry, { model: models.value, ...(same ? {} : { subscriptionId: "", credentialId: "" }) });
      draw();
      changed();
    });
    const account = accounts && entry.model ? brainAccountSelect(entry.model, entry, tr(first ? labels.account : "Account della riserva {number}", { number: index })) : null;
    // The list ends with the ways Settings has to add one more: they open right here, under it.
    const ways = account ? accountWays(entry.model) : [];
    for (const [value, label, mark] of ways) account.append(h("option", { value, "data-action": mark }, label));
    account?.addEventListener("change", () => {
      const way = ways.find(([value]) => value === account.value)?.[0];
      endJoin(entry);
      if (!way) {
        Object.assign(entry, brainAccountChange(entry.model, account.value, true));
        draw();
        changed();
        return;
      }
      const modelId = entry.model;
      entry.join = accountJoin(modelId, way, { service: accountOf(key, place).service,
        onDone: (id) => {
          entry.join = null;
          const mine = entry.model === modelId;
          if (mine) Object.assign(entry, brainAccountChange(modelId, id, true));
          draw();
          if (mine) changed();
        },
        onClose: () => { entry.join = null; draw(); } });
      draw();
    });
    const custom = h("input", { type: "text", autocomplete: "off", autocapitalize: "off", spellcheck: "false", placeholder: tr("id del modello, es. orcarouter/deepseek/deepseek-v4.1-flash") });
    custom.value = entry.model && !(S.data.models || []).some((model) => model.id === entry.model) ? entry.model : "";
    const useCustom = () => { const id = custom.value.trim(); if (!id) return; const same = keepsAccount(entry.model, id); if (!same) endJoin(entry); Object.assign(entry, { model: id, ...(same ? {} : { subscriptionId: "", credentialId: "" }) }); draw(); changed(); };
    const shown = (listed || S.data.models || []).find((model) => model.id === entry.model);
    const fit = verdicts && shown ? verdicts(shown)[0] : null;
    const fitLine = fit ? h("div", { class: "badges chain-fit" }, badge(fit[0], fit[1], fit[1] === "on" ? "check" : "alert")) : null;
    const setup = view?.host?.local && !view.host.reachable ? ollamaSetup(view.hardware.ollama?.setup || {}, machineReady) : null;
    const none = view?.host?.reachable && !(listed || S.data.models || []).some((model) => model.local && harnessOf(model.id) === key)
      ? h("small", { class: "muted" }, tr("Nessun modello installato qui: scaricane uno dall'elenco qui sotto.")) : null;
    const downloads = view?.host?.reachable ? ollamaDownloads(view, { harness: key, onReady: machineReady }) : null;
    // An Ollama on this machine lists the cloud models whether or not it may run them.
    const cloud = S.data.ollamaCloud || {};
    const pairing = key === "cora" && place === "ollama" && !cloud.signedIn
      && (S.data.models || []).some((model) => model.provider === "ollama" && !model.local && model.usable === false)
      ? h("div", { class: "notice warn" }, icon("alert"), h("div", { class: "stack-sm" },
        h("span", {}, h("b", {}, tr("Ollama Cloud non è collegato a questa macchina.")), " ",
          tr("I suoi modelli compaiono perché l'Ollama locale li elenca, ma rispondono solo dopo il collegamento.")),
        cloud.signinUrl ? h("span", {}, btn("Collega Ollama Cloud", { icon: "external", cls: "sm", href: cloud.signinUrl, target: "_blank" })) : null)) : null;
    const keyOf = (item) => `${item.model}|${item.subscriptionId || ""}|${item.credentialId || ""}`;
    const twin = first || !entry.model ? "" : keyOf(entry) === keyOf(primary) ? tr("È uguale al principale: scegli un altro account o un altro modello.")
      : links.some((item, at) => at < index - 1 && keyOf(item) === keyOf(entry)) ? tr("È già nella catena: scegli un altro account o un altro modello.") : "";
    let step = 1;
    const number = () => String(++step);
    const strip = onMachine ? (view ? machineStrip(view) : h("small", { class: "muted" }, tr("Guardo la macchina…"))) : null;
    return h("div", { class: "chain-body" },
      h("div", { class: "chain-step" }, h("span", { class: "label" }, "1 · Harness"), chips),
      placeList ? h("div", { class: "chain-step" }, h("span", { class: "label" }, `${number()} · Dove gira`), searchSelect(placeList, { placeholder: "Cerca dove gira" }), strip) : null,
      hostList ? h("div", { class: "chain-step" }, h("span", { class: "label" }, `${number()} · Scheda`), searchSelect(hostList, { placeholder: "Cerca una scheda" }),
        h("small", { class: "muted" }, tr("Ogni scheda ha il suo Ollama: scegliere il server è come scegliere la scheda."))) : null,
      h("div", { class: "chain-step" }, h("span", { class: "label" }, `${number()} · Modello`),
        placeList ? null : strip,
        setup, pairing,
        searchSelect(models, { placeholder: "Cerca un modello" }),
        fitLine, none,
        h("details", { class: "chain-custom" }, h("summary", {}, tr("Scrivi tu l'id")), h("div", { class: "input-row" }, custom, btn("Usa", { cls: "sm", onclick: useCustom }))),
        downloads),
      account ? h("div", { class: "chain-step" }, h("span", { class: "label" }, `${number()} · Account`), searchSelect(account, { placeholder: "Cerca un account" }),
        entry.join?.wake()) : null,
      twin ? h("p", { class: "notice warn", role: "alert" }, icon("alert"), h("span", {}, twin)) : null,
      h("div", { class: "chain-done" }, btn("Fatto", { icon: "check", cls: "sm", disabled: Boolean(twin), onclick: () => { entry.open = false; draw(); } })));
  };

  const link = (entry, index) => {
    const first = index === 0;
    const node = h("div", { class: `chain-link${entry.open ? " open" : ""}${first ? " primary" : ""}`, role: "listitem" });
    const remove = !first ? btn("", { icon: "trash", cls: "ghost sm only-icon", title: tr("Togli questa riserva"), onclick: () => { endJoin(entry); links.splice(index - 1, 1); draw(); changed(); } }) : null;
    remove?.setAttribute("aria-label", tr("Togli la riserva {number}", { number: index }));
    const up = index > 1 ? h("button", { type: "button", class: "btn ghost sm only-icon", title: tr("Prima nella catena"), "aria-label": tr("Sposta prima la riserva {number}", { number: index }), onclick: () => move(index, index - 1) }, icon("arrowUp")) : null;
    const grip = entry.model && !lone ? reorderGrip({ list: box, rows: ".chain-link", row: node, index, idle: draw,
      label: tr("Sposta il modello {number} nella catena", { number: index + 1 }),
      move: (from, to, keyboard) => {
        const moved = move(from, to);
        if (moved && keyboard) {
          focusGrip(box, ".chain-link", to);
          saving.then((ok) => { if (!ok) focusGrip(box, ".chain-link", from); });
        }
        return moved;
      } }) : null;
    const head = h("div", { class: "chain-row" },
      grip,
      h("button", { type: "button", class: "chain-head", "aria-expanded": String(entry.open), onclick: () => { entry.open = !entry.open; draw(); } },
        summary(index, entry, first && !lone ? [badge("Principale", "on")] : []),
        h("span", { class: `chain-toggle${entry.open ? " open" : ""}`, "aria-hidden": "true", title: tr(entry.open ? "Chiudi" : "Modifica") }, icon("next"))),
      first ? null : h("span", { class: "chain-actions" }, up, remove));
    node.append(head);
    if (entry.open) node.append(editor(entry, index, first));
    return node;
  };

  const draw = () => {
    const add = links.length < reserves ? btn("Aggiungi riserva", { icon: "plus", cls: "ghost chain-add", onclick: () => {
      for (const one of links) one.open = false;
      const own = primary.model || instanceDefault(0);
      const provider = String(own).split("/")[0];
      const taken = new Set([primary.subscriptionId, ...links.map((item) => item.subscriptionId)].filter(Boolean));
      // Another account of the same harness first, as Seb chains them; otherwise another model of
      // the same harness on an account that answers. Never a harness picked for the person out of the blue.
      const ready = CLI_NAMES[provider] ? (S.data.subscriptions || []).filter((item) => item.provider === provider && !item.resident && item.status === "ready") : [];
      const free = ready.find((item) => !taken.has(item.id));
      const key = harnessOf(own);
      const sibling = (S.data.models || []).find((model) => model.id !== own && harnessOf(model.id) === key && model.tools !== false && model.usable !== false);
      links.push(free ? { model: own, subscriptionId: free.id, credentialId: "", open: true }
        : { model: sibling?.id || own, subscriptionId: ready[0]?.id || "", credentialId: "", open: true });
      draw();
      changed();
    } }) : null;
    const space = spaceBackups ? [...(S.data.settings.brainBackups || []), ...(S.data.settings.decisionBackups || [])].filter((entry) => entry?.model).map((entry) => modelLabel(entry.model, { short: true })).filter((label, at, all) => all.indexOf(label) === at) : [];
    const rows = [link(primary, 0), ...links.map((entry, at) => link(entry, at + 1)), ...(add ? [add] : [])];
    if (empty && !links.length) rows.push(h("p", { class: "chain-hint muted" }, tr(empty)));
    if (space.length) rows.push(h("p", { class: "chain-hint muted" }, tr("Se nessuna di queste risponde, Cora prova le riserve dello Space: {list}.", { list: space.join(", ") })));
    box.replaceChildren(...rows);
  };
  draw();
  const node = h("div", { class: "stack-sm" }, hint ? h("p", { class: "muted chain-hint" }, tr(hint)) : null, box);
  return {
    node,
    open: () => { primary.open = true; draw(); },
    model: () => primary.model,
    primary: () => value().primary,
    fallbacks: () => value().fallbacks,
    host: () => primary.host || "",
    onModel: (fn) => { watchers.push(fn); },
  };
}

/**
 * One of the space's own chains in its Settings row (the librarian's, the decider's, the instance's
 * default model): the same chain as an agent's Brain, saved as it changes like the rest of
 * Settings. `keys` names its settings: the model, and the account and backups where it has them.
 * `onSaved` runs after each save that went through.
 */
function settingsChain(row, { keys, fallbackModel = "", onSaved = () => {}, ...options }) {
  const saved = () => {
    const settings = S.data.settings;
    return {
      model: settings[keys.model] || fallbackModel,
      subscriptionId: keys.subscription ? settings[keys.subscription] || "" : "",
      credentialId: keys.credential ? settings[keys.credential] || "" : "",
      fallbacks: keys.backups ? settings[keys.backups] || [] : [],
    };
  };
  return modelChain(saved(), { hint: "", spaceBackups: false, ...options, saved, onChange: async ({ primary, fallbacks }) => {
    // A first link with nothing chosen yet has nothing to save where there is no instance default.
    if (!primary.model && options.allowDefault === false) return true;
    const changes = { [keys.model]: primary.model };
    if (keys.subscription) changes[keys.subscription] = primary.subscriptionId;
    if (keys.credential) changes[keys.credential] = primary.credentialId;
    if (keys.backups) changes[keys.backups] = fallbacks;
    const ok = await saveSettings(changes, row);
    if (ok) onSaved();
    return ok;
  } });
}

function brainTab(agent) {
  const chain = modelChain(agent, { hosts: true });
  const effort = effortSelect(agent, () => chain.model() || S.data.settings.defaultModel || "");
  chain.onModel(effort.refresh);
  const model = panel({ icon: "chip", title: "Modello e account", hint: "Harness, dove gira, modello e account: uguale per il principale e per le riserve." }, chain.node);
  const effortPick = searchSelect(effort.select, { placeholder: "Cerca un livello" });
  chain.onModel(effortPick.refresh);
  const reasoning = panel({ icon: "spark", title: "Ragionamento", hint: "Quanto pensa prima di rispondere: più alto è più accurato ma più lento." }, setRows(
    setRow("Livello", effort.note, effortPick)));
  const computer = panel({ icon: "monitor", title: "Computer" }, setRows(
    setRow("Usa il suo computer", "Un desktop Linux tutto suo, che vedi anche tu.", switchInput("tools", "", agent.tools ?? true))));
  const form = h("form", { id: `agent-brain-${agent.id}`, class: "agent-settings-save" },
    h("div", { class: "savebar" }, h("span", { class: "spacer" }), btn("Salva", { icon: "check", type: "submit", cls: "primary" })));
  for (const pane of [model, reasoning, computer]) {
    for (const input of pane.querySelectorAll("input, select, textarea")) input.setAttribute("form", form.id);
  }
  const workspace = sectionWorkspace({ title: "Cervello", base: `#/agent/${agent.id}/cervello`, current: route()[3], entries: [
    ["modello", "Modello e account", "chip", "Harness, modello e abbonamento", [model]],
    ["ragionamento", "Ragionamento", "spark", "Quanto pensa prima di rispondere", [reasoning]],
    ["computer", "Computer", "monitor", "Desktop e strumenti", [computer]],
  ] });
  workspace.querySelector(".email-workspace-detail").append(form);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const chosen = chain.primary();
    const body = {
      model: chosen.model,
      ollamaHost: chain.host(),
      subscriptionId: chosen.model ? chosen.subscriptionId : "",
      credentialId: chosen.model ? chosen.credentialId : "",
      fallbacks: chain.fallbacks(),
      tools: form.elements.tools.checked,
      effort: data.get("effort"),
      think: false,
    };
    if (!await guard(api(`/api/agents/${agent.id}`, { method: "PUT", body }), "Salvato")) return;
    await loadState();
    renderAgent();
  });
  return workspace;
}

function modelSelect(name, current, { allowDefault = true, harness = "", place = "", models = null, badges = null } = {}) {
  const select = h("select", { name });
  if (allowDefault) select.append(h("option", { value: "" }, tr("Predefinito ({model})", { model: modelLabel(S.data.settings.defaultModel) })));
  const groups = {};
  const wanted = harness ? HARNESSES[harness]?.providers || [] : null;
  // The place inside a harness (Ollama Cloud, this machine, DeepSeek, Kimi) narrows the same list.
  const inPlace = (model) => {
    if (!place) return true;
    if (harness === "hermes") return hermesPlaceOf(model.id) === place;
    if (harness === "pi") return piPlaceOf(model.id) === place;
    if (harness === "cora") {
      if (place === "orcarouter") return model.provider === "orcarouter";
      if (place === "local") return model.provider === "ollama" && Boolean(model.local);
      return model.provider === "ollama" && !model.local;
    }
    return true;
  };
  // An Ollama on this machine also proxies the cloud models: they are not the same thing.
  const known = models || S.data.models;
  for (const model of known) {
    if (wanted && !wanted.includes(model.provider)) continue;
    if (!inPlace(model)) continue;
    (groups[model.provider === "ollama" && model.local ? "ollama-local" : model.provider] ||= []).push(model);
  }
  for (const provider of ["ollama-local", ...Object.keys(PROVIDERS)]) {
    const list = groups[provider];
    if (!list?.length) continue;
    const version = harnessVersion(provider);
    select.append(h("optgroup", { label: `${tr(PROVIDER_GROUPS[provider] || PROVIDERS[provider] || provider)}${version ? ` · ${version}` : ""}` },
      list.map((model) => h("option", { value: model.id, selected: model.id === current, disabled: model.usable === false && model.id !== current, "data-badges": badges?.(model)?.length ? JSON.stringify(badges(model)) : null },
        `${model.label}${model.size ? ` · ${gbFromBytes(model.size)} GB` : ""}${model.vision ? tr(" · vede") : ""}${model.tools ? "" : tr(" · senza strumenti")}${model.usable === false ? ` · ${tr(model.reason || "non disponibile")}` : ""}`))));
  }
  if (current && !known.some((model) => model.id === current)) select.append(h("option", { value: current, selected: true }, tr("{model} (non disponibile ora)", { model: current })));
  return select;
}

/**
 * The model list, plus a box to type any model id (provider/model) that the
 * list does not show. When the box is filled it wins, and the list dims.
 */
function modelPicker(name, current, options) {
  const select = modelSelect(name, current, options);
  const custom = h("input", { type: "text", name: `${name}Custom`, autocomplete: "off", autocapitalize: "off", spellcheck: "false", placeholder: "oppure scrivi l'id, es. orcarouter/deepseek/deepseek-v4.1-flash" });
  custom.addEventListener("input", () => { select.disabled = Boolean(custom.value.trim()); });
  return h("div", { class: "model-pick" }, select, custom);
}

/**
 * Which account a librarian model runs on: a subscription for the CLIs, a key for
 * DeepSeek and Hermes, nothing to choose for the others.
 */
function brainAccountSelect(modelId, { subscriptionId = "", credentialId = "" } = {}, label = "Account") {
  if (piPlaceOf(modelId) === "local") return null;
  const provider = String(modelId || "").split("/")[0];
  const backend = keyBackendOf(modelId);
  if (CLI_NAMES[provider]) {
    const all = (S.data.subscriptions || []).filter((item) => item.provider === provider);
    const resident = all.find((item) => item.resident);
    const options = [h("option", { value: "", selected: !subscriptionId }, raw(`${tr("Account del server")}${resident ? ` · ${tr(SUBSCRIPTION_STATES[resident.status] || resident.status)}` : ""}`)),
      ...all.filter((item) => !item.resident).map((item) => h("option", { value: item.id, selected: item.id === subscriptionId }, raw(`${item.email || item.label} · ${tr(SUBSCRIPTION_STATES[item.status] || item.status)}`)))];
    return h("select", { "aria-label": tr(label) }, options);
  }
  if (backend) {
    const keys = (S.data.credentials || []).filter((item) => item.provider === backend);
    return h("select", { "aria-label": tr(label) }, h("option", { value: "", selected: !credentialId }, tr("Chiave dello space")),
      ...keys.map((item) => h("option", { value: item.id, selected: item.id === credentialId }, raw(item.label || item.id))));
  }
  return null;
}

function brainAccountChange(modelId, value, plain = false) {
  const keyed = Boolean(keyBackendOf(modelId));
  if (plain) return { subscriptionId: keyed ? "" : value, credentialId: keyed ? value : "" };
  return { brainSubscriptionId: keyed ? "" : value, brainCredentialId: keyed ? value : "" };
}

/** The model a form asks for: the typed id if there is one, otherwise the list. */
function pickedModel(data, name) {
  return String(data.get(`${name}Custom`) || "").trim() || data.get(name) || "";
}

/** The program each subscription runs through, which is what has to be installed. */
const CLI_NAMES = { claude: "Claude Code", codex: "Codex", grok: "Grok Build", muse: "Muse Code", gemini: "Antigravity CLI", kimi: "Kimi Code", qwen: "Qwen Code", mistral: "Mistral Vibe", pi: "Pi" };
const SUBSCRIPTION_STATES = { disconnected: "Da collegare", connecting: "Accesso in corso", ready: "Collegata", error: "Accesso non riuscito" };

function subscriptionDisplay(record) {
  const { id, provider, resident, email, label, plan, status, installed, issue, connectedBy, login } = record;
  return { id, provider, resident, email, label, plan, status, installed, issue, connectedBy, login };
}

async function refreshSubscriptions(provider) {
  const ready = () => (S.data.subscriptions || []).filter((record) => record.provider === "gemini" && record.status === "ready").map((record) => record.id).join(",");
  const previous = ready();
  S.data.subscriptions = await api("/api/subscriptions");
  if (provider === "gemini" && previous !== ready()) {
    S.data.models = (await api("/api/state")).models;
    for (const node of document.querySelectorAll(".brain")) node.refreshModels?.();
  }
}

/** Whose an account is, as the person looking at the panel reads it. */
function isOwnAccount(record) {
  return Boolean(!record.resident && record.connectedBy?.id && record.connectedBy.id === S.data.currentUser?.id);
}
function accountOwner(record) {
  if (record.resident) return tr("Account del server");
  if (isOwnAccount(record)) return tr("Il tuo account");
  if (record.connectedBy?.name) return tr("Account di {name}", { name: record.connectedBy.name });
  return tr("Account collegato");
}

function subscriptionDeviceHelp() {
  return h("details", { class: "subscription-help" },
    h("summary", {}, icon("info"), "Problemi con il codice dispositivo?"),
    h("p", {}, "Abilita l'accesso con codice dispositivo nelle impostazioni Sicurezza di ChatGPT. Per un account aziendale deve abilitarlo un amministratore nei permessi del workspace."),
    h("a", { href: "https://learn.chatgpt.com/docs/auth#preferred-device-code-authentication-beta", target: "_blank", rel: "noopener" }, "Guida ufficiale OpenAI", icon("external")));
}

function subscriptionProgress(message) {
  return h("div", { class: "subscription-progress", role: "status", "aria-live": "polite" },
    h("span", { class: "subscription-spinner", "aria-hidden": "true" }), h("span", {}, message));
}

/** A sign-in under way: the official page to open, the device code to confirm, or an authorization to verify. */
function subscriptionLoginSteps(record, name, { authCode, act, busy = false }) {
  const out = [];
  const verifying = record.login?.phase === "verifying";
  authCode.disabled = busy || verifying;
  const step = (number, title, ...children) => h("li", {}, h("span", { class: "subscription-step", "aria-hidden": "true" }, number), h("div", { class: "subscription-step-body" }, h("b", {}, title), ...children));
  if (record.login?.url) {
    const open = btn(tr("Apri {provider}", { provider: name }), { icon: "external", cls: "primary", href: record.login.url, target: "_blank" });
    const steps = h("ol", { class: "subscription-steps" });
    if (record.login.userCode) {
      // Grok and Meta open the page with the code already in it: there it only has to match.
      const confirmOnly = record.login.url.includes(record.login.userCode);
      steps.append(step("1", confirmOnly ? "Il codice da confermare" : "Copia il codice", h("div", { class: "subscription-code" },
        h("strong", { tabindex: "0", "aria-label": "Codice dispositivo" }, raw(record.login.userCode)),
        btn("", { icon: "copy", cls: "ghost", title: "Copia codice", onclick: async () => {
          try { await navigator.clipboard.writeText(record.login.userCode); toast("Copiato"); }
          catch { toast("Non riesco a copiare: selezionalo a mano", true); }
        } }))),
      step("2", tr("Accedi a {provider}", { provider: name }), h("p", {}, confirmOnly
        ? "Controlla che la pagina ufficiale mostri lo stesso codice e autorizza il collegamento."
        : "Incolla il codice nella pagina ufficiale e autorizza il collegamento."), open));
    } else {
      steps.append(step("1", tr("Accedi a {provider}", { provider: name }), h("p", {}, "Apri la pagina ufficiale e autorizza il collegamento."), open));
      if (record.login.manualCode) {
        const complete = btn(verifying ? "Verifica dell'autorizzazione…" : "Completa collegamento", { icon: "check", cls: "subscription-complete", disabled: busy || verifying || !authCode.value.trim(), onclick: () => {
          if (!authCode.value.trim()) { authCode.focus(); return; }
          const code = authCode.value;
          act(() => api(`/api/subscriptions/${record.id}/code`, { method: "POST", body: { code } }), "Verifica dell'autorizzazione…");
        } });
        steps.append(step("2", "Torna qui con il codice", field("Codice di autorizzazione", pasteField(authCode, { confirm: complete, ready: () => !busy && !verifying })), complete));
      }
    }
    out.push(steps);
  }
  out.push(h("div", { class: "subscription-footer" },
    subscriptionProgress(verifying ? "Verifica dell'autorizzazione…" : record.login?.url ? "In attesa di autorizzazione" : "Preparazione dell'accesso…"),
    btn("Annulla", { cls: "ghost", disabled: busy, onclick: () => act(() => api(`/api/subscriptions/${record.id}/cancel`, { method: "POST" }), "Annullamento dell'accesso…") })));
  if (record.provider === "codex") out.push(subscriptionDeviceHelp());
  return out;
}

/** The harnesses whose account is an API key: signed in from the browser or pasted (Mistral). */
const KEY_ACCOUNTS = { mistral: { page: "https://console.mistral.ai/api-keys", where: "console.mistral.ai → API Keys" } };

/**
 * The key form of an account that is an API key, beside the browser sign-in: a password field with
 * «Incolla» and «Collega», kept across redraws. `submit(key)` sends it; Mistral checks it first.
 */
function subscriptionKeyForm(provider, input, { submit, busy = false, cancel = null }) {
  const info = KEY_ACCOUNTS[provider];
  const button = btn(busy ? "Verifica della chiave…" : "Collega", { icon: busy ? "refresh" : "check", cls: "primary subscription-key-submit", disabled: busy || !input.value.trim(), onclick: () => {
    if (!input.value.trim()) { input.focus(); return; }
    submit(input.value.trim());
  } });
  input.disabled = busy;
  if (!input.keyBound) {
    input.keyBound = true;
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      input.closest(".subscription-key")?.querySelector(".subscription-key-submit")?.click();
    });
  }
  return h("div", { class: "subscription-key" },
    h("p", { class: "subscription-description" }, tr("Incolla una chiave API {provider} ({where}): Cora la verifica con {provider} prima di salvarla.", { provider: PROVIDER_SHORT[provider], where: info.where }), " ",
      h("a", { href: info.page, target: "_blank", rel: "noopener" }, "Apri la pagina delle chiavi", icon("external"))),
    h("div", { class: "input-row token" }, pasteField(input, { confirm: button, ready: () => !busy }), button),
    cancel ? h("div", { class: "subscription-footer" }, btn("Annulla", { cls: "ghost", disabled: busy, onclick: cancel })) : null);
}

/**
 * What closes a Brain account list: the ways Settings has to add one more. A subscription harness
 * installed here offers «Collega un altro account» (and «Usa una chiave API» where an account can be
 * a key); a model on a key offers «Aggiungi la tua chiave». Each is [value, label, icon].
 */
function accountWays(modelId) {
  const provider = String(modelId || "").split("/")[0];
  if (CLI_NAMES[provider]) return S.data.providers?.[provider]
    ? [["+login", "Collega un altro account", "plus"], ...(KEY_ACCOUNTS[provider] ? [["+key", "Usa una chiave API", "key"]] : [])] : [];
  return keyBackendOf(modelId) ? [["+credential", "Aggiungi la tua chiave", "plus"]] : [];
}

/**
 * One more account or key, asked for at the end of a Brain account list, with Settings' own steps
 * in place under it: «Collega un altro account» signs in from the browser at once, «Usa una chiave
 * API» and «Aggiungi la tua chiave» open their key field. `onDone(id)` hands over the new account or
 * key as soon as it is ready; «Annulla» removes the account it made and calls `onClose()`.
 */
function accountJoin(modelId, way, { service = "", onDone = () => {}, onClose = () => {} } = {}) {
  const provider = String(modelId || "").split("/")[0];
  const backend = keyBackendOf(modelId);
  const keyed = way === "+credential";
  const name = provider === "pi" && PI_SERVICES[service] ? `Pi · ${PI_SERVICES[service]}` : PROVIDER_SHORT[keyed ? backend : provider] || provider;
  const root = h("div", { class: "account-join", role: "group", "aria-label": keyed ? "Aggiungi la tua chiave" : way === "+key" ? "Usa una chiave API" : "Collega un altro account" });
  const authCode = h("input", { type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-label": "Codice di autorizzazione", placeholder: "Incolla il codice di autorizzazione" });
  authCode.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    root.querySelector(".subscription-complete")?.click();
  });
  const keyInput = way === "+key" ? subscriptionKeyInput(provider) : null;
  const secret = keyed ? h("input", { type: "password", autocomplete: "new-password", autocapitalize: "off", spellcheck: "false", placeholder: "Incolla la chiave API", "aria-label": "La tua chiave API" }) : null;
  const label = keyed ? h("input", { type: "text", autocomplete: "off", placeholder: "Nome, se ti serve", "aria-label": "Nome della chiave" }) : null;
  let madeId = "";
  let busy = false;
  let progress = "";
  let error = "";
  let ended = false;
  let polling = false;
  let away = 0;
  let snapshot = "";
  const made = () => (S.data.subscriptions || []).find((item) => item.id === madeId);

  async function act(fn, message = "Verifica del collegamento…") {
    if (busy || ended) return;
    busy = true;
    progress = message;
    error = "";
    draw();
    try { await fn(); }
    catch (failure) { error = failure.message; }
    if (!keyed) {
      try { await refreshSubscriptions(provider); }
      catch { error ||= "Impossibile aggiornare il collegamento. Riprova."; }
    }
    busy = false;
    draw();
    wake();
  }
  // The account this list made and that never got ready goes with it: no «Da collegare» left behind.
  const drop = () => {
    const record = made();
    if (!record || record.status === "ready") return;
    api(`/api/subscriptions/${record.id}`, { method: "DELETE" }).then(() => refreshSubscriptions(provider)).catch(() => {});
  };
  const close = () => {
    if (ended) return;
    ended = true;
    drop();
    onClose();
  };
  const signIn = () => act(async () => {
    if (!madeId) {
      const record = await api("/api/subscriptions", { method: "POST", body: { provider, label: provider === "pi" ? `Pi · ${PI_SERVICES[service] || ""}` : PROVIDER_SHORT[provider], ...(provider === "pi" ? { service } : {}) } });
      madeId = record.id;
    }
    await api(`/api/subscriptions/${madeId}/login`, { method: "POST" });
  }, "Preparazione dell'accesso…");
  const sendKey = (key) => act(async () => {
    const record = await api("/api/subscriptions", { method: "POST", body: { provider, label: PROVIDER_SHORT[provider] } });
    try { await api(`/api/subscriptions/${record.id}/key`, { method: "POST", body: { key } }); }
    catch (failure) {
      await api(`/api/subscriptions/${record.id}`, { method: "DELETE" }).catch(() => {});
      throw failure;
    }
    keyInput.value = "";
    madeId = record.id;
  }, "Verifica della chiave…");
  const addKey = () => act(async () => {
    const value = secret.value.trim();
    if (!value) return;
    const { models, ...saved } = await api("/api/credentials", { method: "POST", body: { provider: backend, secret: value, label: label.value.trim() } });
    S.data.credentials = [...(S.data.credentials || []).filter((item) => item.id !== saved.id), saved];
    secret.value = "";
    madeId = saved.id;
  }, "Verifica della chiave…");

  function draw() {
    if (ended) return;
    const record = made();
    if (!busy && madeId && (keyed ? !error : record?.status === "ready")) {
      ended = true;
      onDone(madeId);
      return;
    }
    // «Annulla» in the sign-in steps: back to the list as it was.
    if (!busy && !error && way === "+login" && madeId && (!record || record.status === "disconnected")) { close(); return; }
    const next = JSON.stringify({ busy, progress, error, status: record?.status, login: record?.login, issue: record?.issue });
    if (next === snapshot) return;
    snapshot = next;
    const kids = [];
    if (error) kids.push(h("p", { class: "subscription-error", role: "alert" }, icon("alert"), tr(error)));
    if (way === "+login") {
      if (record?.status === "connecting") kids.push(...subscriptionLoginSteps(record, name, { authCode, act, busy }));
      else if (busy) kids.push(subscriptionProgress(progress));
      else {
        if (record?.status === "error") kids.push(h("p", { class: "subscription-error", role: "alert" }, icon("alert"), record.issue === "isolation"
          ? "Questa istanza non supporta ancora il collegamento. Aggiorna Claude Code sul server e riprova."
          : "L'accesso non è stato completato. Riprova quando vuoi."));
        kids.push(h("div", { class: "subscription-footer" },
          btn(tr("Collega {provider}", { provider: name }), { icon: "external", cls: "primary", onclick: signIn }),
          btn("Annulla", { cls: "ghost", onclick: close })));
      }
    } else if (way === "+key") kids.push(subscriptionKeyForm(provider, keyInput, { submit: sendKey, busy, cancel: close }));
    else {
      const add = btn(busy ? "Verifica della chiave…" : "Aggiungi la tua chiave", { icon: busy ? "refresh" : "plus", cls: "primary", onclick: addKey });
      secret.disabled = busy;
      label.disabled = busy;
      kids.push(h("div", { class: "input-row hermes-key-add" }, pasteField(secret, { confirm: add, ready: () => !busy }), label),
        h("div", { class: "subscription-footer" }, add, btn("Annulla", { cls: "ghost", disabled: busy, onclick: close })));
    }
    root.replaceChildren(...kids);
  }

  // While the sign-in waits for the browser, its state is read again, as in Settings.
  const poll = async () => {
    away = root.isConnected ? 0 : away + 1;
    if (ended || away > 40) { polling = false; return; }
    if (!busy && made()?.status === "connecting") {
      try { await refreshSubscriptions(provider); } catch {}
      draw();
    }
    setTimeout(poll, 1500);
  };
  function wake() {
    away = 0;
    if (!polling && !ended) { polling = true; setTimeout(poll, 1500); }
    return root;
  }
  draw();
  if (way === "+login") signIn();
  return {
    node: root,
    wake,
    /** The link moved on (another harness, place or model): the half-made account goes. */
    abandon() {
      if (ended) return;
      ended = true;
      drop();
    },
  };
}

function subscriptionKeyInput(provider) {
  return h("input", { type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-label": tr("Chiave API {provider}", { provider: PROVIDER_SHORT[provider] }), placeholder: tr("Chiave API {provider}", { provider: PROVIDER_SHORT[provider] }) });
}

/**
 * Every account of one subscription harness, as Settings manages them: whose
 * it is, its state, which agents use it, a check and a removal, and
 * "Aggiungi account" for one more. An account being signed in shows its steps
 * in place; a code typed for it survives the redraws.
 */
function subscriptionAccounts(provider, { onChange = () => {} } = {}) {
  const name = PROVIDER_SHORT[provider];
  const root = h("div", { class: "accounts", "data-provider": provider });
  const codes = new Map();
  // An account that is a key: the field and whose key it becomes ("new" for one more account).
  const keyInput = KEY_ACCOUNTS[provider] ? subscriptionKeyInput(provider) : null;
  let keyFor = "";
  let busy = false;
  let progress = "";
  let error = "";
  let snapshot = "";
  async function act(fn, message = "Verifica del collegamento…") {
    if (busy) return;
    busy = true;
    progress = message;
    error = "";
    draw(true);
    try { await fn(); }
    catch (failure) { error = failure.message; }
    try { await refreshSubscriptions(provider); }
    catch { error ||= "Impossibile aggiornare il collegamento. Riprova."; }
    busy = false;
    draw(true);
  }
  const add = (service = "") => act(async () => {
    const record = await api("/api/subscriptions", { method: "POST", body: { provider, label: service ? `Pi · ${PI_SERVICES[service]}` : name, ...(service ? { service } : {}) } });
    await api(`/api/subscriptions/${record.id}/login`, { method: "POST" });
  }, "Preparazione dell'accesso…");
  const submitKey = (key) => act(async () => {
    if (keyFor && keyFor !== "new") await api(`/api/subscriptions/${keyFor}/key`, { method: "POST", body: { key } });
    else {
      const record = await api("/api/subscriptions", { method: "POST", body: { provider, label: name } });
      try { await api(`/api/subscriptions/${record.id}/key`, { method: "POST", body: { key } }); }
      catch (failure) {
        await api(`/api/subscriptions/${record.id}`, { method: "DELETE" }).catch(() => {});
        throw failure;
      }
    }
    keyInput.value = "";
    keyFor = "";
  }, "Verifica della chiave…");
  function draw(force = false) {
    const records = (S.data.subscriptions || []).filter((item) => item.provider === provider && !item.resident);
    for (const [id, code] of codes) {
      const record = records.find((item) => item.id === id);
      if (!record || record.status === "ready" || record.status === "disconnected") code.value = "";
      if (!record) codes.delete(id);
    }
    if (keyFor && keyFor !== "new" && !records.some((record) => record.id === keyFor)) keyFor = "";
    const next = JSON.stringify({ records: records.map(subscriptionDisplay), busy, progress, error, keyFor, usage: (S.data.agents || []).map((agent) => [agent.id, agent.subscriptionId]) });
    if (!force && next === snapshot) return;
    snapshot = next;
    root.setAttribute("aria-busy", String(busy || records.some((record) => record.login?.phase === "verifying")));
    const installed = Boolean(S.data.providers?.[provider]);
    const rows = records.map((record) => {
      const used = (S.data.agents || []).filter((agent) => agent.subscriptionId === record.id).length;
      if (!codes.has(record.id)) codes.set(record.id, h("input", { type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-label": "Codice di autorizzazione", placeholder: "Incolla il codice di autorizzazione" }));
      const remove = btn("", { icon: "trash", cls: "sm ghost danger", title: used ? "In uso: prima scegli un altro account nel Cervello dell'agente" : "Rimuovi account", disabled: Boolean(used) || busy,
        onclick: () => act(() => api(`/api/subscriptions/${record.id}`, { method: "DELETE" }), "Rimozione dell'account…") });
      return h("div", { class: `account ${record.status}` },
        h("div", { class: "account-row" },
          h("span", { class: `subscription-option-dot ${record.status}`, "aria-hidden": "true" }),
          h("div", { class: "grow" }, h("b", {}, raw(record.email || record.label || name)),
            // An account that is a key has no address to tell it apart: its plan does.
            h("small", {}, raw(`${accountOwner(record)} · `), KEY_ACCOUNTS[provider] && record.plan ? raw(`${record.plan} · `) : null, SUBSCRIPTION_STATES[record.status] || raw(record.status),
              used ? raw(` · ${used === 1 ? tr("Usato da un agente") : tr("Usato da {count} agenti", { count: used })}`) : null)),
          h("div", { class: "account-actions" },
            record.status === "ready" ? btn("", { icon: "refresh", cls: "sm ghost", title: "Verifica collegamento", disabled: busy, onclick: () => act(() => api(`/api/subscriptions/${record.id}/check`, { method: "POST" })) }) : null,
            record.status === "disconnected" || record.status === "error"
              ? btn("Ricollega", { icon: "external", cls: "sm", title: "Ricollega", disabled: busy, onclick: () => act(() => api(`/api/subscriptions/${record.id}/login`, { method: "POST" }), "Preparazione dell'accesso…") }) : null,
            keyInput && (record.status === "disconnected" || record.status === "error")
              ? btn("Usa una chiave", { icon: "key", cls: "sm ghost", disabled: busy, onclick: () => { keyFor = keyFor === record.id ? "" : record.id; draw(true); keyInput.focus(); } }) : null,
            remove)),
        keyInput && keyFor === record.id ? subscriptionKeyForm(provider, keyInput, { submit: submitKey, busy, cancel: () => { keyFor = ""; draw(true); } }) : null,
        record.status === "error" ? h("p", { class: "subscription-error", role: "alert" }, icon("alert"), record.issue === "isolation"
          ? "Questa istanza non supporta ancora il collegamento. Aggiorna Claude Code sul server e riprova."
          : "L'accesso non è stato completato. Riprova quando vuoi.") : null,
        record.status === "connecting" ? h("div", { class: "account-login" }, subscriptionLoginSteps(record, name, { authCode: codes.get(record.id), act, busy })) : null);
    });
    root.replaceChildren(...[
      error ? h("p", { class: "subscription-error", role: "alert" }, icon("alert"), tr(error)) : null,
      busy ? subscriptionProgress(progress) : null,
      rows.length ? h("div", { class: "account-list" }, rows)
        : h("p", { class: "accounts-empty" }, installed ? tr("Nessun altro account {provider} collegato.", { provider: name })
          : tr("{cli} non è installato su questa macchina, quindi non c'è ancora niente da collegare. Installalo sul server con l'utente di Cora e questa scheda si accende da sola.", { cli: CLI_NAMES[provider] || name })),
      installed ? h("div", { class: "accounts-add" }, provider === "pi"
        ? Object.entries(PI_SERVICES).map(([service, label]) => btn(tr("Collega {provider}", { provider: label }), { icon: "plus", cls: rows.length ? "" : "primary", disabled: busy, onclick: () => add(service) }))
        : [btn(keyInput ? tr("Accedi con {provider}", { provider: name }) : "Aggiungi account", { icon: keyInput ? "external" : "plus", cls: rows.length ? "" : "primary", disabled: busy, onclick: () => add() }),
          keyInput ? btn("Usa una chiave API", { icon: "key", cls: "ghost", disabled: busy, onclick: () => { keyFor = keyFor === "new" ? "" : "new"; draw(true); if (keyFor) keyInput.focus(); } }) : null]) : null,
      installed && keyInput && keyFor === "new" ? subscriptionKeyForm(provider, keyInput, { submit: submitKey, busy, cancel: () => { keyFor = ""; draw(true); } }) : null,
    ].filter(Boolean));
    onChange();
  }
  const poll = async () => {
    if (!root.isConnected) return;
    if (!busy && S.data.subscriptions?.some((item) => item.provider === provider && item.status === "connecting")) {
      try {
        await refreshSubscriptions(provider);
        draw();
      } catch {}
    }
    setTimeout(poll, 1500);
  };
  draw(true);
  root.refreshSubscription = () => draw();
  setTimeout(poll, 1500);
  return root;
}

function subscriptionPicker(currentId, { manage = false, isNew = false } = {}) {
  let provider = "";
  // A Pi account is signed in to one service: the picker offers only the accounts of the one this brain needs.
  let service = "";
  const accounts = () => [...new Map([...(S.data.quotaAccounts || []).filter(item => item.id === currentId), ...(S.data.subscriptions || [])].map(item => [item.id, item])).values()]
    .filter((item) => item.provider !== "pi" || !service || item.service === service);
  let initialProvider = null;
  let selectedId = currentId || "";
  let choosing = !selectedId;
  let requestBusy = false;
  let progress = "";
  let actionError = "";
  let snapshot = "";
  const selections = new Map();
  // An account that is a key (Mistral): its field per provider, kept across redraws, and whether it is open.
  const keyInputs = new Map();
  const keyInput = () => keyInputs.get(provider) || keyInputs.set(provider, subscriptionKeyInput(provider)).get(provider);
  let keyOpen = false;
  const input = h("input", { type: "hidden", name: "subscriptionId" });
  const content = h("div", { class: "subscription-content" });
  const root = h("section", { class: "subscription-picker", "aria-label": "Account del modello" }, input, content);
  const authCode = h("input", { type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-label": "Codice di autorizzazione", placeholder: "Incolla il codice di autorizzazione" });
  authCode.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      content.querySelector(".subscription-complete")?.click();
    }
  });

  async function action(fn, message = "Verifica del collegamento…") {
    if (requestBusy) return;
    requestBusy = true;
    progress = message;
    actionError = "";
    draw();
    try { await fn(); }
    catch (error) { actionError = error.message; }
    try { await refresh(); }
    catch { actionError ||= "Impossibile aggiornare il collegamento. Riprova."; }
    requestBusy = false;
    draw();
  }

  async function refresh() {
    await refreshSubscriptions(provider);
    draw();
  }

  function connectNew() {
    const nextProvider = provider;
    return action(async () => {
      const record = await api("/api/subscriptions", { method: "POST", body: { provider: nextProvider, label: nextProvider === "pi" ? `Pi · ${PI_SERVICES[service] || ""}` : PROVIDER_SHORT[nextProvider], ...(nextProvider === "pi" ? { service } : {}) } });
      selections.set(nextProvider, record.id);
      if (provider === nextProvider) { selectedId = record.id; choosing = false; }
      await api(`/api/subscriptions/${record.id}/login`, { method: "POST" });
    }, "Preparazione dell'accesso…");
  }

  /** Connects the account with a key: the one shown, or a new one when there is none to fix. */
  const connectKey = (record) => (key) => action(async () => {
    let id = record && !record.resident ? record.id : "";
    if (id) await api(`/api/subscriptions/${id}/key`, { method: "POST", body: { key } });
    else {
      const created = await api("/api/subscriptions", { method: "POST", body: { provider, label: PROVIDER_SHORT[provider] } });
      try { await api(`/api/subscriptions/${created.id}/key`, { method: "POST", body: { key } }); }
      catch (failure) {
        await api(`/api/subscriptions/${created.id}`, { method: "DELETE" }).catch(() => {});
        throw failure;
      }
      id = created.id;
    }
    keyInput().value = "";
    keyOpen = false;
    selections.set(provider, id);
    selectedId = id;
    choosing = false;
  }, "Verifica della chiave…");
  const keyToggle = () => KEY_ACCOUNTS[provider] ? btn("Usa una chiave API", { icon: "key", cls: "ghost", onclick: () => { keyOpen = !keyOpen; draw(true); if (keyOpen) keyInput().focus(); } }) : null;
  const keyForm = (record) => KEY_ACCOUNTS[provider] && keyOpen
    ? subscriptionKeyForm(provider, keyInput(), { submit: connectKey(record), busy: requestBusy, cancel: () => { keyOpen = false; draw(true); } }) : null;

  function changeAccount() {
    choosing = !choosing;
    actionError = "";
    draw();
  }

  function draw(force = false) {
    const all = accounts().filter((record) => record.provider === provider);
    const records = all.filter((record) => !record.resident);
    const resident = !manage && S.data.settings.useResidentSubscriptions && all.find((record) => record.resident);
    const record = all.find((item) => item.id === selectedId) || (!selectedId && !choosing ? resident : null);
    const next = JSON.stringify({ provider, selectedId, choosing, keyOpen, records: all.map(subscriptionDisplay), requestBusy, actionError });
    if (!force && next === snapshot) return;
    snapshot = next;
    input.value = record?.resident ? "" : record?.id || "";
    root.setAttribute("aria-busy", String(requestBusy || record?.login?.phase === "verifying"));
    root.setAttribute("data-state", record?.status || "empty");
    content.replaceChildren();
    if (root.hidden) return;
    const name = provider === "pi" && PI_SERVICES[service] ? `Pi · ${PI_SERVICES[service]}` : PROVIDER_SHORT[provider];
    const state = record?.status || "disconnected";
    const status = h("span", { class: `subscription-status ${state}`, role: "status" }, h("i", { "aria-hidden": "true" }), SUBSCRIPTION_STATES[state]);
    content.append(h("header", { class: "subscription-head" },
      h("span", { class: "subscription-mark", "aria-hidden": "true" }, icon(SUBSCRIPTION_ICONS[provider])),
      h("div", { class: "grow" }, h("span", { class: "label" }, "Abbonamento"), h("h3", {}, raw(name))),
      record && !choosing ? status : null));
    if (actionError) content.append(h("p", { class: "subscription-error", role: "alert" }, icon("alert"), tr(actionError)));
    if (requestBusy) content.append(subscriptionProgress(progress));

    // Without the CLI on the server there is nothing to log in to: offering the
    // device code anyway only ever ends in "Accesso non riuscito".
    if (!S.data.providers?.[provider]) {
      // The account is ChatGPT's or Claude's; what is missing is the program that uses it.
      content.append(h("p", { class: "subscription-description" },
        tr("{cli} non è installato su questa macchina, quindi non c'è ancora niente da collegare. Installalo sul server con l'utente di Cora e questa scheda si accende da sola.", { cli: CLI_NAMES[provider] || name })));
      if (!manage) content.append(h("div", { class: "subscription-footer" }, btn("Impostazioni", { cls: "ghost", href: `#/settings/${provider}` })));
      for (const button of content.querySelectorAll("button")) button.disabled = requestBusy;
      return;
    }

    if (choosing && (records.length || resident)) {
      content.append(h("p", { class: "subscription-description" }, "Scegli l'account da usare per questo agente."));
      const list = h("div", { class: "subscription-accounts", "aria-label": "Account disponibili" });
      for (const item of [...(resident ? [resident] : []), ...records]) {
        const count = (S.data.agents || []).filter((agent) => agent.subscriptionId === item.id).length;
        const option = h("button", { type: "button", class: "subscription-option", "aria-pressed": String(item.resident ? !selectedId : item.id === selectedId), onclick: () => {
          selectedId = item.resident ? "" : item.id;
          selections.set(provider, selectedId);
          choosing = false;
          actionError = "";
          authCode.value = "";
          draw();
        } },
        h("span", { class: `subscription-option-dot ${item.status}`, "aria-hidden": "true" }),
        h("span", { class: "grow" }, h("b", {}, item.resident ? "Account del server" : raw(item.email || item.label)), h("small", {}, item.resident ? (item.email ? raw(`${item.email} · `) : null) : raw(`${accountOwner(item)} · `), SUBSCRIPTION_STATES[item.status], count ? raw(` · ${count === 1 ? tr("Usato da un agente") : tr("Usato da {count} agenti", { count })}`) : null)),
        icon(item.id === selectedId ? "check" : "next"));
        list.append(option);
      }
      content.append(list, h("div", { class: "subscription-footer" },
        btn("Collega un altro account", { icon: "plus", onclick: connectNew }),
        keyToggle(),
        record ? btn("Indietro", { cls: "ghost", onclick: changeAccount }) : null));
      const form = keyForm(null);
      if (form) content.append(form);
    } else if (record?.status === "ready") {
      authCode.value = "";
      content.append(h("span", { class: "subscription-source" }, record.resident ? "Account del server · predefinito" : raw(accountOwner(record))));
      // A member must see when an agent runs on the server's account rather than their own.
      const ownReady = records.some((item) => isOwnAccount(item) && item.status === "ready");
      const uses = manage ? "Disponibile per gli agenti di questa istanza."
        : record.resident ? (S.data.currentUser?.role === "owner" ? "Questo agente userà l'account del server."
          : ownReady ? "Questo agente userà l'account del server, non il tuo. Per usare il tuo, scegli «Cambia account»."
            : "Questo agente userà l'account del server. Per usare il tuo, collegalo da «Cambia account».")
        : isOwnAccount(record) ? "Questo agente userà il tuo account."
          : record.connectedBy?.name ? tr("Questo agente userà l'account di {name}.", { name: record.connectedBy.name }) : "Questo agente userà questo account.";
      content.append(h("div", { class: "subscription-identity" },
        h("span", { class: "subscription-connected", "aria-hidden": "true" }, icon("check")),
        h("div", { class: "grow" }, h("b", {}, raw(record.email || record.label)),
          h("p", {}, uses))));
      content.append(h("div", { class: "subscription-footer" },
        btn("Cambia account", { cls: "ghost", onclick: changeAccount }),
        (S.data.subscriptions || []).some(item => item.id === record.id) ? btn("", { icon: "refresh", cls: "ghost", title: "Verifica collegamento", onclick: () => action(() => api(`/api/subscriptions/${record.id}/check`, { method: "POST" })) }) : null));
    } else if (record?.status === "connecting") {
      content.append(...subscriptionLoginSteps(record, name, { authCode, act: action, busy: requestBusy }));
    } else {
      authCode.value = "";
      content.append(h("div", { class: "subscription-intro" }, h("h4", {}, tr("Collega il tuo account {provider}", { provider: name })),
        h("p", {}, manage ? "Accedi dal browser per aggiungere un account alla tua Cora." : "Accedi dal browser per usare il tuo abbonamento con questo agente.")));
      if (record?.status === "error") content.append(h("p", { class: "subscription-error", role: "alert" }, icon("alert"), record.issue === "isolation"
        ? "Questa istanza non supporta ancora il collegamento. Aggiorna Claude Code sul server e riprova."
        : "L'accesso non è stato completato. Riprova quando vuoi."));
      if (record?.resident) {
        content.append(h("p", { class: "subscription-description" }, "Nessun account residente disponibile. Collega un altro account oppure controlla i collegamenti nelle impostazioni."),
          h("div", { class: "subscription-footer" }, btn(tr("Collega {provider}", { provider: name }), { icon: "external", cls: "primary", onclick: connectNew }),
            records.length ? btn("Cambia account", { cls: "ghost", onclick: changeAccount }) : null,
            btn("Impostazioni", { cls: "ghost", href: `#/settings/${provider}` })));
      } else {
        content.append(h("div", { class: "subscription-footer" },
          btn(requestBusy ? "Preparazione dell'accesso…" : tr("Collega {provider}", { provider: name }), { icon: requestBusy ? "refresh" : "external", cls: "primary", onclick: record
            ? () => action(() => api(`/api/subscriptions/${record.id}/login`, { method: "POST" }), "Preparazione dell'accesso…") : connectNew }),
          keyToggle(),
          records.length ? btn("Cambia account", { cls: "ghost", onclick: changeAccount }) : null));
        const form = keyForm(record);
        if (form) content.append(form);
      }
      if (provider === "codex") content.append(subscriptionDeviceHelp());
    }
    if (choosing && record && !record.resident && !(S.data.agents || []).some((agent) => agent.subscriptionId === record.id)) {
      content.append(btn("Rimuovi account", { icon: "trash", cls: "ghost danger subscription-remove", onclick: () => action(async () => {
        await api(`/api/subscriptions/${record.id}`, { method: "DELETE" });
        selectedId = "";
        selections.delete(provider);
        choosing = true;
      }, "Rimozione dell'account…") }));
    }
    for (const button of content.querySelectorAll("button")) if (requestBusy) button.disabled = true;
  }

  const poll = async () => {
    if (!root.isConnected) return;
    if (!root.hidden && !requestBusy) {
      if (S.data.subscriptions?.some((item) => item.provider === provider && item.status === "connecting")) {
        try { await refresh(); } catch {}
      }
    }
    setTimeout(poll, 1500);
  };
  setTimeout(poll, 1500);
  root.refreshSubscription = () => draw();
  return {
    node: root,
    setProvider(value, nextService = "") {
      const key = (name, kind) => (name === "pi" ? `pi:${kind}` : name);
      if (provider) selections.set(key(provider, service), selectedId);
      const previous = key(provider, service);
      provider = value;
      service = value === "pi" ? nextService : "";
      const needs = ACCOUNT_HARNESSES.includes(provider);
      root.hidden = !needs;
      input.disabled = !needs;
      if (initialProvider === null) initialProvider = value;
      if (previous !== key(provider, service)) {
        // Every account already signed in for this brain: the server's and the linked subscriptions.
        const ready = accounts().filter((item) => item.provider === provider && item.status === "ready"
          && (!item.resident || (!manage && S.data.settings.useResidentSubscriptions)));
        // A new agent starts on the account its creator signed in themselves, when there is one.
        const own = isNew ? ready.find(isOwnAccount) : null;
        // An agent moving to another brain starts on an account already signed in, never on a fresh sign-in:
        // the only one there is, otherwise the list of them to choose from.
        const switching = !isNew && !manage && provider !== initialProvider;
        const kept = selections.has(key(provider, service)) ? selections.get(key(provider, service)) : accounts().find((item) => item.id === currentId && item.provider === provider)?.id;
        if (kept !== undefined || own || !switching || !ready.length) {
          selectedId = kept ?? own?.id ?? "";
          choosing = !selectedId && (manage || !S.data.settings.useResidentSubscriptions);
        } else {
          selectedId = ready.length === 1 && !ready[0].resident ? ready[0].id : "";
          choosing = ready.length > 1;
        }
        actionError = "";
        authCode.value = "";
        keyOpen = false;
      }
      draw();
    },
    validate() {
      if (root.hidden) return true;
      const record = accounts().find((item) => item.provider === provider && (input.value ? item.id === input.value : item.resident && S.data.settings.useResidentSubscriptions));
      if (record && (record.status === "ready" || record.id === currentId)) return true;
      choosing = !record;
      actionError = "Collega un account per continuare.";
      draw();
      root.scrollIntoView({ block: "center", behavior: "smooth" });
      content.querySelector("button")?.focus({ preventScroll: true });
      return false;
    },
    value() { return root.hidden ? "" : input.value; },
  };
}

/** The channels to choose from: the cora's, plus the private ones only this agent's own bot sees. */
function agentChannels(agent) {
  const known = new Set(S.data.channels.map((channel) => channel.id));
  return [...S.data.channels, ...(agent?.ownChannels || []).filter((channel) => !known.has(channel.id))];
}

function channelChips(selected, kind = S.data.transport, agent = null) {
  const chosen = new Set(selected);
  const wrap = h("div", { class: "chips", "data-channels": "" });
  const channels = agentChannels(agent).filter((channel) => (channel.kind || "discord") === kind);
  for (const channel of channels) {
    const chip = h("button", { type: "button", class: `chip${chosen.has(channel.id) ? " on" : ""}`, "data-id": channel.id }, icon(channel.kind === "telegram" ? "send" : "hash"), raw(channelChipLabel(channel).replace(/^#/, "")));
    chip.addEventListener("click", () => chip.classList.toggle("on"));
    wrap.append(chip);
  }
  if (!channels.length) wrap.append(h("small", {}, kind === "telegram" ? "Nessuna chat Telegram accesa: accendile nelle impostazioni." : kind === "slack" ? "Nessun canale Slack acceso: accendili nelle impostazioni." : "Nessun canale visibile (Discord non collegato?)."));
  return wrap;
}

/**
 * Whether an agent is on one platform, and in which of its channels. Off, it neither hears
 * nor writes there; its private chat with its own Telegram bot counts as being there.
 */
function platformRow(agent, kind) {
  const on = !(agent.platformsOff || []).includes(kind);
  const chips = channelChips(agent.channelIds || [], kind, agent);
  const toggle = switchInput(`platform-${kind}`, "", on);
  const body = h("div", { class: "stack-sm" }, chips);
  body.hidden = !on;
  toggle.querySelector("input").addEventListener("change", (event) => { body.hidden = !event.target.checked; });
  const hint = kind === "telegram" && agent.telegramBot?.user
    ? "Nessuna chat selezionata = le ascolta tutte. In privato col suo bot risponde sempre."
    : kind === "telegram" ? "Nessuna chat selezionata = le ascolta tutte." : "Nessuno selezionato = li ascolta tutti.";
  return setRow(tr("Su {transport}", { transport: TRANSPORTS[kind].label }), hint, h("div", { class: "stack-sm" }, toggle, body), { stack: true });
}

function armedButton(label, armedLabel, { icon: name = "trash", onconfirm, cls = "" }) {
  const button = btn(label, { icon: name, cls: `danger${cls ? ` ${cls}` : ""}` });
  let armed = false;
  button.addEventListener("click", async () => {
    if (!armed) {
      armed = true;
      button.classList.add("armed");
      button.lastChild.textContent = tr(armedLabel);
      setTimeout(() => { armed = false; button.classList.remove("armed"); button.lastChild.textContent = tr(label); }, 4000);
      return;
    }
    await onconfirm();
  });
  return button;
}

/** An image file cut to its centre square and drawn at 512 pixels, as a PNG: what Slack and Discord take for an icon. */
async function squarePng(file, size = 512) {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = h("canvas", { width: size, height: size });
  const context = canvas.getContext("2d");
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  bitmap.close();
  return canvas.toDataURL("image/png");
}

/**
 * The agent's picture. Cora draws it from the agent's colour and a seed, and
 * "Ridisegna" draws another face; or an image of one's own, made square here.
 * Nothing is sent before the form is saved: `upload()` then does its part.
 */
function avatarPicker(agent, colorInput) {
  const seedInput = h("input", { type: "hidden", name: "avatarSeed", value: agent.avatarSeed || (agent.id ? "" : crypto.randomUUID().slice(0, 8)) });
  // undefined: the picture stays as it is; a data URL: a new image; null: back to the drawing.
  let picked;
  const img = h("img", { alt: "" });
  const preview = h("span", { class: "avatar lg" }, img);
  const own = () => picked || (picked === undefined && agent.avatarUpload);
  const drawn = btn("Usa il disegno", { icon: "spark", cls: "sm ghost", onclick: () => { picked = null; show(); } });
  const show = () => {
    preview.style.setProperty("--ring", colorInput.value);
    preview.classList.toggle("drawn", !own());
    img.src = picked || (own() ? avatarSrc(agent)
      : `/api/avatars/preview?seed=${encodeURIComponent(seedInput.value || agent.id)}&color=${encodeURIComponent(colorInput.value)}`);
    drawn.hidden = !own();
  };
  const file = h("input", { type: "file", accept: "image/*", hidden: true });
  file.addEventListener("change", async () => {
    const chosen = file.files[0];
    file.value = "";
    if (!chosen) return;
    try {
      picked = await squarePng(chosen);
      show();
    } catch {
      toast(tr("Questa immagine non si apre"), true);
    }
  });
  colorInput.addEventListener("input", show);
  show();
  return {
    node: h("div", { class: "avatar-pick" }, preview,
      h("div", { class: "avatar-actions" },
        btn("Ridisegna", { icon: "refresh", cls: "sm", onclick: () => { seedInput.value = crypto.randomUUID().slice(0, 8); picked = null; show(); } }),
        btn("Carica la tua", { icon: "upgrade", cls: "sm", onclick: () => file.click() }),
        drawn),
      seedInput, file),
    /** After the agent is saved: the new image, or the drawing back in place of an old one. */
    async upload(id) {
      if (picked) return guard(api(`/api/agents/${id}/avatar`, { method: "PUT", body: { image: picked } }), "Immagine salvata");
      if (picked === null && agent.avatarUpload) return guard(api(`/api/agents/${id}/avatar`, { method: "DELETE" }), "Di nuovo il disegno di Cora");
      return true;
    },
  };
}

/* ---------- the character sheet ---------- */

/**
 * Six traits and two style axes make the Character panel. The same pure module
 * the server prompts with is imported here, so the preview is the text the
 * agent will really receive — no second generator to drift.
 */
function legacyStory(agent) {
  const story = String(agent?.personality || "").trim();
  if (!story || !agent?.id) return null;
  const on = Boolean(agent.character?.enabled);
  const row = h("div", { class: "character-legacy" },
    h("p", {}, on
      ? "Una storia precedente è conservata e non entra nel prompt."
      : "Una storia precedente è ancora il «Chi sei». Salva il Carattere: da lì comandano gli slider e la storia esce dal prompt."),
    btn("Togli la storia", { cls: "sm ghost", onclick: async () => {
      const saved = await guard(api(`/api/agents/${agent.id}`, { method: "PUT", body: { personality: "" } }), "Storia tolta");
      if (!saved) return;
      agent.personality = "";
      const live = S.data?.agents?.find((item) => item.id === agent.id);
      if (live) live.personality = "";
      row.remove();
    }}));
  return row;
}

function characterPanel(agent) {
  const initial = agent.character && typeof agent.character === "object" ? agent.character : null;
  const start = {
    ...CHARACTER_DEFAULT,
    ...(initial || {}),
    scores: { ...CHARACTER_DEFAULT.scores, ...(initial?.scores || {}) },
  };

  const traitInputs = {};
  const traitValues = {};
  const traits = h("div", { class: "character-stats" }, CHARACTER_TRAITS.map((trait) => {
    const input = h("input", { type: "range", class: "fader", name: `char-${trait.key}`, min: 1, max: 20, step: 1, value: Number(start.scores[trait.key]) || 10, "aria-label": LANG === "en" ? trait.labelEn : trait.label });
    const value = h("b", { class: "character-stat-value" });
    traitInputs[trait.key] = input;
    traitValues[trait.key] = value;
    input.addEventListener("input", draw);
    return h("div", { class: "character-stat" },
      h("div", { class: "character-stat-head" },
        h("span", { class: "character-stat-name" }, h("b", {}, LANG === "en" ? trait.labelEn : trait.label), h("small", {}, trait.abbr)),
        value),
      input,
      h("div", { class: "character-poles" }, h("span", {}, LANG === "en" ? trait.lowEn : trait.low), h("span", {}, LANG === "en" ? trait.highEn : trait.high)));
  }));

  const methodInput = h("input", { type: "range", class: "fader", name: "char-method", min: 1, max: 20, step: 1, value: Number(start.method) || 10, "aria-label": tr("Metodo") });
  const focusInput = h("input", { type: "range", class: "fader", name: "char-focus", min: 1, max: 20, step: 1, value: Number(start.focus) || 10, "aria-label": tr("Focus") });
  methodInput.addEventListener("input", draw);
  focusInput.addEventListener("input", draw);
  const methodValue = h("b", { class: "character-align-value" });
  const focusValue = h("b", { class: "character-align-value" });

  const typeBadge = h("span", { class: "character-badge" });
  const styleBadge = h("span", { class: "character-badge" });
  const preview = h("pre", { class: "character-preview" });

  const sheet = h("div", { class: "character-sheet" },
    h("div", { class: "character-badges" },
      h("span", { class: "character-badge-label" }, tr("Tipo")), typeBadge,
      h("span", { class: "character-badge-label" }, tr("Stile")), styleBadge),
    traits,
    h("div", { class: "character-align" },
      h("div", { class: "character-align-row" },
        h("div", { class: "character-align-head" }, h("span", { class: "label" }, tr("Metodo")), methodValue),
        methodInput,
        h("div", { class: "character-poles" }, h("span", {}, tr("Istintivo")), h("span", {}, tr("Adattivo")), h("span", {}, tr("Strutturato")))),
      h("div", { class: "character-align-row" },
        h("div", { class: "character-align-head" }, h("span", { class: "label" }, tr("Focus")), focusValue),
        focusInput,
        h("div", { class: "character-poles" }, h("span", {}, tr("Risultato")), h("span", {}, tr("Bilanciato")), h("span", {}, tr("Persone"))))),
    h("div", { class: "character-preview-box" },
      h("div", { class: "character-preview-head" }, h("span", { class: "label" }, tr("Prompt generato")), h("small", {}, tr("In italiano, la lingua in cui parla l'agente."))),
      preview),
    legacyStory(agent));

  // No off switch: the sliders are always visible. They are written only when
  // this section is saved, so Identità, Ascolto and Voce leave the sheet alone.
  function read() {
    return {
      version: 1,
      enabled: true,
      scores: Object.fromEntries(CHARACTER_TRAITS.map((trait) => [trait.key, Number(traitInputs[trait.key].value)])),
      method: Number(methodInput.value),
      focus: Number(focusInput.value),
    };
  }

  function draw() {
    const character = read();
    for (const trait of CHARACTER_TRAITS) traitValues[trait.key].textContent = String(character.scores[trait.key]);
    const style = characterStyle(character);
    typeBadge.textContent = characterType(character.scores).title;
    styleBadge.textContent = style.label;
    methodValue.textContent = `${character.method} · ${style.method.label}`;
    focusValue.textContent = `${character.focus} · ${style.focus.label}`;
    preview.textContent = characterSheet(character);
  }

  draw();

  const node = panel({ icon: "spark", title: "Carattere", hint: "Sei tratti e due assi scrivono il «Chi sei» dell'agente; il prompt si riscrive mentre li muovi." }, sheet);
  return { node, value: read };
}

/**
 * Who the agent is. Brain configuration belongs to the saved agent's own tab.
 */
function agentForm(agent, { only = "", knowledge = null } = {}) {
  const isNew = !agent.id;
  const wantsBrain = !isNew && only !== "profile";
  const nameInput = h("input", { type: "text", name: "name", value: agent.name || "", required: true, maxlength: 32, placeholder: "es. Marta", autocomplete: "off" });
  const colorInput = h("input", { type: "color", name: "color", value: agent.color || "#e8a33d" });
  const picture = avatarPicker(agent, colorInput);
  const genderInput = h("select", { name: "gender" },
    [["", "Non indicato"], ["female", "Femminile"], ["male", "Maschile"], ["neutral", "Neutro"]].map(([value, label]) => h("option", { value, selected: (agent.gender || "") === value }, label)));
  const hidden = (agent.channelIds || []).filter((id) => !agentChannels(agent).some((channel) => channel.id === id));
  // Two choices, not one: who runs the loop, and which model thinks.
  let harness = harnessOf(agent.model || S.data.settings.defaultModel || "");
  const model = wantsBrain ? modelPicker("model", agent.model || "", { harness }) : null;
  const harnessPick = wantsBrain ? h("select", {}, Object.entries(HARNESSES).map(([key, item]) =>
    h("option", { value: key, selected: key === harness }, raw(harnessName(key))))) : null;
  const harnessHint = wantsBrain ? h("span", {}, tr(HARNESSES[harness].hint)) : null;
  const subscription = wantsBrain ? subscriptionPicker(agent.subscriptionId, { isNew }) : null;
  const pickedNow = () => model.querySelector("input").value.trim() || model.querySelector("select").value || S.data.settings.defaultModel;
  const effort = wantsBrain ? effortSelect(agent, pickedNow) : null;
  if (wantsBrain) {
    const syncSubscription = () => {
      subscription.setProvider(pickedNow().split("/")[0]);
      effort.refresh();
    };
    model.addEventListener("change", syncSubscription);
    model.addEventListener("input", syncSubscription);
    harnessPick.addEventListener("change", () => {
      harness = harnessPick.value;
      harnessHint.textContent = tr(HARNESSES[harness].hint);
      model.querySelector("select").replaceWith(modelSelect("model", "", { allowDefault: true, harness }));
      syncSubscription();
    });
    subscription.setProvider((agent.model || S.data.settings.defaultModel).split("/")[0]);
  }
  const identity = panel({ icon: "user", title: "Identità", hint: "Come si chiama e come appare." },
      setRows(
        setRow("Nome", "Chi lo nomina riceve la sua risposta.", nameInput),
        setRow("Colore", "Quello della sua immagine e del suo nome nel pannello.", colorInput),
        setRow("Genere", "Come parla di sé, e la voce che gli viene data.", genderInput),
        setRow("Immagine", "La disegna Cora con il colore dell'agente; «Ridisegna» propone un'altra faccia. Una tua viene tagliata quadrata.", picture.node, { stack: true })));
  const characterPane = characterPanel(agent);
  const listening = panel({ icon: "radio", title: "Ascolto", hint: "Dove ascolta. Parla solo quando qualcuno lo chiama." },
    setRows(platformsOn().map((kind) => platformRow(agent, kind)),
      setRow("In onda", "Spento non ascolta e non parla, da nessuna parte.", switchInput("enabled", "", agent.enabled ?? true))));
  const voice = voicePanel(agent, genderInput);
  const form = h("form", { class: "stack", ...(isNew ? {} : { id: `agent-settings-${agent.id}` }) }, identity,
    wantsBrain ? panel({ icon: "chip", title: "Cervello", hint: "Con che modello pensa e cosa può usare." },
      setRows(
        setRow("Harness", harnessHint, harnessPick),
        setRow("Modello", "Il modello che pensa, per l'harness scelto.", model, { stack: true }),
        h("div", { class: "set-row stack" }, subscription.node),
        setRow("Ragionamento", effort.note, effort.select),
        setRow("Usa il suo computer", "Un desktop Linux tutto suo, che vedi anche tu.", switchInput("tools", "", agent.tools ?? true)))) : null,
    isNew ? panel({ icon: "lock", title: "Isolamento" }, setRows(setRow("Agente sigillato",
      "Parte senza Brain condiviso. Ricorda solo le sue conversazioni e usa le risorse assegnate per nome. Computer e artefatti restano isolati.",
      switchInput("sealed", "Sigillato", agent.sealed ?? false), { stack: true }))) : null,
    characterPane.node, listening, voice,
    h("div", { class: "savebar" },
      isNew ? null : armedButton("Elimina", "Conferma", { onconfirm: async () => {
        if (await guard(api(`/api/agents/${agent.id}`, { method: "DELETE" }), `${agent.name} eliminato`)) {
          await loadState();
          location.hash = "#/agenti";
        }
      } }),
      h("span", { class: "spacer" }),
      btn(isNew ? "Crea agente" : "Salva", { icon: "check", type: "submit", cls: "primary" })));
  let controls = form;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (wantsBrain && !subscription.validate()) return;
    const data = new FormData(form);
    const body = {
      name: data.get("name"),
      avatarSeed: data.get("avatarSeed"),
      color: data.get("color"),
      gender: data.get("gender"),
      channelIds: [...hidden, ...[...controls.querySelectorAll("[data-channels] .chip.on")].map((chip) => chip.dataset.id)],
      // Platforms not switched on keep what the agent had there.
      platformsOff: [...(agent.platformsOff || []).filter((kind) => !platformsOn().includes(kind)), ...platformsOn().filter((kind) => form.elements[`platform-${kind}`] && !form.elements[`platform-${kind}`].checked)],
      ...(form.elements.ownerId ? { ownerId: form.elements.ownerId.value } : {}),
      enabled: form.elements.enabled.checked,
      ...(isNew ? { sealed: form.elements.sealed.checked } : {}),
      // The old free-text personality is not edited here any more: an update that does not mention it keeps it.
      ...(data.has("personality") ? { personality: data.get("personality") } : {}),
      ...(shouldWriteCharacter({ isNew, section: route()[3] }) ? { character: characterPane.value() } : {}),
      // A voice select left disabled (no Soniox yet) keeps what the agent had.
      voice: data.has("voice") ? data.get("voice") : agent.voice || "",
      voiceLanguage: data.has("voiceLanguage") ? data.get("voiceLanguage") : agent.voiceLanguage || "",
      ...(wantsBrain ? {
        model: pickedModel(data, "model"),
        subscriptionId: subscription.value(),
        tools: form.elements.tools.checked,
        effort: data.get("effort"),
        think: false,
      } : {}),
    };
    const saved = await guard(isNew ? api("/api/agents", { method: "POST", body }) : api(`/api/agents/${agent.id}`, { method: "PUT", body }), isNew ? "Agente creato" : "Salvato");
    if (!saved) return;
    await picture.upload(saved.id);
    await loadState();
    if (isNew) location.hash = `#/agent/${saved.id}/impostazioni`;
    else renderAgent();
  });
  if (isNew || only !== "profile") return form;
  for (const input of form.querySelectorAll("input, select, textarea")) input.setAttribute("form", form.id);
  const savebar = form.lastElementChild;
  form.classList.add("agent-settings-save");
  form.replaceChildren(savebar);
  const meetPane = agentMeetPane(agent);
  const exportPane = agentExportPane(agent);
  const duplicatePane = agentDuplicatePane(agent);
  const entries = [
    ["identita", "Identità", "user", "Nome, immagine e colore", [identity]],
    ["carattere", "Carattere", "spark", "Personalità e modo di parlare", [characterPane.node]],
    ["ascolto", "Ascolto", "radio", "Canali e presenza", [listening]],
    ["voce", "Voce", "mic", "Lingua e risposte vocali", [voice]],
    ["sicurezza", "Sicurezza", "lock", "Isolamento e protezione", [agentSecurityPane(agent, knowledge), agentRemoteAccessPane(agent)]],
    ["autorizzazioni", "Autorizzazioni", "shield", "Chi può farlo lavorare", [agentPermissionsPane(agent)]],
    ...platformsOn().map((kind) => [kind, TRANSPORTS[kind].label, TRANSPORTS[kind].icon, "Account e collegamento", [kind === "slack" ? slackAccount(agent) : kind === "telegram" ? telegramAccount(agent) : discordAccount(agent)]]),
    ["meet", "Google Meet", "mic", "Account e riunioni", [meetPane]],
    ["github", "GitHub", "github", "App e repository", [githubAccount(agent)]],
    ["duplica", "Duplica", "copy", "Una copia in questo spazio", [duplicatePane]],
    ["esporta", "Esporta", "download", "File o link per un altro spazio", [exportPane, exportPane.filePanel, exportPane.linkPanel]],
  ];
  controls = sectionWorkspace({ title: "Impostazioni", base: `#/agent/${agent.id}/impostazioni`, current: route()[3], entries,
    onSelect: (id) => { form.hidden = !["identita", "carattere", "ascolto", "voce"].includes(id); if (id === "meet") void meetPane.load(); if (id === "esporta") void exportPane.load(); if (id === "duplica") void duplicatePane.load(); } });
  controls.querySelector(".email-workspace-detail").append(form);
  return controls;
}

function agentMeetPane(agent) {
  const endpoint = `/api/agents/${agent.id}/meet`;
  const body = h("div", { class: "stack" });
  const message = h("p", { class: "muted", role: "status", "aria-live": "polite" });
  const node = panel({ icon: "mic", title: "Google Meet" }, body, message);
  let busy = false, pollInFlight = false, afterPoll, timer, linkValue = "", folderValue = "", languageValue = "";
  const phases = { starting: "Ingresso in corso", waiting: "In attesa di ammissione", joined: "In riunione", transcribing: "Trascrizione in corso", ended: "Riunione conclusa", failed: "Ingresso non riuscito" };
  async function request(action = "", payload, method = "POST") {
    if (busy) {
      if (pollInFlight && method !== "GET") afterPoll = () => request(action, payload, method);
      return;
    }
    busy = true;
    clearTimeout(timer);
    const refresh = method === "GET" && body.childElementCount > 0;
    pollInFlight = refresh;
    if (!refresh) { body.inert = true; message.textContent = tr("Caricamento…"); }
    try {
      const data = await api(endpoint + action, { method, body: payload });
      if (action === "/join") linkValue = "";
      render(data);
      message.textContent = "";
    } catch (error) {
      message.textContent = error.message;
      if (!body.childElementCount || method === "GET") message.append(" ", btn("Riprova", { onclick: node.load }));
    } finally {
      busy = pollInFlight = false;
      body.inert = false;
      const next = afterPoll;
      afterPoll = null;
      if (next && node.isConnected) void next();
    }
  }
  function poll() {
    timer = setTimeout(() => { if (node.isConnected && route()[3] === "meet") void node.load(); }, 4000);
  }
  function render(data) {
    const enable = switchInput("meet-enabled", "Attiva Google Meet", data.enabled, "L’agente entra con microfono e videocamera spenti.");
    const toggle = enable.querySelector("input");
    toggle.disabled = Boolean(data.active) || !data.desktop || !data.onAir;
    toggle.onchange = () => { const enabled = toggle.checked; toggle.checked = !enabled; void request("", { enabled }, "PUT"); };
    body.replaceChildren(enable);
    if (!data.desktop || !data.onAir) body.append(h("p", { class: "muted" }, "Accendi l’agente e il suo computer per usare Google Meet."));
    if (!data.enabled) return;
    const account = data.account?.email;
    body.append(setRows(
      setRow("Account condiviso", account ? raw([data.account.name, account].filter(Boolean).join(" · ")) : "Scegli il Gmail da usare per le riunioni.",
        btn("Impostazioni Google Meet", { cls: "sm", href: "#/settings/google-meet" })),
      data.alias ? setRow("Indirizzo per gli inviti", raw(data.alias), null) : null));
    if (data.active) {
      body.append(h("strong", { role: "status" }, phases[data.active.phase]), h("span", {}, data.active.link));
      if (data.active.phase !== "transcribing") body.append(btn("Esci dalla riunione", { onclick: () => request("/leave", {}) }));
      poll();
    } else if (account) {
      const link = h("input", { type: "url", required: true, value: linkValue, placeholder: "https://meet.google.com/abc-defg-hij", oninput: (event) => { linkValue = event.target.value; } });
      const folder = h("select", { required: true, onchange: (event) => { folderValue = event.target.value; } }, h("option", { value: "" }, "Scegli una cartella"),
        data.folders.map((item) => h("option", { value: item.path }, item.path)));
      folder.value = folderValue;
      const language = h("select", { onchange: (event) => { languageValue = event.target.value; } },
        Object.entries(VOICE_LANGUAGE_NAMES).map(([value, label]) => h("option", { value }, label)));
      language.value = languageValue || data.language;
      body.append(h("form", { class: "stack", onsubmit: (event) => { event.preventDefault(); void request("/join", { link: link.value, folder: folder.value, language: language.value }); } },
        field("Link della riunione", link, "Il partecipante appare con il nome dell’account condiviso."),
        field("Lingua parlata", language),
        field("Cartella della trascrizione", folder, data.folders.length ? "Riceverai il link nella chat dell’agente." : "Crea una cartella meetings/progetto negli Artefatti e concedi all’agente il permesso di caricare."),
        btn("Entra in riunione", { type: "submit", cls: "primary", disabled: !data.folders.length })));
    }
    for (const call of data.recent) {
      const row = h("div", { class: "stack" }, h("strong", {}, phases[call.phase]), h("span", {}, call.link));
      if (call.transcript?.url) row.append(btn("Apri trascrizione", { href: call.transcript.url, cls: "sm" }));
      if (call.error) row.append(h("p", { class: "err-text" }, call.error), btn("Riprova trascrizione", { disabled: Boolean(data.active), onclick: () => request("/retry", { id: call.id }) }));
      else if (call.why) row.append(h("small", {}, call.why));
      body.append(row);
    }
  }
  node.load = () => request("", undefined, "GET");
  return node;
}

const VOICE_LANGUAGE_NAMES = { it: "Italiano", en: "English", es: "Español", fr: "Français", de: "Deutsch", pt: "Português" };

/**
 * The agent's voice: the language it speaks, a voice heard before it is chosen, and when it answers out loud.
 * With Fish connected the voices are Fish's, the same one in voice calls and in voice messages; otherwise Soniox's.
 * The voices offered follow the agent's gender, in the order the server picks the automatic one.
 */
function voicePanel(agent, genderInput) {
  const language = h("select", { name: "voiceLanguage" },
    h("option", { value: "", selected: !agent.voiceLanguage }, "La lingua dell'istanza"),
    Object.entries(VOICE_LANGUAGE_NAMES).map(([code, name]) => h("option", { value: code, selected: agent.voiceLanguage === code }, raw(name))));
  const voice = h("select", { name: "voice" }, h("option", { value: agent.voice || "", selected: true }, agent.voice ? raw(agent.voice) : "Automatica"));
  const about = h("span", { class: "voice-about" });
  const player = h("audio", { class: "voice-preview", controls: true, hidden: true });
  let catalog = [];
  let provider = "soniox";
  const spoken = () => language.value || S.data.settings.language || "it";
  // Of the agent's gender (a neutral one takes any); native in the language first, then the ones with no accent of their own.
  const fits = () => {
    const gender = ["male", "female"].includes(genderInput.value) ? genderInput.value : "";
    const own = catalog.filter((item) => !gender || item.gender === gender);
    const native = own.filter((item) => !item.languages.length || item.languages.includes(spoken()));
    return (native.length ? native : own.length ? own : catalog)
      .sort((a, b) => Number(b.languages.includes(spoken())) - Number(a.languages.includes(spoken())));
  };
  const fill = () => {
    const chosen = voice.value;
    voice.replaceChildren(h("option", { value: "" }, "Automatica"),
      ...fits().map((item) => h("option", { value: item.id, selected: item.id === chosen }, raw(`${item.name || item.id}${item.gender ? ` · ${item.gender}` : ""}`))));
    if (chosen && !fits().some((item) => item.id === chosen)) voice.value = "";
    const picked = catalog.find((item) => item.id === voice.value);
    about.textContent = picked ? picked.description : provider === "fish" ? tr("Automatica: una voce Fish del suo genere, la stessa in chiamata e nei vocali.") : tr("Automatica: la prima voce di Soniox per la sua lingua e il suo genere.");
  };
  const listen = btn("Ascolta", { icon: "play", cls: "ghost", onclick: async () => {
    const heard = voice.value || fits()[0]?.id || catalog[0]?.id;
    if (!heard) return;
    listen.disabled = true;
    try {
      const response = await fetch("/api/voices/preview", { method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ voice: heard, language: spoken() }) });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || tr("Anteprima non riuscita"));
      player.src = URL.createObjectURL(await response.blob());
      player.hidden = false;
      await player.play().catch(() => {});
    } catch (error) { toast(error.message, true); }
    listen.disabled = false;
  } });
  language.addEventListener("change", fill);
  voice.addEventListener("change", fill);
  // A voice of the other gender gives way to the automatic one.
  genderInput.addEventListener("change", fill);
  const body = h("div", { class: "stack-sm" },
    setRows(
      setRow("Lingua", "La lingua in cui parla, e in cui risponde a voce.", language),
      setRow("Voce", about, h("div", { class: "voice-pick" }, voice, listen)),
      h("div", { class: "voice-listen" }, player)));
  api("/api/voices").then((data) => {
    if (!data.configured) {
      for (const control of [voice, language]) control.disabled = true;
      listen.disabled = true;
      about.replaceChildren(tr("Per dare una voce agli agenti collega Soniox in "), h("a", { href: "#/settings/soniox" }, tr("Impostazioni → Soniox")), ".");
      return;
    }
    catalog = data.voices;
    provider = data.provider || "soniox";
    fill();
  }).catch(() => { about.textContent = tr("Le voci di Soniox non rispondono: riprova tra poco."); });
  return panel({ icon: "mic", title: "Voce", hint: "A un vocale risponde solo a voce. Per avere il testo, chiediglielo." }, body);
}

function tokenForm({ placeholder, path, ok }) {
  const input = h("input", { type: "password", placeholder, autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
  const button = btn("Collega", { icon: "link", cls: "primary" });
  const save = async () => {
    if (!input.value.trim()) return;
    button.disabled = true;
    const saved = await guard(api(path, { method: "PUT", body: { token: input.value } }), ok);
    input.value = "";
    input.pasteSync();
    if (saved) {
      await loadState();
      render();
    }
  };
  button.addEventListener("click", save);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      save();
    }
  });
  return h("div", { class: "input-row token" }, pasteField(input, { confirm: button }), button);
}

function slackTokenForm({ path, ok }) {
  const bot = h("input", { type: "password", placeholder: tr("Token del bot (xoxb-…)"), autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
  const level = h("input", { type: "password", placeholder: tr("Token a livello app (xapp-…)"), autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
  const button = btn("Collega", { icon: "link", cls: "primary" });
  const save = async () => {
    if (!bot.value.trim() || !level.value.trim()) {
      toast("Servono tutti e due i token", true);
      return;
    }
    button.disabled = true;
    const saved = await guard(api(path, { method: "PUT", body: { botToken: bot.value, appToken: level.value } }), ok);
    bot.value = "";
    level.value = "";
    bot.pasteSync();
    if (saved) {
      await loadState();
      render();
    }
  };
  button.addEventListener("click", save);
  for (const input of [bot, level]) {
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        save();
      }
    });
  }
  const both = () => Boolean(bot.value.trim() && level.value.trim());
  return h("div", { class: "stack-sm" }, pasteField(bot, { confirm: button, ready: both }), pasteField(level, { confirm: button, ready: both }), h("div", { class: "row end" }, button));
}

/** Slack takes a bot's name from its app, so the app is created from a manifest already filled in. */
function slackManifest(manifest) {
  const text = JSON.stringify(manifest, null, 2);
  return h("div", { class: "stack-sm" },
    h("div", { class: "row" },
      btn("Copia il manifest", { icon: "copy", onclick: () => {
        navigator.clipboard?.writeText(text).then(() => toast("Copiato"), () => toast("Non riesco a copiare: selezionalo a mano", true));
      } }),
      btn("Crea l'app su Slack", { icon: "external", href: "https://api.slack.com/apps?new_app=1", target: "_blank" })),
    h("details", { class: "manifest" }, h("summary", {}, tr("Vedi il manifest")), h("pre", { class: "mono" }, text)));
}

function slackAccount(agent) {
  const bot = agent.slackBot || { configured: false, env: "", appEnv: "" };
  const actions = bot.user
    ? badge(bot.inChannel ? "Nel canale" : "Fuori dal canale", bot.inChannel ? "on" : "err", bot.inChannel ? "check" : "alert")
    : badge("App principale", bot.state === "error" ? "err" : "", "slack");
  let body;
  if (bot.user) {
    body = setRows(
      setRow("App sua", h("span", {}, "Collegata come ", h("b", {}, raw(`@${bot.user.username}`)), ". ", bot.inChannel ? "Scrive nel canale col suo account." : "Non è ancora nei canali accesi: invitala con /invite e scriverà da sola.")),
      h("div", { class: "set-row stack" }, slackAppSync(agent, bot)));
  } else {
    body = setRows(setRow("App sua", bot.state === "error" ? tr("I token salvati non funzionano ({error}): incollane di nuovi.", { error: bot.error }) : "Ora scrive tramite l'app principale, col suo nome sul messaggio. Con un'app sua è un utente Slack vero: la menzioni e le scrivi in privato.",
      h("div", { class: "stack-sm" }, steps(
        h("span", {}, "tocca «Crea l'app su Slack», scegli ", h("b", {}, "From a manifest"), " e incolla il manifest qui sotto;"),
        h("span", {}, "Install to Workspace, poi copia il ", h("b", {}, "Bot User OAuth Token"), " (xoxb-) da OAuth & Permissions;"),
        h("span", {}, "in Basic Information → App-Level Tokens crea un token con ", h("code", {}, "connections:write"), " e copia l'xapp-;"),
        h("span", {}, "incolla i due token qui: li controllo e li salvo in hush come ", h("code", {}, bot.env), " e ", h("code", {}, bot.appEnv), ";"),
        h("span", {}, "nel canale scrivi ", h("code", {}, `/invite @${agent.name}`), ".")),
      bot.manifest ? slackManifest(bot.manifest) : null,
      slackTokenForm({ path: `/api/agents/${agent.id}/slack-bot`, ok: "Token salvati" })), { stack: true }));
  }
  return panel({ icon: "slack", title: "Account Slack", hint: "La sua app su Slack.", actions }, body);
}

/**
 * The agent's own GitHub App: made from here (on GitHub the owner presses Create), installed on the
 * repositories the owner picks, and from then on git on its desktop is signed in as the app's bot.
 */
function githubAccount(agent) {
  const gh = agent.github;
  if (!gh || S.data.currentUser?.role !== "owner") return null;
  const head = { icon: "github", title: "Account GitHub", hint: "La sua app su GitHub: commit, pull request e issue a nome suo." };
  if (!gh.available) return panel(head, h("p", { class: "muted" }, "Le app GitHub vogliono un indirizzo pubblico di questo spazio, dove GitHub rimanda dopo ogni passo."));
  const refresh = async () => { await loadState(); renderAgent(); };
  const check = btn("Controlla su GitHub", { icon: "refresh", cls: "ghost", onclick: async () => {
    check.disabled = true;
    const view = await guard(api(`/api/agents/${agent.id}/github/check`, { method: "POST" }));
    check.disabled = false;
    if (view) refresh();
  } });
  // GitHub takes the app's picture only from its own page: the agent's, ready to upload there.
  const picture = setRow("Immagine", "GitHub non la prende da qui: scarica quella dell'agente e caricala nell'app, in Display information.",
    h("div", { class: "row" }, avatar(agent, "sm"),
      h("a", { class: "btn ghost sm", href: `/avatars/${agent.id}.png?v=${agent.avatarVersion || 0}`, download: `${gh.slug || agent.name}.png` }, icon("download"), h("span", {}, tr("Scarica l'immagine"))),
      btn("Apri l'app su GitHub", { icon: "external", cls: "ghost sm", href: gh.settingsUrl, target: "_blank" })));
  const forget = setRow("Scollega", "La toglie da Cora e dal suo desktop. Su GitHub l'app resta finché non la elimini tu.",
    armedButton("Scollega", "Conferma", { cls: "sm", onconfirm: async () => {
      const done = await guard(api(`/api/agents/${agent.id}/github`, { method: "DELETE" }), "App GitHub scollegata");
      if (done) refresh();
    } }));
  if (gh.state === "none") {
    const create = btn(tr("Crea l'app di {name}", { name: agent.name }), { icon: "github", cls: "primary", onclick: async () => {
      create.disabled = true;
      const made = await guard(api(`/api/agents/${agent.id}/github/manifest`, { method: "POST" }));
      create.disabled = false;
      if (!made) return;
      // GitHub takes the manifest only as a form posted to it: the owner then just presses Create.
      const form = h("form", { method: "post", action: made.action, hidden: true }, h("input", { type: "hidden", name: "manifest", value: made.manifest }));
      document.body.append(form);
      form.submit();
    } });
    const where = gh.org ? tr("Nasce nell'organizzazione {org}.", { org: gh.org }) : tr("Nasce nel tuo account GitHub.");
    return panel({ ...head, actions: badge("Nessuna app", "", "github") },
      setRows(setRow("La sua app", `${where} ${tr("Su GitHub premi Create, poi la installi sui repo che scegli: due clic, e torni qui da solo.")}`, create)));
  }
  // Each organization, its repositories and whether the agent uses it; one more is added on GitHub.
  const add = btn(gh.installations.length ? "Aggiungi un'organizzazione" : "Installa su GitHub", { icon: "plus", cls: gh.installations.length ? "ghost" : "primary", onclick: async () => {
    const link = await guard(api(`/api/agents/${agent.id}/github/install`, { method: "POST" }));
    if (link?.url) location.href = link.url;
  } });
  const decide = (installation, approved) => async () => {
    if (await guard(api(`/api/agents/${agent.id}/github/installations/${installation.id}`, { method: "PUT", body: { approved } }), approved ? tr("Ora lavora su {account}", { account: installation.account }) : tr("Non usa più {account}", { account: installation.account }))) refresh();
  };
  const orgs = gh.installations.length
    ? h("div", { class: "gh-orgs" }, gh.installations.map((installation) => h("div", { class: `gh-org${installation.approved ? "" : " pending"}` },
      icon(installation.approved ? "check" : "alert"),
      h("span", { class: "grow" }, h("b", { class: "mono" }, raw(installation.account)),
        h("small", {}, raw(installation.repositorySelection === "all" ? tr("tutti i repo") : tr("i repo scelti")), raw(" · "),
          installation.approved ? tr(installation.account === gh.primary ? "in uso · gh lavora qui" : "in uso") : tr("installata da qualcun altro: da approvare"))),
      installation.approved ? null : btn("Approva", { icon: "check", cls: "sm primary", onclick: decide(installation, true) }),
      btn("Repo", { icon: "external", cls: "sm ghost", href: installation.url, target: "_blank", title: tr("Cambia i repo su GitHub") }))))
    : h("p", { class: "muted small" }, "Non è ancora installata da nessuna parte.");
  const desktopUntil = gh.installations.filter((item) => item.approved && item.tokenUntil).map((item) => item.tokenUntil).sort((a, b) => a - b)[0];
  const desktop = gh.error ? tr("Non riesco a scrivere i token sul suo desktop: {error}.", { error: gh.error })
    : desktopUntil ? tr("git e gh sono già autenticati come lui, un token per organizzazione; si rinnovano da soli, ora valgono fino alle {time}.", { time: fmtTime(new Date(desktopUntil).toISOString()) })
      : "git e gh saranno autenticati come lui appena il suo desktop è acceso.";
  const pending = gh.installations.filter((item) => !item.approved).length;
  const state = gh.state === "installed" ? badge(pending ? "Da approvare" : gh.error ? "Desktop da aggiornare" : "Collegata", pending || gh.error ? "warn" : "on", pending || gh.error ? "alert" : "check")
    : badge("Da installare", "warn", "alert");
  return panel({ ...head, actions: state },
    setRows(
      gh.state === "installed" ? setRow("Su GitHub è", h("span", {}, h("b", { class: "mono" }, raw(gh.login)))) : null,
      setRow("Organizzazioni", gh.public ? "Su GitHub scegli l'organizzazione e i repo; ripeti per ognuna. Quelle aggiunte da qui le usa subito." : tr("Quest'app è privata: si installa solo su {owner}. Per le altre organizzazioni scollegala e creala di nuovo: nasce pubblica.", { owner: gh.org || "il tuo account" }),
        h("div", { class: "stack-sm" }, orgs, h("div", { class: "row" }, add, check)), { stack: true }),
      gh.state === "installed" ? setRow("Dal suo desktop", desktop, null) : null,
      gh.keyMissing ? setRow("Chiave", "La chiave dell'app non è più in hush: scollegala e creala di nuovo.", null) : null,
      picture, forget));
}

/** How the agent's Slack app follows the panel: its name, description and image. */
function slackAppSync(agent, bot) {
  if (!S.data.slack?.apps?.configured) return h("small", { class: "muted" }, "Perché l'app Slack prenda da sola il nome e l'immagine dell'agente, collega il token di configurazione in Impostazioni → Slack.");
  const record = bot.appSync;
  const button = btn("Aggiorna su Slack", { icon: "refresh", cls: "sm ghost", onclick: async () => {
    button.disabled = true;
    if (await guard(api(`/api/agents/${agent.id}/slack-app`, { method: "POST" }), "App Slack aggiornata")) {
      await loadState();
      renderAgent();
    }
    button.disabled = false;
  } });
  const line = !record ? tr("Nome, descrizione e immagine passano all'app Slack appena si collega.")
    : record.error ? tr("Slack non ha preso l'ultimo aggiornamento: {error}.", { error: record.error })
      : record.separate ? tr("L'app è sul suo account Slack: nome e immagine li aggiorna chi la gestisce.")
        : tr("Nome, descrizione e immagine seguono il pannello: allineati {time}.", { time: fmtTime(record.at, true) });
  return h("div", { class: `slack-app-sync${record?.error ? " err" : ""}` }, icon(record?.error ? "alert" : record?.separate ? "slack" : "check"), h("span", { class: "grow" }, raw(line)), button);
}

/** Settings → Canali → Slack: the configuration token that lets every app follow the panel. */
function slackAppsField() {
  const apps = S.data.slack?.apps || { configured: false };
  const input = h("input", { type: "password", class: "mono", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-label": "Refresh token di configurazione", placeholder: apps.configured ? "Incolla un nuovo refresh token per sostituirlo" : "xoxe-…" });
  const save = btn(apps.configured ? "Sostituisci" : "Collega", { icon: "check", cls: apps.configured ? "" : "primary", onclick: async () => {
    if (!input.value.trim()) { input.focus(); return; }
    save.disabled = true;
    const token = input.value;
    input.value = "";
    if (await guard(api("/api/slack/config-token", { method: "PUT", body: { token } }), "Le app Slack seguono il pannello")) {
      await loadState();
      renderSettings();
    }
    input.pasteSync();
  } });
  input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); save.click(); } });
  const now = apps.configured ? btn("Aggiorna tutte adesso", { icon: "refresh", cls: "ghost", onclick: async () => {
    now.disabled = true;
    await guard(api("/api/slack/apps/sync", { method: "POST" }), "App Slack aggiornate");
    now.disabled = false;
  } }) : null;
  return setRows(setRow("Token di configurazione", apps.configured
    ? "Nome, descrizione e immagine di ogni app seguono il pannello: cambi un agente qui e la sua app su Slack si aggiorna da sola."
    : "Con il token di configurazione di Slack nome, descrizione e immagine di ogni app seguono il pannello, senza passare da Slack.",
  h("div", { class: "stack-sm" },
    apps.error ? h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(apps.error))) : null,
    apps.configured ? null : steps(
      h("span", {}, "apri ", h("a", { href: "https://api.slack.com/apps", target: "_blank", rel: "noopener" }, "api.slack.com/apps"), " e, in fondo alla pagina, in ", h("b", {}, "Your App Configuration Tokens"), " tocca Generate Token per il workspace;"),
      h("span", {}, "copia il ", h("b", {}, "Refresh Token"), " (xoxe-…) e incollalo qui: Cora lo rinnova da sola e lo tiene in hush.")),
    h("div", { class: "input-row" }, pasteField(input, { confirm: save }), save, now)), { stack: true }));
}

function steps(...items) {
  return h("ol", { class: "steps" }, items.map((item) => h("li", {}, item)));
}

function discordAccount(agent) {
  const bot = agent.bot || { configured: false, env: "" };
  const off = bot.configured && !bot.user && bot.state === "off";
  const actions = bot.user ? badge("Account suo", "on", "check") : off ? badge("Spento qui", "", "power") : badge("Via webhook", bot.configured ? "err" : "", "hash");
  const rows = [];
  if (off) {
    rows.push(setRow("Bot suo", h("span", {}, "Token salvato in hush (", h("code", {}, bot.env), bot.app ? h("span", {}, ", bot ", h("b", {}, raw(bot.app.username))) : null,
      "). ", h("b", {}, raw(agent.name)), " è spento: accendilo e il bot si collega, con il nome e la foto del pannello."),
      bot.inviteUrl ? btn("Invita nel server", { icon: "external", href: bot.inviteUrl, target: "_blank", cls: "primary" }) : null));
  } else if (bot.user) {
    rows.push(setRow("Bot suo", h("span", {}, "Collegato come ", h("b", {}, raw(bot.user.username)), ". ", bot.inGuild ? "È nel server." : "Non è ancora nel server."),
      bot.inGuild ? null : btn("Invita nel server", { icon: "external", href: bot.inviteUrl, target: "_blank", cls: "primary" })));
  } else {
    rows.push(setRow("Bot suo", bot.configured ? tr("Il token salvato non funziona ({error}): incollane uno nuovo.", { error: bot.error || bot.state }) : "Ora parla tramite il bot principale, con nome e avatar suoi. Con un bot tutto suo è online, menzionabile e «sta scrivendo…» a nome suo.",
      h("div", { class: "stack-sm" }, steps(
        h("span", {}, "apri ", h("a", { href: "https://discord.com/developers/applications", target: "_blank", rel: "noopener" }, "discord.com/developers"), " → New Application, chiamala ", h("b", {}, raw(agent.name)), ";"),
        "sezione Bot → Reset Token → copia;",
        h("span", {}, "incollalo qui: lo controllo con Discord e lo salvo in hush come ", h("code", {}, bot.env), ";"),
        "poi tocca «Invita nel server»."),
      tokenForm({ placeholder: "Token del bot Discord", path: `/api/agents/${agent.id}/bot`, ok: "Token salvato" })), { stack: true }));
  }
  if (bot.configured) {
    const disconnect = armedButton("Scollega app", "Conferma scollegamento", { icon: "power", onconfirm: async () => {
      if (disconnect.disabled) return;
      disconnect.disabled = true;
      await guard((async () => {
        await api(`/api/agents/${agent.id}/bot`, { method: "DELETE" });
        await loadState();
        render();
      })(), "App Discord scollegata");
      disconnect.disabled = false;
    } });
    rows.push(setRow("Scollega l'app", "Torna a parlare tramite il bot principale.", disconnect));
  }
  return panel({ icon: "hash", title: "Account Discord", hint: "Il suo utente su Discord.", actions }, setRows(...rows));
}

function telegramGroupSetup(agent) {
  S.telegramSetups ||= new Map();
  const known = (S.data.telegram?.chats || []).filter((chat) => ["group", "supergroup"].includes(chat.type));
  if (!S.telegramSetups.has(agent.id)) S.telegramSetups.set(agent.id, { chatId: known.length === 1 ? known[0].id : "", probe: "", since: 0, data: null, request: 0, loading: false, error: "" });
  const state = S.telegramSetups.get(agent.id);
  const root = h("div", { class: "telegram-setup" });
  const load = async () => {
    if (state.probe && Date.now() + (state.serverOffset || 0) - state.since >= 30 * 60000) { state.probe = ""; state.since = 0; }
    const request = ++state.request;
    const params = new URLSearchParams({ chatId: state.chatId });
    if (state.probe) { params.set("probe", state.probe); params.set("since", state.since); }
    state.loading = true;
    state.error = "";
    state.draw?.();
    try {
      const data = await api(`/api/agents/${agent.id}/telegram-setup?${params}`);
      if (request !== state.request) return;
      state.data = data;
      state.serverOffset = data.checkedAt - Date.now();
    } catch (error) {
      if (request !== state.request) return;
      state.data = null;
      state.error = error.message;
      if (error.message === "avvia una nuova prova Telegram") { state.probe = ""; state.since = 0; }
    } finally {
      if (request === state.request) { state.loading = false; state.draw?.(); }
    }
  };
  const draw = () => {
    const data = state.data;
    const groups = data?.groups || known;
    const user = data?.bot.user || agent.telegramBot?.user;
    const handle = user?.username ? `@${user.username}` : "";
    const member = data?.group?.member;
    const privacy = data?.bot.state === "ready" ? data.bot.privacyDisabled ? true : data.group?.member === null ? null : ["administrator", "creator"].includes(data.group?.role) : null;
    const listening = data ? Object.values(data.listening).every(Boolean) : null;
    const verified = [data && data.bot.state !== "unavailable" ? data.bot.state === "ready" : null, privacy, member === true ? data.group.canSend : member ?? null, listening, data ? data.probe.state === "complete" : null];
    const ready = verified.slice(0, 4).every((value) => value === true);
    const group = h("select", { "aria-label": "Gruppo Telegram" },
      h("option", { value: "", selected: !state.chatId }, "Scegli il gruppo"),
      groups.map((item) => h("option", { value: item.id, selected: item.id === state.chatId }, raw(item.title))));
    group.addEventListener("change", () => {
      state.chatId = group.value;
      state.probe = "";
      state.since = 0;
      state.data = null;
      load();
    });
    const botfather = btn("Apri BotFather", { href: "https://t.me/BotFather", target: "_blank", icon: "external", cls: "sm" });
    const settings = () => btn("Apri impostazioni Telegram", { href: "#/settings/telegram", icon: "settings", cls: "sm" });
    const invite = handle ? btn("Aggiungi al gruppo", { href: `https://t.me/${user.username}?startgroup=cora`, target: "_blank", icon: "plus", cls: "sm" }) : null;
    const listenHelp = !data ? "Verifica quali chat e piattaforme sono accese."
      : !data.listening.platform ? "Accendi Telegram nelle impostazioni."
        : !data.listening.chat ? "Accendi questo gruppo in Impostazioni → Telegram → Ascolto."
          : !data.listening.agent ? "Accendi l'agente e Telegram nel suo Ascolto, poi salva."
            : !data.listening.assigned ? "Aggiungi questo gruppo ai canali dell'agente nel suo Ascolto, poi salva."
              : "Telegram, gruppo e ascolto dell'agente sono accesi.";
    const sample = handle && state.probe ? `${handle} ${tr("Rispondi a questa prova:")} ${state.probe}` : "";
    const testState = data?.probe.state;
    const testHelp = testState === "complete" ? "Messaggio ricevuto e risposta dell'agente consegnata in questo gruppo."
      : state.probe && !ready ? "Completa i passaggi precedenti, poi verifica di nuovo la risposta."
      : testState === "waiting-reply" ? "Il tuo messaggio è arrivato. La risposta dell'agente non è ancora arrivata: verifica di nuovo."
        : state.probe ? "Invia tu questo messaggio nel gruppo, poi verifica la risposta. La prova deve partire da una persona, non da un altro bot."
          : ready ? "Avvia la prova, copia il messaggio e invialo tu nel gruppo."
            : "Completa i primi quattro passaggi, poi avvia la prova con un tuo messaggio.";
    const rows = [
      ["Collega il bot", data?.bot.state === "ready" ? tr("Telegram riconosce {bot}.", { bot: handle })
        : data?.bot.state === "invalid-token" ? "Telegram rifiuta il token: collegalo di nuovo."
          : data?.bot.state === "unavailable" ? "Telegram non risponde: riprova la verifica."
            : "Cora controlla il token con Telegram, senza mostrarlo.",
      data && ["invalid-token", "missing-token"].includes(data.bot.state) ? tokenForm({ placeholder: "Token di BotFather (123456:ABC…)", path: `/api/agents/${agent.id}/telegram-bot`, ok: "Token salvato" }) : null],
      ["Permetti la lettura nel gruppo", privacy ? data.bot.privacyDisabled ? "Telegram conferma che la privacy è disattivata." : "Telegram conferma che il bot è amministratore del gruppo."
        : privacy === null && data?.bot.state === "ready" ? "Non riesco a verificare la privacy del gruppo: riprova."
        : h("span", {}, tr("In BotFather invia /setprivacy → {bot} → Disable. In alternativa, rendi il bot amministratore del gruppo.", { bot: handle || tr("il tuo bot") })), botfather],
      ["Invita il bot nel gruppo", member && data.group.canSend === false ? "Il bot è nel gruppo ma non può scrivere: controlla i suoi permessi su Telegram."
        : member === null && data?.bot.state === "ready" ? "Non riesco a verificare la presenza nel gruppo: riprova."
        : member ? testState === "complete" ? "Telegram conferma che il bot è nel gruppo." : "Telegram conferma che il bot è nel gruppo. Se hai cambiato la privacy mentre era già qui, rimuovilo e reinvitalo prima della prova."
          : "Aggiungi il bot al gruppo. Se c'era già, rimuovilo e aggiungilo di nuovo per applicare il cambio di privacy.", invite],
      ["Accendi l'ascolto in Cora", listenHelp, h("div", { class: "row" }, settings(), btn("Vai all'Ascolto", { cls: "sm ghost", icon: "radio", onclick: () => {
        document.getElementById("section-tab-ascolto")?.click();
        document.querySelector('input[name="platform-telegram"]')?.closest(".panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
      } }))],
      ["Verifica una risposta", testHelp, h("div", { class: "stack-sm" }, sample ? codeLine(sample) : null,
        h("div", { class: "row" }, btn(state.probe ? "Nuova prova" : "Avvia prova", { disabled: !ready || state.loading, cls: state.probe ? "sm ghost" : "sm primary", icon: "send", onclick: () => {
          state.probe = `cora-${Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0")}`;
          state.since = Date.now() + (state.serverOffset || 0) - 1000;
          load();
        } }), state.probe ? btn("Verifica risposta", { disabled: state.loading, cls: testState === "complete" ? "sm" : "sm primary", icon: "refresh", onclick: load }) : null))],
    ];
    const current = verified.findIndex((value) => value !== true);
    root.setAttribute("aria-busy", String(state.loading));
    root.replaceChildren(...[
      h("div", { class: "telegram-setup-toolbar" }, field("Gruppo Telegram", group), btn("Verifica passaggi", { icon: "refresh", disabled: state.loading, cls: "sm", onclick: load })),
      h("p", { class: `telegram-setup-progress${verified.every((value) => value === true) ? " complete" : ""}`, role: "status", "aria-live": "polite" }, state.loading ? "Verifica in corso…" : tr("{done} di {total} passaggi verificati", { done: verified.filter((value) => value === true).length, total: rows.length })),
      state.error ? h("p", { class: "notice warn" }, state.error) : null,
      h("ol", { class: "telegram-setup-steps" }, rows.map(([title, hint, action], index) => {
        const ok = verified[index] === true;
        return h("li", { class: `${ok ? "verified" : index === current ? "current" : ""}` },
          h("span", { class: "telegram-setup-number", "aria-hidden": "true" }, ok ? icon("check") : index + 1),
          h("div", { class: "telegram-setup-body" }, h("div", { class: "telegram-setup-title" }, h("b", {}, title), h("small", {}, ok ? "Verificato" : verified[index] === null ? "Da verificare" : "Da completare")),
            h("p", {}, hint), h("div", { class: "telegram-setup-actions" },
              !ok || index === 4 || (index === 2 && testState !== "complete") ? action : null,
              !ok && index < 4 ? btn("Ho fatto, verifica", { icon: "refresh", disabled: state.loading, cls: "sm ghost", onclick: load }) : null)));
      })),
      !groups.length ? h("p", { class: "muted" }, "Dopo l'invito, premi Verifica passaggi: il gruppo comparirà nell'elenco.") : null].filter(Boolean));
  };
  state.draw = draw;
  draw();
  if (!state.data && !state.loading) load();
  return root;
}

function telegramAccount(agent) {
  const bot = agent.telegramBot || { configured: false, env: "" };
  // Without a group turned on its bot lives in private chats, and that is fine.
  const groups = S.data.settings.telegramChatIds?.length > 0;
  const mainBot = Boolean(S.data.telegram?.user);
  const actions = bot.user
    ? groups ? badge(bot.inChat ? "Nel gruppo" : "Fuori dal gruppo", bot.inChat ? "on" : mainBot ? "err" : "warn", bot.inChat ? "check" : "alert") : badge("In privato", "on", "chat")
    : bot.configured && bot.state === "off" ? badge("Spento qui", "", "power")
      : badge("Bot principale", bot.state === "error" ? "err" : "", "send");
  const where = !groups ? "Scrivigli in privato su Telegram: risponde lui. Per un gruppo, aggiungilo e accendi la chat nelle impostazioni."
    : bot.inChat ? "Il bot è nel gruppo. Verifica qui sotto che riceva i messaggi e risponda."
      : mainBot ? "Non è ancora nel gruppo: finché non lo aggiungi scrive tramite il bot principale."
        : "Non è ancora nel gruppo: aggiungilo per sentirlo lì. In privato risponde già.";
  let body;
  if (bot.configured && !bot.user && bot.state === "off") {
    body = setRows(setRow("Bot suo", h("span", {}, "Il suo bot c'è (", h("code", {}, bot.env), "), ma è spento su Telegram: accendilo in Impostazioni → Ascolto.")));
  } else if (bot.user) {
    body = setRows(
      setRow("Bot suo", h("span", {}, "Collegato come ", h("b", {}, raw(`@${bot.user.username}`)), ". ", where),
        btn("Apri su Telegram", { icon: "external", href: bot.link, target: "_blank" })),
      setRow("Nome e foto", "Il nome segue il pannello; la foto si cambia da BotFather con /setuserpic."));
  } else {
    body = setRows(setRow("Bot suo", bot.state === "error" ? tr("Il token salvato non funziona ({error}): incollane uno nuovo.", { error: bot.error }) : "Ora scrive tramite il bot principale, col suo nome in grassetto. Con un bot tutto suo scrive col suo account ed è menzionabile.",
      h("div", { class: "stack-sm" }, steps(
        h("span", {}, "apri ", h("a", { href: "https://t.me/BotFather", target: "_blank", rel: "noopener" }, "@BotFather"), ", scrivi /newbot e chiamalo ", h("b", {}, raw(agent.name)), ";"),
        "copia il token che ti dà;",
        h("span", {}, "incollalo qui: lo controllo con Telegram e lo salvo in hush come ", h("code", {}, bot.env), ";"),
        "poi tocca «Aggiungi al gruppo»."),
      tokenForm({ placeholder: "Token di BotFather (123456:ABC…)", path: `/api/agents/${agent.id}/telegram-bot`, ok: "Token salvato" })), { stack: true }));
  }
  return panel({ icon: "send", title: "Account Telegram", hint: "Il suo bot su Telegram.", actions }, body,
    bot.configured ? setRows(setRow("Invita a un gruppo", "Segui i passaggi: Cora verifica la configurazione e una risposta reale nel gruppo.", telegramGroupSetup(agent), { stack: true })) : null);
}

function emailCopy(value, label = "Copia indirizzo") {
  return btn(label, { icon: "copy", cls: "sm ghost", onclick: () => navigator.clipboard?.writeText(value).then(() => toast("Copiato"), () => toast("Non riesco a copiare: selezionalo a mano", true)) });
}

async function agentEmailTab(agent, isCurrent = () => true) {
  let data;
  try { data = await api(`/api/agents/${agent.id}/mailbox`); }
  catch (error) { return panel({ icon: "alert", title: "Email non disponibile" }, h("p", { role: "alert" }, raw(tr(error.message))), btn("Riprova", { icon: "refresh", onclick: renderAgent })); }
  if (!isCurrent()) return null;
  const mailbox = data.mailbox;
  const ready = mailbox?.status === "ready";
  const address = ready ? h("div", { class: "mail-address" },
    h("a", { href: `mailto:${mailbox.email}` }, raw(mailbox.email)), emailCopy(mailbox.email)) :
    h("p", { class: "muted" }, mailbox?.status === "blocked" ? "La casella non è ancora pronta. Puoi riprovare assegnandole un indirizzo qui sotto." : "L'agente avrà una casella tutta sua, per inviare e ricevere email.");
  const identity = panel({ icon: "mail", title: "La sua email", hint: "Puoi scrivere all'agente a questo indirizzo e chiedergli di usare la sua casella.", actions: ready ? tag("Attiva", "ok") : null }, address,
    ready ? h("p", { class: "muted" }, "L'agente usa questo indirizzo quando gli chiedi di inviare posta.") : null);
  if (!data.available) return agentEmailWorkspace(agent, [identity, panel({ icon: "info", title: "Email non disponibile" }, h("p", {}, "Il servizio email non è ancora configurato per questo spazio."))]);
  const local = h("input", { type: "text", name: "local", required: true, minlength: 3, maxlength: 32, pattern: "[a-z0-9][a-z0-9\\-]{1,30}[a-z0-9]", autocomplete: "off", autocapitalize: "none", spellcheck: false, "aria-label": "Nome dell'indirizzo", value: ready ? mailbox.email.split("@")[0] : agent.name.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 32), placeholder: "nico" });
  const usable = data.domains.filter((domain) => domain.ready && domain.mode !== "send-only");
  const domain = h("select", { name: "domain", required: true, "aria-label": "Dominio email" }, usable.map((item) => h("option", { value: item.name, selected: ready && mailbox.email.endsWith(`@${item.name}`) }, raw(item.name))));
  const feedback = h("p", { class: "mail-feedback", role: "status" });
  const submit = btn(ready ? "Cambia indirizzo" : "Attiva email", { icon: "check", type: "submit", cls: "primary", disabled: !data.canCustomize || !usable.length });
  local.disabled = domain.disabled = !data.canCustomize || !usable.length;
  const form = h("form", { class: "stack", onsubmit: async (event) => {
    event.preventDefault();
    feedback.textContent = tr("Attivazione dell'indirizzo…");
    feedback.classList.remove("err-text");
    submit.disabled = true;
    event.currentTarget.setAttribute("aria-busy", "true");
    try {
      await api(`/api/agents/${agent.id}/mailbox`, { method: "PUT", body: { local: local.value, domain: domain.value } });
      await loadState();
      if (isCurrent()) renderAgent();
      toast("Indirizzo email aggiornato");
    } catch (error) { feedback.textContent = tr(error.message); feedback.classList.add("err-text"); submit.disabled = false; form.setAttribute("aria-busy", "false"); }
  } }, h("div", { class: "mail-address-form" }, field("Nome dell'indirizzo", local), h("span", { class: "mail-at", "aria-hidden": "true" }, raw("@")), field("Dominio", domain)),
    h("p", { class: "muted" }, "Da 3 a 32 lettere minuscole, numeri o trattini. Il nuovo indirizzo diventa quello principale; la casella precedente resta accessibile all'agente."),
    !data.canCustomize ? h("p", { class: "muted" }, "Accendi l'agente e abilita il suo computer per assegnargli un'email.") : null,
    !usable.length ? h("p", { class: "muted" }, "Prima verifica un dominio nella pagina Domini.") : null,
    feedback, h("div", { class: "row" }, btn("Gestisci domini", { icon: "globe", href: "#/settings/domini", cls: "ghost" }), h("span", { class: "spacer" }), submit));
  const previous = mailbox?.previousEmails?.length ? panel({ icon: "archive", title: "Indirizzi precedenti", hint: "Restano all'agente, insieme alla posta già ricevuta." },
    mailbox.previousEmails.map((email) => h("div", { class: "mail-address previous" }, h("code", {}, raw(email)), emailCopy(email)))) : null;
  return agentEmailWorkspace(agent, [identity, panel({ icon: "edit", title: "Personalizza indirizzo", hint: "Scegli il nome e uno dei domini pronti per inviare e ricevere." }, form), previous]);
}

function agentEmailWorkspace(agent, mailboxPanels) {
  const entries = [
    ["casella", "Casella", "mail", "Indirizzo e dominio"],
    ["ricezione", "Ricezione e regole", "radio", "Ascolto e resoconti"],
    ["invio", "Invio e firma", "send", "Mittente, risposte e aperture"],
    ["recap", "Recap email", "archive", "Ricevute, inviate e bozze"],
  ];
  const panes = new Map(entries.map(([id]) => [id, h("section", { class: "email-section stack", role: "tabpanel", id: `email-pane-${agent.id}-${id}`, "aria-labelledby": `email-tab-${agent.id}-${id}`, hidden: true })]));
  const tabs = new Map();
  let current = entries.some(([id]) => id === route()[3]) ? route()[3] : "";
  const detail = h("div", { class: "email-workspace-detail" }, btn("Email", { icon: "back", cls: "sm ghost email-section-back", onclick: () => show("") }), [...panes.values()]);
  const nav = h("nav", { class: "email-workspace-nav rail-nav", role: "tablist", "aria-label": "Sezioni email", "aria-orientation": "vertical" },
    h("span", { class: "rail-group" }, "Email"), entries.map(([id, title, mark, hint]) => {
      const tab = h("button", { class: "rail-item", type: "button", role: "tab", id: `email-tab-${agent.id}-${id}`, "aria-controls": `email-pane-${agent.id}-${id}`, onclick: () => show(id) },
        h("span", { class: "rail-mark" }, icon(mark)), h("span", { class: "rail-name" }, h("b", {}, title), h("small", {}, hint)), icon("next", "rail-go"));
      tabs.set(id, tab); return tab;
    }));
  const root = h("div", { class: "email-workspace email-channel" }, nav, detail);
  function show(id, update = true) {
    current = id;
    root.classList.toggle("open", Boolean(current));
    for (const [key, pane] of panes) pane.hidden = key !== (current || "casella");
    for (const [key, tab] of tabs) {
      tab.classList.toggle("active", key === (current || "casella"));
      tab.setAttribute("aria-selected", String(key === (current || "casella")));
      tab.tabIndex = key === (current || "casella") ? 0 : -1;
    }
    detail.scrollTop = 0;
    if (update) {
      history.replaceState(null, "", `#/agent/${agent.id}/email${current ? `/${current}` : ""}`);
      const back = document.querySelector(".appbar a.icon-btn");
      if (back) back.setAttribute("href", current ? `#/agent/${agent.id}/email` : "#/agenti");
    }
  }
  const rules = emailChannelPane(agent, (sections) => {
    panes.get("ricezione").replaceChildren(sections.rules);
    panes.get("invio").replaceChildren(...sections.sending);
    panes.get("recap").replaceChildren(sections.recap);
  }, () => root.isConnected);
  panes.get("casella").replaceChildren(...mailboxPanels.filter(Boolean));
  panes.get("ricezione").append(rules);
  panes.get("invio").append(panel({}, skeleton()));
  panes.get("recap").append(panel({}, skeleton()));
  nav.addEventListener("keydown", (event) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const ids = entries.map(([id]) => id), at = ids.indexOf(current || "casella");
    const next = event.key === "Home" ? 0 : event.key === "End" ? ids.length - 1 : (at + (event.key === "ArrowDown" ? 1 : -1) + ids.length) % ids.length;
    show(ids[next]); tabs.get(ids[next]).focus();
  });
  show(current, false);
  return root;
}

function emailSettingsTabs(controls, agentsPanel, feedback) {
  const definitions = [["ricezione", "Ricezione", [0, 1, 3, 4]], ["resoconti", "Resoconti", [2]], ["risposte", "Risposte e aperture", [5, 6, 7]], ["agenti", "Agenti", []]];
  const pages = new Map(definitions.map(([id, , rows]) => [id, h("div", { class: "stack", role: "tabpanel", hidden: true }, id === "agenti" ? agentsPanel : setRows(...rows.map((index) => controls[index])))]));
  const buttons = new Map();
  const tabs = h("div", { class: "segmented email-settings-tabs", role: "tablist", "aria-label": "Sezioni email" }, definitions.map(([id, title]) => {
    const button = btn(title, { onclick: () => show(id) });
    button.setAttribute("role", "tab"); buttons.set(id, button); return button;
  }));
  function show(id, update = true) {
    for (const [key, page] of pages) page.hidden = key !== id;
    for (const [key, button] of buttons) { button.classList.toggle("on", key === id); button.setAttribute("aria-selected", String(key === id)); }
    if (update) history.replaceState(null, "", `#/settings/email/${id}`);
  }
  const initial = definitions.some(([id]) => id === route()[2]) ? route()[2] : "ricezione";
  show(initial, false);
  return panel({ icon: "mail", title: "E-mail", hint: "Dall'arrivo della posta al resoconto nel canale scelto." }, h("div", { class: "stack" }, tabs, [...pages.values()], feedback));
}

// The catalogue comes from the server (src/connectors): each module declares its card and its forms.
function connectorsPane() {
  const slot = h("div", { class: "stack connectors-pane" });
  const catalog = h("div", { class: "stack connector-catalog" });
  const detail = h("div", { class: "stack connector-detail", hidden: true });
  const results = h("div", { class: "connector-grid", "aria-live": "polite" });
  const search = h("input", { type: "search", "aria-label": "Cerca connettori", placeholder: "Cerca per nome, servizio o account", autocomplete: "off", maxlength: 200 });
  const filters = h("div", { class: "segmented", role: "group", "aria-label": "Filtra connettori" });
  const filterButtons = new Map();
  let data = null, filter = "all", current = route()[2] || "";
  const modeChoice = new Map(), optionalOpen = new Set(), expandedConnectors = new Set();
  let multiSetupOpen = false, multiEditingId = "";
  const services = () => data?.catalog || [];
  const serviceOf = (id) => services().find((service) => service.id === id) || null;
  const show = (id, update = true) => {
    current = !data || serviceOf(id) ? id || "" : "";
    catalog.hidden = Boolean(current); detail.hidden = !current;
    if (update) history.replaceState(null, "", current ? `#/settings/connettori/${current}` : "#/settings/connettori");
  };
  const keyRecord = (id) => (data?.keyConnectors || []).find((item) => item.service === id) || null;
  const connectorPath = (service, record = null, action = "") => `/api/connectors/keys/${service}${action}${serviceOf(service)?.multi && record?.id ? `?connection=${encodeURIComponent(record.id)}` : ""}`;
  // Linear workspaces and Asana accounts: several connections, each with its own card.
  const multiLabel = (service, record) => record?.[service.multi.param] || record?.workspace || record?.account || "";
  const multiTexts = (service) => service.multi.noun === "account"
    ? { count: "{count} account collegati", another: "Collega un altro account", pending: "Account da autorizzare" }
    : { count: "{count} workspace collegati", another: "Collega un altro workspace", pending: "Workspace da autorizzare" };
  const serviceState = (id) => {
    const multiService = serviceOf(id)?.multi ? serviceOf(id) : null;
    if (multiService) {
      const connected = (data?.keyConnectors || []).filter((item) => item.service === id && item.status === "connected");
      if (connected.length) return { connected: true, status: connected.length > 1 ? multiTexts(multiService).count : multiLabel(multiService, connected[0]), count: connected.length };
    }
    if (serviceOf(id)?.kind === "google") {
      const count = data ? data.connections.length : 0;
      return { connected: count > 0, status: !data ? "In preparazione" : count ? count === 1 ? "1 account collegato" : "{count} account collegati" : data.available ? "Da collegare" : "In preparazione", count };
    }
    const record = keyRecord(id);
    if (!record || record.status === "new") return { connected: false, status: "Da collegare" };
    if (record.status === "connected") return { connected: true, status: record.workspace || "Collegato" };
    if (record.status === "app") return { connected: false, status: "App pronta" };
    if (record.status === "revocation_pending") return { connected: false, status: "Revoca da completare" };
    if (record.status === "quick") return { connected: false, status: "Da collegare" };
    return { connected: false, status: "Non serve" };
  };
  const drawCatalog = () => {
    for (const [key, button] of filterButtons) { button.classList.toggle("on", key === filter); button.setAttribute("aria-pressed", String(key === filter)); }
    if (!data) { results.replaceChildren(h("p", { role: "status", class: "muted" }, "Carico i connettori…")); return; }
    const query = search.value.trim().toLocaleLowerCase();
    const cards = services().filter((service) => {
      const state = serviceState(service.id);
      if (filter === "connected" && !state.connected) return false;
      const accounts = service.kind === "google" ? data.connections.map((item) => item.email).join(" ") : (data.keyConnectors || []).filter((item) => item.service === service.id).map((item) => `${item.workspace || item.workspaceHint || ""} ${item.account || ""}`).join(" ");
      return `${service.name} ${service.description} ${service.meta} ${service.id} ${accounts}`.toLocaleLowerCase().includes(query);
    });
    if (!cards.length) {
      results.replaceChildren(h("div", { class: "connector-empty" }, icon("search"),
        h("h3", {}, filter === "connected" && !query ? "Nessun connettore collegato" : "Nessun connettore trovato"),
        h("p", {}, filter === "connected" && !query ? "Apri un connettore dal catalogo per collegare il primo account." : "Prova un altro nome o azzera i filtri."),
        btn("Azzera filtri", { cls: "ghost", onclick: () => { search.value = ""; filter = "all"; drawCatalog(); search.focus(); } })));
      return;
    }
    results.replaceChildren(...cards.map((service) => {
      const state = serviceState(service.id);
      const status = state.status.includes("{count}") ? tr(state.status, { count: state.count }) : tr(state.status);
      return h("button", { type: "button", class: "connector-card", "aria-label": tr("Apri connettore {name}", { name: service.name }), onclick: () => { show(service.id); draw(); detail.querySelector(".connector-back")?.focus(); } },
        h("span", { class: "connector-card-head" }, h("span", { class: "connector-mark", "aria-hidden": "true" }, icon(service.icon)), Object.assign(tag(status, state.connected ? "ok" : "agent"), { title: status })),
        h("span", { class: "connector-card-name" }, service.name),
        h("span", { class: "connector-card-description" }, tr(service.description)),
        h("span", { class: "connector-card-meta" }, tr(service.meta)),
        h("span", { class: "connector-card-action" }, tr("Apri connettore"), icon("next")));
    }));
  };
  for (const [id, label] of [["all", "Tutti"], ["connected", "Collegati"]]) {
    const button = btn(label, { onclick: () => { filter = id; drawCatalog(); } });
    filterButtons.set(id, button); filters.append(button);
  }
  search.addEventListener("input", drawCatalog);
  catalog.append(panel({ icon: "link", title: "Connettori", hint: "Scegli un servizio, collega il tuo account e decidi quali agenti possono usarlo." },
    h("div", { class: "connector-toolbar" }, h("div", { class: "connector-search" }, icon("search"), search), filters), results));

  const back = () => btn("Catalogo connettori", { icon: "back", cls: "ghost connector-back", onclick: () => { show(""); drawCatalog(); results.querySelector(".connector-card")?.focus(); } });

  const agentChoices = (record, service) => {
    const feedback = h("p", { class: "muted", role: "status" });
    const choices = (data.agents || []).map((agent) => {
      const input = h("input", { type: "checkbox", checked: record.agents.includes(agent.id), disabled: !data.canManage, "aria-label": tr("Autorizza {name}", { name: agent.name }) });
      input.addEventListener("change", async () => {
        for (const other of choices) other.input.disabled = true;
        try {
          await api(connectorPath(service, record), { method: "PUT", body: { agents: choices.filter((other) => other.input.checked).map((other) => other.id) } });
          feedback.textContent = tr("Agenti autorizzati aggiornati");
          await load();
        } catch (error) { input.checked = !input.checked; feedback.className = "err-text"; feedback.textContent = tr(error.message); for (const other of choices) other.input.disabled = !data.canManage; }
      });
      return { id: agent.id, input, node: h("label", { class: "email-folder" }, input, raw(agent.name)) };
    });
    return h("div", { class: "stack-sm" }, choices.length ? h("div", { class: "email-folders" }, choices.map((item) => item.node)) : h("p", { class: "muted" }, "Crea un agente per autorizzarlo."), feedback);
  };

  const connectedCard = (key, { icon: name, title, hint, actions }, ...body) => {
    const card = h("details", { class: "panel connector-connected", open: expandedConnectors.has(key) },
      h("summary", { class: "panel-head" },
        h("span", { class: "panel-ico" }, icon(name)),
        h("div", { class: "panel-title" }, h("h2", {}, title), h("p", {}, hint)),
        h("div", { class: "panel-actions" }, actions),
        h("span", { class: "connector-disclosure-label" }, "Dettagli", icon("next"))),
      h("div", { class: "panel-body" }, body));
    card.addEventListener("toggle", () => { if (card.open) expandedConnectors.add(key); else expandedConnectors.delete(key); });
    return card;
  };

  // The account may belong to many workspaces: the owner picks the one agents use when they name none.
  const workspacePicker = (service, record) => {
    const known = Array.isArray(record.workspaces) ? record.workspaces : null;
    const status = h("p", { class: "muted", role: "status" });
    const roles = { owner: "proprietario", admin: "admin", member: "membro", collaborator: "collaboratore", viewer: "lettore" };
    const select = h("select", { "aria-label": tr("Workspace predefinito"), disabled: !data.canManage || !known?.length },
      h("option", { value: "" }, tr(known?.length ? "Nessuno: l'agente lo sceglie ogni volta" : "Elenco da caricare")),
      (known || []).map((item) => h("option", { value: item.id, selected: item.id === record.defaultWorkspace }, `${item.name || item.id}${item.role ? ` · ${tr(roles[item.role] || item.role)}` : ""}`)));
    const save = async (body, done) => {
      select.disabled = true; refresh.disabled = true;
      try { await api(connectorPath(service.id, record), { method: "PUT", body }); await load(); toast(tr(done)); }
      catch (error) { status.className = "err-text"; status.textContent = tr(error.message); select.value = record.defaultWorkspace || ""; select.disabled = !data.canManage || !known?.length; refresh.disabled = !data.canManage; }
    };
    select.addEventListener("change", () => save({ defaultWorkspace: select.value }, "Workspace predefinito salvato"));
    const refresh = btn(known ? "Aggiorna elenco" : "Carica i workspace", { icon: "refresh", cls: "ghost", disabled: !data.canManage, onclick: () => save({ refreshWorkspaces: true }, "Elenco dei workspace aggiornato") });
    const hint = !known
      ? tr("Carica l'elenco dei workspace di questo account, poi scegli quello che gli agenti usano.")
      : known.length === 1 ? tr("L'account vede un solo workspace: gli agenti usano quello.")
        : tr("L'account vede {count} workspace. Gli agenti usano questo quando non ne indicano un altro; senza, devono sceglierlo a ogni chiamata.", { count: known.length });
    return setRow("Workspace predefinito", hint, h("div", { class: "stack-sm connector-workspace" }, h("div", { class: "connector-workspace-pick" }, select, refresh), status), { stack: true });
  };

  const connectedPanel = (service, record) => {
    const feedback = h("p", { class: "muted", role: "status" });
    const disconnect = armedButton("Scollega", "Conferma scollegamento", { icon: "power", onconfirm: async () => {
      disconnect.disabled = true;
      try { const result = await api(connectorPath(service.id, record), { method: "DELETE" }); await load(); toast(result.revocationPending ? "Accesso rimosso, revoca da completare" : "Connettore scollegato"); }
      catch (error) { toast(error.message, true); disconnect.disabled = false; }
    } });
    return connectedCard(`${service.id}:${record.id || record.workspace || "default"}`, { icon: service.icon, title: service.multi ? raw(multiLabel(service, record)) : service.name, hint: service.multi && record.workspace && record.workspace !== multiLabel(service, record) ? raw(`${service.name} · ${record.workspace}`) : tr(service.meta), actions: tag("Collegato", "ok") },
      h("p", {}, tr(service.intro)),
      setRows(
        ...(service.workspacePicker
          ? [setRow("Account collegato", h("span", {}, raw(record.accountName || record.account || "—"), record.accountName ? h("small", {}, raw(record.account)) : null), tag("Collegato", "ok")), workspacePicker(service, record)]
          : [record.workspace || !record.account
            ? setRow("Workspace", h("span", {}, raw(record.workspace || record.account || "—"), record.account && record.workspace ? h("small", {}, raw(record.account)) : null), tag("Collegato", "ok"))
            : setRow("Account collegato", h("span", {}, raw(record.accountName || record.account), record.accountName ? h("small", {}, raw(record.account)) : null), tag("Collegato", "ok"))]),
        record.mode === "oauth" || record.mode === "quick"
          ? setRow("Autorizzazione", h("span", {}, "Token OAuth nella cassaforte come ", h("code", {}, raw(record.secretName || service.secret)), ". Cora lo rinnova da solo quando scade.", record.mode === "quick" ? h("small", { class: "muted" }, " ", tr("Per autorizzare di nuovo con l'accesso rapido, scollega e ricollega.")) : null), record.mode === "quick" ? null : authorizeButton(service, "Autorizza di nuovo", record))
          : setRow("Chiave", h("span", {}, "Nella cassaforte come ", h("code", {}, raw(record.secretName || service.secret)), ". Gli agenti autorizzati la prendono da lì, senza vederla.")),
        service.writes ? setRow("Chi firma", tr(record.mode === "oauth" || record.mode === "quick" ? service.writes.oauth : service.writes.key)) : null,
        service.tools?.length ? setRow("Strumenti degli agenti", h("span", { class: "connector-tools" }, "Gli agenti autorizzati hanno uno strumento di Cora per ogni azione, e Cora aggiunge la chiave a ogni chiamata: ", ...service.tools.flatMap((name, index) => [index ? ", " : "", h("code", {}, name)]), ".")) : null,
        setRow("Agenti autorizzati", "Solo gli agenti spuntati possono usare questo connettore.", agentChoices(record, service.id), { stack: true }),
        setRow("Scollega", "Toglie subito l'accesso agli agenti e revoca il collegamento.", disconnect)),
      feedback);
  };

  // A registered app is authorised with the owner's account on the service, which then sends them back to Cora.
  // Quick access opens the service in a new tab instead: the owner comes back here to paste the address it ends on.
  const authorizeButton = (service, label, record = null, { mode = "" } = {}) => { const button = btn(label, { icon: mode ? "external" : "link", cls: "primary", disabled: !data.canManage, onclick: async () => {
    button.disabled = true;
    const tab = mode ? window.open("about:blank", "_blank") : null;
    try {
      const path = connectorPath(service.id, record, "/authorize");
      const result = await api(mode ? `${path}${path.includes("?") ? "&" : "?"}mode=${encodeURIComponent(mode)}` : path, { method: "POST" });
      if (tab) { tab.opener = null; tab.location.href = result.url; button.disabled = !data.canManage; }
      else if (mode) { window.open(result.url, "_blank", "noopener"); button.disabled = !data.canManage; }
      else window.location.assign(result.url);
    }
    catch (error) { tab?.close(); toast(error.message, true); button.disabled = !data.canManage; }
  } }); return button; };
  const redirectValue = (service) => service.redirect
    ? h("span", { class: "connector-redirect-value" }, h("code", {}, raw(service.redirect)), btn("", { icon: "copy", cls: "sm ghost", title: "Copia indirizzo", onclick: async () => {
      try { await navigator.clipboard.writeText(service.redirect); toast("Copiato"); }
      catch { toast("Non riesco a copiare: selezionalo a mano", true); }
    } }))
    : h("span", { class: "muted" }, "Cora non ha ancora un indirizzo pubblico.");
  const redirectRow = (service) => setRow("Indirizzo di ritorno", null, redirectValue(service), { stack: true });

  const stepParts = (parts, service) => (Array.isArray(parts) ? parts : [parts]).map((part) => typeof part === "string" ? part
    : part.href ? h("a", { href: part.href, target: "_blank", rel: "noopener" }, part.text)
      : part.redirect ? redirectValue(service) : h("code", {}, part.code));

  // One form for every key connector, drawn from the modes its module declares.
  const keyForm = (service, selected = undefined) => {
    const record = selected === undefined ? keyRecord(service.id) : selected;
    const editing = Boolean(service.multi) && record?.id === multiEditingId;
    const feedback = h("p", { class: "connector-feedback", role: "status" });
    const submit = (label, run) => {
      const button = btn(label, { icon: "check", cls: "primary", disabled: !data.canManage, onclick: async () => {
        button.disabled = true; feedback.textContent = ""; feedback.classList.remove("err-text");
        try { await run(); multiSetupOpen = false; multiEditingId = ""; await load(); } catch (error) { feedback.textContent = tr(error.message); feedback.classList.add("err-text"); button.disabled = false; }
      } });
      return button;
    };
    const optional = service.optional;
    if (optional && record?.status !== "app" && !optionalOpen.has(service.id)) {
      return panel({ icon: service.icon, title: service.name, hint: tr(service.meta), actions: record?.status === "later" ? tag("Non serve") : tag("Da collegare", "agent") },
        h("p", {}, optional.intro),
        h("p", { role: "status", class: "notice warn" }, optional.notice),
        record?.status === "later" ? h("p", { class: "muted" }, optional.off) : null,
        h("div", { class: "row connector-actions" }, btn(record?.status === "later" ? optional.restart : optional.start, { icon: "plus", cls: "primary", onclick: () => { optionalOpen.add(service.id); draw(); } }),
          btn(optional.later, { cls: "ghost", onclick: async () => {
            try { await api(`/api/connectors/keys/${service.id}`, { method: "POST", body: { decision: "later" } }); optionalOpen.delete(service.id); await load(); toast(optional.done); }
            catch (error) { toast(error.message, true); }
          } })),
        feedback);
    }
    const modes = service.modes || [];
    const mode = modes.find((item) => item.id === modeChoice.get(service.id)) || modes.find((item) => item.id === record?.mode) || modes[0];
    const inputs = new Map();
    const input = (spec) => {
      const node = h("input", { type: spec.type || "text", placeholder: spec.placeholder, autocomplete: "off", autocapitalize: "none", spellcheck: "false", disabled: !data.canManage, "aria-label": spec.label });
      if (editing && spec.name === "workspace") node.value = record.workspaceHint || record.workspace || "";
      inputs.set(spec.name, node);
      return node;
    };
    const send = () => api(connectorPath(service.id, record), { method: "POST", body: { ...(mode.body || {}), ...Object.fromEntries([...inputs].map(([name, node]) => [name, node.value.trim()])) } });
    let toggle = null;
    if (modes.length > 1 && !editing) {
      toggle = h("div", { class: "segmented", role: "group", "aria-label": tr("Come collegare {name}", { name: service.name }) },
        modes.map((item) => btn(item.label, { onclick: () => { modeChoice.set(service.id, item.id); draw(); } })));
      [...toggle.children].forEach((button, index) => { const on = modes[index] === mode; button.classList.toggle("on", on); button.setAttribute("aria-pressed", String(on)); });
    }
    const rows = (mode.rows || []).map((row) => {
      const parts = [];
      if (row.steps && !editing) parts.push(steps(...row.steps.map((parts) => stepParts(parts, service))));
      if (row.field) { const node = input(row.field); parts.push(row.submit ? h("div", { class: "input-row token" }, node, submit(row.submit, send)) : node); }
      if (row.fields) parts.push(h("div", { class: "stack-sm" }, row.fields.map((spec) => field(spec.title, input(spec))), row.submit ? h("div", { class: "row end" }, submit(row.submit, send)) : null));
      if (row.authorize) parts.push(h("div", { class: "row connector-actions" }, authorizeButton(service, row.authorize, record, { mode: mode.id })));
      if (row.note) parts.push(h("p", { class: "muted" }, row.note));
      const control = parts.length === 1 && !row.steps ? parts[0] : h("div", { class: "stack-sm" }, parts);
      return setRow(row.title, row.hint || null, control, { stack: Boolean(row.steps || row.field || row.fields || row.authorize) });
    });
    const appReady = Boolean(mode.ready && record?.status === mode.ready);
    if (service.oauth && mode.ready) {
      if (appReady && !editing) rows.push(setRow("Autorizzazione", tr("App salvata: autorizzala con il tuo account {name}. Cora salva i token nella cassaforte come {secret}.", { name: service.name, secret: service.secret }), authorizeButton(service, tr("Autorizza {name}", { name: service.name }), record)));
    }
    return panel({ icon: service.icon, title: editing ? "Modifica app" : service.name, hint: tr(service.meta), cls: editing ? "connector-edit" : "", actions: editing ? btn("Annulla", { cls: "ghost sm", onclick: () => { multiSetupOpen = false; multiEditingId = ""; draw(); } }) : appReady ? tag("App pronta", "warn") : tag("Da collegare", "agent") },
      editing ? redirectValue(service) : h("p", {}, mode.intro || service.intro),
      toggle,
      mode.notice && !editing ? h("p", { role: "status", class: "notice warn" }, mode.notice) : null,
      setRows(...rows),
      feedback);
  };

  const revocationPanel = (service, record) => {
    const feedback = h("p", { role: "status", class: "connector-feedback" });
    const retry = btn("Riprova revoca", { icon: "power", cls: "primary", disabled: !data.canManage, onclick: async () => {
      retry.disabled = true;
      try {
        const result = await api(connectorPath(service.id, record), { method: "DELETE" });
        if (result.revocationPending) { feedback.textContent = tr("Revoca ancora in attesa."); retry.disabled = !data.canManage; }
        else { await load(); toast("Connettore scollegato"); }
      } catch (error) { feedback.textContent = tr(error.message); retry.disabled = !data.canManage; }
    } });
    return panel({ icon: service.icon, title: service.name, hint: tr(service.meta), actions: tag("Revoca da completare", "warn") },
      h("p", {}, "L'accesso degli agenti è stato rimosso. Il servizio non ha ancora confermato la revoca del collegamento."),
      h("div", { class: "row connector-actions" }, retry), feedback);
  };

  const keyDetail = (id) => {
    const service = serviceOf(id);
    const record = keyRecord(id);
    if (service.multi) {
      const records = (data.keyConnectors || []).filter((item) => item.service === id && (item.id || item.status === "connected") && ["connected", "app", "revocation_pending"].includes(item.status));
      const texts = multiTexts(service);
      if (!records.length) return [back(), keyForm(service, null)];
      const nodes = records.map((item) => {
        if (item.id === multiEditingId) return keyForm(service, item);
        if (item.status === "connected") return connectedPanel(service, item);
        if (item.status === "revocation_pending") return revocationPanel(service, item);
        const remove = armedButton("Rimuovi collegamento", "Conferma rimozione", { icon: "power", cls: "ghost danger", disabled: !data.canManage, onconfirm: async () => {
          remove.disabled = true;
          try { await api(connectorPath(id, item), { method: "DELETE" }); if (multiEditingId === item.id) { multiSetupOpen = false; multiEditingId = ""; } await load(); }
          catch (error) { toast(error.message, true); remove.disabled = !data.canManage; }
        } });
        return panel({ icon: service.icon, title: raw(item.workspaceHint || tr(texts.pending)), hint: tr("App OAuth {name}", { name: service.name }), cls: "connector-pending", actions: tag("App pronta", "warn") },
          redirectRow(service),
          h("div", { class: "row connector-actions" }, authorizeButton(service, tr("Autorizza {name}", { name: service.name }), item), btn("Modifica app", { cls: "ghost", disabled: !data.canManage, onclick: () => { multiEditingId = item.id; multiSetupOpen = false; modeChoice.set(id, "oauth"); draw(); const editor = detail.querySelector(".connector-edit"); editor?.scrollIntoView({ block: "nearest" }); editor?.querySelector("input")?.focus({ preventScroll: true }); } }), remove));
      });
      return [back(), ...nodes, multiSetupOpen
        ? h("div", { class: "stack" }, h("div", { class: "row end" }, btn("Annulla", { cls: "ghost", onclick: () => { multiSetupOpen = false; multiEditingId = ""; draw(); } })), keyForm(service, null))
        : h("div", { class: "row end" }, btn(texts.another, { icon: "plus", cls: "primary", disabled: !data.canManage, onclick: () => { multiSetupOpen = true; multiEditingId = ""; draw(); } }))];
    }
    return [back(), record?.status === "revocation_pending" ? revocationPanel(service, record) : record?.status === "connected" ? connectedPanel(service, record) : keyForm(service)];
  };

  const googleAccess = (scope) => {
    const granted = new Set(String(scope || "").split(/\s+/)), has = (name) => granted.has(`https://www.googleapis.com/auth/${name}`);
    const mail = has("gmail.modify") ? "Gmail: lettura e invio" : has("gmail.compose") ? "Gmail: bozze e invio" : has("gmail.send") ? "Gmail: invio" : "";
    const drive = has("drive") ? "Drive: completo" : has("drive.readonly") ? "Drive: sola lettura" : has("drive.file") ? "Drive: file creati da Cora" : "";
    return [mail, drive].filter(Boolean).map((part) => tr(part)).join(" · ") || tr("Account Google collegato");
  };
  const googleDetail = () => {
    const connect = btn(data.connections.length ? "Collega un altro account Google" : "Collega account Google", { icon: "plus", cls: "primary", disabled: !data.canManage || !data.available, onclick: async (event) => {
      const button = event.currentTarget; button.disabled = true;
      try { const result = await api("/api/connectors/google", { method: "POST" }); window.location.assign(result.url); }
      catch (error) { toast(error.message, true); button.disabled = !data.canManage || !data.available; }
    } });
    const accountNodes = data.connections.map((connection) => {
      const choices = data.agents.map((agent) => {
        const input = h("input", { type: "checkbox", checked: connection.agents.includes(agent.id), disabled: !data.canManage, "aria-label": tr("Autorizza {name}", { name: agent.name }) });
        return { id: agent.id, input, node: h("label", { class: "email-folder" }, input, raw(agent.name)) };
      });
      const feedback = h("p", { role: "status", class: "muted" });
      const senders = h("div", { class: "stack-sm connector-senders" });
      const drawSenders = () => {
        const selected = choices.filter((item) => item.input.checked);
        senders.replaceChildren(h("p", { class: "label" }, "3. Scegli il mittente"),
          h("p", { class: "muted" }, "Nella pagina Email dell'agente scegli questo account come mittente."),
          selected.length ? h("div", { class: "row connector-actions" }, selected.map((item) => btn(raw(tr("Email di {name}", { name: data.agents.find((agent) => agent.id === item.id).name })), { icon: "mail", cls: "ghost sm", href: `#/agent/${item.id}/email/invio` }))) : h("p", { class: "muted" }, "Autorizza almeno un agente per scegliere il mittente."));
      };
      drawSenders();
      for (const item of choices) item.input.addEventListener("change", async () => {
        for (const other of choices) other.input.disabled = true;
        try {
          await api(`/api/connectors/${connection.id}`, { method: "PUT", body: { agents: choices.filter((other) => other.input.checked).map((other) => other.id) } });
          connection.agents = choices.filter((other) => other.input.checked).map((other) => other.id);
          feedback.className = "muted"; feedback.textContent = tr("Agenti autorizzati aggiornati"); drawSenders();
        } catch (error) { item.input.checked = !item.input.checked; feedback.className = "err-text"; feedback.textContent = tr(error.message); }
        finally { for (const other of choices) other.input.disabled = !data.canManage; }
      });
      let armed = false;
      const disconnect = btn("Scollega", { icon: "power", cls: "ghost danger", disabled: !data.canManage, onclick: async () => {
        if (!armed) { armed = true; disconnect.textContent = tr("Conferma scollegamento"); return; }
        disconnect.disabled = true;
        try { await api(`/api/connectors/${connection.id}`, { method: "DELETE" }); await load(); }
        catch (error) { toast(error.message, true); disconnect.disabled = !data.canManage; }
      } });
      return connectedCard(`google:${connection.id}`, { icon: "mail", title: raw(connection.email), hint: raw(googleAccess(connection.scope)), actions: tag("Collegato", "ok") },
        h("p", { class: "label" }, "2. Autorizza gli agenti"),
        choices.length ? h("div", { class: "email-folders" }, choices.map((item) => item.node)) : h("p", { class: "muted" }, "Crea un agente per assegnargli questo account."), feedback, senders, setRows(setRow("Scollega", "Toglie l’accesso a questo account Google agli agenti autorizzati.", disconnect)));
    });
    return [back(),
      (data.connections.length ? (options, ...body) => connectedCard("google:setup", options, ...body) : panel)({ icon: "mail", title: "Google", hint: "Gmail, Google Drive e Google Workspace", actions: tag(data.connections.length ? "Collegato" : "Da collegare", data.connections.length ? "ok" : "agent") },
        h("p", {}, "Collega il tuo account Google con Fluxkit: gli agenti che scegli usano Gmail e Google Drive per quanto Google concede all'account."),
        h("p", { class: "muted" }, "Scegli quali agenti possono usare ogni account. La posta in arrivo di Google resta nel tuo account."),
        data.notice ? h("p", { role: "status" }, raw(tr(data.notice))) : null,
        setRows(setRow("1. Collega il tuo account", "Accedi su Google e conferma i permessi richiesti. Puoi collegare più account.", h("div", { class: "stack-sm" },
          !data.available ? h("p", { role: "status", class: "notice warn" }, "Il collegamento di nuovi account Google non è disponibile in questo spazio. Puoi continuare a usare e gestire gli account già collegati.") : null,
          !data.canManage ? h("p", { class: "muted" }, "Solo il proprietario cambia i connettori.") : null,
          h("div", { class: "row" }, connect)), { stack: true }))),
      ...accountNodes];
  };

  const draw = () => {
    catalog.hidden = Boolean(current); detail.hidden = !current;
    drawCatalog();
    if (!current) return;
    if (!data) { detail.replaceChildren(back(), h("p", { class: "muted", role: "status" }, "Carico i connettori…")); return; }
    try { detail.replaceChildren(...(serviceOf(current)?.kind === "google" ? googleDetail() : keyDetail(current))); }
    catch (error) { detail.replaceChildren(back(), panel({ icon: "alert", title: "Connettore non disponibile" }, h("p", { role: "alert" }, raw(tr(error.message))))); }
  };

  slot.append(catalog, detail);
  async function load() {
    try {
      const response = await api("/api/connectors");
      if (!slot.isConnected) return;
      data = response;
      if (current && !serviceOf(current)) show("");
      slot.replaceChildren(catalog, detail);
      draw();
    } catch (error) { slot.replaceChildren(panel({ icon: "alert", title: "Connettori non disponibili" }, h("p", { role: "alert" }, raw(tr(error.message))), btn("Riprova", { icon: "refresh", onclick: load }))); }
  }
  slot.openCatalog = () => { show(""); draw(); };
  slot.readyConnectors = Promise.resolve().then(load);
  draw();
  return slot;
}

function panelMcpPane() {
  const endpoint = h("input", { type: "text", class: "mono", readonly: true, "aria-label": "Indirizzo MCP" });
  const name = h("input", { type: "text", name: "mcpName", required: true, maxlength: 80, placeholder: "es. Agente di lavoro", autocomplete: "off" });
  const days = h("select", { name: "mcpDays", "aria-label": "Durata dell’accesso MCP" }, [7, 30, 90, 365].map(value => h("option", { value, selected: value === 90 }, raw(tr("{count} giorni", { count: value })))));
  const readOnly = switchInput("mcpReadOnly", "Solo lettura", false, "Permette di consultare le configurazioni senza modificarle.");
  const token = h("input", { type: "password", class: "mono", readonly: true, autocomplete: "off", "aria-label": "Token MCP creato" });
  const feedback = h("p", { role: "status", class: "muted" });
  const rows = h("div", { class: "mcp-token-list" }, h("p", { class: "muted", role: "status" }, "Carico gli accessi MCP…"));
  const identity = h("p", { class: "muted" });
  let saving = false;
  const copy = async (input) => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(input.value);
      else { input.focus(); input.select(); if (!document.execCommand("copy")) throw new Error("copy"); }
      toast("Copiato");
    } catch { input.focus(); input.select(); toast("Copia il valore dal campo selezionato.", true); }
  };
  const reveal = btn("Mostra", { icon: "eye", cls: "ghost", onclick: () => { const hidden = token.type === "password"; token.type = hidden ? "text" : "password"; reveal.textContent = tr(hidden ? "Nascondi" : "Mostra"); } });
  const receipt = h("div", { class: "mcp-secret stack-sm", hidden: true },
    h("b", {}, "Salva il token prima di chiudere questa pagina"),
    h("p", {}, "Lo mostriamo solo ora. Incollalo nel campo token o nelle impostazioni sicure del tuo client."),
    h("div", { class: "mcp-key-controls" }, token, reveal, btn("Copia token", { icon: "copy", cls: "primary", onclick: () => copy(token) })),
    btn("Ho salvato il token", { icon: "check", cls: "ghost", onclick: () => { token.value = ""; token.type = "password"; receipt.hidden = true; submit.disabled = false; } }));
  const submit = btn("Crea accesso MCP", { icon: "plus", cls: "primary", type: "submit" });
  const form = h("form", { class: "mcp-create stack-sm" },
    h("div", { class: "mcp-create-fields" }, field("Nome del client", name), field("Durata", days)), readOnly,
    h("div", { class: "row end" }, submit));
  const root = h("div", { class: "stack panel-mcp" },
    panel({ icon: "link", title: "Agenti esterni (MCP)", hint: "Configura Cora da un altro agente con i tuoi permessi." },
      identity, h("p", { class: "muted" }, "Le operazioni dello spazio restano riservate al proprietario. Le risorse private seguono proprietari e condivisioni."),
      setRows(setRow("Indirizzo MCP", "Nel client scegli HTTP o Streamable HTTP e incolla questo indirizzo.", h("div", { class: "mcp-key-controls" }, endpoint, btn("Copia indirizzo", { icon: "copy", cls: "ghost", onclick: () => copy(endpoint) })), { stack: true }),
        setRow("Autenticazione", "Usa un token personale creato qui sotto.", codeLine("Authorization: Bearer <token>"), { stack: true }))),
    panel({ icon: "key", title: "I tuoi accessi MCP", hint: "Un accesso per ogni client: puoi revocarlo quando vuoi.", actions: btn("Ricarica", { icon: "refresh", cls: "ghost", onclick: () => load() }) },
      form, receipt, feedback, rows));
  const date = value => value && Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat(LOCALE, { dateStyle: "medium" }).format(new Date(value)) : "—";
  async function load() {
    try {
      const data = await api("/api/mcp/tokens");
      if (!root.isConnected) return;
      endpoint.value = data.endpoint;
      identity.textContent = tr("Il client agirà come {name}.", { name: data.user.name });
      rows.replaceChildren(...(data.tokens.length ? data.tokens.map(record => {
        let armed = false;
        const revoke = btn("Revoca", { icon: "unlink", cls: "ghost danger", onclick: async () => {
          if (!armed) { armed = true; revoke.textContent = tr("Conferma revoca"); return; }
          revoke.disabled = true; feedback.textContent = "";
          try { await api(`/api/mcp/tokens/${record.id}`, { method: "DELETE" }); if (token.value.startsWith(`cora_mcp_${record.id}.`)) { token.value = ""; receipt.hidden = true; submit.disabled = false; } await load(); }
          catch (error) { feedback.className = "err-text"; feedback.textContent = tr(error.message); revoke.disabled = false; }
        } });
        const expired = !(Date.parse(record.expiresAt) > Date.now());
        return h("article", { class: "mcp-token-row", "data-token-id": record.id },
          h("div", { class: "stack-sm" }, h("b", {}, raw(record.name)), h("div", { class: "row" }, tag(expired ? "Scaduto" : "Valido", expired ? "err" : "ok"), tag(record.readOnly ? "Solo lettura" : "Lettura e modifiche")),
            h("small", {}, raw(tr("Scade il {date}", { date: date(record.expiresAt) }))),
            h("small", {}, record.lastUsedAt ? raw(tr("Ultimo accesso: {date}", { date: fmtTime(record.lastUsedAt, true) })) : tr("Mai usato"))), revoke);
      }) : [h("p", { class: "muted" }, "Non hai ancora accessi MCP. Crea il primo per collegare un client.")]));
    } catch (error) { rows.replaceChildren(h("p", { class: "err-text", role: "alert" }, raw(tr(error.message)))); }
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (saving || token.value) return;
    saving = true; feedback.textContent = "";
    for (const input of [name, days, readOnly.querySelector("input"), submit]) input.disabled = true;
    try {
      const data = await api("/api/mcp/tokens", { method: "POST", body: { name: name.value.trim(), days: Number(days.value), readOnly: readOnly.querySelector("input").checked } });
      token.value = data.token; token.type = "password"; reveal.textContent = tr("Mostra"); receipt.hidden = false; name.value = ""; await load();
    } catch (error) { feedback.className = "err-text"; feedback.textContent = tr(error.message); }
    finally { saving = false; for (const input of [name, days, readOnly.querySelector("input")]) input.disabled = false; submit.disabled = Boolean(token.value); }
  });
  root.readyMcp = Promise.resolve().then(load);
  return root;
}

/** The device this panel page runs on, from the browser that opened it: the app opens it in Safari or its own sheet. */
function appDevice() {
  const agent = navigator.userAgent || "";
  if (/iPhone|iPod/.test(agent)) return "iphone";
  if (/iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) return "ipad";
  if (/Macintosh|Mac OS X/.test(agent)) return "mac";
  return "other";
}

const APP_DEVICE_TEXT = {
  iphone: { authorize: "Autorizza questo iPhone", asking: "L’app Cora sul tuo iPhone chiede di collegarsi a questo spazio con l’account qui sotto." },
  ipad: { authorize: "Autorizza questo iPad", asking: "L’app Cora sul tuo iPad chiede di collegarsi a questo spazio con l’account qui sotto." },
  mac: { authorize: "Autorizza questo Mac", asking: "L’app Cora sul tuo Mac chiede di collegarsi a questo spazio con l’account qui sotto." },
  other: { authorize: "Autorizza questo dispositivo", asking: "L’app Cora chiede di collegarsi a questo spazio con l’account qui sotto." },
};

/** Who the app will act as: the name, the address or the password login, and a warning when that account sees no agent. */
function appAccountNotice(validState) {
  const user = S.data?.currentUser;
  if (!user) return null;
  const agents = (S.data.agents || []).length;
  const who = h("div", { class: "row app-account" }, userMark(user),
    h("div", { class: "stack-sm" }, h("b", {}, raw(user.name || user.email)),
      h("small", { class: "muted" }, user.email ? raw(user.email) : tr("Accesso con la password del pannello"))),
    tag(agents === 1 ? tr("1 agente") : tr("{n} agenti", { n: agents }), agents ? "ok" : "err"));
  const out = [setRows(setRow(validState ? "Autorizzi come" : "Account", "L’app vedrà quello che vede questo account nel pannello.", who, { stack: true }))];
  if (!agents) out.push(h("p", { class: "notice warn", role: "alert" }, icon("alert"), h("span", {}, validState
    ? tr("Questo account non ha agenti: l’app resterebbe vuota. Se i tuoi agenti sono su un altro account, esci dal pannello, rientra con quello e riapri il collegamento dall’app.")
    : tr("Questo account non ha agenti: un’app collegata qui resterebbe vuota."))));
  return out;
}

function macAppPane() {
  const parameters = new URLSearchParams(location.hash.split("?")[1] || "");
  const state = parameters.get("state") || "";
  const challenge = parameters.get("panel_challenge") || "";
  const validState = /^[A-Za-z0-9_-]{16,128}$/.test(state);
  const opensPanel = validState && /^[A-Za-z0-9_-]{43}$/.test(challenge);
  const device = appDevice(), text = APP_DEVICE_TEXT[device];
  const feedback = h("p", { role: "status", class: "muted" });
  const rows = h("div", { class: "mcp-token-list" }, h("p", { class: "muted", role: "status" }, "Carico i dispositivi collegati…"));
  const open = btn(opensPanel ? "Autorizza il pannello su iPhone" : validState ? text.authorize : "Apri nell’app", { icon: "link", cls: "primary", onclick: async () => {
    open.disabled = true; feedback.className = "muted"; feedback.textContent = tr("Apro l’app…");
    try {
      const data = await api("/api/app/pairings", { method: "POST", body: opensPanel ? { state, panelChallenge: challenge } : validState ? { state } : {} });
      location.href = data.link;
      feedback.textContent = tr("Se l’app non si apre, installala e riprova: il collegamento vale due minuti.");
      if (!opensPanel) setTimeout(load, 4000);
    } catch (error) { feedback.className = "err-text"; feedback.textContent = tr(error.message); }
    finally { open.disabled = false; }
  } });
  if (opensPanel) return panel({ icon: "monitor", title: "App per iPhone" },
    h("p", {}, "Questo iPhone potrà aprire il pannello con il tuo account e i tuoi permessi."), open, feedback);
  const phone = device === "iphone" || device === "ipad";
  const root = h("div", { class: "stack panel-mcp mac-app" },
    panel({ icon: phone ? "phone" : "monitor", title: "App Cora", hint: phone ? "Agenti, quote e ragionamento dal vivo sul telefono." : "Agenti, quote e ragionamento dal vivo nella barra dei menu del Mac." },
      validState ? h("p", {}, text.asking) : h("p", {}, "Collega l’app al tuo account: vedrà gli agenti, le quote e il lavoro che vedi qui, in sola lettura."),
      appAccountNotice(validState),
      h("p", { class: "muted" }, "L’app non modifica impostazioni e non vede risorse private di altre persone. Puoi scollegare ogni dispositivo quando vuoi."),
      h("div", { class: "row" }, open, phone ? null : btn("Scarica l’app", { icon: "download", cls: "ghost", href: "https://github.com/digitaloracles/cora-app/releases/latest", target: "_blank" })),
      feedback),
    panel({ icon: "key", title: "Dispositivi collegati", hint: "Ogni dispositivo ha un accesso suo, valido 180 giorni.", actions: btn("Ricarica", { icon: "refresh", cls: "ghost", onclick: () => load() }) }, rows));
  const date = value => value && Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat(LOCALE, { dateStyle: "medium" }).format(new Date(value)) : "—";
  async function load() {
    try {
      const data = await api("/api/app/devices");
      if (!root.isConnected) return;
      rows.replaceChildren(...(data.devices.length ? data.devices.map(device => {
        let armed = false;
        const revoke = btn("Scollega", { icon: "unlink", cls: "ghost danger", onclick: async () => {
          if (!armed) { armed = true; revoke.textContent = tr("Conferma"); return; }
          revoke.disabled = true;
          try { await api(`/api/app/devices/${device.id}`, { method: "DELETE" }); await load(); }
          catch (error) { feedback.className = "err-text"; feedback.textContent = tr(error.message); revoke.disabled = false; }
        } });
        const expired = !(Date.parse(device.expiresAt) > Date.now());
        return h("article", { class: "mcp-token-row", "data-device-id": device.id },
          h("div", { class: "stack-sm" }, h("b", {}, raw(device.name)), h("div", { class: "row" }, tag(expired ? "Scaduto" : "Collegato", expired ? "err" : "ok"), tag(device.platform)),
            h("small", {}, raw(tr("Collegato il {date}", { date: date(device.createdAt) }))),
            h("small", {}, device.lastUsedAt ? raw(tr("Ultimo accesso: {date}", { date: fmtTime(device.lastUsedAt, true) })) : tr("Mai usato"))), revoke);
      }) : [h("p", { class: "muted" }, "Nessun dispositivo collegato. Premi «Apri nell’app» per collegare il primo.")]));
    } catch (error) { rows.replaceChildren(h("p", { class: "err-text", role: "alert" }, raw(tr(error.message)))); }
  }
  root.readyApp = Promise.resolve().then(load);
  return root;
}

function emailChannelPane(agent = null, onSections = null, isCurrent = null) {
  const endpoint = agent ? `/api/agents/${agent.id}/email` : "/api/mail/channel";
  const slot = h("div", { class: "stack email-channel", "aria-busy": "true" }, panel({ icon: "mail", title: agent ? "Ricezione e regole" : "E-mail" }, h("p", { role: "status", class: "muted" }, "Carico la posta…")));
  const select = (label, options, value, save) => {
    const input = h("select", { "aria-label": label }, options.map(([id, name]) => h("option", { value: id, selected: String(value) === id }, name)));
    input.addEventListener("change", () => save(input.value, input));
    return input;
  };
  async function load() {
    slot.setAttribute("aria-busy", "true");
    try {
      let data = await api(endpoint);
      if (!(isCurrent ? isCurrent() : slot.isConnected)) return;
      const rules = agent ? data.overrides : data.settings, effective = agent ? data.effective : data.settings;
      const feedback = h("p", { role: "status", class: "mail-feedback" });
      const controls = [];
      const save = async (patch, input) => {
        const before = agent ? data.overrides : data.settings;
        if (input) input.disabled = true;
        feedback.textContent = tr("Salvo…"); feedback.classList.remove("err-text");
        try {
          data = await api(endpoint, { method: "PUT", body: patch });
          feedback.textContent = tr("Regole email aggiornate");
          toast("Regole email aggiornate");
          if (agent) destination.textContent = tr("Resoconti: {channel}", { channel: data.destination?.name || tr("Scegli un canale") });
          return true;
        } catch (error) {
          feedback.textContent = tr(error.message); feedback.classList.add("err-text"); toast(error.message, true);
          if (input) {
            const key = Object.keys(patch)[0], previous = before[key];
            if (key === "folders") input.checked = before.folders.includes(input.value);
            else if (input.type === "checkbox") input.checked = Boolean(previous);
            else input.value = key === "senders" ? (previous || []).join(", ") : key === "track" ? previous == null && agent ? "inherit" : String(previous ?? true) : previous ?? (["mode", "replyMode"].includes(key) ? "inherit" : "");
          }
        }
        finally { if (input) input.disabled = false; }
      };
      if (!agent) {
        const enabled = h("input", { type: "checkbox", checked: rules.enabled, "aria-label": "Attiva canale E-mail" });
        enabled.addEventListener("change", () => save({ enabled: enabled.checked }, enabled));
        controls.push(setRow("Attiva canale E-mail", "Cora collega le caselle e recupera la posta automaticamente.", enabled));
      }
      const modes = [...(agent ? [["inherit", "Eredita regole generali"]] : []), ["manual", "Manuale"], ["notify", "Solo notifica"], ["auto", "Gestione automatica"]];
      const mode = select("Quando arriva un'email", modes, rules.mode || "inherit", (value, input) => save({ mode: value }, input));
      controls.push(setRow("Quando arriva un'email", "Manuale: controlla su richiesta. Notifica: avvisa nel canale. Automatico: legge e gestisce secondo le regole.", mode, { stack: true }));
      const channels = h("select", { "aria-label": "Canale dei resoconti email" }, h("option", { value: "" }, agent ? "Eredita destinazione generale" : "General, se accessibile"),
        data.channels.map((item) => h("option", { value: item.id, selected: rules.reportChannelId === item.id }, raw(`${item.name} · ${item.guildName || item.kind}`))));
      channels.value = rules.reportChannelId || "";
      channels.addEventListener("change", () => save({ reportChannelId: channels.value }, channels));
      const destination = h("p", { class: "muted" }, agent ? tr("Resoconti: {channel}", { channel: data.destination?.name || tr("Scegli un canale") }) : "Ogni agente scrive solo nei canali a cui può accedere.");
      controls.push(setRow("Canale dei resoconti email", "L'agente può cambiarlo se glielo chiede un utente autorizzato.", h("div", { class: "stack-sm" }, channels, destination), { stack: true }));
      const senders = h("input", { type: "text", value: (rules.senders || []).join(", "), placeholder: "persona@azienda.it, @azienda.it", "aria-label": "Mittenti da ascoltare", autocapitalize: "none", spellcheck: false });
      senders.addEventListener("change", () => save({ senders: senders.value }, senders));
      controls.push(setRow("Mittenti da ascoltare", agent ? "Vuoto: tutti quelli ammessi dalle regole generali. Puoi restringere con indirizzi o domini." : "Vuoto: tutti i mittenti. Spam, messaggi automatici e risposte a sé stesso non svegliano l'agente.", senders, { stack: true }));
      if (!agent) {
        const folders = [ ["inbox", "Posta in arrivo"], ["important", "Importanti"], ["transactional", "Transazionali"], ["notification", "Notifiche"] ].map(([id, label]) => {
          const input = h("input", { type: "checkbox", value: id, checked: rules.folders.includes(id) });
          return { id, input, node: h("label", { class: "email-folder" }, input, label) };
        });
        for (const item of folders) item.input.addEventListener("change", () => save({ folders: folders.filter((other) => other.input.checked).map((other) => other.id) }, item.input));
        controls.push(setRow("Cartelle da ascoltare", "Il recap include anche la posta che non avvia un'attività.", h("div", { class: "email-folders" }, folders.map((item) => item.node)), { stack: true }));
      }
      const replies = select("Risposte via email", [...(agent ? [["inherit", "Eredita regole generali"]] : []), ["draft", "Prepara una bozza"], ["auto", "Consenti risposta automatica"]], rules.replyMode || "inherit", (value, input) => save({ replyMode: value }, input));
      controls.push(setRow("Risposte via email", "La risposta automatica vale durante la gestione automatica e solo verso il mittente.", replies, { stack: true }));
      const instructions = h("textarea", { rows: 4, maxlength: 8000, "aria-label": agent ? "Regole aggiuntive dell'agente" : "Regole email generali", value: rules.instructions || "", placeholder: "Come deve gestire la corrispondenza" });
      instructions.addEventListener("change", () => save({ instructions: instructions.value }, instructions));
      controls.push(setRow(agent ? "Regole aggiuntive dell'agente" : "Regole email generali", agent ? "Si aggiungono alle istruzioni generali." : "Queste istruzioni valgono per tutti gli agenti.", instructions, { stack: true }));
      const track = select("Traccia aperture", [...(agent ? [["inherit", "Eredita regole generali"]] : []), ["true", "Attiva"], ["false", "Disattiva"]], agent && rules.track == null ? "inherit" : String(effective.track), (value, input) => save({ track: value === "inherit" ? null : value === "true" }, input));
      controls.push(setRow("Traccia aperture", "Il caricamento dell'immagine è un indizio di apertura, non una conferma di lettura.", track, { stack: true }));
      if (!data.canManage) for (const row of controls) for (const input of row.querySelectorAll("input,select,textarea")) input.disabled = true;
      const receiving = agent ? [controls[0], controls[1], controls[2], controls[4]] : controls;
      const content = [panel({ icon: "mail", title: agent ? "Ricezione e regole" : "E-mail", hint: agent ? "Le preferenze di questo agente, insieme alle regole dello spazio." : "Dall'arrivo della posta al resoconto nel canale scelto." }, setRows(...receiving), feedback)];
      if (agent) {
        const sender = h("select", { "aria-label": "Mittente delle email", disabled: !data.canManage }, h("option", { value: "" }, "La casella dell'agente"),
          (data.senders || []).map((item) => h("option", { value: item.id, selected: rules.senderId === item.id }, raw(item.email))));
        if (rules.senderId && !data.senders?.some((item) => item.id === rules.senderId)) sender.append(h("option", { value: rules.senderId, selected: true }, "Account da ricollegare"));
        sender.value = rules.senderId || "";
        sender.addEventListener("change", () => save({ senderId: sender.value }, sender));
        const sendingLocal = h("input", { type: "text", required: true, minlength: 3, maxlength: 32, pattern: "[a-z0-9][a-z0-9\\-]{1,30}[a-z0-9]", autocapitalize: "none", spellcheck: false, value: rules.resendSender?.local || agent.name.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 32), "aria-label": tr("Nome del mittente solo invio"), disabled: !data.canManage });
        const sendingDomain = h("select", { "aria-label": tr("Dominio del mittente solo invio"), disabled: !data.canManage || !data.resendDomains?.length }, (data.resendDomains || []).map((domain) => h("option", { value: domain.id, selected: rules.resendSender?.domainId === domain.id }, raw(domain.name))));
        const sendingSubmit = btn("Imposta mittente solo invio", { type: "submit", icon: "check", cls: "primary", disabled: !data.canManage || !data.resendDomains?.length });
        const sendingFeedback = h("p", { role: "status", class: "mail-feedback" });
        const sendingForm = h("form", { class: "stack-sm", onsubmit: async (event) => {
          event.preventDefault(); sendingFeedback.textContent = "";
          const saved = await save({ resendSender: { local: sendingLocal.value, domainId: sendingDomain.value } }, sendingSubmit);
          if (saved) await load(); else sendingFeedback.textContent = feedback.textContent;
        } }, field("Nome del mittente solo invio", sendingLocal), field("Dominio del mittente solo invio", sendingDomain),
          h("p", { class: "muted" }, "Invia tramite l'account Resend del dominio. La casella dell'agente resta invariata. Le risposte arrivano alla sua casella, se attiva; altrimenti non può riceverle."),
          !data.resendDomains?.length ? h("p", { class: "muted" }, "Verifica prima l'invio di un dominio in Impostazioni → Domini.") : null,
          sendingFeedback, h("div", { class: "row" }, sendingSubmit,
            rules.resendSender && data.canManage ? btn("Rimuovi mittente solo invio", { icon: "trash", cls: "ghost", onclick: async (event) => { const saved = await save({ resendSender: null }, event.currentTarget); if (saved) await load(); else sendingFeedback.textContent = feedback.textContent; } }) : null));
        content.push(panel({ icon: "send", title: "Mittente delle email", hint: "Usa la sua casella oppure un account esterno autorizzato." }, sender,
          h("details", { open: Boolean(rules.resendSender) }, h("summary", {}, "Mittente solo invio su Resend"), sendingForm),
          h("a", { href: "#/settings/domini", class: "muted" }, "Gestisci domini"),
          h("a", { href: "#/settings/connettori", class: "muted" }, "Gestisci connettori")));
        const signature = h("textarea", { rows: 3, maxlength: 1500, "aria-label": "Testo della firma", value: rules.signature || `${agent.name}\n${data.senders?.find((item) => item.id === rules.senderId)?.email || agent.mailbox?.email || ""}`, disabled: !data.canManage });
        signature.addEventListener("change", () => save({ signature: signature.value }, signature));
        const preview = h("div", { class: "email-signature-preview", role: "status" });
        const iconSrc = () => `${endpoint}/signature-icon?v=${encodeURIComponent(data.signatureIcon?.updatedAt || agent.avatarVersion || "")}`;
        const iconImage = h("img", { src: iconSrc(), alt: tr("Icona della firma"), width: 56, height: 56 });
        const iconFile = h("input", { type: "file", accept: "image/*", hidden: true });
        const iconNote = h("p", { class: "muted" }, data.signatureIcon?.custom ? "Icona propria, solo per la firma." : "Usa l'avatar dell'agente.");
        const iconReset = btn("Usa l'avatar dell'agente", { icon: "refresh", cls: "sm ghost", disabled: !data.canManage, onclick: async (event) => {
          event.currentTarget.disabled = true;
          if (await guard(api(`${endpoint}/signature-icon`, { method: "DELETE" }), "Firma con l'avatar dell'agente")) await load();
          else event.currentTarget.disabled = false;
        } });
        iconReset.hidden = !data.signatureIcon?.custom;
        const iconUpload = btn("Carica icona", { icon: "upgrade", cls: "sm", disabled: !data.canManage, onclick: () => iconFile.click() });
        iconFile.addEventListener("change", async () => {
          const chosen = iconFile.files[0];
          iconFile.value = "";
          if (!chosen) return;
          let image;
          try { image = await squarePng(chosen, 256); } catch { return toast(tr("Questa immagine non si apre"), true); }
          iconUpload.disabled = true;
          if (await guard(api(`${endpoint}/signature-icon`, { method: "PUT", body: { image } }), "Icona della firma salvata")) await load();
          else iconUpload.disabled = false;
        });
        content.push(panel({ icon: "edit", title: "Firma come immagine", hint: "Un'icona, il nome e i dettagli: la stessa firma nelle email HTML." },
          h("div", { class: "field" }, h("span", { class: "label" }, tr("Icona")),
            h("div", { class: "email-signature-icon" }, iconImage, h("div", { class: "stack-sm" }, iconNote, h("div", { class: "avatar-actions" }, iconUpload, iconReset)), iconFile)),
          field("Testo della firma", signature),
          btn("Mostra anteprima", { icon: "eye", cls: "ghost", onclick: async (event) => {
            const button = event.currentTarget; button.disabled = true;
            preview.replaceChildren(h("p", { class: "muted" }, "Preparo la firma…"));
            try {
              const response = await fetch(`${endpoint}/signature`, { credentials: "same-origin" });
              if (!response.ok) throw new Error("Non riesco a preparare la firma. Riprova.");
              const url = URL.createObjectURL(await response.blob());
              const image = h("img", { src: url, alt: tr("Anteprima della firma"), onload: (event) => { event.currentTarget.width = Math.round(event.currentTarget.naturalWidth / 2); URL.revokeObjectURL(url); } });
              preview.replaceChildren(image);
            } catch (error) { preview.replaceChildren(h("p", { class: "err-text", role: "alert" }, raw(tr(error.message)))); }
            finally { button.disabled = false; }
          } }), preview));
        content.push(emailRecap(agent, data));
      } else {
        content.push(panel({ icon: "users", title: "Caselle degli agenti", hint: "Le regole personali e il recap si trovano nella pagina Email di ogni agente." },
          h("div", { class: "email-agent-list" }, data.agents.map((item) => h("a", { class: "email-agent-row", href: `#/agent/${item.id}/email` }, raw(item.name), h("span", { class: "muted" }, tr("{received} ricevute · {sent} inviate", { received: item.received, sent: item.sent })), icon("chevron"))))));
      }
      if (agent && onSections) {
        onSections({ rules: content[0], sending: [content[1], panel({ icon: "sliders", title: "Risposte e aperture" }, setRows(controls[3], controls[5])), content[2]], recap: content[3] });
      } else if (!agent) slot.replaceChildren(emailSettingsTabs(controls, content[1], feedback));
      else slot.replaceChildren(...content);
      slot.setAttribute("aria-busy", "false");
    } catch (error) {
      slot.setAttribute("aria-busy", "false");
      const failure = () => panel({ icon: "alert", title: "Email non disponibile" }, h("p", { role: "alert" }, raw(tr(error.message))), btn("Riprova", { icon: "refresh", onclick: load }));
      if (onSections) onSections({ rules: failure(), sending: [failure()], recap: failure() });
      else slot.replaceChildren(failure());
    }
  }
  Promise.resolve().then(load);
  return slot;
}

function emailRecap(agent, initial) {
  let data = initial, filter = "all";
  const canManage = Boolean(initial.canManage);
  const body = h("div", { class: "stack" });
  const stateLabel = { pending: "In coda", ignored: "Solo ricevuta", notified: "Segnalata", working: "In gestione", processed: "Gestita", stopped: "Fermata", interrupted: "Da verificare", error: "Da verificare", sent: "Inviata", sending: "Invio in corso", uncertain: "Invio da verificare", draft: "Bozza", scheduled: "Programmata", dispatching: "Invio in corso", cancelled: "Invio annullato", failed: "Non inviata" };
  function draw() {
    const summary = data.summary, status = data.status;
    const modes = [["all", "Tutte"], ["received", "Ricevute"], ["sent", "Inviate"], ["draft", "Bozze"]];
    const picker = h("div", { class: "segmented", role: "group", "aria-label": "Filtra email" }, modes.map(([id, label]) => btn(label, { cls: filter === id ? "on" : "", onclick: () => { filter = id; draw(); } })));
    const messages = data.recent.filter((item) => filter === "all" || item.direction === filter || filter === "sent" && item.direction === "scheduled");
    const cancel = (item) => btn("Annulla invio", { icon: "close", cls: "sm ghost", onclick: async (event) => {
      const button = event.currentTarget; button.disabled = true;
      try { data = await api(`/api/agents/${agent.id}/email/scheduled/${item.id}`, { method: "DELETE" }); toast(tr("Invio programmato annullato")); draw(); }
      catch (error) { toast(error.message, true); button.disabled = false; }
    } });
    body.replaceChildren(h("div", { class: "email-totals" }, [[summary.received, "Ricevute"], [summary.sent, "Inviate"], [summary.draft, "Bozze"]].map(([value, label]) => h("div", {}, h("strong", {}, raw(value)), h("span", {}, label)))),
      h("div", { class: "row" }, picker, h("span", { class: "spacer" }), btn("Aggiorna posta", { icon: "refresh", cls: "sm ghost", onclick: async (event) => {
        const button = event.currentTarget; button.disabled = true;
        try { data = await api(`/api/agents/${agent.id}/email/refresh`, { method: "POST" }); draw(); }
        catch (error) { toast(error.message, true); button.disabled = false; }
      } })),
      status?.error ? h("p", { class: "err-text", role: "status" }, raw(tr(status.error))) : h("p", { class: "muted" }, status?.checkedAt ? tr("Ultimo controllo: {date}", { date: new Date(status.checkedAt).toLocaleString(LANG) }) : "Il primo controllo partirà automaticamente."),
      status?.partial ? h("p", { class: "muted" }, "Sono mostrate le email più recenti.") : "",
      h("div", { class: "email-ledger" }, messages.length ? messages.map((item) => h("article", { class: "email-ledger-row" },
        h("div", { class: "email-ledger-main" }, icon(item.direction === "received" ? "mail" : item.direction === "scheduled" ? "clock" : "send"), h("div", {}, h("strong", {}, raw(item.subject || tr("Senza oggetto"))), h("p", { class: "muted" }, raw(item.direction === "received" ? item.from : (item.to || []).join(", "))), item.provider === "resend" ? h("small", { class: "muted" }, tr("Mittente: {email} · Resend", { email: item.from })) : null, item.direction === "scheduled" && item.error ? h("small", { class: "err-text" }, raw(tr(item.error))) : null)),
        h("div", { class: "email-ledger-meta" }, tag(item.opened ? "Apertura rilevata" : stateLabel[item.status] || "Ricevuta", item.opened ? "ok" : ["error", "interrupted", "uncertain", "failed"].includes(item.status) ? "agent" : item.status === "scheduled" ? "on" : ""), h("time", { datetime: item.at }, raw(new Date(item.at).toLocaleString(LANG))),
          item.direction === "sent" && item.scheduledFor ? h("small", { class: "muted" }, "Partita all'orario programmato") : null,
          item.direction === "scheduled" && item.status === "scheduled" && canManage ? cancel(item) : null,
          item.direction === "sent" && !item.opened ? h("small", { class: "muted" }, item.tracked ? "Nessuna apertura rilevata" : "Tracking disattivato") : null))) : h("p", { class: "muted" }, "Nessuna email da mostrare.")));
  }
  draw();
  return panel({ icon: "mail", title: "Recap email", hint: "La posta ricevuta e inviata dall'agente, con lo stato di gestione e apertura." }, body);
}

function mailDomainChecks(domain, account) {
  const records = domain.records || [];
  const sending = records.filter((item) => ["DKIM", "SPF"].includes(item.record));
  const receiving = records.filter((item) => item.record === "Receiving");
  const sent = domain.capabilities?.sending === "enabled" && sending.some((item) => item.record === "DKIM") && sending.some((item) => item.record === "SPF") && sending.every((item) => item.status === "verified");
  const received = domain.capabilities?.receiving === "enabled" && receiving.length && receiving.every((item) => item.status === "verified");
  const checks = [
    [account?.ready, "Account Resend", "Collega e verifica l'account che gestisce il dominio."],
    [sent, sent ? "Invio verificato" : "Verifica invio", "Aggiungi i record DKIM e SPF nel DNS, poi verifica."],
    ...(domain.mode === "send-only" ? [] : [[received, received ? "Ricezione verificata" : "Verifica ricezione", "Aggiungi il record MX di ricezione nel DNS."]]),
    [domain.ready && (domain.mode === "send-only" || domain.relayReady), domain.mode === "send-only" ? "Pronto per inviare" : "Pronto per gli agenti", domain.mode === "send-only" ? "Completa la verifica di invio. La ricezione resta disattivata." : "Completa le verifiche per assegnare indirizzi su questo dominio."],
  ];
  let current = false;
  return h("ol", { class: "mail-checks" }, checks.map(([done, title, hint], index) => {
    const active = !done && !current;
    if (active) current = true;
    return h("li", { class: done ? "done" : active ? "current" : "" }, h("span", { class: "mail-step" }, done ? icon("check") : raw(String(index + 1))), h("div", {}, h("b", {}, title), !done ? h("p", {}, hint) : null));
  }));
}

function mailDomainsPane() {
  const slot = h("div", { class: "stack", "aria-busy": "true" }, panel({}, skeleton("rows", 3)));
  const current = () => slot.isConnected && route()[0] === "settings";
  const load = async () => {
    try {
      const data = await api("/api/mail/domains");
      if (!current()) return;
      slot.setAttribute("aria-busy", "false");
      if (!data.available) { slot.replaceChildren(panel({ icon: "mail", title: "Email non disponibile" }, h("p", {}, "Il servizio email non è ancora configurato per questo spazio."))); return; }
      const feedback = h("p", { class: "mail-feedback", role: "alert" });
      let busy = false;
      const act = async (button, fn) => {
        if (busy) return;
        busy = true; button.disabled = true;
        feedback.textContent = "";
        try { await fn(); if (current()) await load(); }
        catch (error) { button.before(feedback); feedback.textContent = tr(error.message); button.disabled = false; feedback.scrollIntoView({ block: "center", behavior: "smooth" }); }
        finally { busy = false; }
      };
      const accountForm = (account = null) => {
        const name = h("input", { type: "text", required: true, maxlength: 80, value: account?.name || "", placeholder: "Per esempio: Azienda" });
        const key = h("input", { type: "password", required: true, autocomplete: "new-password", "aria-label": tr("API key Resend"), placeholder: "re_…", maxlength: 1024 });
        const submit = btn(account ? "Salva nuova chiave" : "Collega account", { icon: "link", cls: "primary", type: "submit" });
        return h("form", { class: "mail-account-form stack", onsubmit: (event) => { event.preventDefault(); act(submit, async () => { await api(account ? `/api/mail/accounts/${account.id}` : "/api/mail/accounts", { method: account ? "PUT" : "POST", body: { name: name.value, key: key.value } }); key.value = ""; }); } },
          field("Nome account", name), field("API key Resend", pasteField(key, { confirm: submit })), h("p", { class: "muted" }, "Usa una chiave con accesso completo: Cora verifica domini e ricezione. La chiave non viene mostrata agli agenti."),
          h("div", { class: "row" }, btn("Apri Resend", { href: "https://resend.com/api-keys", target: "_blank", icon: "external", cls: "ghost" }), h("span", { class: "spacer" }), submit));
      };
      const accountRow = (account) => account ? h("article", { class: "mail-account" },
        h("header", {}, h("div", { class: "grow" }, h("h3", {}, raw(account.name)), h("p", { class: "muted" }, "Account Resend", account.keyHint ? raw(` · ${account.keyHint}`) : null)), tag(account.ready ? "Collegato" : account.error ? "Collegamento da verificare" : "Da verificare", account.ready ? "ok" : account.error ? "err" : "agent"),
          data.canManage ? btn("Verifica account", { icon: "refresh", cls: "sm ghost", onclick: (event) => act(event.currentTarget, () => api(`/api/mail/accounts/${account.id}/check`, { method: "POST" })) }) : null),
        account.error ? h("p", { class: "err-text" }, raw(tr(account.error))) : null,
        data.canManage ? h("details", {}, h("summary", {}, "Sostituisci chiave"), accountForm(account)) : null) : null;
      const modePicker = (value) => h("select", { "aria-label": tr("Uso del dominio") },
        h("option", { value: "send-receive", selected: value !== "send-only" }, "Invio e ricezione"),
        h("option", { value: "send-only", selected: value === "send-only" }, "Solo invio"));
      const domainControls = (domain) => {
        const mode = modePicker(domain.mode);
        if (domain.name === data.defaultDomain) return h("p", { class: "muted" }, "Il dominio predefinito di Cora deve restare disponibile per invio e ricezione.");
        mode.addEventListener("change", () => act(mode, async () => {
          try { await api(`/api/mail/domains/${domain.id}`, { method: "PUT", body: { mode: mode.value } }); }
          catch (error) { mode.value = domain.mode || "send-receive"; throw error; }
        }));
        const remove = armedButton("Rimuovi da Cora", "Conferma rimozione", { cls: "ghost", onconfirm: () => act(remove, () => api(`/api/mail/domains/${domain.id}`, { method: "DELETE" })) });
        return h("div", { class: "stack" }, field("Uso del dominio", mode),
          h("p", { class: "muted" }, "Solo invio disattiva la ricezione su Resend. Dopo la verifica, assegna il mittente in Email → Invio e firma dell’agente. Non serve il record MX di ricezione."),
          h("div", { class: "row" }, remove), h("p", { class: "muted" }, "La rimozione scollega il dominio da Cora. Il dominio su Resend, l'account e i record DNS restano. Gli indirizzi e i mittenti assegnati sono protetti."));
      };
      const domainCards = data.domains.map((domain) => panel({ cls: "mail-domain-card", icon: "globe", title: raw(domain.name), hint: raw(domain.legacy ? domain.accountName : `Resend · ${domain.accountName}${domain.mode === "send-only" ? ` · ${tr("Solo invio")}` : ""}`), actions: tag(domain.ready ? "Pronto" : "Da completare", domain.ready ? "ok" : "agent") },
        domain.legacy ? h("p", { class: "muted" }, "Dominio di Cora, già disponibile per gli agenti.") : h("div", { class: "stack" },
          accountRow(data.accounts.find((account) => account.id === domain.accountId)),
          data.canManage ? domainControls(domain) : h("p", { class: "muted" }, domain.mode === "send-only" ? "Solo invio" : "Invio e ricezione"),
          mailDomainChecks(domain, data.accounts.find((account) => account.id === domain.accountId)),
          domain.error ? h("p", { class: "err-text", role: "alert" }, raw(tr(domain.error))) : null,
          domain.records?.length ? h("details", { class: "mail-dns", open: !domain.ready }, h("summary", {}, "Record DNS da configurare"), h("p", { class: "muted" }, "Copia questi valori nel pannello DNS del dominio. La verifica può richiedere la propagazione dei record."),
            h("div", { class: "mail-records" }, domain.records.filter((record) => domain.mode !== "send-only" || record.record !== "Receiving").map((record) => h("article", { class: "mail-record" }, h("header", {}, h("b", {}, raw(`${record.record === "Receiving" ? tr("Ricezione") : record.record} · ${record.type}`)), tag(record.status === "verified" ? "Verificato" : "Da verificare", record.status === "verified" ? "ok" : "agent")),
              h("dl", {}, h("dt", {}, "Nome"), h("dd", {}, h("code", {}, raw(record.name || "@")), emailCopy(record.name || "@", "Copia")), h("dt", {}, "Valore"), h("dd", {}, h("code", {}, raw(record.value)), emailCopy(record.value, "Copia")), record.priority !== undefined ? [h("dt", {}, "Priorità"), h("dd", {}, raw(String(record.priority)))] : null))))) : null,
          data.canManage ? h("div", { class: "row" }, btn("Verifica DNS", { icon: "check", cls: "primary", onclick: (event) => act(event.currentTarget, () => api(`/api/mail/domains/${domain.id}/verify`, { method: "POST" })) }), btn("Aggiorna", { icon: "refresh", cls: "ghost", onclick: (event) => act(event.currentTarget, () => api(`/api/mail/domains/${domain.id}/check`, { method: "POST" })) })) : null)));
      for (const [index, card] of domainCards.entries()) card.dataset.settingsUnconfigured = String(!data.domains[index].ready);
      let addDomain = null;
      if (data.canManage) {
        const name = h("input", { type: "text", required: true, placeholder: "posta.azienda.it", maxlength: 253, autocapitalize: "none", spellcheck: false });
        const mode = modePicker("send-receive");
        let selectingAccount = false, pendingAccount = "";
        const readyAccounts = data.accounts.filter((item) => item.ready);
        const account = h("select", { required: true, "aria-label": tr("Account Resend") }, readyAccounts.map((item) => h("option", { value: item.id }, raw(item.name))), h("option", { value: "new" }, "Collega un nuovo account"));
        const accountName = h("input", { type: "text", maxlength: 80, placeholder: "Per esempio: Azienda" });
        const key = h("input", { type: "password", autocomplete: "new-password", "aria-label": tr("API key Resend"), placeholder: "re_…", maxlength: 1024 });
        const submit = btn("Collega dominio", { icon: "plus", cls: "primary", type: "submit" });
        const newAccount = h("div", { class: "stack mail-domain-new-account" }, field("Nome account", accountName), field("API key Resend", pasteField(key)),
          h("p", { class: "muted" }, "Usa una chiave con accesso completo: Cora verifica domini e ricezione."),
          btn("Apri Resend", { href: "https://resend.com/api-keys", target: "_blank", icon: "external", cls: "ghost" }));
        const syncAccount = () => { const fresh = account.value === "new"; newAccount.hidden = !fresh; account.disabled = accountName.disabled = key.disabled = !selectingAccount; accountName.required = key.required = fresh; submit.disabled = fresh && !key.value.trim(); };
        account.addEventListener("change", syncAccount); key.addEventListener("input", syncAccount); syncAccount();
        const next = btn("Continua", { icon: "next", cls: "primary", onclick: () => {
          if (!name.reportValidity()) return;
          selectingAccount = true; syncAccount(); next.hidden = true; accountStep.hidden = false;
          if (!accountName.value) accountName.value = name.value.trim();
          account.focus();
        } });
        const accountStep = h("div", { class: "stack mail-domain-account-step", hidden: true },
          h("span", { class: "label" }, "2 · Account Resend"), field("Account Resend", account), newAccount,
          data.accounts.filter((item) => !item.ready).map((item) => accountRow(item)),
          h("p", { class: "mail-domain-note" }, icon("info"), "Per invio e ricezione, usa un sottodominio dedicato se la posta arriva già altrove: cambiare i record MX cambia dove arrivano le email."), submit);
        addDomain = panel({ icon: "plus", title: "Aggiungi dominio", hint: "Prima il dominio, poi il suo account Resend." }, h("form", { class: "stack", onsubmit: (event) => {
          event.preventDefault();
          if (accountStep.hidden) { next.click(); return; }
          act(submit, async () => {
            const requestedDomain = name.value;
            let accountId = account.value;
            if (accountId === "new") {
              const created = await api("/api/mail/accounts", { method: "POST", body: { name: accountName.value, key: key.value } });
              key.value = "";
              account.prepend(h("option", { value: created.id }, raw(created.name))); account.value = accountId = created.id; syncAccount(); submit.disabled = true;
              if (!created.ready) { pendingAccount = created.id; accountStep.insertBefore(accountRow(created), submit); throw new Error(created.error || tr("Verifica prima il collegamento dell'account Resend.")); }
            }
            if (pendingAccount && accountId === pendingAccount) {
              const checked = await api(`/api/mail/accounts/${pendingAccount}/check`, { method: "POST" });
              if (!checked.ready) throw new Error(checked.error || tr("Verifica prima il collegamento dell'account Resend."));
              pendingAccount = "";
            }
            await api("/api/mail/domains", { method: "POST", body: { name: requestedDomain, accountId, mode: mode.value } });
          });
        } }, h("span", { class: "label" }, "1 · Dominio"), field("Dominio", name), field("Uso del dominio", mode), h("p", { class: "muted" }, "Solo invio mantiene la ricezione presso il tuo provider attuale. Non cambiare i suoi record MX."), next, accountStep));
        addDomain.dataset.settingsUnconfigured = String(!domainCards.length);
      }
      slot.replaceChildren(feedback, ...domainCards, ...(addDomain ? [addDomain] : []));
    } catch (error) {
      if (current()) { slot.setAttribute("aria-busy", "false"); slot.replaceChildren(panel({ icon: "alert", title: "Domini non disponibili" }, h("p", { role: "alert" }, raw(tr(error.message))), btn("Riprova", { icon: "refresh", onclick: load }))); }
    }
  };
  load();
  return h("div", { class: "stack" },
    h("div", { class: "stack-sm" }, h("div", { class: "panel-title" }, h("h2", {}, "Domini")), h("p", { class: "lead muted" }, "Gli indirizzi degli agenti, sui tuoi domini. Collega gli account Resend e verifica invio e ricezione.")), slot);
}

function renderNew() {
  shell([pageHead("Nuovo agente", "Dagli un nome e un carattere."), agentForm({ enabled: true, tools: true })], { title: "Nuovo agente", back: "#/agenti" });
}

function agentChatWidget(agent) {
  const title = tr("Chat con {name}", { name: agent.name });
  const current = app.querySelector(".agent-chat-widget");
  if (current?.dataset.agentId === agent.id && current.querySelector("summary").textContent === title) return current;

  const launcher = h("summary", { class: "btn primary" }, icon("chat"), h("span", {}, raw(title)));
  const slot = h("div", { class: "agent-chat-body" }, skeleton("chat"));
  const close = () => { widget.open = false; launcher.focus({ preventScroll: true }); };
  const widget = h("details", { class: "agent-chat-widget", "data-agent-id": agent.id,
    onkeydown: (event) => {
      if (event.key === "Escape" && widget.open) { event.preventDefault(); close(); }
    } }, launcher,
    h("section", { class: "agent-chat-window", "aria-label": title },
      h("header", {}, h("strong", {}, raw(title)), h("span", { class: "agent-chat-tools" },
        btn("", { icon: "maximize", title: "Apri la chat grande", cls: "sm ghost", href: `#/agent/${agent.id}/chat` }),
        btn("", { icon: "close", title: "Chiudi", cls: "sm ghost", onclick: close }))),
      slot));
  let loading = false;
  widget.addEventListener("toggle", async () => {
    if (!widget.open || loading || slot.querySelector(".chat-compose")) return;
    loading = true;
    try {
      const isCurrent = () => widget.isConnected && route()[1] === agent.id;
      const chat = await chatPanel(`web-${agent.id}`, {
        placeholder: tr("Scrivi a {name}…", { name: agent.name }), isCurrent,
        connectLive: (listener) => { widget.onLiveEntry = listener; },
      });
      if (chat && isCurrent()) slot.replaceChildren(chat);
    } finally { loading = false; }
  });
  return widget;
}

async function renderAgent() {
  const [, legacyAgent, legacyTab, legacyChat] = route();
  if (legacyTab === "chat" && legacyChat === "cifrata") history.replaceState(null, "", `#/agent/${legacyAgent}/chat`);
  S.live = null;
  // A chat may glue the sentence's full stop or bracket to a link Cora sent: it is not part of the address.
  const [, id, asked = "impostazioni", askedSub] = route().map((part) => part.replace(/[.,;:!)\]]+$/, ""));
  const glued = /[.,;:!)\]]$/.test(location.hash);
  // Links already sent by Cora name a settings section as if it were a tab: open that section.
  const section = ["ascolto", "autorizzazioni"].includes(asked) ? asked : "";
  const requested = section ? "impostazioni" : asked, sub = section || askedSub;
  const tab = requested === "profilo" ? "impostazioni" : requested;
  const canonical = requested === "profilo" || section ? `#/agent/${id}/${tab}${sub ? "/" + sub : ""}` : glued ? location.hash.replace(/[.,;:!)\]]+$/, "") : "";
  if (canonical) history.replaceState(null, "", canonical);
  const view = location.hash;
  const agent = S.data.agents.find((item) => item.id === id);
  if (!agent) {
    shell(panel({ icon: "alert", title: "Agente non trovato" }, btn("Torna agli agenti", { icon: "back", href: "#/agenti" })), { title: "Agente", back: "#/agenti" });
    return;
  }
  const routines = S.data.routines.filter((routine) => routine.agentId === agent.id);
  const slot = h("div", { class: tab === "chat" ? "chat-slot" : "stack" }, tab === "chat" ? skeleton("chat") : panel({}, skeleton()));
  const toggle = btn(agent.enabled ? "In onda" : "Muto", { icon: "power", cls: `sm toggle${agent.enabled ? " on" : ""}`, title: agent.enabled ? "Spegni" : "Accendi", onclick: async () => {
    if (await guard(api(`/api/agents/${agent.id}`, { method: "PUT", body: { enabled: !agent.enabled } }), agent.enabled ? `${agent.name} è muto` : `${agent.name} è in onda`)) {
      await loadState();
      renderAgent();
    }
  } });
  const compact = tab === "chat";
  const workspaceTab = ["email", "memoria", "impostazioni", "cervello", "routine", "skill", "embed"].includes(tab);
  shell([
    h("section", { class: `hero${compact ? " compact" : ""}`, vars: { "--ring": agent.color || "#f2a93b" } },
      avatar(agent, compact ? "" : "lg"),
      h("div", { class: "hero-text" },
        h("h1", {}, raw(agent.name)),
        h("div", { class: "badges" },
          badge(h("span", { class: "hero-model", title: modelLabel(agent.model, { short: true }) }, raw(modelLabel(agent.model, { short: true }))), "", "chip"),
          compact ? null : badge(agent.box?.running ? "Desktop acceso" : "Desktop spento", agent.box?.running ? "on" : "", "monitor"),
          compact || !agent.box?.outdated || !agent.box?.exists ? null : badge("Da aggiornare", "warn", "upgrade"),
          agent.sealed ? badge("Sigillato", "", "lock") : null,
          compact ? null : platformBadges(agent)),
        !compact && agent.mailbox?.status === "ready" ? h("a", { class: "agent-email", href: `#/agent/${agent.id}/email` }, icon("mail"), raw(agent.mailbox.email)) : null),
      toggle),
    h("nav", { class: "tabs" }, TABS.map(([key, label, name]) => {
      const count = key === "memoria" ? agent.memoryCount : key === "routine" ? routines.length : key === "skill" ? agent.skillCount : null;
      return h("a", { href: `#/agent/${agent.id}/${key}`, class: key === tab ? "active" : "" }, icon(name), h("span", {}, label), count ? h("i", { class: "count" }, count) : null);
    })),
    slot, compact ? null : agentChatWidget(agent),
  ], { title: agent.name, back: workspaceTab && sub ? `#/agent/${agent.id}/${tab}` : sub ? `#/agent/${agent.id}/ragionamento` : "#/agenti", mode: compact ? "chat" : workspaceTab ? "email" : "" });
  document.querySelector(".tabs a.active")?.scrollIntoView({ block: "nearest", inline: "center" });
  const isCurrent = () => slot.isConnected && (workspaceTab ? location.hash.startsWith(`#/agent/${agent.id}/${tab}`) : location.hash === view);
  let body;
  if (tab === "memoria") body = await memoryTab(agent);
  else if (tab === "routine") body = await routineTab(agent, routines);
  else if (tab === "skill") body = await skillsTab(agent);
  else if (tab === "desktop") body = await desktopTab(agent);
  else if (tab === "attivita") body = activityTab(agent);
  else if (tab === "chat") body = await chatPanel(`web-${agent.id}`, { placeholder: tr("Scrivi a {name}…", { name: agent.name }), hint: agent.enabled ? null : "È muto: accendilo per parlarci.", isCurrent });
  else if (tab === "ragionamento") body = sub ? await traceDetail(agent, sub, isCurrent) : await tracesTab(agent, isCurrent);
  else if (tab === "cervello") body = brainTab(agent);
  else if (tab === "email") body = await agentEmailTab(agent, isCurrent);
  else if (tab === "embed") body = await embedTab(agent, isCurrent);
  else {
    const knowledge = await guard(api(`/api/agents/${agent.id}/knowledge`));
    body = agentForm(agent, { only: "profile", knowledge });
  }
  if (isCurrent()) slot.replaceChildren(...[body].flat().filter(Boolean));
}

/* ---------- embed agent (NOT-117) ---------- */
function embedSnippet(agent, path, mode = "inline") {
  if (mode === "floating") return `<script src="${location.origin}${path}/widget.js" async></script>`;
  return `<iframe src="${location.origin}${path}" title="${tr("Chat con {name}", { name: agent.name }).replace(/"/g, "&quot;")}" width="380" height="600" style="border:0;border-radius:16px;max-width:100%" loading="lazy"></iframe>`;
}

async function embedTab(agent, isCurrent) {
  const url = `/api/agents/${agent.id}/embed`;
  let data = await guard(api(url));
  if (!data) return panel({ icon: "alert", title: "Embed non disponibile" }, btn("Riprova", { icon: "refresh", onclick: renderAgent }));
  if (data.encryptionRequired) return panel({ icon: "lock", title: "Embed non disponibile", hint: "Lo spazio è cifrato: le conversazioni dei visitatori non possono restare in chiaro." });
  const root = h("div", { class: "embed-tab" });
  const copy = (text) => navigator.clipboard?.writeText(text).then(() => toast("Copiato"), () => toast("Non riesco a copiare: selezionalo a mano", true));
  let rows = {};
  // Every field saves as it changes, like Settings: the row says «salvato», a refusal comes back as a toast.
  const put = async (body, key, { redraw = false, quiet = false } = {}) => {
    try {
      data = await api(url, { method: "PUT", body });
    } catch (error) {
      if (!quiet) toast(tr(error.message), true);
      return false;
    }
    if (redraw) draw(); else railHints();
    flashSaved(rows[key]);
    return true;
  };
  const ASK = [["name", "Nome"], ["email", "Email"], ["phone", "Cellulare"]];
  const unlimited = (value) => value ? String(value) : tr("senza limite");
  const messages = (count) => count === 1 ? tr("1 messaggio") : tr("{count} messaggi", { count });
  const today = () => tr("Ultime 24 ore: {visitors}, {messages}.", { visitors: data.visitorsToday === 1 ? tr("1 visitatore") : tr("{count} visitatori", { count: data.visitorsToday }), messages: messages(data.messagesToday) });
  // What each section of the rail says under its name: it follows every save.
  const hints = () => ({
    chat: data.enabled ? tr("Attiva · {mode}", { mode: tr(data.mode === "floating" ? "Flottante" : "Sempre aperta") }) : tr("Spenta"),
    siti: data.domains.length === 1 ? tr("1 sito ammesso") : data.domains.length ? tr("{count} siti ammessi", { count: data.domains.length }) : tr("Qualsiasi sito"),
    visitatore: ASK.some(([key]) => data.ask[key] !== "off") ? ASK.filter(([key]) => data.ask[key] !== "off").map(([, label]) => tr(label)).join(", ") : tr("Non chiede niente"),
    limiti: tr("{perVisitor} a visitatore · {perAgent} all'agente", { perVisitor: unlimited(data.limits.perVisitorDay), perAgent: unlimited(data.limits.perAgentDay) }),
    aspetto: tr("Come la vedono i visitatori"),
    conversazioni: today(),
  });
  const railHints = () => { for (const [id, text] of Object.entries(hints())) { const small = root.querySelector(`#section-tab-${id} .rail-name small`); if (small) small.textContent = text; } };
  // Text saves a moment after the last keystroke, and at once when the field is left.
  const autosave = (control, key, body, { delay = 700, after = () => {}, ready = () => true } = {}) => {
    // While typing a half-written value is not an error: only leaving the field reports a refusal.
    let timer = 0, sent = control.value;
    const flush = async (typing = false) => {
      clearTimeout(timer);
      const value = control.value;
      if (value === sent || (typing && !ready(value))) return;
      if (await put(body(value), key, { quiet: typing })) { sent = value; after(); }
    };
    control.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => flush(true), delay); });
    control.addEventListener("change", () => flush(false));
    return control;
  };
  const draw = () => {
    if (!isCurrent()) return;
    rows = {};
    const row = (key, ...args) => (rows[key] = setRow(...args));
    const link = `${location.origin}${data.path}`;
    const snippet = embedSnippet(agent, data.path, data.mode);
    const modes = h("div", { class: "segmented embed-mode", role: "radiogroup", "aria-label": tr("Come compare") }, [["inline", "Sempre aperta"], ["floating", "Flottante"]].map(([mode, text]) => h("button", {
      type: "button", role: "radio", class: data.mode === mode ? "on" : "", "aria-checked": String(data.mode === mode),
      onclick: () => data.mode !== mode && put({ mode }, "mode", { redraw: true }) }, tr(text))));
    const enabled = switchInput("embed-enabled", "", data.enabled);
    enabled.querySelector("input").addEventListener("change", async (event) => {
      if (!(await put({ enabled: event.target.checked }, "enabled", { redraw: true }))) event.target.checked = data.enabled;
    });
    const code = h("textarea", { class: "embed-code", readonly: true, rows: 4, spellcheck: "false", "aria-label": tr("Codice da incollare"), onfocus: (event) => event.target.select() });
    code.value = snippet;
    const domains = h("textarea", { rows: 4, placeholder: "esempio.it\n*.esempio.it", spellcheck: "false", "aria-label": tr("Siti ammessi") });
    domains.value = data.domains.join("\n");
    autosave(domains, "domains", (value) => ({ domains: value.split(/[\s,]+/).filter(Boolean) }), {
      ready: (value) => value.split(/[\s,]+/).filter(Boolean).every((host) => /^(https?:\/\/)?((\*\.)?([a-z0-9-]+\.)+[a-z]{2,}|localhost)(:\d+)?\/?$/i.test(host)),
      after: () => { if (document.activeElement !== domains) domains.value = data.domains.join("\n"); } });
    const brief = h("textarea", { rows: 10, maxlength: 6000, placeholder: tr("Chi siamo, cosa offriamo, orari, prezzi, come contattarci, che tono usare."), "aria-label": tr("Cosa sa per i visitatori") });
    brief.value = data.brief;
    autosave(brief, "brief", (value) => ({ brief: value }));
    const privacy = h("input", { type: "url", inputmode: "url", placeholder: "https://esempio.it/privacy", spellcheck: "false", autocomplete: "off", value: data.privacyUrl || "", "aria-label": tr("Informativa privacy") });
    autosave(privacy, "privacy", (value) => ({ privacyUrl: value.trim() }), { delay: 1200, ready: (value) => !value.trim() || /^https?:\/\/[^\s/]+\.[^\s/]+/i.test(value.trim()) });
    const rotate = btn("Rigenera il link", { icon: "refresh", cls: "sm ghost", onclick: async () => {
      if (!confirm(tr("Il codice già incollato nei siti smetterà di funzionare. Rigenerare il link?"))) return;
      const next = await guard(api(`${url}/token`, { method: "POST" }), "Nuovo link pronto");
      if (next) { data = next; draw(); }
    } });
    let theme = { ...data.theme };
    const preview = data.enabled ? h("iframe", { src: data.path, title: tr("Chat con {name}", { name: agent.name }), loading: "lazy" }) : null;
    const paint = () => preview?.contentWindow?.postMessage({ type: "cora-embed-theme", theme }, location.origin);
    preview?.addEventListener("load", paint);
    const COLORS = [["accent", "Accento", "Pulsante e messaggi del visitatore"], ["background", "Sfondo", "Dietro la conversazione"], ["card", "Fumetti", "Messaggi dell'agente e campo di scrittura"], ["text", "Testo", "Scritte e titoli"]];
    const pickers = Object.fromEntries(COLORS.map(([key, label]) => [key, h("input", { type: "color", value: theme[key], "aria-label": tr(label) })]));
    let themeTimer = 0;
    const saveTheme = (delay) => { clearTimeout(themeTimer); themeTimer = setTimeout(() => put({ theme }, "theme"), delay); };
    const setTheme = (next, delay = 500) => { theme = { ...theme, ...next }; for (const [key, input] of Object.entries(pickers)) input.value = theme[key]; paint(); saveTheme(delay); };
    for (const [key, input] of Object.entries(pickers)) {
      input.addEventListener("input", () => setTheme({ [key]: input.value }));
      input.addEventListener("change", () => setTheme({ [key]: input.value }, 0));
    }
    const agentAccent = /^#[0-9a-f]{6}$/i.test(agent.color || "") ? agent.color.toLowerCase() : "#264cd6";
    const PRESETS = [
      ["Chiaro", { accent: "#264cd6", background: "#f5f3ec", card: "#ffffff", text: "#0f1a3d" }],
      ["Scuro", { accent: "#7c9bff", background: "#0f1420", card: "#1b2232", text: "#eef1f8" }],
      ["Colore dell'agente", { accent: agentAccent, background: "#f5f3ec", card: "#ffffff", text: "#0f1a3d" }],
    ];
    const MODES = [["off", "Non chiedere"], ["optional", "Facoltativo"], ["required", "Obbligatorio"]];
    const askControl = (key, label) => h("div", { class: "segmented embed-ask", role: "radiogroup", "aria-label": tr(label) }, MODES.map(([mode, text]) => h("button", {
      type: "button", role: "radio", class: data.ask[key] === mode ? "on" : "", "aria-checked": String(data.ask[key] === mode),
      onclick: () => data.ask[key] !== mode && put({ ask: { [key]: mode } }, `ask-${key}`, { redraw: true }) }, tr(text))));
    const asked = ASK.filter(([key]) => data.ask[key] !== "off");
    const askHint = !asked.length ? "Oggi la chat non chiede niente: il visitatore scrive subito ed è anonimo."
      : ASK.some(([key]) => data.ask[key] === "required") ? "Prima del primo messaggio il visitatore compila il modulo: senza i dati obbligatori non può scrivere."
        : "Prima del primo messaggio il visitatore vede il modulo e può saltarlo.";
    const LIMITS = [["perVisitorDay", "Messaggi al giorno per visitatore", "Quanti messaggi può mandare ogni visitatore in 24 ore. 0: nessun limite."], ["perAgentDay", "Messaggi al giorno per l'agente", "Quanti messaggi riceve l'agente in 24 ore da tutti i visitatori insieme. 0: nessun limite."]];
    const limitInput = (key, label) => {
      const input = h("input", { type: "number", class: "num embed-limit", min: "0", max: "100000", step: "1", inputmode: "numeric", value: String(data.limits[key]), "aria-label": tr(label) });
      // An empty box is not a number: leaving it puts back the saved limit instead of sending it.
      input.addEventListener("change", (event) => { if (input.value.trim() === "") { event.stopImmediatePropagation(); input.value = String(data.limits[key]); } });
      autosave(input, `limit-${key}`, (value) => ({ limits: { [key]: Number(value) } }), {
        ready: (value) => /^\d+$/.test(value.trim()),
        after: () => { if (document.activeElement !== input) input.value = String(data.limits[key]); } });
      return input;
    };
    const who = (item) => [item.name, item.email, item.phone].filter(Boolean);
    const list = h("div", { class: "embed-convos" });
    const openConversation = async (row, item) => {
      const visitorName = item.name || tr("Visitatore");
      if (row.nextElementSibling?.classList.contains("embed-log")) { row.nextElementSibling.remove(); row.setAttribute("aria-expanded", "false"); return; }
      const log = await guard(api(`${url}/conversations/${item.visitor}`));
      if (!log) return;
      row.setAttribute("aria-expanded", "true");
      row.after(h("div", { class: "embed-log" }, log.messages.map((message) => h("div", { class: `embed-line ${message.role}` },
        h("small", {}, message.role === "visitor" ? visitorName : message.role === "agent" ? agent.name : "Errore", " · ", raw(fmtTime(message.at, true))),
        message.role === "error" ? h("p", {}, "L'agente non è riuscito a rispondere.") : h("p", {}, raw(message.content))))));
    };
    list.append(...(data.conversations.length ? data.conversations.map((item) => {
      const row = h("button", { type: "button", class: "embed-convo", "aria-expanded": "false" },
        who(item).length ? h("span", { class: "embed-who" }, who(item).map((value) => h("span", {}, raw(value)))) : null,
        h("span", { class: "embed-opener" }, raw(item.opener || "…")),
        h("small", {}, raw(fmtTime(item.last, true)), " · ", messages(item.count),
          item.consentAt ? [" · ", tr("consenso privacy {when}", { when: fmtTime(item.consentAt, true) })] : null));
      row.addEventListener("click", () => openConversation(row, item));
      return row;
    }) : [h("p", { class: "muted" }, "Nessun visitatore ha ancora scritto.")]));
    root.replaceChildren(sectionWorkspace({ title: "Embed", base: `#/agent/${agent.id}/embed`, current: route()[3], entries: [
      ["chat", "Chat pubblica", "code", hints().chat, [
        panel({ icon: "code", title: "Chat pubblica", hint: tr("La chat di {name} dentro qualsiasi sito: copia il codice e incollalo nella pagina.", { name: agent.name }) },
          setRows(
            row("enabled", "Chat pubblica attiva", agent.enabled === false ? "L'agente è muto: i visitatori vedono la chat ma non possono scrivere." : data.enabled ? "Chi apre il codice o il link parla con l'agente." : "Spenta: il codice e il link non aprono niente.", enabled),
            row("mode", "Come compare", data.mode === "floating" ? "Un bottone in basso a destra apre e chiude la chat, su ogni pagina dove incolli il codice. Sul telefono si apre a tutto schermo." : "La chat resta aperta dentro la pagina, nel punto dove incolli il codice.", modes),
            setRow("Codice da incollare", data.mode === "floating" ? "Una riga: incollala nell'HTML del sito, prima di </body>." : "Un iframe: incollalo nell'HTML della pagina, dove vuoi che compaia la chat.", h("div", { class: "embed-snippet" }, code, btn("Copia codice", { icon: "copy", cls: "sm", onclick: () => copy(snippet) })), { stack: true }),
            setRow("Link diretto", "La stessa chat a pagina intera.", h("div", { class: "embed-row" }, codeLine(link), btn("Apri", { icon: "external", cls: "sm ghost", href: link, target: "_blank" })), { stack: true }),
            setRow("Nuovo link", "Il codice già incollato smette di funzionare.", rotate)))]],
      ["siti", "Siti e risposte", "globe", hints().siti, [
        panel({ icon: "globe", title: "Siti e risposte", hint: "Dove può comparire la chat e cosa l'agente sa dire ai visitatori. Si salva mentre scrivi." },
          setRows(
            row("domains", "Siti ammessi", "Uno per riga. Vuoto: qualsiasi sito può mostrare la chat.", domains, { stack: true }),
            row("brief", "Cosa sa per i visitatori", "Con i visitatori l'agente usa il suo carattere e questo testo, nient'altro: niente strumenti, memorie, Brain, file o altre chat.", brief, { stack: true })))]],
      ["visitatore", "Dati e privacy", "user", hints().visitatore, [
        panel({ icon: "user", title: "Dati del visitatore", hint: "Cosa chiedere a chi apre la chat, prima del primo messaggio. Li trovi nelle conversazioni." },
          setRows(...ASK.map(([key, label]) => row(`ask-${key}`, label, null, askControl(key, label)))),
          h("p", { class: "muted embed-ask-hint" }, tr(askHint))),
        panel({ icon: "shield", title: "Privacy", hint: "Chi lascia i suoi dati deve accettare l'informativa: senza la spunta il modulo non parte. Data e informativa accettata restano con la conversazione." },
          setRows(row("privacy", "Informativa privacy", "Il link della tua informativa, che il modulo apre accanto alla casella del consenso.", privacy, { stack: true })))]],
      ["limiti", "Limiti", "clock", hints().limiti, [
        panel({ icon: "clock", title: "Limiti giornalieri", hint: tr("Quanti messaggi accetta la chat pubblica in 24 ore. Oltre il limite il visitatore legge che ha finito i messaggi di oggi. {today}", { today: today() }) },
          setRows(...LIMITS.map(([key, label, hint]) => row(`limit-${key}`, label, hint, limitInput(key, label)))))]],
      ["aspetto", "Colori e anteprima", "eye", hints().aspetto, [
        panel({ icon: "eye", title: "Colori e anteprima", hint: "Scegli i colori della chat: l'anteprima cambia subito e i siti li ricevono appena salvati." },
          rows.theme = h("div", { class: "embed-look" },
            h("div", { class: "embed-colors" },
              h("div", { class: "set-text embed-theme-saved" }, h("b", {}, tr("Colori"), h("span", { class: "set-saved", "aria-live": "polite" }))),
              h("div", { class: "embed-presets" }, PRESETS.map(([label, colors]) => btn(label, { cls: "sm ghost", onclick: () => setTheme(colors, 0) }))),
              COLORS.map(([key, label, hint]) => h("label", { class: "embed-color" }, pickers[key], h("span", {}, h("b", {}, label), h("small", {}, hint))))),
            preview ? h("div", { class: "embed-preview" }, preview) : h("p", { class: "muted embed-preview-off" }, "Attiva la chat pubblica per vederla qui.")))]],
      ["conversazioni", "Conversazioni", "users", hints().conversazioni, [
        panel({ icon: "users", title: "Conversazioni dei visitatori", hint: today() }, list)]],
    ] }));
  };
  draw();
  return root;
}

/* ---------- skills ---------- */
const SKILL_RISK = { safe: "ok", low: "ok", medium: "warn", high: "err", critical: "err" };
const SKILL_HARNESS_ALL = "Claude, Codex, Gemini, Grok, Kimi, Qwen, Mistral, Hermes, DeepSeek, Pi, Muse, Ollama";
const SKILL_STATE = {
  server: { ok: ["Integra", "ok"], broken: ["Danneggiata", "err"] },
  desktop: { ok: ["Allineata", "ok"], changed: ["Diversa", "warn"], missing: ["Assente", "err"], off: ["Desktop spento", ""], error: ["Errore", "err"], disabled: ["Disattivata", ""], left: ["Ancora presente", "warn"] },
  upstream: { current: ["Aggiornata", "ok"], behind: ["Da aggiornare", "warn"], gone: ["Sparita", "err"], unknown: ["Sconosciuta", ""], error: ["Non raggiungibile", "err"] },
  link: { ok: ["collegata", "ok"], copy: ["altra copia", "warn"], other: ["altro link", "warn"], missing: ["manca", "err"] },
};

// The add pane is redrawn whenever the page comes back into view: the search lives in the session, per agent.
function skillSearchMemory(agentId, patch) {
  const key = `cora.skillSearch.${agentId}`;
  let saved = {};
  try { saved = JSON.parse(sessionStorage.getItem(key) || "{}") || {}; } catch {}
  if (!patch) return saved;
  const next = { ...saved, ...patch };
  try { sessionStorage.setItem(key, JSON.stringify(next)); } catch {}
  return next;
}

function skillState(kind, value) {
  const [label, cls] = SKILL_STATE[kind]?.[value] || ["—", ""];
  return h("span", { class: `skill-led ${cls}` }, h("i", { class: "dot" }), h("span", {}, label));
}

async function skillsTab(agent) {
  const url = `/api/agents/${agent.id}/skills`;
  let data = await guard(api(url));
  if (!data) return panel({ icon: "alert", title: "Skill non disponibili" }, btn("Riprova", { icon: "refresh", onclick: renderAgent }));
  const installedPane = h("div", { class: "stack" });
  const addPane = h("div", { class: "stack" });
  const checkPane = h("div", { class: "stack" });
  const setCount = () => {
    const tab = document.querySelector(`.tabs a[href="#/agent/${agent.id}/skill"]`);
    if (!tab) return;
    tab.querySelector(".count")?.remove();
    if (data.skills.length) tab.append(h("i", { class: "count" }, data.skills.length));
    agent.skillCount = data.skills.length;
  };
  const reload = async () => {
    const next = await guard(api(url));
    if (next) data = next;
    draw();
  };
  const busy = async (button, work) => {
    button.disabled = true;
    button.classList.add("busy");
    try { return await work(); } finally { button.disabled = false; button.classList.remove("busy"); }
  };
  const desktopNote = (desktop) => desktop?.off ? tr("Sul desktop la copierò quando sarà acceso ({reason}).", { reason: tr(desktop.reason || "spento") }) : desktop?.error ? tr("Desktop: {error}", { error: desktop.error }) : "";
  const install = (source, skill, button) => busy(button, async () => {
    const done = await guard(api(url, { method: "POST", body: { source, skill } }));
    if (!done) return;
    toast(tr(done.updated ? "{name} aggiornata" : "{name} installata", { name: done.skill.name }));
    const note = desktopNote(done.desktop);
    if (note) setTimeout(() => toast(note), 3300);
    await reload();
  });

  function sourceLine(skill) {
    if (!skill.source) return h("span", { class: "skill-source" }, icon("monitor"), "Presa dal desktop");
    const href = `https://github.com/${skill.source}/tree/${encodeURIComponent(skill.ref)}${skill.path ? `/${skill.path.split("/").map(encodeURIComponent).join("/")}` : ""}`;
    return h("a", { class: "skill-source", href, target: "_blank", rel: "noopener" }, icon("github"), raw(skill.source), skill.path ? h("span", { class: "faint" }, raw(` / ${skill.path}`)) : null);
  }

  function skillRow(skill) {
    const result = data.check?.skills?.[skill.name];
    const preview = h("div", { class: "skill-preview", hidden: true });
    const read = btn("SKILL.md", { icon: "eye", cls: "sm ghost", onclick: async () => {
      if (!preview.hidden) { preview.hidden = true; read.setAttribute("aria-expanded", "false"); return; }
      const file = await guard(api(`${url}/${skill.name}/files`));
      if (!file) return;
      preview.replaceChildren(h("div", { class: "skill-files" }, file.files.map((path) => h("code", {}, raw(path)))), h("div", { class: "md skill-md" }, markdown(file.text.replace(/^---[\s\S]*?\n---\s*\n/, ""))));
      preview.hidden = false;
      read.setAttribute("aria-expanded", "true");
    } });
    read.setAttribute("aria-expanded", "false");
    const update = result?.upstream === "behind" ? btn("Aggiorna", { icon: "upgrade", cls: "sm", onclick: (event) => busy(event.currentTarget, async () => {
      const done = await guard(api(`${url}/${skill.name}/update`, { method: "POST" }), tr("{name} aggiornata", { name: skill.name }));
      if (done) await reload();
    }) }) : null;
    const remove = armedButton("Rimuovi", "Conferma", { onconfirm: async () => {
      const done = await guard(api(`${url}/${skill.name}`, { method: "DELETE" }), tr("{name} rimossa", { name: skill.name }));
      if (done) await reload();
    }, cls: "sm" });
    const toggle = h("input", { type: "checkbox", checked: skill.enabled, "aria-label": tr("{name} attiva per {agent}", { name: skill.name, agent: agent.name }), onchange: async () => {
      const enabled = toggle.checked;
      toggle.disabled = true;
      const done = await guard(api(`${url}/${skill.name}`, { method: "PATCH", body: { enabled } }));
      toggle.disabled = false;
      if (!done) { toggle.checked = !enabled; return; }
      toast(tr(enabled ? "{name} attivata" : "{name} disattivata", { name: skill.name }));
      const note = desktopNote(done.desktop);
      if (note) setTimeout(() => toast(note), 3300);
      await reload();
    } });
    const onOff = h("label", { class: "switch skill-switch", title: tr(skill.enabled ? "Attiva: nel prompt, in skill_read e sul desktop" : "Disattivata: resta installata, ma {agent} non la vede", { agent: agent.name }) },
      toggle, h("span", { class: "rocker" }), h("span", { class: "switch-text" }, skill.enabled ? "Attiva" : "Spenta"));
    const audits = Object.entries(result?.audit || {});
    return h("li", { class: `skill-row${skill.enabled ? "" : " off"}` },
      h("span", { class: "panel-ico" }, icon("skill")),
      h("div", { class: "skill-text" },
        h("div", { class: "skill-title" }, h("b", { class: "skill-name" }, raw(skill.name)), result && skill.source ? skillState("upstream", result.upstream) : null),
        h("p", { class: "skill-desc" }, raw(skill.description)),
        h("div", { class: "skill-meta" }, sourceLine(skill), h("span", {}, tr("{files} file · {size}", { files: skill.files, size: fmtBytes(skill.size) })),
          h("span", {}, tr("aggiornata {when}", { when: fmtTime(new Date(skill.updatedAt).toISOString(), true) }))),
        audits.length ? h("div", { class: "skill-audits" }, audits.map(([name, audit]) => h("span", { class: `tag ${SKILL_RISK[audit.risk] === "ok" ? "ok" : SKILL_RISK[audit.risk] === "err" ? "err" : SKILL_RISK[audit.risk] === "warn" ? "agent" : ""}`, title: tr("Audit {name} su skills.sh", { name }) }, raw(`${name} ${audit.risk}${audit.alerts ? ` · ${audit.alerts}` : ""}`)))) : null,
        preview),
      h("div", { class: "skill-actions row" }, onOff, read, update, remove));
  }

  function foundRow(found) {
    const adopt = found.error ? null : btn("Prendi in Cora", { icon: "download", cls: "sm", onclick: (event) => busy(event.currentTarget, async () => {
      const done = await guard(api(`${url}/${found.name}/adopt`, { method: "POST" }), tr("{name} ora è gestita da Cora", { name: found.name }));
      if (done) await reload();
    }) });
    const remove = armedButton("Rimuovi dal desktop", "Conferma", { onconfirm: async () => {
      const done = await guard(api(`${url}/${found.name}`, { method: "DELETE" }), tr("{name} rimossa dal desktop", { name: found.name }));
      if (done) { await guard(api(`${url}/check`, { method: "POST" })); await reload(); }
    }, cls: "sm" });
    return h("li", { class: "skill-row" },
      h("span", { class: "panel-ico" }, icon("monitor")),
      h("div", { class: "skill-text" },
        h("div", { class: "skill-title" }, h("b", { class: "skill-name" }, raw(found.name))),
        found.description ? h("p", { class: "skill-desc" }, raw(found.description)) : null,
        h("div", { class: "skill-meta" }, [...found.where, ...found.linked.map((dir) => `${dir} ↪`)].map((dir) => h("code", {}, raw(`~/${dir}`))), found.error ? h("span", { class: "tag err" }, raw(found.error)) : null)),
      h("div", { class: "skill-actions row" }, adopt, remove));
  }

  function drawInstalled() {
    const found = data.check?.found || [];
    installedPane.replaceChildren(...[
      panel({ icon: "skill", title: "Skill installate", hint: "Ognuna attiva arriva a tutti i modelli: nome e descrizione nel prompt, testo intero con skill_read, file sul desktop in ~/.agents/skills. Una skill spenta resta installata ma l'agente non la vede.",
        actions: btn("Aggiungi", { icon: "plus", cls: "sm", onclick: () => workspace.selectSection("aggiungi") }) },
        data.skills.length ? h("ul", { class: "skill-list" }, data.skills.map(skillRow))
          : empty("skill", "Nessuna skill. Cercane una su skills.sh o incolla owner/repo da GitHub.", btn("Aggiungi una skill", { icon: "plus", onclick: () => workspace.selectSection("aggiungi") }))),
      found.length ? panel({ icon: "monitor", title: "Sul desktop, fuori da Cora", hint: "Le leggono solo gli harness che guardano quella cartella. Prendile in Cora per darle a tutti i modelli." },
        h("ul", { class: "skill-list" }, found.map(foundRow))) : null].filter(Boolean));
  }

  function drawAdd() {
    const memory = skillSearchMemory(agent.id);
    const query = h("input", { type: "search", placeholder: "pdf, react, playwright…", "aria-label": "Cerca una skill", autocomplete: "off", value: memory.q || "", oninput: () => skillSearchMemory(agent.id, { q: query.value }) });
    const results = h("div", { class: "skill-results", "aria-live": "polite" });
    const search = btn("Cerca", { icon: "search", type: "submit" });
    const installedNames = new Set(data.skills.map((skill) => skill.name));
    const resultRow = (item, { source = item.source, skill = item.skill, description = "", installs = item.installs, link = item.id ? `https://skills.sh/${item.id}` : "" } = {}) => {
      const have = installedNames.has(item.name);
      const button = btn(have ? "Reinstalla" : "Installa", { icon: "download", cls: `sm${have ? " ghost" : ""}`, onclick: (event) => install(source, skill, event.currentTarget) });
      return h("li", { class: "skill-row result" },
        h("div", { class: "skill-text" },
          h("div", { class: "skill-title" }, h("b", { class: "skill-name" }, raw(item.name)), have ? h("span", { class: "tag ok" }, "installata") : null),
          description ? h("p", { class: "skill-desc" }, raw(description)) : null,
          h("div", { class: "skill-meta" }, link ? h("a", { class: "skill-source", href: link, target: "_blank", rel: "noopener" }, icon("external"), raw(source)) : h("span", { class: "skill-source" }, icon("github"), raw(source), item.path ? h("span", { class: "faint" }, raw(` / ${item.path}`)) : null),
            installs ? h("span", {}, tr("{count} installazioni", { count: installs.toLocaleString(LOCALE) })) : null)),
        h("div", { class: "skill-actions row" }, button));
    };
    const form = h("form", { class: "skill-search", onsubmit: async (event) => {
      event.preventDefault();
      const q = query.value.trim();
      if (q.length < 2) { query.focus(); return; }
      results.replaceChildren(skeleton("rows", 3));
      const found = await busy(search, () => guard(api(`/api/skills/search?${new URLSearchParams({ q })}`)));
      if (found) skillSearchMemory(agent.id, { q, searched: q, skills: found.skills });
      showFound(q, found?.skills);
    } }, query, search);
    const showFound = (q, skills) => results.replaceChildren(!skills ? empty("alert", "skills.sh non ha risposto: riprova.")
      : skills.length ? h("ul", { class: "skill-list" }, skills.map((item) => resultRow(item)))
        : empty("search", tr("Nessuna skill per «{q}».", { q })));
    if (memory.searched && Array.isArray(memory.skills)) showFound(memory.searched, memory.skills);
    const sourceInput = h("input", { type: "text", placeholder: "owner/repo · owner/repo@skill · link GitHub o skills.sh", "aria-label": "Sorgente", autocomplete: "off", spellcheck: "false", class: "mono", value: memory.source || "", oninput: () => skillSearchMemory(agent.id, { source: sourceInput.value }) });
    const listed = h("div", { class: "skill-results", "aria-live": "polite" });
    const show = btn("Mostra le skill", { icon: "list", type: "submit" });
    const sourceForm = h("form", { class: "skill-search", onsubmit: async (event) => {
      event.preventDefault();
      const source = sourceInput.value.trim();
      if (!source) { sourceInput.focus(); return; }
      listed.replaceChildren(skeleton("rows", 2));
      const found = await busy(show, () => guard(api("/api/skills/discover", { method: "POST", body: { source } })));
      if (!found) { listed.replaceChildren(); return; }
      skillSearchMemory(agent.id, { source, discovered: found });
      showListed(found);
    } }, sourceInput, show);
    const showListed = (found) => listed.replaceChildren(h("p", { class: "muted small" }, tr("{count} skill in {source} · {ref} @ {commit}", { count: found.skills.length, source: found.source, ref: found.ref, commit: found.commit.slice(0, 7) })),
        h("ul", { class: "skill-list" }, found.skills.map((item) => resultRow(item, { source: `https://github.com/${found.source}/tree/${found.ref}${item.path ? `/${item.path}` : ""}`, skill: item.name, description: item.description, installs: 0, link: "" }))));
    if (memory.discovered?.skills) showListed(memory.discovered);
    const scroller = () => addPane.closest(".content");
    addPane.addEventListener("click", (event) => {
      if (event.target.closest("a[href^=\"http\"]")) skillSearchMemory(agent.id, { scroll: scroller()?.scrollTop || 0 });
    });
    if (memory.scroll) {
      skillSearchMemory(agent.id, { scroll: 0 });
      const until = Date.now() + 3000;
      const restore = () => {
        const content = scroller();
        if (content && !addPane.closest("[role=tabpanel]")?.hidden) { if (!content.scrollTop) content.scrollTop = memory.scroll; return; }
        if (Date.now() < until) requestAnimationFrame(restore);
      };
      requestAnimationFrame(restore);
    }
    addPane.replaceChildren(
      panel({ icon: "search", title: "Cerca su skills.sh", hint: "Lo stesso registro di npx skills find, con le installazioni di ogni skill." }, form, results),
      panel({ icon: "github", title: "Da GitHub", hint: "Un repository pubblico con uno o più SKILL.md. Va bene anche il comando npx skills add … --skill …" }, sourceForm, listed));
  }

  function drawCheck() {
    const check = data.check;
    const checkedAt = Number(check?.checkedAt || check?.scannedAt || 0);
    const run = btn("Verifica ora", { icon: "refresh", cls: "sm", onclick: (event) => busy(event.currentTarget, async () => {
      const done = await guard(api(`${url}/check`, { method: "POST" }), "Verifica completata");
      if (done) await reload();
    }) });
    const repair = btn("Riscrivi sul desktop", { icon: "upload", cls: "sm ghost", disabled: !data.skills.length, onclick: (event) => busy(event.currentTarget, async () => {
      const done = await guard(api(`${url}/sync`, { method: "POST" }));
      if (!done) return;
      toast(done.off ? tr("Desktop non disponibile ({reason})", { reason: tr(done.reason) }) : "Skill riscritte sul desktop");
      await guard(api(`${url}/check`, { method: "POST" }));
      await reload();
    }) });
    const homes = data.homes;
    const desktopLine = !check ? null : check.desktop.state === "off" ? badge(tr("Desktop non verificato: {reason}", { reason: tr(check.desktop.reason) }), "", "monitor")
      : check.desktop.state === "error" ? badge(raw(check.desktop.error), "err", "alert") : badge("Desktop verificato", "on", "monitor");
    const matrix = data.skills.length && check ? h("div", { class: "skill-matrix-wrap" }, h("table", { class: "skill-matrix" },
      h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Skill"), h("th", { scope: "col" }, "Server"), h("th", { scope: "col" }, "Desktop"),
        h("th", { scope: "col" }, "Link degli harness"), h("th", { scope: "col" }, "Sorgente"))),
      h("tbody", {}, data.skills.map((skill) => {
        const result = check.skills[skill.name];
        if (!result) return h("tr", {}, h("th", { scope: "row" }, raw(skill.name)), h("td", { colspan: "4" }, h("span", { class: "muted" }, "Installata dopo l'ultima verifica")));
        const issues = [...(result.broken || []), ...(result.missing || []), ...(result.changed || [])];
        return h("tr", {},
          h("th", { scope: "row" }, raw(skill.name), issues.length ? h("small", {}, raw(issues.slice(0, 3).join(", "))) : null),
          h("td", {}, skillState("server", result.server)),
          h("td", {}, skillState("desktop", result.desktop)),
          h("td", {}, result.links ? h("span", { class: "skill-links" }, homes.slice(1).map((home) => {
            const [label, cls] = SKILL_STATE.link[result.links[home.dir]] || ["—", ""];
            return h("span", { class: `skill-led ${cls}`, title: `~/${home.dir} · ${home.harnesses.join(", ")} · ${tr(label)}` }, h("i", { class: "dot" }), raw(home.dir.split("/")[0].slice(1)));
          })) : h("span", { class: "muted" }, "—")),
          h("td", {}, skill.source ? skillState("upstream", result.upstream) : h("span", { class: "skill-led" }, h("i", { class: "dot" }), h("span", {}, "Dal desktop"))));
      })))) : null;
    checkPane.replaceChildren(
      panel({ icon: "check", title: "Verifica", hint: check && checkedAt ? tr("Ultima verifica {when}", { when: fmtTime(new Date(checkedAt).toISOString(), true) }) : "Controlla la copia sul server, quella sul desktop e i link di ogni harness, la sorgente su GitHub e gli audit di skills.sh.", actions: [repair, run] },
        data.skills.length ? [desktopLine ? h("div", { class: "badges" }, desktopLine) : null, matrix || empty("check", "Non ancora verificate.", null)]
          : empty("skill", "Nessuna skill da verificare.")),
      panel({ icon: "layers", title: "Come le vede ogni harness" },
        setRows(
          setRow("Tutti i modelli", tr("{list}: nome e descrizione nel prompt, testo e file con skill_read. Non serve il desktop.", { list: SKILL_HARNESS_ALL })),
          ...homes.map((home) => setRow(h("code", {}, raw(`~/${home.dir}`)), tr(home.dir === ".agents/skills" ? "Copia sul desktop per {list} e per gli script della skill." : "Link alla copia in ~/.agents/skills per {list}.", { list: home.harnesses.join(", ") }))))));
  }

  function draw() {
    setCount();
    drawInstalled();
    drawCheck();
  }

  drawAdd();
  draw();
  const workspace = sectionWorkspace({ title: "Skill", base: `#/agent/${agent.id}/skill`, current: route()[3], entries: [
    ["installate", "Installate", "skill", "Le skill di questo agente", [installedPane]],
    ["aggiungi", "Aggiungi", "plus", "skills.sh o GitHub", [addPane]],
    ["verifica", "Verifica", "check", "Integrità, desktop, aggiornamenti", [checkPane]],
  ] });
  workspace.classList.add("skills-workspace");
  return workspace;
}

async function memoryTab(agent) {
  const data = await guard(api(`/api/agents/${agent.id}/memories`));
  if (!data) return panel({ icon: "alert", title: "Memoria non disponibile" });
  const source = data.knowledge ? agentKnowledgePane(agent, data.knowledge) : null;
  if (data.source === "external") return sectionWorkspace({ title: "Memoria", base: `#/agent/${agent.id}/memoria`, current: route()[3], entries: [["fonte", "Fonte", "book", "Memoria e knowledge", [source]]] });
  const core = h("textarea", { class: "tall", placeholder: "Le note che ha sempre in testa: chi è, cosa gli importa, i rapporti con gli altri, cosa sta succedendo." }, data.core || "");
  const coreCount = h("span", { class: "label" }, `${(data.core || "").length}/4000`);
  core.addEventListener("input", () => { coreCount.textContent = `${core.value.length}/4000`; });
  const sleepButton = btn(data.sleeping ? "Dorme…" : "Consolida", { icon: "moon", cls: "sm", disabled: data.sleeping, onclick: async () => {
    sleepButton.disabled = true;
    sleepButton.lastChild.textContent = tr("Dorme…");
    await guard(api(`/api/agents/${agent.id}/sleep`, { method: "POST" }), "Consolidamento avviato");
  } });
  const corePanel = panel({ tag: "form", icon: "layers", title: "Scheda", hint: `${tr("Sempre a mente, in ogni messaggio.")} ${data.lastSleepAt ? tr("Ultimo sonno: {time}.", { time: fmtTime(data.lastSleepAt, true) }) : tr("Non ha ancora dormito.")}`, actions: sleepButton },
    core,
    h("div", { class: "row end" }, coreCount, h("span", { class: "spacer" }), btn("Salva scheda", { icon: "check", type: "submit", cls: "primary" })));
  corePanel.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (await guard(api(`/api/agents/${agent.id}/core`, { method: "PUT", body: { text: core.value } }), "Scheda salvata")) renderAgent();
  });

  // A new memory is a line at the top of the list, like a rule in Accesso: no panel of its own.
  const input = h("input", { type: "text", name: "text", placeholder: "Un fatto da ricordare. Es: «Sara odia le riunioni prima delle 10».", "aria-label": tr("Nuovo ricordo"), autocomplete: "off" });
  const add = h("form", { class: "memory-add" }, input,
    h("div", { class: "memory-add-options" }, data.sealed || data.brain || data.ownerMemory ? null : switchInput("shared", "Condiviso", false), switchInput("pinned", "Fissato", false),
      btn("Aggiungi", { icon: "plus", type: "submit", cls: "primary" })));
  add.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!input.value.trim()) return;
    const body = { text: input.value, shared: Boolean(add.elements.shared?.checked), pinned: add.elements.pinned.checked };
    if (await guard(api(`/api/agents/${agent.id}/memories`, { method: "POST", body }), "Ricordo aggiunto")) {
      await loadState();
      renderAgent();
    }
  });

  const all = [
    ...data.facts.map((memory) => ({ ...memory, scope: "private" })),
    ...data.shared.map((memory) => ({ ...memory, scope: "shared" })),
  ].sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (Date.parse(b.createdAt) - Date.parse(a.createdAt)));
  const list = h("div", { class: "rows" });
  const search = h("input", { type: "search", placeholder: "Cerca nei ricordi…" });
  const draw = () => {
    const query = search.value.trim().toLowerCase();
    const shown = all.filter((memory) => !query || memory.text.toLowerCase().includes(query));
    list.replaceChildren(...(shown.length ? shown.map((memory) => memoryItem(agent, memory, data.brain)) : [empty("book", query ? "Nessun ricordo trovato." : "Ancora nessun ricordo.")]));
  };
  search.addEventListener("input", draw);
  draw();
  const diary = data.diary.length
    ? h("div", { class: "rows" }, [...data.diary].reverse().map((entry) => h("div", { class: "row-item" },
      h("span", { class: "grow" }, h("span", { class: "row-meta" }, fmtTime(entry.createdAt, true)), h("span", { class: "row-text full" }, raw(entry.text))),
      h("span", { class: "row-actions" }, btn("", { icon: "trash", cls: "sm ghost danger", title: "Strappa la pagina", onclick: async () => {
        if (await guard(api(`/api/agents/${agent.id}/diary/${entry.id}`, { method: "DELETE" }), "Pagina strappata")) renderAgent();
      } })))))
    : empty("moon", "Il diario si scrive di notte, quando dorme.");
  return sectionWorkspace({ title: "Memoria", base: `#/agent/${agent.id}/memoria`, current: route()[3], entries: [
    ["fonte", "Fonte", "book", "Memoria e knowledge", [source]],
    ["ricordi", data.ownerMemory && !data.sealed ? "Ricordi del proprietario" : "Ricordi", "book", "Fatti e preferenze", [panel({ icon: "book", title: data.ownerMemory && !data.sealed ? "Ricordi del proprietario" : "Ricordi", hint: `${data.sealed ? tr("{count} ricordi personali. Restano solo suoi.", { count: all.length }) : data.ownerMemory ? (all.length === 1 ? tr("1 ricordo del Brain, disponibile ai proprietari autorizzati e agli agenti che lo usano.") : tr("{count} ricordi del Brain, disponibili ai proprietari autorizzati e agli agenti che lo usano.", { count: all.length })) : data.brain && !data.shared.length ? tr("{count} ricordi suoi. Quelli comuni a tutti sono nel Brain.", { count: all.length }) : tr("{count} tra privati e condivisi.", { count: all.length })} ${tr("A ogni messaggio riaffiorano quelli pertinenti; quelli fissati ci sono sempre.")}` },
      add, h("label", { class: "search" }, icon("search"), search), list)]],
    ["scheda", "Scheda", "layers", "Sempre a mente", [corePanel]],
    ["diario", "Diario", "moon", "Consolidamento e diario", [panel({ icon: "moon", title: "Diario", hint: "Le ultime due pagine gli tornano in mente ogni giorno." }, diary)]],
  ] });
}

function sectionWorkspace({ title, base, current = "", entries, onSelect = () => {}, phoneSwitch = false }) {
  const first = entries[0][0], panes = new Map(), tabs = new Map();
  const back = btn(title, { icon: "back", cls: "sm ghost email-section-back", onclick: () => show("") });
  const detail = h("div", { class: "email-workspace-detail" }, back);
  const nav = h("nav", { class: "email-workspace-nav rail-nav", role: "tablist", "aria-label": tr("Sezioni di {title}", { title: tr(title) }), "aria-orientation": "vertical" }, h("span", { class: "rail-group" }, title));
  const root = h("div", { class: `email-workspace${phoneSwitch ? " phone-switch" : ""}` }, nav, detail);
  for (const [id, label, mark, hint, content] of entries) {
    const tabId = `section-tab-${id}`, paneId = `section-pane-${id}`;
    const pane = h("section", { class: "email-section stack", role: "tabpanel", id: paneId, "aria-labelledby": tabId }, content);
    const tab = h("button", { class: "rail-item", role: "tab", type: "button", id: tabId, "aria-controls": paneId, onclick: () => show(id) },
      h("span", { class: "rail-mark" }, icon(mark)), h("span", { class: "rail-name" }, h("b", {}, label), h("small", {}, hint)), icon("next", "rail-go"));
    panes.set(id, pane); tabs.set(id, tab); detail.append(pane); nav.append(tab);
  }
  function show(id, update = true) {
    current = panes.has(id) ? id : "";
    root.classList.toggle("open", Boolean(current));
    for (const [key, pane] of panes) pane.hidden = key !== (current || first);
    for (const [key, tab] of tabs) { tab.classList.toggle("active", key === (current || first)); tab.setAttribute("aria-selected", String(key === (current || first))); tab.tabIndex = key === (current || first) ? 0 : -1; }
    if (update) { history.replaceState(null, "", base.startsWith("#/brain") ? brainHref(base + (current ? "/" + current : "")) : base + (current ? "/" + current : "")); app.querySelector(".appbar a.icon-btn")?.setAttribute("href", base.startsWith("#/brain") ? brainHref(current ? base : "#/brain") : current ? base : "#/agenti"); }
    detail.scrollTop = 0;
    onSelect(current || first);
  }
  nav.addEventListener("keydown", (event) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); const ids = [...panes.keys()], at = ids.indexOf(current || first);
    const next = event.key === "Home" ? 0 : event.key === "End" ? ids.length - 1 : (at + (event.key === "ArrowDown" ? 1 : -1) + ids.length) % ids.length;
    show(ids[next]); tabs.get(ids[next]).focus();
  });
  show(current, false);
  root.selectSection = show;
  return root;
}

const encryptedUI = () => ({ h, btn, api, icon, passwordSection: LANG === "en" ? "Passwords" : "Password", currentUser: S.data?.currentUser, panel, switchInput, setRows, setRow, tr, raw, sectionWorkspace, defaultModel: S.data?.settings.defaultModel, policyChanged: (required) => { if (S.data) S.data.encryptionRequired = required; } });

function agentSecurityPane(agent, data) {
  if (!data) return panel({ icon: "alert", title: "Sicurezza non disponibile" }, btn("Riprova", { icon: "refresh", onclick: renderAgent }));
  const seal = switchInput("sealed", "Sigillato", data.sealed,
    "Ricordi personali e canali assegnati. Nessun accesso al Brain condiviso. Computer isolato; artefatti nel suo volume.");
  const input = seal.querySelector("input");
  input.disabled = !data.canManage;
  const feedback = h("span", { role: "status", class: "muted security-save-status" });
  seal.querySelector(".switch-text").append(feedback);
  input.addEventListener("change", async () => {
    if (!data.canManage || input.disabled) return;
    const view = location.hash;
    input.disabled = true;
    feedback.classList.remove("err-text");
    feedback.textContent = tr("Salvataggio…");
    try {
      await api(`/api/agents/${agent.id}/knowledge`, { method: "PUT", body: { sealed: input.checked } });
      data.sealed = agent.sealed = input.checked;
      feedback.textContent = tr("Salvato");
      await loadState();
      if (location.hash === view) await renderAgent();
      toast("Salvato");
    } catch (error) {
      input.checked = data.sealed;
      feedback.textContent = tr(error.message);
      feedback.classList.add("err-text");
    } finally { input.disabled = !data.canManage; }
  });
  return panel({ icon: "lock", title: "Sicurezza", cls: "agent-security", hint: "Isolamento dell’agente, del computer e dei suoi artefatti." },
    setRows(setRow("Agente sigillato", "Le assegnazioni per nome restano. Le regole per tutti gli agenti non si applicano. Cambiare il sigillo riavvia il desktop.", seal, { stack: true })), encryptedSetting(encryptedUI(), agent));
}

function agentKnowledgePane(agent, data) {
  const source = h("select", { "aria-label": tr("Fonte della memoria"), disabled: !data.canManage || data.sealed },
    h("option", { value: "internal", selected: data.source === "internal" }, "Brain interno"),
    h("option", { value: "external", selected: data.source === "external" }, "Brain esterno · sola lettura"));
  const link = h("input", { type: "password", autocomplete: "off", "aria-label": tr("Link al Brain esterno"), placeholder: "https://…", disabled: !data.canManage });
  const external = h("div", { class: "stack-sm" }, pasteField(link),
    h("p", { class: "muted" }, data.external.configured ? tr("Link salvato: {host}", { host: data.external.host }) : tr("Collega un link HTTPS che espone le pagine in JSON o Markdown.")),
    h("p", { class: "muted" }, "Quando scegli questa fonte, l'agente usa solo il Brain esterno per memoria e knowledge. Se non risponde, segnala il problema."));
  const sourceRow = setRow("Fonte", null, source);
  const externalRow = setRow("Brain esterno", null, external, { stack: true });
  externalRow.hidden = source.value !== "external";
  const syncSeal = () => {
    source.disabled = !data.canManage || data.sealed;
    sourceRow.hidden = data.sealed;
    check.hidden = data.sealed || source.value !== "external" || !data.external.configured;
    externalRow.hidden = data.sealed || source.value !== "external";
    check.disabled = !data.canManage || data.sealed || source.value !== "external" || !data.external.configured;
  };
  source.addEventListener("change", syncSeal);
  const owner = data.owners ? h("select", { "aria-label": tr("Proprietario del Brain") },
    h("option", { value: "", selected: !data.owner }, "Non assegnato"),
    data.owners.map((person) => h("option", { value: person.id, selected: person.id === data.owner?.id }, raw(person.name)))) : null;
  const feedback = h("p", { role: "status", class: "muted" });
  const check = btn("Verifica collegamento", { icon: "check", cls: "ghost", disabled: !data.canManage || data.source !== "external", onclick: async () => {
    check.disabled = true;
    try { const result = await api(`/api/agents/${agent.id}/knowledge/check`, { method: "POST" }); feedback.textContent = tr("Collegamento verificato: {count} pagine in sola lettura.", { count: result.pages }); }
    catch (error) { feedback.textContent = tr(error.message); }
    finally { check.disabled = false; }
  } });
  const save = btn("Salva configurazione", { icon: "check", cls: "primary", disabled: !data.canManage, onclick: async () => {
    save.disabled = true;
    const body = { source: data.sealed ? "internal" : source.value, ...(link.value.trim() ? { url: link.value.trim() } : {}), ...(owner ? { ownerId: owner.value } : {}) };
    link.value = "";
    try { await api(`/api/agents/${agent.id}/knowledge`, { method: "PUT", body }); await loadState(); renderAgent(); }
    catch (error) { feedback.textContent = tr(error.message); save.disabled = false; }
  } });
  syncSeal();
  return panel({ icon: "book", title: "Memoria e knowledge", cls: "agent-knowledge", hint: "La fonte che l'agente usa per ricordare e recuperare informazioni." },
    setRows(data.sealed ? setRow("Sigillato", "L’isolamento si gestisce in Impostazioni → Sicurezza.", btn("Sicurezza", { icon: "lock", cls: "ghost", href: `#/agent/${agent.id}/impostazioni/sicurezza` })) : null, sourceRow, externalRow,
      owner ? setRow("Proprietario del Brain", "Gestisce questa memoria.", owner) : null),
    h("div", { class: "row end" }, !data.sealed && data.source === "internal" && data.owner ? btn("Apri Brain", { icon: "book", cls: "ghost", href: "#/brain?" + new URLSearchParams({ ownerId: data.owner.id }) }) : null, check, save), feedback);
}

function memoryItem(agent, memory, brain = false) {
  const SOURCE = { agent: "scritto da lui", sleep: "dal sonno", manual: "manuale" };
  const text = h("span", { class: "row-text full" }, raw(memory.text));
  const update = async (body, ok) => {
    if (await guard(api(`/api/agents/${agent.id}/memories/${memory.id}`, { method: "PUT", body }), ok)) {
      await loadState();
      renderAgent();
    }
  };
  return h("div", { class: "row-item" },
    h("span", { class: "grow" },
      h("span", { class: "row-meta" },
        memory.pinned ? tag("fissato", "agent") : null,
        tag(memory.scope === "shared" ? "condiviso" : "privato", memory.scope === "shared" ? "ok" : ""),
        tag(SOURCE[memory.source] || memory.source),
        raw(`${memory.by && memory.scope === "shared" ? `${memory.by} · ` : ""}${fmtTime(memory.createdAt, true)}`)),
      text),
    h("span", { class: "row-actions" },
      btn("", { icon: "pin", cls: `sm ghost${memory.pinned ? " lit" : ""}`, title: memory.pinned ? "Sblocca" : "Fissa", onclick: () => update({ pinned: !memory.pinned }, memory.pinned ? "Sbloccato" : "Fissato") }),
      agent.sealed ? null : brain && memory.scope !== "shared"
        ? btn("", { icon: "bulb", cls: "sm ghost", title: "Manda al brain", onclick: () => update({ shared: true }, "Mandato al bibliotecario del brain") })
        : btn("", { icon: "share", cls: `sm ghost${memory.scope === "shared" ? " lit" : ""}`, title: memory.scope === "shared" ? "Rendi privato" : "Condividi con tutti", onclick: () => update({ shared: memory.scope !== "shared" }, memory.scope === "shared" ? "Ora è privato" : "Ora lo sanno tutti") }),
      btn("", { icon: "edit", cls: "sm ghost", title: "Modifica", onclick: () => {
        const area = h("textarea", {}, memory.text);
        text.replaceWith(h("span", { class: "edit-box" }, area, h("span", { class: "row end" }, btn("Salva", { icon: "check", cls: "sm primary", onclick: () => update({ text: area.value }, "Aggiornato") }))));
      } }),
      btn("", { icon: "trash", cls: "sm ghost danger", title: "Dimentica", onclick: async () => {
        if (await guard(api(`/api/agents/${agent.id}/memories/${memory.id}`, { method: "DELETE" }), "Dimenticato")) {
          await loadState();
          renderAgent();
        }
      } })));
}

function routineForm(agent, routine = {}, { onCancel, onSaved } = {}) {
  const isNew = !routine.id;
  let kind = routine.kind || "routine";
  const localDate = (date) => new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const runAt = h("input", { type: "datetime-local", name: "runAt", value: localDate(routine.runAt ? new Date(routine.runAt) : new Date(Date.now() + 3600000)) });
  const schedule = h("input", { type: "text", name: "schedule", class: "mono", value: routine.schedule || "0 9 * * *", required: true, autocomplete: "off" });
  const preview = h("small", { class: "mono" });
  let timer;
  const updatePreview = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        const result = await api(`/api/cron/preview?expr=${encodeURIComponent(schedule.value)}`);
        preview.textContent = result.next.length ? tr("Prossime: {list}", { list: result.next.map((iso) => fmtTime(iso, true)).join(" · ") }) : tr("Mai nei prossimi 32 giorni");
      } catch (error) {
        preview.textContent = tr(error.message);
      }
    }, 250);
  };
  schedule.addEventListener("input", updatePreview);
  const timing = h("div", { class: "stack-sm task-timing" });
  const submit = btn("Crea routine", { icon: "check", type: "submit", cls: "primary" });
  const drawTiming = () => {
    schedule.required = kind === "routine";
    runAt.required = kind === "reminder";
    submit.replaceChildren(icon("check"), h("span", {}, kind === "reminder" ? isNew ? "Crea reminder" : "Salva reminder" : isNew ? "Crea routine" : "Salva routine"));
    timing.replaceChildren(...(kind === "reminder"
      ? [runAt, h("small", {}, "Data e ora nel fuso del tuo dispositivo. Il reminder viene archiviato solo dopo un successo verificato.")]
      : [h("div", { class: "chips" }, PRESETS.map(([label, expr]) => h("button", { type: "button", class: "chip", onclick: () => { schedule.value = expr; updatePreview(); } }, label))), schedule, preview,
        h("small", {}, tr("Formato cron: minuto ora giorno mese giorno-settimana (fuso {zone}).", { zone: S.data.timezone }))]));
    if (kind === "routine") updatePreview();
  };
  const kindPicker = h("div", { class: "task-kind-picker", role: "group", "aria-label": "Tipo di attività" });
  for (const [value, title, hint] of [["routine", "Routine", "Si ripete a orari fissi"], ["reminder", "Reminder", "Una volta, poi in archivio"]]) {
    kindPicker.append(h("button", { type: "button", class: `task-kind${kind === value ? " active" : ""}`, "aria-pressed": String(kind === value), onclick: (event) => {
      kind = value;
      for (const button of kindPicker.children) { const active = button === event.currentTarget; button.classList.toggle("active", active); button.setAttribute("aria-pressed", String(active)); }
      drawTiming();
    } }, icon("clock"), h("span", {}, h("b", {}, title), h("small", {}, hint))));
  }
  const channelSelect = h("select", { name: "channelId", required: true },
    h("option", { value: "" }, "Scegli dove pubblicare…"),
    h("option", { value: "web", selected: routine.channelId === "web" }, "Salotto dell'app"),
    h("option", { value: `web-${agent.id}`, selected: routine.channelId === `web-${agent.id}` }, "Chat privata nell'app"),
    S.data.channels.filter((channel) => agentPlatforms(agent).includes(channel.kind || "discord")).map((channel) => h("option", { value: channel.id, selected: channel.id === routine.channelId }, raw(platformsOn().length > 1 ? `${TRANSPORTS[channel.kind || "discord"].label} · ${channelChipLabel(channel)}` : channelChipLabel(channel)))));
  if (routine.channelId && !routine.channelId.startsWith("web") && !S.data.channels.some((channel) => channel.id === routine.channelId)) {
    channelSelect.append(h("option", { value: routine.channelId, selected: true }, tr("{channel} (non attivo)", { channel: channelName(routine.channelId) })));
  }
  const form = panel({ tag: "form", cls: "task-form", icon: isNew ? "plus" : "edit", title: isNew ? "Nuova attività" : tr("Modifica «{name}»", { name: routine.name }), hint: "Un compito, quando serve, con un risultato da ritrovare." },
    setRows(
      isNew ? setRow("Tipo", "Una routine si ripete; un reminder va una volta sola, poi in archivio.", kindPicker, { stack: true })
        : setRow("Tipo", null, badge(kind === "reminder" ? "Reminder" : "Routine", "", "clock")),
      setRow("Nome", "Come la ritrovi nell'elenco e nell'archivio.", h("input", { type: "text", name: "name", value: routine.name || "", required: true, placeholder: "es. Rassegna stampa" })),
      setRow(platformsOn().length === 1 && S.data.transport === "telegram" ? "Chat" : "Canale", "Dove pubblica il risultato.", channelSelect),
      setRow("Quando", null, timing, { stack: true }),
      setRow("Compito", "Cosa deve fare, dove guardare, cosa riportare.", h("textarea", { name: "prompt", class: "tall", required: true, placeholder: "Cosa deve fare, dove guardare, cosa riportare. Se non c'è niente da dire può restare in silenzio." }, routine.prompt || ""), { stack: true }),
      setRow("Attiva", "Spenta resta in elenco ma non parte.", switchInput("enabled", "", routine.enabled ?? true))),
    h("div", { class: "row end" },
      isNew ? null : btn("Annulla", { icon: "close", ...(onCancel ? { onclick: onCancel } : { href: `#/agent/${agent.id}/routine` }), cls: "ghost" }),
      submit));
  drawTiming();
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const data = new FormData(form);
    const body = { kind, name: data.get("name"), ...(kind === "reminder" ? { runAt: new Date(runAt.value).toISOString() } : { schedule: schedule.value }), channelId: data.get("channelId"), prompt: data.get("prompt"), enabled: form.elements.enabled.checked };
    submit.disabled = true;
    const saved = await guard(isNew ? api(`/api/agents/${agent.id}/routines`, { method: "POST", body }) : api(`/api/routines/${routine.id}`, { method: "PUT", body }), kind === "reminder" ? "Reminder salvato" : isNew ? "Routine creata" : "Routine salvata");
    submit.disabled = false;
    if (!saved) return;
    await loadState();
    if (onSaved) { onSaved(saved); return; }
    location.hash = `#/agent/${agent.id}/routine`;
    renderAgent();
  });
  return form;
}

const RUN_STATUS = { running: ["in corso", "agent"], completed: ["successo verificato", "ok"], posted: ["pubblicata", "ok"], nothing: ["niente da dire", ""], error: ["errore", "err"], blocked: ["bloccato", "err"], unverified: ["da verificare", "err"], interrupted: ["interrotto", "err"], stopped: ["fermato", ""], skipped: ["in attesa", ""], unknown: ["esito non disponibile", ""] };
const ROW_STATUS = { running: ["in corso", "agent"], completed: ["verificata", "ok"], posted: ["pubblicata", "ok"], nothing: ["niente da dire", ""], error: ["errore", "err"], blocked: ["bloccata", "err"], unverified: ["da verificare", "err"], interrupted: ["interrotta", "err"], stopped: ["fermata", ""], skipped: ["in attesa", ""], unknown: ["esito non disponibile", ""] };
function shortTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const day = (value) => new Intl.DateTimeFormat("en-CA", { timeZone: S.data?.timezone || "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
  const today = day(new Date());
  if (day(date) === today) return fmtTime(iso);
  if (day(date) === day(new Date(Date.now() + 86400000))) return tr("domani {time}", { time: fmtTime(iso) });
  return fmtTime(iso, true);
}
function runStatus(status) { return tag(...(RUN_STATUS[status] || [status, ""])); }
function taskTime(iso) {
  return new Intl.DateTimeFormat(LOCALE, { timeZone: S.data.timezone, year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }).format(new Date(iso));
}

// Built in, never written by the agent: its desktop cleans its own caches every day, and the space sweeps
// old release backups and the folders CLI turns leave behind every night.
function cleanupRow(agent) {
  const detailsId = `routine-detail-cleanup-${agent.id}`;
  const state = h("span", { class: "routine-state" }, tr("lettura…"));
  const when = h("span", {});
  const dot = h("span", { class: "routine-dot", "aria-hidden": "true" });
  const facts = h("dl", { class: "routine-facts" });
  const detail = h("div", { class: "routine-detail", id: detailsId, hidden: true },
    h("div", { class: "routine-block" }, h("span", {}, "Compito"), h("pre", {}, tr("Automatica, la esegue Cora: ogni giorno il desktop dell'agente elimina le cache Go e Babel inutilizzate da oltre sette giorni e le node_modules dei progetti in ~/work fermi da sette giorni (si reinstallano dal lockfile); ogni notte lo space elimina i backup di rilascio più vecchi della conservazione scelta e le cartelle temporanee dei turni rimaste orfane. Le copie notturne e il lavoro dell'agente restano al loro posto."))),
    facts,
    S.data.currentUser?.role === "owner" ? h("div", { class: "routine-actions" }, h("a", { class: "btn sm", href: "#/settings/pulizia" }, tr("Impostazioni"))) : null);
  const toggle = h("button", { type: "button", class: "routine-toggle", title: "Compito e ultimo risultato", "aria-expanded": "false", "aria-controls": detailsId, onclick: () => {
    const open = toggle.getAttribute("aria-expanded") !== "true";
    toggle.setAttribute("aria-expanded", String(open));
    detail.hidden = !open;
    article.classList.toggle("open", open);
  } },
    dot,
    h("span", { class: "routine-main" },
      h("b", { class: "routine-name" }, tr("Pulizia automatica")),
      h("span", { class: "routine-times" }, state, when, h("span", { class: "routine-where" }, tr("Integrata in Cora")))),
    icon("next"));
  const article = h("article", { class: "routine routine-builtin" }, toggle, detail);
  api(`/api/agents/${agent.id}/cleanup`).then((data) => {
    const on = data.desktopEnabled || data.spaceEnabled;
    const failed = Boolean(data.space?.error);
    state.textContent = tr(failed ? "errore" : on ? "attiva" : "spenta");
    state.className = `routine-state ${failed ? "err" : on ? "ok" : "off"}`;
    dot.className = `routine-dot ${failed ? "err" : on ? "ok" : "off"}`;
    article.classList.toggle("paused", !on);
    when.textContent = data.spaceEnabled ? tr("ogni notte alle {time}", { time: data.time }) : "";
    const rows = [];
    if (data.desktop) rows.push(h("dt", {}, "Desktop"), h("dd", {}, fmtTime(new Date(data.desktop.completed).toISOString(), true), " · ",
      tr("{count} file · {size}", { count: data.desktop.files, size: fmtBytes(data.desktop.bytes) })));
    else rows.push(h("dt", {}, "Desktop"), h("dd", {}, tr(data.desktopEnabled ? "nessun giro ancora registrato" : "spenta")));
    if (data.space?.error) rows.push(h("dt", {}, "Space"), h("dd", {}, fmtTime(data.space.at, true), " · ", raw(data.space.error)));
    else if (data.space?.backups) rows.push(h("dt", {}, "Space"), h("dd", {}, fmtTime(data.space.at, true), data.space.preview ? [" · ", tr("Anteprima")] : null, " · ",
      tr("{backups} backup di rilascio · {runs} cartelle temporanee · {size}", { backups: data.space.backups.entries, runs: data.space.runs.entries, size: fmtBytes(data.space.backups.bytes + data.space.runs.bytes) })));
    else rows.push(h("dt", {}, "Space"), h("dd", {}, tr(data.spaceEnabled ? "primo giro stanotte alle {time}" : "spenta", { time: data.time })));
    facts.replaceChildren(...rows);
  }).catch((error) => {
    state.textContent = tr("non disponibile");
    facts.replaceChildren(h("dt", {}, "Stato"), h("dd", {}, raw(error.message)));
  });
  return article;
}

async function routineTab(agent, routines) {
  const params = new URLSearchParams(location.hash.split("?")[1] || "");
  const editing = params.get("edit");
  const base = `#/agent/${agent.id}/routine`;
  let workspace, archive;
  const editor = h("div", { class: "stack", hidden: true });
  const archiveSlot = h("div", { class: "stack" });
  const createSlot = h("div", { class: "stack" });
  const closeEditor = () => { editor.hidden = true; scheduled.hidden = false; };
  const saved = () => { closeEditor(); drawTasks(); workspace.selectSection("programma"); };
  const edit = (routine) => {
    editor.replaceChildren(routineForm(agent, routine, { onCancel: closeEditor, onSaved: saved }));
    editor.hidden = false; scheduled.hidden = true;
    workspace?.selectSection("programma");
  };
  const items = () => S.data.routines.filter((routine) => routine.agentId === agent.id).sort((a, b) => Date.parse(a.nextRunAt || "9999-01-01") - Date.parse(b.nextRunAt || "9999-01-01")).map((routine) => {
    const reminder = routine.kind === "reminder";
    const [stateText, tone] = routine.running ? ["in corso", "agent"]
      : !routine.enabled ? ["in pausa", "off"]
      : routine.lastStatus ? (ROW_STATUS[routine.lastStatus] || [routine.lastStatus, ""])
      : ["mai eseguita", ""];
    const failed = tone === "err" || routine.lastVerification?.met === false;
    const detailsId = `routine-detail-${routine.id}`;
    const when = routine.nextRunAt && routine.enabled ? tr("prossima {time}", { time: shortTime(routine.nextRunAt) }) : "";
    const facts = reminder || routine.lastRunAt;
    const retry = reminder && ["blocked", "unverified", "error", "interrupted", "stopped"].includes(routine.lastStatus);
    const detail = h("div", { class: "routine-detail", id: detailsId },
      facts ? h("dl", { class: "routine-facts" },
        reminder ? [h("dt", {}, "Quando"), h("dd", {}, taskTime(routine.runAt))] : null,
        routine.lastRunAt ? [h("dt", {}, "Ultima"), h("dd", {}, fmtTime(routine.lastRunAt, true), " · ", tr(stateText))] : null) : null,
      routine.lastVerification?.reason ? h("p", { class: `task-verification${failed ? " err" : ""}` }, raw(routine.lastVerification.reason)) : null,
      h("div", { class: "routine-actions" },
        btn(retry ? "Riprova" : "Esegui", { icon: "play", cls: "sm", title: retry ? "Riprova" : "Esegui ora", disabled: routine.running, onclick: async () => {
          if (await guard(api(`/api/routines/${routine.id}/run`, { method: "POST" }), "Attività avviata")) scheduleRefresh();
        } }),
        btn("Modifica", { icon: "edit", cls: "sm", title: "Modifica", onclick: () => edit(routine) }),
        btn(routine.enabled ? "Pausa" : "Riattiva", { icon: routine.enabled ? "pause" : "power", cls: "sm", title: routine.enabled ? "Metti in pausa" : "Riattiva", onclick: async () => {
          if (await guard(api(`/api/routines/${routine.id}`, { method: "PUT", body: { enabled: !routine.enabled } }))) { await loadState(); drawTasks(); }
        } }),
        armedButton("Archivia", "Conferma archiviazione", { cls: "sm", onconfirm: async () => {
          if (await guard(api(`/api/routines/${routine.id}`, { method: "DELETE" }), "Attività archiviata")) { await loadState(); drawTasks(); }
        } })),
      h("div", { class: "routine-block" }, h("span", {}, "Compito"), h("pre", {}, raw(routine.prompt))),
      routine.lastOutput ? h("div", { class: "routine-block" }, h("span", {}, "Ultimo risultato"), h("pre", {}, raw(routine.lastOutput))) : null);
    detail.hidden = true;
    const toggle = h("button", { type: "button", class: "routine-toggle", title: "Compito e ultimo risultato", "aria-expanded": "false", "aria-controls": detailsId, onclick: () => {
      const open = toggle.getAttribute("aria-expanded") !== "true";
      toggle.setAttribute("aria-expanded", String(open));
      detail.hidden = !open;
      article.classList.toggle("open", open);
    } },
      h("span", { class: `routine-dot ${tone}`, "aria-hidden": "true" }),
      h("span", { class: "routine-main" },
        h("b", { class: "routine-name" }, raw(routine.name)),
        h("span", { class: "routine-times" },
          h("span", { class: `routine-state ${tone}` }, tr(stateText)),
          when ? h("span", {}, when) : null,
          h("span", { class: "routine-where" }, reminder ? tr("Reminder") : raw(routine.schedule), " → ", raw(channelName(routine.channelId)))),
        failed && routine.lastVerification?.reason ? h("span", { class: "routine-alert" }, raw(routine.lastVerification.reason)) : null),
      icon("next"));
    const article = h("article", { class: `routine${routine.enabled ? "" : " paused"}` }, toggle, detail);
    return article;
  });
  const taskList = h("div", { class: "routine-list" });
  const cleanup = cleanupRow(agent);
  function drawTasks() {
    const rows = items();
    taskList.replaceChildren(cleanup, ...(rows.length ? rows : [empty("clock", "Nessuna attività in programma. Apri Nuova attività per crearne una.")]));
    const tab = [...document.querySelectorAll(".tabs a")].find((node) => node.getAttribute("href") === base);
    const count = tab?.querySelector(".count");
    if (!rows.length) count?.remove();
    else if (count) count.textContent = rows.length;
    else tab?.append(h("i", { class: "count" }, rows.length));
  }
  drawTasks();
  S.taskRefresh = () => { if (taskList.isConnected) drawTasks(); };
  const scheduled = panel({ icon: "clock", cls: "routine-panel", title: "In programma", hint: "Le routine si ripetono. I reminder si archiviano dopo un successo verificato." }, taskList);
  const create = () => routineForm(agent, {}, { onSaved: () => { createSlot.replaceChildren(create()); saved(); } });
  createSlot.append(create());
  const current = params.get("view") === "archive" ? "archivio" : editing ? "programma" : route()[3];
  if (params.has("view") || editing) history.replaceState(null, "", base + "/" + (current || "programma"));
  workspace = sectionWorkspace({ title: "Routine e reminder", base, current, entries: [
    ["programma", "In programma", "clock", "Routine e reminder attivi", [scheduled, editor]],
    ["nuova", "Nuova attività", "plus", "Crea una routine o un reminder", [createSlot]],
    ["archivio", "Archivio", "book", "Esecuzioni, risultati e verifiche", [archiveSlot]],
  ], onSelect: (id) => {
    if (id !== "archivio") return;
    if (!archive) { archive = routineArchive(agent); archiveSlot.append(archive); }
    else archive.refresh();
  } });
  const routine = routines.find((item) => item.id === editing);
  if (routine) edit(routine);
  return workspace;
}

function routineArchive(agent = null) {
  const results = h("div", { class: "task-history-results", role: "status" }, h("p", { class: "muted" }, "Caricamento…"));
  const mode = h("select", { "aria-label": "Mostra" }, h("option", { value: "history" }, "Storico esecuzioni"), h("option", { value: "archive" }, "Attività archiviate"));
  const kind = h("select", { "aria-label": "Tipo di attività" }, h("option", { value: "" }, "Routine e reminder"), h("option", { value: "routine" }, "Routine"), h("option", { value: "reminder" }, "Reminder"));
  const search = h("input", { type: "search", "aria-label": "Cerca nell'archivio", placeholder: "Nome, compito o risultato", maxlength: 200 });
  const agents = h("select", { "aria-label": "Agente" }, h("option", { value: "" }, "Tutti gli agenti"), S.data.agents.map((item) => h("option", { value: item.id }, raw(item.name))));
  let offset = 0;
  let generation = 0;
  const root = panel({ icon: "book", title: "Storico", hint: "Compiti, risultati e verifiche. Una storia che resta anche dopo l'archiviazione." },
    h("form", { class: "task-history-filters", onsubmit: (event) => { event.preventDefault(); offset = 0; load(); } },
      mode, kind, agent ? null : agents, h("div", { class: "task-history-search" }, search, btn("Cerca", { icon: "search", type: "submit" }))), results);
  for (const select of [mode, kind, agents]) select.addEventListener("change", () => { offset = 0; load(); });
  async function load() {
    const current = ++generation;
    const params = new URLSearchParams({ agentId: agent?.id || agents.value, kind: kind.value, query: search.value, limit: "20", offset: String(offset) });
    results.setAttribute("aria-busy", "true");
    try {
      const data = await api(`/api/routines/${mode.value}?${params}`);
      if (!root.isConnected || current !== generation) return;
      const definitions = mode.value === "archive";
      const items = data.items.map((item) => {
        const owner = S.data.agents.find((entry) => entry.id === item.agentId);
        const status = definitions ? item.archiveReason === "completed" ? runStatus("completed") : tag("archiviata", "") : runStatus(item.status);
        return h("article", { class: "task-history-item" },
          h("header", {}, h("span", { class: "panel-ico" }, icon(item.kind === "reminder" ? "check" : "clock")),
            h("div", { class: "grow" }, h("h3", {}, raw(item.name)), h("div", { class: "row-meta" }, item.kind === "reminder" ? "Reminder" : "Routine", raw(" · "), raw(owner?.name || item.agentName || item.agentId), raw(" · "),
              h("time", {}, taskTime(item.archivedAt || item.startedAt)))), status),
          item.verification?.reason ? h("p", { class: "task-verification" }, icon(item.verification.met ? "check" : "alert"), raw(item.verification.reason)) : null,
          item.historical ? h("small", { class: "muted" }, "Esito storico: verifica del successo non disponibile.") : null,
          h("details", {}, h("summary", {}, "Compito e risultato"),
            h("p", { class: "row-meta" }, raw(channelName(item.channelId)), raw(" · "), item.runAt ? taskTime(item.runAt) : raw(item.schedule || "")),
            h("pre", {}, raw(item.prompt)), h("pre", {}, raw(item.output || item.lastOutput || tr("Nessun risultato registrato."))),
            definitions ? h("p", { class: "muted" }, item.archiveReason === "completed" ? "Archiviato automaticamente dopo la verifica." : "Archiviato senza ulteriori esecuzioni.") : null),
          !definitions && owner && (item.traceAvailable || item.verificationAvailable) ? h("div", { class: "row task-history-links" },
            item.traceAvailable ? btn("Ragionamento", { icon: "bulb", cls: "sm ghost", href: `#/agent/${item.agentId}/ragionamento/${item.traceId}` }) : null,
            item.verificationAvailable ? btn("Verifica", { icon: "check", cls: "sm ghost", href: `#/agent/${item.agentId}/ragionamento/${item.verification.traceId}` }) : null) : null);
      });
      results.replaceChildren(h("p", { class: "task-history-count" }, tr("{count} risultati", { count: data.total.toLocaleString(LOCALE) })),
        items.length ? h("div", { class: "task-history-list" }, items) : empty("book", "Nessuna attività trovata."),
        h("div", { class: "task-history-pagination" }, btn("Precedenti", { icon: "back", cls: "ghost", disabled: offset === 0, onclick: () => { offset = Math.max(0, offset - 20); load(); } }),
          h("span", { class: "muted" }, tr("Pagina {page}", { page: Math.floor(offset / 20) + 1 })), btn("Successivi", { icon: "next", cls: "ghost", disabled: offset + data.items.length >= data.total, onclick: () => { offset += 20; load(); } })));
    } catch (error) {
      if (root.isConnected && current === generation) results.replaceChildren(h("p", { class: "err-text", role: "alert" }, tr(error.message)), btn("Riprova", { icon: "refresh", onclick: load }));
    } finally { if (current === generation) results.setAttribute("aria-busy", "false"); }
  }
  load();
  root.refresh = load;
  return root;
}

function renderRoutineArchive() {
  shell([pageHead("Archivio", "La storia delle routine e dei reminder di tutti gli agenti."), routineArchive()], { title: "Archivio", back: "#/banco" });
}

async function desktopTab(agent) {
  const running = agent.box?.running;
  const outdated = agent.box?.outdated;
  const action = (name, label, iconName, cls = "sm") => btn(label, { icon: iconName, cls, title: label || ({ restart: "Riavvia", stop: "Spegni" })[name], onclick: async (event) => {
    event.currentTarget.disabled = true;
    const done = { start: "acceso", restart: "riavviato", stop: "spento", upgrade: "aggiornato" }[name];
    if (await guard(api(`/api/agents/${agent.id}/box/${name}`, { method: "POST" }), tr("Desktop {done}", { done: tr(done) }))) {
      await loadState();
      setTimeout(renderAgent, name === "stop" ? 0 : 2500);
    } else renderAgent();
  } });
  const viewer = `/box/${agent.id}/vnc.html?autoconnect=true&resize=scale&reconnect=true&reconnect_delay=2000&path=box/${agent.id}/websockify`;
  const screen = h("div", { class: "screen" });
  if (running) screen.append(h("iframe", { src: viewer, title: tr("Desktop di {name}", { name: agent.name }), allow: "clipboard-read; clipboard-write" }));
  else screen.append(h("div", { class: "off" }, icon("monitor"), h("span", { class: "label" }, S.data.boxImage.ready ? "Desktop spento" : "Immagine del desktop non ancora pronta"), S.data.boxImage.ready ? action("start", "Accendi", "power", "primary") : null));
  const desktop = panel({ icon: "monitor", title: "Desktop", hint: "Lo stesso schermo che usa lui: puoi guardare e prendere il controllo.",
    actions: running ? [btn("", { icon: "maximize", href: viewer, target: "_blank", cls: "sm", title: "Schermo intero" }), action("restart", "", "refresh"), action("stop", "", "stop", "sm danger")] : null },
  outdated && agent.box?.exists ? h("div", { class: "banner" }, icon("upgrade"), h("span", { class: "grow" }, h("b", {}, "C'è una versione nuova del desktop. "), "Aggiornandolo si riavvia; la home, Tailscale e le chiavi restano."), action("upgrade", "Aggiorna", "upgrade", "sm primary")) : null,
  h("div", { class: "monitor-frame" }, screen));
  return [desktop];
}

function agentRemoteAccessPane(agent) {
  const root = h("div", { "aria-busy": "true" }, h("p", { class: "muted", role: "status" }, "Caricamento…"));
  root.readyAccess = accessPanel(agent).then((content) => {
    root.replaceChildren(...(content ? [content] : []));
    root.setAttribute("aria-busy", "false");
  });
  return root;
}

async function accessPanel(agent) {
  if (agent.sealed) return panel({ icon: "lock", title: "Accesso remoto" },
    h("p", { class: "lead", role: "status" }, "Questo agente è sigillato, non può attivare la tailnet"));
  const data = await guard(api(`/api/agents/${agent.id}/box/access`));
  if (!data) return null;
  const tailscale = h("div", { class: "stack-sm" });
  const draw = (status) => {
    let body;
    if (status.state === "off") body = h("p", { class: "lead" }, "Accendi il desktop per collegarlo alla tailnet.");
    else if (status.state === "unavailable") body = h("p", { class: "lead" }, "Questo desktop non ha ancora Tailscale: aggiornalo.");
    else if (status.state === "Running") {
      body = [
        h("p", { class: "lead" }, "Sulla tailnet come ", h("b", {}, raw(status.host)), status.ips[0] ? raw(` (${status.ips[0]})`) : "", ". Entri con il tuo account Tailscale, senza chiavi:"),
        codeLine(`ssh agent@${status.host}`),
      ];
    } else if (status.authUrl) {
      body = [
        h("p", { class: "lead" }, "Autorizzalo con il tuo account Tailscale, poi torna qui."),
        h("div", { class: "row" },
          btn("Autorizza su Tailscale", { icon: "external", href: status.authUrl, target: "_blank", cls: "primary" }),
          btn("Fatto, controlla", { icon: "refresh", onclick: async () => draw((await guard(api(`/api/agents/${agent.id}/box/access`)))?.tailscale || status) })),
      ];
    } else {
      const connect = btn("Collega a Tailscale", { icon: "link", cls: "primary", onclick: async () => {
        connect.disabled = true;
        const next = await guard(api(`/api/agents/${agent.id}/box/tailscale`, { method: "POST" }));
        connect.disabled = false;
        if (next) draw(next);
      } });
      body = [h("p", { class: "lead" }, "Non è sulla tailnet. Collegalo: diventa un dispositivo suo, raggiungibile con SSH da ovunque tu abbia Tailscale."), h("div", { class: "row" }, connect)];
    }
    tailscale.replaceChildren(...[body].flat().filter(Boolean));
  };
  draw(data.tailscale);
  return panel({ icon: "terminal", title: "Accesso remoto", hint: "Entra nel suo computer con SSH, come utente agent." },
    h("h3", { class: "label" }, "Tailscale"),
    tailscale,
    h("h3", { class: "label" }, "Passando dalla macchina host"),
    data.ssh.ready
      ? [h("p", { class: "lead" }, "Da ogni computer che entra già nella macchina host (stesse chiavi, più quelle in Impostazioni):"), codeLine(data.ssh.command)]
      : h("p", { class: "lead" }, "Aggiorna il desktop per avere SSH."));
}

function activityTab(agent) {
  return panel({ icon: "pulse", title: "Attività", hint: "Tutto quello che ha fatto, in diretta.", cls: "teletype" }, feed(agent.id));
}

/* ---------- chat ---------- */
function stepLine(step) {
  if (step.type === "tool") return `⚙ ${step.name} ${argsSummary(step.args)}`;
  if (step.type === "thinking") return step.hidden ? tr("sta ragionando…") : step.text;
  return step.text || "";
}

function argsSummary(args) {
  const value = args && typeof args === "object" ? Object.values(args).find((item) => typeof item === "string") : "";
  return value ? value.replace(/\s+/g, " ").slice(0, 90) : "";
}

function chatFile(file) {
  const url = `/api/files/${file.id}`;
  if (/^image\//.test(file.type)) return h("a", { href: url, target: "_blank", rel: "noopener", class: "chat-file" }, h("img", { src: url, alt: file.name, loading: "lazy" }));
  if (/^audio\//.test(file.type)) return h("audio", { src: url, controls: true, preload: "metadata", class: "chat-file audio" });
  return h("a", { href: url, class: "chat-file doc" }, icon("file"), raw(file.name));
}

/* ---------- markdown ---------- */
// One pass over the inline marks. Group numbers matter: they are read in mdInline().
const MD_INLINE = [
  "(`+)([^`][\\s\\S]*?)\\1(?!`)",
  "\\[\\[([a-z0-9-]{2,60})\\]\\]",
  "(!?)\\[([^\\]\\n]{1,300})\\]\\(\\s*<?((?:https?:\\/\\/|mailto:)[^\\s)>]+)>?(?:\\s+\"[^\"\\n]*\")?\\s*\\)",
  "<((?:https?:\\/\\/|mailto:)[^>\\s]+)>",
  "(https?:\\/\\/[^\\s<>\"]+)",
  "(\\*\\*|__)(?=\\S)([\\s\\S]*?\\S)\\9(?![*_])",
  "~~(?=\\S)([\\s\\S]*?\\S)~~",
  "(\\*|_)(?=[^\\s*_])([\\s\\S]*?[^\\s\\\\])\\12(?![\\p{L}\\p{N}])",
  "\\\\([\\\\`*_{}\\[\\]()#+\\-.!|~>])",
].join("|");

function mdLink(href, label) {
  return h("a", href.startsWith("mailto:") ? { href } : { href, target: "_blank", rel: "noopener noreferrer" }, label);
}

/** Text with its line breaks kept. */
function mdText(text) {
  return String(text).split("\n").flatMap((line, index) => (index ? [h("br"), raw(line)] : [raw(line)]));
}

function mdInline(text, wiki) {
  const count = (value, char) => value.split(char).length - 1;
  const re = new RegExp(MD_INLINE, "gu");
  const out = [];
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    const at = m.index;
    let end = at + m[0].length;
    // An underscore inside a word (snake_case) is part of the word.
    if ((m[9] === "__" || m[12] === "_") && /[\p{L}\p{N}]/u.test(text[at - 1] || "")) { re.lastIndex = at + 1; continue; }
    let node;
    if (m[1]) node = h("code", {}, raw(m[2].replace(/^ (.*) $/s, "$1")));
    else if (m[3]) node = wiki ? h("a", { href: `#/brain/p/${m[3]}`, class: "brain-link" }, raw(m[3])) : raw(m[0]);
    else if (m[6]) node = mdLink(m[6], m[4] ? raw(m[5]) : mdInline(m[5], wiki));
    else if (m[7]) node = mdLink(m[7], raw(m[7].replace(/^mailto:/, "")));
    else if (m[8]) {
      // Sentence punctuation after a bare link is not part of it; a closing bracket only when unbalanced.
      let url = m[8];
      while (/[.,;:!?'»…*_]$/.test(url) || (url.endsWith(")") && count(url, ")") > count(url, "("))) url = url.slice(0, -1);
      end = at + url.length;
      re.lastIndex = end;
      node = mdLink(url, raw(url));
    } else if (m[10]) node = h("strong", {}, mdInline(m[10], wiki));
    else if (m[11]) node = h("del", {}, mdInline(m[11], wiki));
    else if (m[13]) node = h("em", {}, mdInline(m[13], wiki));
    else node = raw(m[14]);
    if (at > last) out.push(...mdText(text.slice(last, at)));
    out.push(node);
    last = end;
  }
  if (last < text.length) out.push(...mdText(text.slice(last)));
  return out;
}

function mdCode(body, lang) {
  const copy = btn("", { icon: "copy", cls: "sm ghost", title: "Copia", onclick: () => {
    navigator.clipboard?.writeText(body).then(() => toast("Copiato"), () => toast("Non riesco a copiare: selezionalo a mano", true));
  } });
  return h("div", { class: "md-pre" }, h("div", { class: "md-pre-head" }, h("span", {}, raw(lang)), copy), h("pre", {}, h("code", {}, raw(body))));
}

const MD = {
  fence: /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/,
  heading: /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/,
  rule: /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/,
  item: /^(\s*)([-*+•]|\d{1,9}[.)])\s+(.*)$/,
  quote: /^\s{0,3}>\s?(.*)$/,
  tableSep: /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/,
};

function mdCells(row) {
  return row.trim().replace(/\\\|/g, "\u0000").replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.replace(/\u0000/g, "|").trim());
}

function mdTable(lines, start, wiki) {
  const head = mdCells(lines[start]);
  const align = mdCells(lines[start + 1]).map((cell) => (/^:-+:$/.test(cell) ? "center" : /-:$/.test(cell) ? "right" : ""));
  let i = start + 2;
  const rows = [];
  while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(mdCells(lines[i++]));
  const cell = (tag, text, index) => h(tag, align[index] ? { class: `md-${align[index]}` } : {}, mdInline(text, wiki));
  return {
    node: h("div", { class: "md-table" }, h("table", {},
      h("thead", {}, h("tr", {}, head.map((text, index) => cell("th", text, index)))),
      h("tbody", {}, rows.map((row) => h("tr", {}, head.map((_, index) => cell("td", row[index] || "", index))))))),
    next: i,
  };
}

function mdList(lines, start, wiki) {
  const entries = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j += 1;
      if (j < lines.length && MD.item.test(lines[j])) { i = j; continue; }
      break;
    }
    const m = MD.item.exec(line);
    if (m && !MD.rule.test(line)) {
      const entry = { indent: m[1].replace(/\t/g, "    ").length, ordered: /\d/.test(m[2]), number: parseInt(m[2], 10), text: m[3] };
      // A numbered list after a bulleted one (or the other way round) is a list of its own.
      if (entries.length && entry.indent <= entries[0].indent && entry.ordered !== entries[0].ordered) break;
      entries.push(entry);
    }
    else if (entries.length && (/^\s{2,}\S/.test(line) || !(MD.heading.test(line) || MD.fence.test(line) || MD.quote.test(line) || MD.rule.test(line) || (line.includes("|") && MD.tableSep.test(lines[i + 1] || ""))))) entries.at(-1).text += `\n${line.trim()}`;
    else break;
    i += 1;
  }
  const newList = (entry) => h(entry.ordered ? "ol" : "ul", entry.ordered && entry.number !== 1 ? { start: entry.number } : {});
  const root = newList(entries[0]);
  const stack = [{ indent: entries[0].indent, list: root, last: null }];
  for (const entry of entries) {
    let top = stack.at(-1);
    if (entry.indent > top.indent + 1 && top.last) {
      const list = newList(entry);
      top.last.append(list);
      stack.push(top = { indent: entry.indent, list, last: null });
    } else {
      while (stack.length > 1 && entry.indent < top.indent) { stack.pop(); top = stack.at(-1); }
    }
    const task = /^\[([ xX])\]\s+(.*)$/s.exec(entry.text);
    const li = task
      ? h("li", { class: "task" }, h("input", { type: "checkbox", disabled: true, checked: task[1] !== " " }), mdInline(task[2], wiki))
      : h("li", {}, mdInline(entry.text, wiki));
    top.list.append(li);
    top.last = li;
  }
  return { node: root, next: i };
}

/**
 * Markdown as people and agents write it, built as DOM nodes: nothing in the
 * text ever becomes HTML. Headings, paragraphs with their line breaks, lists
 * (nested, numbered, with checkboxes), quotes, fenced code, tables and rules;
 * inline code, bold, italic, strikethrough, links (web and mail only) and bare
 * web addresses. With `wiki`, [[slug]] links to that page of the brain.
 */
function markdown(text, { wiki = false } = {}) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  // A numbered line breaks into a paragraph only as "1.": "2026. Poi…" stays a sentence.
  const startsBlock = (line, next) => MD.heading.test(line) || MD.fence.test(line) || MD.rule.test(line) || MD.quote.test(line)
    || (MD.item.test(line) && !/^\s*(?:\d*[02-9]|\d{2,})[.)]\s/.test(line)) || (line.includes("|") && MD.tableSep.test(next || ""));
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if (!line.trim()) { i += 1; continue; }
    if ((m = MD.fence.exec(line))) {
      const body = [];
      const close = new RegExp(`^\\s{0,3}${m[1][0] === "`" ? "`" : "~"}{${m[1].length},}\\s*$`);
      for (i += 1; i < lines.length && !close.test(lines[i]); i += 1) body.push(lines[i]);
      i += 1;
      blocks.push(mdCode(body.join("\n"), m[2]));
    } else if ((m = MD.heading.exec(line))) {
      blocks.push(h(`h${Math.min(6, m[1].length + 2)}`, {}, mdInline(m[2], wiki)));
      i += 1;
    } else if (MD.rule.test(line)) {
      blocks.push(h("hr"));
      i += 1;
    } else if (line.includes("|") && MD.tableSep.test(lines[i + 1] || "")) {
      const table = mdTable(lines, i, wiki);
      blocks.push(table.node);
      i = table.next;
    } else if (MD.quote.test(line)) {
      const inner = [];
      while (i < lines.length && (m = MD.quote.exec(lines[i]))) { inner.push(m[1]); i += 1; }
      blocks.push(h("blockquote", {}, markdown(inner.join("\n"), { wiki })));
    } else if (MD.item.test(line)) {
      const list = mdList(lines, i, wiki);
      blocks.push(list.node);
      i = list.next;
    } else {
      const paragraph = [line.trim()];
      for (i += 1; i < lines.length && lines[i].trim() && !startsBlock(lines[i], lines[i + 1]); i += 1) paragraph.push(lines[i].trim());
      blocks.push(h("p", {}, mdInline(paragraph.join("\n"), wiki)));
    }
  }
  return blocks;
}

function chatMessage(item, answer) {
  const agent = item.agentId ? S.data.agents.find((entry) => entry.id === item.agentId) : null;
  const mine = item.kind === "owner" && (!S.data.currentUser || item.authorId === S.data.currentUser.id || item.authorId === "panel");
  const text = item.voiceOnly ? "" : item.file ? item.content.replace(/\s*\[file: [^\]]*\]$/, "") : item.content;
  const choices = item.request && answer
    ? h("div", { class: "choices-row" }, (item.request.choices.length ? item.request.choices : []).map((choice) => btn(raw(choice), { cls: "sm", onclick: () => answer(choice) })), h("span", { class: "label" }, item.request.choices.length ? "oppure scrivi" : "rispondi qui sotto"))
    : null;
  return h("div", { class: `msg ${mine ? "mine" : "agent"}${item.request ? " request" : ""}`, "data-id": item.id },
    agent ? avatar(agent, "sm") : null,
    h("div", { class: "bubble", vars: agent?.color ? { "--ring": agent.color } : null },
      h("div", { class: "meta" },
        h("b", {}, raw(item.authorName)),
        h("time", {}, fmtTime(item.at)),
        item.traceId && agent ? h("a", { class: "why", href: `#/agent/${agent.id}/ragionamento/${item.traceId}`, title: "Ragionamento" }, icon("bulb"), "perché") : null),
      item.request ? h("div", { class: "request-tag" }, icon("ask"), "Richiesta") : null,
      text ? h("div", { class: "text md" }, markdown(text)) : null,
      item.file ? chatFile(item.file) : null,
      choices));
}

async function chatPanel(room, { placeholder = "Scrivi…", hint = null, isCurrent = () => true, connectLive = (listener) => { S.live = listener; } } = {}) {
  const data = await guard(api(`/api/rooms/${room}/messages`));
  if (!isCurrent()) return null;
  if (!data) return panel({ icon: "alert", title: "Chat non disponibile" });
  const seen = new Set();
  const log = h("div", { class: "chat-log", role: "log", "aria-live": "polite" });
  const working = h("div", { class: "chat-working" });
  const cards = new Map();
  // Following: the log stays at its end while it grows, until the reader scrolls up to read.
  let pinned = true;
  let frame = 0;
  const follow = (force = false) => {
    if (force) pinned = true;
    if (!pinned || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (pinned) log.scrollTop = log.scrollHeight;
    });
  };
  log.addEventListener("scroll", () => { pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 80; }, { passive: true });
  log.addEventListener("load", () => follow(), true);
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => follow()).observe(log);
  if (typeof MutationObserver !== "undefined") new MutationObserver(() => follow()).observe(log, { childList: true, subtree: true, characterData: true });
  // Sent from here: in the log at once, then confirmed by the server's copy, which carries the same clientId.
  const outbox = new Map();
  let answer = null;
  const settle = (item) => {
    const sent = item.clientId && outbox.get(item.clientId);
    if (!sent) return false;
    outbox.delete(item.clientId);
    if (seen.has(item.id)) { sent.el.remove(); return true; }
    seen.add(item.id);
    sent.el.replaceWith(chatMessage(item, (choice) => answer?.(choice)));
    return true;
  };
  const add = (item, force = false) => {
    if (settle(item) || seen.has(item.id)) return;
    seen.add(item.id);
    log.querySelector(".empty")?.remove();
    if (item.kind === "owner") log.querySelectorAll(".choices-row").forEach((row) => row.remove());
    log.append(chatMessage(item, (choice) => answer?.(choice)));
    follow(force);
  };
  const note = (trace) => {
    const agent = S.data.agents.find((entry) => entry.id === trace.agentId);
    const [label] = TRACE_STATUS[trace.status] || [trace.status];
    log.append(h("a", { class: `chat-note ${trace.status}`, href: `#/agent/${trace.agentId}/ragionamento/${trace.id}` },
      icon(trace.status === "pass" ? "next" : "alert"),
      h("span", {}, raw(`${agent?.name || "?"} ${trace.status === "pass" ? tr("passa") : `· ${tr(label)}${trace.error ? `: ${trace.error}` : ""}`}`)),
      h("b", {}, "perché ›")));
  };
  const card = (trace) => {
    if (trace.kind !== "chat" || cards.has(trace.id)) return;
    const agent = S.data.agents.find((entry) => entry.id === trace.agentId);
    const line = h("span", { class: "line" }, "sta pensando…");
    const el = h("a", { class: "working", href: `#/agent/${trace.agentId}/ragionamento/${trace.id}` },
      agent ? avatar(agent, "sm") : null,
      h("span", { class: "grow" }, h("b", {}, raw(agent?.name || "?")), line),
      h("span", { class: "typing" }, h("i"), h("i"), h("i")));
    cards.set(trace.id, { el, line });
    working.append(el);
  };
  for (const item of data.messages) add(item);
  const lastOwner = data.messages.map((item) => item.kind).lastIndexOf("owner");
  data.messages.forEach((item, index) => {
    if (item.request && index < lastOwner) log.querySelector(`[data-id="${item.id}"] .choices-row`)?.remove();
  });
  if (!data.messages.length) log.append(empty("chat", "Ancora niente qui. Scrivi tu per primo."));
  for (const trace of data.running) card(trace);

  connectLive((entry) => {
    if (entry.type === "web-message" && entry.room === room) add(entry.item);
    if (entry.type !== "trace") return;
    if (entry.event === "start" && entry.trace.channelId === room) card(entry.trace);
    if (entry.event === "step" && cards.has(entry.traceId)) cards.get(entry.traceId).line.textContent = stepLine(entry.step).slice(0, 160);
    if (entry.event === "end" && cards.has(entry.trace.id)) {
      cards.get(entry.trace.id).el.remove();
      cards.delete(entry.trace.id);
      if (entry.trace.status !== "done" && entry.trace.kind === "chat") note(entry.trace);
    }
  });

  const input = h("textarea", { class: "chat-input", rows: 1, maxlength: 3000, placeholder, enterkeyhint: "send" });
  const send = btn("", { icon: "send", type: "submit", cls: "primary send", title: "Invia" });
  const form = h("form", { class: "chat-compose" }, input, send);
  const grow = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  };
  const deliver = async (clientId, text) => {
    const sent = outbox.get(clientId);
    if (!sent) return;
    sent.el.classList.remove("failed");
    sent.el.classList.add("pending");
    sent.state.replaceChildren(tr("invio…"));
    let item = null;
    try {
      item = await api(`/api/rooms/${room}/messages`, { method: "POST", body: { text, clientId } });
    } catch (error) {
      if (outbox.get(clientId) !== sent) return;
      sent.el.classList.remove("pending");
      sent.el.classList.add("failed");
      sent.state.replaceChildren(tr("non inviato"), h("button", { type: "button", class: "retry", onclick: () => deliver(clientId, text) }, "Riprova"));
      if (error.message !== "login richiesto") toast(error.message, true);
      return;
    }
    if (item) add(item, true);
    if (S.data.requests?.some((request) => request.channelId === room)) guard(loadState()).then(drawRequests);
  };
  const submit = (preset) => {
    const text = (preset ?? input.value).trim();
    if (!text) return;
    if (preset === undefined) {
      input.value = "";
      grow();
      input.focus();
    }
    const bytes = globalThis.crypto?.getRandomValues ? crypto.getRandomValues(new Uint8Array(12)) : Array.from({ length: 12 }, () => Math.floor(Math.random() * 256));
    const clientId = `c_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    const user = S.data.currentUser;
    log.querySelector(".empty")?.remove();
    log.querySelectorAll(".choices-row").forEach((row) => row.remove());
    const el = chatMessage({ id: clientId, at: Date.now(), authorId: user?.id || "panel", authorName: user?.name || user?.email || tr("Proprietario"), kind: "owner", content: text });
    const state = h("span", { class: "send-state" });
    el.classList.add("pending");
    el.querySelector(".meta").append(state);
    outbox.set(clientId, { el, state });
    log.append(el);
    follow(true);
    deliver(clientId, text);
  };
  answer = (choice) => submit(choice);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit();
  });
  input.addEventListener("input", grow);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !matchMedia("(pointer: coarse)").matches) {
      event.preventDefault();
      submit();
    }
  });
  follow(true);
  return h("section", { class: "chat" },
    hint ? h("div", { class: "banner" }, icon("info"), h("span", {}, hint)) : null,
    log, working, form);
}

function renderSalotto() {
  S.live = null;
  const slot = h("div", { class: "chat-slot" }, skeleton("chat"));
  shell([
    pageHead(h("span", {}, "Il ", h("em", {}, "salotto")), "Tutti gli agenti in onda: risponde chi chiami con la chiocciola, @Nome."),
    requestsStrip(),
    slot,
  ], { title: "Salotto", mode: "chat", back: "#/banco" });
  chatPanel(SALOTTO, { placeholder: "Scrivi a tutti…", isCurrent: () => slot.isConnected && route()[0] === "salotto" }).then((chat) => {
    if (slot.isConnected && chat) slot.replaceChildren(chat);
  });
}

/* ---------- threads in app ---------- */
// The sidebar's latest threads: one node that lives across pages, refreshed in place.
function sideThreadHref(thread) {
  if (thread.room === "salotto") return "#/salotto";
  if (thread.room === "private") return `#/agent/${thread.agents[0]?.id}/chat`;
  if (thread.app) return `#/chat/${thread.id}`;
  return threadHref(thread.id);
}

function sideThreadPlace(thread) {
  if (thread.app) return thread.agents.map((agent) => agent.name).join(", ") || tr("In app");
  if (thread.room === "private") return tr("Chat privata");
  if (thread.room === "salotto") return tr("Tutti gli agenti");
  return threadPlace(thread);
}

function sideThreadMark(thread) {
  if (thread.room === "private" && thread.agents[0]) return avatar(S.data?.agents.find((agent) => agent.id === thread.agents[0].id) || thread.agents[0], "xs");
  const name = thread.voice ? "mic" : thread.app || thread.kind === "web" ? "chat" : thread.kind === "slack" ? "slack" : thread.kind === "telegram" ? "send" : "hash";
  return h("span", { class: `side-thread-ico${thread.app ? " in-app" : ""}` }, icon(name));
}

function sideThreads() {
  if (!S.side) {
    const list = h("div", { class: "side-thread-list" });
    const pinList = h("div", { class: "side-thread-list side-pin-list" });
    const pinHint = h("p", { class: "side-pin-hint" }, tr("Rilascia qui per fissarlo in alto"));
    const pinBox = h("div", { class: "side-pins", hidden: true }, h("div", { class: "side-threads-head" }, h("span", { class: "label" }, "Fissati")), pinHint, pinList);
    const search = h("input", { type: "search", class: "side-search", placeholder: tr("Cerca nei thread"), "aria-label": tr("Cerca nei thread"), autocomplete: "off", maxlength: "100" });
    const none = h("p", { class: "side-none", hidden: true });
    const latestHead = h("div", { class: "side-threads-head" }, h("span", { class: "label" }, "Ultimi thread"), h("a", { href: "#/thread" }, "Tutti"));
    const node = h("section", { class: "side-threads", "aria-label": tr("Ultimi thread") },
      btn("Nuovo thread", { icon: "plus", href: "#/chat/new", cls: "primary side-new" }),
      h("label", { class: "side-search-box" }, icon("search"), search),
      pinBox, latestHead, list, none);
    S.side = { node, list, pinList, pinBox, latestHead, search, none, items: null, timer: 0 };
    search.addEventListener("input", paintSideThreads);
    search.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { search.value = ""; paintSideThreads(); }
      if (event.key === "Enter") { event.preventDefault(); node.querySelector(".side-thread")?.click(); }
    });
    sideThreadDrops();
    setInterval(() => { if (!document.hidden && S.data) void refreshSideThreads(); }, 30000).unref?.();
  }
  paintSideThreads();
  if (!S.side.items && !S.side.loading) void refreshSideThreads();
  return S.side.node;
}

async function refreshSideThreads() {
  if (!S.side || S.side.loading) return;
  S.side.loading = true;
  try {
    S.side.items = (await api("/api/threads/recent?limit=200")).threads || [];
    paintSideThreads();
  } catch {} finally { S.side.loading = false; }
}

/** A message or a turn somewhere: the latest threads move, a moment later and once for a burst. */
function pingSideThreads(entry) {
  if (!S.side || !(entry.type === "web-message" || (entry.type === "trace" && ["start", "end"].includes(entry.event)))) return;
  clearTimeout(S.side.timer);
  S.side.timer = setTimeout(() => void refreshSideThreads(), 800);
}

function sidePinned() {
  return (S.side?.items || []).filter((thread) => thread.pin !== undefined).sort((a, b) => a.pin - b.pin);
}

function sideThreadRow(thread, here) {
  const href = sideThreadHref(thread);
  const active = here === href;
  const pinned = thread.pin !== undefined;
  const label = pinned ? tr("Stacca {name}", { name: thread.name }) : thread.hidden ? tr("Mostra di nuovo {name}", { name: thread.name }) : tr("Nascondi {name}", { name: thread.name });
  const row = h("div", { class: "side-row", draggable: "true", "data-id": thread.id, oncontextmenu: (event) => { event.preventDefault(); sideThreadMenu(thread, event.clientX, event.clientY); } },
    h("a", { class: `side-thread${active ? " active" : ""}${!pinned && (thread.closed || thread.hidden) ? " closed" : ""}`, href, title: thread.name, draggable: "false", "aria-current": active ? "page" : null },
      sideThreadMark(thread),
      h("span", { class: "grow" }, h("b", {}, raw(thread.name)), h("small", {}, raw(sideThreadPlace(thread)))),
      thread.working ? h("span", { class: "typing", title: tr("Sta rispondendo") }, h("i"), h("i"), h("i")) : null),
    h("button", { type: "button", class: "side-thread-hide", title: label, "aria-label": label, onclick: () => void (pinned ? pinSideThread(thread, false) : hideSideThread(thread, !thread.hidden)) }, icon(pinned ? "pin-off" : thread.hidden ? "eye" : "close")));
  row.addEventListener("dragstart", (event) => {
    closeSideThreadMenu();
    S.side.drag = { id: thread.id, pinned };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", thread.name);
    requestAnimationFrame(() => { row.classList.add("dragged"); S.side.node.classList.add("dragging"); });
  });
  row.addEventListener("dragend", () => sideDragEnd());
  return row;
}

function paintSideThreads() {
  const side = S.side;
  if (!side) return;
  if (!side.items) {
    if (!side.list.firstChild) side.list.replaceChildren(skeleton("rows"));
    return;
  }
  if (side.drag) { side.repaint = true; return; }
  const words = plainText(side.search.value).split(/\s+/).filter(Boolean);
  // Pinned threads stay on top in the person's order; a closed or hidden thread leaves the latest threads,
  // a search still finds it, and a new message brings it back.
  const pins = words.length ? [] : sidePinned();
  const open = side.items.filter((thread) => thread.pin === undefined && !thread.closed && !thread.hidden);
  const matching = (words.length ? side.items : open).filter((thread) => !words.length || words.every((word) => plainText([thread.name, thread.parentName, sideThreadPlace(thread), ...thread.agents.map((agent) => agent.name)].join(" ")).includes(word)));
  const shown = matching.slice(0, words.length ? 40 : 14);
  const here = location.hash.split("?")[0];
  // Drawn again only when what it shows changed: a refresh that brings nothing new leaves the list alone.
  const sig = JSON.stringify([pins, shown, here]);
  if (sig !== side.sig) {
    side.sig = sig;
    side.pinList.replaceChildren(...pins.map((thread) => sideThreadRow(thread, here)));
    side.list.replaceChildren(...shown.map((thread) => sideThreadRow(thread, here)));
  }
  side.pinBox.hidden = !pins.length;
  side.node.classList.toggle("has-pins", Boolean(pins.length));
  side.node.classList.toggle("no-threads", !open.length && !pins.length && !words.length);
  side.latestHead.hidden = !open.length && !words.length && Boolean(pins.length);
  side.none.hidden = Boolean(shown.length) || (!words.length && Boolean(pins.length));
  side.none.textContent = tr(words.length ? "Nessun thread con questo nome." : "Ancora nessun thread: aprine uno.");
}

/** Save the pinned order: optimistic, and back to the server's truth when it refuses. */
async function saveSidePins(body, ok) {
  paintSideThreads();
  const result = await guard(api("/api/side-threads/pinned", { method: "POST", body }), ok);
  if (!result) { void refreshSideThreads(); return; }
  const order = new Map(result.pinned.map((id, index) => [id, index]));
  for (const item of S.side.items || []) {
    if (order.has(item.id)) item.pin = order.get(item.id);
    else delete item.pin;
  }
  paintSideThreads();
}

/** Pin a thread on top of the sidebar (at index, default the end), or unpin it. */
function pinSideThread(thread, pinned, index) {
  closeSideThreadMenu();
  const item = S.side?.items?.find((entry) => entry.id === thread.id);
  if (!item) return;
  const ids = sidePinned().map((entry) => entry.id).filter((id) => id !== thread.id);
  if (pinned) { ids.splice(index ?? ids.length, 0, thread.id); delete item.hidden; }
  for (const entry of S.side.items) if (ids.includes(entry.id)) entry.pin = ids.indexOf(entry.id);
  if (!pinned) delete item.pin;
  void saveSidePins({ id: thread.id, pinned, index }, pinned ? tr("«{name}» fissato in alto", { name: thread.name }) : tr("«{name}» staccato", { name: thread.name }));
}

/** A new order for the pinned threads. */
function orderSidePins(ids) {
  for (const entry of S.side.items) if (ids.includes(entry.id)) entry.pin = ids.indexOf(entry.id);
  void saveSidePins({ ids });
}

function moveSidePin(thread, by) {
  closeSideThreadMenu();
  const ids = sidePinned().map((entry) => entry.id);
  const from = ids.indexOf(thread.id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= ids.length) return;
  ids.splice(to, 0, ...ids.splice(from, 1));
  orderSidePins(ids);
}

function sideDropMarks() {
  for (const node of S.side.node.querySelectorAll(".drop-before, .drop-after, .drop-on")) node.classList.remove("drop-before", "drop-after", "drop-on");
}

function sideDragEnd() {
  const side = S.side;
  if (!side?.drag) return;
  side.drag = null;
  side.node.classList.remove("dragging");
  side.node.querySelector(".side-row.dragged")?.classList.remove("dragged");
  sideDropMarks();
  if (side.repaint) { side.repaint = false; side.sig = ""; paintSideThreads(); }
}

/** Where a dragged thread lands among the pinned ones: before the first row whose middle is below the pointer. */
function sidePinIndex(y) {
  const rows = [...S.side.pinList.querySelectorAll(".side-row:not(.dragged)")];
  const index = rows.findIndex((row) => { const box = row.getBoundingClientRect(); return y < box.top + box.height / 2; });
  return { rows, index: index < 0 ? rows.length : index };
}

/** Drag and drop: into the pinned threads to pin or reorder, back to the latest threads to unpin. */
function sideThreadDrops() {
  const { pinBox, list, node } = S.side;
  const overPins = (event) => {
    if (!S.side.drag) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    sideDropMarks();
    const { rows, index } = sidePinIndex(event.clientY);
    if (!rows.length) pinBox.classList.add("drop-on");
    else if (index < rows.length) rows[index].classList.add("drop-before");
    else rows[rows.length - 1].classList.add("drop-after");
  };
  for (const target of [pinBox, node.querySelector(".side-search-box")]) {
    target.addEventListener("dragover", overPins);
    target.addEventListener("drop", (event) => {
      const drag = S.side.drag;
      if (!drag) return;
      event.preventDefault();
      const { index } = target === pinBox ? sidePinIndex(event.clientY) : { index: 0 };
      const thread = S.side.items.find((entry) => entry.id === drag.id);
      sideDragEnd();
      if (!thread) return;
      if (!drag.pinned) return pinSideThread(thread, true, index);
      const ids = sidePinned().map((entry) => entry.id).filter((id) => id !== drag.id);
      ids.splice(index, 0, drag.id);
      orderSidePins(ids);
    });
  }
  for (const target of [list, S.side.latestHead]) {
    target.addEventListener("dragover", (event) => {
      if (!S.side.drag?.pinned) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      sideDropMarks();
      list.classList.add("drop-on");
    });
    target.addEventListener("drop", (event) => {
      const drag = S.side.drag;
      if (!drag?.pinned) return;
      event.preventDefault();
      const thread = S.side.items.find((entry) => entry.id === drag.id);
      sideDragEnd();
      if (thread) pinSideThread(thread, false);
    });
  }
  node.addEventListener("dragleave", (event) => { if (!node.contains(event.relatedTarget)) sideDropMarks(); });
}

/** Hide a thread from the latest threads (only for this person) or show it again; a new message from someone brings it back anyway. */
async function hideSideThread(thread, hidden) {
  closeSideThreadMenu();
  const item = S.side?.items?.find((entry) => entry.id === thread.id);
  if (!item) return;
  item.hidden = hidden;
  paintSideThreads();
  if (await guard(api("/api/side-threads/hidden", { method: "POST", body: { id: thread.id, hidden } }), hidden ? tr("«{name}» nascosto dagli ultimi thread", { name: thread.name }) : tr("«{name}» di nuovo negli ultimi thread", { name: thread.name }))) return;
  item.hidden = !hidden;
  paintSideThreads();
}

function closeSideThreadMenu() {
  const menu = S.side?.menu;
  if (!menu) return;
  S.side.menu = null;
  menu.off();
  menu.node.remove();
}

/** Right click on a thread of the sidebar: a small menu at the pointer. */
function sideThreadMenu(thread, x, y) {
  closeSideThreadMenu();
  const pinned = thread.pin !== undefined;
  const count = sidePinned().length;
  const item = (name, label, onclick) => h("button", { type: "button", role: "menuitem", onclick }, icon(name), h("span", {}, tr(label)));
  const items = [
    item(pinned ? "pin-off" : "pin", pinned ? "Stacca" : "Fissa in alto", () => pinSideThread(thread, !pinned)),
    pinned && thread.pin > 0 ? item("arrow-up", "Sposta su", () => moveSidePin(thread, -1)) : null,
    pinned && thread.pin < count - 1 ? item("arrow-down", "Sposta giù", () => moveSidePin(thread, 1)) : null,
    pinned ? null : item(thread.hidden ? "eye" : "eye-off", thread.hidden ? "Mostra di nuovo" : "Nascondi", () => void hideSideThread(thread, !thread.hidden)),
  ].filter(Boolean);
  const node = h("div", { class: "side-thread-menu", role: "menu", "aria-label": thread.name }, items);
  document.body.append(node);
  const box = node.getBoundingClientRect();
  node.style.left = `${Math.max(8, Math.min(x, innerWidth - box.width - 8))}px`;
  node.style.top = `${Math.max(8, Math.min(y, innerHeight - box.height - 8))}px`;
  const away = (event) => {
    if (event.type === "keydown" && event.key !== "Escape") return;
    if (event.type === "pointerdown" && node.contains(event.target)) return;
    closeSideThreadMenu();
  };
  const listeners = [[document, "pointerdown", true], [document, "keydown", true], [window, "resize", false], [window, "hashchange", false], [window, "blur", false], [S.side.list, "scroll", false], [S.side.pinList, "scroll", false]];
  for (const [target, type, capture] of listeners) target.addEventListener(type, away, capture);
  S.side.menu = { node, off: () => { for (const [target, type, capture] of listeners) target.removeEventListener(type, away, capture); } };
  items[0].focus();
}

/** The agents of a thread to choose, one chip each with its picture. */
function agentChips(agents, chosen, onchange) {
  const box = h("div", { class: "chips app-thread-agents", role: "group", "aria-label": tr("Agenti") });
  const paint = () => box.replaceChildren(...agents.map((agent) => {
    const on = chosen.has(agent.id);
    return h("button", { type: "button", class: `chip agent-chip${on ? " on" : ""}`, "aria-pressed": String(on), disabled: !agent.enabled, title: agent.enabled ? agent.name : tr("{name} è muto", { name: agent.name }), onclick: () => {
      if (on) chosen.delete(agent.id); else chosen.add(agent.id);
      paint();
      onchange?.();
    } }, avatar(S.data.agents.find((item) => item.id === agent.id) || agent, "xs"), h("span", {}, raw(agent.name)), on ? icon("check") : null);
  }));
  paint();
  return box;
}

/** New thread in app: its agents, an optional name and the first message. */
async function renderChatNew() {
  S.live = null;
  const slot = h("div", { class: "app-thread-new-slot" }, skeleton("rows"));
  shell([pageHead("Nuovo thread", "Un thread nel pannello, senza Discord, Slack o Telegram. Scegli gli agenti: puoi invitarne altri in corsa con @Nome."), slot], { title: "Nuovo thread", back: "#/thread" });
  const data = await guard(api("/api/app-threads"));
  if (!slot.isConnected || !data) return;
  const preset = new URLSearchParams(location.hash.split("?")[1] || "").get("agent");
  const agents = data.agents;
  const chosen = new Set(agents.some((agent) => agent.id === preset) ? [preset] : agents.length === 1 ? [agents[0].id] : []);
  const name = h("input", { type: "text", placeholder: tr("Titolo (facoltativo: altrimenti il primo messaggio)"), "aria-label": tr("Titolo"), maxlength: "100" });
  const text = h("textarea", { class: "app-thread-first", rows: 4, maxlength: 3000, placeholder: tr("Scrivi il primo messaggio…"), "aria-label": tr("Primo messaggio") });
  const start = btn("Avvia il thread", { icon: "send", cls: "primary", type: "submit" });
  const paint = () => { start.disabled = !chosen.size || !text.value.trim(); };
  const chips = agentChips(agents, chosen, paint);
  text.addEventListener("input", paint);
  text.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); form.requestSubmit(); }
  });
  const form = h("form", { class: "app-thread-new", onsubmit: async (event) => {
    event.preventDefault();
    if (!chosen.size || !text.value.trim()) return;
    start.disabled = true;
    const made = await guard(api("/api/app-threads", { method: "POST", body: { name: name.value.trim(), agentIds: [...chosen] } }));
    if (!made) { paint(); return; }
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    await guard(api(`/api/rooms/${made.id}/messages`, { method: "POST", body: { text: text.value.trim(), clientId: `c_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}` } }));
    location.hash = `#/chat/${made.id}`;
    void refreshSideThreads();
  } },
  h("div", { class: "field" }, h("span", { class: "label" }, "Agenti"), agents.length ? chips : empty("users", "Nessun agente da mettere in un thread.")),
  field("Titolo", name),
  field("Messaggio", text),
  h("div", { class: "app-thread-new-foot" }, start));
  paint();
  slot.replaceChildren(panel({ icon: "chat", title: "Con chi parli", hint: "Senza @Nome scrivi a tutti gli agenti del thread." }, form));
  (agents.length > 1 && !chosen.size ? chips.querySelector("button") : text)?.focus();
}

/** A thread in app: its agents at the top, who can be invited while it runs, and the chat. */
async function renderAppThread(id) {
  S.live = null;
  const slot = h("div", { class: "chat-slot" }, skeleton("chat"));
  const head = h("div", { class: "app-thread-head" });
  shell([head, slot], { title: tr("Thread"), mode: "chat", back: "#/thread" });
  const data = await guard(api("/api/app-threads"));
  const current = () => slot.isConnected && route()[0] === "chat" && route()[1] === id;
  if (!current() || !data) return;
  let thread = data.threads.find((item) => item.id === id);
  if (!thread) {
    slot.replaceChildren(empty("chat", "Questo thread non c'è o non è tuo."));
    return;
  }
  const drawHead = () => {
    const bar = app.querySelector(".appbar h1");
    if (bar) bar.textContent = thread.name;
    const inside = new Set(thread.agents.map((agent) => agent.id));
    const others = data.agents.filter((agent) => !inside.has(agent.id) && agent.enabled);
    const invite = others.length ? h("details", { class: "app-thread-invite" },
      h("summary", { class: "btn sm" }, icon("plus"), h("span", {}, "Invita")),
      h("div", { class: "app-thread-invite-menu", role: "menu" }, others.map((agent) => h("button", { type: "button", role: "menuitem", onclick: async () => {
        const changed = await guard(api(`/api/app-threads/${id}`, { method: "PATCH", body: { agentIds: [...thread.agents.map((item) => item.id), agent.id] } }), tr("{name} è nel thread", { name: agent.name }));
        if (!changed) return;
        thread = { ...thread, agents: [...thread.agents, agent] };
        drawHead();
        void refreshSideThreads();
      } }, avatar(S.data.agents.find((item) => item.id === agent.id) || agent, "xs"), h("span", {}, raw(agent.name)))))) : null;
    head.replaceChildren(h("div", { class: "page-head" },
      h("div", { class: "page-title" },
        threadName({ ...thread, thread: true, app: true }, { link: false, heading: true, onrenamed: (name) => { thread = { ...thread, name }; void refreshSideThreads(); } }),
        h("p", { class: "app-thread-who" }, h("span", { class: "thread-agents" }, thread.agents.map((agent) => avatar(S.data.agents.find((item) => item.id === agent.id) || agent, "xs"))),
          h("span", {}, raw(thread.agents.map((agent) => agent.name).join(", "))))),
      h("div", { class: "page-actions" },
        invite,
        btn("", { icon: "bulb", cls: "sm ghost", href: threadHref(id), title: "Ragionamento" }),
        thread.closed ? null : btn("", { icon: "stop", cls: "sm ghost", title: "Chiudi il thread", onclick: async () => {
          if (!await guard(api(`/api/app-threads/${id}/close`, { method: "POST", body: {} }), "Thread chiuso")) return;
          thread = { ...thread, closed: true };
          drawHead();
          void refreshSideThreads();
        } }))));
  };
  drawHead();
  const many = thread.agents.length > 1;
  const chat = await chatPanel(id, {
    placeholder: many ? tr("Scrivi agli agenti del thread… @Nome per uno solo") : tr("Scrivi a {name}… @Nome per invitare un altro agente", { name: thread.agents[0]?.name || "" }),
    isCurrent: current,
  });
  if (!current() || !chat) return;
  slot.replaceChildren(chat);
  // An agent invited by name appears in the head once the message is in.
  const listener = S.live;
  S.live = (entry) => {
    listener?.(entry);
    if (entry.type === "web-message" && entry.room === id && entry.item.kind === "owner") {
      setTimeout(async () => {
        const fresh = await api("/api/app-threads").catch(() => null);
        const next = fresh?.threads.find((item) => item.id === id);
        if (!current() || !next) return;
        data.agents = fresh.agents;
        if (JSON.stringify([next.agents, next.name, next.closed]) !== JSON.stringify([thread.agents, thread.name, thread.closed]) && !head.contains(document.activeElement)) {
          thread = next;
          drawHead();
        }
      }, 300);
    }
  };
}

/* ---------- reasoning ---------- */
function traceWhere(trace) {
  if (trace.kind === "sleep") return tr("memoria");
  return trace.channelId ? channelName(trace.channelId) : "";
}

function duration(trace) {
  const end = trace.endedAt ? Date.parse(trace.endedAt) : Date.now();
  const seconds = Math.max(0, (end - Date.parse(trace.startedAt)) / 1000);
  return seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

/**
 * What each goal cost: every turn that worked toward it, with the tokens they used
 * in and out. A goal opens onto its own turns.
 */
/**
 * A goal and every turn that worked toward it, as one row of the Reasoning
 * list: what it cost, then, opened, its turns. The turns load when it opens.
 */
function goalGroup(agent, item) {
  const turns = h("div", { class: "goal-turns" });
  const total = item.tokensIn + item.tokensOut;
  const [label, cls] = TRACE_STATUS[item.status] || [item.status, ""];
  const row = h("details", { class: "goal-row" },
    h("summary", {},
      h("span", { class: "goal-total" }, h("b", {}, total ? shortTokens(total) : "—"), h("small", {}, "token")),
      h("span", { class: "grow" },
        h("span", { class: "row-meta" }, tag("Obiettivo", "agent"), tag(label, cls),
          raw(`${tr(item.turns === 1 ? "1 esecuzione" : "{count} esecuzioni", { count: item.turns })} · ${tr("{in} in · {out} out", { in: shortTokens(item.tokensIn), out: shortTokens(item.tokensOut) })} · ${traceWhere(item)} · ${fmtTime(item.last, true)}`)),
        usageLine(item),
        h("span", { class: "goal-text" }, raw(item.goal))),
      icon("next", "chev")),
    turns);
  row.addEventListener("toggle", async () => {
    if (!row.open || turns.childElementCount) return;
    turns.append(skeleton("rows", 2));
    const list = ((await guard(api(`/api/agents/${agent.id}/traces?${new URLSearchParams({ goal: item.goal, limit: "100" })}`))) || [])
      .filter((trace) => (trace.channelId || "") === (item.channelId || ""));
    turns.replaceChildren(h("div", { class: "rows" }, list.map((trace) => traceRow(trace))));
  });
  return row;
}

/* ---------- OpenTelemetry ---------- */
const OTEL_DOCS = "https://usecora.space/docs/#/opentelemetry";

/** An OTLP/JSON file of a turn or a thread, fetched with the panel's session. */
async function downloadOtlp(path, fileName) {
  try {
    const response = await fetch(path, { headers: { "X-Cora": "1" }, credentials: "same-origin" });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || response.statusText);
    const url = URL.createObjectURL(new Blob([await response.text()], { type: "application/json" }));
    const anchor = h("a", { href: url, download: fileName });
    document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast("File OpenTelemetry scaricato");
  } catch (error) { toast(error.message, true); }
}

const otelTraceHref = (status, otelTraceId) => status?.traceUrl && otelTraceId ? status.traceUrl.replace("{traceId}", otelTraceId) : null;

/** Where the turns go and how the export is doing; the collector's key never reaches the panel. */
function otelPanel(status) {
  if (!status) return null;
  const docs = btn("Guida", { icon: "external", cls: "sm ghost", href: OTEL_DOCS, target: "_blank" });
  const viewer = status.viewerUrl ? btn("Vedi le tracce dal vivo", { icon: "external", cls: "sm", href: status.viewerUrl, target: "_blank" }) : null;
  const download = setRow("Scarica", "Ogni turno e ogni thread si scarica come file OTLP/JSON con «Scarica OpenTelemetry», anche con l'invio spento.");
  if (!status.enabled) {
    return panel({ icon: "share", title: "OpenTelemetry", hint: "Invio dei turni a un servizio di osservabilità.", actions: docs },
      setRows(
        setRow("Invio", status.error ? tr("Configurazione non valida: {error}", { error: status.error }) : "Spento. Per inviare ogni turno a un servizio OpenTelemetry (Langfuse, Grafana, Honeycomb, Jaeger) imposta OTEL_EXPORTER_OTLP_ENDPOINT sul server e riavvia Cora.", tag(tr(status.error ? "Errore" : "Spento"), status.error ? "err" : "")),
        download));
  }
  const last = status.lastOkAt ? tr(status.exported === 1 ? "1 turno inviato · ultimo invio {time}" : "{count} turni inviati · ultimo invio {time}", { count: status.exported, time: fmtTime(status.lastOkAt, true) }) : tr("Nessun turno inviato dall'ultimo avvio: un turno parte quando finisce.");
  const where = [status.endpoint, status.environment ? tr("ambiente {name}", { name: status.environment }) : null].filter(Boolean).join(" · ");
  return panel({ icon: "share", title: "OpenTelemetry", hint: "Ogni turno finito va al servizio qui sotto, come traccia GenAI.", actions: h("span", { class: "badges" }, viewer, docs) },
    setRows(
      setRow("Invio", where, tag(tr(status.failing ? "In errore" : "Attivo"), status.failing ? "err" : "on")),
      setRow("Turni", status.lost ? tr("{text} · {lost} persi", { text: last, lost: status.lost }) : last),
      status.lastError ? setRow("Ultimo errore", tr("{error} · {time}", { error: status.lastError, time: fmtTime(status.lastErrorAt, true) })) : null,
      setRow("Contenuti", status.content ? "Inviati anche messaggi, ragionamento e risultati degli strumenti." : "Solo tempi, strumenti, token ed esito. Messaggi e risultati restano in Cora."),
      download));
}

async function tracesTab(agent, isCurrent = () => true) {
  const read = () => Promise.all([guard(api(`/api/agents/${agent.id}/traces`)), guard(api(`/api/agents/${agent.id}/goals`))]);
  const [initial, otel] = await Promise.all([read(), api("/api/otel").catch(() => null)]);
  if (!isCurrent()) return null;
  const content = h("div", { class: "reasoning-list" });
  const totals = h("span", { class: "reasoning-totals" });
  const rows = new Map();
  const paint = ([list, goals]) => {
    const groups = goals?.goals || [];
    const grouped = (trace) => trace.goal && groups.some((item) => item.goal === trace.goal && (item.channelId || "") === (trace.channelId || ""));
    const ungrouped = (list || []).filter((trace) => !grouped(trace));
    const items = [
      ...groups.map(item => ({ key: JSON.stringify([item.goal, item.channelId || ""]), at: Date.parse(item.last) || 0, item, goal: true })),
      ...ungrouped.map(item => ({ key: item.id, at: Date.parse(item.startedAt) || 0, item })),
    ].sort((a, b) => b.at - a.at);
    const next = items.map(({ key, item, goal }) => {
      let node = goal ? rows.get(key) : null;
      if (node) {
        const summary = node.querySelector("summary"), focused = document.activeElement === summary;
        const updated = goalGroup(agent, item).querySelector("summary");
        summary.replaceWith(updated);
        if (focused) updated.focus();
        for (const link of node.querySelectorAll(".row-link")) {
          const trace = (list || []).find(trace => link.getAttribute("href")?.endsWith(`/ragionamento/${trace.id}`));
          if (trace) link.replaceWith(traceRow(trace));
        }
      } else node = goal ? goalGroup(agent, item) : traceRow(item);
      rows.set(key, node);
      return node;
    });
    for (const key of rows.keys()) if (!items.some(item => item.key === key)) rows.delete(key);
    if (!next.length || content.childElementCount !== next.length || next.some((node, index) => content.children[index] !== node)) {
      content.replaceChildren(...(next.length ? next : [empty("bulb", "Ancora nessun turno registrato.")]));
    }
    const visible = [...groups, ...ungrouped];
    const spent = visible.reduce((sum, item) => sum + (item.tokensIn || 0) + (item.tokensOut || 0), 0);
    const cost = costLabel(visible);
    totals.replaceChildren(...[
      spent ? h("span", { class: "reasoning-total" }, h("b", {}, shortTokens(spent)), h("small", {}, "token")) : null,
      cost ? h("span", { class: "usage-cost" }, raw(cost)) : null,
    ].filter(Boolean));
  };
  paint(initial);
  let pending = null, refreshing = false, again = false;
  const refresh = async () => {
    if (refreshing) { again = true; return; }
    refreshing = true;
    try { const data = await read(); if (isCurrent() && data.every(Boolean)) paint(data); }
    finally { refreshing = false; if (again && isCurrent()) { again = false; pending = setTimeout(() => { pending = null; void refresh(); }, 1500); } }
  };
  S.live = (entry) => {
    if (entry.type !== "trace" || entry.event === "step" || entry.trace.agentId !== agent.id || pending) return;
    pending = setTimeout(() => { pending = null; if (isCurrent()) void refresh(); }, 1500);
  };
  const hint = "Un obiettivo raccoglie le esecuzioni di Cora. Ogni esecuzione può contenere molti passaggi del modello. I costi API si aggiornano con il consumo; i dati storici mancanti restano non disponibili.";
  return [panel({ icon: "bulb", title: "Ragionamento", hint, actions: totals }, content), otelPanel(otel)];
}

function stepEl(step, startedAt) {
  const at = h("span", { class: "at" }, `+${((step.at - startedAt) / 1000).toFixed(1)}s`);
  if (step.type === "tool") {
    return h("details", { class: `step tool${step.ok === false ? " failed" : ""}` },
      h("summary", {}, h("span", { class: "step-ico" }, icon("tool")), h("b", {}, raw(step.name)), h("span", { class: "args" }, raw(argsSummary(step.args))), h("span", { class: "ms" }, `${step.ms ?? "?"} ms${step.ok === false ? " ✗" : ""}`), at),
      h("div", { class: "label" }, "Argomenti"),
      h("pre", {}, raw(JSON.stringify(step.args, null, 2))),
      h("div", { class: "label" }, step.image ? "Risultato (più un'immagine)" : "Risultato"),
      h("pre", {}, raw(step.result || "")));
  }
  if (step.type === "thinking") {
    return h("div", { class: `step thinking${step.hidden ? " hidden" : ""}` },
      h("div", { class: "step-head" }, h("span", { class: "step-ico" }, icon("bulb")), h("b", {}, "Pensa"), at),
      h("div", { class: "body" }, step.hidden ? "Ha ragionato qui; Claude Code non ne mostra il testo." : raw(step.text)));
  }
  if (step.type === "text") return h("div", { class: "step text" }, h("div", { class: "step-head" }, h("span", { class: "step-ico" }, icon("edit")), h("b", {}, "Scrive"), at), h("div", { class: "body" }, raw(step.text)));
  return h("div", { class: "step note" }, h("div", { class: "step-head" }, h("span", { class: "step-ico" }, icon("info")), h("b", {}, "Nota"), at), h("div", { class: "body" }, raw(step.text || "")));
}

async function traceDetail(agent, traceId, isCurrent = () => true) {
  const [trace, otel] = await Promise.all([guard(api(`/api/traces/${traceId}`)), api("/api/otel").catch(() => null)]);
  if (!isCurrent()) return null;
  if (!trace) return panel({ icon: "alert", title: "Ragionamento non trovato" }, btn("Tutti i turni", { icon: "back", href: `#/agent/${agent.id}/ragionamento` }));
  const startedAt = Date.parse(trace.startedAt);
  const usageSlot = h("div", { class: "trace-usage" }, usageLine(trace), h("small", {}, raw(tr("{in} in · {out} out", { in: shortTokens(trace.tokensIn || 0), out: shortTokens(trace.tokensOut || 0) }))));
  const stepsLog = h("div", { class: "steps-log" });
  let lastHidden = false;
  const addStep = (step) => {
    if (step.type === "thinking" && step.hidden && lastHidden) return;
    lastHidden = step.type === "thinking" && Boolean(step.hidden);
    stepsLog.querySelector(".empty")?.remove();
    stepsLog.append(stepEl(step, startedAt));
  };
  trace.steps.forEach(addStep);
  if (!trace.steps.length) stepsLog.append(empty("info", trace.status === "running" ? "In attesa del primo passo…" : "Nessun passo intermedio: ha risposto direttamente."));
  if (trace.status === "running") {
    S.live = (entry) => {
      if (entry.type !== "trace") return;
      if (entry.event === "step" && entry.traceId === trace.id) addStep(entry.step);
      if (entry.event === "usage" && entry.trace.id === trace.id) usageSlot.replaceChildren(
        usageLine(entry.trace), h("small", {}, raw(tr("{in} in · {out} out", { in: shortTokens(entry.trace.tokensIn || 0), out: shortTokens(entry.trace.tokensOut || 0) }))));
      if (entry.event === "end" && entry.trace.id === trace.id) renderAgent();
    };
  }
  const [label, cls] = TRACE_STATUS[trace.status] || [trace.status, ""];
  const otelHref = otel?.enabled && trace.status !== "running" ? otelTraceHref(otel, trace.otelTraceId) : null;
  const otelActions = h("div", { class: "page-actions trace-otel" },
    btn("Scarica OpenTelemetry", { icon: "download", cls: "sm ghost", disabled: trace.status === "running", title: trace.status === "running" ? "Disponibile quando il turno finisce" : null, onclick: () => downloadOtlp(`/api/traces/${trace.id}/otlp`, `${trace.id}.otlp.json`) }),
    otelHref ? btn("Apri nel servizio OpenTelemetry", { icon: "external", cls: "sm ghost", href: otelHref, target: "_blank" }) : null);
  const answer = trace.status === "error"
    ? h("p", { class: "err-text" }, raw(trace.error))
    : h("div", { class: "answer" }, trace.output ? raw(trace.output) : trace.status === "running" ? "…" : "(niente)");
  return [
    btn("Tutti i turni", { icon: "back", href: `#/agent/${agent.id}/ragionamento`, cls: "ghost sm back-link" }),
    panel({ icon: trace.kind === "sleep" ? "moon" : trace.kind === "routine" ? "clock" : "chat", title: `${tr(TRACE_KIND[trace.kind] || trace.kind)} · ${traceWhere(trace)}`, hint: tr("{time} · {duration} · {count} passi", { time: fmtTime(trace.startedAt, true), duration: duration(trace), count: trace.steps.length }),
      actions: h("span", { class: "badges" }, tag(label, cls), tag(modelLabel(trace.model, { short: true }))) },
      usageSlot,
      h("h3", { class: "label" }, "Passi"),
      stepsLog,
      h("h3", { class: "label" }, trace.status === "pass" ? "Risposta (ha deciso di passare)" : "Risposta"),
      answer,
      otelActions),
    panel({ icon: "eye", title: "Cosa ha ricevuto", hint: "Il contesto del turno e le istruzioni di sistema." },
      h("details", { class: "raw" }, h("summary", {}, icon("chat"), h("span", {}, "Contesto del turno")), h("pre", {}, raw(trace.prompt))),
      h("details", { class: "raw" }, h("summary", {}, icon("shield"), h("span", {}, "Istruzioni di sistema")), h("pre", {}, raw(trace.system)))),
  ];
}

/* ---------- language ---------- */
/** The language: of the panel on this device, and of the agents' automatic messages. Saved at once. */
function languagePanel() {
  const choose = h("div", { class: "segmented", role: "group", "aria-label": tr("Lingua") }, Object.entries(LANGS).map(([code, label]) => h("button", { type: "button", class: code === LANG ? "on" : "", "aria-pressed": String(code === LANG), onclick: async () => {
    if (code === LANG) return;
    if (await saveSettings({ language: code })) setLanguage(code);
  } }, raw(label))));
  return panel({ icon: "globe", title: "Lingua", hint: "Gli agenti rispondono comunque nella lingua in cui scrivi." },
    setRows(setRow("Lingua del pannello", "Del pannello su questo dispositivo, e dei messaggi automatici degli agenti.", choose)));
}

/* ---------- notifications ---------- */
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isInstalled = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

function urlKey(base64) {
  const raw = atob(base64.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

async function currentSubscription() {
  const registration = await navigator.serviceWorker?.getRegistration();
  return registration ? registration.pushManager.getSubscription() : null;
}

function notificationsPanel() {
  const body = h("div", {}, setRows(setRow("Su questo dispositivo", "Controllo…")));
  const draw = async () => {
    const push = S.data.push || {};
    let text;
    let actions = null;
    if (!push.enabled) text = "Le notifiche non sono ancora configurate sul server.";
    else if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      text = isIos() ? "Su iPhone: tocca Condividi → «Aggiungi alla schermata Home», poi apri Cora da lì e torna qui." : "Questo browser non supporta le notifiche push.";
    } else if (isIos() && !isInstalled()) {
      text = "Su iPhone le notifiche funzionano solo dall'app: Condividi → «Aggiungi alla schermata Home», poi apri Cora da lì.";
    } else if (Notification.permission === "denied") {
      text = "Le notifiche sono bloccate per Cora: riattivale dalle impostazioni del telefono o del browser.";
    } else {
      const subscription = await currentSubscription().catch(() => null);
      if (subscription) {
        text = h("span", {}, "Attive su questo dispositivo", push.devices > 1 ? tr(" (e su altri {count})", { count: push.devices - 1 }) : "", ".");
        actions = [
          btn("Prova", { icon: "bell", onclick: () => guard(api("/api/push/test", { method: "POST" }), "Notifica inviata") }),
          btn("Disattiva qui", { icon: "close", cls: "ghost", onclick: async () => {
            await guard(api("/api/push/unsubscribe", { method: "POST", body: { endpoint: subscription.endpoint } }));
            await subscription.unsubscribe().catch(() => {});
            await loadState();
            draw();
          } }),
        ];
      } else {
        text = "Ti arrivano le richieste degli agenti, i loro avvisi e le risposte quando il pannello è chiuso.";
        actions = btn("Attiva le notifiche", { icon: "bell", cls: "primary", onclick: () => enableNotifications().then(draw) });
      }
    }
    body.replaceChildren(setRows(setRow("Su questo dispositivo", text, actions)));
  };
  draw();
  return panel({ icon: "bell", title: "Notifiche", hint: "Gli agenti ti scrivono sul telefono quando serve te." }, body);
}

async function enableNotifications() {
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") throw new Error("permesso negato");
    const registration = await navigator.serviceWorker.register(panelWorker);
    await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlKey(S.data.push.publicKey) });
    await api("/api/push/subscribe", { method: "POST", body: { subscription: subscription.toJSON(), device: navigator.userAgent } });
    await loadState();
    toast("Notifiche attive");
  } catch (error) {
    toast(tr("Notifiche: {error}", { error: tr(error.message) }), true);
  }
}

/* ---------- shared instruction context ---------- */
/* ---------- company brain ---------- */
const BRAIN_KINDS_LABEL = { client: "Cliente", project: "Progetto", person: "Persona", decision: "Decisione", procedure: "Procedura", topic: "Tema" };
const BRAIN_KINDS_PLURAL = { client: "Clienti", project: "Progetti", person: "Persone", decision: "Decisioni", procedure: "Procedure", topic: "Temi" };
const BRAIN_ACTIONS = { create: "Pagina nuova", update: "Modificata", archive: "Archiviata", restore: "Ripristinata", revert: "Annullata" };
const BRAIN_REVIEWS = { pending: "Da rivedere", flagged: "Da verificare", approved: "Approvata", reverted: "Annullata" };

/** Who wrote a brain revision, in the panel's words. */
function brainAuthor(author) {
  if (author === "librarian") return "il bibliotecario";
  if (String(author).startsWith("owner:")) return raw(author.slice(6));
  return raw(author);
}

/** A page's text: markdown, with [[slug]] as links to the other pages; nothing in it becomes HTML. */
function brainText(text) {
  return h("div", { class: "brain-text md" }, markdown(text, { wiki: true }));
}

/** The lines a change took out and put in, as the review shows them. */
function brainDiff(before, after) {
  const a = String(before || "").split("\n");
  const b = String(after || "").split("\n");
  const table = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) for (let j = b.length - 1; j >= 0; j -= 1) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const rows = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { rows.push(["same", a[i]]); i += 1; j += 1; }
    else if (j < b.length && (i >= a.length || table[i][j + 1] >= table[i + 1][j])) { rows.push(["add", b[j]]); j += 1; }
    else { rows.push(["del", a[i]]); i += 1; }
  }
  return h("div", { class: "brain-diff" }, rows.filter(([, line]) => line.trim()).map(([kind, line]) => h("div", { class: `diff-${kind}` }, h("span", { "aria-hidden": "true" }, kind === "add" ? "+" : kind === "del" ? "−" : " "), raw(line))));
}

function brainSources(sources) {
  if (!sources?.length) return null;
  return h("ul", { class: "brain-sources" }, sources.map((source) => h("li", {},
    h("span", { class: "brain-source-who" }, source.author ? raw(source.author) : source.type === "memory" ? "ricordo condiviso" : "qualcuno"),
    h("small", {}, raw([source.channel, source.at ? fmtTime(source.at, true) : ""].filter(Boolean).join(" · "))),
    source.quote ? h("q", {}, raw(source.quote)) : null)));
}

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) if (value !== null && value !== undefined && value !== false) el.setAttribute(key, String(value));
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}

const plainText = (text) => String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/**
 * The brain as a map: pages as nodes in their kind's colour, sized by how many
 * pages they touch; a [[link]] is a line, a title named without one a dashed
 * line. The layout is a small force simulation with no library: every page
 * pushes the others away, linked pages pull together, and a light pull to the
 * centre keeps loose pages in view. Returns the element and `filter()`.
 */
function brainMap(graph) {
  const nodes = graph.nodes.map((node) => ({ ...node, degree: 0, links: new Set(), x: 0, y: 0, vx: 0, vy: 0, fixed: false, hit: true }));
  const bySlug = new Map(nodes.map((node) => [node.slug, node]));
  const edges = graph.edges.map((edge) => ({ ...edge, a: bySlug.get(edge.source), b: bySlug.get(edge.target) })).filter((edge) => edge.a && edge.b);
  for (const edge of edges) {
    edge.a.degree += 1;
    edge.b.degree += 1;
    edge.a.links.add(edge.b.slug);
    edge.b.links.add(edge.a.slug);
  }
  // The hubs start in the middle, the rest on a sunflower spiral around them: the same map every time.
  nodes.sort((a, b) => b.degree - a.degree || a.title.localeCompare(b.title));
  nodes.forEach((node, index) => {
    const radius = 18 * Math.sqrt(0.5 + index);
    const angle = index * Math.PI * (3 - Math.sqrt(5));
    node.x = radius * Math.cos(angle);
    node.y = radius * Math.sin(angle);
    node.r = 9 + 3.2 * Math.sqrt(node.degree);
  });

  const edgeLayer = svgEl("g", { class: "edges" });
  const nodeLayer = svgEl("g", { class: "nodes" });
  const world = svgEl("g", {}, edgeLayer, nodeLayer);
  const svg = svgEl("svg", { class: "brain-map-svg", role: "group", "aria-label": tr("Mappa del brain") }, world);
  for (const edge of edges) edge.el = edgeLayer.appendChild(svgEl("line", { class: `edge ${edge.kind}` }));
  const owner = new Map();
  for (const node of nodes) {
    const label = node.title.length > 30 ? `${node.title.slice(0, 29)}…` : node.title;
    node.el = svgEl("g", { class: `node kind-${node.kind}`, tabindex: 0, role: "button", "aria-label": `${node.title}, ${tr(BRAIN_KINDS_LABEL[node.kind] || node.kind)}` },
      node.pending ? svgEl("circle", { class: "ring", r: (node.r + 4).toFixed(1) }) : null,
      svgEl("circle", { class: "disc", r: node.r.toFixed(1) }),
      svgEl("circle", { class: "core", r: Math.max(2, node.r * 0.28).toFixed(1) }),
      svgEl("text", { class: "name", y: node.r.toFixed(1), dy: "1.25em" }, label));
    node.name = node.el.querySelector(".name");
    owner.set(node.el, node);
    nodeLayer.append(node.el);
  }

  /* ---------- the simulation ---------- */
  let alpha = 1;
  // The map takes the well's shape: on a wide screen the pull to the centre is weaker across than down, on a phone the other way round.
  const gravity = { x: 0.04, y: 0.07 };
  const shape = () => {
    const ratio = Math.min(2.5, Math.max(0.5, (svg.clientWidth || 16) / (svg.clientHeight || 10)));
    gravity.x = 0.07 / ratio ** 1.3;
  };
  const tick = () => {
    for (let i = 0; i < nodes.length; i += 1) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j += 1) {
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let l2 = dx * dx + dy * dy;
        if (l2 > 400000) continue;
        if (l2 < 0.01) { dx = (i - j) * 0.1; dy = 0.1; l2 = dx * dx + dy * dy; }
        const push = (240 * alpha) / l2;
        a.vx -= dx * push; a.vy -= dy * push;
        b.vx += dx * push; b.vy += dy * push;
        const room = a.r + b.r + 24;
        if (l2 < room * room) {
          const l = Math.sqrt(l2);
          const overlap = ((room - l) / l) * 0.35;
          a.vx -= dx * overlap; a.vy -= dy * overlap;
          b.vx += dx * overlap; b.vy += dy * overlap;
        }
      }
    }
    for (const { a, b, kind } of edges) {
      const dx = b.x + b.vx - a.x - a.vx;
      const dy = b.y + b.vy - a.y - a.vy;
      const l = Math.sqrt(dx * dx + dy * dy) || 1;
      const pull = ((l - (kind === "link" ? 95 : 140)) / l) * alpha * ((kind === "link" ? 0.8 : 0.3) / Math.min(a.degree, b.degree)) * 0.5;
      a.vx += dx * pull; a.vy += dy * pull;
      b.vx -= dx * pull; b.vy -= dy * pull;
    }
    for (const node of nodes) {
      if (node.fixed) { node.vx = 0; node.vy = 0; continue; }
      node.vx = (node.vx - node.x * gravity.x * alpha) * 0.6;
      node.vy = (node.vy - node.y * gravity.y * alpha) * 0.6;
      node.x += node.vx;
      node.y += node.vy;
    }
    alpha *= 0.977;
  };
  const draw = () => {
    for (const { el, a, b } of edges) {
      el.setAttribute("x1", a.x.toFixed(1)); el.setAttribute("y1", a.y.toFixed(1));
      el.setAttribute("x2", b.x.toFixed(1)); el.setAttribute("y2", b.y.toFixed(1));
    }
    for (const node of nodes) node.el.setAttribute("transform", `translate(${node.x.toFixed(1)} ${node.y.toFixed(1)})`);
    declutter();
  };
  // Names that would overlap on screen: the better-linked page keeps its name, and the chosen page and its neighbours always do.
  const byWeight = [...nodes].sort((a, b) => b.degree - a.degree);
  const declutter = () => {
    if (!svg.isConnected) return;
    const placed = [];
    const overlaps = (box, other) => box[0] < other[2] && box[2] > other[0] && box[1] < other[3] && box[3] > other[1];
    // Every disc is in the way of the other pages' names.
    const discs = nodes.map((node) => {
      const x = node.x * view.k + view.x;
      const y = node.y * view.k + view.y;
      const r = node.r * view.k;
      return { node, box: [x - r, y - r, x + r, y + r] };
    });
    const first = selected ? [selected, ...byWeight.filter((node) => selected.links.has(node.slug))] : [];
    for (const node of [...first, ...byWeight.filter((node) => !first.includes(node))]) {
      node.width ||= node.name.getComputedTextLength() * view.k;
      const x = node.x * view.k + view.x;
      const y = (node.y + node.r) * view.k + view.y;
      const box = [x - node.width / 2 - 3, y + 2, x + node.width / 2 + 3, y + 18];
      const free = node === selected || (!placed.some((other) => overlaps(box, other)) && !discs.some((disc) => disc.node !== node && overlaps(box, disc.box)));
      node.name.style.display = free ? "" : "none";
      if (free) placed.push(box);
    }
  };

  /* ---------- the view: pan, zoom, fit ---------- */
  const view = { k: 1, x: 0, y: 0 };
  let touched = false;
  const apply = () => {
    world.setAttribute("transform", `translate(${view.x.toFixed(1)} ${view.y.toFixed(1)}) scale(${view.k.toFixed(3)})`);
    // Names keep their size on screen: zooming in spreads the pages, not the letters.
    svg.style.setProperty("--k", view.k.toFixed(3));
    declutter();
  };
  const fit = () => {
    const width = svg.clientWidth;
    const height = svg.clientHeight;
    if (!width || !height || !nodes.length) return;
    let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const node of nodes) {
      minX = Math.min(minX, node.x - node.r); maxX = Math.max(maxX, node.x + node.r);
      minY = Math.min(minY, node.y - node.r); maxY = Math.max(maxY, node.y + node.r);
    }
    // Screen room for the names on the sides and below, and for the legend on top.
    const k = Math.min(1.6, Math.max(0.2, Math.min((width - 170) / Math.max(maxX - minX, 1), (height - 120) / Math.max(maxY - minY, 1))));
    view.k = k;
    view.x = width / 2 - (k * (minX + maxX)) / 2;
    view.y = (height + 36) / 2 - (k * (minY + maxY)) / 2;
    apply();
  };
  const zoomAt = (px, py, factor) => {
    const k = Math.min(3, Math.max(0.2, view.k * factor));
    view.x = px - ((px - view.x) * k) / view.k;
    view.y = py - ((py - view.y) * k) / view.k;
    view.k = k;
    apply();
  };
  let frame = 0;
  let frames = 0;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const run = () => {
    if (frame) return;
    const step = () => {
      if (!frames) shape();
      frames += 1;
      tick();
      if (alpha > 0.3) tick();
      draw();
      if (!touched) fit();
      frame = alpha > 0.005 && (svg.isConnected || frames < 10) ? requestAnimationFrame(step) : 0;
    };
    frame = requestAnimationFrame(step);
  };

  /* ---------- selection and the card ---------- */
  const card = h("div", { class: "brain-map-card", hidden: true, "aria-live": "polite" });
  let selected = null;
  const select = (node) => {
    selected = node;
    svg.classList.toggle("focus", Boolean(node));
    for (const other of nodes) {
      other.el.classList.toggle("on", Boolean(node) && (other === node || node.links.has(other.slug)));
      other.el.classList.toggle("picked", other === node);
    }
    for (const edge of edges) edge.el.classList.toggle("on", Boolean(node) && (edge.a === node || edge.b === node));
    declutter();
    if (!node) { card.hidden = true; return; }
    const linked = [...node.links].map((slug) => bySlug.get(slug)).sort((a, b) => b.degree - a.degree);
    card.replaceChildren(
      h("div", { class: "row" }, badge(BRAIN_KINDS_LABEL[node.kind] || raw(node.kind)), node.pending ? badge("Da rivedere", "warn") : null, h("span", { class: "spacer" }),
        btn("", { icon: "close", cls: "sm ghost", title: "Chiudi", onclick: () => select(null) })),
      h("b", {}, raw(node.title)),
      node.summary ? h("p", {}, raw(node.summary)) : null,
      h("small", {}, linked.length === 1 ? tr("1 pagina collegata") : tr("{count} pagine collegate", { count: linked.length })),
      linked.length ? h("div", { class: "chips" }, linked.slice(0, 12).map((other) => h("button", { type: "button", class: "chip", onclick: () => select(other) }, raw(other.title)))) : null,
      h("div", { class: "row" }, h("span", { class: "spacer" }), btn("Apri la pagina", { icon: "next", cls: "sm primary", href: `#/brain/p/${node.slug}` })));
    card.hidden = false;
    reveal(node);
  };
  // A page the card would cover glides into the free part of the well, above the card.
  let glide = 0;
  const reveal = (node) => {
    const width = svg.clientWidth;
    const room = svg.getBoundingClientRect();
    const cardTop = card.getBoundingClientRect().top - room.top;
    const cardRight = card.getBoundingClientRect().right - room.left;
    const x = node.x * view.k + view.x;
    const y = node.y * view.k + view.y;
    const covered = y + node.r * view.k > cardTop - 12 && (cardRight > width - 40 || x - node.r * view.k < cardRight + 12);
    if (!covered && y > 60) return;
    const target = { x: view.x + width / 2 - x, y: view.y + Math.max(70, cardTop / 2) - y };
    const from = { x: view.x, y: view.y };
    const started = performance.now();
    touched = true;
    cancelAnimationFrame(glide);
    const step = (now) => {
      const t = reduced ? 1 : Math.min(1, (now - started) / 320);
      const ease = 1 - (1 - t) ** 3;
      view.x = from.x + (target.x - from.x) * ease;
      view.y = from.y + (target.y - from.y) * ease;
      apply();
      if (t < 1) glide = requestAnimationFrame(step);
    };
    glide = requestAnimationFrame(step);
  };
  const open = (node) => { location.hash = `#/brain/p/${node.slug}`; };

  /* ---------- pointer, wheel and keys ---------- */
  const pointers = new Map();
  let drag = null;
  let pinch = null;
  let lastTap = { node: null, at: 0 };
  const local = (event) => {
    const box = svg.getBoundingClientRect();
    return [event.clientX - box.left, event.clientY - box.top];
  };
  svg.addEventListener("pointerdown", (event) => {
    if (event.button > 0) return;
    try { svg.setPointerCapture(event.pointerId); } catch {}
    pointers.set(event.pointerId, local(event));
    if (pointers.size === 2) {
      const [p, q] = [...pointers.values()];
      pinch = { distance: Math.hypot(p[0] - q[0], p[1] - q[1]) || 1, k: view.k, x: view.x, y: view.y, mid: [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2] };
      drag = null;
      return;
    }
    const node = owner.get(event.target.closest?.(".node")) || null;
    drag = { node, start: local(event), moved: false, viewX: view.x, viewY: view.y };
  });
  svg.addEventListener("pointermove", (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, local(event));
    if (pinch && pointers.size === 2) {
      touched = true;
      const [p, q] = [...pointers.values()];
      const k = Math.min(3, Math.max(0.2, (pinch.k * (Math.hypot(p[0] - q[0], p[1] - q[1]) || 1)) / pinch.distance));
      const mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
      view.x = mid[0] - ((pinch.mid[0] - pinch.x) * k) / pinch.k;
      view.y = mid[1] - ((pinch.mid[1] - pinch.y) * k) / pinch.k;
      view.k = k;
      apply();
      return;
    }
    if (!drag) return;
    const [x, y] = local(event);
    if (!drag.moved && Math.hypot(x - drag.start[0], y - drag.start[1]) < 5) return;
    drag.moved = true;
    touched = true;
    if (drag.node) {
      drag.node.fixed = true;
      drag.node.x = (x - view.x) / view.k;
      drag.node.y = (y - view.y) / view.k;
      alpha = Math.max(alpha, 0.25);
      draw();
      run();
    } else {
      svg.classList.add("grabbing");
      view.x = drag.viewX + x - drag.start[0];
      view.y = drag.viewY + y - drag.start[1];
      apply();
    }
  });
  const release = (event) => {
    if (!pointers.delete(event.pointerId)) return;
    if (pointers.size < 2) pinch = null;
    svg.classList.remove("grabbing");
    if (drag && !drag.moved) {
      const now = Date.now();
      if (drag.node && lastTap.node === drag.node && now - lastTap.at < 400) open(drag.node);
      else select(drag.node);
      lastTap = { node: drag.node, at: now };
    }
    if (drag?.node) drag.node.fixed = false;
    drag = null;
  };
  svg.addEventListener("pointerup", release);
  svg.addEventListener("pointercancel", release);
  svg.addEventListener("wheel", (event) => {
    event.preventDefault();
    touched = true;
    const [x, y] = local(event);
    zoomAt(x, y, Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015)));
  }, { passive: false });
  svg.addEventListener("keydown", (event) => {
    const node = owner.get(event.target.closest?.(".node"));
    if (event.key === "Escape") { select(null); return; }
    if (!node || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    if (selected === node) open(node);
    else select(node);
  });

  const tools = h("div", { class: "brain-map-tools" },
    btn("", { icon: "plus", cls: "sm", title: "Avvicina", onclick: () => { touched = true; zoomAt(svg.clientWidth / 2, svg.clientHeight / 2, 1.3); } }),
    btn("", { icon: "minus", cls: "sm", title: "Allontana", onclick: () => { touched = true; zoomAt(svg.clientWidth / 2, svg.clientHeight / 2, 1 / 1.3); } }),
    btn("", { icon: "maximize", cls: "sm", title: "Mostra tutto", onclick: () => { touched = false; fit(); } }));
  const counts = new Map();
  for (const node of nodes) counts.set(node.kind, (counts.get(node.kind) || 0) + 1);
  const legend = h("div", { class: "brain-map-legend", "aria-hidden": "true" },
    Object.keys(BRAIN_KINDS_PLURAL).filter((kind) => counts.has(kind)).map((kind) => h("span", { class: `kind-${kind}` }, h("i"), BRAIN_KINDS_PLURAL[kind], h("em", {}, String(counts.get(kind))))),
    edges.length ? h("span", { class: "lines" }, h("i", { class: "line" }), "collegamento") : null,
    edges.some((edge) => edge.kind === "mention") ? h("span", { class: "lines" }, h("i", { class: "line mention" }), "citazione") : null);
  const element = h("div", { class: "brain-map" }, svg, legend, tools, card,
    h("div", { class: "brain-map-hint" }, "Trascina per spostarti · rotella per lo zoom · doppio clic apre"));
  new ResizeObserver(() => { if (!touched) fit(); }).observe(svg);
  if (reduced) {
    requestAnimationFrame(() => {
      shape();
      while (alpha > 0.005) tick();
      draw();
      fit();
    });
  } else {
    draw();
    run();
  }
  return {
    element,
    /** Dim what does not match a kind or a search, without moving anything. */
    filter({ kind = "", query = "" } = {}) {
      const words = plainText(query).trim();
      for (const node of nodes) {
        node.hit = (!kind || node.kind === kind) && (!words || plainText(`${node.title} ${node.summary}`).includes(words));
        node.el.classList.toggle("dim", !node.hit);
      }
      for (const edge of edges) edge.el.classList.toggle("dim", !(edge.a.hit && edge.b.hit));
      if (selected && !selected.hit) select(null);
    },
  };
}

const BRAIN_TZ = () => S.data?.timezone || "Europe/Rome";
/** The calendar day (YYYY-MM-DD) an instant falls on in the instance's time zone. */
function brainDayOf(at) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: BRAIN_TZ(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
}
function brainShiftDay(day, by) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + by)).toISOString().slice(0, 10);
}
/** The instant a calendar day starts in the instance's time zone, daylight saving included. */
function brainDayStart(day) {
  const [y, m, d] = day.split("-").map(Number), wall = Date.UTC(y, m - 1, d);
  const offset = (at) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: BRAIN_TZ(), hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(at)).map((part) => [part.type, part.value]));
    return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second) - at;
  };
  return new Date(wall - offset(wall - offset(wall)));
}
function brainDayLabel(day, short = false) {
  const [y, m, d] = day.split("-").map(Number);
  const text = new Intl.DateTimeFormat(LOCALE, { timeZone: "UTC", ...(short ? { weekday: "short", day: "numeric", month: "short" } : { weekday: "long", day: "numeric", month: "long", year: "numeric" }) }).format(new Date(Date.UTC(y, m - 1, d)));
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Brain → Diario: one day of the brain, the page changes and the notes each agent left. */
function brainDiary({ day: initial = "", onDay = () => {} } = {}) {
  const element = h("div", { class: "brain-diary stack" });
  let day = initial, who = "", data = null, ticket = 0;
  const today = () => brainDayOf(Date.now());
  function go(next) { day = next >= today() ? "" : next; who = ""; onDay(day); load(); }
  function head(current) {
    const now = today();
    const picker = h("input", { type: "date", class: "brain-diary-pick", value: current, max: now, "aria-label": tr("Scegli il giorno"), onchange: (event) => { if (/^\d{4}-\d{2}-\d{2}$/.test(event.target.value)) go(event.target.value); } });
    return h("div", { class: "brain-diary-head" },
      btn("", { icon: "back", cls: "ghost", title: tr("Giorno prima"), "aria-label": tr("Giorno prima"), onclick: () => go(brainShiftDay(current, -1)) }),
      h("div", { class: "grow brain-diary-day" }, h("b", {}, raw(brainDayLabel(current))), h("small", {}, current === now ? tr("Oggi") : current === brainShiftDay(now, -1) ? tr("Ieri") : "")),
      picker,
      btn("", { icon: "next", cls: "ghost", title: tr("Giorno dopo"), "aria-label": tr("Giorno dopo"), disabled: current >= now, onclick: () => go(brainShiftDay(current, 1)) }),
      current < now ? btn("Oggi", { cls: "ghost", onclick: () => go(now) }) : null);
  }
  const whoOf = (change) => [...new Set([...(change.author && change.author !== "librarian" ? [change.author] : []), ...change.sources.map((source) => source.author).filter(Boolean)])];
  function draw(current) {
    const { changes, notes } = data;
    const people = [...new Set([...notes.map((note) => note.author || tr("Senza nome")), ...changes.flatMap(whoOf)])].sort((a, b) => a.localeCompare(b));
    const shownChanges = who ? changes.filter((change) => whoOf(change).includes(who)) : changes;
    const shownNotes = who ? notes.filter((note) => (note.author || tr("Senza nome")) === who) : notes;
    const count = (action) => changes.filter((change) => action.includes(change.action)).length;
    const summary = [[count(["create", "restore"]), "{count} aggiunte"], [count(["update"]), "{count} modificate"], [count(["archive", "revert"]), "{count} tolte"], [notes.length, "{count} note"]]
      .filter(([value]) => value).map(([value, text]) => tr(text, { count: value }));
    const jump = (at, label, name) => at ? btn(tr(label, { day: brainDayLabel(brainDayOf(at), true) }), { icon: name, cls: "sm ghost", onclick: () => go(brainDayOf(at)) }) : null;
    const jumps = h("div", { class: "row brain-diary-jumps" },
      data.before && brainDayOf(data.before) !== brainShiftDay(current, -1) ? jump(data.before, "Attività precedente: {day}", "back") : null,
      h("span", { class: "spacer" }),
      data.after && brainDayOf(data.after) !== brainShiftDay(current, 1) ? jump(data.after, "Attività seguente: {day}", "next") : null);
    if (!changes.length && !notes.length) {
      element.replaceChildren(head(current), empty("book", tr("Niente di nuovo nel brain in questo giorno.")), jumps);
      return;
    }
    const filter = people.length > 1 ? h("div", { class: "chips", role: "group", "aria-label": tr("Chi") },
      [["", tr("Tutti")], ...people.map((name) => [name, raw(name)])].map(([key, label]) => h("button", { type: "button", class: `chip${who === key ? " on" : ""}`, "aria-pressed": String(who === key), onclick: () => { who = key; draw(current); } }, label))) : null;
    const changeRow = (change) => h("a", { class: "brain-diary-row", href: brainHref(`#/brain/p/${change.slug}`) },
      h("span", { class: "brain-diary-time mono" }, raw(fmtTime(change.createdAt))),
      h("div", { class: "grow" }, h("b", {}, raw(change.title)), change.note ? h("small", {}, raw(change.note)) : null,
        whoOf(change).length ? h("small", { class: "brain-diary-who" }, tr("da {who}", { who: whoOf(change).join(" · ") })) : null),
      h("div", { class: "brain-row-meta" }, badge(BRAIN_ACTIONS[change.action] || raw(change.action), ["create", "restore"].includes(change.action) ? "on" : ["archive", "revert"].includes(change.action) ? "warn" : ""),
        ["pending", "flagged"].includes(change.review) ? badge("Da rivedere", "warn") : null));
    const groups = new Map();
    for (const note of shownNotes) { const name = note.author || tr("Senza nome"); if (!groups.has(name)) groups.set(name, []); groups.get(name).push(note); }
    element.replaceChildren(head(current),
      h("p", { class: "brain-diary-sum mono" }, summary.join(" · ")),
      ...(filter ? [filter] : []),
      h("section", { class: "stack-sm" }, h("h3", { class: "label" }, tr("Pagine")),
        shownChanges.length ? h("div", { class: "brain-list" }, shownChanges.map(changeRow)) : h("p", { class: "muted" }, tr("Nessuna pagina cambiata."))),
      h("section", { class: "stack-sm" }, h("h3", { class: "label" }, tr("Note degli agenti")),
        groups.size ? h("div", { class: "brain-diary-agents" }, [...groups].map(([name, items]) => h("div", { class: "brain-diary-agent" },
          h("div", { class: "row" }, icon("user"), h("b", {}, raw(name)), h("span", { class: "spacer" }), h("small", { class: "faint mono" }, tr(items.length === 1 ? "1 nota" : "{count} note", { count: items.length }))),
          items.map((note) => h("div", { class: "brain-diary-note" },
            h("span", { class: "brain-diary-time mono" }, raw(fmtTime(note.createdAt))),
            h("p", { class: "grow" }, raw(note.text)),
            badge(note.usedAt ? "Nel brain" : "In attesa", note.usedAt ? "on" : "")))))) : h("p", { class: "muted" }, tr("Nessuna nota lasciata."))),
      jumps);
  }
  async function load() {
    const current = day || today(), mine = ++ticket;
    element.replaceChildren(head(current), skeleton("rows", 3));
    try {
      const result = await api(`/api/brain/diary?${new URLSearchParams({ from: brainDayStart(current).toISOString(), to: brainDayStart(brainShiftDay(current, 1)).toISOString() })}`);
      if (mine !== ticket) return;
      data = result; draw(current);
    } catch (error) { if (mine === ticket) element.replaceChildren(head(current), h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(tr(error.message))))); }
  }
  return { element, load, get loaded() { return Boolean(data); } };
}

const BRAIN_EVENT_ICON = { read: "book", batch: "list", ask: "chat", model: "refresh", reasoning: "bulb", page: "edit", skip: "close", error: "alert", done: "check" };

/** One line of the librarian's run: when, what kind of step, and what it did. */
function brainEventEl(event) {
  const text = event.slug && event.kind === "page" ? h("a", { href: brainHref(`#/brain/p/${encodeURIComponent(event.slug)}`) }, raw(event.text)) : h("span", {}, raw(event.text));
  return h("li", { class: `brain-event ${event.kind || ""}` },
    h("span", { class: "at" }, fmtTime(event.at)),
    h("span", { class: "ico", "aria-hidden": "true" }, icon(BRAIN_EVENT_ICON[event.kind] || "info")),
    text);
}

/** The last run in the librarian's own page: what it did, and each model call's reasoning on demand. */
function brainLastRun(lastRun) {
  if (!lastRun) return null;
  const events = Array.isArray(lastRun.log) ? lastRun.log : [];
  const calls = (lastRun.traceIds || []).map((id, index) => {
    const box = h("div", { class: "steps-log" });
    let loaded = false;
    return h("details", { class: "raw", ontoggle: async (event) => {
      if (!event.target.open || loaded) return;
      loaded = true;
      box.replaceChildren(skeleton("rows", 2));
      const trace = await guard(api(`/api/traces/${id}`));
      if (!trace) { box.replaceChildren(empty("alert", "Ragionamento non più disponibile.")); return; }
      const started = Date.parse(trace.startedAt);
      const steps = (trace.steps || []).filter((step, at, all) => !(step.type === "thinking" && step.hidden && all[at - 1]?.type === "thinking" && all[at - 1]?.hidden));
      box.replaceChildren(...(steps.length ? steps.map((step) => stepEl(step, started)) : [empty("info", "Il modello ha risposto senza passi intermedi visibili.")]),
        h("details", { class: "raw" }, h("summary", {}, icon("edit"), h("span", {}, tr("Risposta"))), h("pre", {}, raw(trace.output || trace.error || ""))));
    } }, h("summary", {}, icon("bulb"), h("span", {}, raw(tr("Ragionamento della chiamata {n}", { n: index + 1 })))), box);
  });
  return panel({ icon: "clock", title: "Ultimo giro", hint: tr("{time} · {model} · {seconds} s", { time: fmtTime(lastRun.startedAt || lastRun.at, true), model: modelLabel(lastRun.model, { short: true }), seconds: Math.round((lastRun.ms || 0) / 1000) }) },
    events.length ? h("ol", { class: "brain-live-events" }, events.map(brainEventEl)) : h("p", { class: "muted" }, tr("Il registro dei passi c'è dai giri successivi a questo aggiornamento.")),
    ...calls);
}

function renderBrain() {
  const [, view, slug] = route();
  if (view === "nuova") return renderBrainCreate(slug);
  if (view === "p" && slug) return renderBrainPage(slug);
  if (view === "revisione") return renderBrainReview();
  const body = h("div", { class: "stack" }, skeleton("rows", 4));
  let state = null;
  let kind = "";
  let map = null, mapLoading = false, listLoaded = false;
  const mapBox = h("div", {}, skeleton("rows", 3));
  const searchField = () => h("input", { type: "search", placeholder: tr("Cerca nel brain…"), "aria-label": tr("Cerca nel brain"), autocomplete: "off" });
  const search = searchField(), mapSearch = searchField();
  const listChips = h("div", { class: "chips", role: "group", "aria-label": tr("Tipo di pagina") });
  const mapChips = h("div", { class: "chips", role: "group", "aria-label": tr("Tipo di pagina") });
  const list = h("div", { class: "brain-list" });
  const diaryDay = view === "diario" && /^\d{4}-\d{2}-\d{2}$/.test(slug || "") ? slug : "";
  const diary = brainDiary({ day: diaryDay, onDay: (day) => history.replaceState(null, "", brainHref(`#/brain/diario${day ? `/${day}` : ""}`)) });
  const reviewButton = btn("Rivedi", { icon: "check", cls: "primary", href: "#/brain/revisione" });
  const addButton = btn("Aggiungi pagina", { icon: "plus", cls: "primary", href: "#/brain/nuova" });
  addButton.hidden = true;
  const live = h("div", { class: "brain-live" });
  live.hidden = true;
  const context = contextBrowser(view === "contesto" ? slug : "");
  const contextEntry = ["contesto", "Contesto degli agenti", "book", tr("istruzioni e file che tutti leggono"), [context.element]];
  // The agents' context belongs to the space, not to the brain's database: it stays reachable when the brain is off or fails to load.
  const contextOnly = (notice) => body.replaceChildren(notice, sectionWorkspace({ title: "Brain", base: "#/brain", current: view === "contesto" ? "contesto" : "", entries: [contextEntry], onSelect: () => context.open() }));
  let poll = null;
  let snapshot = null;
  let liveOpen = false;
  const runButton = btn("Aggiorna adesso", { icon: "refresh", cls: "ghost", onclick: async () => {
    runButton.disabled = true;
    const started = await guard(api("/api/brain/run", { method: "POST" }));
    if (started && state) { state.running = true; state.progress = null; snapshot = null; draw(); }
    else drawLive();
  } });
  function drawLive() {
    const busy = Boolean(state?.running);
    runButton.disabled = busy;
    runButton.setAttribute("aria-busy", String(busy));
    runButton.querySelector("span").textContent = tr(busy ? "Al lavoro…" : "Aggiorna adesso");
    live.hidden = !busy;
    if (!busy) { live.replaceChildren(); return; }
    const progress = snapshot?.progress || state.progress;
    const line = progress ? [
      progress.startedAt ? tr("partito alle {time}", { time: fmtTime(progress.startedAt) }) : "",
      progress.batches ? tr("lotto {batch} di {batches}", progress) : tr("legge note e messaggi nuovi"),
      progress.model ? modelLabel(progress.model, { short: true }) : "",
    ].filter(Boolean).join(" · ") : tr("in coda: parte appena può");
    const trace = snapshot?.trace;
    const shown = [];
    let lastHidden = false;
    for (const step of trace?.steps || []) {
      if (step.type === "thinking" && step.hidden && lastHidden) continue;
      lastHidden = step.type === "thinking" && Boolean(step.hidden);
      shown.push(step);
    }
    const logged = progress?.events || [];
    const latestEvent = logged.at(-1);
    const latestStep = shown.findLast((step) => step.type !== "tool" && !step.hidden && step.text);
    const now = latestStep && (!latestEvent || (latestStep.at || 0) >= (latestEvent.at || 0)) ? latestStep.text : latestEvent?.text || "";
    const toggle = logged.length || shown.length ? h("button", { type: "button", class: "btn ghost sm brain-live-toggle", "aria-expanded": String(liveOpen), onclick: () => { liveOpen = !liveOpen; drawLive(); } },
      h("span", {}, tr(liveOpen ? "Chiudi" : "Dettagli")), icon("next")) : null;
    const head = h("div", { class: "brain-live-head", role: "status", "aria-live": "polite" },
      h("span", { class: "subscription-spinner", "aria-hidden": "true" }),
      h("div", { class: "grow" },
        h("span", { class: "brain-live-title" }, h("b", {}, tr("Il bibliotecario è al lavoro")), h("span", { class: "line" }, line)),
        now ? h("span", { class: "brain-live-now" }, raw(String(now).replace(/\s+/g, " ").slice(0, 200))) : null),
      toggle);
    if (!liveOpen || !toggle) { live.replaceChildren(head); return; }
    const keep = [...live.querySelectorAll(".brain-live-scroll")].map((box) => box.scrollHeight - box.scrollTop - box.clientHeight < 40);
    const events = logged.length ? h("ol", { class: "brain-live-events brain-live-scroll" }, logged.map(brainEventEl)) : null;
    const steps = shown.length ? h("div", { class: "steps-log brain-live-steps brain-live-scroll" }, shown.map((step) => stepEl(step, Date.parse(trace.startedAt)))) : null;
    live.replaceChildren(head, h("div", { class: "brain-live-cols" },
      events ? h("section", {}, h("h3", { class: "label" }, tr("Cosa fa")), events) : null,
      steps ? h("section", {}, h("h3", { class: "label" }, tr("Ragionamento del modello")), steps) : null));
    [events, steps].forEach((box, index) => { if (box && (keep[index] ?? true)) box.scrollTop = box.scrollHeight; });
  }
  function watch() {
    clearTimeout(poll);
    if (!state?.running) return;
    poll = setTimeout(async () => {
      if (!body.isConnected) return;
      try {
        const next = await api("/api/brain/live");
        if (!body.isConnected) return;
        if (next.running) { state.running = true; state.progress = next.progress || null; snapshot = next; drawLive(); watch(); }
        else { snapshot = null; load(); }
      } catch { watch(); }
    }, snapshot ? 2000 : 300);
  }
  async function drawMap() {
    if (map) { map.filter({ kind, query: mapSearch.value.trim() }); return; }
    if (mapLoading) return;
    mapLoading = true;
    try {
      const graph = await api("/api/brain/graph");
      if (!graph.nodes.length) { mapBox.replaceChildren(empty("bulb", "Ancora nessuna pagina. Aggiungine una o lascia una nota al bibliotecario.")); return; }
      map = brainMap(graph);
      mapBox.replaceChildren(map.element);
      map.filter({ kind, query: mapSearch.value.trim() });
    } catch (error) { mapBox.replaceChildren(h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(tr(error.message))))); }
    finally { mapLoading = false; }
  }
  async function pages() {
    const query = search.value.trim();
    listLoaded = true;
    list.replaceChildren(skeleton("rows", 3));
    try {
      const data = await api(`/api/brain/pages?${new URLSearchParams(query ? { q: query } : { kind })}`);
      list.replaceChildren(...(data.pages.length ? data.pages.map((page) => h("a", { class: "brain-row", href: `#/brain/p/${page.slug}` },
        h("div", { class: "grow" }, h("b", {}, raw(page.title)), page.summary ? h("small", {}, raw(page.summary)) : null),
        h("div", { class: "brain-row-meta" }, badge(BRAIN_KINDS_LABEL[page.kind] || raw(page.kind)), page.shared ? badge("Condivisa con te", "", "share") : null, page.pending ? badge("Da rivedere", "warn") : null))) :
        [empty("bulb", query ? "Niente nel brain su questo." : "Ancora nessuna pagina. Aggiungine una o lascia una nota al bibliotecario.")]));
    } catch (error) { list.replaceChildren(h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(tr(error.message))))); }
  }
  let timer = null;
  search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(pages, 300); });
  mapSearch.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(drawMap, 120); });
  const drawChips = () => {
    for (const box of [listChips, mapChips]) box.replaceChildren(...[["", "Tutte"], ...Object.entries(BRAIN_KINDS_PLURAL)].map(([key, label]) => h("button", { type: "button", class: `chip${kind === key ? " on" : ""}`, "aria-pressed": String(kind === key), onclick: () => {
      kind = key; search.value = ""; drawChips();
      addButton.href = brainHref(`#/brain/nuova${kind ? `/${kind}` : ""}`);
      addButton.querySelector("span").textContent = tr(BRAIN_ADD_LABEL[kind] || "Aggiungi pagina");
      pages(); if (map) drawMap();
    } }, label)));
  };
  // The librarian's settings, in the rows of Settings: each saved as it changes.
  const settingsPanel = () => {
    const settings = S.data.settings;
    const modelRow = setRow("Modello e account", "Legge le chat e scrive le pagine: un modello attento sui fatti e sulle fonti. Il primo risponde; se non risponde (scollegato, crediti finiti) passa alle riserve, in ordine. Le riserve valgono anche per il sonno degli agenti e per le risposte di un agente il cui account non risponde. Trascina la maniglia per cambiare l'ordine.", null, { stack: true });
    modelRow.append(h("div", { class: "set-control" }, settingsChain(modelRow, {
      keys: { model: "brainModel", subscription: "brainSubscriptionId", credential: "brainCredentialId", backups: "brainBackups" },
      reserves: 3, empty: "Nessuna riserva: se il modello non risponde, il brain resta fermo.",
      labels: { place: "Dove gira il modello del bibliotecario", model: "Modello del bibliotecario", account: "Account del bibliotecario" } }).node));
    const embed = h("input", { type: "text", class: "mono", value: settings.brainEmbedModel || "", autocomplete: "off", spellcheck: "false", "aria-label": tr("Modello per la ricerca") });
    const embedRow = setRow("Modello per la ricerca", "Un modello di embedding dell'Ollama di questa macchina, es. bge-m3. Vuoto: ricerca solo per parole.", embed);
    embed.addEventListener("change", () => saveSettings({ brainEmbedModel: embed.value.trim() }, embedRow));
    const hourRow = (key, label, hint) => {
      const select = h("select", { "aria-label": tr(label) }, Array.from({ length: 24 }, (_, index) => h("option", { value: index, selected: index === settings[key] }, raw(`${String(index).padStart(2, "0")}:00`))));
      const row = setRow(label, hint, select);
      select.addEventListener("change", () => saveSettings({ [key]: Number(select.value) }, row));
      return row;
    };
    return panel({ icon: "sliders", title: "Il bibliotecario", hint: "Consolida subito le nuove memorie. Ogni notte rilegge le chat; la mattina ti dice cosa è cambiato. Le modifiche valgono subito, anche se non le rivedi." },
      setRows(modelRow, embedRow,
        hourRow("librarianHour", "Ora del bibliotecario", "Prima fa il backup, poi aggiorna il brain."),
        hourRow("reviewHour", "Ora della revisione", "Ti arriva il riepilogo: sul telefono e in privato.")));
  };
  function draw() {
    if (!state.enabled) {
      contextOnly(panel({ icon: "bulb", title: "Il brain non è collegato" },
        h("p", { class: "notice warn" }, icon("alert"), h("span", {}, "Questa Cora non ha ancora il suo database del brain: serve un Postgres con pgvector, in hush come CORA_BRAIN_DATABASE_URL."))));
      return;
    }
    const scopeSelect = state.scopes?.length > 1 ? h("select", { "aria-label": tr("Brain aperto"), onchange: event => { location.hash = "#/brain?" + new URLSearchParams({ ownerId: event.target.value }); } },
      state.scopes.map(scope => h("option", { value: scope.id, selected: scope.id === state.ownerId }, scope.id === S.data.currentUser?.id ? tr("Il mio Brain") : raw(scope.name)))) : null;
    const { stats, lastRun } = state;
    addButton.hidden = !state.canManage;
    runButton.hidden = !state.canManage;
    addButton.href = brainHref(`#/brain/nuova${kind ? `/${kind}` : ""}`);
    addButton.querySelector("span").textContent = tr(BRAIN_ADD_LABEL[kind] || "Aggiungi pagina");
    reviewButton.querySelector("span").textContent = stats.pending + stats.flagged ? tr("Rivedi ({count})", { count: stats.pending + stats.flagged }) : tr("Rivedi");
    reviewButton.className = `btn${stats.pending + stats.flagged ? " primary" : " ghost"}`;
    drawChips();
    const failed = lastRun?.errors?.length && !state.running ? h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(tr("L'ultimo giro del bibliotecario non è riuscito: {error}", { error: lastRun.errors[0] })))) : null;
    const configure = state.canConfigure ?? state.canManage;
    const entries = [
      ["elenco", "Elenco", "list", tr("{count} pagine", { count: stats.pages }), [h("div", { class: "brain-search" }, search, listChips), list]],
      ["mappa", "Mappa", "graph", tr("Le pagine e i loro legami"), [h("div", { class: "brain-search" }, mapSearch, mapChips), mapBox]],
      ["diario", "Diario", "clock", tr("Cosa è cambiato, giorno per giorno"), [diary.element]],
      ...(configure ? [["bibliotecario", "Il bibliotecario", "sliders", state.running ? tr("al lavoro adesso") : failed ? tr("ultimo giro non riuscito") : lastRun ? tr("ultimo giro {when}", { when: fmtTime(lastRun.at, true) }) : tr("Modello, riserve e orari"), [settingsPanel(), ...(state.running ? [] : [brainLastRun(lastRun)].filter(Boolean))]]] : []),
      contextEntry,
    ];
    const current = ["elenco", "mappa", "diario", "bibliotecario", "contesto"].includes(view) && entries.some(([id]) => id === view) ? view : "";
    const workspace = sectionWorkspace({ title: "Brain", base: "#/brain", current, entries, onSelect: (id) => {
      if (id === "mappa") drawMap();
      else if (id === "diario") { if (!diary.loaded) diary.load(); if (diaryDay) history.replaceState(null, "", brainHref(`#/brain/diario/${diaryDay}`)); }
      else if (id === "elenco" && !listLoaded) pages();
      else if (id === "contesto") context.open();
    } });
    body.replaceChildren(
      ...(scopeSelect ? [field("Brain aperto", scopeSelect)] : []),
      h("div", { class: "stats" },
        statCard({ icon: "book", value: String(stats.pages), label: "pagine" }),
        statCard({ icon: "check", value: String(stats.pending + stats.flagged), label: "da rivedere", href: stats.pending + stats.flagged ? "#/brain/revisione" : null }),
        statCard({ icon: "search", value: String(stats.chunks), label: "messaggi cercabili" }),
        statCard({ icon: "clock", value: lastRun ? raw(fmtTime(lastRun.at, true)) : "—", label: "ultimo giro", href: configure ? brainHref("#/brain/bibliotecario") : null,
          sub: state.running ? tr("al lavoro adesso") : lastRun ? raw(tr("{created} nuove, {updated} modificate{errors}", { created: lastRun.created, updated: lastRun.updated, errors: lastRun.errors?.length ? tr(", con errori") : "" })) : "il bibliotecario non è ancora passato" })),
      live,
      ...(failed ? [failed] : []),
      workspace);
    drawLive();
    watch();
  }
  async function load() {
    try {
      state = await api("/api/brain");
      if (!body.isConnected) return;
      listLoaded = false; map = null; mapBox.replaceChildren(skeleton("rows", 3));
      draw();
    } catch (error) { contextOnly(h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(tr(error.message))))); }
  }
  shell([pageHead("Brain", "Quello che sa il team: clienti, progetti, persone, decisioni e procedure, con le fonti.", [reviewButton, runButton, addButton]), body], { title: "Brain" });
  load();
}

const BRAIN_ADD_LABEL = { client: "Aggiungi cliente", project: "Aggiungi progetto", person: "Aggiungi persona", decision: "Aggiungi decisione", procedure: "Aggiungi procedura", topic: "Aggiungi tema" };

async function renderBrainCreate(kind = "topic") {
  const draftForm = app.querySelector(".brain-create-form");
  const draft = S.viewKey === route().join("/") && draftForm ? Object.fromEntries(new FormData(draftForm)) : {};
  const body = h("div", { class: "stack" }, skeleton("rows", 2));
  shell([body], { title: BRAIN_ADD_LABEL[kind] || "Aggiungi pagina", back: "#/brain" });
  const state = await guard(api("/api/brain"));
  if (!body.isConnected || !state) return;
  if (!state.enabled || !state.canManage) { body.replaceChildren(empty("bulb", "Solo l'owner aggiunge pagine al brain.", btn("Torna al brain", { href: "#/brain", icon: "back" }))); return; }
  const selected = draft.kind || (BRAIN_KINDS_LABEL[kind] ? kind : "topic");
  const submit = btn("Aggiungi pagina", { icon: "plus", type: "submit", cls: "primary" });
  const form = h("form", { class: "stack brain-create-form" },
    h("div", { class: "grid2" }, field("Titolo", h("input", { name: "title", type: "text", required: true, maxlength: 120, value: draft.title || "", autocomplete: "off" })),
      field("Tipo", h("select", { name: "kind" }, Object.entries(BRAIN_KINDS_LABEL).map(([key, label]) => h("option", { value: key, selected: selected === key }, label))))),
    field("Riassunto", h("input", { name: "summary", type: "text", maxlength: 400, value: draft.summary || "" }), "una o due frasi: è ciò che gli agenti vedono a ogni turno"),
    field("Testo", h("textarea", { name: "body", class: "tall mono", maxlength: 8000 }, raw(draft.body || "")), "righe che cominciano con - diventano elenchi; [[slug]] collega un'altra pagina"),
    h("div", { class: "row" }, btn("Annulla", { cls: "ghost", href: "#/brain" }), h("span", { class: "spacer" }), submit));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    const saved = await guard(api("/api/brain/pages", { method: "POST", body: Object.fromEntries(new FormData(form)) }), "Pagina aggiunta");
    submit.disabled = false;
    if (saved) location.hash = brainHref(`#/brain/p/${saved.slug}`);
  });
  body.replaceChildren(pageHead(BRAIN_ADD_LABEL[selected], "Quello che aggiungi è subito disponibile agli agenti. Il bibliotecario consolida le memorie in attesa."), panel({ icon: "edit", title: "Nuova pagina" }, form));
}

async function renderBrainPage(slug) {
  const body = h("div", { class: "stack" }, skeleton("rows", 3));
  shell([body], { title: "Brain", back: "#/brain" });
  let page;
  let state;
  try { [page, state] = await Promise.all([api(`/api/brain/pages/${encodeURIComponent(slug)}`), api("/api/brain")]); }
  catch (error) { body.replaceChildren(empty("bulb", error.message, btn("Torna al brain", { icon: "back", href: "#/brain" }))); return; }
  if (!body.isConnected) return;
  app.querySelector(".appbar h1")?.replaceChildren(raw(page.title));
  const editing = { on: false };
  const draw = () => {
    const actions = state.canManage && !page.readonly ? [
      btn(editing.on ? "Annulla" : "Modifica", { icon: editing.on ? "close" : "edit", cls: "ghost", onclick: () => { editing.on = !editing.on; draw(); } }),
      page.status === "live" ? btn("Archivia", { icon: "trash", cls: "ghost", onclick: async () => {
        const archived = await guard(api(`/api/brain/pages/${page.slug}`, { method: "DELETE" }), "Pagina archiviata");
        if (archived) { page = archived; draw(); }
      } }) : null,
    ] : [];
    let content;
    if (editing.on) {
      const form = h("form", { class: "stack" },
        h("div", { class: "grid2" }, field("Titolo", h("input", { type: "text", name: "title", value: page.title })),
          field("Tipo", h("select", { name: "kind" }, Object.entries(BRAIN_KINDS_LABEL).map(([key, label]) => h("option", { value: key, selected: page.kind === key }, label))))),
        field("Riassunto", h("input", { type: "text", name: "summary", value: page.summary }), "una o due frasi: è ciò che gli agenti vedono a ogni turno"),
        field("Testo", h("textarea", { name: "body", class: "tall mono" }, raw(page.body)), "righe che cominciano con - diventano elenchi; [[slug]] collega un'altra pagina"),
        h("div", { class: "row" }, h("span", { class: "spacer" }), btn("Salva", { icon: "check", type: "submit", cls: "primary" })));
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const data = new FormData(form);
        const saved = await guard(api(`/api/brain/pages/${page.slug}`, { method: "PUT", body: { title: data.get("title"), kind: data.get("kind"), summary: data.get("summary"), body: data.get("body") } }), "Pagina salvata");
        if (saved) { page = saved; editing.on = false; draw(); }
      });
      content = form;
    } else content = [page.summary ? h("p", { class: "lead" }, raw(page.summary)) : null, brainText(page.body)];
    const entries = [["pagina", "Pagina", "book", "Contenuto della pagina", [panel({ cls: "brain-page" }, content)]]];
    if (page.readonly) entries[0][4].push(panel({ icon: "share", title: "Condivisa con te", hint: "Sola lettura: il proprietario gestisce contenuti e accesso." }));
    else {
      if (state.ownerMemory && state.canShare !== false) entries.push(["condivisione", "Condivisione", "share", "Persone e permessi", [brainSharingPane(page)]]);
      entries.push(["storia", "Storia", "clock", "Modifiche e fonti", [panel({ icon: "clock", title: "Storia", hint: "Ogni modifica, chi l'ha fatta e da dove viene." },
        h("ol", { class: "brain-history" }, page.revisions.map((revision) => h("li", {},
          h("div", { class: "row" }, h("b", {}, BRAIN_ACTIONS[revision.action] || raw(revision.action)), badge(BRAIN_REVIEWS[revision.review] || raw(revision.review), revision.review === "approved" ? "on" : revision.review === "reverted" ? "" : "warn"),
            h("small", { class: "grow" }, brainAuthor(revision.author), raw(` · ${fmtTime(revision.createdAt, true)}`))),
          revision.note ? h("p", {}, raw(revision.note)) : null,
          revision.conflict ? h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(revision.conflict))) : null,
          brainSources(revision.sources)))))]]);
    }
    body.replaceChildren(pageHead(raw(page.title), h("span", { class: "brain-head-meta" }, state.ownerId && state.ownerId !== S.data.currentUser?.id ? badge(tr("Brain di {name}", { name: state.scopes?.find(scope => scope.id === state.ownerId)?.name || state.ownerId })) : null, badge(BRAIN_KINDS_LABEL[page.kind] || raw(page.kind)), page.status === "archived" ? badge("Archiviata") : null, page.pending ? badge("Da rivedere", "warn") : null,
        h("small", {}, tr("aggiornata {when}", { when: fmtTime(page.updatedAt, true) }))), actions), sectionWorkspace({ title: "Brain", base: `#/brain/p/${page.slug}`, current: editing.on ? "pagina" : route()[3], entries }));
  };
  draw();
}

function brainSharingPane(page) {
  const sharing = page.sharing || { visibility: "private", users: [] };
  const visibility = h("select", { "aria-label": tr("Chi può leggere questa pagina") },
    [["private", "Solo io e i miei agenti"], ["team", "Tutto il team"], ["people", "Persone scelte"]].map(([value, label]) => h("option", { value, selected: sharing.visibility === value }, label)));
  const people = h("div", { class: "set-switches" });
  const feedback = h("p", { role: "status", class: "muted" });
  const chosen = new Set(sharing.users);
  const peopleRow = setRow("Persone", null, people, { stack: true });
  peopleRow.hidden = visibility.value !== "people";
  visibility.addEventListener("change", () => { peopleRow.hidden = visibility.value !== "people"; });
  api("/api/brain/sharing").then((data) => {
    people.replaceChildren(...(data.people.length ? data.people.map((person) => {
      const input = h("input", { type: "checkbox", checked: chosen.has(person.id) });
      input.addEventListener("change", () => input.checked ? chosen.add(person.id) : chosen.delete(person.id));
      return h("label", { class: "switch" }, h("span", { class: "switch-label" }, raw(person.name)), input, h("span", { class: "rocker" }));
    }) : [h("p", { class: "muted" }, "Non ci sono altre persone nello spazio.")]));
  }).catch((error) => { feedback.textContent = tr(error.message); });
  const save = btn("Salva condivisione", { icon: "check", cls: "primary", onclick: async () => {
    save.disabled = true;
    try {
      const result = await api("/api/brain/pages/" + page.slug + "/sharing", { method: "PUT", body: { visibility: visibility.value, users: [...chosen] } });
      page.sharing = result;
      feedback.textContent = tr("Condivisione aggiornata");
    } catch (error) { feedback.textContent = tr(error.message); }
    finally { save.disabled = false; }
  } });
  return panel({ icon: "share", title: "Condivisione", hint: "La pagina è privata finché scegli di condividerla. Gli altri owner e i loro agenti ricevono solo accesso in lettura." },
    setRows(setRow("Chi può leggere questa pagina", null, visibility), peopleRow), h("div", { class: "row end" }, save), feedback);
}

async function renderBrainReview() {
  const body = h("div", { class: "stack" }, skeleton("rows", 3));
  const expanded = S.brainExpanded ||= new Set();
  const expandAll = btn("Apri tutte", { icon: "list", cls: "ghost", onclick: () => {
    const cards = [...body.querySelectorAll(".brain-change")];
    const open = cards.some((card) => card.querySelector(".brain-change-toggle").getAttribute("aria-expanded") !== "true");
    for (const card of cards) toggle(card, open);
  } });
  const approveAll = btn("Approva tutto", { icon: "check", cls: "primary", onclick: () => decide({ all: true, decision: "approve" }, "Tutto approvato") });
  shell([pageHead("Revisione del brain", "Cosa ha cambiato il bibliotecario. Vale già: approva quello che va bene, annulla quello che no.", [expandAll, approveAll]), body], { title: "Revisione", back: "#/brain" });
  let state;
  function toggle(card, open) {
    card.querySelector(".brain-change-toggle").setAttribute("aria-expanded", String(open));
    card.querySelector(".brain-change-body").hidden = !open;
    if (open) expanded.add(card.id); else expanded.delete(card.id);
    const allOpen = [...body.querySelectorAll(".brain-change")].every((item) => expanded.has(item.id));
    expandAll.querySelector("span").textContent = tr(allOpen ? "Chiudi tutte" : "Apri tutte");
  }
  async function decide(choice, done) {
    for (const button of body.querySelectorAll("button")) button.disabled = true;
    approveAll.disabled = true;
    expandAll.disabled = true;
    if (await guard(api("/api/brain/review", { method: "POST", body: choice }), done)) await load();
    for (const button of body.querySelectorAll("button")) button.disabled = false;
    approveAll.disabled = false;
    expandAll.disabled = false;
  }
  async function load() {
    try {
      const [{ queue }, brain] = await Promise.all([api("/api/brain/review"), state ? Promise.resolve(state) : api("/api/brain")]);
      state = brain;
      const current = new Set(queue.map((revision) => `change-${revision.id}`));
      for (const id of expanded) if (!current.has(id)) expanded.delete(id);
      approveAll.hidden = !queue.length || !state.canManage;
      expandAll.hidden = !queue.length;
      if (!queue.length) { body.replaceChildren(empty("check", "Niente da rivedere: il brain è come l'hai lasciato.", btn("Torna al brain", { icon: "back", href: "#/brain" }))); return; }
      body.replaceChildren(...queue.map((revision) => h("article", { id: `change-${revision.id}`, class: `brain-change${revision.review === "flagged" ? " flagged" : ""}` },
        h("header", { class: "row" },
          h("button", { type: "button", class: "brain-change-toggle grow", "aria-expanded": String(expanded.has(`change-${revision.id}`)), "aria-controls": `change-body-${revision.id}`, onclick: (event) => {
            const card = event.currentTarget.closest(".brain-change");
            toggle(card, event.currentTarget.getAttribute("aria-expanded") !== "true");
          } }, icon("next", "chev"), h("b", {}, raw(revision.title))),
          h("div", { class: "brain-change-meta" }, badge(BRAIN_ACTIONS[revision.action] || raw(revision.action), revision.action === "create" ? "on" : ""), revision.review === "flagged" ? badge("Da verificare", "warn", "alert") : null),
          state.canManage ? btn("Approva", { icon: "check", cls: "primary", onclick: () => decide({ ids: [revision.id], decision: "approve" }, "Approvata") }) : null),
        h("div", { id: `change-body-${revision.id}`, class: "brain-change-body", hidden: !expanded.has(`change-${revision.id}`) },
        h("small", {}, brainAuthor(revision.author), raw(` · ${fmtTime(revision.createdAt, true)}${revision.note ? ` · ${revision.note}` : ""}`)),
        revision.conflict ? h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(revision.conflict))) : null,
        revision.previous && revision.previous.summary !== revision.summary ? brainDiff(revision.previous.summary, revision.summary) : null,
        revision.previous ? brainDiff(revision.previous.body, revision.body) : brainText(revision.body),
        brainSources(revision.sources),
        h("div", { class: "row brain-change-actions" }, btn("Apri la pagina", { icon: "book", cls: "ghost", href: `#/brain/p/${revision.slug}` }), h("span", { class: "spacer" }),
          state.canManage ? btn("Annulla", { icon: "close", cls: "ghost", onclick: () => decide({ ids: [revision.id], decision: "revert" }, "Modifica annullata") }) : null)))));
      expandAll.querySelector("span").textContent = tr(queue.every((revision) => expanded.has(`change-${revision.id}`)) ? "Chiudi tutte" : "Apri tutte");
    } catch (error) { body.replaceChildren(h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(error.message)))); }
  }
  load();
}

/* ---------- artifacts ---------- */
const ARTIFACT_STATUS = {
  proposed: ["Da rivedere", "warn"], conflict: ["In conflitto", "err"], published: ["Pubblicato", "on"], rejected: ["Rifiutato", "err"], superseded: ["Sostituito", ""], ignored: ["Ignorato", ""],
};
const ARTIFACT_IMAGE = /\.(png|jpe?g|gif|webp|avif|svg)$/i;
const ARTIFACT_VIDEO = /\.(mp4|webm|mov)$/i;
const ARTIFACT_AUDIO = /\.(mp3|wav|ogg|m4a)$/i;
const ARTIFACT_TEXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|html?|css|scss|js|mjs|cjs|ts|tsx|jsx|xml|ya?ml|toml|ini|env\.example|py|rb|go|rs|java|kt|swift|php|sh|sql|log|svg|txt|vue|svelte)$/i;

/** Bytes as people read them, in the panel's language. */
function fmtBytes(value) {
  const n = Number(value) || 0;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = n;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size.toLocaleString(LANG === "en" ? "en-GB" : "it-IT", { maximumFractionDigits: size < 10 && unit ? 1 : 0 })} ${units[unit]}`;
}

const fileCount = (count) => (count === 1 ? tr("1 file") : tr("{count} file", { count }));

/** A file's path inside a commit, as the API takes it: every segment escaped, the slashes kept. */
const artifactPath = (path) => String(path).split("/").map(encodeURIComponent).join("/");

/** Who made a commit: an agent with its picture, a person with their mark. */
function artifactAuthor(author) {
  const agent = author?.kind === "agent" ? S.data.agents.find((item) => item.id === author.id) : null;
  return h("span", { class: "art-author" }, agent ? avatar(agent, "xs") : userMark({ name: author?.name || "?" }, "sm"), raw(author?.name || "?"));
}

/** +added ~changed −deleted, each only when there is some. */
function artifactCounts(changes) {
  const parts = [["add", "+", changes?.added], ["mod", "~", changes?.modified], ["del", "−", changes?.deleted]].filter(([, , count]) => count);
  return h("span", { class: "art-counts", title: tr("{added} aggiunti, {modified} cambiati, {deleted} eliminati", { added: changes?.added || 0, modified: changes?.modified || 0, deleted: changes?.deleted || 0 }) },
    parts.length ? parts.map(([cls, sign, count]) => h("i", { class: cls }, raw(`${sign}${count}`))) : h("i", {}, "—"));
}

/** The count beside Artefatti in the navigation, kept in step with what the page just learned. */
function setArtifactReviews(count) {
  if (!S.data?.artifacts) return;
  S.data.artifacts.reviews = count;
  const links = [...document.querySelectorAll(".side-nav"), ...document.querySelectorAll(".tabbar")].flatMap((nav) => [...nav.querySelectorAll("a")]);
  for (const link of links) {
    if ((link.getAttribute ? link.getAttribute("href") : link.attributes.href) !== "#/artefatti") continue;
    link.querySelector(".nav-count")?.remove();
    if (count) link.append(h("i", { class: "nav-count", title: tr("{count} da rivedere", { count }) }, raw(String(count))));
  }
}

function artifactLed(folder) {
  const [cls, label] = folder.conflicts ? ["err", "In conflitto"] : folder.pending ? ["busy", "Da rivedere"] : folder.head ? ["on", "In onda"] : ["", "Niente in onda"];
  return h("i", { class: `led${cls ? ` ${cls}` : ""}`, title: tr(label), "aria-label": tr(label) });
}

/** The folder's path with its last segment lit: where it sits, then what it is. */
function artifactPathLabel(path) {
  const parts = String(path).split("/");
  return h("span", { class: "art-path" }, parts.length > 1 ? h("span", { class: "art-path-dir" }, raw(`${parts.slice(0, -1).join("/")}/`)) : null, h("b", {}, raw(parts.at(-1))));
}

/** A name as a folder path takes it: lowercase words joined by dashes, accents dropped. */
const pathSlug = (text) => String(text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

/**
 * Where a new folder goes, chosen a level at a time: an existing group or a new one at
 * each level, then the folder's own name. Folders hold files and never other folders,
 * so a level offers only groups, and a name already used there is refused.
 */
function folderPathPicker(folders, initial = "") {
  const paths = folders.map((folder) => folder.path);
  const groups = initial ? initial.split("/") : [];
  let leaf = "";
  let leafTouched = false;
  let open = null;
  const prefixAt = (level) => groups.slice(0, level).map((group) => `${group}/`).join("");
  const groupsAt = (prefix) => {
    const found = new Map();
    for (const path of paths) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash > 0) found.set(rest.slice(0, slash), (found.get(rest.slice(0, slash)) || 0) + 1);
    }
    return [...found.entries()].sort(([a], [b]) => a.localeCompare(b));
  };
  const foldersAt = (prefix) => new Set(paths.filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/")).map((path) => path.slice(prefix.length)));
  const root = h("div", { class: "path-picker" });
  const input = h("input", { type: "text", class: "mono path-leaf", placeholder: tr("nome-della-cartella"), autocomplete: "off", spellcheck: "false", "aria-label": tr("Nome della cartella") });
  input.addEventListener("input", () => { leafTouched = true; input.value = input.value.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, ""); leaf = input.value; check(); });
  const status = h("p", { class: "path-status" });
  const problem = () => {
    const prefix = prefixAt(groups.length);
    if (!leaf) return tr("Dai un nome alla cartella");
    if (!/^[a-z0-9][a-z0-9-]*$/.test(leaf)) return tr("Il nome inizia con una lettera o una cifra");
    if (foldersAt(prefix).has(leaf)) return tr("C'è già una cartella {path}", { path: `${prefix}${leaf}` });
    if (groupsAt(prefix).some(([name]) => name === leaf)) return tr("{path} è un gruppo: scegli un altro nome, o entra nel gruppo", { path: `${prefix}${leaf}` });
    if (`${prefix}${leaf}`.length > 120) return tr("Il percorso è troppo lungo");
    return "";
  };
  const check = () => {
    const wrong = problem();
    status.className = `path-status${wrong ? " wrong" : ""}`;
    status.replaceChildren(...[wrong ? icon("alert") : icon("check"), h("code", {}, raw(`${prefixAt(groups.length)}${leaf || "…"}`)), wrong ? h("span", {}, raw(wrong)) : null].filter(Boolean));
  };
  const choose = (level, name) => { groups.splice(level, groups.length - level, name); open = null; draw(); };
  const menu = (level) => {
    const prefix = prefixAt(level);
    const existing = groupsAt(prefix);
    const fresh = h("input", { type: "text", class: "mono", placeholder: tr("nuovo-gruppo"), autocomplete: "off", spellcheck: "false", "aria-label": tr("Nome del nuovo gruppo") });
    fresh.addEventListener("input", () => { fresh.value = fresh.value.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, ""); });
    const add = () => {
      const name = pathSlug(fresh.value);
      if (!name) return fresh.focus?.();
      if (foldersAt(prefix).has(name)) return toast(tr("{path} è già una cartella: le cartelle non contengono cartelle", { path: `${prefix}${name}` }), true);
      choose(level, name);
    };
    fresh.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); add(); } if (event.key === "Escape") { open = null; draw(); } });
    return h("div", { class: "path-menu", role: "menu", "aria-label": tr("Gruppi in {path}", { path: prefix || "/" }) },
      existing.length ? h("div", { class: "path-options" }, existing.map(([name, count]) => h("button", { type: "button", role: "menuitem", class: `path-option${groups[level] === name ? " on" : ""}`, onclick: () => choose(level, name) },
        icon("folder"), h("span", { class: "grow" }, raw(name)), h("small", {}, raw(count === 1 ? tr("1 cartella") : tr("{count} cartelle", { count })))))) : h("p", { class: "path-empty" }, tr("Ancora nessun gruppo qui")),
      h("div", { class: "path-new" }, fresh, btn("Nuovo gruppo", { icon: "plus", cls: "sm ghost", onclick: add })),
      level < groups.length ? btn("Togli questo livello", { icon: "close", cls: "sm ghost", onclick: () => { groups.splice(level); open = null; draw(); } }) : null);
  };
  function draw() {
    const crumbs = [h("span", { class: "path-root" }, icon("archive"), h("span", {}, "Artefatti"))];
    groups.forEach((group, level) => crumbs.push(h("span", { class: "path-sep" }, "/"),
      h("button", { type: "button", class: `path-chip${open === level ? " open" : ""}`, "aria-haspopup": "menu", "aria-expanded": String(open === level), onclick: () => { open = open === level ? null : level; draw(); } }, icon("folder"), h("span", {}, raw(group)), icon("next", "path-caret"))));
    if (groups.length < 5) crumbs.push(h("span", { class: "path-sep" }, "/"),
      h("button", { type: "button", class: `path-chip add${open === groups.length ? " open" : ""}`, "aria-haspopup": "menu", "aria-expanded": String(open === groups.length), onclick: () => { open = open === groups.length ? null : groups.length; draw(); } }, icon("plus"), h("span", {}, groups.length ? tr("dentro un gruppo") : tr("in un gruppo"))));
    crumbs.push(h("span", { class: "path-sep" }, "/"), input);
    root.replaceChildren(...[h("div", { class: "path-crumbs" }, crumbs), open !== null ? menu(open) : null, status].filter(Boolean));
    check();
  }
  draw();
  return {
    node: root,
    value: () => `${prefixAt(groups.length)}${leaf}`,
    problem,
    // The folder's name follows its title until someone writes one of their own.
    fromTitle: (title) => { if (leafTouched) return; leaf = pathSlug(title); input.value = leaf; check(); },
  };
}

function renderArtifacts() {
  const [, id, view, commitId] = route();
  if (id === "segreti") return renderSecrets();
  if (id && view === "c" && commitId) return renderArtifactCommit(id, commitId);
  // A level of the paths (clienti, clienti/acme) opens like a directory: what is inside, a link for all of it.
  const level = id === "in" ? artifactDir(route().slice(2)) : id === "livello" ? artifactDir((route()[2] || "").split(/%2f/i)) : "";
  const levelSection = id === "livello" ? route()[3] || "" : "";
  if (id && !["in", "livello"].includes(id)) {
    const legacyConversation = view === "conversazioni";
    if (legacyConversation) history.replaceState(null, "", artifactDirHref(id, ""));
    const tab = legacyConversation ? "file" : view || "file", dir = legacyConversation ? "" : view === "file" || !view ? artifactDir(route().slice(3)) : artifactDir(String(new URLSearchParams(location.hash.split("?")[1] || "").get("in") || "").split("/"));
    // An unlocked encrypted folder keeps its key in the mounted view: moving between its tabs and folders must not remount it.
    if (S.encryptedView?.id === id && S.encryptedView.alive()) return S.encryptedView.navigate(tab, dir);
    return renderArtifactFolder(id, tab, dir);
  }
  const body = h("div", { class: "stack" }, skeleton("rows", 4));
  let data = null;
  let creating = new URLSearchParams(location.hash.split("?")[1] || "").get("encrypt") === "1";
  const search = h("input", { type: "search", placeholder: tr("Cerca tra le cartelle…"), "aria-label": tr("Cerca tra le cartelle"), autocomplete: "off" });
  const newButton = btn("Nuova cartella", { icon: "plus", cls: "primary", onclick: () => { creating = !creating; if (level) workspace?.selectSection("cartelle"); draw(); if (creating) body.querySelector(".art-new input")?.focus(); } });
  search.addEventListener("input", () => drawList());
  const list = h("div", { class: "art-groups" });

  function drawList() {
    const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const prefix = level ? `${level}/` : "";
    const under = data.folders.filter((folder) => folder.path.startsWith(prefix));
    if (!data.folders.length) {
      list.replaceChildren(empty("archive", "Ancora nessuna cartella. Quando un agente deve conservare o mostrare qualcosa ti chiede dove metterlo, oppure creane una tu.", creating ? null : btn("Nuova cartella", { icon: "plus", onclick: () => newButton.click() })));
      return;
    }
    if (level && !under.length) { list.replaceChildren(empty("archive", "Qui non c'è nessuna cartella.", btn("Torna agli artefatti", { icon: "back", href: "#/artefatti" }))); return; }
    const levelRow = (group, full) => artifactLevelRow(group, data.levelShares?.[group.path] || 0, full);
    if (words.length) {
      // Searching looks through every level and folder below this one, never inside the files.
      const matches = (text) => words.every((word) => text.toLowerCase().includes(word));
      const levels = artifactLevels(under, level).filter((group) => matches(group.path.slice(prefix.length)));
      const folders = under.filter((folder) => matches(`${folder.path.slice(prefix.length)} ${folder.title} ${folder.description}`));
      if (!levels.length && !folders.length) { list.replaceChildren(empty("search", "Nessuna cartella con queste parole.")); return; }
      list.replaceChildren(h("section", { class: "art-group" },
        h("h3", { class: "label" }, tr("Risultati"), h("span", {}, raw(String(levels.length + folders.length)))),
        h("div", { class: "art-list" }, [...levels.map((group) => levelRow(group, true)), ...folders.map((folder) => artifactFolderRow(folder, true))])));
      return;
    }
    const { groups, own } = artifactLevel(under, level);
    list.replaceChildren(h("section", { class: "art-group" },
      h("h3", { class: "label" }, level ? raw(level.split("/").at(-1)) : tr("Cartelle"), h("span", {}, raw(String(groups.length + own.length)))),
      h("div", { class: "art-list" }, [...groups.map((group) => levelRow(group, false)), ...own.map((folder) => artifactFolderRow(folder, false))])));
  }

  function newFolderForm() {
    const kind = { value: "files" };
    const kinds = h("div", { class: "segmented", role: "radiogroup", "aria-label": tr("Cosa contiene") },
      [["files", "File", "file"], ["site", "Sito", "globe"]].map(([key, label, name]) => h("button", { type: "button", role: "radio", class: key === kind.value ? "on" : "", "aria-checked": String(key === kind.value), onclick: (event) => {
        kind.value = key;
        for (const button of kinds.children) { button.classList.toggle("on", button === event.currentTarget); button.setAttribute("aria-checked", String(button === event.currentTarget)); }
      } }, icon(name), label)));
    const where = folderPathPicker(data.folders, level);
    const title = h("input", { type: "text", name: "title", placeholder: tr("Report trimestrali di Acme"), maxlength: 80, required: true });
    title.addEventListener("input", () => where.fromTitle(title.value));
    const direct = data.canManage ? field("Pubblicazione degli agenti", h("select", { name: "policy", "aria-label": tr("Pubblicazione della nuova cartella") },
      [["inherit", "Eredita dal livello"], ["review", "Con revisione"], ["direct", "Pubblica subito"]].map(([value, label]) => h("option", { value }, label)))) : null;
    const form = h("form", { class: "art-new stack" },
      field("Titolo", title),
      field("Dove va", where.node, "scegli un gruppo per livello, o creane uno; il nome della cartella viene dal titolo"),
      field("Cosa ci va", h("textarea", { name: "description", rows: 2, maxlength: 600, placeholder: tr("Gli agenti lo leggono per capire dove mettere le cose.") })),
      h("div", { class: "row" }, field("Contiene", kinds), direct, h("span", { class: "spacer" }),
        btn("Annulla", { cls: "ghost", onclick: () => { creating = false; draw(); } }),
        btn("Crea la cartella", { icon: "check", cls: "primary", type: "submit" })));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = new FormData(form);
      const wrong = where.problem();
      if (wrong) return toast(wrong, true);
      const created = await guard(api("/api/artifacts/folders", { method: "POST", body: { path: where.value(), title: values.get("title"), description: values.get("description"), kind: kind.value, policy: ["direct", "review"].includes(values.get("policy")) ? values.get("policy") : null } }), "Cartella creata");
      if (created) location.hash = `#/artefatti/${created.id}${data.encryptionRequired || new URLSearchParams(location.hash.split("?")[1] || "").get("encrypt") === "1" ? "/cifratura" : ""}`;
    });
    return panel({ icon: "folder", title: "Nuova cartella", hint: "Gli agenti la trovano nel brain e con artifact_folders: scrivi bene cosa ci va." }, form);
  }

  /** Sets aside every commit the list shows: they leave the reviews, stay in each folder's history, and nobody is told. */
  async function ignoreAll(shown) {
    const result = await guard(api("/api/artifacts/reviews/ignore", { method: "POST", body: { ids: shown.map((commit) => commit.id) } }));
    if (result) toast(result.skipped.length ? tr("Ignorati {done}, {left} non più in attesa", { done: result.ignored.length, left: result.skipped.length }) : tr("Ignorati {done} commit", { done: result.ignored.length }));
    await load();
  }

  function draw() {
    if (level) {
      foldersPane.replaceChildren(...[data.encryptionRequired && data.legacyFolders ? encryptionWarning() : null, creating ? newFolderForm() : null, h("div", { class: "art-search" }, search), list].filter(Boolean));
      if (!workspace) body.replaceChildren(foldersPane);
      drawList();
      return;
    }
    const reviews = data.reviews;
    const onAir = data.folders.filter((folder) => folder.head).length;
    body.replaceChildren(...[
      artifactsSwitch(""),
      data.encryptionRequired && data.legacyFolders ? encryptionWarning() : null,
      h("div", { class: "stats" },
        statCard({ icon: "archive", value: String(data.folders.length), label: "cartelle" }),
        statCard({ icon: "check", value: String(reviews.length), label: "da rivedere", href: reviews.length ? `#/artefatti/${reviews[0].folderId}/c/${reviews[0].id}` : null }),
        statCard({ icon: "radio", value: String(onAir), label: "in onda" }),
        statCard({ icon: "layers", value: raw(fmtBytes(data.quota.used)), label: "spazio", sub: raw(tr("di {limit}", { limit: fmtBytes(data.quota.limit) })), href: data.canManage ? "#/settings/spazio" : null })),
      reviews.length ? h("section", { class: "requests art-reviews", "aria-label": tr("Da rivedere") },
        h("div", { class: "label" }, h("span", {}, tr("Aspettano te")), h("i", { class: "count" }, raw(String(reviews.length))), h("span", { class: "spacer" }),
          reviews.length > 1 ? armedButton("Ignora tutti", "Conferma", { icon: "eye", cls: "ghost sm", onconfirm: () => ignoreAll(reviews) }) : null),
        reviews.slice(0, 8).map((commit) => {
          const folder = data.folders.find((item) => item.id === commit.folderId);
          return h("a", { class: "art-review", href: `#/artefatti/${commit.folderId}/c/${commit.id}` },
            artifactAuthor(commit.author),
            h("span", { class: "grow" }, h("b", {}, raw(commit.message)), h("small", {}, folder ? artifactPathLabel(folder.path) : null)),
            artifactCounts(commit.changes),
            commit.status === "conflict" ? badge("Conflitto", "err", "alert") : null,
            h("small", { class: "faint" }, raw(fmtTime(new Date(commit.createdAt).toISOString(), true))),
            icon("next", "chev"));
        })) : null,
      creating ? newFolderForm() : null,
      data.folders.length > 6 ? h("div", { class: "art-search" }, search) : null,
      list].filter(Boolean));
    drawList();
  }

  const foldersPane = h("div", { class: "stack" });
  const levelShares = h("div", { class: "stack art-level-shares" });
  const levelAccess = h("div", { class: "stack art-level-access" });
  const levelSettings = h("div", { class: "stack" });
  let workspace = null;
  let sharing = false;
  async function loadLevelShares() {
    let info;
    try { info = await api(`/api/artifacts/level?${new URLSearchParams({ path: level })}`); }
    catch (error) { levelAccess.replaceChildren(empty("alert", error.message)); levelSettings.replaceChildren(empty("alert", error.message)); return; }
    levelAccess.replaceChildren(info.canManage ? artifactLevelAccess(info, level) : empty("shield", "I permessi li cambia il proprietario."));
    levelSettings.replaceChildren(info.canManage ? artifactLevelSettings(info, level) : empty("shield", "Le impostazioni le cambia il proprietario."));
    const prefix = `${level}/`;
    const shareData = {
      folder: { id: `ag:${level}`, path: level, title: level.split("/").at(-1), kind: "files", group: true },
      shares: info.shares, canReview: info.canShare, shareHosting: info.shareHosting, shareSuffix: info.shareSuffix, activity: info.activity, people: info.people,
      tree: info.folders.filter((folder) => folder.served).map((folder) => ({ path: `${folder.path.slice(prefix.length)}/*` })),
    };
    const served = info.folders.filter((folder) => folder.served).length;
    const sharesView = artifactShares(shareData, "", {
      createUrl: `/api/artifacts/level/shares?${new URLSearchParams({ path: level })}`,
      reload: () => { sharing = false; return loadLevelShares(); },
      note: info.canShare ? tr(served === info.folders.length ? "Il link serve tutte le {count} cartelle di questo livello, e anche quelle che ci metterai dopo." : "Il link serve le {count} cartelle di questo livello che rivedi tu.", { count: served }) : "",
    });
    const [form, links] = Array.isArray(sharesView) ? sharesView : [null, sharesView];
    levelShares.replaceChildren(...[info.canShare && info.shareHosting ? btn("Nuovo link", { icon: "plus", cls: "primary", onclick: () => { sharing = !sharing; loadLevelShares(); } }) : null, sharing ? form : null, links].filter(Boolean));
    if (!workspace) {
      workspace = sectionWorkspace({ title: "Artefatti", base: `#/artefatti/livello/${encodeURIComponent(level)}`, current: levelSection, entries: [
        ["cartelle", "Cartelle", "folder", "Le cartelle di questo livello", foldersPane],
        ["permessi", "Permessi", "shield", "Accesso dei membri del team", levelAccess],
        ["condivisione", "Condivisione", "link", "Link per questo livello", levelShares],
        ...(info.canManage ? [["impostazioni", "Impostazioni", "sliders", "Pubblicazione degli agenti", levelSettings]] : []),
      ] });
      body.replaceChildren(workspace);
    }
  }

  async function load() {
    try {
      data = await api("/api/artifacts");
      setArtifactReviews(data.reviews.length);
      if (body.isConnected) draw();
      if (level && body.isConnected) loadLevelShares();
    } catch (error) { body.replaceChildren(h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(error.message)))); }
  }
  const parts = level ? level.split("/") : [];
  const crumbs = level ? artifactTrail(artifactLevelSteps(`${level}/`)) : null;
  shell(level
    ? [crumbs,
      pageHead(raw(parts.at(-1)), tr("Le cartelle e i livelli dentro {path}. Puoi condividerlo tutto con un solo link.", { path: `${level}/` }), [newButton]), body]
    : [pageHead("Artefatti", "Quello che gli agenti fanno sui loro computer, con tutte le versioni. Ogni caricamento è un commit e va in onda solo quando lo approvi.", [newButton]), body],
  { title: level ? parts.at(-1) : "Artefatti", back: level ? artifactLevelHref(parts.slice(0, -1).join("/")) : "", mode: "artifacts" });
  load();
}

const artifactLevelHref = (path) => (path ? `#/artefatti/in/${path.split("/").map(encodeURIComponent).join("/")}` : "#/artefatti");

/** The one way up on every artifact page: Artefatti, each level, the folder, its subfolders; every step but the last is a link. */
function artifactTrail(steps) {
  const all = [{ label: "Artefatti", href: "#/artefatti", icon: "archive" }, ...steps];
  return h("nav", { class: "art-crumbs", "aria-label": tr("Percorso") }, all.map((step, index) => {
    const body = [step.icon ? icon(step.icon) : null, h("span", {}, index ? raw(step.label) : step.label)];
    const last = index === all.length - 1;
    return [index ? h("span", { class: "sep", "aria-hidden": "true" }, "/") : null,
      last ? h("b", { "aria-current": "page" }, ...body) : h("a", { href: step.href }, ...body)];
  }).flat().filter(Boolean));
}

/** The levels a folder path sits in, as trail steps. */
const artifactLevelSteps = (path) => {
  const parts = String(path).split("/").slice(0, -1);
  return parts.map((part, index) => ({ label: part, href: artifactLevelHref(parts.slice(0, index + 1).join("/")) }));
};

/** What a level holds, one step down: the levels below it, each with all its folders, and its own folders. */
function artifactLevel(folders, level) {
  const prefix = level ? `${level}/` : "";
  const groups = new Map();
  const own = [];
  for (const folder of folders) {
    if (!folder.path.startsWith(prefix)) continue;
    const rest = folder.path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash < 0) { own.push(folder); continue; }
    const name = rest.slice(0, slash);
    if (!groups.has(name)) groups.set(name, { name, path: `${prefix}${name}`, folders: [] });
    groups.get(name).folders.push(folder);
  }
  return { groups: [...groups.values()].sort((a, b) => a.name.localeCompare(b.name)), own: own.sort((a, b) => a.path.localeCompare(b.path)) };
}

/** Every level below this one, at any depth: what a search goes through beside the folders. */
function artifactLevels(folders, level) {
  const prefix = level ? `${level}/` : "";
  const found = new Map();
  for (const folder of folders) {
    const parts = folder.path.slice(prefix.length).split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      const path = `${prefix}${parts.slice(0, depth).join("/")}`;
      if (!found.has(path)) found.set(path, { name: parts[depth - 1], path, folders: [] });
      found.get(path).folders.push(folder);
    }
  }
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function artifactLevelRow(group, shares = 0, full = false) {
  const { folders } = group;
  const pending = folders.reduce((sum, folder) => sum + (folder.pending || 0), 0);
  const last = Math.max(...folders.map((folder) => folder.lastActivity || 0));
  const cls = folders.some((folder) => folder.conflicts) ? " err" : pending ? " busy" : folders.some((folder) => folder.head) ? " on" : "";
  const names = [...new Set(folders.map((folder) => folder.path.slice(group.path.length + 1).split("/")[0]))];
  return h("a", { class: "art-row art-level-row", href: artifactLevelHref(group.path) },
    h("i", { class: `led${cls}`, "aria-hidden": "true" }),
    h("span", { class: "panel-ico art-level-ico" }, icon("folder")),
    h("span", { class: "grow art-row-text" }, full ? artifactPathLabel(group.path) : h("span", { class: "art-path" }, h("b", {}, raw(group.name))),
      h("small", {}, raw(`${folders.length === 1 ? tr("1 cartella") : tr("{count} cartelle", { count: folders.length })} · ${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""}`))),
    h("span", { class: "art-row-meta" },
      pending ? badge(tr("{count} da rivedere", { count: pending }), "warn") : null,
      shares ? badge(String(shares), "", "link") : null,
      last ? h("small", {}, raw(fmtTime(new Date(last).toISOString(), true))) : null),
    icon("next", "chev"));
}

function artifactFolderRow(folder, full = false) {
  const name = folder.path.split("/").at(-1);
  return h("a", { class: "art-row", href: `#/artefatti/${folder.id}` },
    artifactLed(folder),
    h("span", { class: "panel-ico" }, icon(folder.kind === "site" ? "globe" : "folder")),
    h("span", { class: "grow art-row-text" }, full ? artifactPathLabel(folder.path) : h("span", { class: "art-path" }, h("b", {}, raw(name))), h("small", {}, raw(folder.title !== name ? folder.title : folder.description || folder.title))),
    h("span", { class: "art-row-meta" },
      folder.pending ? badge(tr("{count} da rivedere", { count: folder.pending }), "warn") : null,
      folder.conflicts ? badge("Conflitto", "err", "alert") : null,
      folder.shares ? badge(String(folder.shares), "", "link") : null,
      h("small", {}, raw(folder.head ? `${fileCount(folder.files)} · ${fmtBytes(folder.bytes)}` : tr("niente in onda")), raw(` · ${fmtTime(new Date(folder.lastActivity).toISOString(), true)}`))),
    icon("next", "chev"));
}

/** What a file is, read from its name: what the preview can do with it. */
function artifactKind(path) {
  if (ARTIFACT_IMAGE.test(path)) return "image";
  if (ARTIFACT_VIDEO.test(path)) return "video";
  if (ARTIFACT_AUDIO.test(path)) return "audio";
  if (ARTIFACT_TEXT.test(path) || !/\.[a-z0-9]+$/i.test(path.split("/").at(-1))) return "text";
  return "other";
}

/**
 * One file, shown the way the panel may show it: pictures and media as they are,
 * text as text with line numbers, anything else to download. Never rendered as a page.
 */
async function artifactPreview(url, path, size, edit = null, local = null) {
  if (S.data?.encryptionRequired && !local) edit = null;
  const kind = artifactKind(path);
  // A decrypted file lives only in this browser: it is saved from memory instead of fetched again.
  const saveLocal = () => btn("Scarica", { icon: "download", cls: "sm ghost", onclick: () => Promise.resolve(local.download()).catch((error) => toast(error.message, true)) });
  const download = local ? saveLocal() : btn("Scarica", { icon: "download", cls: "sm ghost", href: `${url}?download=1` });
  // Full screen: the browser's own when it has one, otherwise the preview covers the page until Esc.
  const full = btn("", { icon: "maximize", cls: "sm ghost", title: "Schermo intero", onclick: () => {
    const box = full.closest(".art-preview");
    if (!box) return;
    if (document.fullscreenElement) return document.exitFullscreen?.();
    if (box.classList.contains("full")) return box.classList.remove("full");
    if (box.requestFullscreen) box.requestFullscreen().catch(() => box.classList.add("full"));
    else box.classList.add("full");
  } });
  let source = null;
  // A text the panel can write back: opened in its editor, saved as a new commit like an upload.
  const change = edit && (local ? local.editable : ARTIFACT_EDITABLE.test(path)) && size <= 1024 * 1024 ? btn(edit.canReview ? "Modifica" : "Proponi una modifica", { icon: "edit", cls: "sm ghost", onclick: async () => {
    const box = change.closest(".art-preview");
    if (!box) return;
    if (source === null) {
      try { source = local ? await local.blob.text() : await (await fetch(url, { credentials: "same-origin" })).text(); } catch (error) { return toast(error.message, true); }
    }
    const restore = [...box.childNodes];
    const onCancel = () => box.replaceChildren(...restore);
    const onSave = async (text, message) => {
      if (text === source) { toast("Nessuna modifica da salvare"); return false; }
      if (local?.save) {
        try { await local.save(text); toast("Versione cifrata salvata."); return true; } catch (error) { toast(error.message, true); return false; }
      }
      try {
        const done = await saveArtifactText({ folder: edit.folder, head: edit.head, path, text, message });
        toast(done.commit.status === "published" ? tr("Salvato: {message}", { message: done.commit.message }) : "Proposta: aspetta una revisione");
        edit.onSaved(done.commit);
        return true;
      } catch (error) { toast(error.message, true); return false; }
    };
    const editor = /\.(csv|tsv)$/i.test(path) && source.length < 3 * 1024 * 1024 ? csvEditor(source, /\.tsv$/i.test(path) ? "\t" : "", { onSave, onCancel }) : textEditor(source, path, { onSave, onCancel });
    box.replaceChildren(h("header", { class: "art-preview-head" }, h("span", { class: "grow" }, h("b", {}, raw(path.split("/").at(-1))), h("small", {}, raw(tr("Modifica · {path}", { path })))), full), editor);
    box.querySelector("textarea")?.focus?.();
  } }) : null;
  // Taking a file out is a commit too: a reviewer's goes on air, anyone else's waits for a review.
  const drop = edit?.onRemove ? armedButton(edit.canReview ? "Elimina" : "Proponi di eliminare", edit.canReview ? "Elimina davvero" : "Proponi davvero", { cls: "sm ghost", onconfirm: () => edit.onRemove(path) }) : null;
  const title = h("span", { class: "grow" }, h("b", {}, raw(path.split("/").at(-1))), h("small", {}, raw(`${path} · ${fmtBytes(size)}`)));
  const head = h("header", { class: "art-preview-head" }, title, ...(local?.extra || []), change, full, download, drop);
  if (kind === "image") return [head, h("div", { class: "art-media checker" }, h("img", { src: url, alt: raw(path) }))];
  if (kind === "video") return [head, h("div", { class: "art-media" }, h("video", { src: url, controls: true, preload: "metadata" }))];
  if (kind === "audio") return [head, h("div", { class: "art-media" }, h("audio", { src: url, controls: true, preload: "metadata" }))];
  // A decrypted PDF stays out of the panel's frames (they accept only separate hosts): it opens in a tab of its own.
  if (local && /\.pdf$/i.test(path) && local.blob) return [head, h("div", { class: "art-noview" }, icon("file"), h("p", {}, "PDF decifrato in questo browser: aprilo in una scheda o scaricalo."),
    h("div", { class: "row" }, btn("Apri", { icon: "external", cls: "sm primary", onclick: () => window.open(url, "_blank", "noopener") }), saveLocal()))];
  // A PDF is rendered by the browser itself, so it is framed from an address apart from the panel.
  const commitId = /\/api\/artifacts\/commits\/(ac_[a-f0-9]{12})\/files\//.exec(url)?.[1];
  if (/\.pdf$/i.test(path) && commitId) {
    try {
      const view = await api(`/api/artifacts/commits/${commitId}/view?${new URLSearchParams({ path })}`);
      if (view.url) return [head, h("iframe", { class: "art-pdf", src: view.url, title: raw(path), referrerpolicy: "no-referrer" })];
    } catch {}
  }
  // A web page is shown as the site it belongs to, framed apart from the panel; its source is one switch away.
  if (/\.html?$/i.test(path) && commitId) {
    let view = null;
    try { view = await api(`/api/artifacts/commits/${commitId}/view?${new URLSearchParams({ path })}`); } catch {}
    if (view?.url) {
      const frame = h("iframe", { class: "art-pdf art-site", src: view.url, title: raw(path), referrerpolicy: "no-referrer", sandbox: "allow-scripts allow-same-origin allow-forms allow-popups allow-modals" });
      const body = h("div", { class: "art-site-body" }, frame);
      let code = null;
      const show = async (which) => {
        for (const [mode, button] of buttons) {
          button.classList.toggle("on", mode === which);
          button.setAttribute("aria-selected", String(mode === which));
        }
        if (which === "page") return body.replaceChildren(frame);
        if (!code) {
          const text = await artifactText(url);
          if (text === null) return toast("Non riesco a leggere il codice di questa pagina", true);
          source = text;
          code = codeLines(text);
        }
        body.replaceChildren(...code);
      };
      const buttons = [["page", "Anteprima", "eye"], ["code", "Codice sorgente", "code"]].map(([mode, label, name]) => [mode,
        h("button", { type: "button", role: "tab", class: mode === "page" ? "on" : "", "aria-selected": String(mode === "page"), onclick: () => show(mode) }, icon(name), label)]);
      const modes = h("div", { class: "segmented art-modes", role: "tablist", "aria-label": tr("Come vedere la pagina") }, buttons.map(([, button]) => button));
      return [h("header", { class: "art-preview-head" }, title, modes, change, full, download, drop), body];
    }
  }
  if (kind === "text" && size <= 2 * 1024 * 1024 && (!local || local.blob)) {
    const text = local ? await local.blob.text() : await artifactText(url);
    if (text !== null) {
      source = text;
      if (/\.(csv|tsv)$/i.test(path)) {
        const table = artifactTable(text, /\.tsv$/i.test(path) ? "\t" : "");
        if (table) return [head, table];
      }
      if (/\.(md|markdown)$/i.test(path)) return [head, h("div", { class: "md art-md" }, markdown(text))];
      return [head, ...codeLines(text)];
    }
  }
  return [head, h("div", { class: "art-noview" }, icon("file"), h("p", {}, "Il pannello non mostra questo tipo di file: scaricalo."), local ? saveLocal() : download.cloneNode(true))];
}

/** A stored file read as text, as the panel serves it (plain text only), or null. */
async function artifactText(url) {
  try {
    const response = await fetch(url, { credentials: "same-origin" });
    if (response.ok && /^text\/plain/.test(response.headers.get("content-type") || "")) return await response.text();
  } catch {}
  return null;
}

/** A text with its line numbers, the first 3000 lines of it. */
function codeLines(text) {
  const lines = text.split("\n");
  const shown = lines.slice(0, 3000);
  return [h("pre", { class: "art-code" }, h("code", {}, shown.map((line, index) => h("span", { class: "art-line" }, h("i", { "aria-hidden": "true" }, raw(String(index + 1))), raw(line || " "))))),
    lines.length > shown.length ? h("p", { class: "muted small" }, tr("Mostrate le prime {shown} righe di {total}: scarica il file per il resto.", { shown: shown.length, total: lines.length })) : null].filter(Boolean);
}

/** A CSV or TSV read whole: its separator (guessed from the first line), its records, how many. */
function parseCsv(text, separator = "") {
  const first = text.split("\n", 1)[0];
  const sep = separator || [",", ";", "\t"].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  // A quoted cell may hold the separator and line breaks; every record counts, blank lines do not.
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const end = () => { row.push(cell.replace(/\r$/, "")); if (row.length > 1 || row[0]) rows.push(row); row = []; cell = ""; };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"' && !cell) quoted = true;
    else if (char === sep) { row.push(cell); cell = ""; }
    else if (char === "\n") end();
    else cell += char;
  }
  if (cell || row.length) end();
  return { sep, rows, crlf: text.includes("\r\n") };
}

/** Records back into CSV text: a cell is quoted when it holds the separator, a quote, a line break or edge spaces. */
function csvText(rows, sep, crlf = false) {
  const cell = (value) => (/["\r\n]/.test(value) || value.includes(sep) || /^\s|\s$/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  const eol = crlf ? "\r\n" : "\n";
  return rows.map((row) => row.map((value) => cell(String(value ?? ""))).join(sep)).join(eol) + eol;
}

/** Widths to start from: as wide as what a column holds, between 80 and 360 pixels; long text wraps. */
function csvWidths(rows) {
  const columns = Math.max(...rows.map((row) => row.length));
  const sample = rows.slice(0, 200);
  return Array.from({ length: columns }, (_, index) => {
    const lengths = sample.map((row) => String(row[index] ?? "").length).sort((a, b) => a - b);
    const typical = lengths[Math.floor(lengths.length * 0.9)] || 0;
    return Math.round(Math.min(360, Math.max(80, Math.max(String(rows[0]?.[index] ?? "").length, typical) * 7.6 + 26)));
  });
}

/** A table whose columns grow or shrink by dragging the edge of their heading; a double click puts one back. */
function resizableTable(widths, head, body) {
  const cols = widths.map((width) => h("col", { vars: { "--w": `${width}px` } }));
  const table = h("table", { vars: { "--total": `${widths.reduce((sum, width) => sum + width, 0)}px` } }, h("colgroup", {}, cols), head, body);
  const total = () => table.style.setProperty("--total", `${cols.reduce((sum, col) => sum + parseFloat(col.style.getPropertyValue("--w")), 0)}px`);
  for (const [index, th] of [...(head.querySelector?.("tr")?.children || [])].entries()) {
    const grip = h("span", { class: "grip", "aria-hidden": "true" });
    grip.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      const start = event.clientX;
      const from = parseFloat(cols[index].style.getPropertyValue("--w"));
      grip.setPointerCapture?.(event.pointerId);
      const move = (moved) => { cols[index].style.setProperty("--w", `${Math.min(1200, Math.max(48, from + moved.clientX - start))}px`); total(); };
      const up = () => { grip.removeEventListener("pointermove", move); grip.removeEventListener("pointerup", up); };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up);
    });
    grip.addEventListener("dblclick", () => { cols[index].style.setProperty("--w", `${widths[index]}px`); total(); });
    th.append(grip);
  }
  return table;
}

/** A CSV or TSV as a table: the first 500 rows under a sticky header, contained in its frame, columns to resize. */
function artifactTable(text, separator = "") {
  const { rows } = parseCsv(text, separator);
  if (rows.length < 1 || rows.every((line) => line.length < 2)) return null;
  const [header, ...body] = rows;
  const total = body.length;
  const widths = csvWidths(rows);
  const table = resizableTable(widths,
    h("thead", {}, h("tr", {}, widths.map((_, index) => h("th", {}, h("span", {}, raw(header[index] ?? "")))))),
    h("tbody", {}, body.slice(0, 500).map((line) => h("tr", {}, widths.map((_, index) => {
      const value = String(line[index] ?? "");
      return h("td", { class: /^-?[\d.,]+%?$/.test(value.trim()) ? "num" : "" }, raw(value));
    })))));
  return h("div", { class: "stack-sm art-table-box" },
    h("div", { class: "art-sheet" }, table),
    h("p", { class: "muted small" }, raw(total > 500 ? tr("Le prime 500 righe di {total}: scarica il file per il resto.", { total }) : tr(total === 1 ? "1 riga" : "{count} righe", { count: total }))));
}

/**
 * Editing a CSV as a grid: every cell a field, rows and columns to add or take away.
 * Saving writes the file back with its own separator and line ends.
 */
function csvEditor(text, separator, { onSave, onCancel }) {
  const { sep, rows, crlf } = parseCsv(text, separator);
  const data = rows.length ? rows.map((row) => [...row]) : [["", ""]];
  let width = Math.max(...data.map((row) => row.length));
  for (const row of data) while (row.length < width) row.push("");
  const box = h("div", { class: "art-sheet editing" });
  const draw = () => {
    const widths = csvWidths(data).map((value) => Math.max(value, 120));
    const field = (rowIndex, colIndex) => {
      const input = h("textarea", { rows: 1, class: "cell", spellcheck: "false", value: data[rowIndex][colIndex], "aria-label": tr("Riga {row}, colonna {col}", { row: rowIndex, col: colIndex + 1 }) });
      input.addEventListener("input", () => { data[rowIndex][colIndex] = input.value; });
      return input;
    };
    const remove = (rowIndex) => h("button", { type: "button", class: "row-x", title: tr("Togli la riga"), "aria-label": tr("Togli la riga"), onclick: () => { data.splice(rowIndex, 1); draw(); } }, icon("close"));
    box.replaceChildren(resizableTable([44, ...widths],
      h("thead", {}, h("tr", {}, h("th", { class: "row-n" }, "#"), data[0].map((_, colIndex) => h("th", {}, field(0, colIndex))))),
      h("tbody", {}, data.slice(1).map((row, offset) => h("tr", {}, h("td", { class: "row-n" }, raw(String(offset + 1)), remove(offset + 1)), row.map((_, colIndex) => h("td", {}, field(offset + 1, colIndex))))))));
  };
  draw();
  const message = h("input", { type: "text", maxlength: 300, placeholder: tr("Cosa hai cambiato (facoltativo)"), "aria-label": tr("Cosa hai cambiato") });
  const save = btn("Salva", { icon: "check", cls: "sm primary", onclick: async () => {
    save.disabled = true;
    const ok = await onSave(csvText(data, sep, crlf), message.value.trim());
    save.disabled = false;
    return ok;
  } });
  return h("div", { class: "stack-sm art-editor" },
    h("div", { class: "row art-editor-tools" },
      btn("Aggiungi riga", { icon: "plus", cls: "sm ghost", onclick: () => { data.push(Array.from({ length: width }, () => "")); draw(); box.scrollTop = box.scrollHeight; } }),
      btn("Aggiungi colonna", { icon: "plus", cls: "sm ghost", onclick: () => { width += 1; for (const row of data) row.push(""); draw(); box.scrollLeft = box.scrollWidth; } }),
      width > 1 ? btn("Togli l'ultima colonna", { icon: "minus", cls: "sm ghost", onclick: () => { width -= 1; for (const row of data) row.pop(); draw(); } }) : null),
    box,
    h("div", { class: "row art-editor-save" }, message, btn("Annulla", { cls: "sm ghost", onclick: onCancel }), save));
}

/** Editing a text, a Markdown file with its rendering beside it as it is written. */
function textEditor(text, path, { onSave, onCancel }) {
  const area = h("textarea", { class: "mono art-editor-text", spellcheck: "false", value: text, "aria-label": tr("Testo del file") });
  const isMarkdown = /\.(md|markdown)$/i.test(path);
  const rendered = isMarkdown ? h("div", { class: "md art-md art-editor-preview" }, markdown(text)) : null;
  let timer = null;
  if (rendered) area.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => rendered.replaceChildren(...markdown(area.value)), 200); });
  const message = h("input", { type: "text", maxlength: 300, placeholder: tr("Cosa hai cambiato (facoltativo)"), "aria-label": tr("Cosa hai cambiato") });
  const save = btn("Salva", { icon: "check", cls: "sm primary", onclick: async () => {
    save.disabled = true;
    await onSave(area.value.endsWith("\n") || !text.endsWith("\n") ? area.value : `${area.value}\n`, message.value.trim());
    save.disabled = false;
  } });
  return h("div", { class: "stack-sm art-editor" },
    h("div", { class: `art-editor-split${rendered ? " two" : ""}` }, area, rendered),
    h("div", { class: "row art-editor-save" }, message, btn("Annulla", { cls: "sm ghost", onclick: onCancel }), save));
}

/** A file written back from the panel: its bytes as an upload, then one commit over the version that was open. */
async function saveArtifactText({ folder, head, path, text, message }) {
  const response = await fetch(`/api/artifacts/folders/${folder.id}/blobs`, { method: "POST", headers: { "X-Cora": "1", "Content-Type": "application/octet-stream" }, body: text, credentials: "same-origin" });
  const sent = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(sent.error || response.statusText);
  return api(`/api/artifacts/folders/${folder.id}/upload`, { method: "POST", body: { base: head.id, files: [{ path, sha: sent.sha }], message: message || tr("Modificato {name}", { name: path.split("/").at(-1) }) } });
}

const ARTIFACT_EDITABLE = /\.(md|markdown|csv|tsv|txt|json|ya?ml|toml|ini)$/i;

document.addEventListener?.("keydown", (event) => { if (event.key === "Escape") document.querySelector(".art-preview.full")?.classList.remove("full"); });

/** The folder a File tab is looking at, from the address: segments as typed, never ".." or empty. */
function artifactDir(parts) {
  const dir = [];
  for (const part of parts) {
    let name;
    try { name = decodeURIComponent(part); } catch { return ""; }
    if (!name || name === "." || name === ".." || name.includes("/")) continue;
    dir.push(name);
  }
  return dir.join("/");
}

const artifactDirHref = (folderId, dir) => `#/artefatti/${folderId}/file${dir ? `/${dir.split("/").map(encodeURIComponent).join("/")}` : ""}`;

// What never leaves a computer with a folder, as on the agents' desktops.
const UPLOAD_SKIP = /(^|\/)(\.git|node_modules|__pycache__)(\/|$)|(^|\/)(\.DS_Store|Thumbs\.db)$/;
const UPLOAD_MAX = 100 * 1024 * 1024;

/** Files dropped on the page, folders walked into, each with the path it had under what was dropped. */
async function droppedFiles(transfer) {
  const entries = [...(transfer.items || [])].map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return [...(transfer.files || [])].map((file) => ({ file, path: file.name }));
  const out = [];
  const walk = async (entry, prefix) => {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      out.push({ file, path: `${prefix}${file.name}` });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
      }
    }
  };
  for (const entry of entries) await walk(entry, "");
  return out;
}

/**
 * Sends files into a folder at a path: each file's bytes on their own, then one
 * commit that lays them there. Returns the commit, published or proposed.
 */
async function uploadArtifactFiles(folder, { dir, base, items, onProgress = () => {} }) {
  const kept = items.filter((item) => !UPLOAD_SKIP.test(item.path));
  const tooBig = kept.find((item) => item.file.size > UPLOAD_MAX);
  if (tooBig) throw new Error(tr("{name} supera i 100 MB: caricalo a parte, o fallo caricare a un agente", { name: tooBig.path }));
  if (!kept.length) throw new Error(tr("Nessun file da caricare"));
  const placed = [];
  let sent = 0;
  const total = kept.reduce((sum, item) => sum + item.file.size, 0);
  for (const item of kept) {
    onProgress({ done: placed.length, count: kept.length, sent, total, name: item.path });
    const response = await fetch(`/api/artifacts/folders/${folder.id}/blobs`, { method: "POST", headers: { "X-Cora": "1", "Content-Type": "application/octet-stream" }, body: item.file, credentials: "same-origin" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${item.path}: ${data.error || response.statusText}`);
    placed.push({ path: item.path, sha: data.sha });
    sent += item.file.size;
  }
  onProgress({ done: placed.length, count: kept.length, sent, total, name: "" });
  return api(`/api/artifacts/folders/${folder.id}/upload`, { method: "POST", body: { dir, base, files: placed } });
}

async function renderArtifactFolder(id, tab, dir = "") {
  const view = location.hash;
  const slot = h("div", { class: "stack" }, panel({}, skeleton("rows", 4)));
  shell([slot], { title: "Artefatti", back: "#/artefatti", mode: "artifacts" });
  let data;
  try { data = await api(`/api/artifacts/folders/${id}`); }
  catch (error) { slot.replaceChildren(empty("archive", error.message, btn("Torna agli artefatti", { icon: "back", href: "#/artefatti" }))); return; }
  if (location.hash !== view) return;
  const { folder } = data;
  if (data.encrypted) {
    try { await renderEncryptedArtifactFolder(data, tab, dir, view); }
    catch (error) { slot.replaceChildren(empty("lock", error.message, btn("Riprova", { onclick: () => renderArtifactFolder(id, tab, dir) }))); }
    return;
  }
  const head = data.commits.find((commit) => commit.id === folder.head) || null;
  const pending = data.commits.filter((commit) => commit.status === "proposed" || commit.status === "conflict");
  const TABS = [["file", "File", "file"], ["commit", "Commit", "commit"], ["condivisione", "Condivisione", "link"], ...(data.canReview ? [["registro", "Registro", "clock"]] : []), ["permessi", "Permessi", "shield"], ...(data.canEncrypt ? [["cifratura", "Cifratura", "lock"]] : []), ["impostazioni", "Impostazioni", "sliders"]];
  const content = h("div", { class: "stack" });
  // Inside a subfolder the page is that subfolder's: its name, its path, the way up one level.
  const parent = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
  const levelHref = (key) => (key === "file" ? artifactDirHref(folder.id, dir) : `#/artefatti/${folder.id}/${key}${dir ? `?in=${encodeURIComponent(dir)}` : ""}`);
  shell([
    artifactTrail([...artifactLevelSteps(folder.path),
      { label: folder.path.split("/").at(-1), href: tab === "file" ? artifactDirHref(folder.id, "") : `#/artefatti/${folder.id}/${tab}`, icon: "folder" },
      ...(dir ? dir.split("/") : []).map((part, index, all) => ({ label: part, href: tab === "file" ? artifactDirHref(folder.id, all.slice(0, index + 1).join("/")) : `#/artefatti/${folder.id}/${tab}?in=${encodeURIComponent(all.slice(0, index + 1).join("/"))}` }))]),
    pageHead(raw(dir ? dir.split("/").at(-1) : folder.title), h("span", { class: "art-head-meta" },
      badge(folder.kind === "site" ? "Sito" : "Cartella", "", folder.kind === "site" ? "globe" : "folder"),
      badge(folder.policy === "direct" ? "Pubblica subito" : "Con revisione", folder.policy === "direct" ? "warn" : "", folder.policy === "direct" ? "spark" : "check"))),
    data.legacyPlaintext ? encryptionWarning("Cifratura obbligatoria attiva: questi file sono ancora in chiaro.") : null,
    folder.description && !dir ? h("p", { class: "lead art-lead" }, raw(folder.description)) : dir ? h("p", { class: "lead art-lead" }, raw(tr("Una sottocartella di {title}", { title: folder.title }))) : null,
    h("div", { class: `art-onair${head ? " on" : ""}` },
      h("span", { class: `art-lamp${head ? " on" : ""}` }, h("i"), h("span", {}, head ? tr("In onda") : tr("Spento"))),
      head ? h("span", { class: "grow art-onair-text" },
        h("b", {}, raw(head.message)),
        h("small", {}, h("code", {}, raw(head.short)), artifactAuthor(head.author), raw(` · ${fmtTime(new Date(head.publishedAt || head.createdAt).toISOString(), true)} · ${fileCount(head.files)} · ${fmtBytes(head.bytes)}`)))
        : h("span", { class: "grow art-onair-text" }, h("b", {}, "Niente in onda"), h("small", {}, "Il primo commit approvato va in onda qui.")),
      pending.length ? btn(tr("Rivedi ({count})", { count: pending.length }), { icon: "check", cls: "primary sm", href: `#/artefatti/${folder.id}/c/${pending[0].id}` }) : null),
    h("nav", { class: "tabs" }, TABS.map(([key, label, name]) => {
      const count = key === "commit" ? data.commits.length : key === "file" ? data.tree.length : key === "condivisione" ? data.shares.filter((share) => share.status !== "revoked").length : null;
      return h("a", { href: levelHref(key), class: key === tab ? "active" : "" }, icon(name), h("span", {}, label), count ? h("i", { class: "count" }, raw(String(count))) : null);
    })),
    content,
  ], { title: folder.title, back: dir ? artifactDirHref(folder.id, parent) : artifactLevelHref(folder.path.split("/").slice(0, -1).join("/")), mode: "artifacts" });
  document.querySelector(".tabs a.active")?.scrollIntoView({ block: "nearest", inline: "center" });
  const shown = tab === "cifratura" ? artifactEncryption(data, () => renderArtifactFolder(id, tab, dir)) : tab === "commit" ? artifactTakes(data) : ["permessi", "impostazioni"].includes(tab) ? artifactPermissions(data, { settings: tab === "impostazioni" }) : tab === "condivisione" ? artifactShares(data, dir) : tab === "registro" && data.canReview ? artifactLog(data) : artifactFiles(data, head, dir);
  content.replaceChildren(...[shown].flat().filter(Boolean));
}

/**
 * An encrypted folder dressed exactly like any other: the same trail, title, badges, tabs and file browser.
 * Its key lives in this mounted view, so tabs and subfolders change in place instead of remounting it.
 */
async function renderEncryptedArtifactFolder(data, tab, dir, view) {
  const { folder } = data;
  const state = { tab, dir };
  const top = h("div", { class: "stack" });
  const tabs = h("nav", { class: "tabs" });
  const levelBack = artifactLevelHref(folder.path.split("/").slice(0, -1).join("/"));
  let workspace = null;
  const draw = () => {
    const { tab: current, dir: at } = state;
    const parts = at ? at.split("/") : [];
    const href = (key, d = "") => (key === "file" ? artifactDirHref(folder.id, d) : `#/artefatti/${folder.id}/${key}`);
    top.replaceChildren(
      artifactTrail([...artifactLevelSteps(folder.path),
        { label: folder.path.split("/").at(-1), href: href(current), icon: "folder" },
        ...(current === "file" ? parts : []).map((part, index) => ({ label: part, href: artifactDirHref(folder.id, parts.slice(0, index + 1).join("/")) }))]),
      pageHead(raw(current === "file" && at ? parts.at(-1) : folder.title), h("span", { class: "art-head-meta" },
        badge(folder.kind === "site" ? "Sito" : "Cartella", "", folder.kind === "site" ? "globe" : "folder"),
        badge("Cifrata", "", "lock")), workspace.lockButton),
      current === "file" && at ? h("p", { class: "lead art-lead" }, raw(tr("Una sottocartella di {title}", { title: folder.title }))) : folder.description ? h("p", { class: "lead art-lead" }, raw(folder.description)) : "",
      tabs);
    top.querySelector(".page-head")?.classList.add("art-enc-head");
    tabs.replaceChildren(...workspace.tabs().map(([key, label, name, count]) =>
      h("a", { href: href(key, key === "file" ? at : ""), class: key === current ? "active" : "" }, icon(name), h("span", {}, label), count ? h("i", { class: "count" }, raw(String(count))) : null)));
    app.querySelector(".appbar a.icon-btn")?.setAttribute("href", current === "file" && at ? artifactDirHref(folder.id, parts.slice(0, -1).join("/")) : levelBack);
  };
  workspace = await encryptedFolderPanel({ ...encryptedUI(), people: data.people || [],
    permissions: () => artifactPermissions(data), folderSettings: () => artifactPermissions(data, { settings: true }),
    preview: artifactPreview, artifactKind, fmtBytes, fileCount, icon, skeleton, toast, droppedFiles, textEditor,
    path: folder.path, dir, changed: () => draw() }, folder, tab, S.data.agents, () => renderArtifactFolder(folder.id, route()[2] || state.tab, state.dir));
  if (location.hash !== view) return;
  draw();
  shell([top, workspace], { title: folder.title, back: dir ? artifactDirHref(folder.id, dir.split("/").slice(0, -1).join("/")) : levelBack, mode: "artifacts" });
  draw();
  document.querySelector(".tabs a.active")?.scrollIntoView({ block: "nearest", inline: "center" });
  S.encryptedView = { id: folder.id, alive: () => workspace.isConnected, navigate: (next, at) => {
    state.tab = next;
    if (next === "file") state.dir = at;
    workspace.show(state.tab, state.dir);
    draw();
    document.querySelector(".tabs a.active")?.scrollIntoView({ block: "nearest", inline: "center" });
  } };
  await workspace.openRemembered();
}

function encryptionWarning(message = "Cifratura obbligatoria attiva: alcune cartelle contengono ancora file in chiaro.") {
  return h("aside", { class: "encryption-warning", role: "note", "aria-label": tr("Avviso cifratura") }, icon("alert"),
    h("div", { class: "stack-sm grow" }, h("strong", {}, message), h("p", {}, "Lo storico resta accessibile. I nuovi contenuti devono essere cifrati; nessun dato precedente viene convertito automaticamente.")),
    btn("Crea cartella cifrata", { icon: "lock", cls: "sm ghost", href: "#/artefatti?encrypt=1" }));
}

function artifactEncryption(data, reload) {
  if (!data.canEncrypt) return panel({ icon: "lock", title: "Spazio cifrato" }, h("p", {}, "Solo il proprietario della cartella può attivare la cifratura."));
  if (data.commits.length || data.shares.length) return panel({ icon: "lock", title: "Spazio cifrato" }, h("p", {}, "I file e le versioni esistenti restano accessibili in chiaro. Per i prossimi documenti crea una cartella cifrata: lo storico non viene convertito automaticamente."), btn("Crea cartella cifrata", { icon: "lock", cls: "primary", href: "#/artefatti?encrypt=1" }));
  return encryptedSetup(encryptedUI(), data.folder, reload);
}

/**
 * The served version as folders to walk into, beside a preview of the file chosen,
 * and an upload that lands where the person is standing.
 */
function artifactFiles(data, head, dir = "") {
  const { folder } = data;
  const all = head ? data.tree : [];
  const inside = dir ? `${dir}/` : "";
  // A folder holds files or does not exist, as in git: one made here stays empty until something is uploaded into it.
  const fresh = Boolean(dir) && !all.some((file) => file.path.startsWith(inside));
  const here = dir ? `${dir}/` : "";
  const dirs = new Map();
  const files = [];
  for (const file of all) {
    if (!file.path.startsWith(here)) continue;
    const rest = file.path.slice(here.length);
    const slash = rest.indexOf("/");
    if (slash === -1) files.push({ ...file, name: rest });
    else {
      const name = rest.slice(0, slash);
      const entry = dirs.get(name) || { name, count: 0, size: 0 };
      entry.count += 1;
      entry.size += file.size;
      dirs.set(name, entry);
    }
  }
  const preview = h("div", { class: "art-preview" }, h("div", { class: "art-noview" }, icon("eye"), h("p", {}, "Scegli un file per vederlo.")));
  let chosen = null;
  const open = async (file, row, { scroll = true } = {}) => {
    chosen = file.path;
    for (const item of list.querySelectorAll(".art-file")) item.classList.toggle("on", item === row);
    preview.replaceChildren(skeleton("rows", 2));
    const shown = await artifactPreview(`/api/artifacts/commits/${head.id}/files/${artifactPath(file.path)}`, file.path, file.size, data.canUpload === false ? null : {
      folder, head, canReview: data.canPublish && !data.encryptionRequired,
      onSaved: (commit) => {
        if (commit.status !== "published") { location.hash = `#/artefatti/${folder.id}/c/${commit.id}`; return; }
        S.reopenFile = file.path;
        renderArtifactFolder(folder.id, "file", dir);
      },
      onRemove: (path) => removeArtifactPaths(folder, head, [path], dir),
    });
    if (chosen === file.path) preview.replaceChildren(...shown.flat().filter(Boolean));
    if (scroll && matchMedia("(max-width: 899px)").matches) preview.scrollIntoView({ block: "start", behavior: "smooth" });
  };
  const parts = dir ? dir.split("/") : [];
  const rows = [
    parts.length ? h("a", { class: "art-file art-up", href: artifactDirHref(folder.id, parts.slice(0, -1).join("/")) }, icon("back"), h("span", { class: "grow" }, ".."), h("small", {}, tr("su"))) : null,
    ...[...dirs.values()].sort((a, b) => a.name.localeCompare(b.name)).map((entry) => h("a", { class: "art-file art-subdir", href: artifactDirHref(folder.id, `${here}${entry.name}`) },
      icon("folder"), h("span", { class: "grow" }, raw(`${entry.name}/`)), h("small", {}, raw(fileCount(entry.count))))),
    ...files.sort((a, b) => a.name.localeCompare(b.name)).map((file) => {
      const row = h("button", { type: "button", class: "art-file", onclick: () => open(file, row) },
        icon(artifactKind(file.path) === "image" ? "eye" : "file"), h("span", { class: "grow" }, raw(file.name)), h("small", {}, raw(fmtBytes(file.size))));
      return row;
    }),
  ].filter(Boolean);
  const list = h("div", { class: "art-tree" }, rows.length && !fresh ? rows : [...(fresh ? rows.slice(0, 1) : []), h("p", { class: "art-tree-empty" }, fresh ? "Cartella nuova: esiste quando ci carichi i primi file." : "Ancora nessun file qui.")]);

  // The upload: buttons for files and for a whole folder, and the page itself as a drop zone.
  const where = h("code", { class: "art-drop-where" }, raw(`${folder.path}/${here}`));
  const status = h("span", { class: "art-drop-status", role: "status" });
  const pick = h("input", { type: "file", multiple: true, hidden: true });
  const pickDir = h("input", { type: "file", multiple: true, webkitdirectory: true, hidden: true });
  const verb = data.canPublish ? "Carica qui" : "Proponi qui";
  const send = async (items) => {
    if (data.encryptionRequired || data.canUpload === false || !items.length || drop.classList.contains("busy")) return;
    drop.classList.add("busy");
    try {
      const done = await uploadArtifactFiles(folder, { dir, base: head?.id || "", items, onProgress: ({ done: count, count: all, sent, total }) => {
        status.textContent = tr("{done} di {count} file · {sent} di {total}", { done: count, count: all, sent: fmtBytes(sent), total: fmtBytes(total) });
      } });
      const commit = done.commit;
      toast(commit.status === "published" ? tr("In onda: {message}", { message: commit.message }) : commit.status === "conflict" ? "Caricati, ma in conflitto con la versione in onda: decidi tu nella revisione" : "Proposti: aspettano una revisione");
      if (commit.status === "published") renderArtifactFolder(folder.id, "file", dir);
      else location.hash = `#/artefatti/${folder.id}/c/${commit.id}`;
    } catch (error) {
      toast(error.message, true);
      status.textContent = "";
    } finally {
      drop.classList.remove("busy");
    }
  };
  pick.addEventListener("change", () => send([...pick.files].map((file) => ({ file, path: file.name }))));
  pickDir.addEventListener("change", () => send([...pickDir.files].map((file) => ({ file, path: file.webkitRelativePath || file.name }))));
  const drop = h("div", { class: "art-drop" },
    h("span", { class: "art-drop-ico" }, icon("upload")),
    h("span", { class: "grow art-drop-text" },
      h("b", {}, tr(data.canPublish ? "Trascina qui file o cartelle, oppure" : "Trascina qui file o cartelle da proporre, oppure")),
      h("small", {}, tr("finiscono in"), " ", where, " ", status)),
    btn(verb, { icon: "upload", cls: "sm primary", onclick: () => pick.click() }),
    btn("Una cartella", { icon: "folder", cls: "sm ghost", onclick: () => pickDir.click() }),
    dir && data.canReview && data.shareHosting ? btn("Condividi questa cartella", { icon: "link", cls: "sm ghost", href: `#/artefatti/${folder.id}/condivisione?in=${encodeURIComponent(dir)}` }) : null,
    dir && head && !fresh ? armedButton(data.canPublish ? "Elimina questa cartella" : "Proponi di eliminarla", data.canPublish ? "Elimina tutto quello che contiene" : "Proponi davvero", {
      cls: "sm ghost", onconfirm: () => removeArtifactPaths(folder, head, [dir], parts.slice(0, -1).join("/")),
    }) : null,
    btn("Nuova cartella", { icon: "plus", cls: "sm ghost", onclick: () => {
      if (drop.querySelector(".art-newdir")) return drop.querySelector(".art-newdir input").focus();
      const name = h("input", { type: "text", class: "mono", maxlength: 120, placeholder: tr("nome della cartella"), autocomplete: "off", spellcheck: "false", "aria-label": tr("Nome della nuova cartella") });
      const form = h("form", { class: "art-newdir" }, h("span", { class: "mono faint" }, raw(`${folder.path}/${here}`)), name,
        btn("Entra", { icon: "next", cls: "sm primary", type: "submit" }), btn("Annulla", { cls: "sm ghost", onclick: () => form.remove() }));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const value = name.value.trim().replace(/^\/+|\/+$/g, "");
        const parts = value.split("/").map((part) => part.trim());
        if (!value || parts.some((part) => !part || part === "." || part === ".." || /[\\\u0000-\u001f]/.test(part))) return toast("Un nome di cartella: lettere, cifre, spazi, trattini; niente . o ..", true);
        location.hash = artifactDirHref(folder.id, `${here}${parts.join("/")}`);
      });
      drop.append(form);
      name.focus?.();
    } }),
    pick, pickDir);
  const zone = h("div", { class: "stack-sm art-zone" }, data.encryptionRequired ? h("p", { class: "notice" }, icon("lock"), "Per aggiungere o modificare contenuti usa una cartella cifrata. Puoi continuare a leggere e scaricare questi file.") : data.canUpload === false ? h("p", { class: "notice" }, icon("info"), "Hai accesso in lettura: puoi vedere e scaricare i file.") : drop, head || dir ? h("div", { class: "art-files" }, h("div", { class: "stack-sm" }, list), head ? preview : null) : null);
  let depth = 0;
  zone.addEventListener("dragenter", (event) => { if (data.canUpload === false || ![...(event.dataTransfer?.types || [])].includes("Files")) return; event.preventDefault(); depth += 1; zone.classList.add("over"); });
  zone.addEventListener("dragover", (event) => { if ([...(event.dataTransfer?.types || [])].includes("Files")) event.preventDefault(); });
  zone.addEventListener("dragleave", () => { depth = Math.max(0, depth - 1); if (!depth) zone.classList.remove("over"); });
  zone.addEventListener("drop", async (event) => {
    event.preventDefault();
    if (data.canUpload === false) return;
    depth = 0;
    zone.classList.remove("over");
    send(await droppedFiles(event.dataTransfer));
  });

  if (!head) {
    return panel({ icon: "file", title: "File", hint: data.canUpload === false ? "Nessuna versione è ancora in onda." : data.commits.length ? "Nessuna versione è ancora in onda: approva un commit, o carica i primi file." : "Ancora nessun file: caricali da qui, o chiedi a un agente di farlo." }, zone);
  }
  const total = data.tree.reduce((sum, file) => sum + file.size, 0);
  const again = S.reopenFile ? files.find((file) => file.path === S.reopenFile) : null;
  S.reopenFile = "";
  const first = again || files.find((file) => /^index\.html?$/i.test(file.name)) || files.find((file) => /^readme/i.test(file.name)) || (dir ? null : files[0]);
  if (first) setTimeout(() => { const row = [...list.querySelectorAll("button.art-file")][files.indexOf(first)]; if (row) open(first, row, { scroll: false }); });
  return panel({ icon: "file", title: tr("File in onda"), hint: raw(tr("{count} file · {size} · commit {id}", { count: data.tree.length, size: fmtBytes(total), id: head.short })) }, zone);
}

/** Files or a subfolder taken out from the version on air; then back to where what is left is. */
async function removeArtifactPaths(folder, head, paths, after) {
  try {
    const done = await api(`/api/artifacts/folders/${folder.id}/remove`, { method: "POST", body: { base: head.id, paths } });
    const commit = done.commit;
    if (commit.status !== "published") {
      toast(commit.status === "conflict" ? "In conflitto con la versione in onda: decidi tu nella revisione" : "Proposto: aspetta una revisione");
      location.hash = `#/artefatti/${folder.id}/c/${commit.id}`;
      return;
    }
    toast(tr("Fatto: {message}", { message: commit.message }));
    if (artifactDirHref(folder.id, after) === location.hash) renderArtifactFolder(folder.id, "file", after);
    else location.hash = artifactDirHref(folder.id, after);
  } catch (error) { toast(error.message, true); }
}

/** The folder's history as takes on a tape: the one on air lit, proposals waiting, the rest as they went. */
/** «Torna a questa versione»: the served version is saved as a backup first, then this one goes back on air as a new commit. */
function artifactGoBack(folderId, commitId, { cls = "sm ghost", done = null } = {}) {
  const button = armedButton("Torna a questa versione", "Conferma: salvo un backup e torno qui", { icon: "undo", cls, onconfirm: async () => {
    button.disabled = true;
    const result = await guard(api(`/api/artifacts/folders/${folderId}/restore`, { method: "POST", body: { commit: commitId } }));
    button.disabled = false;
    if (!result) return;
    toast(result.backup ? tr("Tornata a {id}. Backup della versione di prima: {name}", { id: commitId.replace(/^ac_/, "").slice(0, 7), name: result.backup.name }) : tr("Tornata a {id}", { id: commitId.replace(/^ac_/, "").slice(0, 7) }));
    if (done) done(result);
    else renderArtifacts();
  } });
  button.classList.remove("danger");
  return button;
}

/** The backups a «Torna a questa versione» made, newest first: like branches that keep the version it left. */
function artifactBackups(data) {
  const backups = data.folder.backups || [];
  if (!backups.length) return null;
  return panel({ icon: "branch", title: "Backup", hint: "Ogni volta che torni a una versione, quella che era in onda resta qui. Ci torni quando vuoi." },
    h("ul", { class: "art-backups" }, backups.map((backup) => h("li", { class: "art-backup" },
      h("a", { class: "grow art-take-text", href: `#/artefatti/${data.folder.id}/c/${backup.commit}` },
        h("span", { class: "row tight" }, h("span", { class: "art-backup-name" }, icon("branch"), raw(backup.name)), h("b", { class: "grow" }, raw(backup.message)),
          backup.served ? h("span", { class: "art-lamp on mini" }, h("i"), h("span", {}, tr("In onda"))) : null),
        h("small", {}, tr("salvato da {name}", { name: backup.by?.name || "?" }), raw(` · ${fmtTime(new Date(backup.createdAt).toISOString(), true)}`),
          backup.restoredTo ? h("span", {}, tr("prima di tornare a {id}", { id: backup.restoredTo.replace(/^ac_/, "").slice(0, 7) })) : null)),
      data.canReview && !backup.served ? artifactGoBack(data.folder.id, backup.commit) : null))));
}

function artifactTakes(data) {
  const { folder } = data;
  const backups = new Map((folder.backups || []).map((backup) => [backup.commit, backup]));
  if (!data.commits.length) return panel({ icon: "commit", title: "Commit" }, empty("commit", "Ancora nessun commit."));
  return [artifactBackups(data), panel({ icon: "commit", title: "Commit", hint: "Ogni caricamento, dal più recente. Va in onda quello approvato. «Torna a questa versione» salva prima un backup di quella in onda." },
    h("ol", { class: "art-takes" }, data.commits.map((commit) => {
      const [label, cls] = ARTIFACT_STATUS[commit.status] || [commit.status, ""];
      const live = commit.id === folder.head;
      const waiting = commit.status === "proposed" || commit.status === "conflict";
      const restore = data.canReview && commit.status === "published" && !live ? artifactGoBack(folder.id, commit.id) : null;
      const saved = backups.get(commit.id);
      return h("li", { class: `art-take ${commit.status}${live ? " live" : ""}` },
        h("i", { class: "art-take-mark", "aria-hidden": "true" }),
        h("a", { class: "grow art-take-text", href: `#/artefatti/${folder.id}/c/${commit.id}` },
          h("span", { class: "row tight" }, h("code", {}, raw(commit.short)), h("b", { class: "grow" }, raw(commit.message)),
            saved ? h("span", { class: "art-backup-name", title: tr("Backup salvato prima di tornare a un'altra versione") }, icon("branch"), raw(saved.name)) : null,
            live ? h("span", { class: "art-lamp on mini" }, h("i"), h("span", {}, tr("In onda"))) : badge(label, cls)),
          h("small", {}, artifactAuthor(commit.author), raw(` · ${fmtTime(new Date(commit.createdAt).toISOString(), true)}`), artifactCounts(commit.changes),
            commit.review?.note ? h("span", { class: "art-take-note" }, raw(`«${commit.review.note}»`)) : null)),
        waiting ? btn("Rivedi", { icon: "check", cls: "sm primary", href: `#/artefatti/${folder.id}/c/${commit.id}` }) : restore);
    })))].filter(Boolean);
}

const SHARE_STATE = { active: ["Attivo", "on"], proposed: ["Da attivare", "warn"], revoked: ["Revocato", "err"] };

/** Who may open a share, as chips: the addresses, the domains, the people of this space. */
function shareAccessChips(access) {
  if (access.mode === "public") return h("span", { class: "share-access" }, h("span", { class: "chip on public" }, icon("globe"), "Pubblico: chiunque abbia il link"));
  if (access.mode === "password") return h("span", { class: "share-access" }, h("span", { class: "chip on" }, icon("key"), "Con una password"));
  return h("span", { class: "share-access" },
    access.members ? h("span", { class: "chip on" }, icon("users"), "Il team di questo spazio") : null,
    access.domains.map((domain) => h("span", { class: "chip on" }, icon("globe"), raw(`@${domain}`))),
    access.emails.map((email) => h("span", { class: "chip" }, raw(email))));
}

/** Who may open a link: anyone with it, whoever knows its password, or the people it names. */
function shareAccessPicker(access = {}, { modes: offered = ["public", "people", "password"], local = false } = {}) {
  const current = offered.includes(access.mode) ? access.mode : offered.includes("people") ? "people" : offered[0];
  // Addresses and domains are compared lowercase everywhere: they are written that way too.
  const emails = h("textarea", { name: "emails", rows: 2, placeholder: "giulia@cliente.it, mario@cliente.it", autocapitalize: "off", spellcheck: "false" }, (access.emails || []).join(", "));
  const domains = h("input", { type: "text", name: "domains", class: "mono", placeholder: "cliente.it", autocapitalize: "off", spellcheck: "false", value: (access.domains || []).join(", ") });
  for (const input of [emails, domains]) input.addEventListener("input", () => { const at = input.selectionStart; input.value = input.value.toLowerCase(); input.setSelectionRange?.(at, at); });
  const kept = current === "password";
  const password = h("input", { type: "password", name: "password", minlength: 6, autocomplete: "new-password", "aria-label": tr("Password"), placeholder: kept ? tr("lasciala vuota per tenere quella di ora") : "" });
  // The team is in unless someone took it out of this link.
  const team = switchInput("members", "Anche il team", access.mode === "people" ? Boolean(access.members) : true, "chi può già entrare in questo pannello, senza scriverli uno per uno");
  const parts = {
    public: local
      ? h("p", { class: "notice" }, icon("monitor"), h("span", {}, "Si apre solo su questo computer, dove gira lo spazio: dagli altri dispositivi il link non risponde."))
      : h("p", { class: "notice warn" }, icon("globe"), h("span", {}, "Lo apre chiunque abbia il link, senza entrare da nessuna parte. Non finisce nei motori di ricerca, ma chi lo riceve può inoltrarlo.")),
    people: h("div", { class: "stack-sm" },
      field("Indirizzi", emails, "chi può aprirlo, separati da virgole o a capo: entra con Google o con un link che gli arriva per email"),
      field("Domini aziendali", domains, "chiunque abbia un indirizzo di quel dominio (mai gmail.com e simili)"),
      team),
    password: field("Password", password, kept ? "cambiandola, chi è entrato con quella di prima esce" : "almeno 6 caratteri: dilla a chi deve aprirlo in un messaggio a parte, non insieme al link"),
  };
  const mode = { value: current };
  const show = () => {
    for (const [name, part] of Object.entries(parts)) part.hidden = name !== mode.value;
    password.required = mode.value === "password" && !kept;
  };
  const modes = h("div", { class: "segmented share-modes", role: "radiogroup", "aria-label": tr("Chi può aprirlo") },
    [["public", local ? "Su questo computer" : "Pubblico", local ? "monitor" : "globe"], ["people", "Persone precise", "users"], ["password", "Con password", "key"]].filter(([key]) => offered.includes(key)).map(([key, text, name]) => h("button", { type: "button", role: "radio", class: key === mode.value ? "on" : "", "aria-checked": String(key === mode.value), onclick: (event) => {
      mode.value = key;
      for (const button of modes.children) { button.classList.toggle("on", button === event.currentTarget); button.setAttribute("aria-checked", String(button === event.currentTarget)); }
      show();
    } }, icon(name), text)));
  show();
  return {
    nodes: [field("Chi può aprirlo", modes), parts.public, parts.people, parts.password],
    value: () => mode.value === "public" ? { mode: "public" } : mode.value === "password" ? { mode: "password", password: password.value }
      : { mode: "people", emails: emails.value, domains: domains.value, members: Boolean(team.querySelector("input")?.checked) },
  };
}

/** How much a link was used: visits, views, downloads, the last one; a click opens its log. */
function shareStats(stats, shareId, folderId) {
  if (!stats || !(stats.visits + stats.views + stats.downloads)) return h("small", { class: "share-stats" }, "Ancora nessuna visita");
  return h(String(folderId).startsWith("ag:") ? "span" : "a", { class: "share-stats", ...(String(folderId).startsWith("ag:") ? {} : { href: `#/artefatti/${folderId}/registro?link=${shareId}` }) },
    icon("eye"), raw([
      tr(stats.visits === 1 ? "1 visita" : "{count} visite", { count: stats.visits }),
      tr(stats.views === 1 ? "1 file visto" : "{count} file visti", { count: stats.views }),
      tr(stats.downloads === 1 ? "1 download" : "{count} download", { count: stats.downloads }),
    ].join(" · ")),
    stats.last ? h("span", { class: "faint" }, raw(` · ${tr("ultima {when}", { when: fmtTime(new Date(stats.last).toISOString(), true) })}`)) : null);
}

const LOG_FILTERS = [["all", "Tutto"], ["visits", "Visite"], ["downloads", "Download"], ["access", "Accessi"], ["changes", "Modifiche"]];
const LOG_GROUP = { open: "visits", view: "visits", search: "visits", download: "downloads", enter: "access", refused: "access", share: "changes", commit: "changes" };

/** Who a line of the log is about: the address they proved, or a visitor told apart by network and browser. */
function logWho(who = {}) {
  if (who.email) return h("b", { class: "log-who" }, raw(who.email));
  return h("b", { class: "log-who visitor" }, raw(tr(who.via === "password" ? "Visitatore {tag} con la password" : "Visitatore {tag}", { tag: who.visitor || "?" })));
}

/** One line of the log as a sentence: who did what to which file, through which link. */
function logLine(event, shares) {
  const label = event.label || shares.find((share) => share.id === event.shareId)?.label || "";
  const file = (path) => h("code", { class: "log-path" }, raw(path || "/"));
  const link = label ? h("span", { class: "log-link" }, raw(label)) : null;
  const via = { google: "con Google", email: "con il link via email", password: "con la password" };
  const ACTIONS = { created: "ha creato il link", requested: "ha chiesto il link", activated: "ha attivato il link", revoked: "ha revocato il link", deleted: "ha eliminato il link", access: "ha cambiato chi può aprire il link", expiry: "ha cambiato la scadenza del link", pinned: "ha fissato la versione del link", changed: "ha cambiato il link" };
  switch (event.kind) {
    case "open": return [logWho(event.who), " ", tr("ha aperto"), " ", link];
    case "view": return [logWho(event.who), " ", tr("ha visto"), " ", file(event.path)];
    case "search": return [logWho(event.who), " ", tr("ha cercato"), " ", h("q", {}, raw(event.detail || ""))];
    case "download": return event.detail === "zip" ? [logWho(event.who), " ", tr("ha scaricato tutta la cartella"), " ", file(event.path)] : [logWho(event.who), " ", tr("ha scaricato"), " ", file(event.path)];
    case "enter": return [logWho(event.who), " ", tr("è entrato"), " ", tr(via[event.who?.via] || ""), label ? [" · ", link] : null];
    case "refused": return event.detail === "password" ? [logWho(event.who), " ", tr("ha sbagliato la password")] : [logWho(event.who), " ", tr("non è tra chi può entrare")];
    case "share": return [h("b", { class: "log-who" }, raw(event.by?.name || tr("Qualcuno"))), " ", tr(ACTIONS[event.action] || ACTIONS.changed), " ", link,
      event.action === "access" || event.action === "created" ? h("span", { class: "faint" }, raw(` · ${tr({ public: "pubblico", password: "con password", people: "persone precise" }[event.mode] || "")}`)) : null];
    case "commit": return [h("b", { class: "log-who" }, raw(event.by)), " ", tr(event.verb), " ", h("q", {}, raw(event.message))];
    default: return [logWho(event.who), " ", raw(event.kind)];
  }
}
const LOG_ICON = { open: "link", view: "eye", search: "search", download: "download", enter: "check", refused: "alert", share: "link", commit: "commit" };

/**
 * The folder's log: every visit, view and download through its links, who got in
 * and who was turned away, and every change to its links and its files.
 */
function artifactLog(data) {
  const { folder } = data;
  const params = new URLSearchParams(location.hash.split("?")[1] || "");
  const state = { filter: "all", link: params.get("link") || "", events: [], done: false };
  const commits = data.commits.flatMap((commit) => [
    { kind: "commit", at: commit.createdAt, by: commit.author?.name || "?", verb: commit.status === "published" && commit.review?.by?.name === commit.author?.name ? "ha caricato e pubblicato" : commit.author?.kind === "agent" ? "ha proposto" : "ha caricato", message: commit.message, shareId: "" },
    ...(commit.review?.by && commit.review.by.name !== commit.author?.name ? [{ kind: "commit", at: commit.review.at, by: commit.review.by.name, verb: commit.review.decision === "reject" ? "ha rifiutato" : "ha pubblicato", message: commit.message, shareId: "" }] : []),
  ]);
  const list = h("ol", { class: "log-list" });
  const more = btn("Carica le precedenti", { cls: "ghost sm", onclick: () => load() });
  const chips = h("div", { class: "segmented log-filters", role: "radiogroup", "aria-label": tr("Mostra") }, LOG_FILTERS.map(([key, label]) => h("button", { type: "button", role: "radio", class: key === state.filter ? "on" : "", "aria-checked": String(key === state.filter), onclick: (event) => {
    state.filter = key;
    for (const button of chips.children) { button.classList.toggle("on", button === event.currentTarget); button.setAttribute("aria-checked", String(button === event.currentTarget)); }
    draw();
  } }, label)));
  const links = h("select", { "aria-label": tr("Link"), onchange: () => { state.link = links.value; state.events = []; state.done = false; load(); } },
    h("option", { value: "" }, "Tutti i link"), data.shares.map((share) => h("option", { value: share.id, selected: share.id === state.link }, raw(share.label))));
  function draw() {
    const rows = [...state.events, ...(state.link ? [] : commits)]
      .filter((event) => state.filter === "all" || LOG_GROUP[event.kind] === state.filter)
      .sort((a, b) => b.at - a.at);
    list.replaceChildren(...(rows.length ? rows.map((event) => h("li", { class: `log-row log-${event.kind}` },
      h("span", { class: "log-ico" }, icon(LOG_ICON[event.kind] || "info")),
      h("span", { class: "grow log-text" }, h("span", {}, ...logLine(event, data.shares).flat().filter(Boolean)),
        event.who?.device || event.who?.via === "public" ? h("small", {}, raw([event.who.device, event.label && event.kind !== "open" ? event.label : ""].filter(Boolean).join(" · "))) : null),
      h("time", { class: "log-time" }, raw(fmtTime(new Date(event.at).toISOString(), true))))) : [empty("clock", "Ancora niente da registrare: qui compare chi apre, guarda e scarica i file dei link.")]));
    more.style.display = state.done ? "none" : "";
  }
  async function load() {
    const before = state.events.at(-1)?.id || 0;
    try {
      const { events } = await api(`/api/artifacts/folders/${folder.id}/events?${new URLSearchParams({ ...(state.link ? { share: state.link } : {}), ...(before ? { before } : {}) })}`);
      state.events.push(...events);
      state.done = events.length < 200;
    } catch (error) { toast(error.message, true); state.done = true; }
    draw();
  }
  load();
  return panel({ icon: "clock", title: "Registro", hint: "Chi ha aperto i link, cosa ha visto e scaricato, chi è entrato e chi no, e ogni modifica ai link e ai file. Chi entra con un indirizzo è indicato con quello; chi apre un link pubblico, con un codice che distingue il suo browser." },
    h("div", { class: "log-tools" }, chips, data.shares.length > 1 || state.link ? links : null), list, h("div", { class: "row" }, h("span", { class: "spacer" }), more));
}

/** The folder's links, each a host of its own, and the form for a new one. */
/**
 * A subfolder of a folder, chosen a level at a time among those that exist: what a link serves.
 * Empty is the whole folder.
 */
function folderLevelPicker(paths, start = "", { whole = "Tutta la cartella", one = "1 file", many = "{count} file" } = {}) {
  const levels = start ? start.split("/") : [];
  let open = null;
  const root = h("div", { class: "path-picker" });
  const dirsAt = (prefix) => {
    const found = new Map();
    for (const path of paths) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash > 0) found.set(rest.slice(0, slash), (found.get(rest.slice(0, slash)) || 0) + 1);
    }
    return [...found.entries()].sort(([a], [b]) => a.localeCompare(b));
  };
  const prefixAt = (level) => levels.slice(0, level).map((part) => `${part}/`).join("");
  function draw() {
    const crumbs = [h("button", { type: "button", class: `path-chip${levels.length ? "" : " open"}`, onclick: () => { levels.splice(0); open = null; draw(); } }, icon("archive"), h("span", {}, tr(whole)))];
    levels.forEach((part, level) => crumbs.push(h("span", { class: "path-sep" }, "/"),
      h("button", { type: "button", class: `path-chip${open === level ? " open" : ""}`, "aria-haspopup": "menu", onclick: () => { open = open === level ? null : level; draw(); } }, icon("folder"), h("span", {}, raw(part)), icon("next", "path-caret"))));
    if (dirsAt(prefixAt(levels.length)).length) crumbs.push(h("span", { class: "path-sep" }, "/"),
      h("button", { type: "button", class: `path-chip add${open === levels.length ? " open" : ""}`, "aria-haspopup": "menu", onclick: () => { open = open === levels.length ? null : levels.length; draw(); } }, icon("plus"), h("span", {}, tr("una sottocartella"))));
    const menu = open === null ? null : h("div", { class: "path-menu", role: "menu" },
      h("div", { class: "path-options" }, dirsAt(prefixAt(open)).map(([name, count]) => h("button", { type: "button", role: "menuitem", class: `path-option${levels[open] === name ? " on" : ""}`, onclick: () => { levels.splice(open, levels.length - open, name); open = null; draw(); } },
        icon("folder"), h("span", { class: "grow" }, raw(name)), h("small", {}, raw(count === 1 ? tr(one) : tr(many, { count })))))));
    const chosen = levels.join("/");
    const inside = paths.filter((path) => !chosen || path.startsWith(`${chosen}/`)).length;
    root.replaceChildren(...[h("div", { class: "path-crumbs" }, crumbs), menu,
      h("p", { class: "path-status" }, icon("check"), h("code", {}, raw(chosen ? `${chosen}/` : "/")), h("span", {}, raw(inside === 1 ? tr(one) : tr(many, { count: inside }))))].filter(Boolean));
  }
  draw();
  return { node: root, value: () => levels.join("/") };
}

function artifactShares(data, dir = "", opts = {}) {
  const { folder } = data;
  if (!data.shareHosting) {
    return panel({ icon: "link", title: "Condivisione" },
      h("p", { class: "notice" }, icon("info"), h("span", {}, "I link di condivisione hanno un indirizzo loro su usecora.space: ci sono quando questo spazio passa da lì.")));
  }
  const reload = opts.reload || (() => renderArtifactFolder(folder.id, "condivisione"));
  const rows = data.shares.map((share) => {
    const [label, cls] = share.expired && share.status === "active" ? ["Scaduto", "err"] : SHARE_STATE[share.status] || [share.status, ""];
    const live = share.status === "active" && !share.expired;
    const copy = btn("", { icon: "copy", cls: "sm ghost", title: "Copia il link", onclick: () => navigator.clipboard?.writeText(share.url).then(() => toast("Link copiato"), () => toast("Non riesco a copiare: selezionalo a mano", true)) });
    const actions = !data.canReview ? null : share.status === "proposed"
      ? [btn("Attiva il link", { icon: "check", cls: "sm primary", onclick: async () => { if (await guard(api(`/api/artifacts/shares/${share.id}`, { method: "PUT", body: { status: "active" } }), "Link attivato")) reload(); } }),
        armedButton("Elimina", "Conferma", { cls: "sm", onconfirm: async () => { if (await guard(api(`/api/artifacts/shares/${share.id}`, { method: "DELETE" }), "Link eliminato")) reload(); } })]
      : share.status === "active"
        ? armedButton("Revoca", "Conferma: chiudi il link", { cls: "sm", onconfirm: async () => { if (await guard(api(`/api/artifacts/shares/${share.id}`, { method: "PUT", body: { status: "revoked" } }), "Link revocato")) reload(); } })
        : armedButton("Elimina", "Conferma", { cls: "sm", onconfirm: async () => { if (await guard(api(`/api/artifacts/shares/${share.id}`, { method: "DELETE" }), "Link eliminato")) reload(); } });
    const edit = data.canReview && share.status !== "revoked" ? btn("Modifica", { icon: "edit", cls: "sm ghost", title: "Chi può aprirlo", onclick: () => {
      const open = item.querySelector(".share-edit");
      if (open) return open.remove();
      const access = shareAccessPicker(share.access, data.localShares ? { modes: ["public", "password"], local: true } : {});
      const editor = h("form", { class: "share-edit stack" }, ...access.nodes,
        h("div", { class: "row" }, h("span", { class: "spacer" }), btn("Annulla", { cls: "sm ghost", onclick: () => editor.remove() }), btn("Salva", { icon: "check", cls: "sm primary", type: "submit" })));
      editor.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (await guard(api(`/api/artifacts/shares/${share.id}`, { method: "PUT", body: { access: access.value() } }), "Link aggiornato")) reload();
      });
      item.append(editor);
    } }) : null;
    const item = h("li", { class: `share-row ${share.status}` },
      h("i", { class: `led${live ? " on" : share.status === "proposed" ? " busy" : ""}`, "aria-hidden": "true" }),
      h("div", { class: "grow share-text" },
        h("div", { class: "row tight" }, live ? h("a", { class: "share-url", href: share.url, target: "_blank", rel: "noopener" }, raw(share.url.replace(/^https?:\/\//, "").replace(/\/$/, ""))) : h("span", { class: "share-url" }, raw(share.url.replace(/^https?:\/\//, "").replace(/\/$/, ""))), badge(label, cls), badge(share.view === "files" ? "File" : "Sito", "", share.view === "files" ? "folder" : "globe"), share.root ? badge(raw(`${share.root}/`), "", "folder") : null),
        share.local ? null : shareAccessChips(share.access),
        share.local && live && share.finder ? h("div", { class: "row tight share-finder" }, icon("folder"), h("span", { class: "mono small muted grow", title: share.finder }, raw(share.finder.replace(/^\/Users\/[^/]+/, "~"))),
          btn("Mostra nel Finder", { icon: "external", cls: "sm ghost", onclick: async () => { await guard(api(`/api/artifacts/shares/${share.id}/finder`, { method: "POST" }), "Aperto nel Finder"); } })) : null,
        shareStats(data.activity?.[share.id], share.id, folder.id),
        h("small", {}, raw([
          share.createdBy?.name ? tr(share.status === "proposed" ? "chiesto da {name}" : "creato da {name}", { name: share.createdBy.name }) : "",
          share.reason ? `«${share.reason}»` : "",
          share.expiresAt ? tr("scade {when}", { when: fmtTime(new Date(share.expiresAt).toISOString(), true) }) : tr("non scade"),
          share.commit ? tr("fissato alla versione {id}", { id: share.commit.slice(3, 10) }) : tr("segue la versione in onda"),
        ].filter(Boolean).join(" · ")))),
      h("div", { class: "row-actions" }, live ? copy : null, edit, actions));
    return item;
  });
  let form = null;
  if (data.canReview) {
    const suffix = data.shareSuffix || "";
    const what = folderLevelPicker(data.tree.map((file) => file.path), dir, folder.group ? { whole: "Tutto il livello", one: "1 cartella", many: "{count} cartelle" } : {});
    const label = h("input", { type: "text", name: "label", class: "mono", required: true, minlength: 3, maxlength: 40, placeholder: "report-acme", autocomplete: "off", spellcheck: "false", "aria-label": tr("Nome del link") });
    label.addEventListener("input", () => { label.value = label.value.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-{2,}/g, "-"); });
    const view = { value: folder.kind };
    const views = h("div", { class: "segmented", role: "radiogroup", "aria-label": tr("Come si vede") },
      [["site", "Sito", "globe"], ["files", "Elenco di file", "folder"]].map(([key, text, name]) => h("button", { type: "button", role: "radio", class: key === view.value ? "on" : "", "aria-checked": String(key === view.value), onclick: (event) => {
        view.value = key;
        for (const button of views.children) { button.classList.toggle("on", button === event.currentTarget); button.setAttribute("aria-checked", String(button === event.currentTarget)); }
      } }, icon(name), text)));
    const expiry = h("select", { name: "expiry", "aria-label": tr("Scadenza") }, [["0", "Non scade"], ["7", "Tra 7 giorni"], ["30", "Tra 30 giorni"], ["90", "Tra 90 giorni"]].map(([value, text]) => h("option", { value }, text)));
    const access = shareAccessPicker({}, data.localShares ? { modes: ["public", "password"], local: true } : {});
    form = h("form", { class: "share-new stack" },
      h("div", { class: "grid2" },
        field("Nome del link", h("div", { class: "share-host" }, label, suffix ? h("span", { class: "mono" }, raw(suffix)) : null), "lettere minuscole, cifre e trattini"),
        field("Come si vede", views)),
      field("Cosa condividi", what.node, folder.group ? "il link serve tutte le cartelle di questo livello, o solo quelle di un livello più in basso" : "il link serve solo quello che c'è dentro: tutta la cartella o una sua sottocartella"),
      opts.note ? h("p", { class: "notice" }, icon("info"), h("span", {}, raw(opts.note))) : null,
      ...access.nodes,
      h("div", { class: "row" }, field("Scadenza", expiry), h("span", { class: "spacer" }), btn("Crea il link", { icon: "link", cls: "primary", type: "submit" })));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = new FormData(form);
      const days = Number(values.get("expiry"));
      const created = await guard(api(opts.createUrl || `/api/artifacts/folders/${folder.id}/shares`, { method: "POST", body: {
        label: values.get("label"), view: view.value, root: what.value(), expiresAt: days ? Date.now() + days * 86400000 : 0,
        access: access.value(),
      } }), "Link creato");
      if (created) reload();
    });
  }
  return [
    form ? panel({ icon: "plus", title: "Nuovo link", hint: data.localShares ? "Lo spazio gira su questo computer: ogni link ha un indirizzo suo qui, e i suoi file sono anche nel Finder, in Cora › Condivisi." : "Ogni link ha un indirizzo suo: pubblico, con una password, o solo per persone precise, che entrano con Google o con un link via email." }, form) : null,
    panel({ icon: "link", title: "Link di condivisione" },
      rows.length ? h("ul", { class: "share-list" }, rows) : empty("link", folder.group ? "Ancora nessun link per questo livello." : "Ancora nessun link per questa cartella.")),
  ];
}

/** Team access to a whole level: it reaches every folder of yours under it, the ones there now and the ones to come. */
function artifactLevelAccess(info, level) {
  let access = info.access || { default: "none", users: {} };
  const levels = [["none", "Nessun accesso in più"], ["read", "Lettura"], ["write", "Caricamento e modifica"]];
  const save = async (changes, row) => {
    for (const control of node.querySelectorAll("select")) control.disabled = true;
    try {
      access = await api(`/api/artifacts/level/access?${new URLSearchParams({ path: level })}`, { method: "PUT", body: changes });
    } catch (error) { toast(error.message, true); }
    for (const control of node.querySelectorAll("select")) control.disabled = false;
    draw();
    const mark = node.querySelector(`[data-row="${row}"] .set-saved`);
    if (mark) { mark.textContent = tr("salvato"); mark.classList.add("on"); setTimeout(() => { mark.classList.remove("on"); mark.textContent = ""; }, 1800); }
  };
  const node = h("div", {});
  const people = (info.people || []).filter((person) => person.id !== S.data.currentUser?.id);
  function draw() {
    const defaultAccess = h("select", { "aria-label": tr("Accesso del team a tutto il livello") }, levels.map(([value, label]) => h("option", { value, selected: value === access.default }, label)));
    defaultAccess.addEventListener("change", () => save({ ...access, default: defaultAccess.value }, "default"));
    const defaultRow = setRow("Tutto il team", "Vale anche per chi entrerà nello spazio più avanti.", defaultAccess, { cls: "artifact-default-row" });
    defaultRow.dataset.row = "default";
    const list = people.length ? h("div", { class: "artifact-team-list" }, people.map((person) => {
      const selected = Object.hasOwn(access.users || {}, person.id) ? access.users[person.id] : "inherit";
      const control = h("select", { "aria-label": tr("Accesso di {name}", { name: person.name }) },
        h("option", { value: "inherit", selected: selected === "inherit" }, "Come tutto il team"),
        levels.map(([value, label]) => h("option", { value, selected: value === selected }, label)));
      control.addEventListener("change", () => {
        const users = { ...(access.users || {}) };
        if (control.value === "inherit") delete users[person.id]; else users[person.id] = control.value;
        save({ ...access, users }, "people");
      });
      return h("div", { class: "artifact-team-person" }, userMark(person), h("div", { class: "artifact-team-identity" }, h("b", {}, raw(person.name)), h("small", { class: "muted" }, raw(person.email || ""))), control);
    })) : h("p", { class: "muted small" }, "Nessun altro membro del team è ancora entrato.");
    const peopleRow = setRow("Membri del team", "Chi può vedere, scaricare o modificare i file di questo livello. Si somma all'accesso che ognuno ha già nelle singole cartelle.", list, { stack: true });
    peopleRow.dataset.row = "people";
    node.replaceChildren(panel({ icon: "shield", title: "Permessi del livello", hint: tr(info.managed === info.folders.length ? "Valgono per tutte le {count} cartelle sotto {path}/ e per quelle che ci metterai dopo." : "Valgono per le {count} cartelle tue sotto {path}/ e per quelle che ci metterai dopo.", { count: info.managed, path: level }) }, setRows(defaultRow, peopleRow)));
  }
  draw();
  return node;
}

function artifactLevelSettings(info, level) {
  let saved = info.settings;
  const select = h("select", { "aria-label": tr("Pubblicazione degli agenti") },
    [["inherit", "Eredita"], ["review", "Con revisione"], ["direct", "Pubblica subito"]].map(([value, label]) => h("option", { value }, label)));
  const status = h("p", { class: "muted small", role: "status", "aria-live": "polite" });
  const source = h("p", { class: "muted small" });
  const draw = () => {
    select.value = saved.policy || "inherit";
    source.textContent = saved.level ? tr("Regola effettiva da {path}: {policy}", { path: `${saved.level}/`, policy: tr(saved.effective === "direct" ? "Pubblica subito" : "Con revisione") }) : tr("Senza una regola ereditata, ogni cartella mantiene la propria impostazione.");
  };
  select.addEventListener("change", async () => {
    select.disabled = true;
    status.textContent = tr("Salvataggio…"); status.classList.remove("err-text");
    try {
      saved = await api(`/api/artifacts/level/settings?${new URLSearchParams({ path: level })}`, { method: "PUT", body: { policy: select.value === "inherit" ? null : select.value } });
      status.textContent = tr("Salvato");
    } catch (error) { status.textContent = error.message; status.classList.add("err-text"); }
    finally { draw(); select.disabled = false; }
  });
  draw();
  return panel({ icon: "sliders", title: "Impostazioni", hint: tr("Vale per le tue cartelle sotto {path}/, presenti e future.", { path: level }) },
    setRows(setRow("Pubblicazione degli agenti", "Pubblica subito autorizza i caricamenti senza revisione. Una regola più specifica nel livello o nella cartella ha precedenza.", h("div", { class: "stack-sm" }, select, source, status), { stack: true })),
    h("p", { class: "muted small" }, "Gli agenti autorizzati si scelgono nei Permessi delle singole cartelle. Le cartelle cifrate mantengono il proprio percorso protetto."));
}

/** Who pushes, who reviews, whether it waits: rows that save as they change. */
function artifactPermissions(data, { settings = false } = {}) {
  const { folder } = data;
  const save = async (changes, row) => {
    try {
      Object.assign(folder, await api(`/api/artifacts/folders/${folder.id}`, { method: "PUT", body: changes }));
      if (changes.memberAccess || changes.reviewers) {
        const fresh = await api(`/api/artifacts/folders/${folder.id}`);
        data.effectiveAccess = fresh.effectiveAccess;
        data.inherited = fresh.inherited;
      }
    } catch (error) { toast(error.message, true); return false; }
    const mark = row?.querySelector(".set-saved");
    if (mark) {
      mark.textContent = tr("salvato");
      mark.classList.add("on");
      clearTimeout(mark.timer);
      mark.timer = setTimeout(() => { mark.classList.remove("on"); mark.textContent = ""; }, 1800);
    }
    return true;
  };
  const editable = data.canReview;
  const title = h("input", { type: "text", value: folder.title, maxlength: 80, disabled: !editable, "aria-label": tr("Titolo") });
  const titleRow = setRow("Titolo", "Come la vedete nel pannello.", title);
  title.addEventListener("change", () => save({ title: title.value }, titleRow));
  const description = h("textarea", { rows: 3, maxlength: 600, disabled: !editable, "aria-label": tr("Cosa ci va") }, raw(folder.description || ""));
  const descriptionRow = setRow("Cosa ci va", "Gli agenti lo leggono per decidere dove mettere le cose: finisce anche nel brain.", description, { stack: true });
  description.addEventListener("change", () => save({ description: description.value }, descriptionRow));
  const direct = h("select", { "aria-label": tr("Pubblicazione della cartella"), disabled: !data.canManage },
    [["inherit", "Eredita dal livello"], ["review", "Con revisione"], ["direct", "Pubblica subito"]].map(([value, label]) => h("option", { value, selected: value === (folder.policyOverride ? folder.localPolicy : "inherit") }, label)));
  const policySource = h("div", { class: "stack-sm" });
  const drawPolicy = () => {
    direct.value = folder.policyOverride ? folder.localPolicy : "inherit";
    policySource.replaceChildren(folder.policyLevel ? h("a", { href: `#/artefatti/livello/${encodeURIComponent(folder.policyLevel)}/impostazioni`, class: "small" }, raw(tr("Dal livello {path}: {policy}", { path: `${folder.policyLevel}/`, policy: tr(folder.policy === "direct" ? "Pubblica subito" : "Con revisione") }))) : h("span", { class: "small muted" }, tr("Regola effettiva: {policy}", { policy: tr(folder.policy === "direct" ? "Pubblica subito" : "Con revisione") })));
  };
  const directRow = setRow("Pubblica subito", data.canManage ? "Scegli se i caricamenti degli agenti vanno in onda subito o aspettano una revisione. Eredita segue il livello superiore." : "Lo decide il proprietario.", h("div", { class: "stack-sm" }, direct, policySource), { stack: true });
  drawPolicy();
  direct.addEventListener("change", async () => {
    direct.disabled = true;
    await save({ policy: direct.value === "inherit" ? null : direct.value }, directRow);
    drawPolicy(); direct.disabled = !data.canManage;
  });
  const everyone = folder.writers.includes("*");
  const writers = h("div", { class: "set-switches" },
    h("label", { class: "switch" }, h("input", { type: "checkbox", value: "*", checked: everyone, disabled: !editable }), h("span", { class: "rocker" }), h("span", { class: "switch-text" }, "Tutti gli agenti", h("small", {}, "anche quelli che arriveranno"))),
    S.data.agents.map((agent) => h("label", { class: "switch" }, h("input", { type: "checkbox", value: agent.id, checked: everyone || folder.writers.includes(agent.id), disabled: !editable || everyone }), h("span", { class: "rocker" }),
      h("span", { class: "switch-text" }, raw(agent.name), agent.tools ? null : h("small", {}, "senza computer: non può caricare")))));
  const writersRow = setRow("Chi può caricare", "Gli agenti che possono fare un commit qui.", writers, { stack: true });
  writers.addEventListener("change", async (event) => {
    const all = writers.querySelector('input[value="*"]');
    const chosen = all.checked ? ["*"] : [...writers.querySelectorAll('input:not([value="*"])')].filter((input) => input.checked).map((input) => input.value);
    if (event.target === all) for (const input of writers.querySelectorAll('input:not([value="*"])')) { input.disabled = all.checked; input.checked = all.checked || folder.writers.includes(input.value); }
    await save({ writers: chosen }, writersRow);
  });
  const people = (data.people || []).filter((person) => person.id !== folder.ownerId && person.id !== S.data.currentUser?.id);
  const memberAccess = h("div", { class: "artifact-team-access stack-sm" });
  const accessLevels = [["none", "Nessun accesso"], ["read", "Lettura"], ["write", "Caricamento e modifica"]];
  const drawMemberAccess = () => {
    const policy = folder.memberAccess || { default: "write", users: {} };
    const choose = async (changes) => {
      for (const control of memberAccess.querySelectorAll("select")) control.disabled = true;
      await save({ memberAccess: changes }, memberAccessRow);
      drawMemberAccess();
    };
    memberAccess.replaceChildren(
      people.length ? h("div", { class: "artifact-team-list" }, people.map((person) => {
        const reviewer = folder.reviewers.includes(person.id);
        const selected = reviewer ? "write" : Object.hasOwn(policy.users, person.id) ? policy.users[person.id] : "inherit";
        const control = h("select", { disabled: reviewer, "aria-label": tr("Accesso di {name}", { name: person.name }) },
          h("option", { value: "inherit", selected: selected === "inherit" }, "Eredita accesso predefinito"),
          accessLevels.map(([value, label]) => h("option", { value, selected: value === selected }, label)));
        control.addEventListener("change", () => {
          const users = { ...policy.users };
          if (control.value === "inherit") delete users[person.id]; else users[person.id] = control.value;
          choose({ ...policy, users });
        });
        return h("div", { class: "artifact-team-person" }, userMark(person), h("div", { class: "artifact-team-identity" }, h("b", {}, raw(person.name)), h("small", { class: "muted" }, raw(person.email || "")), h("small", { class: "artifact-team-effective" }, tr("Accesso effettivo: {access}", { access: tr(data.effectiveAccess?.[person.id] === "write" ? "Scrittura" : data.effectiveAccess?.[person.id] === "read" ? "Lettura" : "Nessun accesso") })), reviewer ? h("small", { class: "artifact-team-reviewer" }, "Revisore: può anche approvare i commit.") : null,
          data.inherited?.[person.id] && !reviewer ? h("small", { class: "artifact-team-inherited" }, tr("Dal livello {level}: {access}", { level: `${data.inherited[person.id].level}/`, access: tr(data.inherited[person.id].permission === "write" ? "caricamento e modifica" : "lettura") })) : null), control);
      })) : h("p", { class: "muted small" }, "Nessun altro membro del team è ancora entrato."));
  };
  const memberAccessRow = data.canManage && folder.memberAccess ? setRow("Membri del team", "Scegli chi può vedere, scaricare o modificare i file. Tu e i revisori avete sempre accesso completo.", memberAccess, { stack: true }) : null;
  if (memberAccessRow) drawMemberAccess();
  const defaultAccess = h("select", { disabled: !data.canManage, "aria-label": tr("Accesso predefinito del team") }, accessLevels.map(([value, label]) => h("option", { value, selected: value === folder.memberAccess?.default }, label)));
  const defaultRow = data.canManage && folder.memberAccess ? setRow("Accesso predefinito", "Vale anche per i nuovi membri del team. Le eccezioni si gestiscono in Permessi.", defaultAccess, { cls: "artifact-default-row" }) : null;
  defaultAccess.addEventListener("change", async () => {
    defaultAccess.disabled = true;
    await save({ memberAccess: { ...folder.memberAccess, default: defaultAccess.value } }, defaultRow);
    defaultAccess.value = folder.memberAccess.default;
    defaultAccess.disabled = !data.canManage;
  });
  const reviewers = !data.canManage ? null : people.length ? h("div", { class: "set-switches" }, people.map((person) => h("label", { class: "switch" },
    h("input", { type: "checkbox", value: person.id, checked: folder.reviewers.includes(person.id) }), h("span", { class: "rocker" }),
    h("span", { class: "switch-text" }, raw(person.name), h("small", { class: "mono" }, raw(person.email || "")))))) : h("p", { class: "muted small" }, "Nessun altro entra in questo spazio: per ora rivedi solo tu.");
  const reviewersRow = data.canManage ? setRow("Revisori", "Oltre a te, chi può approvare o rifiutare i commit di questa cartella.", reviewers, { stack: true }) : null;
  if (people.length) reviewers?.addEventListener("change", async () => {
    if (await save({ reviewers: [...reviewers.querySelectorAll("input")].filter((input) => input.checked).map((input) => input.value) }, reviewersRow)) drawMemberAccess();
  });
  const removeRow = data.canManage ? setRow("Elimina la cartella", "Con tutte le versioni e i link. I file restano solo nei backup della notte.", armedButton("Elimina", "Conferma: elimina tutto", { onconfirm: async () => {
    if (await guard(api(`/api/artifacts/folders/${folder.id}`, { method: "DELETE" }), "Cartella eliminata")) location.hash = "#/artefatti";
  } })) : null;
  return settings
    ? panel({ icon: "sliders", title: "Impostazioni" }, setRows(titleRow, descriptionRow, defaultRow, data.encrypted ? null : directRow, removeRow))
    : panel({ icon: "shield", title: "Permessi", hint: data.encrypted ? "Il permesso non consegna la chiave: completa l’accesso nella scheda Condivisione. Gli agenti ricevono solo accessi temporanei autorizzati." : editable ? null : "Li cambiano il proprietario e i revisori della cartella." }, setRows(data.encrypted ? null : writersRow, memberAccessRow, data.encrypted ? null : reviewersRow));
}

const ARTIFACT_DIFF_EDITS = 2000;
const ARTIFACT_DIFF_CONTEXT = 3;

/** Line diff as git does it (Myers): common head and tail first, then the shortest edit script. Null when the files differ in too many places. */
function artifactLineDiff(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }
  const x0 = a.slice(start, endA);
  const y0 = b.slice(start, endB);
  const n = x0.length;
  const m = y0.length;
  const middle = [];
  if (n || m) {
    const max = n + m;
    const offset = max + 1;
    const v = new Int32Array(2 * max + 3);
    const trace = [];
    let found = false;
    for (let d = 0; d <= max && !found; d += 1) {
      if (d > ARTIFACT_DIFF_EDITS) return null;
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
        let y = x - k;
        while (x < n && y < m && x0[x] === y0[y]) { x += 1; y += 1; }
        v[offset + k] = x;
        if (x >= n && y >= m) { found = true; break; }
      }
      trace.push(v.slice(offset - d, offset + d + 1));
    }
    let x = n;
    let y = m;
    for (let d = trace.length - 1; d > 0; d -= 1) {
      const prev = trace[d - 1];
      const at = (k) => prev[k + d - 1];
      const k = x - y;
      const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
      const prevX = at(prevK);
      const prevY = prevX - prevK;
      while (x > prevX && y > prevY) { middle.push(["=", start + x - 1, start + y - 1]); x -= 1; y -= 1; }
      if (prevK === k + 1) middle.push(["+", -1, start + y - 1]);
      else middle.push(["-", start + x - 1, -1]);
      x = prevX;
      y = prevY;
    }
    while (x > 0 && y > 0) { middle.push(["=", start + x - 1, start + y - 1]); x -= 1; y -= 1; }
    middle.reverse();
  }
  const ops = [];
  for (let i = 0; i < start; i += 1) ops.push(["=", i, i]);
  ops.push(...middle);
  for (let i = 0; i < a.length - endA; i += 1) ops.push(["=", endA + i, endB + i]);
  return ops;
}

/** The changed lines with three lines around them, cut into hunks like `git diff`. */
function artifactHunks(ops, context = ARTIFACT_DIFF_CONTEXT) {
  const changed = [];
  ops.forEach((op, index) => { if (op[0] !== "=") changed.push(index); });
  const hunks = [];
  for (const index of changed) {
    const last = hunks.at(-1);
    if (last && index - last.to <= context * 2 + 1) last.to = index;
    else hunks.push({ from: index, to: index });
  }
  return hunks.map(({ from, to }) => {
    const lines = ops.slice(Math.max(0, from - context), Math.min(ops.length, to + context + 1));
    const olds = lines.filter((op) => op[0] !== "+");
    const news = lines.filter((op) => op[0] !== "-");
    const firstOld = olds.length ? olds[0][1] + 1 : (ops.slice(0, from).filter((op) => op[0] !== "+").length);
    const firstNew = news.length ? news[0][2] + 1 : (ops.slice(0, from).filter((op) => op[0] !== "-").length);
    return { header: `@@ -${firstOld}${olds.length === 1 ? "" : `,${olds.length}`} +${firstNew}${news.length === 1 ? "" : `,${news.length}`} @@`, lines };
  });
}

const artifactLines = (text) => {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  if (lines.length && lines.at(-1) === "") lines.pop();
  return lines;
};

const ARTIFACT_DIFF_OPEN_LINES = 1500;

/** A file's diff as GitHub shows it: line numbers on both sides, hunks with three lines around each change. */
function artifactDiffTable(hunks, before, after) {
  const cell = (cls, text) => h("td", { class: cls }, text);
  const marked = (text, other) => {
    if (other === undefined || text === other) return [raw(text)];
    let head = 0;
    while (head < text.length && head < other.length && text[head] === other[head]) head += 1;
    let tail = 0;
    while (tail < text.length - head && tail < other.length - head && text[text.length - 1 - tail] === other[other.length - 1 - tail]) tail += 1;
    if (head + tail < Math.min(text.length, other.length) / 3) return [raw(text)];
    return [raw(text.slice(0, head)), h("span", { class: "art-diff-word" }, raw(text.slice(head, text.length - tail))), raw(text.slice(text.length - tail))];
  };
  const rows = (lines) => {
    const out = [];
    for (let at = 0; at < lines.length;) {
      if (lines[at][0] !== "-") { out.push([lines[at], undefined]); at += 1; continue; }
      let dels = at;
      while (dels < lines.length && lines[dels][0] === "-") dels += 1;
      let adds = dels;
      while (adds < lines.length && lines[adds][0] === "+") adds += 1;
      const removed = lines.slice(at, dels);
      const added = lines.slice(dels, adds);
      const paired = removed.length === added.length;
      removed.forEach((line, n) => out.push([line, paired ? after[added[n][2]] : undefined]));
      added.forEach((line, n) => out.push([line, paired ? before[removed[n][1]] : undefined]));
      at = adds;
    }
    return out;
  };
  return h("div", { class: "art-diff-scroll" }, h("table", { class: "art-diff-table" }, h("tbody", {}, hunks.flatMap((hunk) => [
    h("tr", { class: "art-diff-hunk" }, cell("art-diff-num", ""), cell("art-diff-num", ""), h("td", { class: "art-diff-code" }, raw(hunk.header))),
    ...rows(hunk.lines).map(([[kind, i, j], other]) => h("tr", { class: kind === "+" ? "art-diff-add" : kind === "-" ? "art-diff-del" : "" },
      cell("art-diff-num", i >= 0 ? String(i + 1) : ""), cell("art-diff-num", j >= 0 ? String(j + 1) : ""),
      h("td", { class: "art-diff-code" }, h("span", { class: "art-diff-sign", "aria-hidden": "true" }, kind === "=" ? " " : kind === "-" ? "-" : "+"), marked(kind === "+" ? after[j] : before[i], other)))),
  ]))));
}

function artifactDiffStat(add, del) {
  const total = add + del;
  const greens = total ? Math.round((add / total) * 5) : 0;
  const reds = total ? Math.min(5 - greens, Math.max(del ? 1 : 0, Math.round((del / total) * 5))) : 0;
  return h("span", { class: "art-diff-stat", title: tr("{add} righe aggiunte, {del} tolte", { add, del }) },
    h("b", { class: "add" }, raw(`+${add}`)), h("b", { class: "del" }, raw(`−${del}`)),
    h("span", { class: "art-diff-bar", "aria-hidden": "true" }, Array.from({ length: 5 }, (_, n) => h("i", { class: n < greens ? "add" : n < greens + reds ? "del" : "" }))));
}

/** One changed file: its diff, the before and after pictures, or the two downloads when it cannot be read as text. */
async function artifactChange(commit, change, stat) {
  const after = change.after ? `/api/artifacts/commits/${commit.id}/files/${artifactPath(change.path)}` : null;
  const before = change.before ? `/api/artifacts/commits/${commit.id}/objects/${change.before.sha}?name=${encodeURIComponent(change.path.split("/").at(-1))}` : null;
  const kind = artifactKind(change.path);
  const downloads = (text) => h("div", { class: "art-noview row" }, icon("file"),
    h("p", { class: "grow" }, raw(text || [change.before ? tr("prima {size}", { size: fmtBytes(change.before.size) }) : "", change.after ? tr("dopo {size}", { size: fmtBytes(change.after.size) }) : ""].filter(Boolean).join(" · "))),
    before ? btn("Prima", { icon: "download", cls: "sm ghost", href: `${before}&download=1` }) : null,
    after ? btn(change.before ? "Dopo" : "Scarica", { icon: "download", cls: "sm ghost", href: `${after}?download=1` }) : null);
  if (kind === "image") {
    return h("div", { class: "art-compare" },
      before ? h("figure", {}, h("figcaption", { class: "label" }, "Prima"), h("div", { class: "art-media checker" }, h("img", { src: before, alt: "" }))) : null,
      after ? h("figure", {}, h("figcaption", { class: "label" }, change.before ? "Dopo" : "Nuovo"), h("div", { class: "art-media checker" }, h("img", { src: after, alt: "" }))) : null);
  }
  const small = (file) => !file || file.size <= 2 * 1024 * 1024;
  if (!small(change.before) || !small(change.after)) return downloads(tr("File troppo grande per mostrare le differenze qui."));
  const read = async (url) => {
    if (!url) return "";
    const response = await fetch(url, { credentials: "same-origin" });
    if (!response.ok || !/^text\/plain/.test(response.headers.get("content-type") || "")) throw new Error("binary");
    return response.text();
  };
  let texts;
  try { texts = await Promise.all([read(before), read(after)]); }
  catch { return downloads(tr("File binario: le differenze non si leggono come testo.")); }
  const [a, b] = texts.map(artifactLines);
  const ops = artifactLineDiff(a, b);
  if (!ops) return downloads(tr("Le differenze sono troppe per mostrarle qui."));
  const add = ops.filter((op) => op[0] === "+").length;
  const del = ops.filter((op) => op[0] === "-").length;
  stat.replaceChildren(artifactDiffStat(add, del));
  if (!add && !del) return h("p", { class: "art-diff-empty" }, raw(tr("Stesse righe: cambiano solo i byte (spazi a fine file o a capo).")));
  const hunks = artifactHunks(ops);
  if (add + del <= ARTIFACT_DIFF_OPEN_LINES) return artifactDiffTable(hunks, a, b);
  const slot = h("div", { class: "art-diff-large row" }, h("p", { class: "grow" }, raw(tr("Diff grande: {count} righe cambiate.", { count: add + del }))),
    btn("Mostra la diff", { icon: "eye", cls: "sm ghost", onclick: () => slot.replaceWith(artifactDiffTable(hunks, a, b)) }));
  return slot;
}

/** «Cosa cambia»: every changed file as a GitHub diff, each loaded as it comes near the screen. */
function artifactDiffs(commit) {
  const lazy = "IntersectionObserver" in window ? new IntersectionObserver((entries) => {
    for (const entry of entries) if (entry.isIntersecting) { lazy.unobserve(entry.target); entry.target.load(); }
  }, { rootMargin: "800px 0px" }) : null;
  const files = commit.changed.map((change) => {
    const stat = h("span", { class: "art-diff-size" }, raw(change.kind === "added" ? tr("nuovo · {size}", { size: fmtBytes(change.after.size) }) : change.kind === "deleted" ? tr("eliminato") : `${fmtBytes(change.before.size)} → ${fmtBytes(change.after.size)}`));
    const body = h("div", { class: "art-diff-body" }, skeleton("rows", 2));
    const toggle = h("button", { type: "button", class: "art-diff-toggle", "aria-expanded": "true", title: tr("Comprimi") }, icon("next"));
    const card = h("section", { class: `art-diff ${change.kind}` },
      h("header", { class: "art-diff-head" }, toggle,
        h("i", { class: "art-change-kind", "aria-hidden": "true" }, change.kind === "added" ? "A" : change.kind === "deleted" ? "D" : "M"),
        h("code", { class: "grow" }, raw(change.path)), stat),
      body);
    toggle.addEventListener("click", () => {
      const open = card.classList.toggle("closed") === false;
      toggle.setAttribute("aria-expanded", String(open));
      toggle.title = tr(open ? "Comprimi" : "Espandi");
    });
    let loaded = false;
    card.load = async () => {
      if (loaded) return;
      loaded = true;
      body.replaceChildren(await artifactChange(commit, change, stat));
    };
    if (lazy) lazy.observe(card); else card.load();
    return card;
  });
  return h("div", { class: "art-diffs" }, files);
}

/** A commit page's head: its message stays on top on a phone too, where page titles give way to the app bar. */
function artifactCommitHead(head) {
  head.classList.add("art-commit-head");
  return head;
}

async function renderArtifactCommit(folderId, commitId) {
  const view = location.hash;
  const slot = h("div", { class: "stack" }, panel({}, skeleton("rows", 4)));
  shell([slot], { title: "Commit", back: `#/artefatti/${folderId}/commit`, mode: "artifacts" });
  let commit;
  try { commit = await api(`/api/artifacts/commits/${commitId}`); }
  catch (error) { slot.replaceChildren(empty("commit", error.message, btn("Torna alla cartella", { icon: "back", href: `#/artefatti/${folderId}` }))); return; }
  if (location.hash !== view) return;
  const [label, cls] = ARTIFACT_STATUS[commit.status] || [commit.status, ""];
  const waiting = commit.status === "proposed" || commit.status === "conflict";
  const merge = commit.mergeability;
  const note = h("textarea", { rows: 2, maxlength: 500, placeholder: tr("Una nota per chi l'ha fatto (facoltativa): la legge nella chat da cui l'ha caricato.") , "aria-label": tr("Nota") });
  const decide = async (decision, done) => {
    for (const button of slot.querySelectorAll(".art-decide button")) button.disabled = true;
    const result = await guard(api(`/api/artifacts/commits/${commit.id}/review`, { method: "POST", body: { decision, note: note.value } }));
    if (result?.conflict) toast("Non è andato in onda: gli stessi file sono cambiati nel frattempo", true);
    else if (result) toast(done);
    const left = await api("/api/artifacts").catch(() => null);
    if (left) setArtifactReviews(left.reviews.length);
    renderArtifactCommit(folderId, commitId);
  };
  const decideBar = waiting && commit.canReview ? panel({ icon: "check", title: "La tua decisione", hint: commit.status === "conflict" ? "Rifiutalo, forzalo (per i file in conflitto vince questo commit) o ignoralo se non serve più." : "Approvato, va in onda subito. Rifiutato, resta nella storia con la tua nota. Ignorato, esce dalle revisioni senza dire niente a nessuno." },
    h("div", { class: "art-decide stack" }, note,
      h("div", { class: "row" }, h("span", { class: "spacer" }),
        btn("Ignora", { icon: "eye", cls: "ghost", title: "Esce dalle revisioni e resta nella storia, senza avvisi", onclick: () => decide("ignore", "Commit ignorato") }),
        btn("Rifiuta", { icon: "close", cls: "ghost", onclick: () => decide("reject", "Commit rifiutato") }),
        commit.status === "conflict" ? armedButton("Forza", "Conferma: vince questo", { icon: "alert", onconfirm: () => decide("force", "In onda") }) : null,
        commit.status === "proposed" ? btn("Approva e metti in onda", { icon: "radio", cls: "primary", onclick: () => decide("approve", "In onda") }) : null))) : null;
  const mergeNotice = !merge ? null : merge.state === "fast-forward"
    ? h("p", { class: "notice" }, icon("check"), h("span", {}, "Fatto sulla versione in onda: se lo approvi va in onda così com'è."))
    : merge.state === "rebase"
      ? h("p", { class: "notice" }, icon("layers"), h("span", {}, "Nel frattempo è andata in onda un'altra versione, ma ha toccato file diversi: le modifiche di questo commit si aggiungono sopra."))
      : h("div", { class: "notice warn" }, icon("alert"), h("span", {}, "Gli stessi file sono cambiati anche nella versione in onda:", h("span", { class: "art-conflicts" }, merge.conflicts.map((path) => h("code", {}, raw(path))))));
  const deleted = commit.changed.filter((change) => change.kind === "deleted").length;
  slot.replaceChildren(...[
    commit.folder ? artifactTrail([...artifactLevelSteps(commit.folder.path), { label: commit.folder.path.split("/").at(-1), href: `#/artefatti/${commit.folder.id}/commit`, icon: "folder" }, { label: commit.short }]) : null,
    artifactCommitHead(pageHead(raw(commit.message), h("span", { class: "art-head-meta" }, h("code", {}, raw(commit.short)), badge(label, cls)),
      [commit.previewUrl ? btn("Apri anteprima", { icon: "external", cls: "ghost", href: commit.previewUrl, target: "_blank" }) : null,
        commit.canReview && commit.status === "published" && commit.folder && commit.folder.head !== commit.id ? artifactGoBack(commit.folder.id, commit.id, { cls: "", done: (result) => { location.hash = `#/artefatti/${folderId}/c/${result.id}`; } }) : null].filter(Boolean))),
    h("div", { class: "art-byline" }, artifactAuthor(commit.author),
      commit.requestedBy?.name ? h("small", {}, tr("chiesto da {name}", { name: commit.requestedBy.name })) : null,
      h("small", {}, raw(fmtTime(new Date(commit.createdAt).toISOString(), true))), artifactCounts(commit.changes),
      commit.supersedes ? h("small", {}, tr("sostituisce una proposta precedente")) : null),
    commit.review ? h("p", { class: `notice${commit.status === "rejected" ? " warn" : ""}` }, icon(commit.status === "rejected" ? "close" : commit.status === "ignored" ? "eye" : "check"),
      h("span", {}, tr(commit.review.decision === "reject" ? "Rifiutato da {name}" : commit.review.decision === "force" ? "Forzato in onda da {name}" : commit.review.decision === "ignore" ? "Ignorato da {name}" : "Approvato da {name}", { name: commit.review.by?.name || "?" }),
        raw(` · ${fmtTime(new Date(commit.review.at).toISOString(), true)}`), commit.review.note ? h("q", { class: "art-review-note" }, raw(commit.review.note)) : null)) : null,
    commit.restoredFrom ? h("p", { class: "notice" }, icon("undo"), h("span", {}, tr("Torna alla versione {id}.", { id: commit.restoredFrom.replace(/^ac_/, "").slice(0, 7) }),
      commit.backup ? h("span", {}, " ", tr("Prima è stato salvato il backup"), " ", h("a", { class: "art-backup-name", href: `#/artefatti/${folderId}/c/${commit.backup.commit}` }, icon("branch"), raw(commit.backup.name)), raw(".")) : null)) : null,
    mergeNotice,
    decideBar,
    panel({ icon: "layers", title: tr("Cosa cambia"), hint: commit.comparedWith ? tr("Rispetto alla versione {id}.", { id: commit.comparedWith.replace(/^ac_/, "").slice(0, 7) }) : tr("È il primo commit della cartella."),
      actions: deleted ? badge(tr("{count} eliminati", { count: deleted }), "err", "trash") : null },
      commit.changed.length ? artifactDiffs(commit) : empty("check", "Nessun file cambiato.")),
    panel({ icon: "file", title: tr("Tutti i file ({count})", { count: commit.tree.length }) },
      h("details", { class: "art-alltree" }, h("summary", {}, tr("Mostra l'elenco")), h("ul", {}, commit.tree.map((file) => h("li", {}, h("code", {}, raw(file.path)), h("small", {}, raw(fmtBytes(file.size))))))))].filter(Boolean));
}

/* ---------- vault ---------- */
/** Cartelle · Segreti: the two halves of Artefatti. */
function artifactsSwitch(on) {
  return h("div", { class: "segmented art-switch", role: "tablist", "aria-label": tr("Artefatti") },
    [["", "Cartelle", "archive"], ["segreti", "Segreti", "key"]].map(([key, label, name]) => h("button", { type: "button", role: "tab", class: key === on ? "on" : "", "aria-selected": String(key === on),
      onclick: () => { location.hash = key ? `#/artefatti/${key}` : "#/artefatti"; } }, icon(name), label)));
}

/** A link shown once, to copy and pass on: the vault keeps only its hash. */
function vaultLink(url, note) {
  const copy = btn("Copia", { icon: "copy", cls: "sm primary", onclick: () => navigator.clipboard?.writeText(url).then(() => toast("Link copiato"), () => toast("Non riesco a copiare: selezionalo a mano", true)) });
  return h("div", { class: "vault-link", role: "status" }, h("code", {}, raw(url)), copy, h("small", {}, note));
}

/** Who may use a secret, as rockers: all agents, or the ones chosen. */
function vaultAgents(chosen = []) {
  const all = chosen.includes("*");
  const list = h("div", { class: "set-switches" },
    h("label", { class: "switch" }, h("input", { type: "checkbox", value: "*", checked: all }), h("span", { class: "rocker" }), h("span", { class: "switch-text" }, "Tutti gli agenti")),
    S.data.agents.map((agent) => h("label", { class: "switch" }, h("input", { type: "checkbox", value: agent.id, checked: all || chosen.includes(agent.id), disabled: all }), h("span", { class: "rocker" }),
      h("span", { class: "switch-text" }, raw(agent.name), agent.tools ? null : h("small", {}, "senza computer: non ha un hush")))));
  list.addEventListener("change", (event) => {
    if (event.target.value !== "*") return;
    for (const input of list.querySelectorAll("input")) if (input.value !== "*") { input.disabled = event.target.checked; if (event.target.checked) input.checked = true; }
  });
  list.value = () => {
    const inputs = [...list.querySelectorAll("input")];
    return inputs.find((input) => input.value === "*")?.checked ? ["*"] : inputs.filter((input) => input.value !== "*" && input.checked).map((input) => input.value);
  };
  return list;
}

const secretName = () => {
  const input = h("input", { type: "text", name: "name", class: "mono", required: true, maxlength: 64, placeholder: "ACME_STRIPE_KEY", autocomplete: "off", spellcheck: "false", "aria-label": tr("Nome") });
  input.addEventListener("input", () => { input.value = input.value.toUpperCase().replace(/[\s-]+/g, "_").replace(/[^A-Z0-9_]/g, ""); });
  return input;
};

const VAULT_LOG_FILTERS = [["all", "Tutto"], ["opens", "Aperture"], ["requests", "Richieste"], ["agents", "Agenti"], ["changes", "Modifiche"]];
const VAULT_LOG_GROUP = {
  "send-page": "opens", "send-opened": "opens", "send-enter": "opens", "send-refused": "opens",
  "request-page": "requests", "request-filled": "requests", "request-created": "requests", "request-cancelled": "requests",
  "secret-imported": "agents", "send-proposed": "agents",
};
const VAULT_LOG_ICON = { "send-page": "link", "send-opened": "eye", "send-enter": "check", "send-refused": "alert", "request-page": "link", "request-filled": "key", "secret-imported": "terminal", "send-proposed": "send" };

/** One line of the vault's log as a sentence: who did what with which secret. */
function vaultLine(event) {
  const name = h("code", { class: "log-path" }, raw(event.name || ""));
  const by = h("b", { class: "log-who" }, raw(event.by?.name || tr("Qualcuno")));
  const who = logWho(event.who || {});
  const mode = event.mode ? h("span", { class: "faint" }, raw(` · ${tr({ public: "pubblico", password: "con password", people: "persone precise" }[event.mode] || "")}`)) : null;
  const via = { google: "con Google", email: "con il link via email", password: "con la password" };
  switch (event.kind) {
    case "secret-created": return [by, " ", tr("ha messo"), " ", name, " ", tr("nella cassaforte")];
    case "secret-replaced": return [by, " ", tr("ha sostituito il valore di"), " ", name];
    case "secret-agents": return [by, " ", tr("ha cambiato chi può usare"), " ", name];
    case "secret-changed": return [by, " ", tr("ha modificato"), " ", name];
    case "secret-deleted": return [by, " ", tr("ha eliminato"), " ", name];
    case "secret-imported": return [by, " ", tr("ha messo"), " ", name, " ", tr("nel suo hush")];
    case "request-created": return [by, " ", tr("ha chiesto"), " ", name, " ", tr("con un link")];
    case "request-page": return [who, " ", tr("ha aperto la richiesta di"), " ", name];
    case "request-filled": return [who, " ", tr("ha consegnato"), " ", name];
    case "request-cancelled": return [by, " ", tr("ha annullato la richiesta di"), " ", name];
    case "send-proposed": return [by, " ", tr("chiede di mandare"), " ", name];
    case "send-approved": return [by, " ", tr("ha approvato l'invio di"), " ", name, mode];
    case "send-created": return [by, " ", tr("ha creato un link per"), " ", name, mode];
    case "send-mailed": return [tr("Email a"), " ", h("b", { class: "log-who" }, raw(event.to || "")), " ", tr("per"), " ", name, h("span", { class: "faint" }, raw(` · ${tr(event.status === "sent" ? "mandata" : "non confermata")}`))];
    case "send-rejected": return [by, " ", tr("ha rifiutato l'invio di"), " ", name];
    case "send-revoked": return [by, " ", tr("ha revocato il link di"), " ", name];
    case "send-page": return [who, " ", tr("ha aperto il link di"), " ", name];
    case "send-enter": return [who, " ", tr("è entrato"), " ", tr(via[event.who?.via] || ""), " ", tr("per"), " ", name];
    case "send-refused": return event.detail === "password" ? [who, " ", tr("ha sbagliato la password di"), " ", name] : [who, " ", tr("non può aprire"), " ", name];
    case "send-opened": return [who, " ", tr("ha visto"), " ", name, h("span", { class: "faint" }, raw(` · ${tr("{count} di {views}", { count: event.opened, views: event.views })}`))];
    default: return [raw(event.kind), " ", name];
  }
}

/** The vault's log for its owner: every opening of what was sent, every request, every use, every change. */
function vaultLog(data) {
  const state = { filter: "all", name: "", events: [], done: false };
  const list = h("ol", { class: "log-list" });
  const more = btn("Carica le precedenti", { cls: "ghost sm", onclick: () => load() });
  const chips = h("div", { class: "segmented log-filters", role: "radiogroup", "aria-label": tr("Mostra") }, VAULT_LOG_FILTERS.map(([key, label]) => h("button", { type: "button", role: "radio", class: key === state.filter ? "on" : "", "aria-checked": String(key === state.filter), onclick: (event) => {
    state.filter = key;
    for (const button of chips.children) { button.classList.toggle("on", button === event.currentTarget); button.setAttribute("aria-checked", String(button === event.currentTarget)); }
    draw();
  } }, label)));
  const names = h("select", { "aria-label": tr("Segreto"), onchange: () => { state.name = names.value; state.events = []; state.done = false; load(); } },
    h("option", { value: "" }, "Tutti i segreti"), data.secrets.map((secret) => h("option", { value: secret.name }, raw(secret.name))));
  function draw() {
    const rows = state.events.filter((event) => state.filter === "all" || (VAULT_LOG_GROUP[event.kind] || "changes") === state.filter);
    list.replaceChildren(...(rows.length ? rows.map((event) => h("li", { class: `log-row log-${event.kind === "send-opened" ? "view" : event.kind === "send-refused" ? "refused" : event.kind === "secret-imported" ? "download" : "other"}` },
      h("span", { class: "log-ico" }, icon(VAULT_LOG_ICON[event.kind] || "key")),
      h("span", { class: "grow log-text" }, h("span", {}, ...vaultLine(event).flat().filter(Boolean)), event.who?.device ? h("small", {}, raw([event.who.device, event.note].filter(Boolean).join(" · "))) : event.note ? h("small", {}, raw(`«${event.note}»`)) : null),
      h("time", { class: "log-time" }, raw(fmtTime(new Date(event.at).toISOString(), true))))) : [empty("clock", "Ancora niente: qui compare chi apre un link, chi consegna un segreto, quale agente lo usa e ogni modifica.")]));
    more.style.display = state.done ? "none" : "";
  }
  async function load() {
    const before = state.events.at(-1)?.id || 0;
    try {
      const { events } = await api(`/api/secrets/events?${new URLSearchParams({ ...(state.name ? { name: state.name } : {}), ...(before ? { before } : {}) })}`);
      state.events.push(...events);
      state.done = events.length < 200;
    } catch (error) { toast(error.message, true); state.done = true; }
    draw();
  }
  load();
  return panel({ icon: "clock", title: "Registro della cassaforte", hint: "Chi ha aperto i link di invio e quando, chi ha consegnato un segreto, quale agente l'ha usato, e ogni modifica. I valori non compaiono mai." },
    h("div", { class: "log-tools" }, chips, data.secrets.length > 1 ? names : null), list, h("div", { class: "row" }, h("span", { class: "spacer" }), more));
}

function renderSecrets() {
  const body = h("div", { class: "stack" }, skeleton("rows", 3));
  let data = null;
  let form = "";
  let shown = null;
  let workspace;
  let secretRows = [];
  const search = h("input", { type: "search", placeholder: tr("Cerca per nome, descrizione o agente"), "aria-label": tr("Cerca nei segreti"), autocomplete: "off", spellcheck: "false" });
  const count = h("span", { class: "muted mono", role: "status", "aria-live": "polite" });
  const noMatches = empty("search", "Nessun segreto corrisponde alla ricerca.");
  const clear = btn("Cancella ricerca", { icon: "close", cls: "sm ghost", onclick: () => { search.value = ""; filterSecrets(); search.focus(); } });
  const searchTools = h("div", { class: "vault-search" }, search, h("div", { class: "row" }, count, h("span", { class: "spacer" }), clear));
  search.addEventListener("input", filterSecrets);
  function filterSecrets() {
    const words = plainText(search.value).trim().split(/\s+/).filter(Boolean);
    let matches = 0;
    for (const { row, text } of secretRows) {
      row.hidden = !words.every((word) => text.includes(word));
      if (!row.hidden) matches++;
    }
    count.textContent = tr("{count} di {total} segreti", { count: matches, total: secretRows.length });
    noMatches.hidden = matches > 0 || !secretRows.length;
    clear.hidden = !search.value;
  }
  const reload = async () => {
    try {
      data = await api("/api/secrets");
      if (body.isConnected) draw();
    } catch (error) { body.replaceChildren(h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(error.message)))); }
  };
  const toggle = (name) => () => { form = form === name ? "" : name; shown = null; draw(); workspace?.selectSection("elenco"); window.scrollTo?.({ top: 0, behavior: "smooth" }); };
  const newButton = btn("Nuovo segreto", { icon: "plus", cls: "primary", onclick: toggle("new") });

  /**
   * A link that sends a secret, made with the same form as a folder's link: who may open it,
   * how many times, until when, for whom. It also lets an agent's request go, with what it asked.
   */
  function sendForm(name, proposal = null) {
    const access = shareAccessPicker(proposal?.access?.mode && proposal.access.mode !== "public" ? proposal.access : data.peopleSends ? { mode: "people", members: false } : { mode: "public" },
      { modes: data.peopleSends ? ["public", "people", "password"] : ["public", "password"] });
    const times = proposal?.views || 1;
    const views = h("select", { name: "views", "aria-label": tr("Quante volte si apre") }, [1, 2, 3, 5, 10].map((n) => h("option", { value: n, selected: n === times }, n === 1 ? tr("Una volta") : tr("{count} volte", { count: n }))));
    const lasts = proposal?.days || 7;
    const days = h("select", { name: "days", "aria-label": tr("Scadenza") }, [[1, "Un giorno"], [7, "Una settimana"], [30, "Un mese"]].map(([n, label]) => h("option", { value: n, selected: n === lasts }, label)));
    const note = h("input", { type: "text", name: "note", maxlength: 300, value: proposal?.reason ?? proposal?.note ?? "", placeholder: tr("il deploy di venerdì"), "aria-label": tr("A cosa serve") });
    const el = h("form", { class: "share-new stack" },
      ...access.nodes,
      h("div", { class: "grid2" }, field("Quante volte si apre", views, "poi il link sparisce"), field("Scadenza", days)),
      field("A cosa serve", note, "resta nel registro; per persone precise è il motivo scritto nella loro email, il nome del segreto mai"),
      h("div", { class: "row" }, h("span", { class: "spacer" }), btn("Annulla", { cls: "ghost", onclick: () => { form = ""; draw(); } }),
        btn(proposal ? "Approva e crea il link" : "Crea il link", { icon: "link", cls: "primary", type: "submit" })));
    el.addEventListener("submit", async (event) => {
      event.preventDefault();
      const body = { access: access.value(), views: Number(views.value), days: Number(days.value), note: note.value };
      const made = await guard(proposal ? api(`/api/secrets/sends/${proposal.id}/approve`, { method: "POST", body }) : api(`/api/secrets/${name}/sends`, { method: "POST", body }));
      if (!made) return;
      form = "";
      const mailed = made.access?.mode === "people" && made.access.emails?.length ? tr("Cora ha mandato il link per email a {emails}, con chi lo manda e il motivo.", { emails: made.access.emails.join(", ") }) : "";
      shown = { title: tr("Il link per {name}", { name: made.name }), link: vaultLink(made.url, mailed || (proposal ? tr("Mandalo tu a chi deve riceverlo: l'agente non lo vede.") : tr("Chi lo apre vede il segreto; poi il link sparisce. La chiave è nel link: la cassaforte non la conosce."))) };
      reload();
    });
    return panel({ icon: "send", title: proposal ? tr("Approva l'invio di {name}", { name }) : tr("Nuovo link per {name}", { name }),
      hint: proposal ? tr("Lo chiede {who}: scegli tu chi può aprirlo.", { who: proposal.by?.name || tr("un agente") }) : "Un link da mandare a chi deve riceverlo: lo apre il numero di volte che scegli, poi sparisce." }, el);
  }
  const askButton = btn("Chiedi un segreto", { icon: "link", cls: "ghost", onclick: toggle("ask") });

  function newForm() {
    const value = h("input", { type: "password", name: "value", required: true, autocomplete: "new-password", spellcheck: "false", "aria-label": tr("Valore") });
    const multi = h("textarea", { name: "multi", rows: 4, class: "mono vault-multi", hidden: true, spellcheck: "false", "aria-label": tr("Valore") });
    const lines = h("button", { type: "button", class: "btn sm ghost", onclick: () => { const wide = multi.hidden; multi.hidden = !wide; value.hidden = wide; value.parentElement.hidden = wide; value.required = !wide; multi.required = wide; lines.lastChild.textContent = tr(wide ? "Una riga" : "Più righe"); } }, icon("list"), h("span", {}, "Più righe"));
    const agents = vaultAgents(["*"]);
    const el = h("form", { class: "stack" },
      h("div", { class: "grid2" }, field("Nome", secretName(), "maiuscole, cifre e trattini bassi: è il nome in hush"), field("Cosa è", h("input", { type: "text", name: "description", maxlength: 300, placeholder: tr("Chiave API di Stripe per Acme") }))),
      field("Valore", h("div", { class: "vault-value" }, pasteField(value), multi, lines), "lo vedi solo mentre lo scrivi: poi nessuno lo rilegge dal pannello"),
      setRows(setRow("Chi può usarlo", "Gli agenti che possono metterlo nel loro hush.", agents, { stack: true })),
      h("div", { class: "row" }, h("span", { class: "spacer" }), btn("Annulla", { cls: "ghost", onclick: toggle("new") }), btn("Metti nella cassaforte", { icon: "check", cls: "primary", type: "submit" })));
    el.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = new FormData(el);
      const saved = await guard(api("/api/secrets", { method: "POST", body: { name: values.get("name"), description: values.get("description"), value: multi.hidden ? values.get("value") : values.get("multi"), agents: agents.value() } }), "Segreto nella cassaforte");
      if (saved) { form = ""; reload(); }
    });
    return panel({ icon: "key", title: "Nuovo segreto" }, el);
  }

  function askForm() {
    const agents = vaultAgents([]);
    const hours = h("select", { name: "hours", "aria-label": tr("Scadenza") }, [["24", "Un giorno"], ["72", "Tre giorni"], ["168", "Una settimana"]].map(([key, label]) => h("option", { value: key, selected: key === "72" }, label)));
    const el = h("form", { class: "stack" },
      h("div", { class: "grid2" }, field("Nome", secretName()), field("Cosa è", h("input", { type: "text", name: "description", maxlength: 300, placeholder: tr("La password del pannello di Acme") }), "chi lo inserisce lo legge sulla pagina")),
      setRows(setRow("Chi potrà usarlo", "Gli agenti che potranno metterlo nel loro hush quando arriva.", agents, { stack: true }), setRow("Il link scade", "", hours)),
      h("div", { class: "row" }, h("span", { class: "spacer" }), btn("Annulla", { cls: "ghost", onclick: toggle("ask") }), btn("Crea il link", { icon: "link", cls: "primary", type: "submit" })));
    el.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = new FormData(el);
      const made = await guard(api("/api/secrets/requests", { method: "POST", body: { name: values.get("name"), description: values.get("description"), agents: agents.value(), hours: Number(values.get("hours")) } }), "Link creato");
      if (made) { form = ""; shown = { title: tr("Mandalo a chi ha {name}", { name: made.name }), link: vaultLink(made.url, tr("Lo scrive lì una volta, e arriva cifrato nella cassaforte. Il link lo vedi solo adesso.")) }; reload(); }
    });
    return panel({ icon: "link", title: "Chiedi un segreto", hint: "Un link da mandare a chi ha la chiave o la password: la scrive su una pagina sua, mai in chat." }, el);
  }

  function secretRow(secret) {
    const allowed = secret.agents.includes("*") ? [tr("Tutti gli agenti")] : secret.agents.map((id) => S.data.agents.find((agent) => agent.id === id)?.name).filter(Boolean);
    const extra = h("div", { class: "vault-extra" });
    const open = (what) => {
      if (extra.dataset.open === what) { extra.dataset.open = ""; extra.replaceChildren(); return; }
      extra.dataset.open = what;
      if (what === "replace") {
        const value = h("input", { type: "password", autocomplete: "new-password", spellcheck: "false", placeholder: tr("Il nuovo valore"), "aria-label": tr("Il nuovo valore") });
        const replace = btn("Sostituisci", { icon: "check", cls: "sm primary", onclick: async () => {
          if (!value.value) { value.focus(); return; }
          if (await guard(api(`/api/secrets/${secret.name}`, { method: "PUT", body: { value: value.value } }), "Valore sostituito")) reload();
        } });
        extra.replaceChildren(h("div", { class: "vault-inline" }, pasteField(value, { confirm: replace }), replace));
      } else if (what === "agents") {
        const agents = vaultAgents(secret.agents);
        extra.replaceChildren(agents, h("div", { class: "row" }, h("span", { class: "spacer" }), btn("Salva", { icon: "check", cls: "sm primary", onclick: async () => {
          if (await guard(api(`/api/secrets/${secret.name}`, { method: "PUT", body: { agents: agents.value() } }), "Salvato")) reload();
        } })));
      }
    };
    const copyName = () => (navigator.clipboard ? navigator.clipboard.writeText(secret.name) : Promise.reject())
      .then(() => toast(tr("Copiato {name}", { name: secret.name })), () => toast("Non riesco a copiare: selezionalo a mano", true));
    return h("li", { class: "vault-row" },
      h("span", { class: "panel-ico" }, icon("key")),
      h("div", { class: "grow vault-text" },
        h("div", { class: "row tight" }, h("span", { class: "vault-name-line" },
          h("button", { type: "button", class: "vault-name vault-copy", title: "Copia il nome", onclick: copyName }, raw(secret.name)),
          btn("", { icon: "copy", cls: "sm ghost vault-copy-btn", title: "Copia il nome", onclick: copyName })), secret.source === "request" ? badge("Arrivato da un link", "", "link") : null),
        secret.description ? h("small", {}, raw(secret.description)) : null,
        h("span", { class: "share-access" }, allowed.length ? allowed.map((name) => h("span", { class: "chip on" }, raw(name))) : h("span", { class: "chip" }, "Nessun agente")),
        h("small", { class: "faint mono" }, secret.uses
          ? raw(tr("usato {count} volte · l'ultima {name}, {when}", { count: secret.uses, name: secret.lastUse?.name || "?", when: fmtTime(new Date(secret.lastUse?.at || secret.updatedAt).toISOString(), true) }))
          : tr("mai usato"), raw(` · ${fmtBytes(secret.size)} · ${tr("aggiornato {when}", { when: fmtTime(new Date(secret.updatedAt).toISOString(), true) })}`)),
        extra),
      data.canManage ? h("div", { class: "row-actions vault-actions" },
        btn("Manda", { icon: "send", cls: "sm ghost", onclick: toggle(`send:${secret.name}`) }),
        btn("Sostituisci", { icon: "refresh", cls: "sm ghost", onclick: () => open("replace") }),
        btn("", { icon: "users", cls: "sm ghost", title: "Chi può usarlo", onclick: () => open("agents") }),
        armedButton("Elimina", "Conferma", { cls: "sm", onconfirm: async () => { if (await guard(api(`/api/secrets/${secret.name}`, { method: "DELETE" }), "Segreto eliminato")) reload(); } })) : null);
  }

  function draw() {
    newButton.hidden = askButton.hidden = !data.canManage;
    if (!data.enabled) {
      body.replaceChildren(panel({ icon: "key", title: "Cassaforte" }, h("p", { class: "notice warn" }, icon("alert"), h("span", {}, "Questa Cora non ha una chiave per la cassaforte: serve CORA_SESSION_KEY."))));
      return;
    }
    const proposed = data.sends.filter((item) => item.status === "proposed");
    const live = data.sends.filter((item) => item.status === "active");
    secretRows = data.secrets.map((secret) => ({ row: secretRow(secret), text: plainText([secret.name, secret.description,
      ...(secret.agents.includes("*") ? [tr("Tutti gli agenti"), ...S.data.agents.map((agent) => agent.name)] : secret.agents.map((id) => S.data.agents.find((agent) => agent.id === id)?.name || ""))].join(" ")) }));
    const secretsPane = h("div", { class: "stack" }, ...[
      proposed.length ? h("section", { class: "requests art-reviews", "aria-label": tr("Invii da approvare") },
        h("span", { class: "label" }, tr("Invii da approvare"), h("i", { class: "count" }, raw(String(proposed.length)))),
        proposed.map((item) => h("div", { class: "art-review" },
          h("span", { class: "panel-ico" }, icon("send")),
          h("span", { class: "grow" }, h("b", {}, raw(`${item.name}`)), h("small", {}, raw(`${item.by?.name || "?"} · ${item.note || ""}`))),
          btn("Rifiuta", { icon: "close", cls: "sm ghost", onclick: async () => { if (await guard(api(`/api/secrets/sends/${item.id}`, { method: "DELETE" }), "Invio rifiutato")) reload(); } }),
          btn("Rivedi e approva", { icon: "check", cls: "sm primary", onclick: toggle(`approve:${item.id}`) })))) : null,
      shown ? panel({ icon: "link", title: shown.title }, shown.link) : null,
      form === "new" ? newForm() : form === "ask" ? askForm()
        : form.startsWith("send:") ? sendForm(form.slice(5))
        : form.startsWith("approve:") && proposed.find((item) => item.id === form.slice(8)) ? sendForm(proposed.find((item) => item.id === form.slice(8)).name, proposed.find((item) => item.id === form.slice(8))) : null,
      panel({ icon: "key", title: "Cassaforte", hint: "Si usano per nome: un agente li mette nel suo hush e lancia i comandi con hush run, senza vederli." },
        data.secrets.length ? [searchTools, h("ul", { class: "vault-list" }, secretRows.map(({ row }) => row)), noMatches] : empty("key", "Ancora nessun segreto. Mettine uno, oppure chiedilo con un link a chi lo ha.")),
      data.requests.length ? panel({ icon: "clock", title: "Aspettano di arrivare" },
        h("ul", { class: "vault-list" }, data.requests.map((request) => h("li", { class: "vault-row" },
          h("span", { class: "panel-ico" }, icon("link")),
          h("div", { class: "grow vault-text" }, h("b", { class: "vault-name" }, raw(request.name)), h("small", {}, raw([request.by?.name ? tr("chiesto da {name}", { name: request.by.name }) : "", tr("scade {when}", { when: fmtTime(new Date(request.expiresAt).toISOString(), true) })].filter(Boolean).join(" · ")))),
          data.canManage ? armedButton("Annulla", "Conferma", { icon: "close", cls: "sm", onconfirm: async () => { if (await guard(api(`/api/secrets/requests/${request.id}`, { method: "DELETE" }), "Richiesta annullata")) reload(); } }) : null)))) : null,
      live.length ? panel({ icon: "send", title: "Link di invio" },
        h("ul", { class: "share-list" }, live.map((item) => h("li", { class: "share-row active" },
          h("i", { class: "led on", "aria-hidden": "true" }),
          h("div", { class: "grow share-text" },
            h("div", { class: "row tight" }, h("b", { class: "vault-name" }, raw(item.name)), badge(item.left === 1 ? tr("si apre ancora una volta") : tr("si apre ancora {count} volte", { count: item.left }), "on")),
            shareAccessChips(item.access || { mode: "public" }),
            h("small", {}, raw([item.approvedBy?.name ? tr("chiesto da {name}", { name: item.by?.name || "?" }) : item.by?.name ? tr("creato da {name}", { name: item.by.name }) : "",
              item.note ? `«${item.note}»` : "", item.opened ? tr("aperto {count} di {views}", { count: item.opened, views: item.views }) : tr("non ancora aperto"),
              tr("scade {when}", { when: fmtTime(new Date(item.expiresAt).toISOString(), true) })].filter(Boolean).join(" · ")))),
          data.canManage ? h("div", { class: "row-actions" }, armedButton("Revoca", "Conferma: chiudi il link", { cls: "sm", onconfirm: async () => { if (await guard(api(`/api/secrets/sends/${item.id}`, { method: "DELETE" }), "Link revocato")) reload(); } })) : null)))) : null,
    ].filter(Boolean));
    filterSecrets();
    workspace = sectionWorkspace({ title: "Segreti", base: "#/artefatti/segreti", current: route()[2], entries: [
      ["elenco", "Segreti", "key", "Chiavi, password e token", [secretsPane]],
      ...(data.canManage ? [["registro", "Registro", "clock", "Accessi e modifiche", [vaultLog(data)]]] : []),
    ] });
    workspace.classList.add("vault-workspace");
    body.replaceChildren(workspace);
  }
  shell([pageHead("Segreti", "Chiavi, password e token usati per nome, come con hush: nessuno li rilegge dal pannello.", [btn("Cartelle", { icon: "archive", cls: "ghost", onclick: () => { location.hash = "#/artefatti"; } }), askButton, newButton]), body], { title: "Segreti" });
  reload();
}

function contextBrowser(initial = "") {
  const body = h("div", { class: "context-browser" }, h("p", { class: "muted", role: "status" }, "Caricamento…"));
  let selectedId = initial || "owner";
  const fileHref = (id) => brainHref(`#/brain/contesto/${id}`);
  let data;
  let editor = null;
  let errorText = "";
  let busy = false;
  const labels = { applied: "Applicato da Cora", detected: "Disponibile al CLI", excluded: "Escluso dal runtime", missing: "Non presente", unavailable: "Non leggibile", disabled: "Disattivato" };
  const scopes = { shared: "Comune a tutti gli agenti", resident: "Subscription residente", instance: "Cartella dell'istanza", account: "Account collegato", database: "Salvato nello spazio" };
  const choose = (id) => {
    if (editor) { toast("Salva o annulla le modifiche prima di cambiare file.", true); return; }
    selectedId = id;
    errorText = "";
    history.replaceState(null, "", fileHref(id));
    draw();
  };
  const begin = (document = null) => {
    if (editor || busy) return;
    editor = document ? { id: document.id, name: document.name, content: document.content, enabled: document.enabled, expectedRevision: document.revision }
      : { name: "", content: "", enabled: true };
    errorText = "";
    draw();
    body.querySelector("input[type=text]")?.focus();
  };
  // A file on the server keeps its name and place: only its text changes, and a missing one is created where Cora looks for it.
  const beginFile = (source) => {
    if (editor || busy) return;
    editor = { fileId: source.id, name: source.title, path: source.path, content: source.available ? source.content : "", expectedRevision: source.revision || "", create: !source.available };
    errorText = "";
    draw();
    body.querySelector("textarea")?.focus();
  };
  async function load() {
    refresh.disabled = true;
    try { data = await api("/api/context"); if (body.isConnected) draw(); }
    catch (error) {
      errorText = error.message;
      if (body.isConnected) {
        if (data) draw();
        else body.replaceChildren(h("p", { class: "err-text", role: "alert" }, tr(error.message)), btn("Riprova", { icon: "refresh", onclick: load }));
      }
    }
    finally { refresh.disabled = false; }
  }
  async function mutate(operation, message) {
    if (busy) return;
    busy = true;
    errorText = "";
    draw();
    try {
      const result = await operation();
      editor = null;
      selectedId = result?.id || "owner";
      history.replaceState(null, "", fileHref(selectedId));
      await load();
      toast(message);
    } catch (error) {
      errorText = error.message;
      try { data = await api("/api/context"); } catch {}
    }
    finally { busy = false; if (body.isConnected) draw(); }
  }
  function draw() {
    if (!data) return;
    const previousScroll = body.querySelector(".context-files")?.scrollLeft || 0;
    const selected = data.sources.find((source) => source.id === selectedId) || data.sources[0];
    selectedId = selected.id;
    const stored = data.sources.filter((source) => source.storage === "database");
    const list = h("nav", { class: "context-files", "aria-label": "File di contesto" });
    const drafting = editor && !editor.id && !editor.fileId;
    const editingHere = (source) => !editor || editor.id || editor.fileId === source.id;
    if (drafting) list.append(h("span", { class: "context-draft" }, icon("edit"), "Nuovo file"));
    if (stored.length) list.append(h("span", { class: "context-group label" }, "File dello spazio"));
    for (const [index, source] of [...stored, ...data.sources.filter((source) => source.storage !== "database")].entries()) {
      if (stored.length && index === stored.length) list.append(h("span", { class: "context-group label" }, "Istruzioni e memoria"));
      list.append(h("button", { type: "button", class: `context-file${source.id === selectedId && editingHere(source) ? " active" : ""}`, "aria-pressed": String(source.id === selectedId && Boolean(editingHere(source))), disabled: busy, onclick: () => choose(source.id) },
        icon(source.storage === "database" ? "file" : source.provider === "cora" ? "book" : "file"),
        h("span", { class: "grow" }, h("b", {}, raw(source.title)),
          h("small", {}, source.storage === "database" ? labels[source.status] : raw(source.provider === "codex" ? "ChatGPT / Codex" : source.provider === "claude" ? "Claude" : "Cora"), raw(" · "), scopes[source.scope])),
        h("i", { class: `context-file-dot ${source.status}`, "aria-label": labels[source.status] })));
    }
    const error = errorText ? h("p", { class: "context-error", role: "alert" }, icon("alert"), tr(errorText)) : null;
    let document;
    if (editor?.fileId) {
      const limit = data.limits.serverFileChars;
      const counter = () => tr("{count} / {limit} caratteri", { count: editor.content.length.toLocaleString(LOCALE), limit: limit.toLocaleString(LOCALE) });
      const count = h("small", { class: "context-count" }, counter());
      const text = h("textarea", { name: "contextContent", class: "context-editor-text", spellcheck: "false", placeholder: "Scrivi le istruzioni in Markdown…", oninput: (event) => { editor.content = event.target.value; count.textContent = counter(); } }, raw(editor.content));
      const form = h("form", { class: "context-editor" }, error, field("Contenuto", text), count,
        h("div", { class: "context-editor-actions" }, btn("Annulla", { cls: "ghost", onclick: () => { editor = null; errorText = ""; draw(); } }), btn(busy ? "Salvataggio…" : editor.create ? "Crea il file" : "Salva file", { icon: "check", type: "submit", cls: "primary" })));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        errorText = !editor.content.trim() ? "inserisci un file di testo non vuoto" : editor.content.length > limit ? "il file supera il limite di 60.000 caratteri" : "";
        if (errorText) { draw(); return; }
        const draft = { ...editor };
        mutate(() => api(`/api/context/files/${encodeURIComponent(draft.fileId)}`, { method: "PUT", body: { content: draft.content, expectedRevision: draft.expectedRevision } }), draft.create ? "File creato" : "File salvato");
      });
      document = h("section", { class: "context-document" }, h("header", {}, h("div", { class: "grow" }, h("h2", {}, raw(editor.name)), h("p", { class: "context-path" }, raw(editor.path)))),
        h("p", { class: "context-explanation" }, editor.create ? "Il file non c'è: salvando lo crei sul server, dove lo cerca chi lo legge." : "Salvando riscrivi il file sul server. Se è un collegamento, cambia il file a cui punta."), form);
      for (const control of form.querySelectorAll("textarea, button")) control.disabled = busy;
    } else if (editor) {
      const name = h("input", { type: "text", name: "contextName", value: editor.name, maxlength: 120, autocomplete: "off", placeholder: "es. istruzioni-team.md", oninput: (event) => { editor.name = event.target.value; } });
      const text = h("textarea", { name: "contextContent", class: "context-editor-text", spellcheck: "false", placeholder: "Scrivi le istruzioni o incolla il testo di riferimento…", oninput: (event) => { editor.content = event.target.value; count.textContent = tr("{count} / {limit} caratteri", { count: editor.content.length.toLocaleString(LOCALE), limit: data.limits.fileChars.toLocaleString(LOCALE) }); } }, raw(editor.content));
      const count = h("small", { class: "context-count" }, tr("{count} / {limit} caratteri", { count: editor.content.length.toLocaleString(LOCALE), limit: data.limits.fileChars.toLocaleString(LOCALE) }));
      const enabled = switchInput("contextEnabled", "Usa negli agenti", editor.enabled, "Disponibile a tutti gli agenti dal prossimo turno.");
      enabled.querySelector("input").addEventListener("change", (event) => { editor.enabled = event.target.checked; });
      const form = h("form", { class: "context-editor" }, error, field("Nome del file", name), field("Contenuto", text), count, enabled,
        h("div", { class: "context-editor-actions" }, btn("Annulla", { cls: "ghost", onclick: () => { editor = null; errorText = ""; draw(); } }), btn(busy ? "Salvataggio…" : "Salva file", { icon: "check", type: "submit", cls: "primary" })));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const others = stored.filter((source) => source.enabled && source.id !== editor.id).reduce((total, source) => total + source.content.length, 0);
        errorText = !/^[^\/\\\x00-\x1f]+\.(md|txt|markdown)$/i.test(editor.name.trim()) ? "usa un nome file .md o .txt senza percorsi"
          : !editor.content.trim() ? "inserisci un file di testo non vuoto"
          : editor.content.length > data.limits.fileChars ? "il file supera il limite di 30.000 caratteri"
          : editor.enabled && others + editor.content.length > data.limits.totalChars ? "il contesto attivo supera il limite di 60.000 caratteri" : "";
        if (errorText) { draw(); return; }
        const draft = { ...editor };
        mutate(() => api(draft.id ? `/api/context/documents/${draft.id}` : "/api/context/documents", { method: draft.id ? "PUT" : "POST", body: draft }), "File salvato");
      });
      document = h("section", { class: "context-document" }, h("header", {}, h("div", {}, h("h2", {}, editor.id ? "Modifica file" : "Nuovo file"), h("p", { class: "context-path" }, "Salvato nel database di questa istanza"))), form);
      for (const control of form.querySelectorAll("input, textarea, button")) control.disabled = busy;
    } else {
      const custom = selected.storage === "database";
      const explanation = custom ? selected.enabled ? "Questo file è incluso nel contesto di tutti gli agenti dal prossimo turno." : "Il file è conservato nello spazio e non viene inviato agli agenti."
        : selected.id === "owner" ? "Queste istruzioni vengono incluse da Cora nel contesto di tutti gli agenti."
        : selected.provider === "codex" ? "Codex viene avviato con le istruzioni locali disabilitate. Riceve le istruzioni comuni già incluse da Cora."
        : "File disponibile a Claude. Il caricamento dipende dal profilo e dal runtime del turno.";
      const copy = selected.content ? btn("Copia testo", { icon: "copy", cls: "ghost", onclick: async () => {
        try { await navigator.clipboard.writeText(selected.content); toast("Copiato"); } catch { toast("Non riesco a copiare: selezionalo a mano", true); }
      } }) : null;
      document = h("section", { class: "context-document" },
        h("header", {}, h("div", { class: "grow" }, h("h2", {}, raw(selected.title)),
          selected.path || custom ? h("p", { class: "context-path" }, custom ? "Salvato nel database di questa istanza" : raw(selected.path)) : null), copy), error,
        h("div", { class: "context-provenance" }, badge(labels[selected.status], selected.status === "applied" ? "on" : ""), selected.updatedAt ? h("time", { datetime: selected.updatedAt }, raw(new Date(selected.updatedAt).toLocaleString(LOCALE, { dateStyle: "medium", timeStyle: "short" }))) : null),
        h("p", { class: "context-explanation" }, explanation), selected.accountLabel ? h("p", { class: "context-explanation" }, raw(selected.accountLabel)) : null,
        !custom && data.canWriteFiles && selected.editable ? h("div", { class: "context-tools" }, btn(selected.available ? "Modifica" : "Crea il file", { icon: selected.available ? "edit" : "plus", onclick: () => beginFile(selected) })) : null,
        !custom && data.canWriteFiles && selected.available && !selected.editable ? h("p", { class: "context-explanation" }, "È più lungo di 60.000 caratteri: si modifica solo sul server.") : null,
        custom ? h("div", { class: "context-tools" }, btn("Modifica", { icon: "edit", onclick: () => begin(selected) }),
          btn(selected.enabled ? "Disattiva" : "Attiva", { icon: "power", onclick: () => mutate(() => api(`/api/context/documents/${selected.id}`, { method: "PUT", body: { enabled: !selected.enabled, expectedRevision: selected.revision } }), "Contesto aggiornato") }),
          armedButton("Elimina file", "Conferma eliminazione", { onconfirm: () => mutate(() => api(`/api/context/documents/${selected.id}`, { method: "DELETE" }), "File eliminato") })) : null,
        selected.available && selected.content ? h("pre", { class: "context-text", tabindex: "0", "aria-label": "Testo delle istruzioni" }, raw(selected.content)) : h("div", { class: "context-empty" }, icon("file"), h("p", {}, selected.available ? "Questo contesto è vuoto." : selected.status === "missing" ? "Questo file non è presente sul server." : "Questo file non può essere mostrato.")),
        selected.truncated ? h("small", { class: "context-limit" }, "Sono mostrati i primi 60.000 caratteri.") : null);
    }
    body.replaceChildren(list, document);
    list.scrollLeft = previousScroll;
    revealSelection(list);
    for (const button of document.querySelectorAll("button")) button.disabled = busy;
    newButton.disabled = upload.disabled = busy || Boolean(editor);
  }
  const fileInput = h("input", { type: "file", accept: ".md,.txt,.markdown,text/plain,text/markdown", hidden: true, "aria-label": "Carica file di contesto", onchange: async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    try {
      if (!/\.(md|txt|markdown)$/i.test(file.name)) throw new Error("carica un file Markdown o di testo (.md, .txt)");
      if (file.size > data.limits.fileChars * 4) throw new Error("il file supera il limite di 30.000 caratteri");
      const content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (content.length > data.limits.fileChars) throw new Error("il file supera il limite di 30.000 caratteri");
      begin();
      editor.name = file.name;
      editor.content = content;
      draw();
    } catch (error) { toast(error instanceof TypeError ? "il file deve contenere testo UTF-8" : error.message, true); }
  } });
  const newButton = btn("Nuovo file", { icon: "plus", cls: "primary", onclick: () => begin() });
  const upload = btn("Carica file", { icon: "upgrade", onclick: () => fileInput.click() });
  const refresh = btn("Aggiorna", { icon: "refresh", cls: "ghost", onclick: load });
  newButton.disabled = upload.disabled = true;
  let loaded = false;
  const element = h("div", { class: "stack context-pane" },
    h("div", { class: "context-head" }, h("p", { class: "muted" }, "Le istruzioni del server e i file che tutti gli agenti leggono."), h("div", { class: "context-actions" }, upload, newButton, refresh)),
    h("small", { class: "context-upload-hint" }, "File .md e .txt · 30.000 caratteri per file · 60.000 caratteri attivi in totale"), fileInput, body);
  return { element, open() { if (!loaded) { loaded = true; load(); } } };
}

/* ---------- settings ---------- */
function subscriptionPlanLabel(plan) {
  // Meta names its tiers itself ("Muse Code High Usage"): those are shown as they come.
  return ({ free: "Free", pro: "Pro", plus: "Plus", max: "Max", team: "Team", enterprise: "Enterprise", business: "Business", self_serve_business_prolite: "Business" })[plan] || (/\s/.test(plan) ? plan : tr("Abbonamento attivo"));
}

/**
 * Who may do what with an agent, channel by channel: In app, the panel people who own it, always there and open first;
 * then one tab per chat platform the agent is on. Each person has one role, picked on their row and saved at once.
 */
const PERM_CHANNELS = ["discord", "slack", "telegram"];
const CHAT_ROLES = [
  { id: "owner", label: "Proprietario", hint: "Le sue richieste valgono come le tue." },
  { id: "work", label: "Affida lavori", hint: "Parla con lui e gli fa usare computer e strumenti." },
  { id: "talk", label: "Solo chat", hint: "Gli risponde, ma non lavora per lui." },
  { id: "none", label: "Non risponde", hint: "Non gli risponde e gli dice chi può dare il permesso." },
];
const APP_ROLES = [
  { id: "owner", label: "Proprietario", hint: "Gestisce l'agente, le sue conversazioni e il Brain." },
  { id: "none", label: "Nessun accesso", hint: "Non vede l'agente nel pannello." },
];

function agentPermissionsPane(agent) {
  const tabs = h("div", { class: "segmented perm-tabs", role: "tablist", "aria-label": "Canali" });
  const pane = h("div", { class: "perm-pane", role: "tabpanel" });
  const root = panel({ icon: "shield", title: "Autorizzazioni", cls: "perm-page", hint: tr("Chi può parlare con {name} e affidargli lavori, canale per canale.", { name: agent.name }) }, tabs, pane);
  let chat = null, app = null, chatError = "", appError = "", current = "app";
  const saving = new Map(), ranks = new Map();
  const RANK = { owner: 0, work: 1, talk: 2, none: 3 };
  const channels = () => agentPlatforms(agent).filter((kind) => PERM_CHANNELS.includes(kind)).sort((a, b) => PERM_CHANNELS.indexOf(a) - PERM_CHANNELS.indexOf(b));
  const initials = (name) => String(name || "?").split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "?";
  // The order is set when a person is first shown: a row does not jump away while its role changes.
  const ordered = (people, roleOf, last = () => 0, first = () => false) => {
    const fresh = people.filter((person) => !ranks.has(person.key)).sort((a, b) => Number(first(b)) - Number(first(a)) || RANK[roleOf(a)] - RANK[roleOf(b)] || last(b) - last(a) || String(a.name).localeCompare(String(b.name)));
    for (const person of fresh) ranks.set(person.key, ranks.size);
    return [...people].sort((a, b) => ranks.get(a.key) - ranks.get(b.key));
  };
  const roleControl = (roles, value, name, { disabled = false, onPick }) => h("div", { class: `perm-roles roles-${roles.length}`, role: "radiogroup", "aria-label": tr("Ruolo di {name}", { name }) },
    roles.map((role) => h("button", { type: "button", role: "radio", "data-role": role.id, class: value === role.id ? "on" : "", "aria-checked": String(value === role.id), title: role.hint, disabled,
      onclick: () => { if (value !== role.id) onPick(role.id); } }, role.label)));
  const row = ({ key, name, meta, role, roles, fixed, disabled, onPick }) => {
    const pending = saving.get(key), shown = pending || role;
    return h("div", { class: `perm-row${shown !== "none" ? " is-on" : ""}${pending ? " is-saving" : ""}`, "aria-busy": String(Boolean(pending)) },
      h("span", { class: "perm-mark", "aria-hidden": "true" }, initials(name)),
      h("span", { class: "perm-who" }, h("b", {}, raw(name)), h("small", {}, pending ? tr("Salvo…") : raw(meta))),
      fixed ? h("span", { class: "perm-fixed", title: fixed }, icon("lock"), roles.find((item) => item.id === role)?.label)
        : roleControl(roles, shown, name, { disabled: disabled || Boolean(pending), onPick }));
  };
  const legend = (roles) => h("dl", { class: `perm-legend cols-${roles.length}` }, roles.map((role) => h("div", {}, h("dt", {}, role.label), h("dd", {}, role.hint))));
  const settle = (started) => new Promise((resolve) => setTimeout(resolve, Math.max(0, 260 - (Date.now() - started))));

  const pickChat = async (person, role) => {
    const key = person.id, started = Date.now(), label = CHAT_ROLES.find((item) => item.id === role)?.label;
    saving.set(key, role); draw();
    try {
      const answer = await api(`/api/agents/${agent.id}/permissions`, { method: "PUT", body: { id: person.id, role } });
      const saved = answer.people?.find((item) => item.id === person.id);
      if (saved?.role !== role) throw new Error(tr("Il salvataggio non è stato confermato"));
      Object.assign(person, saved);
      toast(`${person.name}: ${tr(label)}`);
    } catch (error) { toast(error.message, true); }
    await settle(started);
    saving.delete(key); draw();
  };
  const pickApp = async (person, role) => {
    const key = "app:" + person.id, started = Date.now(), me = person.id === S.data.currentUser?.id;
    if (me && role === "none" && !confirm(tr("Togli a te stesso l'accesso a {name}? Non lo vedrai più nel pannello.", { name: agent.name }))) return;
    saving.set(key, role); draw();
    try {
      // Read the owners again right before writing: a role changed in a chat tab changes their version.
      const fresh = await api(`/api/agents/${agent.id}/owners`);
      const users = new Set([...fresh.users, fresh.primaryId]);
      if (role === "owner") users.add(person.id); else users.delete(person.id);
      const updated = await api(`/api/agents/${agent.id}/owners`, { method: "PUT", body: { users: [...users], contacts: fresh.contacts, version: fresh.version } });
      Object.assign(agent, updated); S.data.agents = S.data.agents.map((item) => item.id === agent.id ? updated : item);
      if (updated.brainOwnerId !== S.data.currentUser?.id && !updated.coOwnerIds.includes(S.data.currentUser?.id)) { await loadState(); location.hash = "#/agenti"; renderAgents(); return; }
      app = { ...fresh, users: [...users] };
      toast(`${person.name}: ${tr(role === "owner" ? "Proprietario" : "Nessun accesso")}`);
    } catch (error) { toast(error.message, true); }
    await settle(started);
    saving.delete(key); draw();
  };

  const appPane = () => {
    if (appError) return [h("p", { class: "notice warn", role: "status" }, icon("alert"), raw(appError))];
    if (!app) return [h("p", { class: "muted", role: "status" }, "Caricamento…")];
    const primary = app.people.find((person) => person.id === app.primaryId);
    const owners = new Set([...app.users, app.primaryId]);
    const people = ordered(app.people.map((person) => ({ ...person, key: "app:" + person.id })), (person) => owners.has(person.id) ? "owner" : "none", () => 0, (person) => person.id === app.primaryId);
    return [
      h("p", { class: "perm-lead" }, agent.sealed ? tr("I comproprietari accedono a questo agente e ai suoi ricordi personali. Il Brain condiviso resta escluso.")
        : agent.brainSource === "external" ? tr("L’agente usa un Brain esterno in sola lettura: i comproprietari condividono questa fonte, senza aprire il Brain interno.")
        : tr("Chi è proprietario nel pannello gestisce {agent}, le sue conversazioni e le quote, e vede il Brain di {name} con i ricordi condivisi dai suoi agenti.", { agent: agent.name, name: primary?.name || app.primaryId })),
      legend(APP_ROLES),
      h("div", { class: "perm-list" }, people.map((person) => {
        const mine = person.id === S.data.currentUser?.id;
        const meta = [person.id === app.primaryId ? tr("il Brain è suo") : "", mine ? tr("tu") : "", person.email || ""].filter(Boolean).join(" · ");
        return row({ key: person.key, name: person.name || person.email, meta, role: owners.has(person.id) ? "owner" : "none", roles: APP_ROLES,
          fixed: person.id === app.primaryId ? tr("È il proprietario originale: resta sempre.") : "", onPick: (role) => pickApp(person, role) });
      })),
    ];
  };
  const chatPane = (kind) => {
    const label = TRANSPORTS[kind]?.label || kind;
    if (chatError) return [h("p", { class: "notice warn", role: "status" }, icon("alert"), raw(chatError))];
    if (!chat) return [h("p", { class: "muted", role: "status" }, "Caricamento…")];
    // On a single owner's space the agent answers everyone: «Non risponde» is not a choice there.
    const roles = chat.answersAll ? CHAT_ROLES.filter((role) => role.id !== "none") : CHAT_ROLES;
    const roleOf = (person) => chat.answersAll && person.role === "none" ? "talk" : person.role;
    const listed = chat.people.filter((person) => person.transport === kind).map((person) => Object.assign(person, { key: person.id }));
    const people = ordered(listed, roleOf, (person) => person.last || 0, (person) => Boolean(person.locked));
    const names = people.map((person) => person.name), twins = new Set(names.filter((name, index) => names.indexOf(name) !== index));
    const meta = (person) => [person.spaceOwner ? tr("Proprietario dello spazio") : "", person.handle ? "@" + person.handle : twins.has(person.name) ? `id …${person.id.slice(-4)}` : "",
      person.last ? `${tr("ultimo messaggio")} ${new Date(person.last).toLocaleDateString(LOCALE)}` : tr("non ha ancora scritto")].filter(Boolean).join(" · ");
    return [
      chat.answersAll ? h("p", { class: "perm-lead" }, tr("Su questo spazio {name} risponde a tutti su {platform}: qui scegli chi è proprietario e chi gli affida lavori.", { name: agent.name, platform: label })) : null,
      legend(roles),
      people.length ? h("div", { class: "perm-list" }, people.map((person) => row({ key: person.key, name: person.name, meta: meta(person), role: roleOf(person), roles,
        fixed: person.locked ? tr("È il proprietario dello spazio: è sempre proprietario dei suoi agenti.") : "", disabled: !chat.canManage, onPick: (role) => pickChat(person, role) })))
        : h("p", { class: "access-no-rules" }, tr("Nessuno ha ancora scritto a {name} su {platform}. Le persone compaiono qui dopo il loro primo messaggio.", { name: agent.name, platform: label })),
      chat.canManage ? null : h("p", { class: "access-note" }, icon("info"), "Solo il proprietario dell'agente cambia le autorizzazioni."),
    ].filter(Boolean);
  };
  const draw = () => {
    const kinds = channels();
    if (current !== "app" && !kinds.includes(current)) current = "app";
    const tab = (id, label, iconName) => h("button", { type: "button", role: "tab", class: current === id ? "on" : "", "aria-selected": String(current === id), onclick: () => { current = id; draw(); } }, icon(iconName), h("span", {}, label));
    tabs.replaceChildren(tab("app", tr("In app"), "monitor"), ...kinds.map((kind) => tab(kind, raw(TRANSPORTS[kind]?.label || kind), TRANSPORTS[kind]?.icon || "user")));
    pane.replaceChildren(...(current === "app" ? appPane() : chatPane(current)));
  };
  const load = async () => {
    if (saving.size) return;
    const [chatAnswer, appAnswer] = await Promise.allSettled([api(`/api/agents/${agent.id}/permissions`), api(`/api/agents/${agent.id}/owners`)]);
    if (saving.size) return;
    chat = chatAnswer.status === "fulfilled" ? chatAnswer.value : chat; chatError = chatAnswer.status === "rejected" ? chatAnswer.reason.message : "";
    app = appAnswer.status === "fulfilled" ? appAnswer.value : app; appError = appAnswer.status === "rejected" ? (appAnswer.reason.status === 403 ? tr("Solo i proprietari di {name} vedono chi lo gestisce.", { name: agent.name }) : appAnswer.reason.message) : "";
    draw();
  };
  root.refreshPermissions = load;
  draw();
  load();
  return root;
}

const REMOVED_LABELS = { email: "email", phone: "telefoni", id: "id", ip: "IP", link: "link", secret: "segreti", person: "persone" };

/** What the privacy filter took out of one item, as small mono tags. */
function removedTags(removed = {}) {
  const kinds = Object.entries(removed).filter(([, n]) => n > 0);
  if (!kinds.length) return null;
  return h("span", { class: "transfer-removed", title: tr("Oscurati dal filtro privacy") }, icon("eye"), kinds.map(([kind, n]) => tag(`${tr(REMOVED_LABELS[kind] || kind)} ${n}`)));
}

/** A group of items to take or leave, closed by default, with its count in the summary. */
function transferGroup(title, hint, items, { label, detail, key = "id" }) {
  const boxes = items.map((item) => h("input", { type: "checkbox", checked: item.include, "data-key": item[key], "aria-label": label(item) }));
  const count = h("span", { class: "transfer-count" });
  const sync = () => { count.textContent = tr("{n} di {total}", { n: boxes.filter((box) => box.checked).length, total: items.length }); };
  boxes.forEach((box) => box.addEventListener("change", sync));
  sync();
  const all = (on) => () => { boxes.forEach((box) => { box.checked = on; }); sync(); };
  const node = h("details", { class: "transfer-group" },
    h("summary", {}, h("span", { class: "grow" }, h("b", {}, title), h("small", {}, hint)), count, icon("next", "transfer-chevron")),
    items.length ? h("div", { class: "transfer-tools" }, btn("Tutte", { cls: "sm ghost", onclick: all(true) }), btn("Nessuna", { cls: "sm ghost", onclick: all(false) })) : null,
    items.length ? h("div", { class: "transfer-items" }, items.map((item, index) => h("label", { class: "transfer-item" }, boxes[index],
      h("span", { class: "grow" }, h("span", { class: "transfer-line" }, raw(label(item))), detail ? detail(item) : null, removedTags(item.removed))))) : h("p", { class: "muted transfer-none" }, "Nessuna."));
  node.chosen = () => boxes.filter((box) => box.checked).map((box) => box.dataset.key);
  return node;
}

/** Agent → Settings → Export: what the package carries, what never leaves, a file or a link. */
function agentExportPane(agent) {
  const body = h("div", { class: "stack" }, h("p", { class: "muted", role: "status" }, "Caricamento…"));
  let loaded = false;
  const node = panel({ icon: "sliders", title: "Esporta agente", hint: tr("{name} in un file o in un link, senza dati personali.", { name: agent.name }) }, body);
  const fileBody = h("div", { class: "stack" });
  const linkBody = h("div", { class: "stack" });
  node.filePanel = panel({ icon: "download", title: "File da caricare", hint: "Lo carichi tu in Agenti → Importa, in questo o in un altro spazio." }, fileBody);
  node.linkPanel = panel({ icon: "link", title: "Link da mandare", hint: "Lo mandi a chi lo importa: lo incolla in Agenti → Importa." }, linkBody);
  node.filePanel.hidden = node.linkPanel.hidden = true;
  node.load = async () => {
    if (loaded) return;
    loaded = true;
    let data;
    try { data = await api(`/api/agents/${agent.id}/export`); }
    catch (error) { loaded = false; body.replaceChildren(h("p", { class: "notice warn" }, icon("alert"), raw(error.message))); return; }
    const flag = (name, label, hint, on, extra) => {
      const input = h("input", { type: "checkbox", name, checked: on });
      return { input, row: setRow(label, [hint, extra || null], h("label", { class: "switch" }, input, h("span", { class: "rocker" }))) };
    };
    const personality = flag("personality", "Personalità", "Il testo libero del carattere.", data.personality.include, removedTags(data.personality.removed));
    const core = flag("core", "Scheda", "Le note che ha sempre in testa.", data.core.include, removedTags(data.core.removed));
    const picture = data.avatar.uploaded ? flag("avatar", "Immagine", "La foto caricata. Senza, Cora la ridisegna.", data.avatar.include) : null;
    const schedule = (item) => h("small", { class: "transfer-meta" }, raw(item.kind === "reminder" ? new Date(item.runAt).toLocaleString(LOCALE) : item.schedule), item.enabled ? null : tr(" · spenta"));
    const routines = transferGroup("Routine e reminder", "Nome, orario e istruzioni; il canale si sceglie all'arrivo.", data.routines, { label: (item) => item.name, detail: schedule });
    const memories = transferGroup("Memoria operativa", "Le voci che parlano di persone partono escluse.", data.memories, { label: (item) => item.text });
    const procedures = data.procedures.length ? transferGroup("Procedure", "Le pagine procedura del brain.", data.procedures, { key: "slug", label: (item) => item.title, detail: (item) => item.summary ? h("small", { class: "transfer-meta" }, raw(item.summary)) : null }) : null;
    const needs = [...data.requirements.secrets.map((name) => tag(name)), ...data.requirements.connectors.map((service) => tag(service, "on"))];
    const choice = () => ({
      personality: personality.input.checked, core: core.input.checked, avatar: picture ? picture.input.checked : false,
      routines: routines.chosen(), memories: memories.chosen(), procedures: procedures ? procedures.chosen() : [],
    });
    const download = btn("Scarica file", { icon: "download", cls: "primary", onclick: async () => {
      download.disabled = true;
      try {
        const response = await fetch(`/api/agents/${agent.id}/export/file`, { method: "POST", headers: { "X-Cora": "1", "Content-Type": "application/json" }, body: JSON.stringify({ choice: choice() }), credentials: "same-origin" });
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || response.statusText);
        const url = URL.createObjectURL(await response.blob());
        const anchor = h("a", { href: url, download: data.fileName });
        document.body.append(anchor); anchor.click(); anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast("File scaricato");
      } catch (error) { toast(error.message, true); }
      download.disabled = false;
    } });
    const days = h("select", { "aria-label": tr("Vale per") }, [1, 7, 30].map((n) => h("option", { value: n, selected: n === 7 }, tr(n === 1 ? "1 giorno" : "{n} giorni", { n }))));
    const downloads = h("select", { "aria-label": tr("Si può usare") }, [1, 3, 5, 10, 20].map((n) => h("option", { value: n, selected: n === 1 }, tr(n === 1 ? "1 volta" : "{n} volte", { n }))));
    const fresh = h("div", { class: "transfer-fresh", hidden: true });
    const links = h("div", { class: "transfer-links" });
    const drawLinks = (list) => {
      const shown = list.filter((link) => link.status === "active");
      links.replaceChildren(...shown.map((link) => {
        let armed = false;
        const revoke = btn("Revoca", { cls: "sm danger", onclick: async () => {
          if (!armed) { armed = true; revoke.classList.add("armed"); revoke.querySelector("span").textContent = tr("Conferma revoca"); return; }
          revoke.disabled = true;
          if (await guard(api(`/api/agents/${agent.id}/export/links/${link.id}`, { method: "DELETE" }), "Link revocato")) { data.links = data.links.map((item) => item.id === link.id ? { ...item, status: "revoked" } : item); drawLinks(data.links); }
          else revoke.disabled = false;
        } });
        return h("div", { class: "transfer-link" }, icon("link"),
          h("span", { class: "grow" }, h("b", {}, tr("Usato {used} volte su {max}", { used: link.downloads, max: link.maxDownloads })),
            h("small", {}, tr("scade il {when}", { when: new Date(link.expiresAt).toLocaleString(LOCALE) }), raw(` · ${link.counts.routines} ${tr("routine")} · ${link.counts.memories} ${tr("ricordi")}`))), revoke);
      }));
      links.hidden = !shown.length;
    };
    drawLinks(data.links);
    const share = btn("Crea link", { icon: "link", cls: "primary", onclick: async () => {
      share.disabled = true;
      const made = await guard(api(`/api/agents/${agent.id}/export/links`, { method: "POST", body: { choice: choice(), days: Number(days.value), downloads: Number(downloads.value) } }), "Link creato");
      share.disabled = false;
      if (!made) return;
      fresh.hidden = false;
      fresh.replaceChildren(h("p", { class: "muted" }, "Copialo ora: per sicurezza non si mostra di nuovo."), codeLine(made.url));
      data.links = [made, ...data.links];
      drawLinks(data.links);
    } });
    body.replaceChildren(...[
      setRows(personality.row, core.row, picture?.row),
      routines, memories, procedures,
      needs.length ? setRow("Da configurare all'arrivo", "Solo i nomi: i valori dei segreti e gli account restano qui.", h("span", { class: "transfer-needs" }, needs), { stack: true }) : null,
      h("p", { class: "notice" }, icon("lock"), h("span", {}, h("b", {}, tr("Non esce mai: ")), tr("diario, messaggi, tracce, proprietari e permessi, canali, abbonamenti e chiavi, bot, casella email, GitHub, desktop, artefatti e valori dei segreti. Email, telefoni, id, IP, link con token e nomi delle persone dello spazio vengono oscurati."))),
    ].filter(Boolean));
    fileBody.replaceChildren(h("div", { class: "transfer-actions" }, h("code", { class: "transfer-file-name" }, data.fileName), h("span", { class: "spacer" }), download));
    linkBody.replaceChildren(
      setRows(
        setRow("Vale per", "Dopo, il link non si apre più.", days),
        setRow("Si può usare", "Ogni import consuma un uso.", downloads)),
      h("div", { class: "transfer-actions" }, h("span", { class: "spacer" }), share),
      fresh, links);
    node.filePanel.hidden = node.linkPanel.hidden = false;
  };
  return node;
}

/** Agent → Settings → Duplicate: export and import in one step, inside this space; the copy arrives switched off. */
function agentDuplicatePane(agent) {
  const body = h("div", { class: "stack" }, h("p", { class: "muted", role: "status" }, "Caricamento…"));
  let loaded = false;
  const node = panel({ icon: "copy", title: "Duplica agente", hint: tr("Una copia di {name} in questo spazio, per esempio su un'altra subscription.", { name: agent.name }) }, body);
  node.load = async () => {
    if (loaded) return;
    loaded = true;
    let data;
    try { data = await api(`/api/agents/${agent.id}/duplicate`); }
    catch (error) { loaded = false; body.replaceChildren(h("p", { class: "notice warn" }, icon("alert"), raw(error.message))); return; }
    const name = h("input", { type: "text", value: data.suggestion, maxlength: 32, "aria-label": tr("Nome della copia") });
    const carried = [
      tag(tr("carattere")),
      data.core ? tag(tr("scheda")) : null,
      data.avatar ? tag(tr("immagine")) : null,
      tag(tr(data.routines === 1 ? "1 routine" : "{n} routine", { n: data.routines })),
      data.sharedMemory ? tag(tr("memoria condivisa"), "on") : tag(tr(data.memories === 1 ? "1 ricordo" : "{n} ricordi", { n: data.memories })),
      tag(tr("canali e proprietari")),
    ].filter(Boolean);
    const go = btn("Duplica agente", { icon: "copy", cls: "primary", onclick: async () => {
      go.disabled = true;
      const done = await guard(api(`/api/agents/${agent.id}/duplicate`, { method: "POST", body: { name: name.value.trim() } }), "Agente duplicato");
      if (!done) { go.disabled = false; return; }
      await loadState();
      location.hash = `#/agent/${done.agent.id}/cervello`;
    } });
    body.replaceChildren(...[
      setRows(
        setRow("Nome", "Come si chiamerà la copia.", name),
        setRow("Cosa copia", data.sharedMemory ? "La memoria resta una sola: la copia legge quella del proprietario." : "Tutto resta in questo spazio: niente viene oscurato.", h("span", { class: "transfer-needs" }, carried), { stack: true })),
      data.externalBrain ? h("p", { class: "notice warn" }, icon("alert"), h("span", {}, tr("Il brain esterno non si copia: la copia usa quello dello spazio."))) : null,
      h("p", { class: "notice" }, icon("power"), h("span", {}, h("b", {}, tr("Arriva spenta: ")), tr("le routine sono sugli stessi canali ma disattivate. Scegli la subscription in Cervello prima di accenderla. Non si copiano subscription e chiave personale, bot, casella email, GitHub, desktop, diario, messaggi e tracce."))),
      h("div", { class: "transfer-actions" }, h("span", { class: "spacer" }), go)].filter(Boolean));
  };
  return node;
}

/** Agents → Import: a file or a link, then what arrives and where its routines go, then a new agent, switched off. */
function renderImport() {
  const status = h("div", { class: "stack" });
  const preview = h("div", { class: "stack" });
  const read = async (body, button) => {
    button.disabled = true;
    status.replaceChildren(h("p", { class: "muted", role: "status" }, "Lettura del pacchetto…"));
    try { const data = await api("/api/agent-imports/preview", { method: "POST", body }); status.replaceChildren(); drawPreview(data); }
    catch (error) { status.replaceChildren(h("p", { class: "notice warn", role: "alert" }, icon("alert"), raw(error.message))); preview.replaceChildren(); }
    button.disabled = false;
  };
  const link = h("input", { type: "url", placeholder: "https://…/agent-packages/…", "aria-label": tr("Link del pacchetto"), autocomplete: "off", spellcheck: "false" });
  const readLink = btn("Leggi", { icon: "next", onclick: () => read({ url: link.value.trim() }, readLink) });
  const fileInput = h("input", { type: "file", accept: ".json,application/json", class: "transfer-file", "aria-label": tr("File del pacchetto") });
  const pick = btn("Scegli file", { icon: "upload", onclick: () => fileInput.click() });
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) { status.replaceChildren(h("p", { class: "notice warn", role: "alert" }, icon("alert"), h("span", {}, tr("Il pacchetto supera i 4 MB.")))); return; }
    await read({ file: await file.text() }, pick);
    fileInput.value = "";
  });
  const drawPreview = (data) => {
    const name = h("input", { type: "text", value: data.name.suggestion, maxlength: 32, "aria-label": tr("Nome dell'agente") });
    const takeFlag = (key, label, hint, on = true) => {
      const input = h("input", { type: "checkbox", checked: on });
      return { key, input, row: setRow(label, hint, h("label", { class: "switch" }, input, h("span", { class: "rocker" }))) };
    };
    const flags = [
      data.core ? takeFlag("core", "Scheda", "Le note che ha sempre in testa.") : null,
      data.agent.avatar ? takeFlag("avatar", "Immagine", "La foto che aveva nell'altro spazio.") : null,
      data.memories.length ? takeFlag("memories", tr("Memoria · {n} voci", { n: data.memories.length }), "Diventa la sua memoria privata.") : null,
      data.procedures.length ? takeFlag("procedures", tr("Procedure · {n}", { n: data.procedures.length }), data.brain ? "Arrivano nel tuo brain da revisionare." : "Senza brain collegato non si importano.", data.brain) : null,
    ].filter(Boolean);
    const usable = data.channels.filter((channel) => !channel.thread);
    const routineRows = data.routines.map((routine) => {
      const select = h("select", { "aria-label": tr("Canale per {name}", { name: routine.name }), disabled: !routine.valid },
        h("option", { value: "skip" }, tr("Non importare")),
        usable.map((channel, index) => h("option", { value: channel.id, selected: routine.valid && index === 0 }, raw(`${TRANSPORTS[channel.kind]?.label || channel.kind} · ${channel.guildName ? channel.guildName + " / " : ""}${channel.name}`))));
      return { routine, select, row: h("div", { class: "transfer-route" },
        h("span", { class: "grow" }, h("b", {}, raw(routine.name)), h("small", { class: "transfer-meta" }, raw(routine.kind === "reminder" ? new Date(routine.runAt).toLocaleString(LOCALE) : routine.schedule), routine.valid ? null : tr(" · orario non valido o passato"))), select) };
    });
    const needs = [...data.requirements.secrets.map((item) => tag(item.name, item.present ? "on" : "")), ...data.requirements.connectors.map((item) => tag(item.service, item.connected ? "on" : ""))];
    const go = btn("Importa agente", { icon: "check", cls: "primary", onclick: async () => {
      go.disabled = true;
      const body = { id: data.id, name: name.value.trim(), routines: Object.fromEntries(routineRows.map(({ routine, select }) => [routine.index, select.value])) };
      for (const flag of flags) body[flag.key] = flag.input.checked;
      const done = await guard(api("/api/agent-imports", { method: "POST", body }), "Agente importato");
      if (!done) { go.disabled = false; return; }
      await loadState();
      location.hash = `#/agent/${done.agent.id}/impostazioni`;
    } });
    preview.replaceChildren(panel({ icon: "user", title: tr("Arriva {name}", { name: data.agent.name }), hint: tr("Da {source}, esportato il {when}.", { source: data.source === "file" ? tr("file") : data.source, when: data.exportedAt ? new Date(data.exportedAt).toLocaleString(LOCALE) : "—" }) },
      setRows(
        setRow("Nome", data.name.taken ? tr("«{name}» esiste già qui: ne serve un altro.", { name: data.name.requested }) : "Come si chiamerà in questo spazio.", name),
        ...flags.map((flag) => flag.row)),
      data.routines.length ? h("div", { class: "transfer-routes" }, h("div", { class: "transfer-heading" }, h("b", {}, tr("Routine · {n}", { n: data.routines.length })), h("small", {}, usable.length ? tr("Scegli il canale di ognuna: arrivano spente.") : tr("Nessun canale acceso in questo spazio: le routine restano fuori."))), routineRows.map((item) => item.row)) : null,
      needs.length ? setRow("Da configurare", "Segreti e connettori che usava. In ambra quelli già presenti qui.", h("span", { class: "transfer-needs" }, needs), { stack: true }) : null,
      h("p", { class: "notice" }, icon("power"), h("span", {}, tr("L'agente arriva spento e tuo. Le routine sono disattivate: accendile dopo aver controllato."))),
      h("div", { class: "transfer-actions" }, h("span", { class: "spacer" }), go)));
  };
  shell([pageHead("Importa agente", "Da un file .cora-agent.json o da un link di Cora."),
    panel({ icon: "upload", title: "Pacchetto", hint: "Cora controlla firma, versione e dimensione prima di mostrarti cosa arriva." },
      setRows(
        setRow("Da un link", "Il link che ti ha dato chi esporta.", h("div", { class: "input-row" }, pasteField(link, { confirm: readLink }), readLink), { stack: true }),
        setRow("Da un file", "Il file .cora-agent.json scaricato dall'altro spazio.", h("span", {}, fileInput, pick))),
      status),
    preview], { title: "Importa agente", back: "#/agenti" });
}

function instanceAccessPanel() {
  const current = S.data.currentUser;
  const identity = h("div", { class: "access-identity" }, icon("user"),
    h("div", { class: "grow" }, h("b", {}, raw(current?.name || current?.email || "Owner")), current?.email ? h("small", {}, raw(current.email)) : null),
    badge(current?.role === "member" ? "Utente" : "Owner", "on"));
  if (!S.data.access?.canManage) return panel({ icon: "shield", title: "Accesso all'istanza", hint: "Il tuo account e i permessi di questa Cora." }, identity,
    h("p", { class: "lead" }, "Puoi usare le tue risorse e quelle condivise con te. L'owner gestisce chi può entrare."));
  const body = h("div", { class: "stack" }, h("p", { class: "muted", role: "status" }, "Caricamento…"));
  const feedback = h("p", { class: "access-progress", role: "status", "aria-live": "polite", hidden: true });
  const invitationStates = { not_sent: "Invito non ancora inviato", sending: "Invio dell'invito…", sent: "Invito inviato", failed: "Invito non inviato. Puoi riprovare.", uncertain: "Invio non confermato. Controlla prima di reinviare.", unavailable: "Inviti e-mail non disponibili su questa istanza.", blocked: "Accesso revocato: riabilitalo per inviare l'invito." };
  let data;
  let busy = false;
  const update = async (fn, email = "") => {
    if (busy) return;
    busy = true;
    feedback.hidden = false;
    feedback.replaceChildren(icon(email ? "mail" : "refresh"), h("span", {}, email ? "Invio dell'invito…" : "Aggiornamento accessi…"));
    for (const button of body.querySelectorAll("button")) button.disabled = true;
    try {
      await fn(); data = await api("/api/access"); draw();
      const invitation = email && data.invitations?.find((item) => item.email === email.toLowerCase());
      toast(invitation ? invitationStates[invitation.status] || invitationStates.uncertain : "Accessi aggiornati", Boolean(invitation && invitation.status !== "sent"));
    }
    catch (error) { toast(error.message, true); }
    finally { busy = false; feedback.hidden = true; for (const button of body.querySelectorAll("button")) button.disabled = false; }
  };
  const rules = (kind, title, hint, placeholder) => {
    const input = h("input", { type: kind === "emails" ? "email" : "text", "aria-label": kind === "emails" ? "Email da autorizzare" : "Dominio da autorizzare", placeholder, autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
    const add = btn(kind === "emails" ? data.canInvite ? "Autorizza e invita" : "Autorizza" : "Aggiungi", { icon: "plus", onclick: () => {
      const value = input.value.trim();
      if (!value) { input.focus(); return; }
      update(() => api("/api/access", { method: "PUT", body: { [kind]: [...data[kind], value] } }), kind === "emails" ? value : "");
    } });
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); add.click(); } });
    return h("section", { class: "set-section access-rules" }, h("span", { class: "label" }, title), h("p", { class: "muted" }, hint),
      h("div", { class: "access-add" }, input, add),
      h("ul", {}, data[kind].length ? data[kind].map((value) => {
        const invitation = kind === "emails" ? data.invitations?.find((item) => item.email === value) : null;
        return h("li", { class: `access-rule${kind === "emails" ? " access-invitation" : ""}` }, icon(kind === "domains" ? "globe" : "user"),
          h("span", { class: "grow" }, h("span", {}, raw((kind === "domains" ? "@" : "") + value)), kind === "emails" ? h("small", { class: invitation?.status === "sent" ? "ok-text" : "muted" }, invitationStates[invitation?.status || "not_sent"], invitation?.sentAt ? raw(` · ${fmtTime(invitation.sentAt, true)}`) : null) : null),
          kind === "emails" && data.canInvite && invitation?.status !== "blocked" ? btn(invitation?.status === "sent" ? "Reinvia invito" : "Invia invito", { icon: "mail", cls: "sm ghost access-invite-send", onclick: () => update(() => api("/api/access/invitations", { method: "POST", body: { email: value } }), value) }) : null,
          btn("", { icon: "close", cls: "ghost access-rule-remove", title: tr("Rimuovi {value}", { value }), onclick: () => update(() => api("/api/access", { method: "PUT", body: { [kind]: data[kind].filter((entry) => entry !== value) } })) }));
      })
        : h("li", { class: "access-no-rules" }, kind === "domains" ? "Nessun dominio autorizzato." : "Nessun indirizzo aggiunto.")));
  };
  const actions = { "sign-in": "Accesso effettuato", settings: "Impostazioni aggiornate", agent: "Agente modificato", message: "Messaggio inviato", connections: "Collegamenti aggiornati", "access-policy": "Accessi aggiornati", context: "Contesto aggiornato", artifacts: "Artefatti aggiornati" };
  function draw() {
    const users = h("div", { class: "access-users" }, data.users.map((user) => h("div", { class: "access-user" },
      h("span", { class: "access-user-mark", "aria-hidden": "true" }, icon(user.role === "owner" ? "shield" : "user")),
      h("div", { class: "grow" }, h("b", {}, raw(user.name || user.email || "Owner")), user.email ? h("span", { class: "access-user-email" }, raw(user.email)) : null,
        h("small", {}, tr("Prima visita: {date}", { date: new Date(user.createdAt).toLocaleDateString(LOCALE) }), raw(" · "),
          tr("Ultima attività: {date}", { date: new Date(user.lastSeenAt).toLocaleString(LOCALE, { dateStyle: "short", timeStyle: "short" }) }))),
      badge(user.role === "owner" ? "Owner" : user.blocked ? "Revocato" : user.allowed ? "Utente" : "Non autorizzato", user.allowed ? "on" : ""),
      user.role === "owner" ? null : btn(user.blocked ? "Riabilita" : "Revoca accesso", { cls: user.blocked ? "ghost" : "ghost danger", onclick: () => update(() => api(`/api/access/users/${user.id}`, { method: "PUT", body: { blocked: !user.blocked } })) }))));
    body.replaceChildren(
      h("p", { class: "lead" }, "L'owner autorizza e revoca l'accesso allo spazio. Agenti, Brain e file seguono i rispettivi permessi."),
      rules("domains", "Domini autorizzati", "Ammetti tutti gli account con un indirizzo verificato di questi domini.", "es. azienda.it"),
      rules("emails", "Singole persone", data.canInvite ? "Ogni nuova persona riceve un invito con link dello spazio e istruzioni di accesso." : "Autorizza una persona senza aprire l'accesso a tutto il suo dominio.", "nome@azienda.it"),
      h("p", { class: "access-note" }, icon("info"), "Quando un utente perde l'autorizzazione, si chiudono anche le sue sessioni aperte. L'owner conserva sempre l'accesso."),
      h("section", { class: "set-section access-people" }, h("span", { class: "label" }, "Utenti di questa istanza"),
        h("p", { class: "muted" }, "Ogni persona mantiene la propria identità, anche nei messaggi agli agenti."), users),
      h("details", { class: "access-history" }, h("summary", {}, icon("clock"), "Attività degli utenti"),
        h("div", { class: "access-audit" }, data.audit.map((entry) => h("div", {}, h("span", { class: "grow" }, h("b", {}, raw(entry.name || entry.email || "Owner")), h("span", {}, actions[entry.action] || "Attività")),
          h("time", { datetime: new Date(entry.at).toISOString() }, raw(new Date(entry.at).toLocaleString(LOCALE, { dateStyle: "short", timeStyle: "short" }))))))));
  }
  api("/api/access").then((value) => { data = value; if (body.isConnected) draw(); }).catch(() => {
    body.replaceChildren(h("p", { class: "err-text" }, "Impossibile caricare gli accessi."), btn("Riprova", { icon: "refresh", onclick: () => { body.replaceChildren(h("p", { class: "muted", role: "status" }, "Caricamento…")); api("/api/access").then((value) => { data = value; draw(); }).catch(() => body.replaceChildren(h("p", { class: "err-text" }, "Impossibile caricare gli accessi."))); } }));
  });
  const refresh = btn("Aggiorna utenti", { icon: "refresh", cls: "ghost", onclick: async () => {
    refresh.disabled = true;
    try { data = await api("/api/access"); draw(); }
    catch (error) { toast(error.message, true); }
    finally { refresh.disabled = false; }
  } });
  return panel({ icon: "shield", title: "Accesso all'istanza", hint: "Scegli chi può entrare nella tua Cora.", actions: refresh }, feedback, body);
}

/** The connections, by name: what each account or key is for, and whether it works here. */
const CONNECTION_KEYS = [
  ["ollama", "Ollama", "brand:ollama"],
  ["orcarouter", "OrcaRouter", "share"],
  ["deepseek", "DeepSeek", "brand:deepseek"],
  ["martllm", "MartLLM", "grid"],
  ["mistral", "Mistral", "brand:mistral"],
  ["typesafe", "TypeSafe", "brand:typesafe"],
  ["soniox", "Soniox", "brand:soniox"],
];

/**
 * Settings → Collegamenti: one entry per account and per key on the left, like
 * the channel list of a desk, each with its LED; on the right only the chosen
 * one. On phones the list comes first and an entry opens its own page.
 * Every page stays mounted, so a sign-in half done survives a switch.
 */
// doc's built-in Jev checks, in the panel's words; a check doc adds later shows its own reason.
const DOC_CHECKS = {
  "reply:effort": ["Stime di tempo e di lavoro", "Ferma una stima di quanto ci vorrà, o di quanto c'è voluto."],
  "reply:secret_request": ["Segreti chiesti in chat", "Ferma la richiesta di incollare chiavi, token o password nella chat."],
  "comment:local_state": ["Lavoro rimasto in locale", "Ferma un commento che dice che qualcosa non è ancora pushato."],
  "comment:effort": ["Stime nei commenti", "Ferma le stime di tempo o di lavoro nei commenti."],
  "comment:process_log": ["Racconto del lavoro", "Ferma tentativi, comandi e setup al posto dei risultati."],
  "comment:billing": ["Ore e fatturazione", "Ferma le ore fatturabili e il tempo tracciato."],
};
const DOC_TARGETS = [["reply", "Messaggi in chat", "Quello che gli agenti scrivono alle persone: say, domande, notifiche e risposte."], ["comment", "Commenti pubblicati", "Quello che pubblicano su GitHub o Linear dal loro computer."]];

/** The checks doc runs for the agents: doc's own, switched on or off, and the owner's, tried on every harness before they are saved. */
function docChecksPane() {
  if (!S.data.doc?.installed) return panel({ icon: "shield", title: "Controlli di doc" }, h("p", { class: "muted" }, "doc non è installato su questa macchina: per ora non controlla niente."));
  const root = h("div", { class: "stack" });
  let data = null;
  const save = async (off, added, okText = "Controlli aggiornati") => {
    const result = await guard(api("/api/doc/rules", { method: "PUT", body: { off, add: added } }), okText);
    if (result) data = result;
    return result;
  };
  const offList = () => data.builtins.filter((rule) => !rule.enabled).map((rule) => `${rule.on}:${rule.key}`);
  const points = (value) => Number(value ?? 0).toLocaleString(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const quiet = (input) => input.addEventListener("keydown", (event) => { if (event.key === "Enter" && input.tagName !== "TEXTAREA") event.preventDefault(); });

  const editor = (existing = null) => {
    const name = h("input", { type: "text", maxlength: 60, autocomplete: "off", placeholder: "Clienti per nome", value: existing?.name || "" });
    const question = h("textarea", { maxlength: 500, rows: 3, placeholder: "Il testo nomina un cliente o un suo referente?" }, existing?.question || "");
    const fix = h("input", { type: "text", maxlength: 300, autocomplete: "off", placeholder: "Togli il nome del cliente.", value: existing?.fix || "" });
    const keywords = h("input", { type: "text", autocomplete: "off", placeholder: "acme, rossi", value: (existing?.keywords || []).join(", ") });
    const targets = DOC_TARGETS.map(([target, label]) => {
      const input = h("input", { type: "checkbox", checked: existing ? existing.on.includes(target) : target === "reply" });
      return { target, input, node: h("label", { class: "switch" }, input, h("span", { class: "rocker" }), h("span", { class: "switch-text" }, label)) };
    });
    [name, fix, keywords].forEach(quiet);
    const draft = () => ({ ...(existing ? { key: existing.key, enabled: existing.enabled } : {}), name: name.value.trim(), question: question.value.trim(), fix: fix.value.trim(), keywords: keywords.value, on: targets.filter((item) => item.input.checked).map((item) => item.target) });
    let tested = "";
    const results = h("div", { class: "doc-trials", "aria-live": "polite" });
    const summary = h("p", { class: "muted", role: "status" });
    const saveButton = btn(existing ? "Salva le modifiche" : "Salva controllo", { icon: "check", cls: "primary", disabled: true, onclick: async () => {
      const rule = draft();
      const others = data.added.filter((item) => item.key !== existing?.key);
      if (await save(offList(), [...others, rule], existing ? "Controllo aggiornato" : "Controllo aggiunto")) draw();
    } });
    const invalidate = () => {
      if (!tested || tested === JSON.stringify(draft())) return;
      tested = "";
      saveButton.disabled = true;
      summary.textContent = tr("Hai cambiato il controllo: provalo di nuovo prima di salvarlo.");
    };
    for (const control of [name, question, fix, keywords, ...targets.map((item) => item.input)]) control.addEventListener("input", invalidate);
    const trialRow = (result) => {
      const verdict = result.status === "error" ? [badge("Errore", "warn", "alert"), h("span", {}, raw(result.error || ""))]
        : !result.caught ? [badge("Non fermato", "warn", "alert"), h("span", {}, tr("Jev non l'ha fermato ({score}).", { score: points(result.exampleScore) }))]
          : !result.fixed ? [badge("Riscrittura fermata", "warn", "alert"), h("span", {}, tr("Fermato ({score}), ma anche la riscrittura non passa ({again}).", { score: points(result.exampleScore), again: points(result.rewriteScore) }))]
            : [badge("Funziona", "on", "check"), h("span", {}, tr("Fermato ({score}), poi riscritto e passato ({again}).", { score: points(result.exampleScore), again: points(result.rewriteScore) }))];
      return h("div", { class: "doc-trial" },
        h("div", { class: "doc-trial-head" }, h("b", {}, raw(result.label)), h("small", {}, raw(result.agents.join(", ")))),
        h("div", { class: "doc-trial-verdict" }, verdict, result.retried ? h("small", {}, "esempio al secondo tentativo") : null),
        result.example ? h("details", {}, h("summary", {}, "Cosa ha scritto"),
          h("p", {}, h("span", { class: "label" }, "Esempio"), raw(result.example)),
          result.rewrite ? h("p", {}, h("span", { class: "label" }, "Riscritto"), raw(result.rewrite)) : null) : null);
    };
    const tryButton = btn("Prova con tutti gli harness", { icon: "shield", onclick: async () => {
      const rule = draft();
      const started = await guard(api("/api/doc/rules/test", { method: "POST", body: { rule } }));
      if (!started) return;
      tryButton.disabled = true;
      saveButton.disabled = true;
      results.replaceChildren();
      summary.textContent = tr("Ogni harness scrive un esempio che viola il controllo, poi lo riscrive dopo lo stop: {done} di {total}.", { done: 0, total: started.total });
      const timer = setInterval(async () => {
        const job = await api(`/api/doc/rules/test/${started.id}`).catch(() => null);
        if (!job || !results.isConnected) { if (!results.isConnected) clearInterval(timer); return; }
        results.replaceChildren(...job.results.map(trialRow));
        if (job.status !== "done") { summary.textContent = tr("Ogni harness scrive un esempio che viola il controllo, poi lo riscrive dopo lo stop: {done} di {total}.", { done: job.results.length, total: job.total }); return; }
        clearInterval(timer);
        tryButton.disabled = false;
        const good = job.results.filter((result) => result.caught && result.fixed).length;
        tested = JSON.stringify(rule) === JSON.stringify(draft()) ? JSON.stringify(rule) : "";
        saveButton.disabled = !tested;
        summary.textContent = tr(good === job.total ? "Funziona con tutti gli harness: puoi salvarlo." : "Funziona con {good} harness su {total}: controlla i dettagli prima di salvarlo.", { good, total: job.total });
      }, 1500);
      S.timers.push(timer);
    } });
    if (!data.keySet) tryButton.disabled = true;
    return h("div", { class: "doc-editor stack-sm" },
      h("div", { class: "grid2" }, field("Nome", name), field("Solo se il testo contiene", keywords, "parole separate da virgole; vuoto: Jev legge ogni testo")),
      field("Cosa deve riconoscere Jev", question, "una domanda a cui si risponde sì o no"),
      field("Cosa dire all'agente quando scatta", fix),
      h("div", { class: "doc-targets" }, targets.map((item) => item.node)),
      data.keySet ? null : h("p", { class: "notice warn" }, icon("alert"), h("span", {}, "Per provare un controllo serve la chiave TypeSafe, in Impostazioni → TypeSafe.")),
      h("div", { class: "row" }, tryButton, btn("Annulla", { cls: "ghost", onclick: () => draw() }), saveButton),
      summary, results);
  };

  const draw = (editing = undefined) => {
    const builtinRow = (rule) => {
      const [label, about] = DOC_CHECKS[`${rule.on}:${rule.key}`] || [rule.key, rule.reason];
      const input = h("input", { type: "checkbox", checked: rule.enabled, onchange: async () => {
        rule.enabled = input.checked;
        if (!(await save(offList(), data.added))) { rule.enabled = !input.checked; input.checked = rule.enabled; }
      } });
      return h("div", { class: "doc-check" }, h("label", { class: "switch" }, input, h("span", { class: "rocker" }), h("span", { class: "switch-text" }, label, h("small", {}, about))), badge("doc", "", "shield"));
    };
    const ownRow = (rule) => {
      const input = h("input", { type: "checkbox", checked: rule.enabled, onchange: async () => {
        const updated = data.added.map((item) => item.key === rule.key ? { ...item, enabled: input.checked } : item);
        if (!(await save(offList(), updated))) input.checked = !input.checked;
      } });
      return h("div", { class: "doc-check own" },
        h("label", { class: "switch" }, input, h("span", { class: "rocker" }), h("span", { class: "switch-text" }, raw(rule.name), h("small", {}, raw(rule.question)), rule.keywords.length ? h("small", { class: "mono" }, raw(rule.keywords.join(", "))) : null)),
        h("div", { class: "doc-check-actions" },
          btn("", { icon: "edit", cls: "sm ghost", title: "Modifica", onclick: () => draw(rule.key) }),
          btn("", { icon: "trash", cls: "sm ghost", title: "Elimina", onclick: async () => { if (await save(offList(), data.added.filter((item) => item.key !== rule.key), "Controllo eliminato")) draw(); } })));
    };
    const groups = DOC_TARGETS.map(([target, label, about]) => h("div", { class: "doc-group" },
      h("div", { class: "doc-group-head" }, h("h3", {}, label), h("p", {}, about)),
      data.builtins.filter((rule) => rule.on === target).map(builtinRow),
      data.added.filter((rule) => rule.on.includes(target)).map(ownRow)));
    const adding = editing === null || typeof editing === "string";
    root.replaceChildren(panel({ icon: "shield", title: "Controlli di doc", hint: "Jev di TypeSafe legge quello che gli agenti scrivono alle persone e i commenti che pubblicano, e ferma quello che un controllo vieta. L'agente riceve il motivo e riscrive." },
      data.keySet ? null : h("p", { class: "notice warn" }, icon("alert"), h("span", {}, "Senza la chiave TypeSafe Jev non giudica: restano solo le regole esatte. Aggiungila in Impostazioni → TypeSafe.")),
      adding ? editor(typeof editing === "string" ? data.added.find((rule) => rule.key === editing) : null)
        : h("div", { class: "doc-add" }, btn("Aggiungi un controllo", { icon: "plus", onclick: () => draw(null) })),
      groups,
      h("p", { class: "muted" }, "Percorsi locali e righe di attribuzione nei commenti sono bloccati sempre: sono regole esatte, non controlli di Jev.")));
  };

  root.append(skeleton("rows", 4));
  api("/api/doc/rules").then((result) => { data = result; draw(); }, (error) => {
    root.replaceChildren(panel({ icon: "shield", title: "Controlli di doc" }, h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(error.message)))));
  });
  return root;
}

/* ---------- settings ---------- */

/** One setting: what it is and what it does on the left, its control on the right (under it with `stack`, and on phones). */
function setRow(label, hint, control, { stack = false, cls = "" } = {}) {
  return h("div", { class: `set-row${stack ? " stack" : ""}${cls ? ` ${cls}` : ""}` },
    h("div", { class: "set-text" }, h("b", {}, label, h("span", { class: "set-saved", "aria-live": "polite" })), hint ? h("small", {}, hint) : null),
    control ? h("div", { class: "set-control" }, control) : null);
}

/** A run of setting rows, between hairlines. */
function setRows(...rows) {
  return h("div", { class: "set-rows" }, rows);
}

/**
 * Settings save as they change, one field at a time: the row says "salvato" for a
 * moment, a refusal comes back as a toast. There is no Save button anywhere in Settings.
 */
/** How much room the artifacts may take: half the disk unless the owner sets a number. */
function artifactSpacePanel() {
  const gb = 1024 ** 3;
  const first = S.data.artifacts.space;
  const half = first.disk ? Math.floor(first.disk.total / 2) : 0;
  const box = h("div", { class: "stack-sm space-box" });
  const paint = () => {
    const space = S.data.artifacts.space;
    box.replaceChildren(
      h("div", { class: "space-summary" },
        h("div", {}, h("b", {}, raw(fmtBytes(space.used))), h("small", {}, raw(tr("occupati dagli artefatti, di {limit}", { limit: fmtBytes(space.limit) })))),
        space.disk ? h("div", {}, h("b", {}, raw(fmtBytes(space.disk.free))), h("small", {}, raw(tr("liberi sul disco, di {total}", { total: fmtBytes(space.disk.total) })))) : null),
      h("div", { class: "space-meter", role: "img", "aria-label": tr("{used} di {limit}", { used: fmtBytes(space.used), limit: fmtBytes(space.limit) }) },
        h("i", { vars: { "--fill": `${Math.min(100, Math.max(space.used ? 0.6 : 0, (space.used / Math.max(1, space.limit)) * 100)).toFixed(2)}%` } })));
  };
  paint();
  const amount = h("input", { type: "number", min: 1, step: 1, class: "mono", value: first.custom ? Math.round(first.limit / gb) : Math.max(1, Math.round(half / gb)), "aria-label": tr("Gigabyte") });
  const custom = h("div", { class: "space-custom", hidden: !first.custom }, amount, h("span", { class: "mono" }, "GB"));
  const choice = { value: first.custom ? "custom" : "half" };
  const save = async (gbValue) => {
    await saveSettings({ artifactQuotaGb: gbValue }, row);
    try { S.data.artifacts.space = (await api("/api/artifacts")).quota; } catch {}
    paint();
    const line = document.querySelector('.rail-item[data-page="spazio"] .rail-name small');
    const space = S.data.artifacts.space;
    if (line) line.textContent = tr("{used} di {limit} per gli artefatti", { used: fmtBytes(space.used), limit: fmtBytes(space.limit) });
  };
  const modes = h("div", { class: "segmented", role: "radiogroup", "aria-label": tr("Tetto") },
    [["half", half ? tr("Metà del disco · {size}", { size: fmtBytes(half) }) : tr("Metà del disco")], ["custom", tr("Un tetto mio")]].map(([key, label]) => h("button", { type: "button", role: "radio", class: key === choice.value ? "on" : "", "aria-checked": String(key === choice.value), onclick: (event) => {
      choice.value = key;
      for (const button of modes.children) { button.classList.toggle("on", button === event.currentTarget); button.setAttribute("aria-checked", String(button === event.currentTarget)); }
      custom.hidden = key !== "custom";
      if (key === "half") save(0);
      else amount.focus?.();
    } }, raw(label))));
  amount.addEventListener("change", () => { const value = Math.round(Number(amount.value)); if (value >= 1) save(value); });
  const row = setRow("Tetto per gli artefatti", "Quanto possono occupare i file caricati dagli agenti e dal pannello. Di base è metà del disco; in ogni caso un caricamento si ferma se lascerebbe meno di 5 GB liberi.", h("div", { class: "stack-sm" }, modes, custom), { stack: true });
  return h("div", { class: "stack" }, panel({ icon: "layers", title: "Spazio", hint: "Lo spazio che usano gli artefatti su questa macchina." }, box, setRows(row)));
}

/** The row's «salvato» for a moment. */
function flashSaved(row) {
  const mark = row?.querySelector(".set-saved");
  if (!mark) return;
  mark.textContent = tr("salvato");
  mark.classList.add("on");
  clearTimeout(mark.timer);
  mark.timer = setTimeout(() => { mark.classList.remove("on"); mark.textContent = ""; }, 1800);
}

async function saveSettings(changes, row = null) {
  try {
    S.data.settings = await api("/api/settings", { method: "PUT", body: changes });
  } catch (error) {
    toast(error.message, true);
    return false;
  }
  const mark = row?.querySelector(".set-saved");
  if (mark) {
    mark.textContent = tr("salvato");
    mark.classList.add("on");
    clearTimeout(mark.timer);
    mark.timer = setTimeout(() => { mark.classList.remove("on"); mark.textContent = ""; }, 1800);
  }
  return true;
}

const idList = (text) => String(text || "").split(/[\s,]+/).filter(Boolean);

/** A list of switches that saves the ids of the ones on, as a whole, at every change. */
function switchList(items, chosen, key, row) {
  const list = h("div", { class: "set-switches" }, items.map((item) => h("label", { class: "switch" },
    h("input", { type: "checkbox", value: item.id, checked: chosen.includes(item.id) }),
    h("span", { class: "rocker" }),
    h("span", { class: "switch-text" }, raw(item.name), item.sub ? h("small", { class: item.mono ? "mono" : "" }, item.sub) : null))));
  list.addEventListener("change", async () => {
    const inputs = [...list.querySelectorAll("input")];
    const ids = inputs.filter((input) => input.checked).map((input) => input.value);
    if (!(await saveSettings({ [key]: ids }, row()))) {
      await loadState();
      renderSettings();
    }
  });
  return list;
}

function discordOwnersRow() {
  const people = new Map();
  const owners = h("div");
  const select = h("select", { "aria-label": "Aggiungi un proprietario di Discord" });
  const id = h("input", { class: "mono grow", type: "text", inputmode: "numeric", pattern: "[0-9]{5,25}", required: true, autocomplete: "off", "aria-label": "ID utente Discord", placeholder: "ID utente Discord" });
  const manual = h("details", { class: "raw" }, h("summary", {}, "Aggiungi tramite ID"),
    h("form", { class: "row" }, id, btn("Aggiungi", { type: "submit", cls: "ghost" })));
  const status = h("p", { class: "muted", role: "status", hidden: true });
  const controls = h("div", { hidden: true }, h("div", { class: "stack-sm" }, owners, select, manual));
  const row = setRow("Proprietari", "Le persone selezionate possono far usare il computer agli agenti. Se l’elenco è vuoto, possono farlo tutti.", h("div", {}, status, controls), { stack: true });

  const draw = () => {
    const chosen = S.data.settings.ownerIds || [];
    owners.hidden = chosen.length === 0;
    owners.replaceChildren(chosen.length ? h("div", { class: "set-switches" }, chosen.map((personId) => {
      const toggle = switchInput("discordOwner", raw(people.get(personId) || personId), true);
      const input = toggle.querySelector("input");
      toggle.title = personId;
      input.addEventListener("change", () => save(chosen.filter((entry) => entry !== personId)));
      return toggle;
    })) : "");
    const available = [...people].filter(([personId]) => !chosen.includes(personId)).sort((a, b) => a[1].localeCompare(b[1]));
    const names = available.map(([, name]) => name);
    const duplicateNames = new Set(names.filter((name, index) => names.indexOf(name) !== index));
    select.replaceChildren(h("option", { value: "" }, "Scegli una persona…"),
      ...available.map(([personId, name]) => h("option", { value: personId }, raw(duplicateNames.has(name) ? name + " · " + personId : name))));
    select.disabled = available.length === 0;
  };
  const save = async (ids) => {
    const fields = [...controls.querySelectorAll("input, select, button")].filter((field) => !field.disabled);
    fields.forEach((field) => { field.disabled = true; });
    const saved = await saveSettings({ ownerIds: ids }, row);
    fields.forEach((field) => { field.disabled = false; });
    draw();
    return saved;
  };
  select.addEventListener("change", () => {
    if (select.value) save([...S.data.settings.ownerIds, select.value]);
  });
  manual.querySelector("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (S.data.settings.ownerIds.includes(id.value)) {
      id.value = "";
      return;
    }
    if (await save([...S.data.settings.ownerIds, id.value])) id.value = "";
  });
  let loading = false;
  row.loadPeople = async () => {
    if (loading) return;
    loading = true;
    status.hidden = false;
    status.textContent = tr("Caricamento…");
    try {
      const data = await api("/api/settings/discord/people");
      for (const person of data.people) people.set(person.id, person.name);
      status.hidden = true;
    } catch (error) {
      status.textContent = error.message;
      loading = false;
    }
    draw();
    controls.hidden = false;
  };
  return row;
}

/** A text field of ids (the owners); the page saves it when it is left. */
function idsInput(key, label) {
  return h("input", { type: "text", class: "mono", value: (S.data.settings[key] || []).join(", "), autocomplete: "off", spellcheck: "false", "aria-label": label });
}

/** Which transport a channel page is about, said the way the list says it. */
function channelState(kind) {
  const info = transportInfo(kind);
  const inUse = platformsOn().includes(kind);
  // Telegram can live on the agents' own bots alone.
  if (inUse && kind === "telegram" && info.state === "missing-token" && S.data.agents.some((agent) => agent.telegramBot?.user)) return ["on", tr("acceso · bot degli agenti")];
  if (info.state === "missing-token") return ["off", tr("senza token")];
  if (info.state === "error") return ["err", tr("errore")];
  if (inUse) return [info.state === "ready" ? "on" : "busy", tr("in uso · {state}", { state: tr(STATE_LABEL[info.state] || info.state) })];
  return ["off", tr("pronto, non in uso")];
}

/** Switches platforms on and off together: the primary stays, or passes to the first one left. */
async function savePlatforms(transports, transport, ok) {
  const primary = transports.includes(transport) ? transport : transports[0];
  if (await guard(api("/api/settings", { method: "PUT", body: { transports, transport: primary } }), ok)) {
    await loadState();
    renderSettings();
    return true;
  }
  return false;
}

/** Whether Cora is on a platform, next to the others, and whether it is the primary one. */
function platformControls(kind) {
  const on = platformsOn();
  const label = TRANSPORTS[kind].label;
  if (!on.includes(kind)) {
    const add = btn(tr("Accendi {transport}", { transport: label }), { icon: TRANSPORTS[kind].icon, cls: "primary", onclick: async () => {
      add.disabled = true;
      if (!await savePlatforms([...on, kind], S.data.transport, tr("{transport} acceso", { transport: label }))) add.disabled = false;
    } });
    return setRow("Spento", tr("Acceso resta insieme a {others}. Gli agenti ci arrivano spenti: ognuno lo accendi dalla sua pagina.", { others: on.map((item) => TRANSPORTS[item].label).join(", ") }), add);
  }
  if (on.length === 1) return setRow(tr("Cora vive su {transport}", { transport: label }), "Puoi accendere anche le altre piattaforme, insieme. Il salotto del pannello c'è sempre.");
  const primary = S.data.transport === kind;
  const off = armedButton("Spegni", "Conferma", { icon: "power", cls: "sm", onconfirm: () => savePlatforms(on.filter((item) => item !== kind), S.data.transport, tr("{transport} spento", { transport: label })) });
  const lead = primary ? null : btn("Rendi principale", { icon: "pin", cls: "sm ghost", onclick: () => savePlatforms(on, kind, tr("{transport} è la principale", { transport: label })) });
  return setRow(primary ? "Acceso · principale" : "Acceso",
    primary ? "I messaggi privati di Cora per te arrivano qui." : tr("I messaggi privati di Cora per te arrivano su {transport}.", { transport: TRANSPORTS[S.data.transport].label }),
    h("div", { class: "row" }, lead, off));
}

/** A provider's subscription accounts, as the list says them. */
function providerState(provider) {
  const records = (S.data.subscriptions || []).filter((item) => item.provider === provider);
  const ready = records.filter((item) => item.status === "ready").length;
  if (ready) return ["on", ready === 1 ? tr("1 account") : tr("{count} account", { count: ready })];
  if (records.some((item) => item.status === "connecting")) return ["busy", tr("Accesso in corso")];
  if (!S.data.providers?.[provider]) return ["off", tr("{cli} non installato", { cli: CLI_NAMES[provider] })];
  return ["off", tr("Da collegare")];
}

/** An API key, and for Ollama what else counts: a local Ollama, or this machine paired with Ollama Cloud. */
function keyState(provider) {
  if (S.data.keys?.[provider]) return provider === "deepseek" && !S.data.providers?.deepseekInstalled ? ["warn", tr("dsh non installato")] : ["on", tr("Chiave salvata")];
  if (provider === "ollama" && S.data.ollamaCloud?.signedIn) return ["on", tr("Collegato a Ollama Cloud")];
  if (provider === "ollama" && S.data.providers?.ollamaLocal) return ["on", tr("Ollama locale")];
  return ["off", tr("Da configurare")];
}

/**
 * Settings: one list of everything on the left, grouped like a desk's sections, and
 * the page of the entry in the address on the right (#/settings/<entry>). Every page
 * is panels of rows, and every change saves itself. On phones the list comes first
 * and an entry opens its page alone, with a way back.
 */
function settingsDisclosures(root, id, expanded, configured = true) {
  if (typeof MutationObserver === "undefined") return root;
  const convert = () => {
    for (const card of root.querySelectorAll("section.panel")) {
      if (card.classList.contains("settings-always-open") || card.parentElement.closest(".panel") || card.closest('[aria-busy="true"]')) continue;
      const head = card.querySelector(":scope > .panel-head");
      if (!head) continue;
      const title = head.querySelector("h2")?.textContent || "";
      const key = `${id}:${title}`;
      const summary = h("summary", { class: "panel-head" }, [...head.childNodes]);
      const body = card.querySelector(":scope > .panel-body");
      const actions = summary.querySelector(".panel-actions");
      if (actions?.querySelector("button, a, input, select")) body?.prepend(actions);
      summary.append(h("span", { class: "settings-disclosure-label" }, tr("Dettagli"), icon("next")));
      const details = h("details", { class: `${card.className} settings-disclosure`, "data-settings-disclosure": key, open: expanded.has(key) ? expanded.get(key) : card.dataset.settingsUnconfigured === "true" || !configured }, summary, body);
      details.addEventListener("toggle", () => expanded.set(key, details.open));
      card.replaceWith(details);
    }
  };
  convert();
  const observer = new MutationObserver(convert);
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-busy"] });
  return root;
}

const HARNESS_STATES = {
  current: ["Aggiornato", "on", "check"],
  outdated: ["Da aggiornare", "warn", "alert"],
  updating: ["In aggiornamento", "warn", "refresh"],
  deferred: ["Aspetta la fine dei turni", "warn", "clock"],
  failed: ["Aggiornamento non riuscito", "err", "alert"],
  self: ["Si aggiorna da solo", "on", "check"],
  missing: ["Non installato", "", "close"],
  installing: ["Installazione…", "warn", "download"],
  unknown: ["Da controllare", "", "info"],
};
const HARNESS_PHASES = {
  checking: "Controllo delle versioni",
  waiting: "In attesa della fine dei turni",
  stopping: "Fermo i turni in corso",
  installing: "Installazione in corso",
  restarting: "Riavvio dell’harness",
  verifying: "Ricontrollo della versione",
};

function refreshHarnessPane() {
  if (!S.harnessPane?.node.isConnected) return;
  S.harnessPane.draw();
  const entry = document.querySelector('.rail-item[data-page="harness"]');
  if (!entry) return;
  const [led, line] = harnessState();
  entry.querySelector(".rail-name small").textContent = line;
  entry.querySelector(".led").className = "led " + (led || "none");
}

const HARNESS_METHODS = { mise: "mise", npm: "npm", command: "aggiornamento proprio", self: "si aggiorna da solo", git: "checkout git", manual: "installato a mano" };

/** The Settings line of the Harness entry: how many are behind, or that all are current. */
function harnessState() {
  const list = (S.data.harnesses || []).filter((item) => item.state && item.state !== "missing");
  if (S.data.harnessProgress?.active) return ["warn", tr("In aggiornamento")];
  const behind = list.filter((item) => ["outdated", "failed", "deferred"].includes(item.state)).length;
  if (!list.length) return [null, tr("versioni da controllare")];
  if (behind) return ["warn", behind === 1 ? tr("1 da aggiornare") : tr("{count} da aggiornare", { count: behind })];
  if (list.some((item) => item.state === "unknown")) return [null, tr("versioni da controllare")];
  return ["on", S.data.settings.harnessAutoUpdate === false ? tr("aggiornamento automatico spento") : tr("tutti aggiornati")];
}

/**
 * The CLIs agents run on, with the version this machine has and the latest one published:
 * a harness that is behind sees fewer models. Cora brings them up to date by itself.
 */
function harnessPane() {
  const manage = S.data.access?.canManage !== false;
  const rows = h("div", { class: "harness-list" });
  const status = h("div", { class: "harness-progress", hidden: true });
  const stage = h("span", { role: "status" });
  const bar = h("progress", { "aria-label": tr("Avanzamento aggiornamento harness") });
  status.append(stage, bar);
  let submitting = false;
  const draw = () => {
    const progress = S.data.harnessProgress;
    const list = (S.data.harnesses || []).slice().sort((a, b) => Number(a.state === "missing") - Number(b.state === "missing"));
    const agentsByHarness = new Map();
    for (const agent of S.data.agents || []) {
      if (!agent.enabled) continue;
      const model = agent.model || S.data.settings.defaultModel || "";
      const provider = model.includes("/") ? model.split("/", 1)[0] : "ollama";
      if (!agentsByHarness.has(provider)) agentsByHarness.set(provider, []);
      agentsByHarness.get(provider).push(agent.name);
    }
    const active = progress?.active || submitting;
    const product = list.find((item) => item.provider === progress?.provider)?.product;
    const phase = tr(HARNESS_PHASES[progress?.phase] || "Controllo delle versioni");
    const issues = list.some((item) => ["failed", "deferred", "outdated", "unknown"].includes(item.state));
    const label = product && active ? product + " · " + phase
      : active ? phase : tr(issues ? "Controllo concluso, controlla gli stati qui sotto" : "Controllo concluso");
    status.hidden = !progress && !submitting;
    if (stage.textContent !== label) stage.textContent = label;
    bar.hidden = !active;
    bar.max = progress?.total || 1;
    bar.value = progress?.active ? progress.done : 0;
    check.disabled = !manage || Boolean(active);
    rows.replaceChildren(...list.map((item) => {
      const running = progress?.active && item.provider === progress.provider;
      const [label, cls, mark] = running
        ? [HARNESS_PHASES[progress.phase], "warn", "refresh"]
        : HARNESS_STATES[item.state] || HARNESS_STATES.unknown;
      const behind = item.latest && item.latest !== item.version && ["outdated", "failed", "deferred", "updating"].includes(item.state);
      const names = agentsByHarness.get(item.provider);
      const meta = [
        item.method ? tr(HARNESS_METHODS[item.method] || item.method) : "",
        item.updatedAt && item.previous ? tr("da {previous} il {when}", { previous: item.previous, when: fmtTime(item.updatedAt, true) }) : "",
        item.checkedAt ? tr("controllato {when}", { when: fmtTime(item.checkedAt, true) }) : "",
      ].filter(Boolean).join(" · ");
      const key = Object.keys(HARNESSES).find((name) => HARNESSES[name].providers[0] === item.provider) || item.provider;
      return h("div", { class: `harness-row${item.state === "missing" ? " off" : ""}`, "data-harness": item.provider },
        harnessMark(key),
        h("div", { class: "harness-name" },
          h("b", {}, raw(item.product || item.provider)),
          h("span", { class: "harness-version mono" }, raw(item.version || "—"), behind ? h("span", { class: "harness-next" }, raw(` → ${item.latest}`)) : null),
          h("span", { class: "harness-agents" }, names?.length
            ? [h("span", {}, tr("Agenti")), " · ", raw(names.join(", "))]
            : tr("Nessun agente attivo")),
          meta ? h("small", {}, raw(meta)) : null,
          item.state === "current" && item.verifiedVersion === item.version ? h("small", { class: "harness-verified" }, tr("Riavvio verificato")) : null,
          item.error ? h("small", { class: "harness-error" }, raw(item.error)) : null),
        item.state === "installing" ? harnessAction(key)
          : item.state === "missing" && item.installable && manage ? btn(item.error ? "Riprova" : "Installa", { icon: "download", cls: "sm", onclick: () => installHarness(item.provider) })
            : badge(tr(label), cls, mark));
    }));
  };
  const toggle = switchInput("harnessAutoUpdate", "", S.data.settings.harnessAutoUpdate !== false);
  const input = toggle.querySelector("input");
  input.disabled = !manage;
  const autoRow = setRow("Aggiornamento automatico", "Ogni 6 ore Cora porta gli harness all'ultima versione. Chi è installato in place aspetta la fine dei turni in corso; con Controlla e aggiorna i turni si fermano e ripartono sulla nuova versione.", toggle);
  input.addEventListener("change", async () => {
    input.disabled = true;
    if (!await saveSettings({ harnessAutoUpdate: input.checked }, autoRow)) input.checked = !input.checked;
    input.disabled = !manage;
  });
  const check = btn("Controlla e aggiorna", { icon: "refresh", cls: "primary sm", disabled: !manage, onclick: async () => {
    if (submitting || S.data.harnessProgress?.active) return;
    submitting = true;
    const previous = S.data.harnessProgress;
    draw();
    const accepted = await guard(api("/api/harnesses/check?background=1", { method: "POST" }));
    if (accepted?.progress && S.data?.harnessProgress === previous) S.data.harnessProgress = accepted.progress;
    submitting = false;
    refreshHarnessPane();
  } });
  const node = panel({ cls: "harness-panel", icon: "terminal", title: "Harness", hint: "I programmi che fanno lavorare gli agenti su questa macchina. Un harness indietro vede meno modelli.", actions: check },
    setRows(autoRow), status, rows);
  S.harnessPane = { node, draw };
  draw();
  return node;
}

/** Disk space and cleanup: the policy lives in Settings › Pulizia e backup, the free space and the manual operations on the Banco. */
function storagePane(view = "settings") {
  const root = h("div", { class: "stack" });
  let busy = false;
  let poll;
  const active = () => root.isConnected && !root.closest(".rail-page")?.hidden;

  async function load() {
    clearTimeout(poll);
    if (busy) return;
    try { draw(await api("/api/storage")); }
    catch (error) { root.replaceChildren(h("p", { class: "notice warn" }, error.message), btn("Riprova", { onclick: load })); }
  }

  async function send(path, method, body) {
    if (busy) return;
    busy = true;
    clearTimeout(poll);
    root.inert = true;
    try { draw(await api(path, { method, body })); }
    catch (error) { toast(error.message, true); }
    finally { busy = false; root.inert = false; await load(); }
  }

  function policyPanel({ settings, timezone }) {
    const save = (key, value) => send("/api/storage", "PUT", { [key]: value });
    const toggle = (key, label, hint) => {
      const input = h("input", { type: "checkbox", role: "switch", "aria-label": label, checked: settings[key], onchange: () => save(key, input.checked) });
      return setRow(label, hint, h("label", { class: "switch" }, input, h("span", { class: "rocker" })));
    };
    const number = (key, label, min, max) => {
      const input = h("input", { type: "number", min, max, step: 1, required: true, value: String(settings[key]), "aria-label": label, onchange: () => input.reportValidity() && save(key, input.valueAsNumber) });
      return input;
    };
    const time = h("input", { type: "time", required: true, value: settings.time, "aria-label": "Ora della pulizia", onchange: () => time.reportValidity() && save("time", time.value) });
    const allTurns = h("input", { type: "checkbox", role: "switch", "aria-label": "Conserva tutti i turni", checked: settings.turns === 0, onchange: () => save("turns", allTurns.checked ? 0 : 300) });
    const turns = h("input", { type: "number", min: 50, max: 100000, step: 1, required: true, value: String(settings.turns || 300), "aria-label": "Turni per agente", onchange: () => turns.reportValidity() && save("turns", turns.valueAsNumber) });
    const workOn = h("input", { type: "checkbox", role: "switch", "aria-label": "Svuota le cartelle di lavoro ferme", checked: settings.workDays !== 0, onchange: () => save("workDays", workOn.checked ? 14 : 0) });
    return panel({ title: "Pulizia e backup", icon: "layers", hint: "Scegli quando intervenire e quali dati conservare. Lo spazio libero e le operazioni manuali sono sul Banco." }, setRows(
      setRow("Conserva tutti i turni", "Tieni lo storico completo dei turni degli agenti, con passi e strumenti. Il database cresce nel tempo.", h("label", { class: "switch" }, allTurns, h("span", { class: "rocker" }))),
      settings.turns !== 0 && setRow("Turni per agente", "Da 50 a 100000. Oltre questo numero Cora cancella i turni più vecchi di ogni agente.", turns),
      toggle("desktopCache", "Pulizia nei desktop", "Ogni desktop fa ogni giorno la sua pulizia: cache inutilizzate, node_modules dei progetti fermi da sette giorni (si reinstallano con npm ci) e, se acceso qui sotto, le cartelle di lavoro ferme."),
      settings.desktopCache && setRow("Cache ferme da", "Giorni, da 1 a 365. Le voci di ~/.cache che nessuno cambia da tanto si scaricano di nuovo quando servono. Restano i profili dei browser, con i loro accessi, e l'ultima versione di ogni browser di Playwright.", number("cacheDays", "Giorni delle cache", 1, 365)),
      settings.desktopCache && setRow("Svuota le cartelle di lavoro ferme", "Toglie da ~/work ogni cartella e file in cui non cambia niente da tanto. Restano le cartelle citate da routine e promemoria dell'agente, quelle in uso, quelle con un file .cora-keep e ogni repository con modifiche o commit non ancora su GitHub.", h("label", { class: "switch" }, workOn, h("span", { class: "rocker" }))),
      settings.desktopCache && settings.workDays !== 0 && setRow("Cartelle di lavoro ferme da", "Giorni, da 7 a 365.", number("workDays", "Giorni delle cartelle di lavoro", 7, 365)),
      toggle("automatic", "Pulizia automatica", "Esegui le operazioni selezionate a orari programmati. Ogni notte Cora condivide anche i blocchi identici degli eseguibili Grok."),
      setRow("Ora della pulizia", timezone, time),
      toggle("backups", "Ruota i backup", "Conserva le copie notturne verificate. Le copie di rilascio sono escluse."),
      setRow("Copie per tipo", "Da 1 a 90 per database e Brain. Se la verifica fallisce, Cora conserva tutto.", number("keep", "Copie per tipo", 1, 90)),
      toggle("leftovers", "Backup di rilascio e cartelle temporanee", "Elimina ogni notte i backup fatti prima dei rilasci oltre i limiti qui sotto e le cartelle lasciate dai turni dei CLI interrotti. Le copie notturne restano."),
      setRow("Copie di rilascio da tenere", "Da 1 a 90. Le copie del database fatte prima dei rilasci oltre le più recenti vanno via, qualunque età abbiano.", number("releaseKeep", "Copie di rilascio da tenere", 1, 90)),
      setRow("Giorni dei backup di rilascio", "Da 1 a 90. Vale per tutto quello che resta di un rilascio, archivi del codice compresi.", number("releaseDays", "Giorni dei backup di rilascio", 1, 90)),
      toggle("monitor", "Misura lo spazio ogni ora", "Usa il minuto scelto sopra per misurare host e desktop degli agenti."),
      setRow("Giorni di storico", "Conserva una misura dello spazio per ora.", number("sampleDays", "Giorni di storico", 1, 90))));
  }

  function task({ last, running, hours }, action, label) {
    const report = last[action], r = report?.result;
    const run = preview => {
      if (action === "backups" && !preview && !window.confirm(tr("Eliminare le copie notturne oltre la conservazione scelta, dopo la verifica?"))) return;
      return send("/api/storage/run", "POST", { action, preview });
    };
    const actions = h("div", { class: "actions" },
      action !== "monitor" && btn("Anteprima", { cls: "ghost", disabled: !!running, onclick: () => run(true) }),
      btn(action === "monitor" ? "Misura ora" : "Esegui ora", { disabled: !!running, onclick: () => run(false) }));
    const info = [];
    if (running?.action === action) info.push(h("p", { role: "status" }, "In corso…"));
    if (report) {
      info.push(h("small", { class: "muted" }, raw(new Date(report.at).toLocaleString()), " · ", report.preview ? "Anteprima" : "Esecuzione"));
      if (report.error) info.push(h("p", { class: "notice warn" }, raw(report.error)));
      else if (action === "backups") info.push(tr("{count} copie verificate · {expired} oltre il limite · {size}", { count: r.validated, expired: r.expired, size: fmtBytes(r.bytes) }));
      else if (action === "leftovers") info.push(tr("{backups} backup di rilascio · {runs} cartelle temporanee · {size}", { backups: r.backups.entries, runs: r.runs.entries, size: fmtBytes(r.backups.bytes + r.runs.bytes) }));
      else if (action === "grok") info.push(r.supported ? tr("{count} copie identiche", { count: r.copies }) : tr("Deduplicazione disponibile sui volumi Btrfs con eseguibili Grok."));
      else {
        info.push(tr("{size} disponibili · {count} desktop misurati", { size: fmtBytes(r.available), count: Object.keys(r.scopes).length - 1 }));
        if (r.warning) info.push(h("p", { class: "notice warn" }, raw(r.warning)));
        const labels = { logs: "Log", backups: "Backup", cache: "Cache", work: "Directory di lavoro", traces: "Tracce", other: "Altro" };
        for (const change of r.growth) info.push(h("small", {}, raw(change.scope + " · " + tr(labels[change.category]) + " +" + fmtBytes(change.delta))));
        const breakdown = h("div", { class: "stack-sm" });
        const show = sample => breakdown.replaceChildren(
          ...Object.entries(sample.scopes).map(([name, stats]) => h("div", { class: "stack-sm" }, h("b", {}, raw(name)),
            h("small", {}, raw(Object.entries(stats.bytes).map(([key, value]) => tr(labels[key]) + " " + fmtBytes(value)).join(" · "))),
            stats.unreadable_count ? h("small", {}, tr("{count} directory inaccessibili", { count: stats.unreadable_count })) : null)),
          ...sample.unavailable.map(name => h("p", {}, raw(name), " · ", "Non disponibile")));
        show(r);
        const history = h("select", { "aria-label": "Ora della misura" }, [...hours].reverse().map(hour =>
          h("option", { value: hour }, raw(new Date(hour + ":00:00Z").toLocaleString()))));
        history.addEventListener("change", async () => {
          history.disabled = true;
          try { show(await api("/api/storage/sample?hour=" + encodeURIComponent(history.value))); }
          catch (error) { breakdown.replaceChildren(h("p", { class: "notice warn" }, raw(error.message))); }
          finally { history.disabled = false; }
        });
        info.push(h("details", {}, h("summary", {}, "Dettaglio per host e desktop"), hours.length > 1 && history, breakdown));
      }
    }
    return setRow(label, "", h("div", { class: "stack-sm" }, actions, ...info), { stack: true });
  }

  // The Banco shows what is left on the disk first; when it runs low it says so and points at the cleanup right below.
  function deskPanel(status) {
    const { disk, settings, timezone } = status;
    const ratio = disk?.total ? disk.free / disk.total : null;
    const level = ratio === null ? "" : ratio < 0.1 ? "critical" : ratio < 0.2 ? "low" : "";
    const meter = disk?.total ? h("progress", { class: "disk-meter", max: disk.total, value: disk.total - disk.free, "aria-label": tr("Spazio occupato sul disco") }) : null;
    const schedule = settings.automatic
      ? tr("Pulizia automatica ogni notte alle {time} ({timezone}).", { time: settings.time, timezone })
      : tr("Pulizia automatica spenta.");
    const gauge = h("div", { class: `disk-gauge${level ? " " + level : ""}` },
      disk ? h("p", { class: "disk-free" }, h("b", {}, raw(fmtBytes(disk.free))), h("span", {}, raw(tr("liberi di {total}", { total: fmtBytes(disk.total) })))) : h("p", { class: "muted" }, "Spazio sul disco non disponibile."),
      meter,
      level ? h("p", { class: "notice warn", role: "status" }, level === "critical" ? "Il disco è quasi pieno. Avvia la pulizia qui sotto: prima l'anteprima, poi Esegui ora." : "Lo spazio sta finendo. Puoi liberarne subito con la pulizia qui sotto.") : null,
      h("small", { class: "muted" }, raw(schedule), " ", h("a", { href: "#/settings/pulizia" }, "Cambia le regole")));
    return panel({ title: "Spazio sul disco", icon: "layers", hint: "Quanto resta sulla macchina di Cora e cosa si può liberare adesso.", cls: "disk-panel" },
      gauge,
      setRows(task(status, "leftovers", "Backup di rilascio e cartelle temporanee"), task(status, "backups", "Backup notturni"), task(status, "grok", "Eseguibili Grok"), task(status, "monitor", "Spazio disco")));
  }

  function draw(status) {
    root.replaceChildren(view === "banco" ? deskPanel(status) : policyPanel(status));
    if (status.running) poll = setTimeout(() => { if (active()) load(); }, 1000);
  }
  root.load = load;
  return root;
}

function sharedMeetSettings() {
  const body = h("div", { class: "stack" });
  const status = h("p", { role: "status", class: "muted", "aria-live": "polite" });
  const pane = panel({ icon: "mic", title: "Google Meet" }, body, status);
  const endpoint = "/api/settings/google-meet";
  let rollCall = 0;

  // Each agent with Meet switched on is read again from the server, one after the other, and its row says what was found.
  function roster(seated, others, account) {
    const progress = h("p", { class: "meet-roll-status", role: "status", "aria-live": "polite" });
    const rows = seated.map((item) => {
      const agent = S.data.agents.find((entry) => entry.id === item.id) || item;
      const led = h("span", { class: "led", "aria-hidden": "true" });
      const state = h("small", {}, "In attesa del controllo");
      const row = h("li", { class: "meet-roll-row" }, led, avatar(agent, "sm"),
        h("div", { class: "meet-roll-who" }, h("a", { href: `#/agent/${item.id}/impostazioni/meet` }, raw(item.name)), state),
        item.alias ? codeLine(item.alias) : h("small", { class: "meet-roll-missing muted" }, "Collega l’account per vedere il suo indirizzo."));
      return { item, row, led, state };
    });
    const again = btn("Ricontrolla", { cls: "sm ghost", icon: "refresh", onclick: () => void run() });
    async function run() {
      const token = ++rollCall;
      again.disabled = true;
      let ready = 0;
      for (const entry of rows) { entry.led.className = "led"; entry.state.textContent = tr("In attesa del controllo"); }
      for (const [index, entry] of rows.entries()) {
        if (token !== rollCall) return;
        entry.row.classList.add("checking");
        entry.led.className = "led warn";
        entry.state.textContent = tr("Controllo in corso…");
        progress.textContent = tr("Controllo {name}: {n} di {total}", { name: entry.item.name, n: index + 1, total: rows.length });
        try {
          // Each row stays lit long enough for the eye to follow the roll call.
          const [view] = await Promise.all([api(`/api/agents/${entry.item.id}/meet`), new Promise((done) => setTimeout(done, 450))]);
          const [cls, text] = !view.onAir ? ["err", "Agente spento: accendilo per portarlo in riunione."]
            : !view.desktop ? ["err", "Computer spento: accendi «Usa il suo computer» nel Cervello."]
            : !view.account ? ["warn", "Manca l’account condiviso."]
            : view.active ? ["on", "In riunione adesso."] : ["on", "Pronto per le riunioni."];
          if (token !== rollCall) return;
          entry.led.className = `led ${cls}`;
          entry.state.textContent = tr(text);
          if (cls === "on") ready++;
        } catch (error) {
          if (token !== rollCall) return;
          entry.led.className = "led err";
          entry.state.textContent = error.message;
        }
        entry.row.classList.remove("checking");
      }
      progress.textContent = tr("Controllo finito: {ready} di {total} pronti.", { ready, total: rows.length });
      again.disabled = false;
    }
    const pageHint = "Si attiva dalla pagina dell’agente, in Impostazioni → Google Meet.";
    const box = h("section", { class: "meet-roll-box", "aria-label": tr("Agenti con Google Meet") },
      h("div", { class: "meet-roll-head" }, h("b", {}, "Agenti con Google Meet"), rows.length ? again : null),
      rows.length ? [progress, h("ul", { class: "meet-roll" }, rows.map((entry) => entry.row))]
        : h("p", { class: "muted" }, "Nessun agente ha ancora Google Meet attivo. ", pageHint),
      rows.length && others.length ? h("p", { class: "muted small" }, "Senza Google Meet: ",
        others.flatMap((item, index) => [index ? ", " : "", h("a", { href: `#/agent/${item.id}/impostazioni/meet` }, raw(item.name))]), ". ", pageHint) : null);
    if (rows.length) queueMicrotask(() => void run());
    return box;
  }

  // Invitations: whether the shared calendar is read, where their transcripts go, the last check and what it found.
  function calendarRows(calendar, reconnect) {
    if (!calendar?.on) {
      return setRows(setRow("Ingresso da invito", "Spento: l’account è collegato senza il calendario. Ricollegalo e consenti a Google la lettura degli eventi: l’agente invitato entrerà da solo.",
        btn("Ricollega con il calendario", { cls: "sm primary", onclick: reconnect })));
    }
    const checked = calendar.error ? h("small", { class: "meet-cal-error" }, calendar.error)
      : h("small", {}, calendar.checkedAt ? tr("Ultimo controllo alle {time}.", { time: fmtTime(calendar.checkedAt) }) : tr("Primo controllo entro un minuto."));
    const auto = setRow("Ingresso da invito", "Attivo: Cora legge il calendario ogni minuto. Quando un evento con link Meet invita l’indirizzo di un agente, l’agente entra da solo all’ora d’inizio.", h("span", { class: `meet-cal-state ${calendar.error ? "err" : "on"}` }, h("span", { class: "led", "aria-hidden": "true" }), tr(calendar.error ? "Errore" : "Attivo")));
    auto.querySelector(".set-text").append(checked);
    const folderRow = calendar.folders.length
      ? setRow("Trascrizioni degli inviti", "La cartella in cui l’agente salva la trascrizione delle riunioni a cui entra da invito.", h("select", { "aria-label": tr("Trascrizioni degli inviti"), onchange: async (event) => {
        try { await api(endpoint, { method: "PUT", body: { folder: event.target.value } }); flashSaved(folderRow); } catch (error) { toast(error.message, true); }
      } }, calendar.folders.map((item) => h("option", { value: item.path, selected: item.path === calendar.folder }, raw(item.path)))))
      : setRow("Trascrizioni degli inviti", "Nessuna cartella meetings/: creane una in Artefatti, per esempio meetings/team, altrimenti l’agente non entra.", btn("Apri Artefatti", { cls: "sm", href: "#/artefatti" }));
    const rows = setRows(auto, folderRow);
    if (calendar.invitations.length) {
      rows.append(h("div", { class: "meet-cal-list" }, h("b", {}, "Inviti trovati"),
        h("ul", {}, calendar.invitations.map((item) => h("li", {},
          h("span", { class: "meet-cal-when" }, fmtTime(item.start, true)),
          h("span", {}, h("b", {}, raw(item.agent)), " · ", raw(item.title || item.link)),
          item.by ? h("small", {}, tr("da {name}", { name: item.by })) : null)))));
    }
    return rows;
  }

  function howTo(account, calendar) {
    return h("section", { class: "meet-howto", "aria-label": tr("Come invitare un agente") },
      h("b", {}, "Come invitare un agente"),
      h("ol", {},
        calendar?.on ? h("li", {}, tr("Una volta sola: nel Google Calendar di {email}, in Impostazioni → Generali → Impostazioni evento, metti «Aggiungi inviti al mio calendario» su «Da tutti». Altrimenti gli inviti di chi Google non conosce restano nella posta.", { email: account.email })) : null,
        h("li", {}, tr("Copia il suo indirizzo e aggiungilo agli invitati dell’evento in Google Calendar insieme a {email}: Google mette l’evento nel calendario condiviso solo se tra gli invitati c’è anche {email}.", { email: account.email })),
        h("li", {}, calendar?.on ? "All’ora d’inizio l’agente entra da solo e ti scrive nella sua chat. Puoi sempre mandarlo anche a mano: link di Meet in chat, oppure «Entra in riunione» nella sua pagina Google Meet."
          : "Quando la riunione comincia, manda all’agente in chat il link di Meet e chiedigli di entrare, oppure usa «Entra in riunione» nella sua pagina Google Meet."),
        h("li", {}, tr("In riunione compare con il nome dell’account condiviso ({name}). Se la riunione non ammette chi arriva da fuori, fallo entrare dalla sala d’attesa.", { name: account.name || account.email }))));
  }

  function browserCheck() {
    const note = h("small", {}, "Verifica la sessione Google usata da tutti gli agenti.");
    const check = btn("Verifica browser Meet", { cls: "sm", onclick: async () => {
      check.disabled = true;
      const started = Date.now();
      const tick = () => { note.textContent = tr("Avvio il browser condiviso e controllo l’account Google… {s} s", { s: Math.round((Date.now() - started) / 1000) }); };
      tick();
      const timer = setInterval(tick, 1000);
      try {
        const result = await api(endpoint + "/browser", { method: "POST" });
        note.textContent = tr(result.ready ? "Il browser usa l’account condiviso." : "Il browser non ha ancora la sessione Google: accedi una volta con l’account condiviso.");
        status.replaceChildren(result.ready ? "" : btn("Accedi nel browser condiviso", { href: result.viewer, target: "_blank", cls: "primary" }));
      } catch (error) { note.textContent = error.message; }
      finally { clearInterval(timer); check.disabled = false; }
    } });
    const row = setRow("Browser delle riunioni", null, check);
    row.querySelector(".set-text").append(note);
    return setRows(row);
  }

  async function request(method = "GET") {
    body.inert = true;
    status.textContent = tr("Caricamento…");
    try {
      const data = await api(endpoint, { method });
      if (method === "POST") { location.assign(data.url); return; }
      const account = data.account;
      const actions = h("div", { class: "actions" },
        btn(account ? "Cambia account Google" : "Collega account Google", { cls: "sm primary", onclick: () => request("POST") }));
      if (account) actions.append(btn("Scollega account", { cls: "sm ghost", onclick: () => request("DELETE") }));
      const agents = data.agents || [];
      body.replaceChildren(setRows(setRow("Account condiviso", account ? raw([account.name, account.email].filter(Boolean).join(" · ")) : "Scegli il Gmail da usare per le riunioni.", actions)));
      if (account) body.append(calendarRows(data.calendar, () => request("POST")), browserCheck());
      body.append(roster(agents.filter((item) => item.enabled), agents.filter((item) => !item.enabled), account));
      if (account) body.append(howTo(account, data.calendar));
      status.textContent = "";
    } catch (error) { status.replaceChildren(error.message, " ", btn("Riprova", { onclick: () => request() })); }
    finally { body.inert = false; }
  }
  pane.load = () => request();
  return pane;
}

function serverUpdatesPane() {
  const pane = h("div", { class: "stack" }, skeleton("rows", 3));
  const path = "/api/server-updates";
  const modes = { manual: "Manuale", notify: "Avvisami", automatic: "Automatico" };
  let data;
  let timeout;
  let busy = false;
  let awaitingRestart = false;
  let observed = "";
  const notice = h("p", { class: "notice server-update-status", role: "status", hidden: true });

  const message = (text, warn = false) => {
    notice.hidden = !text;
    notice.classList.toggle("warn", warn);
    notice.replaceChildren(icon(warn ? "alert" : "clock"), h("span", {}, text));
  };
  const display = (next) => {
    const changed = data && (next.current.build !== data.current.build || next.current.commit !== data.current.commit);
    data = next;
    if (awaitingRestart && changed) {
      location.reload();
      return;
    }
    const fingerprint = JSON.stringify([data, busy]);
    if (observed === fingerprint) return;
    observed = fingerprint;
    draw();
  };
  const poll = async () => {
    clearTimeout(timeout);
    if (!pane.isConnected) return;
    try {
      display(await api(path));
    } catch (error) {
      if (!data?.pending && !awaitingRestart) {
        message(raw(error.message), true);
        if (!data) pane.replaceChildren(panel({ icon: "download", title: "Aggiornamenti" }, notice));
      }
    } finally {
      if (pane.isConnected && !pane.closest("[hidden]")) timeout = setTimeout(poll, data?.pending || awaitingRestart ? 2000 : 15000);
    }
  };
  const submit = async (method, body) => {
    if (busy) return;
    busy = true;
    draw();
    try {
      display(await api(path, { method, body }));
      if (body.action === "install") awaitingRestart = true;
    } catch (error) {
      busy = false;
      draw();
      message(raw(error.message), true);
    } finally {
      busy = false;
      draw();
      clearTimeout(timeout);
      timeout = setTimeout(poll, 1800);
    }
  };
  function draw() {
    if (!data) return;
    const { current, latest, enabled, mode, pending, result, checkFailed } = data;
    const hint = {
      manual: "Verifichi e installi quando vuoi.",
      notify: "Cora ti avvisa qui. L’installazione parte quando premi Aggiorna ora.",
      automatic: "Cora installa gli aggiornamenti tra le 03:00 e le 04:00 ({timezone}).",
    };
    const modeControl = !mode ? null : h("select", { "aria-label": tr("Modalità di aggiornamento"), disabled: busy || Boolean(pending), onchange: (event) => submit("PUT", { mode: event.target.value }) },
      Object.entries(modes).map(([key, label]) => h("option", { value: key, selected: key === mode }, label)));
    const check = btn("Verifica aggiornamenti", { cls: "sm ghost", disabled: !enabled || busy || Boolean(pending), onclick: () => submit("POST", { action: "check" }) });
    const install = data.available && latest ? btn("Aggiorna ora", {
      icon: "download", cls: "sm primary", disabled: !enabled || busy || Boolean(pending),
      onclick: () => submit("POST", { action: "install", version: latest.version, commit: latest.commit }),
    }) : null;
    const outcome = result && {
      installed: tr("Installata la versione {version}.", { version: result.version }),
      "rolled-back": tr("La versione {version} non si è avviata. Ripristinata la {restored}.", { version: result.version, restored: result.restored }),
      failed: tr("Installazione della versione {version} non riuscita.", { version: result.version }),
      "release-changed": tr("La release è cambiata. Controlla la nuova versione prima di installarla."),
    }[result.outcome];

    if (pending === "install") message(tr("Aggiornamento in corso. Cora si riavvia durante l’installazione."));
    else if (pending === "check") message(tr("Verifica degli aggiornamenti in corso…"));
    else if (outcome) message(outcome, result.outcome !== "installed");
    else if (checkFailed) message(tr("Cora non riesce a leggere le release. Riprova con Verifica aggiornamenti."), true);
    else message("");
    if (!pending) awaitingRestart = false;

    const release = latest
      ? h("div", { class: "stack" },
        setRow(data.available ? "Aggiornamento disponibile" : "Ultima release", raw("v" + latest.version), install),
        h("details", { class: "server-release-notes", open: Boolean(pane.querySelector(".server-release-notes")?.open) },
          h("summary", {}, "Note di rilascio"),
          h("div", { class: "md" }, markdown(latest.notes || "")),
          h("a", { href: latest.url, target: "_blank", rel: "noopener noreferrer" }, "Apri la release su GitHub")))
      : setRow(data.checkedAt && !checkFailed ? "Nessun aggiornamento disponibile" : "Verifica delle release", null, null);
    pane.replaceChildren(
      panel({ icon: "monitor", title: "Versione server" },
        setRows(setRow("Versione in uso", null, h("strong", {}, raw("v" + current.version))),
          setRow("Build del pannello", null, h("code", {}, raw(current.build))),
          setRow("Commit", null, current.commit ? h("code", { title: current.commit }, raw(current.commit.slice(0, 12))) : h("span", {}, "Commit non registrato")))),
      panel({ icon: "download", title: "Aggiornamenti", actions: enabled ? check : null },
        setRows(mode ? setRow("Modalità di aggiornamento", tr(hint[mode], { timezone: data.timezone || "" }), modeControl) : null,
          !enabled ? setRow("Aggiornamenti dal pannello", "L’installazione degli aggiornamenti si gestisce da questo host.", null) : null,
          release),
        notice));
  }
  pane.load = poll;
  return pane;
}

function renderSettings() {
  if (route()[1] === "permessi") { location.hash = "#/agenti"; return; }
  const settings = S.data.settings;
  const manage = S.data.access?.canManage !== false;
  let current = "";
  // The list is drawn as soon as a page asks (an account list redraws it while it is built), so it starts empty.
  let entries = [];
  const fallback = () => S.data.transport || "discord";
  // The box keeps its margin while the list scrolls inside it.
  const list = h("div", { class: "rail-list" });
  const nav = h("nav", { class: "rail-nav", "aria-label": tr("Impostazioni") }, list);
  const expanded = new Map([...document.querySelectorAll("[data-settings-disclosure]")].map((card) => [card.dataset.settingsDisclosure, card.open]));
  const pages = new Map();
  const back = () => btn("Impostazioni", { icon: "back", cls: "sm ghost rail-back", onclick: () => show("") });
  const page = (id, ...content) => {
    const root = h("div", { class: "stack" }, back(), content);
    const unchanged = ["regia", "modelli", "harness", "connettori", "google-meet", "mcp", "app", "email", "server", "spazio", "cifratura", "accesso", "ssh", "controlli", "preferenze", "aspetto", "pulizia", "aggiornamenti", ...ACCOUNT_HARNESSES].includes(id);
    const configured = ["discord", "telegram", "slack"].includes(id) ? transportInfo(id).state !== "missing-token" || S.data.agents.some((agent) => id === "discord" ? agent.bot?.user : id === "telegram" ? agent.telegramBot?.user : agent.slackBot?.user)
      : true;
    pages.set(id, unchanged ? root : settingsDisclosures(root, id, expanded, configured));
  };

  const sharedMeet = sharedMeetSettings();
  page("google-meet", sharedMeet);
  page("email", emailChannelPane());
  page("connettori", connectorsPane());
  page("mcp", panelMcpPane());
  page("app", macAppPane());

  /* ---------- Canali ---------- */
  const listenRow = (kind) => platformControls(kind);
  const ownersRow = (key, hint) => {
    const input = idsInput(key, tr("Proprietari"));
    const row = setRow("Proprietari", hint, input, { stack: true });
    input.addEventListener("change", async () => {
      if (await saveSettings({ [key]: idList(input.value) }, row)) input.value = S.data.settings[key].join(", ");
    });
    return row;
  };
  const channelBadge = (kind) => {
    const [led, line] = channelState(kind);
    return badge(raw(line), led === "on" ? "on" : led === "err" ? "err" : led === "busy" ? "warn" : "", led === "on" ? "radio" : led === "err" ? "alert" : TRANSPORTS[kind].icon);
  };

  const discord = S.data.discord || { state: "missing-token" };
  const guilds = S.data.guilds || [];
  const listening = S.data.agents.find((agent) => agent.bot?.user && agent.bot.user.id === discord.user?.id);
  let guildRow;
  const discordOwners = manage ? discordOwnersRow() : null;
  page("discord",
    panel({ icon: "hash", title: "Discord", hint: "Un bot ascolta i server accesi; ogni agente scrive col suo.", actions: channelBadge("discord") },
      setRows(listenRow("discord"),
        discord.user
          ? setRow("Bot che ascolta", h("span", {}, h("b", {}, raw(discord.user.username)), listening ? tr(" (il bot dell'agente)") : "", raw(` · ${tr(STATE_LABEL[discord.state] || discord.state)}`)))
          : discord.state === "missing-token"
            ? setRow("Bot che ascolta", "Nessun bot ascolta. Cora usa il bot di un agente che può leggere i messaggi:",
              steps(h("span", {}, "apri ", h("a", { href: "https://discord.com/developers/applications", target: "_blank", rel: "noopener" }, "discord.com/developers"), " e scegli l'app di un agente (es. Primo);"), "sezione Bot → Privileged Gateway Intents → accendi «Message Content Intent» → Save;", "entro un minuto Cora lo usa per ascoltare."), { stack: true })
            : setRow("Bot che ascolta", h("span", {}, tr("Stato: {state}", { state: tr(STATE_LABEL[discord.state] || discord.state) }), discord.error ? raw(` (${discord.error})`) : "")))),
    panel({ icon: "radio", title: "Ascolto", cls: "settings-always-open", hint: "I server accesi, e chi può far usare il computer agli agenti." },
      setRows(
        guildRow = setRow("Server", guilds.length ? "Gli altri server vengono ignorati." : "Discord non è collegato adesso: i server compaiono quando lo è.",
          guilds.length ? switchList(guilds.map((guild) => ({ id: guild.id, name: guild.name, sub: guild.id, mono: true })), settings.guildIds, "guildIds", () => guildRow) : null, { stack: true }),
        discordOwners)));

  const telegram = S.data.telegram;
  let chatRow;
  page("telegram",
    panel({ icon: "send", title: "Telegram", hint: "Un bot principale ascolta le chat accese; ogni agente può avere anche un bot suo.", actions: channelBadge("telegram") },
      setRows(listenRow("telegram"),
        setRow("Bot",
          telegram.user ? h("span", {}, h("b", {}, raw(`@${telegram.user.username}`)), raw(` · ${tr(STATE_LABEL[telegram.state] || telegram.state)}${telegram.error ? ` (${telegram.error})` : ""}`))
            : telegram.state === "idle" || telegram.state === "stopped" ? "Il token c'è: il bot si collega quando accendi Telegram."
              : telegram.state === "error" ? tr("Il token non funziona: {error}.", { error: telegram.error })
                : S.data.agents.some((agent) => agent.telegramBot?.user) ? "Facoltativo: senza, ascoltano i bot degli agenti, nelle loro chat private e nei gruppi in cui sono." : "Serve un bot che ascolti.",
          h("div", { class: "stack-sm" },
            telegram.user || telegram.state === "idle" || telegram.state === "stopped" ? null : steps(
              h("span", {}, "apri ", h("a", { href: "https://t.me/BotFather", target: "_blank", rel: "noopener" }, "@BotFather"), " e scrivi /newbot (es. «Cora»);"),
              "sempre in BotFather: /setprivacy → il bot → Disable, così sente tutto il gruppo;",
              "incolla qui il token: lo controllo e lo salvo in hush;",
              "aggiungi il bot al gruppo e accendi la chat qui sotto."),
            tokenForm({ placeholder: telegram.user ? "Nuovo token (solo per cambiarlo)" : "Token di BotFather (123456:ABC…)", path: "/api/telegram/token", ok: "Bot Telegram collegato" })), { stack: true }))),
    panel({ icon: "radio", title: "Ascolto", cls: "settings-always-open", hint: "Le chat accese, e chi può far usare il computer agli agenti." },
      setRows(
        chatRow = setRow("Chat", telegram.chats.length ? "Le chat spente vengono ignorate." : "Aggiungi il bot a un gruppo (o scrivigli in privato): la chat compare qui e la accendi.",
          telegram.chats.length ? switchList(telegram.chats.map((chat) => ({ id: chat.id, name: chat.title, sub: `${tr(chat.type === "private" ? "chat privata" : chat.type === "channel" ? "canale" : "gruppo")}${chat.member === false ? tr(" · il bot non c'è più") : ""}` })), settings.telegramChatIds, "telegramChatIds", () => chatRow) : null, { stack: true }),
        ownersRow("telegramOwnerIds", "ID utente Telegram. Se è vuoto diventa proprietario chi ha creato il gruppo, o chi scrive al bot in privato."))));

  const slack = S.data.slack || { state: "missing-token", channels: [], error: "" };
  const refreshChannels = btn("Aggiorna canali", { icon: "refresh", cls: "sm ghost", onclick: async () => {
    refreshChannels.disabled = true;
    const fresh = await guard(api("/api/slack/channels"), "Canali aggiornati");
    refreshChannels.disabled = false;
    if (!fresh) return;
    if (S.data?.slack) S.data.slack.channels = fresh;
    await loadState();
    renderSettings();
  } });
  let slackRow;
  page("slack",
    panel({ icon: "slack", title: "Slack", hint: "Un'app per ogni agente, così è un utente vero: la menzioni e le scrivi in privato.", actions: channelBadge("slack") },
      setRows(listenRow("slack"),
        setRow("App principale",
          slack.user ? h("span", {}, h("b", {}, raw(`@${slack.user.username}`)), raw(`${slack.team ? ` · ${slack.team.name}` : ""} · ${tr(STATE_LABEL[slack.state] || slack.state)}${slack.error ? ` (${slack.error})` : ""}`))
            : slack.state === "idle" || slack.state === "stopped" ? "I token ci sono: l'app si collega quando accendi Slack."
              : slack.state === "error" ? tr("I token non funzionano: {error}.", { error: slack.error }) : "Serve l'app principale: tiene l'elenco dei canali e scrive gli avvisi.",
          h("div", { class: "stack-sm" },
            slack.user || slack.state === "idle" || slack.state === "stopped" ? null : steps(
              h("span", {}, "apri ", h("a", { href: "https://api.slack.com/apps?new_app=1", target: "_blank", rel: "noopener" }, "api.slack.com/apps"), " → From a manifest, e scegli il workspace;"),
              h("span", {}, "Install to Workspace, poi copia il ", h("b", {}, "Bot User OAuth Token"), " (xoxb-);"),
              h("span", {}, "in Basic Information → App-Level Tokens crea un token con ", h("code", {}, "connections:write"), " e copia l'xapp-;"),
              "incolla qui i due token: li controllo e li salvo in hush."),
            slackTokenForm({ path: "/api/slack/token", ok: "App Slack collegata" })), { stack: true }))),
    panel({ icon: "radio", title: "Ascolto", cls: "settings-always-open", hint: "I canali accesi, e chi può far usare il computer agli agenti.", actions: refreshChannels },
      setRows(
        slackRow = setRow("Canali", slack.channels?.length ? "Un canale in cui entra un'app parte acceso; resta spento solo quello che spegni." : "Invita un'app in un canale: compare qui, già acceso.",
          slack.channels?.length ? switchList(slack.channels.map((channel) => ({ id: channel.id, name: `#${channel.name}`, sub: tr(channel.private ? "canale privato" : "canale pubblico") })), settings.slackChannelIds, "slackChannelIds", () => slackRow) : null, { stack: true }),
        ownersRow("slackOwnerIds", "ID utente Slack. Se è vuoto diventa proprietario chi possiede il workspace, appena scrive."))),
    panel({ icon: "user", title: "Aspetto delle app", hint: "Nome, descrizione e immagine di ogni app seguono il pannello." }, slackAppsField()));

  /* ---------- Abbonamenti e chiavi ---------- */
  const providers = ACCOUNT_HARNESSES.filter((provider) => ["claude", "codex", "gemini"].includes(provider) || S.data.providers?.[provider] || S.data.subscriptions?.some((item) => item.provider === provider));
  // Antigravity and Pi have no account of the server's own: only the ones connected here.
  const managedOnly = (provider) => provider === "gemini" || provider === "pi";
  const residentToggle = switchInput("useResidentSubscriptions", "", S.data.settings.useResidentSubscriptions);
  const toggle = residentToggle.querySelector("input");
  const residentToggleRow = setRow("Usa gli account del server", "Gli agenti che non scelgono un account usano quelli già presenti sulla macchina che ospita Cora.", residentToggle);
  toggle.addEventListener("change", async () => {
    toggle.disabled = true;
    if (await saveSettings({ useResidentSubscriptions: toggle.checked }, residentToggleRow)) {
      await loadState();
      renderSettings();
    } else { toggle.checked = !toggle.checked; toggle.disabled = false; }
  });
  const residentRow = (provider, onclick = null) => {
    const record = S.data.subscriptions?.find((item) => item.resident && item.provider === provider);
    const connected = record?.status === "ready";
    return h(onclick ? "button" : "div", { class: `resident-account${onclick ? " link" : ""}`, type: onclick ? "button" : null, onclick },
      h("span", { class: "subscription-mark", "aria-hidden": "true" }, icon(SUBSCRIPTION_ICONS[provider])),
      h("div", { class: "grow" }, h("b", {}, raw(SUBSCRIPTION_NAMES[provider])),
        h("span", { class: "resident-email" }, connected ? raw(record.email || tr("Account rilevato"))
          : !S.data.providers?.[provider] ? tr("{cli} non installato su questa macchina", { cli: CLI_NAMES[provider] })
            : record?.status === "error" ? "Verifica non riuscita" : "Nessun account rilevato"),
        connected && record.plan ? h("small", {}, raw(subscriptionPlanLabel(record.plan))) : null),
      h("span", { class: `subscription-status ${connected ? "ready" : "disconnected"}` }, h("i", { "aria-hidden": "true" }), connected ? "Disponibile" : "Da collegare"));
  };
  const residentList = h("div", { class: "resident-accounts" });
  const residentSlots = new Map(providers.map((provider) => [provider, h("div", {})]));
  const drawResidents = () => {
    residentList.replaceChildren(...providers.filter((provider) => !managedOnly(provider)).map((provider) => residentRow(provider, () => show(provider))));
    for (const [provider, slot] of residentSlots) if (!managedOnly(provider)) slot.replaceChildren(residentRow(provider));
    drawNav();
  };
  const scan = btn("Rileva account", { icon: "refresh", cls: "ghost", onclick: async () => {
    scan.disabled = true;
    const result = await guard(api("/api/subscriptions/resident/check", { method: "POST" }));
    if (result) {
      S.data.subscriptions = await api("/api/subscriptions");
      drawResidents();
    }
    scan.disabled = false;
  } });
  page("server",
    panel({ icon: "monitor", title: "Account del server", hint: "Gli account trovati sulla macchina che ospita Cora. Tocca un account per collegarne altri.", actions: scan },
      setRows(residentToggleRow), residentList),
    h("p", { class: "set-note" }, icon("info"), h("span", {}, "Le chiavi vengono salvate in hush e non sono più mostrate dopo il salvataggio. Valgono per tutti gli agenti di questa istanza.")));
  for (const provider of providers) {
    const accountStatus = h("span", {});
    const drawAccountStatus = () => {
      const [led, line] = providerState(provider);
      accountStatus.replaceChildren(badge(raw(line), led === "on" ? "on" : led === "busy" ? "warn" : "", led === "on" ? "check" : "user"));
      drawNav();
    };
    page(provider,
      panel({ icon: SUBSCRIPTION_ICONS[provider], title: SUBSCRIPTION_NAMES[provider], hint: tr("Lo usa {cli}, per gli agenti che lo scelgono nel loro Cervello.", { cli: CLI_NAMES[provider] }), actions: accountStatus },
        provider === "gemini" ? h("p", { class: "muted" }, "Collega il tuo account Google AI Pro o Ultra. Gli agenti usano l'abbonamento, con le sue quote, senza una chiave API.")
          : provider === "pi" ? h("p", { class: "muted" }, "Pi entra nel tuo abbonamento Claude o ChatGPT. Con le chiavi DeepSeek e Ollama Cloud, e con l'abbonamento Kimi, Pi non ha bisogno di un account qui.")
          : h("div", { class: "set-section" }, h("span", { class: "label" }, "Su questo server"), residentSlots.get(provider)),
        h("div", { class: "set-section" }, h("span", { class: "label" }, managedOnly(provider) ? "Account" : "Altri account"),
          h("p", { class: "muted" }, KEY_ACCOUNTS[provider] ? "Collegane quanti vuoi, dal browser o con una chiave API: nel Cervello di ogni agente scegli quale usa." : "Collegane quanti vuoi, dal browser: nel Cervello di ogni agente scegli quale usa."),
          subscriptionAccounts(provider, { onChange: drawAccountStatus }))));
  }
  // doc runs on this machine or it does not: the page says which, and proves it on demand.
  const docStatus = () => {
    const doc = S.data.doc || {};
    const intro = h("p", {}, "La usa doc per controllare quello che gli agenti scrivono in chat e pubblicano, con Jev di TypeSafe. Senza chiave restano solo le regole esatte.");
    if (!doc.installed) return h("div", { class: "stack-sm" }, intro, h("p", { class: "muted" }, "doc non è installato su questa macchina: per ora non controlla niente."));
    const result = h("p", { class: "muted", role: "status" });
    const probe = btn("Verifica adesso", { icon: "shield", onclick: async () => {
      probe.disabled = true;
      result.textContent = tr("Verifico…");
      const outcome = await guard(api("/api/doc/probe", { method: "POST" }));
      probe.disabled = false;
      if (!outcome) { result.textContent = ""; return; }
      result.textContent = tr(outcome.runs && outcome.jev ? "doc risponde e Jev di TypeSafe giudica: è operativo."
        : outcome.runs ? S.data.keys?.typesafe ? "doc risponde, ma Jev non ha giudicato: controlla la chiave." : "doc risponde con le regole esatte. Per i giudizi di Jev serve la chiave."
          : "doc non ha risposto su questa macchina.");
    } });
    return h("div", { class: "stack-sm" }, intro,
      h("p", { class: "muted" }, tr("doc è attivo: {checks} controlli nelle ultime 24 ore, {stopped} fermati.", { checks: doc.checks || 0, stopped: doc.stopped || 0 })),
      h("div", { class: "row" }, probe), result);
  };
  const keyPage = (provider, name, mark) => {
    const configured = Boolean(S.data.keys?.[provider]);
    const key = h("input", { type: "password", autocomplete: "new-password", autocapitalize: "off", spellcheck: "false", "aria-label": tr("Chiave API {provider}", { provider: name }), placeholder: configured ? "Incolla una nuova chiave per sostituirla" : "Incolla la chiave API" });
    // The page says what the list says: a key, a local Ollama or a missing program, not only "is there a key".
    const badgeFor = ([led, line]) => [raw(line), led === "on" ? "on" : led === "warn" ? "warn" : "", led === "on" ? "check" : led === "warn" ? "alert" : "key"];
    const status = badge(...badgeFor(keyState(provider)));
    const hint = h("code", { class: "settings-key-hint", hidden: !S.data.keyHints?.[provider] }, raw(S.data.keyHints?.[provider] || ""));
    const save = btn(configured ? "Aggiorna chiave" : "Salva chiave", { icon: "check", cls: "primary", onclick: async () => {
      if (!key.value.trim()) { key.focus(); return; }
      save.disabled = true;
      const value = key.value;
      key.value = "";
      const result = await guard(api(`/api/providers/${provider}/key`, { method: "PUT", body: { key: value } }), "Chiave salvata");
      if (result) {
        if (provider === "deepseek") S.data.providers.deepseek = Boolean(S.data.providers.deepseekInstalled);
        else if (provider !== "typesafe" && provider !== "soniox" && provider !== "martllm" && provider !== "mistral") S.data.providers[provider] = true;
        S.data.keys = { ...S.data.keys, [provider]: true };
        S.data.keyHints = { ...S.data.keyHints, [provider]: result.keyHint || "" };
        hint.textContent = result.keyHint || "";
        hint.hidden = !result.keyHint;
        drawNav();
        const [text, cls, icon_] = badgeFor(keyState(provider));
        status.replaceChildren(icon(icon_), text);
        status.className = `badge${cls ? ` ${cls}` : ""}`;
        key.placeholder = tr("Incolla una nuova chiave per sostituirla");
        save.lastChild.textContent = tr("Aggiorna chiave");
      }
      key.pasteSync();
    } });
    key.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); save.click(); } });
    const cloud = S.data.ollamaCloud || {};
    const about = provider === "typesafe" ? docStatus()
      : provider === "soniox" ? h("p", {}, "Gli agenti ascoltano i messaggi vocali e rispondono con una voce loro. La voce si sceglie in Impostazioni → Voce dell'agente.")
        : provider === "deepseek" ? h("p", {}, S.data.providers?.deepseekInstalled ? "La usa DeepSeek Harness, per gli agenti che scelgono quell'harness nel loro Cervello." : "La usa DeepSeek Harness, che su questa macchina non è ancora installato.")
        : provider === "martllm" ? h("p", {}, "La usa Hermes per i modelli del marketplace MartLLM, per gli agenti che la scelgono nel loro Cervello. Ognuno può usare anche una chiave sua.")
          : provider === "mistral" ? h("p", {}, "La usa Hermes per i modelli dell'API Mistral, quando un agente non sceglie una chiave sua. Mistral Vibe usa invece gli account Mistral in Impostazioni → Mistral.")
          : provider !== "ollama" ? h("p", {}, "La chiave vale per tutti gli agenti di questa istanza.")
            : h("div", { class: "stack-sm" },
              h("p", {}, "Serve solo per i modelli di Ollama Cloud. L'Ollama di questa macchina non ne ha bisogno."),
              configured ? null
                : cloud.signedIn ? h("p", { class: "muted" }, "Non serve: questa macchina è già collegata a Ollama Cloud.")
                  : h("p", { class: "muted" }, "In alternativa alla chiave, collega questa macchina al tuo account Ollama.",
                    cloud.signinUrl ? [" ", h("a", { href: cloud.signinUrl, target: "_blank", rel: "noopener" }, tr("Collega questa macchina"))] : null));
    const card = panel({ icon: mark, title: name, actions: [hint, status] }, h("div", { class: "provider-key" }, about),
      setRows(setRow("Chiave API", "Salvata in hush, non si rivede più.", h("div", { class: "input-row" }, pasteField(key, { confirm: save }), save), { stack: true })));
    card.setAttribute("data-settings-unconfigured", String(keyState(provider)[0] === "off"));
    return card;
  };
  page("chiavi-api", ...CONNECTION_KEYS.map(([provider, name, mark]) => keyPage(provider, name, mark)));

  /* ---------- Agenti ---------- */
  const numberRow = (key, label, hint, min, max) => {
    const input = h("input", { type: "number", class: "num", min, max, value: settings[key], inputmode: "numeric", "aria-label": tr(label) });
    const row = setRow(label, hint, input);
    input.addEventListener("change", async () => {
      if (await saveSettings({ [key]: Number(input.value) }, row)) input.value = S.data.settings[key];
      drawNav();
    });
    return row;
  };
  let idleMinutes = settings.conversationIdleMinutes ?? 30;
  const idleInput = h("input", { type: "number", class: "num", min: 5, step: 1, value: idleMinutes, inputmode: "numeric", "aria-label": tr("Minuti senza messaggi") });
  const unlimited = switchInput("conversationIdleUnlimited", "∞", settings.conversationIdleMinutes === null);
  const unlimitedInput = unlimited.querySelector("input");
  unlimitedInput.setAttribute("aria-label", tr("∞ Nessun avviso"));
  unlimited.title = tr("∞ Nessun avviso");
  const idleRow = setRow("Avviso di inattività", "Minuti senza messaggi prima di chiedere se restare in ascolto. Minimo 5; ∞ toglie l’avviso.",
    h("div", { class: "inactivity-control" }, idleInput, unlimited));
  const syncIdle = () => {
    const value = S.data.settings.conversationIdleMinutes;
    if (value !== null) idleMinutes = value;
    idleInput.value = idleMinutes;
    idleInput.disabled = value === null;
    unlimitedInput.checked = value === null;
  };
  const saveIdle = async (value) => {
    idleInput.disabled = true;
    unlimitedInput.disabled = true;
    await saveSettings({ conversationIdleMinutes: value }, idleRow);
    syncIdle();
    unlimitedInput.disabled = false;
  };
  syncIdle();
  idleInput.addEventListener("change", () => {
    const value = Number(idleInput.value);
    if (!Number.isSafeInteger(value) || value < 5 || value > Math.floor(Number.MAX_SAFE_INTEGER / 60000)) {
      toast("Inserisci un numero intero di minuti, almeno 5, oppure scegli ∞ Nessun avviso.", true);
      syncIdle();
      return;
    }
    saveIdle(value);
  });
  unlimitedInput.addEventListener("change", () => saveIdle(unlimitedInput.checked ? null : idleMinutes));
  let releaseHours = settings.conversationReleaseHours ?? 24;
  const releaseInput = h("input", { type: "number", class: "num", min: 1, step: 1, value: releaseHours, inputmode: "numeric", "aria-label": tr("Ore senza messaggi") });
  const endless = switchInput("conversationReleaseUnlimited", "∞", settings.conversationReleaseHours === null);
  const endlessInput = endless.querySelector("input");
  endlessInput.setAttribute("aria-label", tr("∞ Ascolto senza scadenza"));
  endless.title = tr("∞ Ascolto senza scadenza");
  const releaseRow = setRow("Fine dell’ascolto", "Ore senza messaggi dopo cui gli agenti smettono di ascoltare e la conversazione passa nello Storico. Chiamandoli tornano in ascolto. ∞ li tiene in ascolto finché non li congedi.",
    h("div", { class: "inactivity-control" }, releaseInput, endless));
  const syncRelease = () => {
    const value = S.data.settings.conversationReleaseHours;
    if (value !== null && value !== undefined) releaseHours = value;
    releaseInput.value = releaseHours;
    releaseInput.disabled = value === null;
    endlessInput.checked = value === null;
  };
  const saveRelease = async (value) => {
    releaseInput.disabled = true;
    endlessInput.disabled = true;
    await saveSettings({ conversationReleaseHours: value }, releaseRow);
    syncRelease();
    endlessInput.disabled = false;
  };
  syncRelease();
  releaseInput.addEventListener("change", () => {
    const value = Number(releaseInput.value);
    if (!Number.isSafeInteger(value) || value < 1 || value > Math.floor(Number.MAX_SAFE_INTEGER / 3600000)) {
      toast("Inserisci un numero intero di ore, almeno 1, oppure scegli ∞ Ascolto senza scadenza.", true);
      syncRelease();
      return;
    }
    saveRelease(value);
  });
  endlessInput.addEventListener("change", () => saveRelease(endlessInput.checked ? null : releaseHours));
  const goal = switchInput("goalMode", "", settings.goalMode);
  const goalRow = setRow("Obiettivi", "Ogni compito riceve un obiettivo, cioè cosa deve essere vero perché sia finito, e un altro modello controlla che lo sia davvero. Nel Ragionamento i turni si raggruppano per obiettivo.", goal);
  goal.querySelector("input").addEventListener("change", async (event) => {
    if (!(await saveSettings({ goalMode: event.target.checked }, goalRow))) event.target.checked = !event.target.checked;
    drawNav();
  });
  const decisionPanel = () => {
    const modelRow = setRow("Modello e account", "Valuta congedi e progressi nella conversazione. Legge gli scambi e gli esiti, senza strumenti. Il primo risponde; se non risponde passa alle riserve, in ordine. Modelli e account sono indipendenti dal bibliotecario: un agente il cui account non risponde prova prima le riserve del bibliotecario, poi queste. Trascina la maniglia per cambiare l'ordine.", null, { stack: true });
    modelRow.append(h("div", { class: "set-control" }, settingsChain(modelRow, {
      keys: { model: "decisionModel", subscription: "decisionSubscriptionId", credential: "decisionCredentialId", backups: "decisionBackups" },
      fallbackModel: "ollama/gpt-oss:20b", allowDefault: false, reserves: 3, empty: "Nessuna riserva: resta disponibile lo sgancio esplicito dell’agente.",
      labels: { place: "Dove gira il modello del decisore", model: "Modello del decisore", account: "Account del decisore" } }).node));
    return panel({ icon: "chip", title: "Decisore", hint: "Scelte brevi sulla conversazione, con una configurazione propria." }, setRows(modelRow));
  };
  page("regia", panel({ icon: "sliders", title: "Regia", hint: "I turni degli agenti e la continuità delle conversazioni." },
    setRows(
      setRow("Scambi tra agenti", "Continuano finché il lavoro avanza. Il Decisore ferma le ripetizioni senza progressi.", h("span", { class: "badge" }, tr("Senza tetto fisso"))),
      numberRow("maxRepliesPerRound", "Risposte per giro", "Quanti agenti parlano insieme.", 1, 6),
      numberRow("historySize", "Messaggi di contesto", "Quanta chat rileggono prima di rispondere.", 5, 100),
      idleRow, releaseRow, goalRow)), decisionPanel());

  const modelNote = () => {
    const known = S.data.models.find((item) => item.id === S.data.settings.defaultModel);
    const reason = !S.data.settings.defaultModel ? "" : !known ? tr(MISSING_MODEL) : known.usable === false ? tr(known.reason || "non disponibile") : "";
    return reason ? h("p", { class: "notice warn" }, icon("alert"), h("span", {}, raw(tr("{model} non risponde su questa macchina ({reason}). Gli agenti senza un modello loro, gli obiettivi e le verifiche lo usano: scegline uno che gira qui.", { model: known?.label || S.data.settings.defaultModel, reason })))) : null;
  };
  const modelWarning = h("div", {}, modelNote());
  const modelRow = setRow("Modello predefinito", "Lo usano gli agenti senza un modello loro, e il lavoro di fondo: obiettivi, verifiche, sonno.", null, { stack: true });
  modelRow.append(h("div", { class: "set-control" }, h("div", { class: "stack-sm" }, settingsChain(modelRow, {
    keys: { model: "defaultModel" }, allowDefault: false, accounts: false, reserves: 0,
    labels: { place: "Dove gira il modello predefinito", model: "Modello predefinito", account: "" },
    onSaved: () => { modelWarning.replaceChildren(...[modelNote()].filter(Boolean)); drawNav(); } }).node, modelWarning)));
  const hour = h("select", { "aria-label": tr("Ora del sonno") }, Array.from({ length: 24 }, (_, index) => h("option", { value: index, selected: index === settings.sleepHour }, raw(`${String(index).padStart(2, "0")}:00`))));
  const hourRow = setRow("Ora del sonno", "Ogni notte a quest'ora riordinano la memoria.", hour);
  hour.addEventListener("change", () => saveSettings({ sleepHour: Number(hour.value) }, hourRow));
  const providerBadges = h("div", { class: "badges" }, CONNECTIONS.map(([key, label]) => {
    const on = S.data.providers?.[key];
    return h("span", { class: `badge${on ? " on" : ""}`, title: on ? "" : PROVIDER_HINTS[key] }, icon(on ? "check" : "close"), tr(label));
  }));
  page("modelli", panel({ icon: "chip", title: "Modelli e sonno", hint: "Il modello di chi non ne sceglie uno, e l'ora in cui riordinano la memoria." },
    setRows(modelRow, hourRow, setRow("Cosa gira qui", "Gli harness e i provider che questa macchina può usare adesso.", providerBadges, { stack: true }))));

  page("harness", harnessPane());

  page("domini", mailDomainsPane());

  /* ---------- Persone ---------- */
  page("accesso", instanceAccessPanel());
  const keys = h("textarea", { class: "mono", placeholder: "ssh-ed25519 AAAA… telefono", "aria-label": tr("Chiavi SSH"), disabled: !manage }, settings.sshKeys.join("\n"));
  const keysRow = setRow("Altre chiavi", "Una per riga. Valgono già le chiavi che entrano nella macchina host: qui aggiungi le altre. Si salvano quando esci dal campo.", keys, { stack: true });
  keys.addEventListener("change", () => saveSettings({ sshKeys: keys.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) }, keysRow).then(drawNav));
  page("ssh", panel({ icon: "key", title: "Chiavi SSH", hint: "Chi entra nei desktop degli agenti via SSH, passando dalla macchina host." }, setRows(keysRow)));

  /* ---------- Generale ---------- */
  if (S.data.artifacts?.space) page("spazio", artifactSpacePanel());
  page("cifratura", h("div", { class: "stack" }, encryptedSetting(encryptedUI()), encryptedPasskeySettings(encryptedUI())));
  page("controlli", docChecksPane());
  page("preferenze", languagePanel(), notificationsPanel());
  page("aspetto", appearancePane());
  const storage = S.data.currentUser?.role === "owner" ? storagePane() : null;
  if (storage) page("pulizia", storage);
  const serverUpdates = S.data.currentUser?.role === "owner" ? serverUpdatesPane() : null;
  if (serverUpdates) page("aggiornamenti", serverUpdates);

  /* ---------- the list ---------- */
  const doc = S.data.doc || {};
  const keyCount = settings.sshKeys.length;
  entries = [
    ...["discord", "telegram", "slack"].map((kind) => ({ id: kind, group: "Canali", label: TRANSPORTS[kind].label, mark: TRANSPORTS[kind].brand, state: () => channelState(kind) })),
    { id: "google-meet", group: "Canali", label: "Google Meet", mark: "mic", state: () => [null, tr("Account condiviso")] },
    { id: "email", group: "Canali", label: "E-mail", mark: "mail", state: () => [null, tr("Ricezione e regole")] },
    { id: "connettori", group: "Connettori", label: "Connettori", mark: "link", state: () => [null, tr("Google e account esterni")] },
    { id: "mcp", group: "Connettori", label: "Agenti esterni (MCP)", mark: "terminal", state: () => [null, tr("Configura Cora da un altro agente")] },
    { id: "app", group: "Connettori", label: "App Cora", mark: "phone", state: () => [null, tr("Agenti e quote su Mac e iPhone")] },
    { id: "server", group: "Intelligenza", label: "Account del server", mark: "monitor", state: () => [null, settings.useResidentSubscriptions ? tr("in uso per chi non sceglie") : tr("non usati")] },
    ...providers.map((provider) => ({ id: provider, group: "Intelligenza", label: SUBSCRIPTION_NAMES[provider], mark: SUBSCRIPTION_ICONS[provider], state: () => providerState(provider) })),
    { id: "harness", group: "Intelligenza", label: "Harness", mark: "terminal", state: harnessState },
    { id: "chiavi-api", group: "Intelligenza", label: "Chiavi API", mark: "key", state: () => [null, tr("{count} chiavi salvate", { count: CONNECTION_KEYS.filter(([provider]) => S.data.keys?.[provider]).length })] },
    { id: "regia", group: "Agenti", label: "Regia", mark: "sliders", state: () => [null, tr("Controllo progressi · obiettivi {goals}", { goals: tr(S.data.settings.goalMode ? "accesi" : "spenti") })] },
    { id: "modelli", group: "Agenti", label: "Modelli e sonno", mark: "chip", state: () => {
      const known = S.data.models.find((item) => item.id === S.data.settings.defaultModel);
      return [known && known.usable !== false ? null : "warn", S.data.settings.defaultModel || tr("nessun modello")];
    } },
    { id: "domini", group: "Agenti", label: "Domini", mark: "globe", state: () => [null, tr("Account Resend e domini email")] },
    { id: "accesso", group: "Persone", label: "Accesso", mark: "shield", state: () => [null, tr("chi entra nella tua Cora")] },
    { id: "ssh", group: "Persone", label: "Chiavi SSH", mark: "key", state: () => [null, keyCount ? (keyCount === 1 ? tr("1 chiave in più") : tr("{count} chiavi in più", { count: keyCount })) : tr("solo quelle dell'host")] },
    ...(S.data.artifacts?.space ? [{ id: "spazio", group: "Generale", label: "Spazio", mark: "layers", state: () => {
      const space = S.data.artifacts.space;
      return [space.used > space.limit * 0.9 ? "warn" : null, tr("{used} di {limit} per gli artefatti", { used: fmtBytes(space.used), limit: fmtBytes(space.limit) })];
    } }] : []),
    { id: "cifratura", group: "Generale", label: "Spazio cifrato", mark: "lock", state: () => [null, tr("Passkeys e cartelle cifrate")] },
    { id: "controlli", group: "Generale", label: "Controlli di doc", mark: "shield", state: () => [doc.installed ? "on" : "off", doc.installed ? tr("doc attivo") : tr("doc non installato")] },
    ...(serverUpdates ? [{ id: "aggiornamenti", group: "Generale", label: "Aggiornamenti", mark: "download", state: () => S.data.access?.serverUpdateAvailable
      ? ["warn", tr("Aggiornamento disponibile")] : [null, tr("Versione server e release")] }] : []),
    ...(storage ? [{ id: "pulizia", group: "Generale", label: "Pulizia e backup", mark: "layers", state: () => [null, tr("Conservazione e spazio disco")] }] : []),
    { id: "aspetto", group: "Generale", label: "Aspetto", mark: "palette", state: () => [null, tr(S.data.appearance?.theme === "custom" ? "Personalizzata" : THEMES.find(([id]) => id === (S.data.appearance?.theme || "cora"))?.[1] || "Cora")] },
    { id: "preferenze", group: "Generale", label: "Lingua e notifiche", mark: "globe", state: () => [null, LANGS[LANG]] },
  ];
  function drawNav() {
    const items = [];
    let group = null;
    for (const entry of entries) {
      if (entry.group !== group) {
        group = entry.group;
        items.push(h("span", { class: "rail-group" }, group));
      }
      const [led, line] = entry.state();
      const active = entry.id === (current || fallback());
      items.push(h("button", { type: "button", class: `rail-item${active ? " active" : ""}`, "aria-current": active ? "page" : null, "data-page": entry.id, onclick: () => (entry.href ? (location.hash = entry.href) : show(entry.id)) },
        h("span", { class: "rail-mark", "aria-hidden": "true" }, icon(entry.mark)),
        h("span", { class: "rail-name" }, h("b", {}, raw(tr(entry.label))), h("small", {}, raw(line))),
        led ? h("i", { class: `led ${led}`, "aria-hidden": "true" }) : h("i", { class: "led none", "aria-hidden": "true" }), icon("next", "rail-go")));
    }
    list.replaceChildren(...items);
    requestAnimationFrame(() => list.querySelector(".rail-item.active")?.scrollIntoView?.({ block: "nearest" }));
  }
  const slots = new Map([...pages].map(([id, content]) => [id, h("div", { class: "rail-page", "data-page": id, hidden: true }, content)]));
  const detail = h("div", { class: "rail-detail" }, [...slots.values()]);
  const root = h("div", { class: "rail" }, nav, detail);
  // An empty id is the list alone (phones); on a desktop the list always has a page next to it.
  function show(id, { updateRoute = true } = {}) {
    current = pages.has(id) ? id : "";
    for (const [entry, slot] of slots) slot.hidden = entry !== (current || fallback());
    detail.scrollTop = 0;
    root.classList.toggle("open", Boolean(current));
    drawNav();
    if (updateRoute) history.replaceState(null, "", current ? `#/settings/${current}` : "#/settings");
    if (current === "pulizia") storage.load();
    if (current === "aggiornamenti") requestAnimationFrame(serverUpdates.load);
    if (current === "google-meet") sharedMeet.load();
    if (updateRoute && current === "connettori") pages.get(current).querySelector(".connectors-pane")?.openCatalog?.();
    if ((current || fallback()) === "discord") discordOwners?.loadPeople();
  }
  // The addresses before the list: a tab, or Collegamenti and one of its entries.
  const [, first = "", second = ""] = route();
  const legacy = { collegamenti: second && second !== "panoramica" ? second : "server", canali: S.data.transport, agenti: "regia" };
  drawResidents();
  const requested = legacy[first] || first;
  // Mistral is both an account page and an API key: its own address opens the account.
  const keyRoute = CONNECTION_KEYS.some(([provider]) => provider === requested) && !providers.includes(requested);
  const retiredRoute = requested === "github";
  show(keyRoute ? "chiavi-api" : retiredRoute ? "" : requested, { updateRoute: keyRoute || retiredRoute });
  shell([pageHead("Impostazioni", "Canali, account e preferenze della tua Cora."), root], { title: "Impostazioni", mode: "rail" });
}

/* ---------- login ---------- */
/** On usecora.space: sign in there and come back with a pass. Goes by itself, at most once every 30 seconds. */
function renderCloudLogin() {
  const refused = new URLSearchParams(location.search).get("signin") === "refused";
  const target = `${S.cloud.login}?next=${encodeURIComponent(`/${location.hash}`)}`;
  let last = 0;
  try { last = Number(sessionStorage.getItem("cora.cloudSignIn") || 0); } catch {}
  if (!refused && Date.now() - last > 30000) {
    try { sessionStorage.setItem("cora.cloudSignIn", String(Date.now())); } catch {}
    location.replace(target);
    return;
  }
  app.replaceChildren(h("div", { class: "login" },
    h("div", { class: "login-inner" },
      h("img", { class: "login-icon", src: panelAsset("icon-192.png"), alt: "" }),
      h("h1", {}, "Cora"),
      h("p", { class: "login-sub" }, "Computer-Operating Resident Agents"),
      h("div", { class: "login-card" },
        refused ? h("p", { class: "login-error", role: "alert" }, "L'accesso da usecora.space non è riuscito: riprova.") : null,
        btn("Entra con usecora.space", { icon: "next", cls: "primary", href: target })),
      h("p", { class: "login-foot" }, icon("shield"), "Accesso privato"))));
}

function renderLogin() {
  clearTimers();
  S.data = null;
  S.quotaPanel = null;
  S.quotaAccount = null;
  S.live = null;
  if (S.cloud) return renderCloudLogin();
  const password = h("input", { type: "password", id: "password", name: "password", autocomplete: "current-password", required: true, placeholder: "La password del pannello", enterkeyhint: "go" });
  const reveal = btn("", { icon: "eye", cls: "sm ghost", title: "Mostra la password", onclick: () => {
    password.type = password.type === "password" ? "text" : "password";
    reveal.classList.toggle("lit", password.type === "text");
  } });
  const error = h("p", { class: "login-error", role: "alert" });
  const enter = btn("Entra", { icon: "next", type: "submit", cls: "primary" });
  const form = h("form", { class: "login-card" },
    h("label", { class: "label", for: "password" }, "Password"),
    h("div", { class: "login-field" }, icon("key"), password, reveal),
    error,
    enter);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    error.textContent = "";
    enter.disabled = true;
    try {
      await api("/api/login", { method: "POST", body: { password: password.value } });
      boot();
    } catch (err) {
      error.textContent = tr(err.message);
      enter.disabled = false;
      password.select();
    }
  });
  app.replaceChildren(h("div", { class: "login" },
    h("div", { class: "login-inner" },
      h("img", { class: "login-icon", src: panelAsset("icon-192.png"), alt: "" }),
      h("h1", {}, "Cora"),
      h("p", { class: "login-sub" }, "Computer-Operating Resident Agents"),
      form,
      h("p", { class: "login-foot" }, icon("shield"), "Accesso privato"),
      h("div", { class: "login-langs" }, Object.keys(LANGS).map((code) => h("button", { type: "button", class: code === LANG ? "on" : "", onclick: () => setLanguage(code) }, raw(code.toUpperCase())))))));
  if (!matchMedia("(pointer: coarse)").matches) password.focus();
}

/* ---------- boot ---------- */

const THREAD_STATUS = {
  active: "In corso",
  done: "Conclusa",
  error: "Errore",
  stopped: "Fermata",
  killed: "Chiusa al riavvio",
  interrupted: "Interrotta",
};

function threadWhen(iso) {
  if (!iso) return "";
  return fmtTime(iso, true);
}

/** RAM and CPU of a live CLI with the processes it started: CPU as top shows it, 100% is one core. */
function threadUsageText(usage) {
  return `${fmtBytes(usage.rss)} · ${Number(usage.cpu || 0).toLocaleString(LANG === "en" ? "en-GB" : "it-IT", { maximumFractionDigits: 1 })}%`;
}

function threadUsageTitle(usage) {
  return tr("RAM {ram} · CPU {cpu}% di un core · {count} processi", { ram: fmtBytes(usage.rss), cpu: Number(usage.cpu || 0).toLocaleString(LANG === "en" ? "en-GB" : "it-IT", { maximumFractionDigits: 1 }), count: usage.processes || 1 });
}

/** Usage changes at every refresh: it is written where it stands, never by redrawing the card. */
function threadUsageSlot(flow) {
  const node = h("span", { class: "thread-usage", "data-usage": flow.id });
  node.hidden = !flow.usage;
  if (flow.usage) {
    node.textContent = threadUsageText(flow.usage);
    node.setAttribute("title", threadUsageTitle(flow.usage));
  }
  return node;
}

function threadUsagePaint(root, threads) {
  const usage = new Map(threads.flatMap((thread) => thread.flows).map((flow) => [flow.id, flow.usage]));
  for (const node of root.querySelectorAll("[data-usage]")) {
    const value = usage.get(node.dataset.usage);
    node.hidden = !value;
    if (!value) continue;
    node.textContent = threadUsageText(value);
    node.setAttribute("title", threadUsageTitle(value));
  }
}

function threadFlow(flow) {
  const live = flow.status === "active";
  const reasoning = flow.reasoning || "";
  const tokens = Number(flow.tokensIn || 0) || Number(flow.tokensOut || 0) ? `${shortTokens(Number(flow.tokensIn || 0))} → ${shortTokens(Number(flow.tokensOut || 0))}` : "";
  return h("article", { class: `thread-flow${live ? " live" : ""}` },
    avatar({ id: flow.agentId, name: flow.agentName, color: flow.color }, "xs"),
    h("div", { class: "thread-flow-body" },
      h("div", { class: "thread-flow-line" },
        h("b", {}, raw(flow.agentName)),
        h("i", { class: `led${live ? " on" : flow.status === "error" ? " warn" : ""}`, title: tr(THREAD_STATUS[flow.status] || flow.status) }),
        h("span", { class: "thread-meta" }, raw([tr(THREAD_STATUS[flow.status] || flow.status), threadWhen(flow.startedAt), tokens].filter(Boolean).join(" · "))),
        live ? threadUsageSlot(flow) : null),
      flow.error && flow.status === "error" ? h("p", { class: "thread-error" }, raw(flow.error)) : reasoning ? h("p", { class: "thread-reason", title: reasoning }, raw(reasoning)) : null),
    h("div", { class: "thread-flow-actions" },
      flow.traceId ? btn("", { icon: "bulb", cls: "sm ghost", title: "Ragionamento", href: `#/agent/${flow.agentId}/ragionamento/${flow.traceId}` }) : null,
      live && (flow.canStop || S.data?.currentUser?.role === "owner") ? btn("", { icon: "stop", cls: "sm danger", title: "Ferma", onclick: () => guard(api("/api/threads/stop", { method: "POST", body: { id: flow.channelId, agentId: flow.agentId } }), "Sessione fermata").then(threadsRefresh) }) : null));
}

/** The thread's name, renamed where it stands: a pencil beside it turns it into a field. */
function threadName(thread, { link = true, heading = false, onrenamed = () => {} } = {}) {
  const manage = (S.data?.currentUser?.role === "owner" || S.data?.access?.canManage || thread.app) && thread.thread;
  const box = h("div", { class: `thread-title${heading ? " heading" : ""}` });
  const label = () => h(heading ? "h1" : "b", { class: /^\d{8,}$/.test(thread.name) ? "thread-id" : "" }, raw(thread.name));
  const show = () => {
    box.classList.remove("editing");
    box.replaceChildren(...[
      link ? h("a", { class: "thread-open", href: threadHref(thread.id) }, label()) : label(),
      manage ? btn("", { icon: "edit", cls: "sm ghost thread-rename", title: "Rinomina", onclick: (event) => { event.preventDefault(); event.stopPropagation(); edit(); } }) : null,
    ].filter(Boolean));
  };
  const edit = () => {
    const input = h("input", { type: "text", class: "thread-name", value: thread.name, "data-name": thread.name, "aria-label": tr("Nome del thread"), maxlength: "100" });
    const save = async () => {
      const name = input.value.trim();
      if (!name || name === thread.name) return show();
      const done = await guard(api("/api/threads/rename", { method: "POST", body: { id: thread.id, name } }), "Nome aggiornato");
      if (!done) return input.focus();
      thread = { ...thread, name };
      show();
      onrenamed(name);
      threadsRefresh();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); void save(); }
      if (event.key === "Escape") { event.preventDefault(); show(); }
    });
    box.classList.add("editing");
    box.replaceChildren(input,
      btn("", { icon: "check", cls: "sm primary", title: "Salva", onclick: (event) => { event.stopPropagation(); void save(); } }),
      btn("", { icon: "close", cls: "sm ghost", title: "Annulla", onclick: (event) => { event.stopPropagation(); show(); } }));
    input.focus();
    input.select();
  };
  show();
  return box;
}

function threadDiscord(thread) {
  return thread.link ? btn("", { icon: "external", cls: "sm ghost", href: thread.link, target: "_blank", title: thread.kind === "slack" ? "Apri su Slack" : "Apri su Discord" }) : null;
}

function threadHref(id) {
  return `#/thread/t/${encodeURIComponent(id)}`;
}

function threadPlace(thread) {
  const where = thread.kind === "slack" ? "Slack" : thread.kind === "web" ? tr("Pannello") : thread.kind === "telegram" ? "Telegram" : "Discord";
  if (thread.voice) return tr("Chiamata vocale");
  if (thread.app) return tr("In app");
  if (thread.direct) return `${where} · ${tr("privato")}`;
  if (!thread.thread) return `${where} · ${tr(thread.kind === "telegram" ? "gruppo" : "canale")}`;
  return thread.parentName ? `${where} · #${thread.parentName}` : where;
}

/** The open Thread view refreshes in place; only when it is gone is the page drawn again. */
function threadsRefresh() {
  if (S.threadsRefresh?.()) return;
  renderThreads();
}

/** A signature of what a thread shows: the heartbeat changes every few seconds and shows nothing. */
function threadSig(value) {
  return JSON.stringify(value, (key, item) => key === "heartbeatAt" || key === "usage" ? undefined : item);
}

/** A node someone is using: typing in it, a name edited and not saved, a control with the focus. */
function threadBusy(node) {
  if (node.contains(document.activeElement) && document.activeElement !== document.body) return true;
  return [...node.querySelectorAll("input.thread-name")].some((input) => input.value !== input.dataset.name);
}

/** Puts the keyed nodes in order and builds again only those whose data changed and nobody is using. */
function keyedChildren(container, items, keep = threadBusy) {
  const old = new Map([...container.children].filter((node) => node.dataset.key).map((node) => [node.dataset.key, node]));
  const nodes = items.map(({ key, sig, build }) => {
    const node = old.get(key);
    if (node && (node.dataset.sig === sig || keep(node))) return node;
    const fresh = build(node);
    fresh.dataset.key = key;
    fresh.dataset.sig = sig;
    return fresh;
  });
  const wanted = new Set(nodes);
  for (const node of [...container.children]) if (!wanted.has(node)) node.remove();
  nodes.forEach((node, index) => { if (container.children[index] !== node) container.insertBefore(node, container.children[index] || null); });
}

/** New thread: the channel is searched and filtered, then named; every field takes the whole width. */
function threadCreator() {
  let parents = [];
  let kind = "";
  let chosen = "";
  const fold = (text) => String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const search = h("input", { type: "search", placeholder: "Cerca un canale", "aria-label": "Cerca un canale", autocomplete: "off", maxlength: "100" });
  const kinds = h("div", { class: "chips thread-kinds", role: "group", "aria-label": tr("Piattaforma") });
  const list = h("div", { class: "thread-channels", role: "listbox", "aria-label": tr("Canale") });
  const none = h("p", { class: "thread-meta thread-channels-none" });
  const nameInput = h("input", { type: "text", placeholder: "Nome del thread", "aria-label": "Nome del thread", maxlength: "100" });
  const submit = btn("Crea il thread", { icon: "plus", cls: "primary", type: "submit" });
  const cancel = btn("Annulla", { cls: "ghost", onclick: () => { node.hidden = true; node.dispatchEvent(new CustomEvent("thread-cancel")); } });
  const form = h("form", { class: "thread-create", onsubmit: async (event) => {
    event.preventDefault();
    const name = nameInput.value.trim();
    if (!chosen) return search.focus();
    if (!name) return nameInput.focus();
    submit.disabled = true;
    const made = await guard(api("/api/threads", { method: "POST", body: { parentId: chosen, name } }), "Thread aperto");
    submit.disabled = false;
    if (!made) return;
    nameInput.value = "";
    node.dispatchEvent(new CustomEvent("thread-created"));
  } },
  field("Canale", h("div", { class: "thread-picker" }, search, kinds, list, none)),
  field("Nome", nameInput),
  h("div", { class: "thread-create-foot" }, cancel, submit));
  const node = panel({ icon: "plus", title: "Nuovo thread", hint: "Si apre sul canale e resta abbinato 1:1.", cls: "thread-new", actions: btn("In app", { icon: "chat", cls: "sm", href: "#/chat/new", title: "Un thread nel pannello, senza Discord, Slack o Telegram" }) }, form);
  const paint = () => {
    const platforms = [...new Set(parents.map((parent) => parent.kind))];
    if (!platforms.includes(kind)) kind = "";
    kinds.hidden = platforms.length < 2;
    kinds.replaceChildren(...[["", "Tutti"], ["discord", "Discord"], ["slack", "Slack"]].filter(([id]) => !id || platforms.includes(id))
      .map(([id, label]) => h("button", { type: "button", class: `chip${id === kind ? " on" : ""}`, "aria-pressed": String(id === kind), onclick: () => { kind = id; paint(); } }, label)));
    const words = fold(search.value).split(/\s+/).filter(Boolean);
    const shown = parents.filter((parent) => (!kind || parent.kind === kind) && words.every((word) => fold(parent.name).includes(word)));
    list.replaceChildren(...shown.map((parent) => h("button", { type: "button", class: `thread-channel${parent.id === chosen ? " on" : ""}`, role: "option", "aria-selected": String(parent.id === chosen), onclick: () => {
      chosen = parent.id;
      paint();
      nameInput.focus();
    } }, h("span", { class: "thread-channel-mark" }, icon(parent.kind === "slack" ? "slack" : "hash")), h("b", {}, raw(parent.name)), h("small", {}, parent.kind === "slack" ? "Slack" : "Discord"))));
    list.hidden = !shown.length;
    none.hidden = Boolean(shown.length);
    none.textContent = tr(parents.length ? "Nessun canale con questo nome." : "Nessun canale Discord o Slack acceso.");
    submit.disabled = !parents.length;
  };
  search.addEventListener("input", paint);
  search.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const first = list.querySelector(".thread-channel");
    if (first) first.click();
  });
  node.setParents = (next) => {
    parents = next;
    if (chosen && !parents.some((parent) => parent.id === chosen)) chosen = "";
    paint();
  };
  paint();
  return node;
}

const THREAD_PLATFORMS = [["", "Tutti"], ["web", "In app"], ["voice", "Vocali"], ["discord", "Discord"], ["slack", "Slack"], ["telegram", "Telegram"]];

function threadPlatform(thread) {
  if (thread.voice) return "voice";
  return ["slack", "telegram", "web"].includes(thread.kind) ? thread.kind : "discord";
}

function threadMatches(thread, words) {
  if (!words.length) return true;
  const text = plainText([thread.name, thread.parentName, threadPlace(thread), thread.id, ...thread.flows.map((flow) => flow.agentName), ...(thread.listening || []).map((agent) => agent.name)].join(" "));
  return words.every((word) => text.includes(word));
}

/** The platform tabs with how many threads each holds, and the search under them; one choice for Attivi and Storico. */
function threadFilter(onchange) {
  S.threadFilter ||= { kind: "", q: "" };
  const state = S.threadFilter;
  const tabs = THREAD_PLATFORMS.map(([id, label]) => {
    const count = h("em", { class: "count" }, "0");
    const tab = h("button", { type: "button", role: "tab", class: "thread-tab", onclick: () => { state.kind = id; onchange(); } }, h("span", {}, tr(label)), count);
    return { id, tab, count };
  });
  const search = h("input", { type: "search", class: "thread-search", placeholder: tr("Cerca per nome, canale o agente"), "aria-label": tr("Cerca nei thread"), autocomplete: "off", maxlength: "100" });
  search.value = state.q;
  search.addEventListener("input", () => { state.q = search.value; onchange(); });
  const node = h("div", { class: "thread-filter" }, h("div", { class: "thread-tabs", role: "tablist", "aria-label": tr("Piattaforma") }, tabs.map((item) => item.tab)), search);
  node.paint = (counts) => {
    if (search.value !== state.q) search.value = state.q;
    for (const { id, tab, count } of tabs) {
      tab.classList.toggle("on", state.kind === id);
      tab.setAttribute("aria-selected", String(state.kind === id));
      count.textContent = String(counts[id] || 0);
    }
  };
  return node;
}

/** What the live sessions weigh on the machine together, measured on the server. */
function threadLoad(node, board) {
  const measured = (board.threads || []).flatMap((thread) => thread.flows).filter((flow) => flow.status === "active" && flow.usage);
  node.hidden = !measured.length;
  if (!measured.length) return node.replaceChildren();
  const rss = measured.reduce((total, flow) => total + Number(flow.usage.rss || 0), 0);
  const cpu = measured.reduce((total, flow) => total + Number(flow.usage.cpu || 0), 0);
  const machine = board.machine || {};
  const [ram, unit] = fmtBytes(rss).split(" ");
  const share = (part, whole) => whole > 0 ? `${Math.min(100, Math.max(0, (part / whole) * 100)).toFixed(1)}%` : "0%";
  const gauge = (label, value, small, caption, fill) => h("div", { class: "thread-gauge" },
    h("span", { class: "thread-gauge-label" }, label),
    h("span", { class: "thread-gauge-value" }, h("b", {}, raw(value)), small ? h("small", {}, raw(small)) : null),
    fill,
    h("span", { class: "thread-gauge-of" }, caption));
  const meter = (part, whole) => h("span", { class: "thread-meter", vars: { "--fill": share(part, whole) } }, h("i", {}));
  const leds = h("span", { class: "thread-leds" }, Array.from({ length: Math.min(measured.length, 12) }, () => h("i", {})));
  node.replaceChildren(
    gauge("Sessioni", String(measured.length), "", "in corso", leds),
    gauge("RAM", ram, unit, machine.memory ? raw(tr("di {memory}", { memory: fmtBytes(machine.memory) })) : "", meter(rss, machine.memory)),
    gauge("CPU", Math.round(cpu).toLocaleString(LANG === "en" ? "en-GB" : "it-IT"), "%", machine.cores ? raw(tr("di {cores} core", { cores: machine.cores })) : "", meter(cpu, (machine.cores || 0) * 100)));
}

function threadCard(thread) {
  const flows = thread.flows.filter((flow) => flow.status === "active");
  // A whole channel with agents listening stays live like a thread: between turns it is neither working nor finished.
  if (!flows.length && !(thread.open && (thread.thread || thread.kind === "telegram" || thread.listening?.length))) return null;
  const manage = S.data?.currentUser?.role === "owner" || S.data?.access?.canManage;
  // A thread where agents only listen fits on one row: who is listening joins the place.
  const idle = flows.length ? "" : thread.listening?.length ? tr("In ascolto: {names}", { names: thread.listening.map((agent) => agent.name).join(", ") }) : tr("Nessuna sessione attiva");
  return h("article", { class: `thread-card${thread.closed ? " closed" : ""}${flows.length ? "" : " idle"}` },
    h("header", {},
      h("span", { class: "thread-ico" }, icon(thread.voice ? "mic" : thread.kind === "slack" ? "slack" : thread.kind === "telegram" ? "send" : thread.kind === "web" ? "chat" : "hash")),
      h("div", { class: "thread-head" },
        threadName(thread),
        h("p", { class: "thread-meta", title: [threadPlace(thread), idle].filter(Boolean).join(" · ") }, raw([threadPlace(thread), idle].filter(Boolean).join(" · ")))),
      h("div", { class: "thread-actions" },
        threadDiscord(thread),
        thread.app ? btn("", { icon: "chat", cls: "sm ghost", href: `#/chat/${thread.id}`, title: "Apri la chat" }) : null,
        (manage || thread.app) && thread.thread ? btn("", { icon: "stop", cls: "sm ghost", title: "Chiudi il thread", onclick: () => guard(api("/api/threads/close", { method: "POST", body: { id: thread.id } }), "Thread chiuso").then(threadsRefresh) }) : null,
        btn("", { icon: "next", cls: "sm ghost", href: threadHref(thread.id), title: "Tutto il ragionamento" }))),
    flows.length ? h("div", { class: "thread-flows" }, flows.map((flow) => threadFlow({ ...flow, channelId: thread.id }))) : null);
}

/** One finished thread on one row: who worked there, when, and the last thing said. Opening it lists its sessions. */
function threadPast(thread, open) {
  const flows = thread.flows.filter((flow) => flow.status !== "active");
  if (!flows.length) return null;
  const last = flows[0];
  const agents = [...new Map(flows.map((flow) => [flow.agentId, { id: flow.agentId, name: flow.agentName, color: flow.color }])).values()];
  const total = Math.max(thread.total || 0, thread.flows.length);
  const line = last.status === "error" && last.error ? last.error : last.reasoning;
  const details = h("details", { class: `thread-past${thread.closed ? " closed" : ""}`, open },
    h("summary", {},
      h("span", { class: "thread-ico" }, icon(thread.voice ? "mic" : thread.kind === "slack" ? "slack" : thread.kind === "telegram" ? "send" : thread.kind === "web" ? "chat" : "hash")),
      h("div", { class: "thread-head" },
        threadName(thread),
        h("p", { class: "thread-meta" }, raw([threadPlace(thread), `${total} ${tr(total === 1 ? "sessione" : "sessioni")}`, threadWhen(last.endedAt || last.startedAt)].join(" · "))),
        line ? h("p", { class: "thread-last" }, h("b", {}, raw(`${last.agentName}:`)), " ", raw(line)) : null),
      h("div", { class: "thread-actions" },
        h("span", { class: "thread-agents" }, agents.slice(0, 4).map((agent) => avatar(agent, "xs"))),
        threadDiscord(thread),
        thread.app ? btn("", { icon: "chat", cls: "sm ghost", href: `#/chat/${thread.id}`, title: "Apri la chat" }) : null,
        icon("next", "thread-chev"))),
    h("div", { class: "thread-past-body" },
      h("div", { class: "thread-flows" }, flows.map((flow) => threadFlow({ ...flow, channelId: thread.id }))),
      h("a", { class: "thread-all", href: threadHref(thread.id) }, raw(total > flows.length ? `${tr("Tutte le sessioni")} (${total}) →` : `${tr("Tutto il ragionamento")} →`))));
  details.addEventListener("toggle", () => {
    S.threadOpen ||= new Set();
    if (details.open) S.threadOpen.add(thread.id);
    else S.threadOpen.delete(thread.id);
  });
  return details;
}

async function renderThreads() {
  const view = route()[1] || "";
  if (view === "t" && route()[2]) return renderThreadPage(decodeURIComponent(route()[2]));
  const section = ["attivi", "storico", "piani"].includes(view) ? view : "";
  const ticket = S.threadsTicket = (S.threadsTicket || 0) + 1;
  const listing = () => route()[0] === "thread" && route()[1] !== "t" && S.threadsTicket === ticket;
  let board = { threads: [], parents: [] };
  let failed = "";
  try { board = await api("/api/threads"); }
  catch (error) { failed = error.message; }
  // A click elsewhere while the list was loading wins: an old answer never covers the page just opened.
  if (!listing()) return;
  const manage = S.data?.currentUser?.role === "owner" || S.data?.access?.canManage;
  const create = manage ? threadCreator() : null;
  if (create) create.hidden = true;
  const liveList = h("div", { class: "thread-list" });
  const load = h("div", { class: "thread-load", "aria-live": "off" });
  const pastList = h("div", { class: "thread-list" });
  const liveEmpty = empty("hash", "Nessun thread attivo.");
  const pastEmpty = empty("clock", "Nessuna sessione passata.");
  const liveNone = empty("search", "Nessun thread con questi filtri.");
  const pastNone = empty("search", "Nessun thread con questi filtri.");
  let shownBoard = null;
  const refilter = () => { if (shownBoard) drawBoard(shownBoard, boardSig); };
  const liveFilter = threadFilter(refilter);
  const pastFilter = threadFilter(refilter);
  const plans = threadPlansIndex();
  const banner = h("div", {});
  let parentsSig = "";
  let boardSig = "";
  const draw = (next, error) => {
    banner.replaceChildren(...(error ? [h("p", { class: "banner err" }, raw(error))] : []));
    if (error) return;
    const nextParents = JSON.stringify(next.parents || []);
    if (create && nextParents !== parentsSig) {
      create.setParents(next.parents || []);
      parentsSig = nextParents;
    }
    S.threadNames = new Map((next.threads || []).map((thread) => [thread.id, thread]));
    const nextBoard = threadSig(next.threads || []);
    if (nextBoard !== boardSig) drawBoard(next, nextBoard);
    threadUsagePaint(liveList, next.threads || []);
    threadUsagePaint(pastList, next.threads || []);
    threadLoad(load, next);
  };
  const drawBoard = (next, nextBoard) => {
    boardSig = nextBoard;
    shownBoard = next;
    const recent = (a, b) => String(b.lastAt || "").localeCompare(String(a.lastAt || ""));
    const threads = [...(next.threads || [])].sort(recent);
    const working = (thread) => thread.flows.some((flow) => flow.status === "active");
    S.threadOpen ||= new Set();
    // Whoever is working comes first, a whole channel included: an idle thread never buries a live session.
    const words = plainText(S.threadFilter.q).split(/\s+/).filter(Boolean);
    const kind = S.threadFilter.kind;
    // Every tab counts what the search leaves of its platform; the list shows the chosen tab.
    const narrow = (all, filter) => {
      const matched = all.filter((thread) => threadMatches(thread, words));
      const counts = { "": matched.length };
      for (const thread of matched) counts[threadPlatform(thread)] = (counts[threadPlatform(thread)] || 0) + 1;
      filter.paint(counts);
      filter.hidden = !all.length;
      return matched.filter((thread) => !kind || threadPlatform(thread) === kind);
    };
    const liveAll = [...threads.filter(working), ...threads.filter((thread) => !working(thread))].filter((thread) => threadCard(thread));
    const pastAll = threads.filter((thread) => !thread.listening?.length && thread.flows.some((flow) => flow.status !== "active"));
    const live = narrow(liveAll, liveFilter)
      .map((thread) => ({ key: thread.id, sig: threadSig([thread, manage]), build: () => threadCard(thread) }));
    const past = narrow(pastAll, pastFilter)
      .map((thread) => ({ key: thread.id, sig: threadSig([thread, manage]), build: (old) => threadPast(thread, old ? old.open : S.threadOpen.has(thread.id)) }));
    keyedChildren(liveList, live);
    keyedChildren(pastList, past);
    liveList.hidden = !live.length;
    pastList.hidden = !past.length;
    liveEmpty.hidden = Boolean(liveAll.length);
    pastEmpty.hidden = Boolean(pastAll.length);
    liveNone.hidden = !liveAll.length || Boolean(live.length);
    pastNone.hidden = !pastAll.length || Boolean(past.length);
  };
  const entries = [
    ["attivi", "Attivi", "hash", "Chi sta lavorando adesso", [create, load, liveFilter, liveList, liveEmpty, liveNone].filter(Boolean)],
    ["storico", "Storico", "clock", "Un thread per riga: aprilo per le sessioni", [pastFilter, pastList, pastEmpty, pastNone]],
    ["piani", "Piani", "list", "Checklist dei thread", [plans.view]],
  ];
  const workspace = sectionWorkspace({ title: "Thread", base: "#/thread", current: section, entries, phoneSwitch: true, onSelect: (id) => {
    S.threadBack = `#/thread/${id}`;
    if (id === "piani") plans.refresh();
  } });
  workspace.classList.add("thread-index-workspace");
  draw(board, failed);
  const plus = !create ? btn("Nuovo thread", { icon: "plus", cls: "primary thread-plus", href: "#/chat/new" }) : btn("Nuovo thread", { icon: "plus", cls: "primary thread-plus", title: "Nuovo thread", onclick: () => {
    const opening = create.hidden;
    if (opening) workspace.selectSection("attivi");
    create.hidden = !opening;
    plus.setAttribute("aria-expanded", String(opening));
    if (opening) create.querySelector("input[type=search]")?.focus();
  } });
  if (create) plus.setAttribute("aria-expanded", "false");
  create?.addEventListener("thread-created", () => { create.hidden = true; plus.setAttribute("aria-expanded", "false"); threadsRefresh(); });
  workspace.querySelector(".email-workspace-nav").append(plus);
  const heading = pageHead("Thread");
  heading.classList.add("thread-list-head");
  shell([
    heading,
    banner,
    workspace,
  ], { title: "Thread" });
  let loading = false;
  const refresh = async () => {
    if (loading || !liveList.isConnected || !listing()) return;
    loading = true;
    try { draw(await api("/api/threads"), ""); }
    catch (error) { if (liveList.isConnected) draw(null, error.message); }
    finally { loading = false; }
  };
  S.threadsRefresh = () => {
    if (!liveList.isConnected || !listing()) return false;
    if (route()[1] === "piani") plans.refresh();
    void refresh();
    return true;
  };
  S.timers.push(setInterval(() => { if (!document.hidden) void refresh(); }, 4000));
}

const THREAD_PLAN_STATUS = {
  active: ["In corso", "agent"], blocked: ["Bloccato", "agent"], completed: ["Completato", "ok"], closed: ["Chiuso", ""],
};

function threadPlanStatus(plan) {
  return plan.waitingOn?.length ? ["In attesa", "agent"] : THREAD_PLAN_STATUS[plan.status];
}

function threadPlansIndex() {
  const group = (status, title, emptyLabel) => {
    const list = h("div", { class: "thread-plan-list" });
    const noPlans = empty("list", emptyLabel);
    const problem = h("p", { class: "err-text", role: "alert", hidden: true });
    const loading = h("p", { class: "muted", role: "status", hidden: true }, "Caricamento…");
    const more = btn("Carica altri piani", { icon: "plus", cls: "sm ghost", onclick: () => load(cursor) });
    const retry = btn("Riprova", { icon: "refresh", cls: "sm ghost" });
    noPlans.hidden = more.hidden = retry.hidden = true;
    const view = h("section", { class: "stack-sm" }, h("h3", { class: "label" }, title), list, noPlans, loading, problem, retry, more);
    let plans = new Map();
    let cursor = "";
    let busy = false;
    let again = false;
    const load = async (before = "") => {
      if (busy) {
        if (!before) again = true;
        return;
      }
      busy = more.disabled = retry.disabled = true;
      loading.hidden = Boolean(plans.size);
      noPlans.hidden = problem.hidden = retry.hidden = true;
      const params = new URLSearchParams({ status });
      if (before) params.set("before", before);
      try {
        const page = await api(`/api/plans?${params}`);
        if (!before) plans = new Map();
        for (const plan of page.plans) plans.set(plan.id, plan);
        cursor = page.next || "";
        keyedChildren(list, [...plans.values()].map((plan) => ({
          key: plan.id, sig: JSON.stringify([plan.revision, plan.agentName, plan.threadName, plan.waitingOn]),
          build: () => {
            const [label, cls] = threadPlanStatus(plan);
            return h("a", { class: "thread-plan thread-plan-index-row", href: threadPlanLink(plan.channelId, "piani", plan.id) },
              h("span", { class: "thread-plan-title" }, h("strong", {}, raw(plan.name)),
                h("small", {}, raw(`${plan.threadName || plan.channelId} · ${plan.agentName}`))),
              h("span", { class: "thread-plan-progress" }, h("span", {}, raw(tr("{done} di {total}", { done: plan.done, total: plan.items.length }))), tag(label, cls)),
              icon("next", "thread-turn-chev"));
          },
        })), () => false);
        noPlans.hidden = Boolean(plans.size);
        more.hidden = !cursor;
      } catch (error) {
        problem.textContent = tr(error.message);
        problem.hidden = retry.hidden = false;
        more.hidden = true;
        retry.onclick = () => load(before);
      } finally {
        busy = more.disabled = retry.disabled = false;
        loading.hidden = true;
        if (again) { again = false; void load(); }
      }
    };
    return { view, load };
  };
  const open = group("open", "Piani aperti", "Nessun piano aperto.");
  const history = group("history", "Storico dei piani", "Nessun piano nello storico.");
  return {
    view: panel({ icon: "list", title: "Piani", cls: "thread-plans-panel" }, h("div", { class: "stack" }, open.view, history.view)),
    refresh: () => { void open.load(); void history.load(); },
  };
}

function threadPlanLink(threadId, section, planId, taskId) {
  const query = new URLSearchParams({ plan: planId });
  if (taskId) query.set("task", taskId);
  return `${threadHref(threadId)}/${section}?${query}`;
}

function threadDependencyTree(threadId, plans) {
  const byId = new Map(plans.map((plan) => [plan.id, plan]));
  const nodes = new Map();
  const nodeFor = (planId, taskId) => {
    const key = planId + "/" + (taskId || "");
    if (!nodes.has(key)) {
      const plan = byId.get(planId);
      const index = taskId && plan ? plan.items.findIndex(({ id }) => id === taskId) : -1;
      const visible = plan && (!taskId || index >= 0);
      const waiting = visible && taskId && index === plan.done && plan.waitingOn?.length;
      const status = !visible ? ["Non disponibile", ""]
        : !taskId ? threadPlanStatus(plan)
        : index < plan.done ? ["Completato", "ok"]
        : waiting ? ["In attesa", "agent"]
        : index === plan.done && plan.status === "blocked" ? THREAD_PLAN_STATUS.blocked
        : index + 1 === plan.next ? ["Pronto", "agent"]
        : plan.status === "closed" ? THREAD_PLAN_STATUS.closed : ["Passo da fare", ""];
      nodes.set(key, { plan, index, status, key, title: visible ? plan.items[index]?.text || plan.name : tr("Prerequisito non disponibile"),
        href: visible ? threadPlanLink(threadId, "piani", planId, taskId) : "", prerequisites: [], dependents: [] });
    }
    return nodes.get(key);
  };
  for (const plan of plans) {
    for (const edge of plan.dependencies || []) {
      const dependent = nodeFor(plan.id, edge.itemId);
      const prerequisite = nodeFor(edge.planId, edge.taskId);
      dependent.prerequisites.push(prerequisite);
      if (dependent.prerequisites.length === 1) prerequisite.dependents.push(dependent);
    }
  }
  if (!nodes.size) return null;

  const rendered = new Set();
  const renderBranch = (node, depth = 0) => {
    if (rendered.has(node.key)) return null;
    rendered.add(node.key);
    const [label, cls] = node.status;
    const caption = node.href && (node.index >= 0 ? node.plan.name + " · " + node.plan.agentName : node.plan.agentName);
    const title = h("span", { class: "thread-plan-title" }, h("strong", {}, raw(node.title)), caption ? h("small", {}, raw(caption)) : null);
    const row = h(node.href ? "a" : "span", { href: node.href || null, class: "thread-dependency-node" }, title, tag(label, cls));
    const alsoNeeds = node.prerequisites.slice(1);
    return h("li", {}, row,
      alsoNeeds.length ? h("div", { class: "thread-dependency-extra" }, h("span", {}, "Richiede anche"),
        alsoNeeds.map((other) => h(other.href ? "a" : "span", { href: other.href || null }, raw(other.title)))) : null,
      node.dependents.length ? h("ul", { class: depth < 4 ? "thread-dependency-branch" : "thread-dependency-branch shallow" },
        node.dependents.map((child) => renderBranch(child, depth + 1))) : null);
  };
  const roots = [...nodes.values()].filter((node) => !node.prerequisites.length);
  const branches = roots.map((node) => renderBranch(node));
  for (const node of nodes.values()) if (!rendered.has(node.key)) branches.push(renderBranch(node));
  return h("ul", { class: "thread-dependency-roots", "aria-label": "Albero delle dipendenze" }, branches);
}

function threadPlansPanel(threadId, apiRoot, refresh) {
  const active = h("div", { class: "thread-plan-list" });
  const dependencyRoots = h("div", {});
  const dependencyTree = h("section", { class: "thread-dependency-tree", hidden: true },
    h("h3", { class: "label" }, "Dipendenze"), dependencyRoots);
  const past = h("div", { class: "thread-plan-list" });
  const history = h("div", { class: "thread-plan-history", hidden: true }, h("h3", { class: "label" }, "Storico dei piani"), past);
  const noPlans = empty("list", "Nessun piano in questo thread.");
  const name = h("input", { name: "name", required: true, maxlength: 120 });
  const agent = h("select", { name: "agentId", required: true });
  const items = h("textarea", { name: "items", rows: 5, required: true });
  const problem = h("p", { class: "err-text", role: "alert", hidden: true });
  let saving = false;
  const submit = btn("Crea piano", { icon: "check", cls: "primary", type: "submit" });
  const form = h("form", { class: "thread-plan-form stack-sm", hidden: true, onsubmit: async (event) => {
    event.preventDefault();
    if (saving || submit.disabled) return;
    problem.hidden = true;
    const checklist = items.value.split("\n").map((item) => item.trim()).filter(Boolean);
    const failure = !checklist.length ? "Aggiungi almeno un passo."
      : checklist.length > 24 ? "Il piano può contenere fino a 24 passi."
      : checklist.some((item) => item.length > 300) ? "Ogni passo può contenere fino a 300 caratteri." : "";
    if (failure) {
      problem.hidden = false;
      problem.textContent = tr(failure);
      items.focus();
      return;
    }
    saving = submit.disabled = true;
    try {
      await api(`${apiRoot}/plans`, { method: "POST", body: { name: name.value, agentId: agent.value, items: checklist } });
      form.reset();
      form.hidden = true;
      await refresh();
      toast("Piano creato");
    } catch (error) {
      problem.hidden = false;
      problem.textContent = tr(error.message);
    } finally {
      saving = false;
      submit.disabled = !agent.options.length;
    }
  } },
  field("Nome del piano", name), field("Agente", agent),
  field("Checklist", items, "Scrivi un passo per riga, nell’ordine in cui va eseguito."), problem,
  h("div", { class: "thread-plan-actions" }, btn("Annulla", { cls: "ghost", onclick: () => {
    form.hidden = true;
    noPlans.hidden = Boolean(active.children.length || past.children.length);
    add.hidden = !agent.options.length;
    add.focus();
  } }), submit));
  const add = btn("Nuovo piano", { icon: "plus", cls: "sm primary", onclick: () => {
    form.hidden = !form.hidden;
    noPlans.hidden = !form.hidden || Boolean(active.children.length || past.children.length);
    add.hidden = true;
    name.focus();
  } });
  const view = panel({ icon: "list", title: "Piani", cls: "thread-plans-panel", actions: add }, form, dependencyTree, active, noPlans, history);
  let agentsSignature = "", dependencySignature = "";
  const closeButton = (plan) => {
    let armed = false, busy = false;
    return btn("Chiudi piano", { icon: "stop", cls: "sm ghost", onclick: async (event) => {
      if (busy) return;
      const button = event.currentTarget;
      const label = button.querySelector("span");
      if (!armed) {
        armed = true;
        button.classList.add("danger");
        label.textContent = tr("Conferma chiusura");
        return;
      }
      busy = button.disabled = true;
      try {
        await api(`${apiRoot}/plans/${plan.id}/close`, { method: "POST", body: { revision: plan.revision } });
        await refresh();
        toast("Piano chiuso");
      } catch (error) {
        toast(error.message, true);
        await refresh();
      } finally { busy = button.disabled = false; }
    } });
  };
  const card = (plan, old, isOpen) => {
    const [status, cls] = threadPlanStatus(plan);
    const reasoned = new Set(plan.tasksWithReasoning.map((item) => item.id));
    const taskRow = (item, index = -1) => {
      const done = index >= 0 && index < plan.done;
      const next = index + 1 === plan.next;
      const waiting = index === plan.done && Boolean(plan.waitingOn?.length);
      const title = done ? "Passo completato" : next ? "Passo corrente" : index < 0 ? "Passo rimosso" : waiting ? "In attesa" : "Passo da fare";
      return h("li", { class: `thread-plan-step${done ? " done" : ""}${next ? " next" : ""}`, "data-task": item.id, "aria-current": next ? "step" : null },
        h("span", { class: "thread-plan-mark", title, "aria-label": title }, done ? icon("check") : index < 0 ? icon("minus") : raw(String(index + 1))),
        h("span", { class: "thread-plan-text" }, raw(item.text),
          waiting ? h("small", { class: "thread-dependency-note" }, plan.waitingOn.some((edge) => edge.status === "unavailable")
            ? "Prerequisito non disponibile" : "In attesa di un prerequisito") : null),
        reasoned.has(item.id) ? btn("", { icon: "bulb", cls: "sm ghost", title: tr("Ragionamento del passo: {step}", { step: item.text }), href: threadPlanLink(threadId, "ragionamento", plan.id, item.id) }) : null);
    };
    const removed = plan.tasksWithReasoning.filter((item) => !plan.items.some(({ id }) => id === item.id));
    return h("details", { class: "thread-plan", open: old ? old.open : isOpen, "data-plan": plan.id },
      h("summary", {},
        h("span", { class: "thread-plan-title" }, h("strong", {}, raw(plan.name)), h("small", {}, raw(plan.agentName))),
        h("span", { class: "thread-plan-progress" }, h("span", {}, raw(tr("{done} di {total}", { done: plan.done, total: plan.items.length }))), tag(status, cls)),
        icon("next", "thread-turn-chev")),
      h("div", { class: "thread-plan-body" },
        plan.blockedReason ? h("p", { class: "notice warn" }, raw(plan.blockedReason)) : null,
        h("ol", { class: "thread-plan-checklist", "aria-label": "Checklist" }, plan.items.map(taskRow)),
        removed.length ? h("div", {}, h("h4", { class: "label" }, "Passi rimossi"), h("ul", { class: "thread-plan-checklist" }, removed.map((item) => taskRow(item)))) : null,
        isOpen && plan.canClose ? h("div", { class: "thread-plan-actions" }, closeButton(plan)) : null));
  };
  let selected = "";
  const draw = (detail, params) => {
    const plans = detail.plans || [];
    const open = plans.filter((plan) => ["active", "blocked"].includes(plan.status));
    const closed = plans.filter((plan) => !open.includes(plan));
    const renderCards = (slot, records, isOpen) => keyedChildren(slot, records.map((plan) => ({
      key: plan.id, sig: JSON.stringify([plan.revision, plan.agentName, plan.canClose, plan.waitingOn, plan.tasksWithReasoning.map(({ id }) => id)]), build: (old) => card(plan, old, isOpen),
    })), () => false);
    const dependencies = JSON.stringify(plans.map(({ id, revision, agentName, waitingOn }) => [id, revision, agentName, waitingOn]));
    if (dependencySignature !== dependencies) {
      dependencySignature = dependencies;
      const focused = dependencyRoots.contains(document.activeElement) ? document.activeElement.getAttribute("href") : null;
      const tree = threadDependencyTree(threadId, plans);
      dependencyTree.hidden = !tree;
      dependencyRoots.replaceChildren(...(tree ? [tree] : []));
      if (focused) [...dependencyRoots.querySelectorAll("a")].find((link) => link.getAttribute("href") === focused)?.focus({ preventScroll: true });
    }
    renderCards(active, open, true);
    renderCards(past, closed, false);
    noPlans.hidden = plans.length > 0 || !form.hidden;
    history.hidden = !closed.length;
    const agents = detail.planAgents || [];
    const options = JSON.stringify(agents);
    if (options !== agentsSignature) {
      agentsSignature = options;
      const previous = agent.value;
      agent.replaceChildren(...agents.map(({ id, name }) => h("option", { value: id, selected: previous === id }, raw(name))));
    }
    add.hidden = !agents.length || !form.hidden;
    submit.disabled = saving || !agents.length;
    const planId = params.get("plan"), taskId = params.get("task");
    const selection = `${planId}:${taskId || ""}`;
    if (planId && selected !== selection) {
      const found = [...view.querySelectorAll("[data-plan]")].find((node) => node.dataset.plan === planId);
      const row = taskId && [...(found?.querySelectorAll("[data-task]") || [])].find((node) => node.dataset.task === taskId);
      if (found && (!taskId || row)) {
        selected = selection;
        found.open = true;
        if (row) row.classList.add("selected");
        requestAnimationFrame(() => (row || found.querySelector("summary")).scrollIntoView({ block: "nearest" }));
      }
    }
  };
  return { view, draw };
}

function threadTaskPanel(threadId, apiRoot, isCurrent) {
  const content = h("div", { class: "stack-sm" });
  const view = panel({ icon: "bulb", title: "Ragionamento del passo", cls: "thread-task-panel" }, content);
  const steps = h("div", { class: "steps-log thread-task-steps" });
  let cursor = null, loading = false, paged = false;
  const older = btn("Carica i passi precedenti", { icon: "clock", cls: "sm ghost", onclick: () => load(cursor) });
  older.hidden = true;
  const events = new Map();
  const title = h("h3", { class: "thread-task-title" });
  const back = h("div", { class: "thread-task-links" });
  const nothing = empty("bulb", "Nessun ragionamento registrato per questo passo.");
  const error = h("p", { class: "err-text", role: "alert", hidden: true });
  content.append(back, title, error, nothing, steps, older);
  let target = null;
  async function load(before = null) {
    if (!target || loading || !isCurrent(target)) return;
    loading = older.disabled = true;
    const { plan, task } = target;
    try {
      const url = `${apiRoot}/plans/${encodeURIComponent(plan)}/tasks/${encodeURIComponent(task)}${before ? `?before=${before}` : ""}`;
      const data = await api(url);
      if (!isCurrent(target)) return;
      error.hidden = true;
      const href = threadPlanLink(threadId, "piani", plan, task);
      back.replaceChildren(btn(raw(data.plan.name), { icon: "back", cls: "sm ghost", href }),
        btn("Tutti i turni", { cls: "sm ghost", href: `${threadHref(threadId)}/ragionamento` }));
      title.textContent = data.task.text;
      for (const entry of data.events) events.set(entry.seq, entry);
      if (before || !paged) cursor = data.next;
      if (before) paged = true;
      older.hidden = !cursor;
      nothing.hidden = Boolean(events.size);
      const turns = Map.groupBy([...events.values()].sort((a, b) => b.seq - a.seq), (event) => event.traceId);
      keyedChildren(steps, [...turns].map(([traceId, entries]) => ({
        key: traceId, sig: JSON.stringify([entries[0].startedAt, entries.map(({ seq }) => seq)]),
        build: (old) => {
          const expanded = new Set([...(old?.querySelectorAll("details[open][data-seq]") || [])].map((step) => step.dataset.seq));
          const startedAt = entries[0].startedAt;
          const stamp = startedAt ? Date.parse(startedAt) : entries.at(-1).step.at;
          return h("section", { class: "thread-task-event" },
            h("div", { class: "thread-task-meta" }, h("time", { datetime: new Date(stamp).toISOString() }, raw(fmtTime(stamp, true))),
              startedAt ? btn("Turno", { icon: "external", cls: "sm ghost", href: `#/agent/${data.plan.agentId}/ragionamento/${traceId}` }) : null),
            h("div", { class: "steps-log" }, entries.map(({ seq, step }) => {
              const row = stepEl(step, stamp);
              row.dataset.seq = String(seq);
              if (row.tagName === "DETAILS") row.open = expanded.has(row.dataset.seq);
              return row;
            })));
        },
      })));
    } catch (failure) {
      if (!isCurrent(target)) return;
      error.hidden = false;
      error.textContent = tr(failure.message);
      if (failure.status === 403 || failure.status === 404) {
        events.clear();
        steps.replaceChildren();
        title.textContent = "";
        back.replaceChildren();
        older.hidden = nothing.hidden = true;
      }
    } finally { loading = older.disabled = false; }
  }
  return { view, open: (plan, task) => { target = { plan, task }; nothing.hidden = true; return load(); }, refresh: load };
}

function threadTurn(trace, open, threadId) {
  const startedAt = Date.parse(trace.startedAt);
  const steps = h("div", { class: "steps-log" });
  let lastHidden = false;
  const addStep = (step) => {
    if (step.type === "thinking" && step.hidden && lastHidden) return;
    lastHidden = step.type === "thinking" && Boolean(step.hidden);
    steps.querySelector(".empty")?.remove();
    steps.prepend(stepEl(step, startedAt));
  };
  (trace.steps || []).forEach(addStep);
  if (!(trace.steps || []).length) steps.append(empty("info", trace.status === "running" ? "In attesa del primo passo…" : "Nessun passo intermedio: ha risposto direttamente."));
  const [label, cls] = TRACE_STATUS[trace.status] || [trace.status, ""];
  const answer = trace.status === "error"
    ? h("p", { class: "err-text" }, raw(trace.error || ""))
    : h("div", { class: "answer" }, trace.output ? raw(trace.output) : trace.status === "running" ? "…" : "(niente)");
  const tokens = Number(trace.tokensIn || 0) || Number(trace.tokensOut || 0)
    ? raw(tr("{in} in · {out} out", { in: shortTokens(trace.tokensIn || 0), out: shortTokens(trace.tokensOut || 0) })) : null;
  const card = h("details", { class: `thread-turn${trace.status === "running" ? " live" : ""}`, open: open || trace.status === "running", "data-agent": trace.agentId, "data-trace": trace.id },
    h("summary", {},
      avatar({ id: trace.agentId, name: trace.agentName, color: trace.color }, "xs"),
      h("span", { class: "thread-turn-who" },
        h("b", {}, raw(trace.agentName)),
        h("span", { class: "thread-meta" }, raw([tr(TRACE_KIND[trace.kind] || trace.kind), fmtTime(trace.startedAt, true), duration(trace), (trace.steps || []).length === 1 ? tr("1 passo") : tr("{count} passi", { count: (trace.steps || []).length })].join(" · ")))),
      h("span", { class: "badges" }, tag(label, cls), tokens ? h("span", { class: "thread-meta" }, tokens) : null),
      icon("next", "thread-turn-chev")),
    h("div", { class: "thread-turn-body" },
      h("h3", { class: "label" }, trace.status === "pass" ? "Risposta (ha deciso di passare)" : "Risposta"),
      answer,
      trace.planTasks?.length ? h("div", { class: "thread-task-links thread-turn-plan-links" }, trace.planTasks.map(({ planId, taskId, text }) =>
        btn(raw(text), { icon: "list", cls: "sm ghost", href: threadPlanLink(threadId, "piani", planId, taskId) }))) : null,
      h("h3", { class: "label" }, "Passi, dal più recente"),
      steps,
      h("div", { class: "thread-turn-foot" },
        trace.model ? tag(modelLabel(trace.model, { short: true })) : null,
        btn("Contesto e istruzioni", { icon: "eye", cls: "sm ghost", href: `#/agent/${trace.agentId}/ragionamento/${trace.id}` }))));
  card.addStep = addStep;
  return card;
}

/** What a turn shows once it is over; while it runs its steps arrive live and do not redraw it. */
function turnSig(trace) {
  return JSON.stringify([trace.status, trace.output || "", trace.error || "", trace.tokensIn || 0, trace.tokensOut || 0, trace.endedAt || "", trace.status === "running" ? 0 : (trace.steps || []).length, trace.agentName, trace.model || "", trace.planTasks || []]);
}

async function renderThreadPage(id) {
  let key = location.hash;
  const apiRoot = `/api/threads/${encodeURIComponent(id)}`;
  const params = () => new URLSearchParams(location.hash.split("?")[1] || "");
  const back = S.threadBack || "#/thread/attivi";
  const known = S.threadNames?.get(id);
  shell([
    btn("Thread", { icon: "back", href: back, cls: "ghost sm back-link thread-back" }),
    h("div", { class: "page-head" }, h("div", { class: "page-title" }, known ? h("h1", {}, raw(known.name)) : skeletonLine("sk-thread-title"), known ? h("p", {}, raw(threadPlace(known))) : skeletonLine("sk-caption"))),
    h("div", { class: "thread-sum" }, skeletonLine("sk-thread-sum")),
    h("div", { class: "loading-skeleton thread-skeleton", "aria-busy": "true", "aria-label": tr("Caricamento") },
      Array.from({ length: 3 }, () => h("div", { class: "thread-turn sk-turn" }, skeletonLine("sk-avatar"), h("span", { class: "stack-sm grow" }, skeletonLine("sk-label"), skeletonLine("sk-caption"))))),
  ], { title: known?.name || "Thread", back });
  let detail = null;
  let failed = "";
  try { detail = await api(apiRoot); }
  catch (error) { failed = error.message; }
  if (location.hash !== key) return;
  if (!detail) {
    shell([
      btn("Thread", { icon: "back", href: back, cls: "ghost sm back-link thread-back" }),
      panel({ icon: "alert", title: "Thread non trovato", hint: failed || "" }),
    ], { title: "Thread", back });
    return;
  }
  const manage = S.data?.currentUser?.role === "owner" || S.data?.access?.canManage;
  let only = "";
  let traces = [];
  let thread = detail.thread;
  const list = h("div", { class: "thread-turns" });
  const listEmpty = empty("bulb", "Nessun turno in questo thread, per ora.");
  const chipsSlot = h("div", {});
  const sum = h("div", { class: "thread-sum" });
  const flowsSlot = h("div", {});
  const title = h("div", {});
  const place = h("p", {});
  const linkSlot = h("div", { class: "page-actions" });
  const toggleAll = btn("Apri tutti", { icon: "layers", cls: "sm ghost", onclick: (event) => {
    const cards = [...list.children].filter((card) => !card.hidden);
    const opening = cards.some((card) => !card.open);
    for (const card of cards) card.open = opening;
    event.currentTarget.querySelector("span").textContent = tr(opening ? "Chiudi tutti" : "Apri tutti");
  } });
  const reasoning = panel({ icon: "bulb", title: "Ragionamento", hint: "Ogni turno, dal più recente.", actions: toggleAll }, chipsSlot, list, listEmpty);
  const hint = reasoning.querySelector(".panel-title p");
  const plans = threadPlansPanel(id, apiRoot, () => refresh());
  const taskPanel = threadTaskPanel(id, apiRoot, ({ plan, task }) =>
    location.hash === key && route()[3] === "ragionamento" && params().get("plan") === plan && params().get("task") === task);
  const setReasoningView = () => {
    const query = params();
    const task = route()[3] === "ragionamento" && query.has("plan") && query.has("task");
    reasoning.hidden = task;
    taskPanel.view.hidden = !task;
  };
  const workspace = sectionWorkspace({ title: thread.thread ? "Thread" : "Canale", base: threadHref(id), current: route()[3] || "ragionamento", phoneSwitch: true,
    entries: [
      ["ragionamento", "Ragionamento", "bulb", "Ogni turno, dal più recente.", [reasoning, taskPanel.view]],
      ["piani", "Piani", "list", "Checklist", [plans.view]],
    ], onSelect: () => {
      key = location.hash;
      setReasoningView();
      app.querySelector(".appbar a.icon-btn")?.setAttribute("href", back);
    } });
  const sigs = { agents: "", flows: "", manage: "", head: "" };
  const draw = (next) => {
    thread = next.thread;
    traces = next.traces;
    const agents = [...new Map(traces.map((trace) => [trace.agentId, { id: trace.agentId, name: trace.agentName, color: trace.color }])).values()];
    const head = JSON.stringify([thread.name, threadPlace(thread), thread.link, thread.kind, thread.thread, thread.closed, manage]);
    if (head !== sigs.head && !threadBusy(title)) {
      sigs.head = head;
      title.replaceChildren(threadName(thread, { link: false, heading: true, onrenamed: (name) => {
        const appTitle = app.querySelector(".appbar h1, .appbar .title");
        if (appTitle) appTitle.textContent = name;
      } }));
      place.textContent = threadPlace(thread);
      linkSlot.replaceChildren(...[
        thread.link ? btn(thread.kind === "slack" ? "Apri su Slack" : "Apri su Discord", { icon: "external", cls: "ghost", href: thread.link, target: "_blank" }) : null,
        thread.app ? btn("Apri la chat", { icon: "chat", cls: "primary", href: `#/chat/${thread.id}` }) : null,
        btn("Scarica OpenTelemetry", { icon: "download", cls: "ghost", onclick: () => downloadOtlp(`${apiRoot}/otlp`, `thread-${String(thread.id).replace(/[^\w.-]+/g, "-")}.otlp.json`) }),
        (manage || thread.app) && thread.thread && !thread.closed ? btn("Chiudi", { icon: "stop", cls: "ghost", onclick: () => guard(api("/api/threads/close", { method: "POST", body: { id: thread.id } }), "Thread chiuso").then(() => refresh()) }) : null,
      ].filter(Boolean));
      linkSlot.hidden = !linkSlot.children.length;
      const appTitle = app.querySelector(".appbar h1, .appbar .title");
      if (appTitle) appTitle.textContent = thread.name;
    }
    const live = thread.flows.filter((flow) => flow.status === "active");
    const tokensIn = traces.reduce((total, trace) => total + Number(trace.tokensIn || 0), 0);
    const tokensOut = traces.reduce((total, trace) => total + Number(trace.tokensOut || 0), 0);
    sum.replaceChildren(
      h("span", {}, h("b", {}, raw(String(traces.length))), tr(traces.length === 1 ? "turno" : "turni")),
      h("span", {}, h("b", {}, raw(String(agents.length))), tr(agents.length === 1 ? "agente" : "agenti")),
      h("span", {}, h("b", {}, raw(shortTokens(tokensIn))), tr("in")),
      h("span", {}, h("b", {}, raw(shortTokens(tokensOut))), tr("out")),
      ...[thread.closed ? tag("Chiuso") : live.length ? tag("In corso", "agent") : null].filter(Boolean));
    const flows = threadSig(live);
    if (flows !== sigs.flows && !threadBusy(flowsSlot)) {
      sigs.flows = flows;
      flowsSlot.replaceChildren(...(live.length ? [panel({ icon: "spark", title: "Al lavoro adesso" }, h("div", { class: "thread-flows" }, live.map((flow) => threadFlow({ ...flow, channelId: thread.id }))))] : []));
    }
    threadUsagePaint(flowsSlot, [thread]);
    const team = JSON.stringify(agents);
    if (team !== sigs.agents) {
      sigs.agents = team;
      if (only && !agents.some((agent) => agent.id === only)) only = "";
      chipsSlot.replaceChildren(...(agents.length > 1 ? [h("div", { class: "chips thread-who", role: "group", "aria-label": tr("Agenti") },
        [{ id: "", name: tr("Tutti") }, ...agents].map((agent) => h("button", { type: "button", class: `chip${agent.id === only ? " on" : ""}`, "aria-pressed": String(agent.id === only), onclick: (event) => {
          only = agent.id;
          for (const chip of event.currentTarget.parentElement.children) { chip.classList.toggle("on", chip === event.currentTarget); chip.setAttribute("aria-pressed", String(chip === event.currentTarget)); }
          for (const card of list.children) card.hidden = Boolean(only) && card.dataset.agent !== only;
        } }, agent.id ? avatar(agent, "xs") : null, raw(agent.name))))] : []));
    }
    const first = !list.children.length;
    keyedChildren(list, traces.map((trace, index) => ({
      key: trace.id,
      sig: turnSig(trace),
      build: (old) => threadTurn(trace, old ? old.open : first ? index < 2 : true, id),
    })), () => false);
    for (const card of list.children) card.hidden = Boolean(only) && card.dataset.agent !== only;
    if (traces.length) listEmpty.remove();
    else list.after(listEmpty);
    toggleAll.hidden = traces.length <= 2;
    if (hint) hint.textContent = tr(traces.length >= 60 ? "Gli ultimi 60 turni, dal più recente." : "Ogni turno, dal più recente.");
    plans.draw(next, params());
  };
  draw(detail);
  shell([
    btn("Thread", { icon: "back", href: back, cls: "ghost sm back-link thread-back" }),
    h("div", { class: "page-head" }, h("div", { class: "page-title" }, title, place), linkSlot),
    sum,
    flowsSlot,
    workspace,
  ], { title: thread.name, back });
  if (!taskPanel.view.hidden) void taskPanel.open(params().get("plan"), params().get("task"));
  let loading = false;
  let again = false;
  const refresh = async () => {
    if (loading) { again = true; return; }
    loading = true;
    try {
      const next = await api(apiRoot);
      if (location.hash === key && list.isConnected) {
        draw(next);
        if (!taskPanel.view.hidden) void taskPanel.refresh();
      }
    } catch (error) {
      if ((error.status === 403 || error.status === 404) && location.hash === key && list.isConnected) {
        shell([btn("Thread", { icon: "back", href: back, cls: "ghost sm back-link thread-back" }),
          panel({ icon: "alert", title: "Thread non trovato", hint: error.message })], { title: "Thread", back });
      }
    }
    finally {
      loading = false;
      if (again) { again = false; void refresh(); }
    }
  };
  S.threadsRefresh = () => {
    if (location.hash !== key || !list.isConnected) return false;
    void refresh();
    return true;
  };
  S.live = (entry) => {
    if (entry.type !== "trace") return;
    if (entry.event === "step" && entry.channelId === thread.id) {
      list.querySelector(`[data-trace="${CSS.escape(String(entry.traceId))}"]`)?.addStep?.(entry.step);
      if (entry.step.planTask || String(entry.step.name || "").startsWith("thread_plan_")) {
        if (!S.threadPlanReload) S.threadPlanReload = setTimeout(() => {
          S.threadPlanReload = null;
          if (location.hash === key && list.isConnected) void refresh();
        }, 600);
      }
    }
    if ((entry.event === "start" || entry.event === "end") && entry.trace?.channelId === thread.id) {
      clearTimeout(S.threadReload);
      S.threadReload = setTimeout(() => { if (location.hash === key) void refresh(); }, entry.event === "end" ? 600 : 200);
    }
  };
  // The live events carry the turns; a slow check catches a session that starts or stops without one.
  S.timers.push(setInterval(() => { if (!document.hidden) void refresh(); }, 15000));
}

async function render() {
  closeAccountMenu();
  if (!S.data) return;
  let [page] = route();
  if (page === "domini") {
    history.replaceState(null, "", "#/settings/domini");
    page = "settings";
  }
  if (page === "contesto") {
    const file = route()[1];
    history.replaceState(null, "", `#/brain/contesto${file ? `/${file}` : ""}`);
    page = "brain";
  }
  // A preview space opens on its first agent's chat: the company came to talk to its agents.
  if (S.data.preview && page === "agenti" && !location.hash.replace(/^#\/?/, "") && S.data.agents[0]) {
    history.replaceState(null, "", `#/agent/${S.data.agents[0].id}/chat`);
    page = "agent";
  }
  if (page === "app") {
    const query = location.hash.split("?")[1];
    history.replaceState(null, "", `#/settings/app${query ? `?${query}` : ""}`);
    page = "settings";
  }
  S.live = null;
  if (page === "agent") await renderAgent();
  else if (page === "banco") await renderDashboard();
  else if (page === "agenti") renderAgents();
  else if (page === "new") renderNew();
  else if (page === "importa") renderImport();
  else if (page === "archivio") renderRoutineArchive();
  else if (page === "brain") renderBrain();
  else if (page === "thread") await renderThreads();
  else if (page === "artefatti") renderArtifacts();
  else if (page === "settings") renderSettings();
  else if (page === "salotto") renderSalotto();
  else if (page === "chat") {
    const id = route()[1] || "";
    if (/^web-t-[a-f0-9]{12}$/.test(id)) await renderAppThread(id);
    else if (id === "new") await renderChatNew();
    else { S.threadFilter = { ...(S.threadFilter || { q: "" }), kind: "web" }; history.replaceState(null, "", "#/thread/attivi"); await renderThreads(); }
  }
  else renderAgents();
}

document.documentElement.lang = LANG;
document.title = "Cora · Computer-Operating Resident Agents";

/** While the state loads, the page being opened in outline: its own name, not always the agents page. */
const BOOT_TITLES = { thread: "Thread", agenti: "Agenti", agent: "Agente", new: "Nuovo agente", importa: "Importa agente", salotto: "Salotto", banco: "Banco", contesto: "Contesto", brain: "Brain", artefatti: "Artefatti", domini: "Impostazioni", settings: "Impostazioni", archivio: "Archivio" };

function bootSkeleton() {
  const [section] = route();
  const title = BOOT_TITLES[section] || "Agenti";
  if (title === "Agenti") {
    const heading = pageHead("Agenti"); heading.classList.add("agents-page-head");
    const toggles = () => [btn("Per agente", { icon: "users", cls: "agent-usage-toggle", disabled: true }), btn("", { icon: "swap", title: "Alterna consumi e quote", cls: "ghost usage-toggle", disabled: true })];
    return [[
      heading,
      h("div", { class: "usage-overview" }, usageOverviewMode() === "quotas"
        ? panel({ icon: "chart", title: "Quote e saldi", hint: "Aggiornamento ogni minuto.", cls: "subscription-usage", actions: toggles() }, skeleton("quotas"))
        : panel({ icon: "chart", title: "Consumi globali", actions: toggles() }, skeleton("heat"))),
      panel({ icon: "users", title: "Gli agenti", cls: "agent-roster", actions: btn("", { icon: "plus", title: "Nuovo agente", cls: "primary only-icon", disabled: true }) }, skeleton()),
    ], title];
  }
  if (section === "banco") {
    const open = BANCO_TABS.some(([key]) => key === route()[1]) ? route()[1] : "panoramica";
    return [[h("nav", { class: "tabs banco-tabs", "aria-hidden": "true" }, BANCO_TABS.map(([key, label, name]) => h("a", { class: key === open ? "active" : "" }, icon(name), h("span", {}, label)))), panel({}, skeleton("rows", 4))], title];
  }
  if (section === "salotto" || section === "agent") return [[pageHead(title, skeletonLine("sk-caption")), skeleton("chat", 4)], title];
  return [[pageHead(title, skeletonLine("sk-caption")), panel({}, skeleton("rows", 4)), panel({}, skeleton("rows", 3))], title];
}

async function boot() {
  const [outline, title] = bootSkeleton();
  shell(outline, { title });
  const me = await fetch("/api/me", { credentials: "same-origin" }).then((response) => response.json()).catch(() => ({}));
  S.cloud = me.cloud || null;
  if (!me.authed) return renderLogin();
  try {
    await loadState();
    S.activity = await api("/api/activity");
  } catch (error) {
    if (error.message === "login richiesto") return;
    app.replaceChildren(h("div", { class: "login" }, h("p", {}, tr("Errore: {error}", { error: tr(error.message) }))));
    return;
  }
  connectEvents();
  render();
  navigator.serviceWorker?.register(panelWorker).catch(() => {});
}

// A tapped notification opens the right chat in the running app.
navigator.serviceWorker?.addEventListener("message", (event) => {
  if (event.data?.type === "open") location.hash = new URL(event.data.url).hash || "#/";
});

// Hidden pages drop their live stream: the server then knows nobody is watching and notifies the phone.
document.addEventListener("visibilitychange", async () => {
  if (!S.data) return;
  if (document.hidden) {
    S.events?.close();
    S.events = null;
    return;
  }
  const view = location.hash, keepLogin = subscriptionLoginActive();
  connectEvents();
  await guard(loadState());
  if (location.hash !== view) return;
  if (keepLogin) { refreshSubscriptionViews(); return; }
  if (connectorViewActive()) return;
  if (document.activeElement?.matches("input, textarea, select") || document.querySelector(".chat-input")?.value) return;
  // Back to a page left open across an update (a phone's home-screen app resumes, it does not reload): load the new build.
  if (S.staleBuild) { location.reload(); return; }
  if (route()[0] === "banco" && S.bancoRefresh?.()) return;
  render();
});

// An app, not a page: no pinch or double-tap zoom.
document.addEventListener("gesturestart", (event) => event.preventDefault());
document.addEventListener("touchmove", (event) => {
  if (event.scale !== undefined && event.scale !== 1) event.preventDefault();
}, { passive: false });
window.addEventListener("hashchange", () => render());
window.addEventListener("resize", () => closeAccountMenu());
document.addEventListener("keydown", (event) => { if (event.key === "Escape" && S.accountMenu) closeAccountMenu(true); });
boot();
