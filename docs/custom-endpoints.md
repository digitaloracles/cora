# Custom OpenAI-compatible and Anthropic-compatible endpoints

Cora supports custom HTTP inference endpoints configured by the space owner under **Settings › Intelligence › Custom endpoints** (`#/settings/endpoint-custom`) or directly inline inside **Agent › Brain › Model and account** (as well as the Librarian, Decider, and Default model chains) by choosing **Custom endpoints** under *Where it runs* and using **Add a new endpoint** / **New endpoint** — saving immediately selects the discovered model in the chain without reloading the page.

## Supported protocols

- **OpenAI-compatible (`openai`):** calls `GET <baseUrl>/models` for discovery and `POST <baseUrl>/chat/completions` for chat, tool calling, vision (`image_url`), reasoning (`reasoning_effort` / `reasoning_content`), and usage reporting. Compatible with NInfer, vLLM, llama.cpp (`llama-server`), SGLang, Ollama `/v1`, LiteLLM, and OpenAI-compatible proxies.
- **Anthropic-compatible (`anthropic`):** normalizes `<baseUrl>` so requests always reach `GET .../v1/models` and `POST .../v1/messages` with `anthropic-version: 2023-06-01`. Translates system messages to top-level `system`, merges adjacent same-role turns (including parallel `tool_result` blocks in one `user` turn), encodes base64 images on both user turns and tool screenshots, maps tools to `input_schema`, and parses `text`, `thinking`, and `tool_use` content blocks.

## Harness × protocol compatibility

Every compatible CLI harness runs against custom endpoints **without requiring a subscription login or provider API key**.

| Harness | Model ID format | OpenAI (`openai`) | Anthropic (`anthropic`) | Notes |
| --- | --- | --- | --- | --- |
| **Cora harness** | `custom/<endpointId>/<modelId>` | Yes | Yes | Works inside encrypted spaces where CLI harnesses cannot run. |
| **Hermes** | `hermes/custom/<endpointId>/<modelId>` | Yes | Yes | Uses `api_mode: anthropic_messages` for Anthropic; enforces 64K min context when reported. |
| **Pi** | `pi/custom/<endpointId>/<modelId>` | Yes | Yes | Uses `openai-completions` / `anthropic-messages`; strips `reasoning_details` via loopback proxy. |
| **DeepSeek Harness (`dsh`)** | `deepseek/custom/<endpointId>/<modelId>` | Yes | Yes | Uses `openai-completions` / `anthropic-messages`; strips `reasoning_details` via loopback proxy. |
| **Qwen Code (`qwen`)** | `qwen/custom/<endpointId>/<modelId>` | Yes | Yes | Isolated `QWEN_HOME` + `settings.json` `modelProviders.openai` / `anthropic`. |
| **Kimi Code (`kimi`)** | `kimi/custom/<endpointId>/<modelId>` | Yes | Yes | Isolated `KIMI_CODE_HOME` + `config.toml` (`openai_legacy` / `anthropic`). |
| **Grok Build (`grok`)** | `grok/custom/<endpointId>/<modelId>` | Yes | Yes | Isolated `GROK_HOME` + `[model.cora-custom]` (`chat_completions` / `messages`). |
| **Mistral Vibe (`vibe`)** | `mistral/custom/<endpointId>/<modelId>` | Yes | Yes | Isolated `VIBE_HOME` + `backend = "generic"`, `api_style = "openai" \| "anthropic"`. |
| **Claude Code (`claude`)** | `claude/custom/<endpointId>/<modelId>` | No | Yes | Runs with `--bare` and isolated `CLAUDE_CONFIG_DIR` / `HOME`; inline creation locks protocol to Anthropic. |
| **Codex (`codex`)** | `codex/custom/<endpointId>/<modelId>` | Yes | No | Isolated `CODEX_HOME`, `requires_openai_auth = false`, routed through Cora's loopback Responses API (`/v1/responses`) → Chat Completions (`/chat/completions`) bridge (including `type: "namespace"` MCP tools); inline creation locks protocol to OpenAI. |
| **Muse Code (`muse`) / Antigravity (`gemini`)** | — | No | No | Subscription-only CLIs; custom endpoints are not offered. |

- Model IDs containing slashes (such as `Qwen/Qwen4-35B-A3B`) are preserved intact.
- If a server does not expose `/models` (HTTP 404/405/501), manually configured model IDs allow saving and running against the endpoint cleanly.
- Deleting an endpoint is refused while any agent (primary model or fallback) or space setting (`defaultModel`, `decisionModel`, `brainModel`, or backups) references it. Switching an endpoint's protocol is refused while any single-protocol harness (`claude` for Anthropic, `codex` for OpenAI) references it; dual-protocol harnesses allow protocol changes freely.

## Authentication, loopback proxy, and secret protection

- API keys are **optional** (local and tunneled servers can run without authentication).
- Authentication header defaults to `Authorization: Bearer <key>` for `openai` and `x-api-key: <key>` for `anthropic`, and can be switched per endpoint (for example, `Authorization: Bearer` in front of an Anthropic-compatible endpoint behind a Caddy reverse proxy).
- Keys are encrypted at rest in SQLite (`custom_endpoints` table) using AES-256-GCM with an HKDF-derived key (`cora custom endpoints v1`) bound to `${id}.${protocol}` AAD.
- **Per-turn loopback proxy for all CLI harnesses (`startCustomEndpointProxy`):** every custom CLI turn spawns an ephemeral `127.0.0.1:0` HTTP proxy authenticated with a random per-turn token (`cora-<36hex>`) that is closed in `finally` when the turn ends.
  - Real endpoint API keys **never** enter child process environments, CLI arguments, or temporary config files on disk.
  - Generated harness configs reference only environment variable names (not even the ephemeral proxy token is written to disk).
  - The proxy applies the endpoint's real auth header upstream (supporting keyless servers and custom auth headers like Bearer on Anthropic uniformly across every CLI SDK), normalizes `/v1` path differences, strips `reasoning_details` for `dsh`/`pi`, and translates Codex's `/v1/responses` stream to `/chat/completions` (including MCP `type: "namespace"` tool flattening and response reconstruction).
- Plaintext keys are never returned by any API endpoint or written to logs. `keyHint` and `baseUrl` are returned only to the space owner; members receive only endpoint names, protocols, status, and model IDs.
- Updating an endpoint without supplying a new `apiKey` preserves the existing encrypted key; `clearKey: true` removes it.

## API routes

- `GET /api/custom-endpoints` — list endpoints (owner sees `baseUrl` and `keyHint`; members receive redacted views).
- `POST /api/custom-endpoints/probe` — owner-only non-destructive connectivity and model discovery check (supports `endpointId` to reuse a stored key while editing).
- `POST /api/custom-endpoints` — owner-only create (validates URL, probes by default, encrypts key, refreshes model catalog).
- `GET /api/custom-endpoints/:id` — inspect one endpoint.
- `PUT /api/custom-endpoints/:id` — owner-only update (validates protocol compatibility against referencing single-protocol harnesses).
- `POST /api/custom-endpoints/:id/probe` — owner-only live probe and model list refresh.
- `DELETE /api/custom-endpoints/:id` — owner-only delete (blocked while referenced by any harness or space setting).
