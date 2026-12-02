import { mcpClient } from "./remote-mcp.js";
import { fail } from "./tooling.js";

/**
 * Ubercal: the person's own ubercal (ubercal.fluxkit.dev), reached as an MCP server with their
 * OAuth sign-in. Ubercal already merges the Google calendars and .ics links they connected
 * there, so agents read and use those calendars without connecting any Google account to Cora:
 * the merged events, free time, bookings and share links, and new events on the Google
 * calendars they own. Cora registers itself as a public client, keeps the tokens in the vault
 * and offers each of Ubercal's tools as ubercal_<name>, with the schemas Ubercal declares.
 */
const ORIGIN = "https://ubercal.fluxkit.dev";
const ENDPOINT = `${ORIGIN}/mcp`;
const PREFIX = "ubercal_";
const REMOTE_NAME = /^[a-z][a-z0-9_]{0,60}$/;
const TOOL_NAME = /^ubercal_[a-z][a-z0-9_]{0,60}$/;

function refusal(status, data) {
  const detail = String(data?.error?.message || data?.error_description || data?.error || data?.message || "").slice(0, 600);
  if (status === 401) fail("Ubercal refused the sign-in (expired or revoked): the owner reconnects it in Connettori");
  if (status === 429) fail(`Ubercal limits the calls${detail ? `: ${detail}` : ""}; try again in a minute`);
  fail(`Ubercal answered ${status || "nothing"}${detail ? `: ${detail}` : ""}`);
}

export function client({ token = "", request, api = {}, writeFile = null }) {
  return mcpClient({ name: "Ubercal", id: "ubercal", endpoint: api.ubercal || ENDPOINT, request, writeFile, refusal, headers: token ? { Authorization: `Bearer ${token}` } : {} });
}

export const coraName = (remote) => `${PREFIX}${String(remote).toLowerCase()}`;

/** Ubercal's tools, read with the account's token, and who it is. */
export async function inspect(ctx) {
  const remote = client(ctx);
  const result = await remote.rpc("tools/list", {});
  if (!Array.isArray(result.tools)) fail("Ubercal did not return its tool catalog");
  const tools = result.tools.filter((tool) => REMOTE_NAME.test(tool?.name || "")).slice(0, 40).map((tool) => {
    if (!tool.inputSchema || tool.inputSchema.type !== "object") fail("Ubercal returned an invalid tool schema");
    return { name: tool.name, description: String(tool.description || "").slice(0, 4000), parameters: tool.inputSchema, ...(tool.annotations?.readOnlyHint ? { readOnly: true } : {}) };
  });
  if (!tools.length) fail("Ubercal returned no tools");
  let account = "";
  if (tools.some((tool) => tool.name === "get_overview")) {
    const overview = await remote.tool("get_overview", {});
    account = String(overview?.account?.email || "").slice(0, 120);
  }
  const server = remote.server() || {};
  return { workspace: "Ubercal", account, version: String(server.serverInfo?.version || "").slice(0, 60), instructions: String(server.instructions || "").slice(0, 2000), remoteTools: tools };
}

const rename = (text) => String(text).replace(/(?<![A-Za-z0-9_])(get_overview|list_events|find_free_time|list_bookings|list_google_calendars|create_event|sync_now)(?![A-Za-z0-9_])/g, (name) => coraName(name));

export function resolveTool(name) {
  if (!TOOL_NAME.test(name)) return null;
  return { name, summarize: (args) => [name.slice(PREFIX.length), args?.from && `from ${String(args.from).slice(0, 25)}`, args?.title && JSON.stringify(String(args.title).slice(0, 60))].filter(Boolean).join(" · "),
    async run(args, ctx) {
      const remote = ctx.record.remoteTools?.find((tool) => coraName(tool.name) === name);
      if (!remote) fail("This Ubercal tool is unavailable: the owner reconnects Ubercal in Connettori to refresh its tools");
      return client(ctx).tool(remote.name, args || {}, { timeout: 60000 });
    } };
}

export const ubercal = {
  id: "ubercal", name: "Ubercal", secret: "CORA_UBERCAL_TOKEN", appSecrets: [], label: "account",
  resolveTool,
  toolsFor(record) {
    return (record.remoteTools || []).filter((tool) => REMOTE_NAME.test(tool.name)).map((tool, index) => ({
      name: coraName(tool.name),
      description: `Ubercal, the calendars ${record.account || "the owner"} merged there (Google accounts and .ics links). ${rename(tool.description)}${index === 0 && record.instructions ? ` How Ubercal works: ${rename(record.instructions)}` : ""}`,
      parameters: tool.parameters,
    }));
  },
  oauth: {
    authorize: `${ORIGIN}/oauth/authorize`,
    token: `${ORIGIN}/oauth/token`,
    register: `${ORIGIN}/oauth/register`,
    revoke: `${ORIGIN}/oauth/revoke`,
    dynamicRegistration: true,
    scopes: ["calendar"], clientAuth: "none",
    params: { resource: ENDPOINT }, tokenParams: { resource: ENDPOINT },
    async identify(ctx) { return inspect({ ...ctx, token: ctx.access, record: { mode: "oauth" } }); },
  },
  card: {
    icon: "clock", description: "Gli agenti leggono i calendari che hai già unito in Ubercal, trovano il tempo libero e aggiungono eventi su Google Calendar.", meta: "Ubercal · Calendari",
    intro: "Gli agenti usano il tuo Ubercal: gli account Google e i link .ics che hai già collegato lì, il calendario unito, i link di condivisione e le pagine di prenotazione. Non colleghi di nuovo nessun account Google a Cora.",
    writes: { oauth: "Il tuo account Ubercal: gli eventi nuovi vanno nei calendari Google che possiedi, dagli account a cui Ubercal può aggiungere eventi." },
    modes: [
      { id: "oauth", label: "Collega account", intro: "Accedi a Ubercal con Google e autorizza Cora. Torni qui automaticamente.",
        notice: "Scollegare da Cora revoca anche l'accesso su Ubercal.",
        rows: [{ title: "Il tuo account Ubercal", authorize: "Apri Ubercal" }] },
    ],
  },
};
