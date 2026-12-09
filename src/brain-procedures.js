import { searchText } from "./company-brain.js";

/**
 * When an agent hits a wall, the owner's Brain often already says how to get past it:
 * a procedure, or a rule such as "re-authenticate on your own". These helpers find those
 * pages for a failed tool call or for a reply that declares a block, so Cora can put them
 * in front of the agent instead of trusting it to search.
 */

/** Errors worth a lookup: access, credentials, sessions, refusals. */
export const ACCESS_ERROR = /\b(?:auth\w*|reauth\w*|credential\w*|credenzial\w*|rifiutat\w*|refused|rejected|log ?in|login|sign.?in|token\w*|expired|scadut\w+|permission\w*|permess\w+|denied|negat\w+|forbidden|unauthori[sz]ed|not allowed|non autorizzat\w+|invalid_grant|password|session\w*|sessione|keychain|hush|api.?key|access|accesso|401|403)\b/i;

/** A reply that says the work stopped on something the agent could not get past. */
export const BLOCK_WORDS = /\b(?:unverified|blocked|bloccat[oaie]|blocco|cannot (?:access|proceed|continue)|can't (?:access|proceed|continue)|unable to (?:access|authenticate|log ?in)|needs? (?:the )?owner|non (?:sono riuscit[oaie]|riesco|posso) (?:a |ad )?(?:accedere|autenticar\w*|entrare|leggere|proseguire|continuare|verificare)|(?:accesso|autenticazione|login|rinnovo)[^.\n]{0,60}(?:fallit[oa]|negat[oa]|rifiutat[oa]|scadut[oa])|serve (?:ripristinare|riattivare|rifare|il tuo|un tuo|la tua|che tu)|(?:ripristinare|riattivare) (?:l'|l’)?(?:autenticazione|accesso|login|profilo))/i;

/** A path that is simply not there ("ls: cannot access 'x': No such file or directory") is not an access problem. */
const MISSING_PATH = /no such file or directory/i;

/** The output lines that report an access problem. */
const accessLines = (text) => String(text || "").split("\n").filter((line) => ACCESS_ERROR.test(line) && !MISSING_PATH.test(line));

/** The agent's own words, without what it quotes: code, quotation marks, guillemets and quoted lines. */
export const ownWords = (text) => String(text || "")
  .replace(/```[\s\S]*?```/g, " ")
  .replace(/`[^`\n]*`/g, " ")
  .replace(/«[^»\n]*»|“[^”\n]*”|"[^"\n]*"/g, " ")
  .replace(/^\s*>.*$/gm, " ");

/** The words that name a block, in a report as in a declaration. */
const BLOCK_TERM = String.raw`(?:blocked|blockers?|unverified|bloccat[oaie]|blocc(?:o|hi))(?![\p{L}\p{N}])`;
const IT_NEG_BRIDGE = String.raw`(?:è|e'|era|erano|sono|siamo|sia|siano|sarà|saranno|ho|ha|abbiamo|hanno|abbia|abbiano|ci|c['’]è|c['’]erano|esiste|esistono|risulta|risultano|resta|restano|rimane|rimangono|rimast[oaie]|diventa|diventano|costituisce|costituiscono|rappresenta|rappresentano|indica|indicano|segna|segnano|più|ancora|mai|affatto|un[oa]?|il|lo|la|i|gli|le|dei|degli|delle|alcun[oa]?|nessun[oa]?|vero|vera|reale|dichiarat[oaie])`;
const EN_NEG_BRIDGE = String.raw`(?:a|an|any|the|longer|more|actually|really|declared|real|true|still|active|open|known|remaining|further|other)`;

/**
 * Where those words name a state or a quantity, not the agent's own stop: a count
 * ("9 blocked", "0 briefing bloccati"), a table cell ("| blocked | 9 |"), a list value
 * ("- blocked: 9", "blocked (9)") or a negation ("nessun blocco", "non sono più un blocco",
 * "not blocked", "no longer a blocker").
 */
const NOT_A_BLOCK = [
  new RegExp(String.raw`(?<![\p{L}\p{N}])\d+(?:[.,]\d+)?%?\s+(?:[\p{L}_-]+\s+){0,2}${BLOCK_TERM}`, "giu"),
  new RegExp(String.raw`(?:^|[,;(|:]|[-*•]\s)\s*${BLOCK_TERM}\s*(?:[:=]\s*\d+|\(\s*\d+(?:[.,]\d+)?%?\s*\))`, "gimu"),
  new RegExp(String.raw`\|\s*(?:[\p{L}_-]+\s+){0,2}${BLOCK_TERM}\s*\|\s*\d+`, "giu"),
  new RegExp(String.raw`(?<![\p{L}\p{N}])(?:nessun[oa]?|alcun[oa]?|zero|niente)\s+(?:[\p{L}'’]+\s+)?${BLOCK_TERM}`, "giu"),
  new RegExp(String.raw`(?<![\p{L}\p{N}])senza\s+(?:(?:alcun[oa]?|nessun[oa]?|un[oa]?)\s+)?${BLOCK_TERM}`, "giu"),
  new RegExp(String.raw`(?<![\p{L}\p{N}])(?:no|not|never|isn['’]t|aren['’]t|wasn['’]t|weren['’]t)\s+(?:${EN_NEG_BRIDGE}\s+){0,3}${BLOCK_TERM}`, "giu"),
  new RegExp(String.raw`(?<![\p{L}\p{N}])non\s+(?:${IT_NEG_BRIDGE}\s+){0,4}${BLOCK_TERM}`, "giu"),
];

/** The agent's own words with the counts, states and negations of blocks taken out. */
const blockWords = (text) => NOT_A_BLOCK.reduce((words, pattern) => words.replace(pattern, " "), ownWords(text));

const PROCEDURE_KINDS = new Set(["procedure", "decision"]);
const MIN_SCORE = 2;
const STOP = new Set(("error errore errori failed fallito fallita please run command comando output exit with from that this have there your when what will into then than were been only also more none null true false " +
  "della delle dello degli nella nelle sono essere fatto fare come anche ancora quindi perche oppure sulla sullo questo questa quello quella oggi ieri " +
  "the and for not you are was can could should would must cannot during current obtain shell http https home agent work tmp file files line lines code status message messages result results tool tools").split(" "));

/** The distinctive words of a text: no stop words, no numbers, at least four letters. */
export function salientWords(text) {
  const words = searchText(text).split(" ").filter((word) => word.length >= 4 && !/^\d+$/.test(word) && !STOP.has(word));
  return [...new Set(words)].slice(0, 40);
}

/** How many distinctive words of the problem a page carries, and how many of them in its slug or title. */
export function procedureScore(words, page) {
  const head = searchText(page.slug.replace(/-/g, " "), page.title);
  const all = `${head} ${searchText(page.summary || "", page.body || "")}`;
  const has = (text, word) => (word.length >= 6 ? text.includes(word) : new RegExp(`(?:^|\\s)${word}(?:\\s|$)`).test(text));
  const hits = words.filter((word) => has(all, word));
  return { score: hits.length, title: hits.filter((word) => has(head, word)).length, hits };
}

/** Technical tokens shaped like issue keys (letters + digits) that are never issues. */
const NOT_ISSUES = new Set("oauth2 wsl2 http2 http3 node18 node20 node22 node24 sha1 sha256 sha512 md5 base64 utf8 utf16 ec2 rds2 tls1 tls2 tls3 gpt3 gpt4 gpt5 es6 es2022 mp3 mp4 ipv4 ipv6 k8s b2b b2c".split(" "));

/** The issues a page is tied to: REF-68 or 17T-886 in its title, ref68 or 17t886 in its slug. */
export function issueKeys(page) {
  const keys = new Set();
  for (const match of String(page?.title || "").matchAll(/(?<![A-Za-z0-9])([A-Z]{2,5}|\d{1,2}[A-Z]{1,3})-(\d{1,5})(?![A-Za-z0-9])/g)) {
    const key = `${match[1].toLowerCase()}${match[2]}`;
    if (!NOT_ISSUES.has(key)) keys.add(key);
  }
  for (const token of String(page?.slug || "").split("-")) {
    if (/^(?:[a-z]{2,4}|\d{1,2}[a-z]{1,3})\d{1,5}$/.test(token) && !NOT_ISSUES.has(token)) keys.add(token);
  }
  return [...keys];
}

/** Words a page's slug may open with before the project it belongs to: regola-refracto-… is Refracto's. */
const LEADING = /^(?:regola|regole|rule|rules|procedura|procedure|decisione|decision)\s+/;

/** The names a project or client page goes by: its slug (spaced and compact) and its title's leading name. */
const projectNames = (page) => {
  const slug = searchText(String(page?.slug || "").replace(/-/g, " "));
  const head = searchText(String(page?.title || "").split(/\s*(?:[:(—–·]|\s-\s)/)[0]);
  const out = new Set();
  if (slug) {
    out.add(slug);
    const compact = slug.replace(/ /g, "");
    if (compact.length >= 5) out.add(compact);
  }
  if (head.length >= 4) out.add(head);
  return [...out];
};

/** The projects and clients a page belongs to: its slug or its title opens with their name. */
export function pageProjects(page, projects) {
  const slug = searchText(String(page?.slug || "").replace(/-/g, " ")).replace(LEADING, "");
  const title = searchText(page?.title || "");
  const opens = (text, name) => Boolean(name) && (text === name || text.startsWith(`${name} `));
  return projects.filter((project) => project.names.some((name) => opens(slug, name) || (name.length >= 4 && opens(title, name))));
}

/** Whether a text names a project or an issue: as words, or run together (PrismaNews for prisma-news, REF-68 for ref68). */
const names = (text, name) => {
  const compact = name.replace(/ /g, "");
  return ` ${text} `.includes(` ${name} `) || (compact.length >= 5 && text.replace(/ /g, "").includes(compact));
};
const namesIssue = (text, key) => {
  const [, prefix, digits] = /^([a-z]+|\d+[a-z]+)(\d+)$/.exec(key) || [];
  return prefix ? ` ${text} `.includes(` ${prefix} ${digits} `) || ` ${text} `.includes(` ${key} `) : false;
};

/** The owner's projects and clients, as their pages name them. */
async function brainProjects(brain) {
  if (typeof brain.pages !== "function") return [];
  const lists = await Promise.all(["project", "client"].map((kind) => Promise.resolve(brain.pages({ kind })).catch(() => [])));
  return lists.flat().filter((page) => page?.slug).map((page) => ({ names: projectNames(page) })).filter((project) => project.names.length);
}

/**
 * The procedure and rule pages that answer a problem, best first: a page counts with at least
 * two distinctive words of the problem, one of them in its slug or title. A page of a project
 * or client counts only where that project is named (in the problem, or in the channel and
 * thread it happens in). A decision tied to an issue — or an unowned page tied to one — counts
 * only where that issue is named. Nothing above the bar, nothing returned: a normal error adds no noise.
 */
export async function findProcedures(brain, query, { exclude = new Set(), limit = 3, scope = "" } = {}) {
  if (!brain?.enabled || typeof brain.search !== "function") return [];
  const words = salientWords(query);
  if (words.length < MIN_SCORE) return [];
  const pages = (await brain.search(String(query).slice(0, 1500), { limit: 12 }))
    .filter((page) => page?.slug && PROCEDURE_KINDS.has(page.kind) && !exclude.has(page.slug));
  if (!pages.length) return [];
  const context = searchText(String(query), String(scope || ""));
  const projects = await brainProjects(brain);
  const inScope = (page) => {
    const owners = pageProjects(page, projects);
    if (owners.length && !owners.some((project) => project.names.some((name) => names(context, name)))) return false;
    const keys = issueKeys(page);
    if (keys.length && (page.kind === "decision" || !owners.length) && !keys.some((key) => namesIssue(context, key))) return false;
    return true;
  };
  return pages
    .filter(inScope)
    .map((page) => ({ page, ...procedureScore(words, page) }))
    .filter((match) => match.score >= MIN_SCORE && match.title >= 1)
    .sort((a, b) => b.score - a.score || (a.page.kind === "procedure" ? -1 : 1) - (b.page.kind === "procedure" ? -1 : 1) || (a.page.pending ? 1 : 0) - (b.page.pending ? 1 : 0))
    .slice(0, limit)
    .map(({ page, score, hits }) => ({ slug: page.slug, title: page.title, kind: page.kind, summary: String(page.summary || "").slice(0, 300), reviewed: !page.pending, score, hits }));
}

/** The words of a failed call that say what failed: the tool, what it was asked, and the error lines. */
export function failureQuery(name, args, text) {
  const asked = name === "shell" ? String(args?.command || "") : Object.values(args || {}).filter((value) => typeof value === "string").join(" ");
  const lines = String(text || "").split("\n").filter((line) => (ACCESS_ERROR.test(line) && !MISSING_PATH.test(line)) || /^error:/i.test(line)).slice(-6).join(" ");
  return `${name === "shell" ? "" : name.replace(/_/g, " ")} ${asked.slice(0, 400)} ${(lines || String(text || "").slice(-600)).slice(0, 800)}`.trim();
}

/** A real tool call that failed in a way the Brain may know how to fix; null otherwise. */
export function toolFailure(name, args, text) {
  const output = String(text || "");
  const exit = /^\[(?:exit (\d+)|timed out[^\]]*)\]/.exec(output);
  if (name === "shell" || exit) {
    if (!exit || exit[1] === "0" || !accessLines(output.slice(exit[0].length)).length) return null;
  } else if (!/^error:/i.test(output)) return null;
  return { query: failureQuery(name, args, output), signature: `${name}:${searchText(output).slice(0, 160)}` };
}

/** Whether a reply declares that the work stopped on a block: a count, table cell or negation of blocks does not. */
export const declaresBlock = (text) => BLOCK_WORDS.test(blockWords(text));

/** The sentences of a reply that carry the block: the query for the lookup. */
export function blockQuery(text) {
  const sentences = blockWords(text).split(/(?<=[.!?:])\s+|\n+/).filter((sentence) => BLOCK_WORDS.test(sentence) || ACCESS_ERROR.test(sentence));
  const topic = String(text || "").replace(/\s+/g, " ").slice(0, 200);
  return `${topic} ${sentences.slice(0, 4).join(" ")}`.slice(0, 1000);
}

/** The pages, as the agent reads them. */
export const procedureLines = (pages) => pages.map((page) => `- [${page.slug}] ${page.title} (${page.kind}${page.reviewed ? ", reviewed" : ", not reviewed yet"}): ${page.summary}`).join("\n");
