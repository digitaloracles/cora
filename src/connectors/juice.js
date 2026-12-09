import { randomUUID } from "node:crypto";
import { mcpClient } from "./remote-mcp.js";
import { fail } from "./tooling.js";

const endpoint = "https://api.tryjuice.ai/mcp";
const actions = new Map(Object.entries({
  get_account: "Read the connected Juice account's credit balance, active jobs and limits.",
  list_models: "List Juice design models and the default model.",
  create_generation: "Generate a design using the connected account's Juice credits. Reuse an idempotency_key when retrying the same request.",
  wait_for_generation: "Wait for one or more Juice designs to finish, up to 55 seconds per call.",
  get_generation: "Check a design's status, usage and available artifacts.",
  get_generation_html: "Get the finished design's HTML. With a desktop the complete file is saved under /home/agent/work/juice/.",
  get_generation_download_url: "Get expiring private download links for the finished HTML and JSON. Anyone with a link can download until it expires.",
  list_generations: "List the connected account's generations, with status filters and cursor pagination.",
  share_generation: "Publish a completed design at a public link when the user asks to share it.",
  get_generation_share: "Read a design's existing share link.",
  unshare_generation: "Revoke a design's public link.",
  cancel_generation: "Cancel a pending or running generation. Work already completed may be billed.",
  delete_generation: "Permanently delete the selected generation's HTML and hosted images.",
}));

function client({ token, request, api }) {
  return mcpClient({ name: "Juice", id: "juice", endpoint: api.juice || endpoint, request,
    headers: { Authorization: `Bearer ${token}`, "User-Agent": "Cora/1.0 (Juice connector)" },
    refusal(status, data) {
      fail(`Juice HTTP ${status || "unavailable"}: ${String(data?.error?.message || data?.message || "request refused").slice(0, 400)}`);
    } });
}

async function checkKey(ctx) {
  const remote = client(ctx);
  const account = await remote.tool("get_account");
  if (account.enabled !== true || !account.auth?.id) fail("Juice did not confirm an enabled account");
  const remoteTools = [], cursors = new Set(), names = new Set();
  let cursor;
  do {
    const page = await remote.rpc("tools/list", cursor ? { cursor } : {});
    if (!Array.isArray(page.tools)) fail("Juice returned an invalid tool catalog");
    for (const { name, inputSchema } of page.tools) {
      if (!actions.has(name)) continue;
      if (names.has(name) || inputSchema?.type !== "object") fail("Juice returned an invalid tool definition");
      names.add(name);
      remoteTools.push({ name, parameters: inputSchema });
    }
    cursor = page.nextCursor;
    if (cursor && (cursors.has(cursor) || cursors.size >= 20)) fail("Juice returned invalid catalog pagination");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (!names.has("get_account") || !names.has("create_generation")) fail("Juice did not confirm its design tools");
  return { workspace: "Juice", account: String(account.auth.name || "").slice(0, 120), remoteTools };
}

async function htmlFile(remote, args, ctx) {
  const reply = await remote.rpc("tools/call", { name: "get_generation_html", arguments: args });
  const html = reply.content?.find((part) => part.type === "text")?.text;
  if (reply.isError) fail(`Juice: ${String(html || "HTML unavailable").slice(0, 400)}`);
  if (typeof html !== "string" || !html.trim()) fail("Juice returned no HTML");
  if (html.includes(ctx.token)) fail("Juice echoed the account credential in the design");
  if (!ctx.writeFile) {
    if (JSON.stringify({ html }).length > 39000) fail("The full HTML requires a desktop or juice_get_generation_download_url");
    return { html };
  }
  const bytes = Buffer.from(html);
  const path = `/home/agent/work/juice/design-${randomUUID()}.html`;
  await ctx.writeFile(path, bytes);
  return { path, bytes: bytes.length };
}

export const juice = {
  id: "juice", name: "Juice", secret: "CORA_JUICE_TOKEN", appSecrets: [], label: "account", checkKey,
  toolsFor(record) {
    return (record.remoteTools || []).filter(({ name }) => actions.has(name)).map(({ name, parameters }) => ({
      name: `juice_${name}`, description: actions.get(name), parameters,
    }));
  },
  resolveTool(name) {
    if (typeof name !== "string" || !name.startsWith("juice_")) return null;
    const action = name.slice(6);
    if (!actions.has(action)) return null;
    return { name, summarize: () => action,
      async run(args, ctx) {
        if (!ctx.record.remoteTools?.some((tool) => tool.name === action)) fail("This tool is unavailable on the connected Juice account");
        const remote = client(ctx);
        if (action === "get_generation_html") return htmlFile(remote, args, ctx);
        return remote.tool(action, args, { timeout: 75000 });
      } };
  },
  card: {
    icon: "palette", description: "Crea design in HTML con immagini generate da Juice.", meta: "Juice · Design",
    intro: "Gli agenti autorizzati possono creare un design da una descrizione e scaricare il file HTML. Ogni generazione usa il credito del tuo account Juice.",
    writes: { key: "L’account Juice associato alla chiave API." },
    modes: [{ id: "key", label: "Chiave API", body: { mode: "key" },
      rows: [{ title: "La chiave", steps: [["Crea una chiave nella ", { href: "https://tryjuice.ai/platform/dashboard/keys", text: "pagina delle chiavi API di Juice" }, " e inseriscila qui."]],
        field: { name: "token", type: "password", label: "Chiave API di Juice" }, submit: "Verifica e collega" }] }],
  },
};
