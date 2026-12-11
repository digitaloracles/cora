import { searchText } from "./company-brain.js";

/**
 * When an agent hits a wall, the owner's Brain often already says how to get past it:
 * a procedure, or a rule such as "re-authenticate on your own". These helpers find those
 * pages for a failed tool call or for a reply that declares a block, so Cora can put them
 * in front of the agent instead of trusting it to search.
 */

/** Errors worth a lookup: access, credentials, sessions, refusals. */
export const ACCESS_ERROR = /\b(?:auth\w*|reauth\w*|credential\w*|credenzial\w*|rifiutat\w*|refused|rejected|log ?in|login|sign.?in|token\w*|expired|scadut\w+|permission\w*|permess\w+|denied|negat\w+|forbidden|unauthori[sz]ed|not allowed|non autorizzat\w+|invalid_grant|password|session\w*|sessione|keychain|hush|api.?key|access|accesso|401\s+unauthori[sz]ed|403\s+forbidden|(?:nega|rifiuta|impedisce)\s+(?:la\s+|l['’]|il\s+)?(?:lettura|accesso|permess\w*|autorizzazion\w*|connessione|autenticazione)|impedisce\s+di\s+(?:leggere|accedere))\b|(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[:=\s]+|error[:\s]+|code[:=\s]+)(?:401|403)\b/i;

/** A reply that says the work stopped on something the agent could not get past. */
export const BLOCK_WORDS = /\b(?:unverified|blocked|bloccat[oaie]|blocco|cannot (?:access|read|proceed|continue)|can't (?:access|read|proceed|continue)|unable to (?:access|read|authenticate|log ?in)|needs? (?:the )?owner|non (?:sono riuscit[oaie]|riesco|posso) (?:a |ad )?(?:accedere|autenticar\w*|entrare|leggere|proseguire|continuare|verificare)|(?:mi |ci )?(?:nega|rifiuta|impedisce|blocca) (?:la |l['’]|il )?(?:lettura|accesso|autenticazione|connessione)|(?:mi |ci )?impedisce di (?:leggere|accedere|entrare|proseguire)|(?:lettura|accesso|autenticazione|login|rinnovo)[^.\n]{0,60}(?:fallit[oa]|negat[oa]|rifiutat[oa]|scadut[oa]|non autorizzat[oa])|serve (?:ripristinare|riattivare|rifare|il tuo|un tuo|la tua|che tu)|(?:ripristinare|riattivare) (?:l'|l’)?(?:autenticazione|accesso|login|profilo))/i;

/** A path that is simply not there ("ls: cannot access 'x': No such file or directory") is not an access problem. */
const MISSING_PATH = /no such file or directory/i;
/** Grep/source matches ("test/foo.js:173: ...") and TAP test headers ("# Subtest:", "ok 1 - ...") are not live access errors. */
const SOURCE_OR_TAP_LINE = /^(?:\s*#\s|\s*(?:not\s+)?ok\s+\d+\s+-\s+|[^:\s]+\.[a-z0-9]{1,5}:\d+[:|-])/i;

/** The output lines that report an access problem. */
const accessLines = (text) => String(text || "").split("\n").filter((line) => ACCESS_ERROR.test(line) && !MISSING_PATH.test(line) && !SOURCE_OR_TAP_LINE.test(line));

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
  new RegExp(String.raw`(?<![\p{L}\p{N}])(?:invece\s+di|piuttosto\s+che|evitando(?:\s+di)?|evita(?:re)?(?:\s+di)?|impedi(?:sce|re|endo)(?:\s+di)?)\s+(?:(?:restare|rimanere|essere|finire|risultare|tornare)\s+)?(?:${IT_NEG_BRIDGE}\s+){0,2}${BLOCK_TERM}`, "giu"),
  new RegExp(String.raw`(?<![\p{L}\p{N}])(?:instead\s+of|rather\s+than|avoid(?:s|ing)?|prevent(?:s|ing)?)\s+(?:(?:staying|remaining|being|getting|becoming)\s+)?(?:${EN_NEG_BRIDGE}\s+){0,2}${BLOCK_TERM}`, "giu"),
];

/** Negated need to restore auth/access ("non serve ripristinare l'autenticazione", "non serve più il tuo login"). */
const NEGATED_NEED = /(?<![\p{L}\p{N}])(?:non\s+(?:serve|serviva|è\s+servit[oa]|e'\s+servit[oa]|occorre|occorreva|bisogna|bisognava)\s+(?:(?:più|nemmeno|neanche)\s+)?(?:(?:ripristinare|riattivare)(?:\s+(?:l['’]|il\s+|la\s+)?(?:autenticazione|accesso|login|profilo))?|rifare|il\s+tuo|un\s+tuo|la\s+tua|che\s+tu)|(?:non\s+(?:ho|abbiamo)\s+dovuto|senza\s+(?:dover\s+)?)\s*(?:ripristinare|riattivare)\s+(?:l['’]|il\s+|la\s+)?(?:autenticazione|accesso|login|profilo))(?![\p{L}\p{N}])/giu;

/** Access/auth failure phrases from BLOCK_WORDS that may describe a past issue already cleared in the same turn. */
const ACCESS_ISSUE = /(?<![\p{L}\p{N}])(?:(?:lettura|accesso|autenticazione|login|rinnovo)[^.;\n]{0,60}(?<![\p{L}\p{N}])(?:fallit[oa]|negat[oa]|rifiutat[oa]|scadut[oa]|non\s+autorizzat[oa])|(?:mi\s+|ci\s+)?(?:nega|rifiuta|impedisce|blocca)\s+(?:la\s+|l['’]|il\s+)?(?:lettura|accesso|autenticazione|connessione)|(?:ripristinare|riattivare)\s+(?:l['’])?(?:autenticazione|accesso|login|profilo)|(?:(?:was|were|had\s+been|initially|previously)\s+)?unable\s+to\s+(?:access|read|authenticate|log ?in))(?![\p{L}\p{N}])/giu;
const ACTIVE_NEED_BEFORE = /(?<![\p{L}\p{N}])(?:serve|occorre|bisogna|va|deve)\s+$/iu;
const COMPLETED_HAD_TO_BEFORE = /(?<![\p{L}\p{N}])(?:ho|abbiamo)\s+dovuto\s+$/iu;

const AUTH_NOUN = String.raw`(?:autenticazione|accesso|lettura|login|token|profilo|progetto|sessione|credenziali|password|proxy|hush|devo|auth\w*|access|profile|session|credentials)`;
const RECOVERY_PARTICIPLE = String.raw`(?:riattivat[oaie]|ripristinat[oaie]|rinnovat[oaie]|recuperat[oaie]|riparat[oaie]|rifatt[oaie]|sbloccat[oaie]|sostituit[oaie]|re-?activated|restored|renewed|refreshed|recovered|repaired|unblocked|replaced)`;
const RECOVERY_FOLLOW = String.raw`(?=$|\s*[,;.:—–\-)\]]|\s+(?:l['’]|(?:il|lo|la|i|gli|le|un|una|the|a|an)\s+)?${AUTH_NOUN}(?![\p{L}\p{N}])|\s+(?:con|via|da|dal|dalla|in|tramite|attraverso|grazie|automaticamente|subito|poi|ora|e|ed|ma|quindi|così|with|via|by|using|through|automatically|immediately|now|and|then|so)(?![\p{L}\p{N}]))`;
const ACCESS_RECOVERY = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:riautenticat[oaie]|re-?authenticated|${AUTH_NOUN}\s+(?:(?:è|e'|ora|now|is)\s+){0,2}(?:ok|attiv[oa]|active|valid[oa]?|funzionante|working|ripristinat[oaie]|riattivat[oaie]|rinnovat[oaie]|recuperat[oaie]|riparat[oaie]|rifatt[oaie]|restored|renewed|refreshed|repaired|recovered)|${RECOVERY_PARTICIPLE}${RECOVERY_FOLLOW}|(?:^|[,;:—–\-]\s*|(?<![\p{L}\p{N}])(?:poi|ora|ma|quindi|e|ed|and|then|now)\s+)(?:(?:l['’]ho|lo\s+ho|ho|si\s+è|è\s+stat[oa]|was|has\s+been|been)\s+)?(?:risolt[oaie]|resolved|fixed)${RECOVERY_FOLLOW}|(?:^|[,;:—–\-]\s*|(?<![\p{L}\p{N}])(?:e|ed|and)\s+)(?:ora\s+(?:è|e')\s+(?:ok|attiv[oa]|valid[oa]|funzionante)|ora\s+funziona|now\s+(?:ok|active|valid|working)))(?![\p{L}\p{N}])`,
  "giu"
);
const NEXT_SENTENCE_LEAD = /^(?:(?:poi|ora|quindi|subito|successivamente|then|now),?\s+)?(?:(?:l['’]ho|lo\s+ho|l['’]abbiamo|ho|abbiamo|si\s+è|è\s+stat[oa]|i\s+have|i|we|it\s+was|it\s+is|it['’]s)\s+)?(?:(?:già|poi|subito|already|then)\s+)?(?:(?:il|la|l['’]|the)\s+)?/iu;
const UNCONFIRMED_RECOVERY = /(?<![\p{L}\p{N}])(?:non|mai|senza|not|never|without|fail(?:ed|s)?\s+to|unable\s+to|cannot|can['’]t|va|vanno|deve|devono|dovrebbe|dovrebbero|andrebbe|andrebbero|bisogna|occorre|serve|una\s+volta|quando|se|purch[eé]|finch[eé]|prima\s+di|sarà|saranno|verrà|verranno|venga|vengano|once|when|if|until|needs?\s+to|must|should|has\s+to|have\s+to|will|would|could|may|might|to\s+be|before)\s+(?:(?:che|il|la|lo|l['’]|i|gli|le|un|una|the|a|an|è|e'|era|sono|siamo|sia|ho|ha|abbiamo|hanno|l['’]ho|l['’]ha|si\s+è|si\s+era|stato|stata|stati|state|essere|venire|viene|been|be|get|got|aver(?:e|lo|la|li|le)?|having|yet|still|ancora|mai|più|riuscit[oaie]\s+ad?|potut[oaie])\s+){0,4}$/iu;
const STILL_FAILED = /(?<![\p{L}\p{N}])(?:ma|però|tuttavia|eppure|but|yet|however|still|ancora)(?![\p{L}\p{N}])[^.;\n]{0,50}(?<![\p{L}\p{N}])(?:fallit[oaie]|falli(?:sce|va|re)|negat[oaie]|rifiutat[oaie]|scadut[oaie]|bloccat[oaie]|blocco|unverified|failing|failed|fails?|denied|refused|rejected|expired|blocked|unauthorized|forbidden|invalid_grant|401|403|non\s+(?:funziona|risponde|riesco|posso|valido|attivo|basta)|doesn['’]t\s+work)(?![\p{L}\p{N}])/iu;

const SUBJECT_ALIAS = { database: "db", prod: "production", produzione: "production" };
const SUBJECT_IGNORE = new Set((
  "autenticazione accesso login signin token tokens profilo profili progetto progetti sessione sessioni credenziali credenziale proxy " +
  "auth authentication reauth reauthentication access profile profiles project projects session sessions credential credentials account accounts " +
  "password passwords passwd secret secrets segreto segreti chiave chiavi key keys permesso permessi permission permissions rinnovo renewal refresh " +
  "hush devo grog ssh repair keychain vault cassaforte totp otp 2fa mfa cli procedura procedure browser authenticator oauth oauth2 sso oidc comando command script terminale terminal lettura leggere " +
  "fallito fallita falliti fallite nega negato negata negati negate rifiuta rifiutato rifiutata rifiutati rifiutate impedisce scaduto scaduta scaduti scadute " +
  "bloccato bloccata bloccati bloccate blocco blocchi " +
  "riautenticato riautenticata riautenticati riautenticate riattivato riattivata riattivati riattivate riattivare " +
  "ripristinato ripristinata ripristinati ripristinate ripristinare rinnovato rinnovata rinnovati rinnovate rinnovare " +
  "recuperato recuperata recuperati recuperate riparato riparata riparati riparate rifatto rifatta rifatti rifatte " +
  "sbloccato sbloccata sbloccati sbloccate sostituito sostituita sostituiti sostituite risolto risolta risolti risolte " +
  "attivo attiva attivi attive valido valida validi valide funzionante funziona ok " +
  "nuovo nuova nuovi nuove fresco fresca stesso stessa stessi stesse relativo relativa relativi relative " +
  "subito appena ora adesso poi gia dopo prima ieri oggi sempre ancora piu automaticamente correttamente manualmente nuovamente completamente regolarmente localmente direttamente autonomia successo successivamente inizialmente precedentemente " +
  "dovuto potuto riuscito riuscita riusciti riuscite stato stata stati state essere avere fare fatto fatta " +
  "serve serviva servito servita occorre bisogna deve devono va vanno ho ha abbiamo hanno sono siamo era erano sia siano sara saranno verra verranno venga riesco posso " +
  "accedere autenticare autenticarsi entrare proseguire continuare verificare " +
  "failed failing fails denied refused rejected expired blocked blocker blockers unverified unable cannot cant " +
  "re reauthenticated authenticated authenticate reactivated activated restored renewed refreshed recovered repaired unblocked replaced resolved fixed " +
  "active valid working works ready fresh new same now then already just immediately automatically successfully manually locally directly cleanly properly again initially previously " +
  "had has have been being was were is are am be get got did does do can could will would should must need needs may might proceed continue " +
  "isn aren wasn weren doesn don didn hasn haven hadn won wouldn couldn shouldn ll ve " +
  "il lo la gli le un uno una di del dello della dei degli delle dell al allo alla ai agli alle da dal dallo dalla dai dagli dalle dall " +
  "in nel nello nella nei negli nelle nell con col coi su sul sullo sulla sui sugli sulle sull per tra fra ad ed che cui chi come dove quando mentre durante " +
  "perche poiche siccome quindi cosi ma pero tuttavia eppure invece oppure anche solo non mai senza nessun nessuno nessuna alcun alcuno alcuna " +
  "tutto tutta tutti tutte questo questa questi queste quello quella quelli quelle suo sua suoi sue mio mia nostro nostra tuo tua loro si ci vi ne mi ti li " +
  "via tramite attraverso usando utilizzando grazie " +
  "the an of to on at for from with by through using into onto about as and or but yet however while if so than that this these those " +
  "it its they them their we us our you your my me no not never without all any some only also still more once until before after"
).split(" "));

const ISSUE_BEFORE_BREAK = /[;,—–()]|(?<![\p{L}\p{N}])(?:ma|però|tuttavia|mentre|invece|e|ed|but|however|while|whereas|and)(?![\p{L}\p{N}])/giu;
const ISSUE_AFTER_BREAK = /[;,—–()!?\n]|[:.](?=$|\s)|(?<![\p{L}\p{N}])(?:ma|però|tuttavia|mentre|invece|quando|durante|dopo|prima|perché|poiché|quindi|così|poi|ora|e|ed|dalle|alle|but|however|while|whereas|when|during|after|before|because|so|then|now|and|since)(?![\p{L}\p{N}])/iu;
const RECOVERY_TAIL_STOP = new RegExp(
  String.raw`[;,—–!?\n]|[:.](?=$|\s)|\s+(?:ma|però|tuttavia|mentre|invece|quindi|così|poi|but|yet|however|while|whereas|so|then)(?![\p{L}\p{N}])|\s+(?:e|ed|and)(?![\p{L}\p{N}])(?!\s+(?:l['’]|(?:il|lo|la|i|gli|le|un|una|the|a|an)\s+)?${AUTH_NOUN}(?![\p{L}\p{N}]))`,
  "iu"
);
const LAST_CLAUSE_SEP = /[;,—–(]|:(?=$|\s)/g;
const PRIOR_SHIFT_START = /[;,—–(]|:(?=$|\s)|(?<![\p{L}\p{N}])(?:ma|però|tuttavia|mentre|invece|but|however|while|whereas)(?![\p{L}\p{N}])/iu;
const LEADING_RECOVERY_SEP = /^[,;:—–\-]\s*/;
const ELABORATION_SEP = /^(?:\s*([:—–,])\s*|\s+(e|ed|and)(?![\p{L}\p{N}])\s+)/iu;
const RECOVERY_OR_STATUS = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:riautenticat[oaie]|re-?authenticated|${RECOVERY_PARTICIPLE}|risolt[oaie]|resolved|fixed|ok|attiv[oaie]|active|valid[oaie]?|funzion\w*|working)(?![\p{L}\p{N}])`,
  "iu"
);
const AUTH_NOUN_RE = new RegExp(String.raw`(?<![\p{L}\p{N}])${AUTH_NOUN}(?![\p{L}\p{N}])`, "iu");

function subjectTokens(text) {
  const out = new Set();
  for (const raw of searchText(text).split(" ")) {
    if (raw.length < 2 || /^\d+(?:[zhms]|ms)?$/.test(raw)) continue;
    const token = SUBJECT_ALIAS[raw] || raw;
    if (!SUBJECT_IGNORE.has(token)) out.add(token);
  }
  return out;
}

function issueClausePrefix(before) {
  let start = 0;
  ISSUE_BEFORE_BREAK.lastIndex = 0;
  let match;
  while ((match = ISSUE_BEFORE_BREAK.exec(before))) start = match.index + match[0].length;
  return before.slice(start);
}

function issueClauseContinuation(tail) {
  const stop = ISSUE_AFTER_BREAK.exec(tail);
  return stop ? tail.slice(0, stop.index) : tail;
}

function recoveryClauseSuffix(after) {
  const stop = RECOVERY_TAIL_STOP.exec(after);
  return stop ? after.slice(0, stop.index) : after;
}

function hasForeignSubject(tokens, issue) {
  for (const token of tokens) if (!issue.has(token)) return true;
  return false;
}

function matchesSubject(recovery, issue, { requireExplicit = false } = {}) {
  if (!recovery.size) return !requireExplicit;
  return !hasForeignSubject(recovery, issue);
}

function elaborationSubject(remainder) {
  const lead = ELABORATION_SEP.exec(remainder);
  if (!lead) return null;
  const sep = lead[1] || lead[2];
  const nextClause = recoveryClauseSuffix(remainder.slice(lead[0].length));
  const isAuthOrStatus = RECOVERY_OR_STATUS.test(nextClause) || (/^[:—–]$/.test(sep) && AUTH_NOUN_RE.test(nextClause));
  return isAuthOrStatus ? subjectTokens(nextClause) : null;
}

function hasRecovery(text, { anchored = false, issueSubject = null, issueEnd = 0 } = {}) {
  if (!text) return false;
  let offset = 0;
  let target = text;
  if (anchored) {
    const lead = NEXT_SENTENCE_LEAD.exec(text);
    offset = lead ? lead[0].length : 0;
    target = text.slice(offset);
    if (UNCONFIRMED_RECOVERY.test(text.slice(0, offset))) return false;
  }
  ACCESS_RECOVERY.lastIndex = 0;
  let match;
  let shiftedSubject = false;
  while ((match = ACCESS_RECOVERY.exec(target))) {
    if (anchored && match.index !== 0) break;
    const absStart = offset + match.index;
    const absEnd = absStart + match[0].length;
    const before = text.slice(Math.max(0, absStart - 60), absStart);
    const after = target.slice(match.index + match[0].length);
    if (UNCONFIRMED_RECOVERY.test(before) || STILL_FAILED.test(after)) continue;
    if (issueSubject) {
      const leadSep = LEADING_RECOVERY_SEP.exec(match[0]);
      const effectiveStart = absStart + (leadSep ? leadSep[0].length : 0);
      let zoneStart = 0;
      let priorForeign = false;
      if (!anchored) {
        const beforeMatch = text.slice(0, effectiveStart);
        zoneStart = Math.min(issueEnd, effectiveStart);
        LAST_CLAUSE_SEP.lastIndex = 0;
        let sep;
        while ((sep = LAST_CLAUSE_SEP.exec(beforeMatch))) zoneStart = sep.index + 1;
        const firstShift = PRIOR_SHIFT_START.exec(beforeMatch);
        if (firstShift && firstShift.index + firstShift[0].length < zoneStart) {
          const preClause = beforeMatch.slice(firstShift.index + firstShift[0].length, zoneStart);
          priorForeign = hasForeignSubject(subjectTokens(preClause), issueSubject);
        }
      }
      const suffix = recoveryClauseSuffix(after);
      const clause = text.slice(zoneStart, absEnd) + suffix;
      let recovery = subjectTokens(clause);
      if (!recovery.size) {
        const elab = elaborationSubject(after.slice(suffix.length));
        if (elab && elab.size) recovery = elab;
      }
      if (!matchesSubject(recovery, issueSubject, { requireExplicit: shiftedSubject || priorForeign })) {
        if (recovery.size) shiftedSubject = true;
        continue;
      }
    }
    return true;
  }
  return false;
}

/** Take out past access/auth failures whose own sentence (or direct continuation) states they were already cleared for the same subject. */
function stripResolvedAccess(text) {
  return text.split("\n").map((line) => {
    const sentences = line.split(/(?<=[.!?])\s+/);
    return sentences.map((sentence, i) => {
      ACCESS_ISSUE.lastIndex = 0;
      if (!ACCESS_ISSUE.test(sentence)) return sentence;
      ACCESS_ISSUE.lastIndex = 0;
      return sentence.replace(ACCESS_ISSUE, (match, offset) => {
        const before = sentence.slice(Math.max(0, offset - 30), offset);
        const tail = sentence.slice(offset + match.length);
        if (/^(?:ripristinare|riattivare)/i.test(match)) {
          if (ACTIVE_NEED_BEFORE.test(before)) return match;
          if (COMPLETED_HAD_TO_BEFORE.test(before) && !STILL_FAILED.test(tail)) return " ";
        }
        const continuation = issueClauseContinuation(tail);
        const issueSubject = subjectTokens(`${issueClausePrefix(sentence.slice(0, offset))} ${match} ${continuation}`);
        if (hasRecovery(tail, { issueSubject, issueEnd: continuation.length })) return " ";
        if (!STILL_FAILED.test(tail) && sentences[i + 1] && hasRecovery(sentences[i + 1], { anchored: true, issueSubject })) return " ";
        return match;
      });
    }).join(" ");
  }).join("\n");
}

/** The agent's own words with counts, states, negations and already-resolved access issues taken out. */
const blockWords = (text) => stripResolvedAccess(NOT_A_BLOCK.reduce((words, pattern) => words.replace(pattern, " "), ownWords(text)).replace(NEGATED_NEED, " "));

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
  const scopeText = searchText(String(scope || ""));
  const context = searchText(String(query), scopeText);
  const projects = await brainProjects(brain);
  const scopeProjects = scopeText
    ? projects.filter((project) => project.names.some((name) => names(scopeText, name)))
    : [];
  const inScope = (page) => {
    const owners = pageProjects(page, projects);
    if (owners.length) {
      if (scopeProjects.length) {
        if (!owners.some((project) => scopeProjects.includes(project))) return false;
      } else if (!owners.some((project) => project.names.some((name) => names(context, name)))) {
        return false;
      }
    }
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

/** Whether a reply declares that the work stopped on a block: counts, table cells, list values, negations and already-resolved access issues do not. */
export const declaresBlock = (text) => BLOCK_WORDS.test(blockWords(text));

/** The sentences of a reply that carry the block: the query for the lookup. */
export function blockQuery(text) {
  const sentences = blockWords(text).split(/(?<=[.!?:])\s+|\n+/).filter((sentence) => BLOCK_WORDS.test(sentence) || ACCESS_ERROR.test(sentence));
  const topic = String(text || "").replace(/\s+/g, " ").slice(0, 200);
  return `${topic} ${sentences.slice(0, 4).join(" ")}`.slice(0, 1000);
}

/** The pages, as the agent reads them. */
export const procedureLines = (pages) => pages.map((page) => `- [${page.slug}] ${page.title} (${page.kind}${page.reviewed ? ", reviewed" : ", not reviewed yet"}): ${page.summary}`).join("\n");
