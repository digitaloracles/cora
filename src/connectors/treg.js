import { mcpClient } from "./remote-mcp.js";
import { fail } from "./tooling.js";

const ENDPOINT = "https://treg.to/mcp/";
const ISSUER = "https://treg.to";
const PREFIX = "treg_";
const REMOTE_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/;
const TOOL_NAME = /^treg_[a-z0-9][a-z0-9_]{0,80}$/;
const LONG = new Set(["treg_call", "treg_call_media", "treg_call_result", "treg_task_status"]);
const FIT = 36000;
const AUTH_ERROR = /not signed in|invalid token|token.*(invalid|expired|revoked)|unauthorized/i;

function refusal(status, data) {
  const detail = String(data?.error_description || data?.error?.message || data?.detail || data?.message || data?.error || "").slice(0, 600);
  if (status === 401) fail("Treg refused the credential (revoked or expired): the owner reconnects it in Connettori");
  if (status === 402) fail(`Treg has not enough balance or hit a cost cap on the connected team${detail ? `: ${detail}` : ""}; tell the owner to top up at https://treg.to/app and do not retry automatically`);
  if (status === 429) fail(`Treg rate limit reached${detail ? `: ${detail}` : ""}; do not retry automatically`);
  fail(`Treg answered ${status || "nothing"}${detail ? `: ${detail}` : ""}`);
}

function authFailure(data) {
  if (!data || typeof data !== "object") return;
  const text = [data.error, data.detail].filter((part) => typeof part === "string" && part.trim()).join(": ");
  if (text && AUTH_ERROR.test(text)) fail("Treg refused the credential (revoked or expired): the owner reconnects it in Connettori");
}

export function client({ token = "", request, api = {}, writeFile = null }) {
  return mcpClient({ name: "Treg", id: "treg", endpoint: api.treg || ENDPOINT, request, writeFile, refusal,
    headers: token ? { Authorization: `Bearer ${token}` } : {} });
}

/** The Cora name of a remote tool: lower case, one treg_ prefix. */
export const coraName = (remote) => `${PREFIX}${String(remote).replace(/^treg[_.-]/i, "").toLowerCase().replace(/[^a-z0-9_]/g, "_")}`;

/**
 * Reads Treg's tool catalog and verifies the credential with `balance`: Treg's MCP server
 * answers `initialize` and `tools/list` even for an invalid bearer token and reports invalid
 * or org-less tokens inside `balance`'s structured result.
 */
export async function inspect(ctx) {
  const remote = client(ctx), tools = [], seen = new Set(), names = new Set();
  let cursor;
  for (let page = 0; page < 20; page += 1) {
    const result = await remote.rpc("tools/list", cursor ? { cursor } : {});
    if (!Array.isArray(result.tools)) fail("Treg did not return its tool catalog");
    for (const tool of result.tools) {
      if (!REMOTE_NAME.test(tool?.name || "") || names.has(coraName(tool.name))) continue;
      if (!tool.inputSchema || tool.inputSchema.type !== "object") fail("Treg returned an invalid tool schema");
      names.add(coraName(tool.name));
      tools.push({ name: tool.name, description: String(tool.description || "").slice(0, 6000), parameters: tool.inputSchema,
        ...(tool.annotations?.destructiveHint ? { destructive: true } : {}), ...(tool.annotations?.readOnlyHint ? { readOnly: true } : {}) });
      if (tools.length > 200) fail("Treg returned too many tools");
    }
    cursor = result.nextCursor;
    if (!cursor) break;
    if (seen.has(cursor) || page === 19) fail("Treg repeated or exceeded catalog pagination");
    seen.add(cursor);
  }
  if (!tools.length || JSON.stringify(tools).length > 500000) fail("Treg returned an empty or oversized tool catalog");
  const balance = tools.find((tool) => coraName(tool.name) === "treg_balance");
  if (!balance) fail("Treg did not expose the balance tool");
  const info = await remote.tool(balance.name, {});
  if (!info || typeof info !== "object") fail("Treg did not verify the credential");
  if (info.error) fail(`Treg refused the credential${info.detail || info.error ? `: ${String(info.detail || info.error).slice(0, 300)}` : ""}`);
  const team = String(info.team || "").trim().slice(0, 120);
  if (!team) fail("Treg did not return an active team for this credential");
  const workspace = String(info.team_name || team || "Treg").trim().slice(0, 120);
  const account = String(info.identity || "").trim().slice(0, 120);
  const server = remote.server() || {};
  return { workspace: workspace || "Treg", account, version: String(server.serverInfo?.version || "").slice(0, 60),
    instructions: String(server.instructions || "").slice(0, 4000), remoteTools: tools };
}

/** A long answer goes whole into a file on the agent's computer; the agent reads the short fields inline. */
async function fit(data, name, ctx) {
  const whole = JSON.stringify(data ?? null);
  if (whole.length <= FIT || !ctx.writeFile || !data || typeof data !== "object" || Array.isArray(data)) return data;
  const path = `/home/agent/work/treg/${name}-${Date.now()}.json`;
  try { await ctx.writeFile(path, Buffer.from(whole)); } catch { return data; }
  const short = {};
  for (const [key, value] of Object.entries(data)) {
    const size = JSON.stringify(value ?? null).length;
    short[key] = size <= 2000 ? value : `[${size} characters: in full_answer]`;
  }
  return { ...short, full_answer: path, note: "The whole answer is in full_answer on your computer: read the fields you need from it." };
}

/** What Cora adds to Treg's own description: :free vs balance, cost caps and owner confirmation. */
const guidance = (name, tool) => {
  if (name === "treg_call") return " Uses the connected team's Treg balance unless you append :free to a daily-free endpoint_id (stops at the free limit without charging) or call one of the team's own tools from treg_my_tools. Always set max_cost_usd on metered calls, tell the owner the price or cap before any call over $0.01 or a batch loop, and pass on any user_notice verbatim.";
  if (name === "treg_call_media") return " Uses the connected team's Treg balance for raw audio/* responses (such as TTS); audio files are saved on your computer under /home/agent/work/treg/. Tell the owner the price before any call over $0.01 or a batch loop.";
  if (name === "treg_call_result") return " Free recovery: check here before repeating a timed-out or dropped call so a finished call is not paid twice.";
  if (["treg_feedback", "treg_review", "treg_mark", "treg_catalog_request"].includes(name)) return " Omit secrets and private user data.";
  if (tool.destructive) return " Changes things for good: only on an explicit user request.";
  return "";
};

const summaryOf = (name, args = {}) => [name.slice(PREFIX.length), args.endpoint_id && String(args.endpoint_id).slice(0, 100),
  args.query && `«${String(args.query).slice(0, 60)}»`, args.capability && `«${String(args.capability).slice(0, 60)}»`,
  args.call_id && `call ${String(args.call_id).slice(0, 40)}`, args.provider && `provider ${String(args.provider).slice(0, 40)}`].filter(Boolean).join(" · ");

export function resolveTool(name) {
  if (!TOOL_NAME.test(name)) return null;
  return { name, summarize: (args) => summaryOf(name, args || {}),
    async run(args, ctx) {
      const remote = ctx.record.remoteTools?.find((tool) => coraName(tool.name) === name);
      if (!remote) fail("This Treg tool is unavailable on the connected team: the owner reconnects Treg in Connettori to refresh the catalog");
      const answer = await client(ctx).tool(remote.name, args || {}, { timeout: LONG.has(name) ? 300000 : 120000 });
      authFailure(answer);
      return fit(answer, name.slice(PREFIX.length), ctx);
    } };
}

export const treg = {
  id: "treg", name: "Treg", secret: "CORA_TREG_TOKEN", appSecrets: [], label: "team",
  checkKey: (ctx) => inspect({ ...ctx, record: { mode: "key" } }),
  resolveTool,
  toolsFor(record) {
    return (record.remoteTools || []).filter((tool) => REMOTE_NAME.test(tool.name)).map((tool) => {
      const name = coraName(tool.name);
      const intro = name === "treg_catalog_search" && record.instructions ? ` How Treg works (tools here carry the treg_ prefix): ${record.instructions}` : "";
      const files = LONG.has(name) ? " A long output or audio file is saved whole on your computer under /home/agent/work/treg/." : "";
      return { name, description: `Treg, with the connected team's balance and tools. ${tool.description}${intro}${guidance(name, tool)}${files}`, parameters: tool.parameters };
    });
  },
  oauth: {
    authorize: `${ISSUER}/oauth/authorize`,
    token: `${ISSUER}/oauth/token`,
    register: `${ISSUER}/oauth/register`,
    revoke: `${ISSUER}/oauth/revoke`,
    dynamicRegistration: true,
    scopes: ["treg:catalog", "treg:call", "treg:read"], clientAuth: "none",
    params: { resource: ENDPOINT }, tokenParams: { resource: ENDPOINT },
    async identify(ctx) {
      return inspect({ ...ctx, token: ctx.access, record: { mode: "oauth" } });
    },
  },
  card: {
    icon: "tool",
    description: "Gli agenti cercano ed eseguono oltre 4.600 API esterne (anche con chiamate :free) e gli strumenti del tuo team, da un solo saldo.",
    meta: "Treg · Catalogo API e strumenti",
    intro: "Gli agenti cercano l'endpoint adatto nel catalogo di Treg, leggono prezzo e parametri e chiamano API esterne (SEO, social, enrichment, scraping, media AI) o gli strumenti registrati dal tuo team. Cercare nel catalogo è gratis; gli endpoint con suffisso :free usano la quota gratuita giornaliera senza scalare il saldo.",
    writes: {
      oauth: "Il team Treg che scegli durante l'autorizzazione, con il suo saldo e i suoi strumenti.",
      key: "Il team Treg a cui appartiene la chiave API.",
    },
    modes: [
      { id: "oauth", label: "Collega account", intro: "Accedi a Treg, scegli il team e autorizza Cora. Torni qui automaticamente.",
        notice: "Le chiamate a pagamento usano il saldo del team Treg selezionato; gli strumenti propri del team e le rotte :free non scalano il saldo. Scollegare da Cora revoca anche l'accesso su Treg.",
        rows: [{ title: "Il tuo account Treg", authorize: "Apri Treg" }] },
      { id: "key", label: "Chiave API", body: { mode: "key" },
        intro: "Collega una chiave API del tuo team Treg (o un token agente). Cora la verifica e la conserva nella cassaforte.",
        notice: "Le chiamate a pagamento usano il saldo del team. Scollegare la chiave da Cora toglie l'accesso agli agenti; per revocarla o ruotarla anche su Treg, gestiscila dalla dashboard del team.",
        rows: [{ title: "La chiave", steps: [["Copia la chiave del team o crea un token agente nella ", { href: "https://treg.to/app#orgs/keys", text: "pagina delle chiavi API di Treg" }, " e incollala qui."]],
          field: { name: "token", type: "password", label: "Chiave API di Treg", placeholder: "treg_…" }, submit: "Verifica e collega" }] },
    ],
  },
};
