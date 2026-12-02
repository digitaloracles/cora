# Functions: dynamic sites inside Artifacts (NOT-186)

A function gives a site folder in Artifacts some code to run. Upload a static site, add a
`function.json` and a program to the same folder, and the folder's links serve the pages
and run the program for the API routes. It is meant for small internal backends (an
invo-like tool), not as a production platform, so it stays simple:

- **No new object.** A folder whose published version has a `function.json` at its root is
  a dynamic site. Code, pages, review, versions and links are the folder's own.
- **Any language.** The program answers HTTP on `$PORT`, as on Cloud Run.
- **Docker**, which every space already runs for the agents' desktops: a host needs nothing more.
- **The artifacts' permission layer**, unchanged: who may push, review before going live,
  restore, and links for people, with a password or public.

## `function.json`

```json
{
  "command": "node server.js",
  "build": "npm ci --omit=dev",
  "image": "",
  "routes": ["/api/*"],
  "memory": 256,
  "cpus": 0.5,
  "timeout": 30,
  "env": { "NODE_ENV": "production" }
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `command` | required | Started with `sh -c` in `/app`; must listen on `0.0.0.0:$PORT`. |
| `build` | none | Run once per published version, in the same isolation, with `/app` writable. |
| `image` | the desktop image | Any Docker image for other languages (`golang:1.23`, `php:8.3-cli`…). The desktop image has Node 22 and Python 3. |
| `routes` | `["/api/*"]` | Paths that go to the program. `*` only at the end; `"/*"` sends everything. |
| `memory` | 256 | MB, 64 to 1024. |
| `cpus` | 0.5 | 0.1 to 2. |
| `timeout` | 30 | Seconds per request, 1 to 300. |
| `env` | `{}` | Plain variables. Secrets never go here. |

Every other path is served from the folder's files exactly as for a site. A `function.json`
that does not parse, or a `command` that is missing, makes the function routes answer 502
with the reason, and the panel shows it.

## Runtime

- One container per function, named `cora-fn-<folder id>`, on the published version only. It
  starts on the first request and is removed after 10 minutes without requests; the next
  request starts it again.
- The container runs as uid 1000 with every capability dropped, `no-new-privileges`, a
  read-only root filesystem, `/tmp` in memory (64 MB), and limits on memory, CPU and
  processes (128).
- `/app` holds the folder's files at the published version, read-only. When `build` is set,
  Cora copies the files to a fresh volume, runs `build` there with `/app` writable and
  10 minutes at most, then serves that volume read-only. A failed build keeps the version
  off the air and shows its output.
- `/data` is a volume of the folder's own that survives versions and restarts: put the
  SQLite database there. Before a new version goes on air, Cora saves a copy of `/data`
  (the last 10 are kept).
- A request waits at most `timeout` seconds (504 after that); the program has 30 seconds
  to start listening.

## Network

The function lives in a sealed network namespace, as a sealed desktop does: a guard
container `cora-fn-net-<folder id>` holds the firewall (outbound internet allowed; private,
loopback, link-local and metadata ranges refused; inbound only the function's port) and the
function joins its namespace. Cora reaches the function only on `127.0.0.1`.

## Requests

- Any method and body (10 MB at most) reach the program with the original path and query.
- Cora adds `X-Cora-Access` (`people`, `password` or `public`) and, for a link for people,
  `X-Cora-Email` with the verified address. It removes its own cookies and
  `X-Cora-Password` before forwarding.
- A script opens a password link by sending the password in `X-Cora-Password`.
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

Secrets come from the vault by name. The folder's owner binds them in the panel (folder →
Function → Secrets): a commit cannot. They reach the program as environment variables
with the same names, and their values are replaced by `[NAME]` in everything Cora shows of
the function: output, errors and the request log.

## What people and agents see

- **Panel**, folder page, **Function** tab (when the published version has a
  `function.json`): state, version, the last 100 requests (time, method, path, status,
  duration), the program's output (last 300 lines), **Restart**, and the secret bindings.
- **Agents**: they push with `artifact_push` as for any folder. `artifact_function_logs`
  returns the state, requests and output of a folder's function; `artifact_function_call`
  sends one request to the published function (it sees `X-Cora-Access: agent`). Both only
  for the agents who may push to that folder.
- **API** (panel session, owner and reviewers of the folder):
  `GET /api/artifacts/folders/:id/function` (state, requests, output, build log, backups),
  `POST /api/artifacts/folders/:id/function/restart`, and for the owner alone
  `PUT /api/artifacts/folders/:id/function/secrets` with `{ "secrets": ["NAME"] }`.

## Not in this version

Cron schedules, a function on a proposed commit, more than one instance per function,
WebSockets, custom domains and restoring `/data` from the panel.
