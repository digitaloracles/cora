import { mcpClient } from "./remote-mcp.js";
import { fail } from "./tooling.js";

const ENDPOINT = "https://mcp.monid.ai/v1";
const ISSUER = "https://clerk.app.monid.ai";
const PREFIX = "monid_";
const REMOTE_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/;
const TOOL_NAME = /^monid_[a-z0-9][a-z0-9_]{0,80}$/;
const LONG = new Set(["monid_run", "monid_get_run"]);
const FIT = 36000;

function refusal(status, data) {
  const detail = String(data?.error?.message || data?.message || data?.error || "").slice(0, 600);
  if (status === 401) fail("Monid refused the credential (revoked or expired): the owner reconnects it in Connettori");
  if (status === 402) fail(`Monid has not enough balance on the connected workspace${detail ? `: ${detail}` : ""}; tell the owner to top up at https://app.monid.ai/wallet and do not retry automatically`);
  if (status === 429) fail(`Monid rate limit reached${detail ? `: ${detail}` : ""}; do not retry automatically`);
  fail(`Monid answered ${status || "nothing"}${detail ? `: ${detail}` : ""}`);
}

export function client({ token = "", request, api = {}, writeFile = null }) {
  return mcpClient({ name: "Monid", id: "monid", endpoint: api.monid || ENDPOINT, request, writeFile, refusal,
    headers: token ? { Authorization: `Bearer ${token}` } : {} });
}

/** The Cora name of a remote tool: lower case, one monid_ prefix (Monid already spells them so). */
export const coraName = (remote) => `${PREFIX}${String(remote).replace(/^monid[_.-]/i, "").toLowerCase().replace(/[^a-z0-9_]/g, "_")}`;

/** The workspace's slug without the long number Monid appends, for the card. */
const workspaceName = (data) => {
  const first = Array.isArray(data?.workspaces) ? data.workspaces[0] : null;
  return String(first?.name || first?.slug || "").replace(/-\d{8,}$/, "").slice(0, 120);
};

/** Reads Monid's tool catalog with the credential: a wrong, revoked or expired one is refused here. */
export async function inspect(ctx) {
  const remote = client(ctx), tools = [], seen = new Set(), names = new Set();
  let cursor;
  for (let page = 0; page < 20; page += 1) {
    const result = await remote.rpc("tools/list", cursor ? { cursor } : {});
    if (!Array.isArray(result.tools)) fail("Monid did not return its tool catalog");
    for (const tool of result.tools) {
      if (!REMOTE_NAME.test(tool?.name || "") || names.has(coraName(tool.name))) continue;
      if (!tool.inputSchema || tool.inputSchema.type !== "object") fail("Monid returned an invalid tool schema");
      names.add(coraName(tool.name));
      tools.push({ name: tool.name, description: String(tool.description || "").slice(0, 6000), parameters: tool.inputSchema,
        ...(tool.annotations?.destructiveHint ? { destructive: true } : {}), ...(tool.annotations?.readOnlyHint ? { readOnly: true } : {}) });
      if (tools.length > 200) fail("Monid returned too many tools");
    }
    cursor = result.nextCursor;
    if (!cursor) break;
    if (seen.has(cursor) || page === 19) fail("Monid repeated or exceeded catalog pagination");
    seen.add(cursor);
  }
  if (!tools.length || JSON.stringify(tools).length > 500000) fail("Monid returned an empty or oversized tool catalog");
  let workspace = "";
  const lister = tools.find((tool) => coraName(tool.name) === "monid_list_workspaces");
  if (lister) { try { workspace = workspaceName(await remote.tool(lister.name, {})); } catch { /* the card still shows Monid */ } }
  const server = remote.server() || {};
  return { workspace: workspace || "Monid", account: "", version: String(server.serverInfo?.version || "").slice(0, 60),
    instructions: String(server.instructions || "").slice(0, 4000), remoteTools: tools };
}

/** The account's e-mail from the OpenID id_token the token endpoint answered (shown in the card only). */
function accountOf(tokenData) {
  try {
    const claims = JSON.parse(Buffer.from(String(tokenData?.id_token || "").split(".")[1] || "", "base64url").toString("utf8"));
    return String(claims.email || claims.preferred_username || claims.name || "").slice(0, 120);
  } catch { return ""; }
}

/** A long answer (a run's whole output) goes into a file on the agent's computer; the agent reads the short fields inline. */
async function fit(data, name, ctx) {
  const whole = JSON.stringify(data ?? null);
  if (whole.length <= FIT || !ctx.writeFile || !data || typeof data !== "object" || Array.isArray(data)) return data;
  const path = `/home/agent/work/monid/${name}-${Date.now()}.json`;
  try { await ctx.writeFile(path, Buffer.from(whole)); } catch { return data; }
  const short = {};
  for (const [key, value] of Object.entries(data)) {
    const size = JSON.stringify(value ?? null).length;
    short[key] = size <= 2000 ? value : `[${size} characters: in full_answer]`;
  }
  return { ...short, full_answer: path, note: "The whole answer is in full_answer on your computer: read the fields you need from it." };
}

/** What Cora adds to Monid's own description: who pays, and what needs the owner's word. */
const guidance = (name, tool) => {
  if (name === "monid_run") return " Spends the connected workspace's Monid balance: inspect first, pass maxCost, stay within the user's request, and ask the owner before a run that costs more than a few cents or repeats many times.";
  if (name === "monid_topup") return " Answers a payment link: give it to the owner and never pay yourself. Only when the owner asks for a top-up or a run is blocked for balance.";
  if (name === "monid_redeem_promo_code") return " Only when the owner asks.";
  if (tool.destructive) return " Changes things for good: only on an explicit user request.";
  return "";
};

const summaryOf = (name, args = {}) => [name.slice(PREFIX.length), args.provider && args.endpoint && `${String(args.provider).slice(0, 60)}${String(args.endpoint).slice(0, 80)}`,
  args.query && `«${String(args.query).slice(0, 60)}»`, args.runId && `run ${String(args.runId).slice(0, 40)}`, args.resourceId && `resource ${String(args.resourceId).slice(0, 40)}`].filter(Boolean).join(" · ");

export function resolveTool(name) {
  if (!TOOL_NAME.test(name)) return null;
  return { name, summarize: (args) => summaryOf(name, args || {}),
    async run(args, ctx) {
      const remote = ctx.record.remoteTools?.find((tool) => coraName(tool.name) === name);
      if (!remote) fail("This Monid tool is unavailable on the connected workspace: the owner reconnects Monid in Connettori to refresh the catalog");
      const answer = await client(ctx).tool(remote.name, args || {}, { timeout: LONG.has(name) ? 300000 : 120000 });
      return fit(answer, name.slice(PREFIX.length), ctx);
    } };
}

export const monid = {
  id: "monid", name: "Monid", secret: "CORA_MONID_TOKEN", appSecrets: [], label: "workspace",
  checkKey: (ctx) => inspect({ ...ctx, record: { mode: "key" } }),
  resolveTool,
  toolsFor(record) {
    return (record.remoteTools || []).filter((tool) => REMOTE_NAME.test(tool.name)).map((tool) => {
      const name = coraName(tool.name);
      const intro = name === "monid_discover" && record.instructions ? ` How Monid works: ${record.instructions}` : "";
      const files = LONG.has(name) ? " A long output is saved whole on your computer under /home/agent/work/monid/." : "";
      return { name, description: `Monid, with the connected workspace's balance. ${tool.description}${intro}${guidance(name, tool)}${files}`, parameters: tool.parameters };
    });
  },
  oauth: {
    authorize: `${ISSUER}/oauth/authorize`,
    token: `${ISSUER}/oauth/token`,
    register: "https://mcp.monid.ai/oauth/register",
    revoke: `${ISSUER}/oauth/token/revoke`,
    dynamicRegistration: true,
    scopes: ["openid", "profile", "email", "offline_access", "user:org:read"], clientAuth: "none",
    params: { resource: ENDPOINT }, tokenParams: { resource: ENDPOINT },
    async identify(ctx) {
      const checked = await inspect({ ...ctx, token: ctx.access, record: { mode: "oauth" } });
      return { ...checked, account: accountOf(ctx.tokenData) };
    },
  },
  card: {
    icon: "layers", description: "Gli agenti cercano ed eseguono migliaia di fonti di dati a pagamento, con un solo saldo.", meta: "Monid · Dati e strumenti",
    intro: "Gli agenti cercano lo strumento adatto nel catalogo di Monid, ne leggono prezzo e parametri e lo eseguono con il saldo del workspace che colleghi. Cercare e leggere i prezzi è gratis: si paga solo l'esecuzione.",
    writes: { oauth: "Il workspace Monid dell'account con cui accedi durante il collegamento.", key: "Il workspace a cui appartiene la chiave API." },
    modes: [
      { id: "oauth", label: "Collega account", intro: "Accedi a Monid e autorizza Cora. Torni qui automaticamente.",
        notice: "Ogni esecuzione usa il saldo del tuo workspace Monid. Scollegare da Cora revoca anche l'accesso su Monid.",
        rows: [{ title: "Il tuo account Monid", authorize: "Apri Monid" }] },
      { id: "key", label: "Chiave API", body: { mode: "key" },
        intro: "Collega una chiave API del tuo workspace Monid. Cora la verifica e la conserva nella cassaforte.",
        notice: "Ogni esecuzione usa il saldo del workspace. Scollegare la chiave da Cora toglie l'accesso agli agenti; per revocarla anche su Monid, eliminala dalle impostazioni del servizio.",
        rows: [{ title: "La chiave", steps: [["Crea una chiave nella ", { href: "https://app.monid.ai/access/api-keys", text: "pagina delle chiavi API di Monid" }, " e inseriscila qui."]],
          field: { name: "token", type: "password", label: "Chiave API di Monid", placeholder: "monid_live_…" }, submit: "Verifica e collega" }] },
    ],
  },
};
