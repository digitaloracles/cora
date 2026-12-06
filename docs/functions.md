# Functions: dynamic sites inside Artifacts (NOT-186)

A function gives a site folder in Artifacts some code to run. Upload a static site, add a
`function.json` and a program to the same folder, and the folder's links serve the pages
and run the program for the API routes. It is meant for small backends (an invo-like
tool) that answer like any web service, so it stays simple:

- **No new object.** A folder whose published version has a `function.json` at its root is
  a dynamic site. Code, pages, review, versions and links are the folder's own.
- **Any language.** The agent names the Docker image; the program answers HTTP on `$PORT`,
  as on Cloud Run.
- **Docker**, which every space already runs for the agents' desktops: a host needs nothing
  more. A function is not a desktop: it runs only its image and its command.
- **The artifacts' permission layer**, unchanged: who may push, review before going live,
  restore, and links for people, with a password or public.

## `function.json`

`function.json` says the first and the last line of the container, both required, and,
when the program needs them, the other artifacts it reaches:

```json
{
  "image": "node:22-alpine",
  "command": ["node", "server.js"],
  "artifacts": ["progetti/report", "archivio/*"],
  "embeds": ["e2jyuVd9GHKM4fxwi6fBXQ5F"]
}
```

| Field | Meaning |
| --- | --- |
| `image` | Required. Any Docker image (`node:22-alpine`, `python:3.13-alpine`, `golang:1.23-alpine`…), pulled the first time it is needed. |
| `command` | Required. What starts the program, in `/app`: a list of words run as they are, or one line run with `/bin/sh -c` (the image must have a shell). It must listen on `0.0.0.0:$PORT`. |
| `artifacts` | Optional. Up to 20 other folders the program reads and writes on `$CORA_API` (see [Artifacts](#artifacts)): a folder (`progetti/report`), a level with every folder under it (`archivio/*`), or every folder (`*`). |
| `embeds` | Optional. Up to 10 Embed public chat tokens (24 characters, from `/embed/<token>`) whose messages the program reads read-only on `$CORA_API` (see [Embed messages](#embed-messages)). |

Everything else is Cora's, the same for every function, and `function.json` cannot change
it: the user, the filesystem, the capabilities, the network, the limits, `/data` and the
routes. Any other field is refused, so there is no build step and no variables: the
program's dependencies live in the folder (for example `node_modules`) or in the image,
and secrets are bound outside the code (see [Secrets](#secrets)).

A push (from an agent with `artifact_push`, or from the panel) that brings a `function.json`
without its image or its command, with another field, or that does not parse, is refused
with the reason: nothing is committed and no function is made. Every other path is served
from the folder's files exactly as for a site.

## Runtime

A function is on air while its folder's published version has a `function.json`: it starts
when the version is published, not at its first request, so no request waits for a
container to start.

- **Containers.** The program runs in `cora-fn-<folder id>-a` or `cora-fn-<folder id>-b`,
  the two slots of the function, with the agent's image and its command as entrypoint, as
  uid 1000 with every capability dropped, `no-new-privileges`, a read-only root filesystem,
  `/tmp` in memory (64 MB), 512 MB of memory without swap, 1 CPU and 256 processes. The
  image's own entrypoint, user and working directory do not apply; its anonymous volumes
  are removed with the container. The slot `a` listens on `$PORT` 8080, the slot `b` on 8081.
- **A new version without a gap.** A newly published version starts in the slot the
  function is not using, while the version before keeps answering; requests move to the new
  one when it answers on its port, and the old one finishes the requests it holds (up to
  the 60 second limit) before it goes. A version that does not start leaves the one before
  on air and says why in the panel; it is tried again at the next publication or with
  **Restart**. With no version on air, requests try it again at most every 10 seconds and
  get its error meanwhile.
- **Pause.** After 5 minutes without requests the container is paused (`docker pause`,
  through the Docker Engine API when Cora reaches its socket): it keeps its memory and uses
  no CPU. The next request thaws it.
- **Crashes.** A program that exits or runs out of memory is started again at once: the
  request it was serving gets a 502 with the reason (for example `the function ran out of
  memory (512 MB)`), the next ones are answered. Every 30 seconds Cora also checks that
  each function's container is there and starts the missing ones.
- **Cora restarts.** The containers outlive Cora. When Cora starts, it takes back the
  containers that run the published version (labels `cora.function` and
  `cora.functionVersion`) behind a guard with the current network policy, removes the
  others, and starts the functions that are not running.
- `/app` holds the folder's files at the version the function runs, read-only, copied once
  per version into a volume of their own.
- Cora's own parts run on a small helper image, `cora-fn-helper:<hash>` (Alpine with
  iptables, tar and socat), built on the host the first time a function starts: the
  network guard, the copy of the files and the copies of `/data`. The desktop image is not
  used.
- `/data` is a volume of the folder's own that survives versions and restarts: put the
  SQLite database there. Before a new version goes on air, Cora saves a copy of `/data`
  while the version on air is paused, so the copy is consistent (the last 10 are kept).
- A request waits at most 60 seconds (504 after that); a new container has 30 seconds to
  start listening.
- When the folder is deleted its containers, guard and file volumes are removed; `/data`
  and its copies stay on the host.

### Measured

On a DigitalOcean droplet with 2 vCPUs and 4 GB of memory (Ubuntu 24.04, Docker 29.1.3),
requests sent from the same host through a password link:

| What | Time |
| --- | --- |
| A request to a running function (median of 30) | 9 ms |
| A request to a paused function (median of 5) | 35 ms |
| The first request after the version is published | 85 ms |
| A version on air after its upload | 3.4 s with the images on the host, 11.6 s when they are downloaded |
| A new version answering after its upload, the old one serving meanwhile | 2.1 s; 229 requests during the switch, all answered, the slowest 555 ms while `/data` was copied |
| The first request after Cora restarts | 211 ms, same container |
| The first answer after the program crashed | 1.1 s |
| Restart from the panel to the first answer | 1.0 s |

## Network

The function lives in a sealed network namespace, as a sealed desktop does: a guard
container `cora-fn-net-<folder id>` holds the firewall (outbound internet allowed; private,
loopback, link-local and metadata ranges refused; inbound only the function's two ports)
and both slots join its namespace. The guard publishes ports 8080 and 8081 on `127.0.0.1`
only, so Cora reaches the function on the host's loopback and nothing else does. The guard
lives as long as the function, so a container starts again with one `docker run`.

## Artifacts

The program reads and writes artifacts over HTTP on `$CORA_API`
(`http://127.0.0.1:4400`), without a token. The guard relays that port to a unix socket
Cora opens for this function alone (`<home>/functions/<folder id>/api/s.sock`, mounted
read-only into the guard): the connection itself says which function is calling, so there
is no key to store, rotate or leak.

It reaches its own folder and the folders `function.json` lists in `artifacts`, and acts
with the rights of whoever uploaded the code it runs (the author of the published commit
that brought it), with one more rule for writes:

- it **reads** the published version of a folder that agent or person may read;
- it **writes** only where they may write **and** the folder publishes at once (Settings →
  Publishing: «Pubblica subito»). Every write is a commit published at once, signed
  `funzione di <folder>`; in any other folder it only reads;
- it never changes its own `function.json`, and its writes into its own folder do not
  restart it: it keeps running the code it was published with.

| Request | Answer |
| --- | --- |
| `GET /folders` | `{ self, folders: [{ path, read, write, why, reason, self }] }`: the folders it reaches and what it may do there. A name or a level of `artifacts` that reaches no folder is listed too, with `reason: "missing"`. |
| `GET /files?folder=<path>` | The files of the folder's published version: `{ folder, version, write, files: [{ path, size }] }`. |
| `GET` or `HEAD /file?folder=<path>&path=<file>` | The file's bytes at the published version, with the version in `X-Cora-Version`. |
| `PUT /file?folder=<path>&path=<file>` | Writes the body (25 MB at most) as that file: `201 { published, folder, path, version }`, or 200 when nothing changed. |
| `DELETE /file?folder=<path>&path=<file>` | Deletes the file, also as a published commit. |

Without `folder` a request is about the function's own folder. A folder that does not exist
answers 404; one it does not reach answers 403 with the reason (not listed in
`function.json`, the uploader may not read or write it, or it waits for reviews). A write that looks like a
token or a private key is refused with 422, as for any push, and so is a `function.json`
that is not valid. Encrypted and sealed folders are never reachable.

## Embed messages

A function can read messages from Embed public chats over the same `$CORA_API` loopback
socket, strictly read-only and without visitor contact details:

- Declare the target Embed tokens (the 24-character token from `/embed/<token>`) in
  `"embeds"` inside `function.json` (up to 10 tokens). Rotating an Embed's token revokes
  access for functions still listing the old token.
- `GET /embeds` lists the declared Embed targets with `read`, `agentId`, `agentName`,
  `reason` and `why`.
- `GET /embed/messages?embed=<token>[&since=<ms>][&limit=<1..200>][&role=visitor|agent|all]`
  returns `{ embed, agent: { id, name }, messages }` in chronological order. When `embeds`
  has a single entry, `embed` may be omitted.
- Each message carries only `id`, `visitor` (anonymous conversation hash), `name`
  (optional display name, empty when anonymous), `at`, `role` (`visitor` or `agent`) and
  `content`. Visitor `email`, `phone`, CRM notes/tags, consent metadata, source URLs,
  user agents, trace IDs and internal `error` rows are never returned.
- Access follows the author of `function.json` (`codeAuthor`): a panel user must be able
  to manage the target agent; an enabled agent may read its own Embed or, if internal and
  not sealed, Embeds managed by its owner. Sealed and external-brain agents cannot read
  other agents' Embeds. Disabled Embeds and spaces with required encryption are refused.

## Requests

- Any method and body (10 MB at most) reach the program with the original path and query.
- Cora adds `X-Cora-Access` (`people`, `password` or `public`) and, for a link for people,
  `X-Cora-Email` with the verified address. It removes its own cookies and
  `X-Cora-Password` before forwarding.
- A script opens a password link by sending the password in `X-Cora-Password`. A password
  that opened the link is checked from memory, without scrypt, as long as it comes back within
  ten minutes of its last use: a script that keeps calling pays scrypt once.
- Requests that change state (anything but GET, HEAD and OPTIONS) from a browser signed in
  to the link are accepted only from the same origin.
- A level's link runs the function of each folder under its own path
  (`/<folder>/api/...`). A link to a subfolder serves only files.

## Versions

The published version is the one that runs. A proposed commit changes nothing until it is
published; restoring an older version publishes it again, so the function rolls back with
the pages. A link pinned to a commit serves that commit's pages, but its function routes
answer only when that commit is the published one.

## Secrets

Secrets come from the vault by name. They reach the program as environment variables
with the same names (not `PORT`, `HOME`, `PATH`, `HOSTNAME`, `CORA_API` or the Docker and
proxy variables). A commit cannot bind them; these can:

- **The folder's owner**, in the panel (folder → Function → Secrets), with any secret of
  theirs.
- **An agent that may push to the folder**, on its own with `artifact_function_secrets`,
  when the function needs a key: for a request it may act on or in its own routines and
  reminders, with no approval; never in a turn opened by an email or by someone it does
  not work for. A member who talks to it in the panel has them changed only as the
  folder's owner or a reviewer, as for the folder's settings and links. Only secrets the
  agent may use itself (the vault's per-agent permission, as for `secret_import`) and, in
  a space with more owners, only secrets of the folder's owner (none when the folder has
  no known owner), whoever asks. The same limits hold to unbind: a secret the owner bound
  and the agent may not use stays until the owner unbinds it; a name gone from the vault
  can always be unbound. It never sees a value.

The function restarts with the new set. Each secret bound or unbound is in the activity
log and in the vault's log (Secrets → Log; an agent's under *Agents*), with who did it
and, for an agent, for whom.

A request saved by an earlier Cora, when an agent was asked to bind a secret by someone
who was not the folder's owner, still waits for the owner: the panel shows it under
*To approve* (Approve · Reject); on approval Cora checks again that the agent may still
push to the folder and use the secret, and the chat where it was asked hears of it. It
stops waiting once its secret is bound.

### Masking

The values of every secret the function ever had, as the vault holds them, are replaced
by `[NAME]` in everything Cora shows of it: the output (saved and live), the error of a
start, the request log (paths and errors, masked when saved and again when shown, so
lines saved by an earlier Cora too), the errors Cora answers a visitor and the answers
`artifact_function_call` returns, content type included. An unbound secret stays masked,
since the program may have printed it or kept it in `/data`. What a container printed is
masked before it is saved, also with the values it ran with. Cora keeps the names on the
folder (`functionSecretsSeen`, the ones still in the vault); for a folder bound before it
did, it reads them from every line of the vault's log about that folder. What the program
itself answers a visitor through a link is its own and is not masked.

Masking keeps a value from showing by mistake; it is not a boundary, since a program can
transform a value. The boundary is who may bind which secret.

## What people and agents see

- **Panel**, folder page, **Function** tab (when the published version has a
  `function.json`), in the section rail of the other pages, each section at its own
  address (`#/artefatti/<id>/funzione/<section>`); a phone shows the list of sections, each
  with a one-line summary, then one section with the way back:
  - **State**: running, paused, starting, a new version starting beside the one
    answering, a new version that did not start, stopped, error; version, start and last
    request, image, command, limits and routes; **Reload** and **Restart**.
  - **Secrets**: for the owner, the vault's secrets with a search by name or description
    (bound first), ticked to bind and saved; for reviewers, the bound ones; requests from
    an earlier Cora waiting for the owner (*Approve* · *Reject*).
  - **Artifacts**: the folders the function reaches, each with what it may do there
    (reads and writes, reads, nothing) and why.
  - **Embed**, when `function.json` lists any: the public chats it reads.
  - **Requests**: the last 100 (time, method, path, status, duration, who called).
  - **Output**: the program's output (last 300 lines, also of the containers before).
- **Agents**: they push with `artifact_push` as for any folder. `artifact_function_logs`
  returns the state, requests and output of a folder's function; `artifact_function_call`
  sends one request to the published function (it sees `X-Cora-Access: agent`);
  `artifact_function_secrets` lists the bound secrets and those the agent could bind, and
  binds or unbinds them on its own (see [Secrets](#secrets)). All three only for the agents who may
  push to that folder.
- **API** (panel session, owner and reviewers of the folder):
  `GET /api/artifacts/folders/:id/function` (state, spec, limits, artifacts, embeds, requests,
  output, backups, `proposals`), `POST /api/artifacts/folders/:id/function/restart`, and
  for the owner alone `PUT /api/artifacts/folders/:id/function/secrets` with
  `{ "secrets": ["NAME"] }`, `POST /api/artifacts/folders/:id/function/proposals/:name/approve`
  and `DELETE /api/artifacts/folders/:id/function/proposals/:name` (reject).

## Not in this version

Cron schedules, a function on a proposed commit, more than one instance per function,
WebSockets, custom domains and restoring `/data` from the panel.
