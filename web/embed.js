// Embed agent (NOT-117): an agent's public chat inside someone else's page. The visitor is a random key kept by
// this browser (storage partitioned by the site that frames us, which also works where third-party cookies do not).
const TEXTS = {
  en: { send: "Send", message: "Message", placeholder: (n) => `Write to ${n}…`, writing: (n) => `${n} is writing`, hello: (n) => `Hi, I'm ${n}.`, intro: "Ask me anything: I answer here, right away.",
    failed: "The message did not go through. Try again.", noReply: "I could not answer this one. Try again in a moment.", limit: "You have reached today's message limit for this chat.", busy: "Too many conversations right now: try again in a minute.",
    offline: (n) => `${n} is offline right now.`, gone: "This chat is not available.", mark: "Agent on Cora", close: "Close the chat", loading: "Loading chat…", loadFailed: "Could not load the chat. Check your connection and try again.", retry: "Try again", starting: "Starting…",
    lead: "Before we start, leave your details.", leadOptional: "If you like, leave your details so you can be contacted.", name: "Name", email: "Email", phone: "Mobile", optional: "optional",
    need: "Required.", consent: { pre: "I agree to the processing of my details to be contacted, as described in the ", link: "privacy notice", post: ".", plain: "I agree to the processing of my details to be contacted by whoever runs this chat." }, start: "Start the chat", skip: "Skip", note: "They go to whoever runs this chat.", bad: { consent: "To leave your details, tick the consent.", name: "Write your name: letters only, at least 2.", email: "Check the email address, e.g. name@example.com.", "email-domain": "This email domain does not receive mail: check it.", phone: "Check the number: 8 to 15 digits, with the country code if you like.", missing: "Fill in the required fields." }, details: "Fill in the form first.", pw: { title: (n) => `Unlock chat with ${n}`, descLifetime: "One-time payment. You receive an email with your personal access link.", descTimed: (h) => `Pay once for ${h}h of chat access.`, lifetimeBadge: "One-time access", timedBadge: (h) => `${h}h access`, expiredTitle: "Your timed access has ended", expiredDesc: "Purchase a new pass to keep chatting.", emailLabel: "Email for access", emailHint: "Used to send your access link and receipt.", pay: "Pay and unlock", paying: "Opening Stripe…", waiting: "Complete payment in the Stripe tab…", verifyNow: "Check payment", openCheckout: "Open payment page", cancelled: "Payment cancelled. You can try again anytime.", haveAccess: "Already have access?", codePlaceholder: "Paste access code or link", unlock: "Unlock", resendPrompt: "Lost your access email?", resendBtn: "Resend access email", resendSent: "If an active pass matches this email, we sent the access link.", unlockedTitle: "Access unlocked", unlockedEmail: (e) => `Your access link was sent to ${e}.`, unlockedSave: "Save your access code to reopen this chat from any device:", copyCode: "Copy code", copied: "Copied", activeLifetime: "Permanent access active", activeTimed: (r) => `Access active · ${r} left`, lockedPlaceholder: "Unlock access to write…", badCode: "Check the access code or link." }, },
  it: { send: "Invia", message: "Messaggio", placeholder: (n) => `Scrivi a ${n}…`, writing: (n) => `${n} sta scrivendo`, hello: (n) => `Ciao, sono ${n}.`, intro: "Chiedimi pure: ti rispondo qui, subito.",
    failed: "Il messaggio non è partito. Riprova.", noReply: "Non sono riuscito a rispondere. Riprova tra poco.", limit: "Hai raggiunto il limite di messaggi di oggi per questa chat.", busy: "Troppe conversazioni in corso: riprova tra un minuto.",
    offline: (n) => `${n} adesso non è disponibile.`, gone: "Questa chat non è disponibile.", mark: "Agente su Cora", close: "Chiudi la chat", loading: "Caricamento della chat…", loadFailed: "Impossibile caricare la chat. Controlla la connessione e riprova.", retry: "Riprova", starting: "Avvio…",
    lead: "Prima di iniziare, lasciaci i tuoi dati.", leadOptional: "Se vuoi, lasciaci i tuoi dati per essere ricontattato.", name: "Nome", email: "Email", phone: "Cellulare", optional: "facoltativo",
    need: "Campo obbligatorio.", consent: { pre: "Acconsento al trattamento dei miei dati per essere ricontattato, come descritto nell'", link: "informativa privacy", post: ".", plain: "Acconsento al trattamento dei miei dati per essere ricontattato da chi gestisce questa chat." }, start: "Inizia la chat", skip: "Salta", note: "Li riceve chi gestisce questa chat.", bad: { consent: "Per lasciare i tuoi dati serve il consenso.", name: "Scrivi il tuo nome: solo lettere, almeno 2.", email: "Controlla l'indirizzo email, es. nome@esempio.it.", "email-domain": "Questo dominio non riceve email: controlla l'indirizzo.", phone: "Controlla il numero: da 8 a 15 cifre, con il prefisso se vuoi.", missing: "Compila i campi obbligatori." }, details: "Compila prima il modulo.", pw: { title: (n) => `Sblocca la chat con ${n}`, descLifetime: "Pagamento una tantum. Ricevi un'email con il tuo link personale di accesso.", descTimed: (h) => `Paga una volta per ${h} ore di accesso alla chat.`, lifetimeBadge: "Accesso una tantum", timedBadge: (h) => `Accesso ${h}h`, expiredTitle: "Il tuo accesso a tempo è scaduto", expiredDesc: "Acquista un nuovo pass per continuare la conversazione.", emailLabel: "Email per l'accesso", emailHint: "Usata per inviarti il link di accesso e la ricevuta.", pay: "Paga e sblocca", paying: "Apertura Stripe…", waiting: "Completa il pagamento nella scheda Stripe…", verifyNow: "Verifica pagamento", openCheckout: "Apri pagina di pagamento", cancelled: "Pagamento annullato. Puoi riprovare quando vuoi.", haveAccess: "Hai già un accesso?", codePlaceholder: "Incolla codice o link di accesso", unlock: "Sblocca", resendPrompt: "Non trovi l'email di accesso?", resendBtn: "Rimandami l'email", resendSent: "Se esiste un accesso attivo per questa email, abbiamo inviato il link.", unlockedTitle: "Accesso sbloccato", unlockedEmail: (e) => `Abbiamo inviato il link di accesso a ${e}.`, unlockedSave: "Salva questo codice per riaprire la chat da qualsiasi dispositivo:", copyCode: "Copia codice", copied: "Copiato", activeLifetime: "Accesso permanente attivo", activeTimed: (r) => `Accesso attivo · ${r} rimanenti`, lockedPlaceholder: "Sblocca l'accesso per scrivere…", badCode: "Controlla il codice o il link di accesso." }, },
  es: { send: "Enviar", message: "Mensaje", placeholder: (n) => `Escribe a ${n}…`, writing: (n) => `${n} está escribiendo`, hello: (n) => `Hola, soy ${n}.`, intro: "Pregúntame lo que quieras: te respondo aquí mismo.",
    failed: "El mensaje no se ha enviado. Inténtalo de nuevo.", noReply: "No he podido responder. Inténtalo de nuevo en un momento.", limit: "Has alcanzado el límite de mensajes de hoy en este chat.", busy: "Demasiadas conversaciones ahora: inténtalo en un minuto.",
    offline: (n) => `${n} no está disponible ahora.`, gone: "Este chat no está disponible.", mark: "Agente en Cora", close: "Cerrar el chat", loading: "Cargando el chat…", loadFailed: "No se ha podido cargar el chat. Revisa tu conexión e inténtalo de nuevo.", retry: "Reintentar", starting: "Iniciando…",
    lead: "Antes de empezar, déjanos tus datos.", leadOptional: "Si quieres, déjanos tus datos para que te contacten.", name: "Nombre", email: "Email", phone: "Móvil", optional: "opcional",
    need: "Campo obligatorio.", consent: { pre: "Acepto el tratamiento de mis datos para ser contactado, según la ", link: "política de privacidad", post: ".", plain: "Acepto el tratamiento de mis datos para ser contactado por quien gestiona este chat." }, start: "Empezar el chat", skip: "Omitir", note: "Los recibe quien gestiona este chat.", bad: { consent: "Para dejar tus datos, marca el consentimiento.", name: "Escribe tu nombre: solo letras, al menos 2.", email: "Revisa la dirección de email, p. ej. nombre@ejemplo.es.", "email-domain": "Este dominio no recibe correo: revisa la dirección.", phone: "Revisa el número: de 8 a 15 cifras, con el prefijo si quieres.", missing: "Rellena los campos obligatorios." }, details: "Rellena antes el formulario.", pw: { title: (n) => `Desbloquea el chat con ${n}`, descLifetime: "Pago único. Recibirás un correo con tu enlace personal de acceso.", descTimed: (h) => `Paga una vez para ${h} h de acceso al chat.`, lifetimeBadge: "Acceso único", timedBadge: (h) => `Acceso ${h}h`, expiredTitle: "Tu acceso temporal ha expirado", expiredDesc: "Compra un nuevo pase para seguir chateando.", emailLabel: "Email de acceso", emailHint: "Se usa para enviarte tu enlace de acceso y el recibo.", pay: "Pagar y desbloquear", paying: "Abriendo Stripe…", waiting: "Completa el pago en la pestaña de Stripe…", verifyNow: "Verificar pago", openCheckout: "Abrir página de pago", cancelled: "Pago cancelado. Puedes intentarlo de nuevo.", haveAccess: "¿Ya tienes acceso?", codePlaceholder: "Pega tu código o enlace de acceso", unlock: "Desbloquear", resendPrompt: "¿No encuentras tu correo de acceso?", resendBtn: "Reenviar correo", resendSent: "Si existe un acceso activo para ese correo, hemos enviado el enlace.", unlockedTitle: "Acceso desbloqueado", unlockedEmail: (e) => `Enviamos tu enlace de acceso a ${e}.`, unlockedSave: "Guarda este código para reabrir el chat desde cualquier dispositivo:", copyCode: "Copiar código", copied: "Copiado", activeLifetime: "Acceso permanente activo", activeTimed: (r) => `Acceso activo · quedan ${r}`, lockedPlaceholder: "Desbloquea el acceso para escribir…", badCode: "Revisa el código o enlace de acceso." }, },
  de: { send: "Senden", message: "Nachricht", placeholder: (n) => `Schreib ${n}…`, writing: (n) => `${n} schreibt`, hello: (n) => `Hallo, ich bin ${n}.`, intro: "Frag mich, was du willst: Ich antworte hier, sofort.",
    failed: "Die Nachricht wurde nicht gesendet. Versuch es noch einmal.", noReply: "Ich konnte nicht antworten. Versuch es gleich noch einmal.", limit: "Du hast das heutige Nachrichtenlimit für diesen Chat erreicht.", busy: "Gerade zu viele Gespräche: versuch es in einer Minute.",
    offline: (n) => `${n} ist gerade nicht erreichbar.`, gone: "Dieser Chat ist nicht verfügbar.", mark: "Agent auf Cora", close: "Chat schließen", loading: "Chat wird geladen…", loadFailed: "Der Chat konnte nicht geladen werden. Prüfe deine Verbindung und versuche es erneut.", retry: "Erneut versuchen", starting: "Wird gestartet…",
    lead: "Bevor wir anfangen, hinterlass bitte deine Daten.", leadOptional: "Wenn du magst, hinterlass deine Daten, damit man dich kontaktieren kann.", name: "Name", email: "E-Mail", phone: "Handy", optional: "optional",
    need: "Pflichtfeld.", consent: { pre: "Ich willige in die Verarbeitung meiner Daten zur Kontaktaufnahme ein, wie in der ", link: "Datenschutzerklärung", post: " beschrieben.", plain: "Ich willige in die Verarbeitung meiner Daten zur Kontaktaufnahme durch die Person ein, die diesen Chat betreut." }, start: "Chat starten", skip: "Überspringen", note: "Sie gehen an die Person, die diesen Chat betreut.", bad: { consent: "Um deine Daten zu hinterlassen, setz das Häkchen.", name: "Schreib deinen Namen: nur Buchstaben, mindestens 2.", email: "Prüf die E-Mail-Adresse, z. B. name@beispiel.de.", "email-domain": "Diese Domain empfängt keine E-Mails: prüf die Adresse.", phone: "Prüf die Nummer: 8 bis 15 Ziffern, gern mit Ländervorwahl.", missing: "Füll die Pflichtfelder aus." }, details: "Füll zuerst das Formular aus.", pw: { title: (n) => `Chat mit ${n} freischalten`, descLifetime: "Einmalzahlung. Du erhältst eine E-Mail mit deinem persönlichen Zugangslink.", descTimed: (h) => `Einmal zahlen für ${h} Std. Chat-Zugang.`, lifetimeBadge: "Einmaliger Zugang", timedBadge: (h) => `${h} Std. Zugang`, expiredTitle: "Dein Zeitzugang ist abgelaufen", expiredDesc: "Kaufe einen neuen Pass, um weiterzuschreiben.", emailLabel: "E-Mail für den Zugang", emailHint: "Für deinen Zugangslink und die Quittung.", pay: "Bezahlen & freischalten", paying: "Stripe wird geöffnet…", waiting: "Schließe die Zahlung im Stripe-Tab ab…", verifyNow: "Zahlung prüfen", openCheckout: "Zahlungsseite öffnen", cancelled: "Zahlung abgebrochen. Du kannst es jederzeit erneut versuchen.", haveAccess: "Schon Zugang?", codePlaceholder: "Zugangscode oder Link einfügen", unlock: "Freischalten", resendPrompt: "Zugangs-E-Mail nicht gefunden?", resendBtn: "E-Mail erneut senden", resendSent: "Falls ein aktiver Zugang zu dieser E-Mail existiert, haben wir den Link gesendet.", unlockedTitle: "Zugang freigeschaltet", unlockedEmail: (e) => `Dein Zugangslink wurde an ${e} gesendet.`, unlockedSave: "Speichere diesen Code, um den Chat auf jedem Gerät wieder zu öffnen:", copyCode: "Code kopieren", copied: "Kopiert", activeLifetime: "Dauerhafter Zugang aktiv", activeTimed: (r) => `Zugang aktiv · noch ${r}`, lockedPlaceholder: "Zugang freischalten zum Schreiben…", badCode: "Prüf den Zugangscode oder Link." }, },
};
const LANG = (["it", "es", "de"].find((code) => (navigator.language || "").toLowerCase().startsWith(code))) || "en";
const T = TEXTS[LANG];
const TOKEN = (/^\/embed\/([A-Za-z0-9_-]{24})$/.exec(location.pathname) || [])[1] || "";
const BASE = `/embed/${TOKEN}`;

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...children) => { const node = document.createElement(tag); for (const [key, value] of Object.entries(attrs)) { if (key === "class") node.className = value; else if (key.startsWith("on")) node.addEventListener(key.slice(2), value); else node.setAttribute(key, value); } node.append(...children.filter((child) => child !== null && child !== undefined)); return node; };
const escape = (text) => String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
/** A little Markdown, after escaping: paragraphs, lists, bold and code. */
function render(text) {
  return String(text || "").trim().split(/\n{2,}/).map((block) => {
    const inline = (line) => escape(line).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
    const lines = block.split("\n");
    if (lines.every((line) => /^\s*[-*•]\s+/.test(line))) return `<ul>${lines.map((line) => `<li>${inline(line.replace(/^\s*[-*•]\s+/, ""))}</li>`).join("")}</ul>`;
    if (lines.every((line) => /^\s*\d+[.)]\s+/.test(line))) return `<ol>${lines.map((line) => `<li>${inline(line.replace(/^\s*\d+[.)]\s+/, ""))}</li>`).join("")}</ol>`;
    return `<p>${lines.map(inline).join("<br>")}</p>`;
  }).join("");
}

/** This browser's key for this chat; kept in memory only where the site's storage is closed to us. */
function visitorKey() {
  const name = `cora.embed.${TOKEN}`;
  const make = () => { const bytes = new Uint8Array(24); crypto.getRandomValues(bytes); return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
  try {
    let key = localStorage.getItem(name);
    if (!/^[A-Za-z0-9_-]{32,64}$/.test(key || "")) { key = make(); localStorage.setItem(name, key); }
    return key;
  } catch { return (visitorKey.memory ||= make()); }
}

function readAccessToken() {
  const name = `cora.embed.access.${TOKEN}`;
  const params = new URLSearchParams(location.search);
  const fromUrl = String(params.get("access") || "").trim();
  if (/^cp_[A-Za-z0-9_-]{24,64}$/.test(fromUrl)) {
    try { localStorage.setItem(name, fromUrl); } catch {}
    try {
      params.delete("access");
      const clean = `${location.pathname}${params.toString() ? `?${params}` : ""}${location.hash}`;
      history.replaceState(null, "", clean);
    } catch {}
    return fromUrl;
  }
  try { return localStorage.getItem(name) || ""; } catch { return ""; }
}
function saveAccessToken(code) {
  const clean = String(code || "").trim();
  S.accessToken = clean;
  try {
    const name = `cora.embed.access.${TOKEN}`;
    if (clean) localStorage.setItem(name, clean); else localStorage.removeItem(name);
  } catch {}
}
function formatPrice(cents, currency) {
  const cur = String(currency || "eur").toUpperCase();
  const locale = LANG === "it" ? "it-IT" : LANG === "es" ? "es-ES" : LANG === "de" ? "de-DE" : "en-US";
  try { return new Intl.NumberFormat(locale, { style: "currency", currency: cur }).format((Number(cents) || 0) / 100); }
  catch { return `${((Number(cents) || 0) / 100).toFixed(2)} ${cur}`; }
}
function formatRemaining(ms) {
  const totalMin = Math.max(1, Math.ceil((Number(ms) || 0) / 60000));
  const h = Math.floor(totalMin / 60), m = totalMin % 60;
  return h > 0 ? (m > 0 ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

const S = { agent: null, ask: {}, details: { needed: false }, paywall: { enabled: false }, access: { required: false, unlocked: true, expired: false }, accessToken: readAccessToken(), unlockedBanner: null, pendingCheckout: null, messages: [], loading: true, running: false, sending: false, poll: null, accessTick: null, visitor: visitorKey() };
let previewTheme = null;
let faceErrorBound = false;
const ASKED = ["name", "email", "phone"];
// The same rules the server holds (embedFieldProblem in src/embed.js): the form says what is wrong before sending.
const EMAIL = /^[a-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+\/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/i;
const PHONE = /^\+?[0-9(][0-9 ().\/-]{4,22}$/;
const NAME = /^\p{L}[\p{L}\p{M}'’. -]*$/u;
function fieldProblem(key, value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (key === "name") return text.length < 2 || text.length > 80 || !NAME.test(text) || (text.match(/\p{L}/gu) || []).length < 2 ? "name" : "";
  if (key === "email") {
    const [local = "", domain = ""] = text.split("@");
    return text.length > 160 || local.length > 64 || !EMAIL.test(text) || domain.split(".").some((label) => label.length > 63) ? "email" : "";
  }
  if (key === "phone") {
    const digits = text.replace(/\D/g, "");
    return !PHONE.test(text) || text.indexOf("+") > 0 || digits.length < 8 || digits.length > 15 || /^(\d)\1+$/.test(digits) ? "phone" : "";
  }
  return "";
}

const HEADER_OVERRIDE = (() => {
  const value = String(new URLSearchParams(location.search).get("header") || "").trim().toLowerCase();
  if (value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  return null;
})();

const SOURCE_META = (() => {
  const params = new URLSearchParams(location.search);
  const embedded = window.parent !== window;
  const mode = params.get("floating") === "1" ? "floating" : embedded ? "inline" : "direct";
  const fromParam = params.get("page") || "";
  const ref = document.referrer && !document.referrer.startsWith(location.origin + "/embed/") ? document.referrer : "";
  const page = (fromParam || ref).split("#")[0].slice(0, 500);
  const lang = String(navigator.language || "").slice(0, 32);
  return { mode, page, lang };
})();

async function api(path, options = {}) {
  const headers = {
    "x-cora": "1",
    "x-cora-visitor": S.visitor,
    ...(S.accessToken ? { "x-cora-access": S.accessToken } : {}),
    "x-cora-embed-mode": SOURCE_META.mode,
    ...(SOURCE_META.page ? { "x-cora-embed-page": SOURCE_META.page } : {}),
    ...(SOURCE_META.lang ? { "x-cora-embed-lang": SOURCE_META.lang } : {}),
    ...(options.body ? { "content-type": "application/json" } : {}),
  };
  const response = await fetch(`${BASE}${path}`, { credentials: "omit", cache: "no-store", ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || String(response.status)), { status: response.status });
  return data;
}

/** The owner's colours and fonts: the four colours, optional custom fonts, and the shades the chat draws from them. */
const HEX = /^#[0-9a-f]{6}$/i;
const FONT_NAME = /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/;
const SYSTEM_FONTS = {
  "system-ui": 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  "sans-serif": "sans-serif",
  serif: "Georgia, Cambria, serif",
  monospace: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
};
const GOOGLE_FONTS = new Map([
  ["inter", { name: "Inter", weights: "400;500;600;700", fallback: "sans-serif" }],
  ["dm sans", { name: "DM Sans", weights: "400;500;600;700", fallback: "sans-serif" }],
  ["plus jakarta sans", { name: "Plus Jakarta Sans", weights: "400;500;600;700", fallback: "sans-serif" }],
  ["space grotesk", { name: "Space Grotesk", weights: "400;500;600;700", fallback: "sans-serif" }],
  ["chakra petch", { name: "Chakra Petch", weights: "400;500;600;700", fallback: "sans-serif" }],
  ["ibm plex mono", { name: "IBM Plex Mono", weights: "400;500;600;700", fallback: "monospace" }],
  ["jetbrains mono", { name: "JetBrains Mono", weights: "400;500;600;700", fallback: "monospace" }],
  ["space mono", { name: "Space Mono", weights: "400;700", fallback: "monospace" }],
  ["newsreader", { name: "Newsreader", weights: "400;500;600;700", fallback: "serif" }],
  ["playfair display", { name: "Playfair Display", weights: "400;500;600;700", fallback: "serif" }],
  ["syne", { name: "Syne", weights: "500;600;700", fallback: "sans-serif" }],
  ["bricolage grotesque", { name: "Bricolage Grotesque", weights: "400;500;600;700", fallback: "sans-serif" }],
  ["silkscreen", { name: "Silkscreen", weights: "400;700", fallback: "monospace" }],
  ["press start 2p", { name: "Press Start 2P", weights: "", fallback: "monospace" }],
  ["unbounded", { name: "Unbounded", weights: "500;600", fallback: '"Helvetica Neue", Arial, sans-serif' }],
  ["schibsted grotesk", { name: "Schibsted Grotesk", weights: "400;500;600", fallback: '"Helvetica Neue", Arial, sans-serif' }],
]);
const DEFAULT_FONTS = {
  displayFont: GOOGLE_FONTS.get("unbounded"),
  bodyFont: GOOGLE_FONTS.get("schibsted grotesk"),
};
function cleanFont(value) {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return "";
  const lower = text.toLowerCase();
  if (Object.hasOwn(SYSTEM_FONTS, lower)) return lower;
  const known = GOOGLE_FONTS.get(lower);
  if (known) return known.name;
  return text.length >= 2 && text.length <= 50 && FONT_NAME.test(text) && /[A-Za-z]/.test(text) ? text : "";
}
function fontStack(value, role) {
  const font = cleanFont(value);
  if (!font) {
    const def = role === "display" ? DEFAULT_FONTS.displayFont : DEFAULT_FONTS.bodyFont;
    return `"${def.name}", ${def.fallback}`;
  }
  if (Object.hasOwn(SYSTEM_FONTS, font)) return SYSTEM_FONTS[font];
  const known = GOOGLE_FONTS.get(font.toLowerCase());
  return `"${font}", ${known ? known.fallback : "sans-serif"}`;
}
function fontHref(theme = {}) {
  const specs = [], seen = new Set();
  for (const key of ["bodyFont", "displayFont"]) {
    const chosen = cleanFont(theme[key]);
    if (chosen && Object.hasOwn(SYSTEM_FONTS, chosen)) continue;
    const entry = !chosen ? DEFAULT_FONTS[key] : GOOGLE_FONTS.get(chosen.toLowerCase()) || { name: chosen, weights: "" };
    const id = entry.name.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    specs.push(entry);
  }
  if (!specs.length) return "";
  return "https://fonts.googleapis.com/css2?" + specs.map((entry) => `family=${encodeURIComponent(entry.name).replace(/%20/g, "+")}${entry.weights ? `:wght@${entry.weights}` : ""}`).join("&") + "&display=swap";
}
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function applyTheme(theme = {}) {
  const pick = (key, fallback) => (HEX.test(theme[key] || "") ? theme[key] : fallback);
  const accent = pick("accent", "#264cd6"), background = pick("background", "#f5f3ec"), card = pick("card", "#ffffff"), text = pick("text", "#0f1a3d");
  const root = document.documentElement.style;
  const set = (name, value) => root.setProperty(name, value);
  set("--cobalt", accent); set("--paper", background); set("--card", card); set("--ink", text);
  set("--on-accent", luminance(accent) > 0.45 ? "#0f1a3d" : "#ffffff");
  set("--slate", `color-mix(in srgb, ${text} 72%, ${background})`);
  set("--faint", `color-mix(in srgb, ${text} 50%, ${background})`);
  set("--line", `color-mix(in srgb, ${text} 13%, ${background})`);
  set("--display", fontStack(theme.displayFont, "display"));
  set("--body", fontStack(theme.bodyFont, "body"));
  const href = fontHref(theme);
  let link = document.getElementById("em-fonts");
  if (!href) link?.remove();
  else {
    if (!link) {
      link = document.createElement("link");
      link.id = "em-fonts";
      link.rel = "stylesheet";
      document.head.appendChild(link);
    }
    if (link.getAttribute("href") !== href) link.setAttribute("href", href);
  }
  const dark = luminance(background) < 0.2;
  set("--red", dark ? "#ff9b8f" : "#b42318");
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
  const showHeader = HEADER_OVERRIDE !== null ? HEADER_OVERRIDE : theme.showHeader !== false;
  $("pv").classList.toggle("em-no-header", !showHeader);
}
// The panel's preview repaints while the owner picks colours, before they are saved.
window.addEventListener("message", (event) => {
  if (event.origin === location.origin && event.data?.type === "cora-embed-theme") {
    previewTheme = event.data.theme;
    applyTheme(previewTheme);
  }
});

function notice(text) { $("pv-fine").textContent = text || ""; }

/** The compose box opens once the visitor has answered the form, when the owner asks for details. */
function isPaywallLocked() {
  return Boolean(S.paywall?.enabled && !S.access?.unlocked);
}

function syncAccessBar() {
  clearInterval(S.accessTick);
  let bar = document.getElementById("em-access-bar");
  const showTimed = !S.loading && S.paywall?.enabled && S.access?.unlocked && S.access?.mode === "timed" && S.access?.expiresAt > 0;
  if (!showTimed) { bar?.remove(); return; }
  if (!bar) {
    bar = el("div", { class: "em-access-bar", id: "em-access-bar" });
    document.querySelector(".pv-compose")?.prepend(bar);
  }
  const update = () => {
    const left = (S.access?.expiresAt || 0) - Date.now();
    if (left <= 0) {
      clearInterval(S.accessTick);
      S.access = { ...S.access, unlocked: false, expired: true, remainingMs: 0 };
      bar?.remove();
      thread(); compose();
      return;
    }
    bar.textContent = T.pw.activeTimed(formatRemaining(left));
  };
  update();
  S.accessTick = setInterval(update, 30000);
}

function compose() {
  const locked = isPaywallLocked();
  const closed = S.loading || !S.agent?.online || S.details.needed || locked;
  $("pv-input").disabled = closed; $("pv-send").disabled = closed || S.sending;
  $("pv-input").placeholder = S.loading ? "" : locked ? T.pw.lockedPlaceholder : S.details.needed ? T.details : T.placeholder(S.agent?.name || "");
  syncAccessBar();
}

/** The details the owner asks for, before the first message: name, email and mobile, each optional or required. */
function detailsForm() {
  const fields = ASKED.filter((key) => S.ask[key] === "optional" || S.ask[key] === "required");
  const required = fields.some((key) => S.ask[key] === "required");
  const inputs = {}, notes = {};
  const consent = el("input", { type: "checkbox", id: "em-consent", name: "consent", "aria-describedby": "em-error-consent" });
  const consentNote = el("small", { class: "em-field-error", id: "em-error-consent", "aria-live": "polite" });
  const consentBox = el("div", { class: "em-consent" },
    el("label", { for: "em-consent" }, consent,
      S.privacyUrl ? el("span", {}, T.consent.pre, el("a", { href: S.privacyUrl, target: "_blank", rel: "noopener noreferrer" }, T.consent.link), T.consent.post) : el("span", {}, T.consent.plain)),
    consentNote);
  consent.addEventListener("change", () => { if (consent.checked) { consent.removeAttribute("aria-invalid"); consentNote.textContent = ""; } });
  const error = el("p", { class: "em-details-error", role: "alert" });
  const form = el("form", { class: "em-details", novalidate: "", autocomplete: "on" },
    el("p", { class: "em-details-lead" }, required ? T.lead : T.leadOptional),
    ...fields.map((key) => {
      notes[key] = el("small", { class: "em-field-error", id: `em-error-${key}`, "aria-live": "polite" });
      inputs[key] = el("input", { id: `em-field-${key}`, name: key, type: key === "email" ? "email" : key === "phone" ? "tel" : "text", autocomplete: key === "phone" ? "tel" : key,
        inputmode: key === "phone" ? "tel" : key === "email" ? "email" : "text", maxlength: key === "email" ? "160" : key === "phone" ? "24" : "80", "aria-describedby": `em-error-${key}`,
        ...(S.ask[key] === "required" ? { required: "", "aria-required": "true" } : {}) });
      return el("label", { class: "em-field", for: `em-field-${key}` }, el("span", {}, T[key], S.ask[key] === "optional" ? el("small", {}, T.optional) : null), inputs[key], notes[key]);
    }),
    consentBox,
    error,
    el("div", { class: "em-details-actions" },
      el("button", { type: "submit", class: "em-start" }, T.start),
      required ? null : el("button", { type: "button", class: "em-skip", onclick: () => submit(true) }, T.skip)),
    el("p", { class: "em-details-note" }, T.note));
  const mark = (key, problem) => {
    inputs[key].toggleAttribute("aria-invalid", Boolean(problem));
    notes[key].textContent = problem === "missing" ? T.need : problem ? T.bad[problem] || T.failed : "";
  };
  /** What is wrong with one field: empty and required, or not reading right. */
  const check = (key) => {
    const value = inputs[key].value.trim();
    if (!value) return S.ask[key] === "required" ? "missing" : "";
    return fieldProblem(key, value);
  };
  for (const key of fields) {
    inputs[key].addEventListener("blur", () => { if (inputs[key].value.trim()) mark(key, check(key)); });
    inputs[key].addEventListener("input", () => { if (inputs[key].hasAttribute("aria-invalid") && !check(key)) mark(key, ""); });
  }
  const fail = (key) => {
    if (key === "consent") { consent.setAttribute("aria-invalid", ""); consentNote.textContent = T.bad.consent; consent.focus(); return; }
    const field = key === "email-domain" ? "email" : key;
    if (inputs[field]) { mark(field, key); inputs[field].focus(); return; }
    error.textContent = T.bad[key] || T.failed;
  };
  async function submit(skip = false) {
    error.textContent = "";
    if (!skip) {
      const wrong = fields.map((key) => [key, check(key)]).filter(([, problem]) => problem);
      for (const key of fields) mark(key, wrong.find(([name]) => name === key)?.[1] || "");
      if (wrong.length) { inputs[wrong[0][0]].focus(); return; }
      if (fields.some((key) => inputs[key].value.trim()) && !consent.checked) return fail("consent");
    }
    const body = skip ? {} : { ...Object.fromEntries(fields.map((key) => [key, inputs[key].value])), consent: consent.checked };
    const startBtn = form.querySelector(".em-start");
    for (const button of form.querySelectorAll("button")) button.disabled = true;
    if (startBtn && !skip) { startBtn.setAttribute("aria-busy", "true"); startBtn.textContent = T.starting; }
    try {
      const data = await api("/visitor", { method: "POST", body: JSON.stringify(body) });
      S.details = data.details;
      thread(); compose();
      if (!S.details.needed) $("pv-input").focus();
    } catch (failure) {
      if (failure.status === 404) return gone();
      fail(failure.message);
    } finally {
      if (startBtn) { startBtn.removeAttribute("aria-busy"); startBtn.textContent = T.start; }
      for (const button of form.querySelectorAll("button")) button.disabled = false;
    }
  }
  form.addEventListener("submit", (event) => { event.preventDefault(); submit(); });
  return form;
}

function paywallCard() {
  const pw = S.paywall || {};
  const expired = Boolean(S.access?.expired);
  const title = expired ? T.pw.expiredTitle : (pw.title || T.pw.title(S.agent?.name || ""));
  const desc = expired ? T.pw.expiredDesc : (pw.description || (pw.mode === "timed" ? T.pw.descTimed(pw.durationHours || 24) : T.pw.descLifetime));
  const priceText = formatPrice(pw.amountCents, pw.currency);
  const modeText = pw.mode === "timed" ? T.pw.timedBadge(pw.durationHours || 24) : T.pw.lifetimeBadge;

  const emailInput = el("input", { id: "em-pw-email", type: "email", autocomplete: "email", inputmode: "email", maxlength: "160", placeholder: "nome@esempio.it", value: S.access?.email || "" });
  const errorEl = el("p", { class: "em-details-error", role: "alert" });
  const payBtn = el("button", { type: "submit", class: "em-start em-pw-pay" }, T.pw.pay);
  const waitBox = el("div", { class: "em-pw-wait", hidden: "" });
  const waitText = el("p", { class: "em-pw-wait-text" }, T.pw.waiting);
  const verifyBtn = el("button", { type: "button", class: "em-start" }, T.pw.verifyNow);
  const reopenLink = el("a", { class: "em-skip", target: "_blank", rel: "noopener noreferrer" }, T.pw.openCheckout);
  waitBox.append(waitText, el("div", { class: "em-details-actions" }, verifyBtn, reopenLink));

  let pollTimer = 0;
  const stopWait = () => { clearInterval(pollTimer); pollTimer = 0; };
  const checkPending = async (manual = false) => {
    if (!S.pendingCheckout?.sessionId) return;
    if (manual) verifyBtn.disabled = true;
    try {
      const res = await api("/paywall/verify", { method: "POST", body: JSON.stringify({ sessionId: S.pendingCheckout.sessionId }) });
      if (res.paid) {
        stopWait();
        S.pendingCheckout = null;
        if (res.accessCode) saveAccessToken(res.accessCode);
        S.access = res.access;
        S.unlockedBanner = { email: res.email || "", emailStatus: res.emailStatus || "", accessCode: res.accessCode || "" };
        NODES.delete("paywall");
        thread(); compose();
        $("pv-input").focus();
      } else if (res.status === "expired") {
        stopWait();
        S.pendingCheckout = null;
        waitBox.hidden = true;
        payBtn.disabled = false;
        payBtn.textContent = T.pw.pay;
      }
    } catch (err) {
      if (manual) errorEl.textContent = err.message || T.failed;
    } finally {
      if (manual) verifyBtn.disabled = false;
    }
  };
  verifyBtn.addEventListener("click", () => checkPending(true));

  const checkoutForm = el("form", { class: "em-pw-form", novalidate: "" },
    el("label", { class: "em-field", for: "em-pw-email" },
      el("span", {}, T.pw.emailLabel, pw.mode === "timed" ? el("small", {}, T.optional) : null),
      emailInput,
      el("small", { class: "em-pw-hint" }, T.pw.emailHint)),
    errorEl,
    el("div", { class: "em-details-actions" }, payBtn),
    waitBox);

  checkoutForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorEl.textContent = "";
    const email = emailInput.value.trim();
    if (pw.mode === "lifetime" && !email) { errorEl.textContent = T.need; emailInput.focus(); return; }
    if (email && fieldProblem("email", email)) { errorEl.textContent = T.bad.email; emailInput.focus(); return; }
    payBtn.disabled = true;
    payBtn.textContent = T.pw.paying;
    try {
      const res = await api("/paywall/checkout", { method: "POST", body: JSON.stringify({ email }) });
      if (window.self === window.top) {
        location.href = res.checkoutUrl;
        return;
      }
      S.pendingCheckout = { sessionId: res.sessionId, checkoutUrl: res.checkoutUrl };
      reopenLink.href = res.checkoutUrl;
      waitBox.hidden = false;
      window.open(res.checkoutUrl, "_blank", "noopener");
      stopWait();
      pollTimer = setInterval(() => checkPending(false), 2500);
    } catch (err) {
      errorEl.textContent = err.message || T.failed;
      payBtn.disabled = false;
      payBtn.textContent = T.pw.pay;
    }
  });

  const redeemWrap = el("div", { class: "em-pw-redeem", hidden: "" });
  const codeInput = el("input", { type: "text", placeholder: T.pw.codePlaceholder, autocomplete: "off", spellcheck: "false" });
  const codeErr = el("p", { class: "em-details-error", role: "alert" });
  const codeBtn = el("button", { type: "submit", class: "em-start" }, T.pw.unlock);
  const redeemForm = el("form", { class: "em-pw-inline" }, codeInput, codeBtn);
  redeemForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    codeErr.textContent = "";
    const code = codeInput.value.trim();
    if (!code) { codeErr.textContent = T.pw.badCode; codeInput.focus(); return; }
    codeBtn.disabled = true;
    try {
      const res = await api("/paywall/redeem", { method: "POST", body: JSON.stringify({ code }) });
      if (res.accessCode) saveAccessToken(res.accessCode);
      S.access = res.access;
      NODES.delete("paywall");
      thread(); compose();
      $("pv-input").focus();
    } catch (err) {
      codeErr.textContent = err.message || T.pw.badCode;
    } finally {
      codeBtn.disabled = false;
    }
  });
  redeemWrap.append(redeemForm, codeErr);

  if (pw.mode === "lifetime") {
    const resendEmail = el("input", { type: "email", placeholder: "nome@esempio.it", autocomplete: "email" });
    const resendBtn = el("button", { type: "submit", class: "em-skip" }, T.pw.resendBtn);
    const resendMsg = el("p", { class: "em-pw-hint", role: "status" });
    const resendForm = el("form", { class: "em-pw-resend" },
      el("span", { class: "em-pw-hint" }, T.pw.resendPrompt),
      el("div", { class: "em-pw-inline" }, resendEmail, resendBtn),
      resendMsg);
    resendForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      resendMsg.textContent = "";
      const val = resendEmail.value.trim();
      if (!val || fieldProblem("email", val)) { resendMsg.textContent = T.bad.email; return; }
      resendBtn.disabled = true;
      try {
        await api("/paywall/resend", { method: "POST", body: JSON.stringify({ email: val }) });
        resendMsg.textContent = T.pw.resendSent;
      } catch (err) {
        resendMsg.textContent = err.message || T.failed;
      } finally {
        resendBtn.disabled = false;
      }
    });
    redeemWrap.append(resendForm);
  }

  const toggleRedeem = el("button", { type: "button", class: "em-skip em-pw-toggle", onclick: () => { redeemWrap.hidden = !redeemWrap.hidden; if (!redeemWrap.hidden) codeInput.focus(); } }, T.pw.haveAccess);

  return el("section", { class: `em-paywall${expired ? " is-expired" : ""}` },
    el("div", { class: "em-pw-head" },
      el("div", { class: "em-pw-price" }, el("strong", {}, priceText), el("span", { class: "em-pw-badge" }, modeText)),
      el("h2", {}, title),
      el("p", { class: "em-pw-desc" }, desc)),
    checkoutForm,
    el("div", { class: "em-pw-foot" }, toggleRedeem, redeemWrap));
}

function unlockedBannerEl() {
  const b = S.unlockedBanner;
  if (!b) return null;
  const copyBtn = b.accessCode ? el("button", { type: "button", class: "em-skip", onclick: () => navigator.clipboard?.writeText(b.accessCode).then(() => { copyBtn.textContent = T.pw.copied; }) }, T.pw.copyCode) : null;
  return el("div", { class: "em-pw-ok", role: "status" },
    el("strong", {}, T.pw.unlockedTitle),
    b.email && b.emailStatus === "sent" ? el("p", {}, T.pw.unlockedEmail(b.email)) : null,
    b.accessCode ? el("div", { class: "em-pw-code-row" }, el("span", {}, T.pw.unlockedSave), el("code", {}, b.accessCode), copyBtn) : null);
}

const NODES = new Map();
function node(key, make) {
  let item = NODES.get(key);
  if (!item) { item = make(); NODES.set(key, item); }
  return item;
}

function thread() {
  const box = $("pv-thread"), name = S.agent?.name || "";
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const items = [];
  if (!S.messages.length) items.push(node("intro", () => el("section", { class: "pv-intro" }, el("h1", {}, T.hello(name)), el("p", {}, T.intro))));
  for (const message of S.messages) {
    const key = message.id || message.key;
    const item = node(key, () => message.role === "error" ? el("div", { class: "pv-msg failed" }, T.noReply) : el("div", { class: `pv-msg ${message.role === "agent" ? "agent" : "me"}` }));
    if (message.role !== "error" && item.dataset.content !== message.content) { item.innerHTML = render(message.content); item.dataset.content = message.content; }
    items.push(item);
  }
  if (S.unlockedBanner) items.push(node("unlocked", unlockedBannerEl));
  if (S.details.needed) items.push(node("details", detailsForm));
  if (!S.details.needed && isPaywallLocked()) items.push(node("paywall", paywallCard));
  if (S.running || S.sending) items.push(node("writing", () => el("div", { class: "pv-msg agent writing", role: "status" }, el("span", {}, T.writing(name)), el("span", { class: "pv-dots", "aria-hidden": "true" }, el("i"), el("i"), el("i")))));
  items.forEach((item, i) => { if (box.children[i] !== item) box.insertBefore(item, box.children[i] || null); });
  while (box.children.length > items.length) box.lastElementChild.remove();
  const kept = new Set(items);
  for (const [key, item] of NODES) if (!kept.has(item)) NODES.delete(key);
  if (S.messages.length && (atBottom || S.sending)) box.scrollTop = box.scrollHeight;
}

async function load() {
  clearTimeout(S.poll);
  try {
    const data = await api("/messages");
    const local = S.messages.filter((message) => message.key && !data.messages.some((item) => item.role === "visitor" && item.content === message.content && item.at >= message.at - 60000));
    S.messages = [...data.messages, ...local];
    S.running = Boolean(data.running);
    if (data.details) S.details = data.details;
    if (data.access) S.access = data.access;
    thread(); compose();
  } catch (error) {
    if (error.status === 404) return gone();
  }
  if (S.running) S.poll = setTimeout(load, 1500);
}

async function send(text) {
  const value = String(text || "").trim();
  if (!value || S.sending || !S.agent?.online || S.details.needed || isPaywallLocked()) return;
  S.sending = true; $("pv-send").disabled = true; notice("");
  const at = Date.now(), key = `local:${at}`;
  S.messages.push({ key, role: "visitor", content: value, at }); thread();
  try {
    await api("/messages", { method: "POST", body: JSON.stringify({ text: value }) });
    $("pv-input").value = ""; grow();
    S.running = true;
  } catch (error) {
    S.messages = S.messages.filter((message) => message.key !== key);
    if (error.status === 428) S.details = { needed: true };
    if (error.status === 402) S.access = { ...S.access, required: true, unlocked: false, expired: error.message === "paywall_expired" };
    notice(error.status === 428 || error.status === 402 ? "" : error.status === 429 ? T.limit : error.status === 503 ? T.busy : error.status === 409 ? T.offline(S.agent.name) : error.status === 404 ? T.gone : T.failed);
  } finally {
    S.sending = false; compose();
    await load();
  }
}

function setLoading(on) {
  S.loading = Boolean(on);
  $("pv").classList.toggle("em-loading", S.loading);
  $("pv").setAttribute("aria-busy", String(S.loading));
}

function showLoader() {
  NODES.clear();
  const existing = $("em-loader");
  if (existing && existing.parentElement === $("pv-thread") && existing.querySelector(".em-spinner")) {
    const label = $("em-loader-text");
    if (label) label.textContent = T.loading;
  } else {
    $("pv-thread").replaceChildren(
      el("div", { class: "em-loader", id: "em-loader", role: "status", "aria-live": "polite" },
        el("span", { class: "em-spinner", "aria-hidden": "true" }),
        el("span", { class: "em-loader-text", id: "em-loader-text" }, T.loading))
    );
  }
  $("pv-input").disabled = true; $("pv-send").disabled = true;
}

function showLoadError() {
  setLoading(false);
  NODES.clear();
  $("pv-thread").replaceChildren(
    el("div", { class: "em-loader", id: "em-loader", role: "alert" },
      el("p", { class: "em-loader-text" }, T.loadFailed),
      el("button", { type: "button", class: "em-retry", onclick: () => void bootstrap() }, T.retry))
  );
  $("pv-input").disabled = true; $("pv-send").disabled = true;
}

function gone() {
  setLoading(false);
  NODES.clear();
  document.body.classList.add("em-off");
  $("pv-thread").replaceChildren(el("section", { class: "pv-intro" }, el("p", {}, T.gone)));
  $("pv-input").disabled = true; $("pv-send").disabled = true;
}

function grow() { const input = $("pv-input"); input.style.height = "auto"; input.style.height = `${Math.min(160, input.scrollHeight)}px`; }

async function bootstrap() {
  clearTimeout(S.poll);
  document.body.classList.remove("em-off");
  setLoading(true);
  showLoader();
  notice("");
  const [stateRes, msgRes] = await Promise.allSettled([api("/state"), api("/messages")]);
  const errors = [stateRes, msgRes].filter((entry) => entry.status === "rejected").map((entry) => entry.reason);
  if (errors.length) {
    if (errors.some((error) => error?.status === 404)) return gone();
    return showLoadError();
  }
  const state = stateRes.value;
  const data = msgRes.value;
  S.agent = state.agent;
  S.ask = state.ask || {};
  S.paywall = state.paywall || { enabled: false };
  S.privacyUrl = /^https?:\/\//.test(state.privacyUrl || "") ? state.privacyUrl : "";
  applyTheme(previewTheme || state.theme);
  document.title = S.agent.name;
  $("em-name").textContent = S.agent.name;
  $("em-desc").textContent = S.agent.description || "";
  const face = $("em-face");
  if (!faceErrorBound) {
    faceErrorBound = true;
    face.addEventListener("error", () => { face.hidden = true; });
  }
  face.src = S.agent.avatar; face.hidden = false;
  const local = S.messages.filter((message) => message.key && !data.messages.some((item) => item.role === "visitor" && item.content === message.content && item.at >= message.at - 60000));
  S.messages = [...data.messages, ...local];
  S.running = Boolean(data.running);
  if (data.details) S.details = data.details;
  if (data.access) S.access = data.access;
  const qp = new URLSearchParams(location.search);
  const pwState = qp.get("paywall");
  const sessionId = qp.get("session_id") || "";
  let paywallCancelled = false;
  if (pwState === "success" && sessionId) {
    try {
      const verified = await api("/paywall/verify", { method: "POST", body: JSON.stringify({ sessionId }) });
      if (verified.paid) {
        if (verified.accessCode) saveAccessToken(verified.accessCode);
        S.access = verified.access;
        S.unlockedBanner = { email: verified.email || "", emailStatus: verified.emailStatus || "", accessCode: verified.accessCode || "" };
      }
    } catch {}
    try {
      qp.delete("paywall"); qp.delete("session_id");
      history.replaceState(null, "", `${location.pathname}${qp.toString() ? `?${qp}` : ""}${location.hash}`);
    } catch {}
  } else if (pwState === "cancel") {
    paywallCancelled = true;
    try {
      qp.delete("paywall");
      history.replaceState(null, "", `${location.pathname}${qp.toString() ? `?${qp}` : ""}${location.hash}`);
    } catch {}
  }
  setLoading(false);
  if (!S.agent.online) {
    document.body.classList.add("em-off");
    notice(T.offline(S.agent.name));
  } else if (paywallCancelled) {
    notice(T.pw.cancelled);
  }
  thread();
  compose();
  if (S.running) S.poll = setTimeout(load, 1500);
}

async function start() {
  document.documentElement.lang = LANG;
  $("pv-send").textContent = T.send; $("pv-label").textContent = T.message; $("em-mark").textContent = T.mark;
  if (new URLSearchParams(location.search).get("floating") === "1" && window.parent !== window) {
    $("pv").classList.add("em-floating");
    const close = $("em-close");
    close.hidden = false; close.setAttribute("aria-label", T.close); close.title = T.close;
    close.addEventListener("click", () => window.parent.postMessage({ type: "cora-embed-close" }, "*"));
    document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !event.isComposing) window.parent.postMessage({ type: "cora-embed-close" }, "*"); });
  } else {
    $("pv").classList.remove("em-floating");
  }
  if (!TOKEN) return gone();
  await bootstrap();
}

$("pv-input").addEventListener("input", grow);
$("pv-input").addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); send($("pv-input").value); } });
$("pv-form").addEventListener("submit", (event) => { event.preventDefault(); send($("pv-input").value); });
start();
