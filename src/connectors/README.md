# Connectors

A connector lets Cora's agents work on an outside service (Linear, Asana, Canva, Google
email, …) with a key, an OAuth app or an account that a person connects once, in the
panel under **Connettori**.

The person pastes what the service gives them. Cora checks it against the service,
seals it in the vault and lets the owner choose which agents may use it. Those agents
then get **one Cora tool per action** on the Cora MCP server (`asana_create_task`,
`linear_comment`, `canva_export_design`, `gmail_search`, …), plus one generic call per service
(`asana_api`, `linear_graphql`, `canva_api`, `gmail_api`, `lovable_mcp`) for what no action covers.
Cora adds the key to every call itself. The agent never sees the key, does not need
`curl` or `secret_import`, and does not have to work out the API on its own. An agent
that is not authorised for a connector does not even see its tool.

## Layout

| File | What it holds |
| --- | --- |
| `index.js` | The registry: the list of connectors, in the order the panel shows them, and the catalogue the panel reads. |
| `key-connectors.js` | `KeyConnectors`: connect, verify, authorise agents, disconnect, and run the agents' tools. |
| `tooling.js` | Helpers shared by the actions: `fail` (a refusal the agent reads), `count`, `list`, `pick` (by id or name), `localFile` (a file from the agent's computer). |
| `linear.js` | Linear: a personal API key; 15 `linear_` actions (issues, comments, projects, cycles, labels, states) and `linear_graphql`. |
| `asana.js` | Asana: one or more accounts, each with a personal access token or an OAuth app; 17 `asana_` actions (tasks, subtasks, sections, comments, attachments, projects) and `asana_api`. |
| `canva.js` | Canva: an OAuth integration authorised by the owner; 20 `canva_` actions (designs, exports, uploads, folders, brand templates, comments) and `canva_api`. |
| `firecrawl/index.js` | Firecrawl: the official remote MCP server, with API key or dynamically registered OAuth; exact tools and schemas discovered on connection, scoped to the selected team. |
| `earendil.js` | Eärendil studio: the studio's own MCP server (`earendil.studio/api/mcp`, stateless Streamable HTTP) with an agent key `earendil_…`; its tools discovered on connection and offered as `earendil_<name>`, audio and pictures saved on the agent's computer. |
| `higgsfield.js` | Higgsfield: the official remote MCP server (`mcp.higgsfield.ai/mcp`) with the owner's account, through OAuth on Higgsfield's Clerk with a dynamically registered public client, PKCE and refresh tokens; its catalog (over 200 tools) read on connection; the main tools are offered whole as `higgsfield_<name>`, the others through `higgsfield_tool_info` and `higgsfield_call`; pictures saved on the agent's computer. The MCP server takes no API key. |
| `monid.js` | Monid: the official remote MCP server (`mcp.monid.ai/v1`, stateless Streamable HTTP) with a workspace API key or the owner's account (OAuth on Monid's Clerk with a dynamically registered public client, PKCE and refresh tokens); its tools (`monid_discover`, `monid_inspect`, `monid_run`, `monid_get_run`, …) read on connection and offered whole; long run outputs saved on the agent's computer. |
| `treg.js` | Treg: the official remote MCP server (`treg.to/mcp/`, stateless Streamable HTTP) with a team API key / agent token or the owner's account (OAuth 2.1 DCR, PKCE S256, MCP resource, refresh tokens); verified via `balance`; its 13 tools (`treg_catalog_search`, `treg_catalog_get`, `treg_call`, `treg_call_media`, `treg_call_result`, `treg_task_status`, `treg_balance`, `treg_my_tools`, …) offered whole; long outputs and audio saved on the agent's computer. |
| `remote-mcp.js` | Shared JSON/SSE transport, sessions, recovery and image files for Lovable and Firecrawl. |
| `lovable.js` | Lovable: the official MCP server (`mcp.lovable.dev`), reached by Cora as an MCP client with the owner's OAuth token; 31 `lovable_` actions (projects, the project agent's messages, diffs and files, knowledge, skills, database, deploy, analytics, uploads) and `lovable_mcp`. The account's workspaces are kept on the record; the owner picks a default one in the card, which tools use when the agent names none (`settle`, `dress`, `prepare` hooks). |
| `ubercal.js` | Ubercal: the person's own ubercal (ubercal.fluxkit.dev) as an MCP server, with a dynamically registered public client and PKCE; its tools (`get_overview`, `list_events`, `find_free_time`, `list_bookings`, `list_google_calendars`, `create_event`, `sync_now`) become `ubercal_<name>`. The calendars are the ones already merged in Ubercal: no Google account is connected to Cora. |
| `google.js` | Google: accounts connected through Cora's OAuth broker (`GoogleConnector`); 14 `gmail_` actions (send, reply, search, read, attachments, labels, archive, drafts) and `gmail_api`. |
| `outlook.js` | Outlook: Microsoft accounts (Outlook.com, Hotmail, Microsoft 365) connected through Cora's broker on usecora.space; 12 `outlook_` actions on Microsoft Graph (search, read, conversations, send, reply, drafts, categories, flags, moves, folders, attachments) and `outlook_api`. |
| `google-drive.js` | Google Drive on the same accounts: 16 `drive_` actions (search, file details, read as text, download and export, upload, create Docs/Sheets/Slides/text, rename/move/new version, folders, copy, trash, share/unshare, permissions, comments, shared drives) and `drive_api`. |

A connector that declares `multi` holds several connections (Linear workspaces, Asana accounts):
each has its own vault secret (the first takes the module's `secret`, the next ones a suffixed
name), its own OAuth app and its own authorised agents, and the panel addresses it with
`?connection=<id>`. `multi.identity` names the field that tells two connections apart (an id,
then a name), so the same workspace or account is never connected twice. An agent authorised
on two or more connections gets a required `multi.param` (`workspace` for Linear, `account` for
Asana) on every tool; with one, nothing changes.

Google is `kind: "google"`: its card has its own flow in the panel (one card, several
accounts, agents chosen per account), and `GoogleConnector` serves its tools, which
`KeyConnectors` hands over to it. What the broker asks Google for is the space's
`CORA_GOOGLE_CONNECTOR_ACCESS`, a comma list of parts: `send` (`gmail.send`, the default),
`mail` (`gmail.modify` alone, which also drafts and sends) and `drive` (the whole Drive, `drive`),
e.g. `mail,drive`. Each account keeps the scopes it actually granted, and each action declares
`needs` (send, draft, read, change for Gmail; drive, drive_write for Drive): an agent sees an
action only when one of its accounts allows it. `drive.readonly` gives only the reading Drive
actions, `drive.file` all of them on the files Cora created. Accounts connected before keep
their scopes until they are reconnected. Gmail tools take the account as `from`, Drive tools
as `account`.

## The panel reads the catalogue from here

`GET /api/connectors` answers `catalog`: every module's `id`, `name`, `kind`, vault names,
`tool` and `card`, never a value. `web/app.js` draws the catalogue cards and every key
connector's form from it, so **a new key connector needs no panel code**. The card's
texts are Italian. The panel translates them through `web/i18n.js` like the rest of
the UI, so add the English for each new text there.

## Adding a connector

1. **Write `<service>.js`** next to the others and export one object:

   ```js
   export const acme = {
     id: "acme",               // used in /api/connectors/keys/<id> and in the records
     name: "Acme",             // shown in the panel and in errors
     secret: "CORA_ACME_KEY",  // the vault name of the key agents work with
     appSecrets: [],           // optional: vault names for an app's client ID and secret
     label: "workspace",       // what the account is called in the card
     oauth: { /* optional: authorise an app with the owner's account, see below */ },
     card: { /* the catalogue card and the forms, see below */ },
     tools: [{                 // one entry per action an agent may take
       name: "acme_create_item",
       description: "Acme: create an item in a project …",   // or (record) => "…"
       parameters: { type: "object", properties: { /* JSON Schema */ }, required: [] },
       summarize(args) { /* optional: one line for the activity log, never a key or a body */ },
       async run(args, ctx) { /* returns the data the agent reads; fail("…") to refuse */ },
     }],
     context(ctx) { return { ...ctx, acme: client(ctx) }; },  // optional: a client every run shares
     settle(checked, previous) { /* optional: what a (re)connection keeps, e.g. the owner's default workspace */ },
     dress(definition, record) { /* optional: the agent-facing definition for this record, e.g. a default named */ },
     prepare(tool, args, record) { /* optional: args before run, e.g. the default workspace or a name → id */ },
   };
   ```

2. **List it in `index.js`** in `CONNECTORS`.
3. **Teach `KeyConnectors.connect`** (keys and app credentials) to check the credential with the service before it
   is stored (see `checkLinear` and `checkAsana`): a wrong key is refused at once, with a
   message the person understands, and nothing reaches the vault.
4. **Add the English** for the card's texts in `web/i18n.js`.
5. **Test it** in `test/connector-<service>.test.js` against a fake service: every action,
   the refusals, and the tools not appearing for an agent that is not authorised. Then try
   the actions live on a test project of the real service, and remove what the test made.

## The card

```js
card: {
  icon: "list",                 // an icon name from web/app.js
  description: "…",             // the catalogue card
  meta: "Acme · Progetti",      // the line under it
  workspacePicker: true,        // optional: once connected, a «Workspace predefinito» select from record.workspaces
  intro: "…",                   // the first paragraph of the detail, also once connected
  modes: [{                     // one form per way to connect; two or more get a switch
    id: "key",                  // compared with the record's mode to open the right one
    label: "Chiave personale",  // the switch button (only with two or more modes)
    ready: "app",               // optional: the record status that shows «App pronta»
    intro: "…", notice: "…",    // optional: replace the intro, add a warning
    body: { mode: "pat" },      // fixed fields sent with the form
    rows: [{
      title: "1. La chiave", hint: "…",
      steps: ["copia la chiave;", ["apri ", { href: "https://…", text: "…" }, ", poi ", { code: "CORA_ACME_KEY" }]],
      field: { name: "token", type: "password", label: "Chiave di Acme", placeholder: "" },
      fields: [{ name: "clientId", title: "Client ID", label: "…" }],  // stacked fields instead of one
      submit: "Verifica e collega",  // posts every field of the mode to /api/connectors/keys/<id>
      note: "…",                    // a muted line, e.g. for a step that opens later
    }],
  }],
  optional: { intro, notice, off, start, restart, later, done },  // a «not now» choice before the form
}
```

## Writing the actions

- **One tool per action an agent takes**, named `<service>_<verb>_<thing>`, plus one generic
  call (`<service>_api`) for the rest. Let agents name things as people do: resolve a
  project, team, label or state by name (`pick` in `tooling.js`) and refuse an ambiguous
  name with the candidates, so the agent can choose.
- Keep descriptions short and concrete: every description travels with every turn of every
  authorised agent. Say what is final (a send, a delete) and whose name the action carries.
- **Files** come from the agent's computer through `ctx.readFile` (`localFile`), and go to it
  through `ctx.writeFile` (inside `/home/agent/work` only): an agent never pastes bytes.
- `run` gets `ctx` with `token`, `request`, `api`, `record`, `readFile`, `writeFile`, plus what
  `context` adds. It returns plain data; `fail(message)` refuses with a message the agent
  reads as `error: …`.
- **Use `request`, never `fetch`.** `request(url, { method, headers, body })` answers
  `{ status, data }` and throws only when the service does not answer. Put the key into
  the headers yourself, from `token`.
- **Take base URLs from `api`**, so tests can point them at a fake service. Add new ones
  to `KeyConnectors` (constructor and `runTool`).
- **Refuse bad input** with `fail`: no host in a path, no `..`, only the methods the
  service has.
- **Return compact data**: the fields an agent needs, not the service's whole object. Cora
  turns it into text, cuts it at 40,000 characters and removes the key if a service ever
  echoes it.
- Agents act **as the account that made the key**. Say so in the description, so an agent
  knows whose name its comments and tasks will carry.

## OAuth apps

When a service has no personal keys (Canva) or the owner prefers an app (Asana), the module
declares `oauth` and `KeyConnectors` runs the whole authorisation; the module writes no
OAuth code:

```js
oauth: {
  authorize: "https://acme.example/oauth/authorize",  // the page the owner accepts on
  token: "https://api.acme.example/oauth/token",      // code → tokens, refresh → tokens
  scopes: ["read", "write"],                          // joined with spaces; [] for none
  clientAuth: "basic",                                // "basic" header or "body" fields
  async identify({ access, request, api }) {          // who authorised: shown in the card
    return { workspace: "…", account: "…" };
  },
},
```

1. The card's form saves the app's client ID and secret under `appSecrets` (the record's
   status becomes `app`, the mode's `ready`).
2. The panel shows Cora's redirect URL (`<origin>/connectors/oauth/<id>/callback`, from the
   catalogue) to add to the app, and an «Autorizza» button:
   `POST /api/connectors/keys/<id>/authorize` answers the service's page, with PKCE (S256)
   and a nonce in a cookie.
3. The service sends the owner back to the callback; Cora trades the code for tokens,
   calls `identify`, and seals `{ access_token, refresh_token, expires_at }` under the
   module's `secret`. The record becomes `connected` with mode `oauth`.
4. On every tool call Cora renews the access token when it is about to expire and stores a
   rotated refresh token at once (Canva hands out a new one each time). `run` receives the
   access token as `token`, exactly as with a key.

Tests point `authorize` and `token` at a fake service with
`keyConnectors.oauthUrls[<id>] = { token: "http://127.0.0.1:…/token" }`.

### Apps held by Cora's broker

Some services are connected through an app that Cora itself registered (Outlook, on Microsoft
Entra), so the owner registers nothing. The module declares `oauth: { broker: "microsoft" }`
and holds no endpoints: the app's secret lives only on usecora.space
(`cloud/src/microsoft-connector.js`), which also has Cora's redirect address.

1. «Accedi con Microsoft» calls `POST /api/connectors/keys/<id>/authorize`: Cora keeps a nonce
   and a PKCE verifier and answers `<broker>/connectors/microsoft/start?space&nonce&challenge`.
   The broker is the space's `CORA_CLOUD_URL` (with `CORA_CLOUD_SPACE`); a Cora without them
   cannot connect the service.
2. The broker signs the state, sends the owner to Microsoft, and sends the browser back to the
   space at `/connectors/microsoft/callback`. Cora reads its nonce from the signed state, checks
   it against the cookie of the browser that started, and trades the code through
   `<broker>/connectors/microsoft/exchange` with its verifier.
3. The vault keeps `{ access_token, refresh_token, grant, expires_at }`. The grant is the
   broker's signature binding that refresh token to the space; renewals go through
   `<broker>/connectors/microsoft/refresh`, which answers Microsoft's rotated refresh token and
   a new grant, stored at once.

The connector is `multi` by account: connecting an account already there renews it in place,
with its agents; another account gets its own vault secret.

### Quick access through a loopback client

Some services (Lovable) register OAuth clients on their own only for loopback redirect
URLs. A module that declares `oauth.register` and `oauth.loopback` gets a second way in,
mode `quick`, on any plan of the service:

1. «Apri Lovable» calls `POST /api/connectors/keys/<id>/authorize?mode=quick`: Cora
   registers itself once as a public client (`token_endpoint_auth_method: none`), keeps
   its client ID in the vault as `<secret>_QUICK_CLIENT_ID`, and answers the consent page,
   which the panel opens in a new tab.
2. After consent the service sends that tab to the loopback address, which does not
   load. The owner pastes the address into the card; `POST /api/connectors/keys/<id>`
   with `{ mode: "quick", returned }` checks its origin, path, state and the person who
   started it, then trades the code (PKCE, no secret) like the callback would.
3. Renewals send only the client ID. Disconnecting removes the token and the client ID.

`oauth.tokenParams` adds fields to every token call (Lovable wants `resource`).

### Services that are MCP servers

When a service offers only an MCP server (Lovable), the module is the MCP client:
`client()` in `lovable.js` opens a Streamable HTTP session (`initialize`, then
`notifications/initialized`), keeps the `Mcp-Session-Id` per endpoint and token, reopens
it once on a 404, and reads the JSON-RPC answer from JSON or from the SSE stream. Each
action is still one Cora tool with its own schema; the generic tool calls any server tool
by name and lists them with `tools/list`. `request` answers `headers` and `text` besides
`status` and `data` for this.

## Dynamic remote MCP connectors

Firecrawl lives in `firecrawl/index.js`. It supplies provider URLs, account/card copy,
credential verification, tool discovery and authorization guidance. It does not own
panel routes or an OAuth implementation. `KeyConnectors` supports a module's
`checkKey`, `toolsFor(record)` and `resolveTool(name)` hooks; the registry routes the
provider's namespace and execution checks the saved, verified catalog again. Exact
JSON schemas are retained, including nested fields. Reconnect to refresh availability.
No tool appears before an owner grants that connected account to an agent.

`oauth.dynamicRegistration` reuses the public-client registration path with the
actual Cora callback URI, PKCE and the existing cookie/nonce checks. The client ID
and tokens remain in the vault. Refreshes are serialized and rotated refresh tokens
are saved before reuse. An optional `oauth.revoke` removes local agent access immediately and then revokes the refresh token; failed
remote revocation remains visible and retryable with agents disabled.
Disconnecting cancels pending callbacks. API keys are removed from Cora; users revoke
them separately in the provider dashboard.

Lovable, Firecrawl and Eärendil studio use `remote-mcp.js`: initialization, JSON/SSE replies,
strict RPC-id matching, session caching (also for stateless servers that send no session id),
one retry after a session 404, and image and audio files on the authorized agent desktop. Credit/rate refusals are never replayed.
Firecrawl's module marks monitors, crawl, agent, interaction and monitor deletion
with their authorization and credit implications. Connecting a service is not
authorization to start recurring jobs.

Official contracts: [MCP](https://docs.firecrawl.dev/mcp-server),
[tools](https://docs.firecrawl.dev/mcp-server/tools),
[authentication](https://docs.firecrawl.dev/authentication),
[OAuth](https://docs.firecrawl.dev/oauth). OAuth tokens target the MCP resource,
not the REST API. Keyless search/scrape/parse can verify the shared transport;
account sign-in and paid tools still require an owner-authorized account check.

## Ubercal

`ubercal.js` reaches the person's own ubercal at `https://ubercal.fluxkit.dev/mcp`. Ubercal is
its own OAuth authorization server: Cora registers a public client (`/oauth/register`), the owner
signs in with Google on Ubercal and presses Allow, and Cora trades the code with PKCE and the MCP
resource. The card shows the account `get_overview` names. Every Ubercal tool is offered whole as
`ubercal_<name>`, with Ubercal's schema; names inside descriptions are rewritten to the agent's
names. Ubercal already holds the Google grants of the calendars the person merged there, so
agents read them, and add events to owned calendars through accounts that already let Ubercal add
events, without Cora asking Google for anything. Disconnecting revokes the grant on Ubercal.

## Eärendil studio

`earendil.js` follows the same dynamic pattern. The person creates an agent key in the
studio (Agent → Connect → Agent key, `earendil_…`); `checkKey` reads `tools/list` with it,
so a wrong, revoked or expired key (401) and an account without a subscription (402) are
refused before anything reaches the vault. The studio's tool names have no namespace
(`list_projects`, `listen`), so Cora offers them as `earendil_<name>` and rewrites the
names inside descriptions and schemas; the studio's `initialize` instructions travel with
`earendil_list_projects`. Calls wait up to 300 s, because `listen` follows real playback
in a studio in Agent mode and the video tools wait for the picture. The WAV of `listen`
and every picture go to `/home/agent/work/earendil/`; an answer longer than 36,000
characters (a long transcript) is written whole to a JSON file there and the agent gets
the short fields plus `full_answer`. `earendil_video_add_picture` also takes `path`, a
picture on the agent's computer, sent to the studio as base64.

`higgsfield.js` signs in on Higgsfield's Clerk (`higgsfield.ai/_clerk`) with a public
client registered dynamically, PKCE S256, scopes `openid email offline_access` and the MCP
resource `https://mcp.higgsfield.ai/mcp`; the card shows the e-mail of the `id_token`.
Higgsfield's catalog has over 200 tools and about 640 KB of schemas, too much for an
agent's context. Cora keeps the whole catalog in the record but offers only the main
tools whole (`CORE`: generation of images, video and audio, models, presets, job status,
media upload, balance, voices), about 50 KB. Every other tool is reached by name:
`higgsfield_tool_info` lists them (with `readOnly` and `destructive`) or answers one
description and schema, and `higgsfield_call` runs it with its arguments. Names inside
descriptions are rewritten to `higgsfield_<name>` only for the tools offered whole; the
others keep Higgsfield's spelling, which is the name `higgsfield_call` takes. A remote
tool whose Cora name would shadow the gateway is skipped. Disconnecting revokes the
refresh token on Clerk's revocation endpoint, with the client's own `client_id` (Clerk
refuses an anonymous revocation); the access token already issued stays valid until it
expires, as Clerk issues it.

## Monid

`monid.js` reaches Monid's MCP server at `https://mcp.monid.ai/v1`, a tool gateway over
thousands of paid data endpoints with one prepaid balance. The server takes both a workspace
API key (`monid_live_…`, created at app.monid.ai → API keys) and an OAuth access token as
`Bearer`, so the card has both modes. `checkKey` reads `tools/list` with the key (a wrong,
revoked or expired key answers 401 and nothing reaches the vault); the account sign-in goes
to Monid's Clerk (`clerk.app.monid.ai`) with a public client registered at
`mcp.monid.ai/oauth/register`, PKCE S256, scopes `openid profile email offline_access
user:org:read` and the MCP resource; the card shows the e-mail of the `id_token`. Both read
the workspace's slug with `monid_list_workspaces` (free) for the card. Monid already names
its tools `monid_<name>`, so they are offered whole under the same names, with the server's
`initialize` instructions on `monid_discover`. Cora adds who pays to each description:
`monid_run` spends the balance (inspect first, `maxCost`, ask the owner before expensive or
repeated runs), `monid_topup` answers a payment link for the owner, destructive tools only
on an explicit request. `monid_run` and `monid_get_run` wait up to 300 s; an answer longer
than 36,000 characters goes whole to `/home/agent/work/monid/` and the agent gets the short
fields plus `full_answer`. A 402 (balance) or 429 is reported once and never replayed.
Disconnecting revokes the refresh token on Clerk with the client's own `client_id`; a key is
only removed from Cora. The agents' guide to the workflow is the skill `skills/monid` in
this repository, installed from the agent's Skill tab with `digitaloracles/cora@monid`.

## Treg

`treg.js` reaches Treg's MCP server at `https://treg.to/mcp/`, a tool gateway over 4,600+
external API endpoints (with daily `:free` routes and pay-as-you-go metering) plus the
connected team's own registered tools and keys (`my_tools`). The server accepts both a team
API key / agent token (`treg_…`, from `https://treg.to/app#orgs/keys`) and an OAuth access
token as `Bearer`, so the card exposes both modes. Because Treg's MCP server responds 200 to
`initialize` and `tools/list` even for an invalid bearer token, `inspect()` always calls
`balance` and refuses any credential that returns `error` or no active `team`, while reading
the team's display name (`team_name || team`) and verified identity (`identity`) for the card.
Account sign-in uses OAuth 2.1 dynamic client registration (`/oauth/register`), PKCE S256,
scopes `treg:catalog treg:call treg:read`, resource `https://treg.to/mcp/` and refresh token
rotation; disconnecting revokes the refresh token family on `/oauth/revoke`. Treg's tools are
prefixed `treg_`, with server `initialize` instructions attached to `treg_catalog_search` and
guidance on `:free`, `max_cost_usd`, cost confirmations over $0.01 / batch loops, and
`treg_call_result` recovery. `treg_call`, `treg_call_media`, `treg_call_result` and
`treg_task_status` wait up to 300 s; answers over 36,000 characters and raw `audio/*` media
are saved under `/home/agent/work/treg/`. The agents' workflow guide is `skills/treg/SKILL.md`
(`digitaloracles/cora@treg`).
