# Custom OpenAI-compatible and Anthropic-compatible endpoints

Cora supports custom HTTP inference endpoints configured by the space owner under **Settings › Intelligence › Custom endpoints** (`#/settings/endpoint-custom`) or directly inline inside **Agent › Brain › Model and account** (as well as the Librarian, Decider, and Default model chains) by choosing **Custom endpoints** under *Where it runs* and using **Add a new endpoint** / **New endpoint** — saving immediately selects the discovered model in the chain without reloading the page.

## Supported protocols

- **OpenAI-compatible (`openai`):** calls `GET <baseUrl>/models` for discovery and `POST <baseUrl>/chat/completions` for chat, tool calling, vision (`image_url`), reasoning (`reasoning_effort` / `reasoning_content`), and usage reporting. Compatible with NInfer, vLLM, llama.cpp (`llama-server`), SGLang, Ollama `/v1`, LiteLLM, and OpenAI-compatible proxies.
- **Anthropic-compatible (`anthropic`):** normalizes `<baseUrl>` so requests always reach `GET .../v1/models` and `POST .../v1/messages` with `anthropic-version: 2023-06-01`. Translates system messages to top-level `system`, merges adjacent same-role turns (including parallel `tool_result` blocks in one `user` turn), encodes base64 images on both user turns and tool screenshots, maps tools to `input_schema`, and parses `text`, `thinking`, and `tool_use` content blocks.

## Authentication and secret protection

- API keys are **optional** (local and tunneled servers can run without authentication).
- Authentication header defaults to `Authorization: Bearer <key>` for `openai` and `x-api-key: <key>` for `anthropic`, and can be switched per endpoint (for example, `Authorization: Bearer` in front of an Anthropic-compatible endpoint behind a Caddy reverse proxy).
- Keys are encrypted at rest in SQLite (`custom_endpoints` table) using AES-256-GCM with an HKDF-derived key (`cora custom endpoints v1`) bound to `${id}.${protocol}` AAD.
- Plaintext keys are never returned by any API endpoint or written to logs. `keyHint` and `baseUrl` are returned only to the space owner; members receive only endpoint names, protocols, status, and model IDs.
- Updating an endpoint without supplying a new `apiKey` preserves the existing encrypted key; `clearKey: true` removes it.

## Model IDs and harnesses

- **Cora harness:** `custom/<endpointId>/<modelId>` (works for both `openai` and `anthropic` endpoints, and inside encrypted spaces where CLI harnesses cannot run).
- **Hermes harness:** `hermes/custom/<endpointId>/<modelId>` (automatically exposed for `openai` endpoints; respects Hermes's 64K context floor when the endpoint reports context lengths).
- Model IDs containing slashes (such as `Qwen/Qwen4-35B-A3B`) are preserved intact.
- If a server does not expose `/models` (HTTP 404/405/501), manually configured model IDs allow saving and running against the endpoint cleanly.
- Deleting an endpoint is refused while any agent (primary model or fallback) or space setting (`defaultModel`, `decisionModel`, `brainModel`, or backups) references it. Switching an endpoint away from `openai` is refused while Hermes references it.

## API routes

- `GET /api/custom-endpoints` — list endpoints (owner sees `baseUrl` and `keyHint`; members receive redacted views).
- `POST /api/custom-endpoints/probe` — owner-only non-destructive connectivity and model discovery check (supports `endpointId` to reuse a stored key while editing).
- `POST /api/custom-endpoints` — owner-only create (validates URL, probes by default, encrypts key, refreshes model catalog).
- `GET /api/custom-endpoints/:id` — inspect one endpoint.
- `PUT /api/custom-endpoints/:id` — owner-only update.
- `POST /api/custom-endpoints/:id/probe` — owner-only live probe and model list refresh.
- `DELETE /api/custom-endpoints/:id` — owner-only delete (blocked while referenced).
