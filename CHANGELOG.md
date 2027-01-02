# Cora server release notes

Release entries are copied into GitHub Releases. See the [public changelog](https://usecora.space/docs/changelog).

## 0.31.4

All changes since 0.31.3: [v0.31.3...v0.31.4](https://github.com/digitaloracles/cora/compare/v0.31.3...v0.31.4).

### New

- **Voice call async dual-loop backend return channel (Discord + Google Meet) and semantic barge-in.** Delegated background tasks launched from live voice calls (`LAVORO:` / `WORK:`) now track live status (`running`, `done`, `waiting`, `failed`, `stopped`) and verified summaries directly in the voice prompt and speak concise `<backend>` return updates back into both Discord and Google Meet calls once no human or agent is mid-turn — falling back to the delegating call member when the worker is not in the call. Added zero-latency IT+EN semantic barge-in classification (`classifyBargeIn`) consuming live STT `partial`/`interim` transcripts to hold playback through passive backchannels (*"sì"*, *"ok"*, *"va bene"*, *"perfetto"*, *"uh-huh"*, *"got it"*) while cutting immediately on explicit interruptions, questions, or agent mentions, and recording already-spoken interrupted fragments in call history for follow-ups and colleagues across all 4 prompt languages (`it`, `en`, `es`, `de`). See [Voice calls](https://usecora.space/docs/voice-calls).

## 0.31.3

All changes since 0.31.2: [v0.31.2...v0.31.3](https://github.com/digitaloracles/cora/compare/v0.31.2...v0.31.3).

### Fixed

- **Voice call end-to-end LLM→TTS streaming, persistent Soniox WebSocket pool, async cost lookup, and pre-audio barge-in protection.** Live voice calls now stream speakable clauses directly from OpenAI-compatible streaming models (OrcaRouter, custom endpoints, and direct DeepSeek HTTP fast-path) into TTS as tokens arrive — handing off buffered `eager_end_of_turn` deltas on commit without waiting for full reply completion. Soniox TTS keeps one authenticated multi-stream WebSocket warm per call (`keep_alive`, immediate chunk sending, `{ cancel: true }` on barge-in without closing the socket), OrcaRouter voice calls no longer block on `GET /generation` (cost backfills asynchronously in `llm_calls`), Qwen models on OrcaRouter send `enable_thinking: false` at `effort=none`, Fish STT silence pumping starts sooner (`SILENCE_PUMP_AFTER_MS` 100 → 20 ms), and pre-audio barge-in requires 600 ms while active playback keeps 350 ms responsiveness. See [Voice calls](https://usecora.space/docs/voice-calls).

## 0.31.2

All changes since 0.31.1: [v0.31.1...v0.31.2](https://github.com/digitaloracles/cora/compare/v0.31.1...v0.31.2).

### Fixed

- **Voice call barge-in repetition loop, latency, and speculative turn churn.** Live voice calls now estimate how much of an agent's reply was already spoken aloud (`estimateSpoken()`) when interrupted, remember that spoken prefix (`recentSpoken`) without re-arming infinite `call.cut` loops on near-complete replies or consecutive interruptions, and instruct the model to answer only the user's new words without repeating itself. Cut responsiveness improved (`BARGE_MS` 700 → 350 ms), speculative `eager_end_of_turn` drafts are skipped while an agent is speaking and deduplicated on identical partials, voice context budgets were tightened for faster spoken replies, and tool-less `runGemini()` voice turns no longer duplicate the full system prompt in `.agents/agents/cora.md`. See [Voice calls](https://usecora.space/docs/voice-calls).

## 0.31.1

All changes since 0.31.0: [v0.31.0...v0.31.1](https://github.com/digitaloracles/cora/compare/v0.31.0...v0.31.1).

### Fixed

- **Per-agent voice call model, subscription/effort resolution, native local voices, and panel save.** When **Call model** is on **Automatic**, every agent now reliably replies in live voice calls with its own model (never overridden by a non-agentic `defaultModel`), while STT and TTS stay zero-cost on the local voice gateway. CLI-wrapped custom endpoints (such as `pi/custom/…` on oMLX) take a direct HTTP fast-path with automatic `none` reasoning during tool-less spoken turns. Added `voiceSubscriptionId` / `voiceCredentialId` and a conditional **Call account** selector in **Settings → Local voice** so global CLI/keyed call overrides never leak a mismatched agent subscription. `localVoiceFor()` keeps automatic local voice assignment on native voices for the agent's language instead of spilling onto foreign-accent voices, and saving **Settings → Local voice** no longer requires re-entering an already saved optional Bearer token. See [Voice calls](https://usecora.space/docs/voice-calls).

## 0.31.0

All changes since 0.30.1: [v0.30.1...v0.31.0](https://github.com/digitaloracles/cora/compare/v0.30.1...v0.31.0).

### New

- **Local zero-cost voice provider (STT/TTS) and call LLM settings.** Added a self-hosted HTTP/WebSocket **Local voice** provider (`src/local-voice.js`, configured in **Settings → Local voice** `#/settings/voce-locale` or via `CORA_LOCAL_VOICE_URL` / `LOCAL_VOICE_API_KEY`) so agents can handle async voice messages (Discord, Telegram, Slack) and live voice calls (Discord voice channels and Google Meet) without paid third-party voice APIs. Supports encrypted Bearer token storage, live health/voices probing, voice preview playback (including CSP `media-src 'self' blob:` fix), per-agent local voice selection, and strict zero-cost mode (`fallback: false` by default, with an opt-in fallback toggle to Soniox/Fish). Added space-wide `voiceModel` and `voiceEffort` settings (defaulting to `none` for `custom/` endpoints to eliminate multi-second reasoning overhead on local thinking models during live calls). See [Voice calls](https://usecora.space/docs/voice-calls) and [Voice messages](https://usecora.space/docs/voice-messages).

## 0.30.1

All changes since 0.30.0: [v0.30.0...v0.30.1](https://github.com/digitaloracles/cora/compare/v0.30.0...v0.30.1).

### Fixed

- **OrcaRouter in the Pi harness, custom model IDs, and clearer key errors.** Added full **OrcaRouter** support to the **Pi** harness (`pi/orcarouter/<model>`, preserving real `context_length` and image input capabilities from `/v1/models`, telemetry routing, and targeted model refresh). Fixed custom model entry in **Write the model id yourself** (`.chain-custom`): bare router/harness model slugs such as `orca/orcacyber-flash-1214` are now auto-qualified according to the active harness and place (`orcarouter/…`, `pi/orcarouter/…`, `hermes/orcarouter/…`, `deepseek/orcarouter/…`), pressing `Enter` applies the model without prematurely submitting the enclosing form, and reachable custom router models show `(custom)` instead of `(not available now)`. `PUT /api/providers/orcarouter/key` now validates keys against OrcaRouter before saving, and rejected space keys (such as HTTP 401) surface a clear warning badge and notice in **Settings → API keys** and in the **Model** step while falling back to the public `/v1/models` catalog instead of showing only `auto`. See [Harnesses and models](https://usecora.space/docs/models).

## 0.30.0

All changes since 0.29.1: [v0.29.1...v0.30.0](https://github.com/digitaloracles/cora/compare/v0.29.1...v0.30.0).

### New

- **Configurable System One backend for `doc` checks.** Space owners can now choose which System One server evaluates `doc`'s checks (`publish_guard`, `reply_check`, and rule trials) in **Settings → doc's checks** (`#/settings/controlli`): **TypeSafe Cloud** (default), an existing **Custom endpoint** (such as an on-premise oMLX server serving `mlx-community/clef-flash-4bit`, automatically deriving `/v1/systemone`, sorting discovered `decision` models first, inheriting its auth header and encrypted key, and guarding the endpoint against accidental deletion), or a **Direct URL** with optional AES-256-GCM encrypted key and `Bearer` / `x-api-key` authentication. Non-TypeSafe modes never pass `TYPESAFE_API_KEY` to `doc`. Added `GET|PUT /api/doc/backend`, `POST /api/doc/backend/probe`, and Panel MCP tools `cora_doc_backend_get`, `cora_doc_backend_set`, and `cora_doc_backend_probe`, with live cross-status awareness in **Settings → API keys → TypeSafe**. See [The panel](https://usecora.space/docs/panel).

### Upgrade notes

- To use a custom System One server (`custom_endpoint` or `custom` mode), update the host's `doc` installation (`turinglabsorg/doc`) to a commit supporting `DOC_JEV_URL` (`3c22963` or later).

## 0.29.1

All changes since 0.29.0: [v0.29.0...v0.29.1](https://github.com/digitaloracles/cora/compare/v0.29.0...v0.29.1).

### Fixed

- **Muse Code MCP startup in isolated working directories.** Passed `--trust-workspace` alongside `-c mcpServers.cora=...` in `runMuse` (`src/cli.js`) whenever MCP tools are enabled (and omitted both when tools are disabled). Previously, `muse exec` ran inside Cora's per-subscription `~/.cora/cli-work/<subId>` directory without workspace trust, silently skipping MCP server startup while still exiting `0` and leaving Muse turns (including fallback turns) with zero tools.

## 0.29.0

All changes since 0.28.2: [v0.28.2...v0.29.0](https://github.com/digitaloracles/cora/compare/v0.28.2...v0.29.0).

### New

- **Treg MCP connector and skill.** Added the **Treg** connector (`https://treg.to/mcp/`, stateless Streamable HTTP MCP) with dual authentication — **OAuth 2.1 Dynamic Client Registration** (PKCE `S256`, scopes `treg:catalog treg:call treg:read`, `resource: https://treg.to/mcp/`, token refresh, and `/oauth/revoke`) and **Team API key / agent token** (`CORA_TREG_TOKEN`). Credentials are validated strictly through Treg's `balance` tool so invalid keys or teamless tokens are rejected immediately and the card displays the verified team and email. Authorised agents receive all 13 `treg_*` tools with guidance on `:free` daily routes, `treg_my_tools`, `max_cost_usd` caps, confirmation above `$0.01`, and file persistence for long outputs and audio under `/home/agent/work/treg/`, plus the bundled skill `skills/treg/SKILL.md` (`digitaloracles/cora@treg`). See [Treg connector](https://usecora.space/docs/connector-treg).

## 0.28.2

All changes since 0.28.1: [v0.28.1...v0.28.2](https://github.com/digitaloracles/cora/compare/v0.28.1...v0.28.2).

### New

- **Manual model catalog refresh in every model selector.** Added `POST /api/models/refresh` (supporting targeted refresh for the currently selected harness/provider or a full refresh) and a **Refresh models** button in the **Model** step header of every model selector (`modelChain()`: agent **Brain**, default model, **Librarian**, and **Decider**). Clicking it invalidates cached catalogs, queries the provider live, updates the picker in place (including on background SSE `models` events), and shows loading feedback and a status toast. See [Harnesses and models](https://usecora.space/docs/models).

### Fixed

- **Live Claude model catalog in the model selector.** Stopped discarding clean live models returned by Claude Code `initialize` (such as `claude-opus-5-6` and `claude-sonnet-5-6`) in favor of the hardcoded `CLAUDE_MODELS` list. Claude now surfaces its live provider catalog with readable labels (`Opus 5.6`, `Sonnet 5.6`, `Fable 5.2`, `Haiku 5.5`), strips picker aliases and `[1m]` variants (including any stale cached entries), falls back to defaults only when no live catalog is available, preserves reasoning effort levels (`low…max`) for previously configured Claude models, and propagates background catalog refreshes into cache invalidation and SSE `models` updates.

## 0.28.1

All changes since 0.28.0: [v0.28.0...v0.28.1](https://github.com/digitaloracles/cora/compare/v0.28.0...v0.28.1).

### Improved

- **Agent Analytics tab position.** Moved the **Analytics** tab (`#/agent/:id/analisi`) immediately after **Chat** in the agent tab strip for faster access to live performance metrics.

### Fixed

- **Trailing literal `null` in Agent Analytics.** Filtered empty optional sections before `Element.replaceChildren` so agents with no recent `llm_calls` rows in the selected range no longer render a literal `null` text node at the bottom of the page.
- **False `aborted` status on completed SSE streams.** The loopback HTTP/SSE telemetry proxy and relay now detect SSE completion markers (`[DONE]`, `message_stop`, `response.completed`, `done`, `stopReason`) and record completed HTTP 200 streams as `ok` when clients such as Pi or Hermes close the socket right after completion, while still marking genuine mid-stream disconnects and turn aborts as `aborted` (displayed consistently as `interrupted` in the Analytics UI).

## 0.28.0

All changes since 0.27.1: [v0.27.1...v0.28.0](https://github.com/digitaloracles/cora/compare/v0.27.1...v0.28.0).

### New

- **Agent LLM performance analytics and fallback tracking.** Added per-call LLM telemetry (`llm_calls`) and logical turn/fallback grouping (`turn_id`, `parent_trace_id`, `primary_model`, `is_fallback`, `fallback_reason`) across every agent and harness. Custom OpenAI/Anthropic endpoints (such as Unsloth / `llama-server` and Ollama), the Kimi relay, Hermes non-custom endpoints, and direct router/Ollama calls now pass through a lightweight loopback HTTP/SSE measurement proxy that captures engine-reported `timings` (generation and prefill `tok/s`), real TTFT, and stream duration; all CLI harnesses (`claude`, `deepseek`, `pi`, `codex`, `gemini`, `grok`, `kimi`, `qwen`, `mistral`, `muse`) record per-call or turn-level throughput and token counts net of MCP tool execution time. Internal control calls (`role = "control"`: decider, `goalFor`, `goalCheck`, summaries) are isolated from agent metrics by default. Added `GET /api/agents/:id/analytics` (with `/app/v1` forwarding and `llmCalls` on `GET /api/traces/:id`) and the new **Analytics** (`#/agent/:id/analisi`) tab on every agent page (IT/EN, all themes), featuring Primary/Fallback/Error split, weighted `tok/s` with measurement-source badges, prefill `tok/s`, avg/p95 TTFT, interactive bucket chart, per-model/endpoint breakdown, chronological fallback and error log linked directly to the right-side reasoning sidebar, a separate Control calls panel (with an opt-in **Include control** toggle), and recent calls list. See [The panel](https://usecora.space/docs/panel).

## 0.27.1

All changes since 0.27.0: [v0.27.0...v0.27.1](https://github.com/digitaloracles/cora/compare/v0.27.0...v0.27.1).

### Fixed

- **Tasks Board horizontal scrolling and background drag-to-pan.** Added a sticky bottom horizontal scrollbar (`.task-board-scrollbar`) pinned to the bottom of the Board viewport whenever Kanban columns overflow horizontally, so horizontal navigation stays immediately reachable even when tall columns extend well below the fold (and hides automatically when all columns fit). Stretched the desktop Board canvas across the remaining viewport height and enabled 1:1 click-and-drag horizontal panning on empty background areas with an open-hand (`grab`) hover cursor and closed-hand (`grabbing`) drag cursor, without interfering with card clicks, HTML5 card drag-and-drop (now with horizontal edge auto-scroll), column headers, text selection, or interactive controls. Supports thumb dragging, track click-to-jump, wheel scrolling, keyboard navigation, and per-project horizontal scroll preservation across live refreshes. See [Tasks](https://usecora.space/docs/tasks).

## 0.27.0

All changes since 0.26.1: [v0.26.1...v0.27.0](https://github.com/digitaloracles/cora/compare/v0.26.1...v0.27.0).

### New

- **Right-side reasoning sidebar in the panel.** Clicking any reasoning link (`#/agent/:id/ragionamento/:traceId`) from **Desk** (**Latest reasoning**, **Activity**, **Health**), **Lounge**, **Threads**, **Conversations**, the archive, or an agent's reasoning list now opens the trace in a persistent right-side sidebar without navigating away or entering the agent page. On wide desktops (`>= 1180px`) the sidebar docks beside the main view with a draggable resize handle so adjacent lists stay interactive; on medium viewports (`900-1179px`) it slides over a scrim, and on mobile (`<= 899px`) it opens as a full-viewport sheet. Supports live SSE step/token streaming for running turns, active row highlighting, `Escape`/close controls, and full-page fallback (`Cmd`/`Ctrl`-click or **Open full page**). See [The panel](https://usecora.space/docs/panel).

### Changed

- **Clear separation between Activity, Latest reasoning, and Health.** **Activity** (`/api/activity`, `#/banco/attivita`, and `#/agent/:id/attivita`) now focuses exclusively on space, channel, human, configuration, and operational events (`message`, `request`, `notify`, `artifact`, `secret`, `settings`, `agent`, `box`, `connector`, `github`, `embed`, `skill`, `routine`, `routine-skip`, `memory`, `sleep`, `brain`, `discord`, `slack`, `telegram`, `voice`, `meet`, `email`, `storage`, `task`, `warning`, `error`, `info`). Per-step `tool` calls, turn-lifecycle duplicates (`say`, `pass`, `routine-start`, `routine-end`), and per-call Decider telemetry (`progress-review`, owned by **Health**) are excluded on write, filtered out of legacy SQLite history before `LIMIT` on read, and excluded from the live SSE feed, while **Latest reasoning** owns every complete agent turn. Operational Activity rows tied to a turn (turn/routine errors, loop-pause warnings, and owner requests) carry `traceId` so clicking their bulb link opens the turn directly in the right-side reasoning sidebar. Updated Activity subtitles (IT/EN), feed icons (`task`, `github`, `embed`, `notify`), and the `cora_activity` panel MCP tool description. See [The panel](https://usecora.space/docs/panel).

## 0.26.1

All changes since 0.26.0: [v0.26.0...v0.26.1](https://github.com/digitaloracles/cora/compare/v0.26.0...v0.26.1).

### Fixed

- **Tasks empty state, New Project editor, and Task composer layout.** Structured `projectEditorPane` and `quickTaskForm` with Cora's standard `.panel-head` / `.panel-body` / `.task-editor-foot` spacing and a `760px` max width so controls no longer render unpadded or stretched across wide screens, keeping the primary **Create project** CTA above the fold. Added name-first project fields with automatic uppercase key suggestion and a live colored key preview chip, moved Kanban states (with inline live colored dot preview strip) and team/agent permissions into collapsible disclosures, lifted the Projects editor outside the list panel (no nested panels), added full-width empty states with direct CTAs, defined `.stack-xs` spacing, and ensured Board and List toolbars appear immediately after creating the first project. See [Tasks](https://usecora.space/docs/tasks).

## 0.26.0

All changes since 0.25.1: [v0.25.1...v0.26.0](https://github.com/digitaloracles/cora/compare/v0.25.1...v0.26.0).

### New

- **Built-in Cora Tasks issue tracker with Kanban board and native Thread Plans integration.** Added a complete built-in Tasks workspace in `cora.db` (`task_projects`, `task_project_members`, `task_states`, `tasks`, `task_comments`, `task_relations`, plus `task_id` on `thread_plans`) with progressive project keys (`CORA-1`), customizable Kanban workflow states, priorities, human or agent assignees, labels, due dates, cycle-checked sub-tasks, issue relations (`blocks`, `blocked_by`, `related`, `duplicate_of`), Markdown comments, Artifact folder links, one-click Cora thread creation, multi-owner member roles (`read`/`write`/`admin`), and per-project agent access via `agentPicker` (respecting sealed agents). Starting a Thread Plan automatically advances its linked task from `Backlog`/`Todo` to `In Progress` while keeping `In Review` and `Done` explicit. Exposed REST `/api/tasks*`, live SSE events, 10 native agent tools (`task_projects`, `task_project_create`, `task_list`, `task_get`, `task_create`, `task_update`, `task_comment`, `task_relate`, `task_log`, `task_delete`), 17 Panel `/mcp` tools, and the `#/tasks` panel workspace (Kanban drag-and-drop board with live Plan progress bars, filterable List view, Projects settings, Task detail page with Plan step reasoning links, and bidirectional Task chips in `Thread → Plans`). See [Tasks](https://usecora.space/docs/tasks).
- **Immutable commit audit trail for every Task and Project change.** Every mutation on a project or task—creation, field updates, Kanban moves/reorders, comment edits, relations, thread links, linked Plan lifecycle transitions, and deletions—atomically writes an immutable `task_commits` record (`tcm_*` IDs, `parent_commit_id` chain, actor, before/after diffs, full snapshot) and forwards a summary to Cora's global activity log. Commit history is preserved even after task deletion and is inspectable via `GET /api/tasks/:id/commits`, `GET /api/tasks/projects/:id/commits`, the agent `task_log` tool, Panel `/mcp` tools, and the Commit History timelines in the Task detail and Projects panel. See [Tasks](https://usecora.space/docs/tasks).
- **Four-language agent guidance and optional coexistence with Linear/Asana.** Added a dedicated `## Tasks` system prompt section in IT/EN/ES/DE listing each agent's accessible projects, automatic `[Task del thread]` turn context, `thread_id="current"` shorthand, and routine/reminder task tool support. Agent guidance and tool descriptions explicitly clarify that Cora Tasks is optional alongside Linear and Asana, so existing teams and projects on external trackers continue working without duplication. See [Agent tools](https://usecora.space/docs/agent-tools).

## 0.25.1

All changes since 0.25.0: [v0.25.0...v0.25.1](https://github.com/digitaloracles/cora/compare/v0.25.0...v0.25.1).

### Fixed

- **Prevent false conflicts and owner review requests on direct-publish artifact folders.** `artifact_push` now advances `.cora-artifact.json` after clean publishes from pulled working directories when no unseen remote files were merged in, keeping sequential pushes fast-forward. In folders with direct publication (`direct`), conflicts touching only files edited by the same agent auto-resolve while preserving other authors' edits on separate files; genuine conflicts against other agents, panel restores, or Function writes are refused with a `CONFLICT` receipt without persisting pending owner review commits or triggering review notifications. Subsequent pushes supersede earlier agent conflict commits, and startup runs a one-time cleanup of legacy agent conflict commits in direct-publish folders (leaving `review` folders, `proposed` commits, and panel conflicts untouched). See [Artifacts](https://usecora.space/docs/artifacts).

## 0.25.0

All changes since 0.24.0: [v0.24.0...v0.25.0](https://github.com/digitaloracles/cora/compare/v0.24.0...v0.25.0).

### New

- **Control Desk Health tab for Decider telemetry and conversation health (NOT-319).** Added a dedicated **Health** (`Salute`) tab in the Control Desk (`#/banco/salute`) backed by live SSE updates and `GET /api/decider/health?window=1h|24h|7d|all`. It displays live per-model `ModelHealth` status (`ready`, soft `cooldown` with remaining time, hard `blocked`), requests processed, OK/error/timeout/fallback counts, and average/p95 latency; live conversation health (active turns, Decider overhead, slowest turns, loop pauses, `goalCheck` retries/stalls, and harness recoveries); and a filterable recent call log across all 8 Decider operations (`goalFor`, `goalCheck`, `evaluateMessage`, `workBlockCheck`, `disengagement`, `harnessRecovery`, `assessProgress`, `voiceReplyMode`) with expandable attempt trails and direct turn links. Decider notes inside Reasoning traces (`#/banco/ragionamenti`) now include inline model, duration, and fallback/error/timeout badges. See [The panel](https://usecora.space/docs/panel).

### Fixed

- **Quote-aware language checks, provider 404 distinction, and `<link>` context in turns (NOT-318).** Reply language verification now ignores quoted text and tool output while honoring the dominant reply language. Error classification distinguishes real provider/model 404 failures from tool or URL 404 lines while preserving co-occurring crash, quota, and model-failure signals, preventing false account exhaustion and ensuring fallback and recovery work reliably on Gemini and other harnesses. Turn `goalContext` now retains `<link>` references. See [Harnesses and models](https://usecora.space/docs/models).

## 0.24.0

All changes since 0.23.1: [v0.23.1...v0.24.0](https://github.com/digitaloracles/cora/compare/v0.23.1...v0.24.0).

### New

- **Update Homebrew and native CLI harnesses from inside Cora (NOT-320).** `HarnessUpdates` now recognizes Homebrew Cask and Formula installations (`brew upgrade [--cask] <pkg>`) and native self-updating binaries for Claude Code, Codex, and Grok Build (`claude update`, `codex update`, `grok update`, preserving native `~/.grok/bin/grok` symlinks), clears stale legacy "installed by hand" errors on startup, handles Homebrew/native channel lag cleanly, and exposes owner-only `POST /api/harnesses/:provider/update` (sync and background) with per-row inline **Update** / **Click here to update** actions in **Settings → Harness**. See [Harnesses and models](https://usecora.space/docs/models).
- **Actionable in-chat update card for outdated harnesses (NOT-320).** When an agent turn fails because the installed CLI is too old for the selected model, Cora intercepts the raw CLI/API error, skips futile harness-recovery restarts, persists structured `action` metadata on the chat message, and renders a request-style card with a direct **Click here to update** button, live SSE progress, inline failure recovery, and a one-click **Retry** button once the update completes (including when a Homebrew/native upgrade satisfies the required version). See [Harnesses and models](https://usecora.space/docs/models).

## 0.23.1

All changes since 0.23.0: [v0.23.0...v0.23.1](https://github.com/digitaloracles/cora/compare/v0.23.0...v0.23.1).

### Fixed

- **Prevent Claude Code MCP `"cora"` `status: pending` startup race (NOT-315).** `claudeMcpConfig()` now sets `alwaysLoad: true` on `mcpServers.cora` for both Streamable HTTP and stdio, and `runClaude()` passes `ENABLE_TOOL_SEARCH: "false"` and `MCP_CONNECTION_NONBLOCKING: "false"` in both `--settings` and the child environment when Cora tools are expected. This prevents Claude Code releases with deferred tool search or non-blocking MCP startup from snapshotting `system/init` with `cora` still `pending` and `tools: []`, preserves real CLI startup `stderr` errors before `system/init`, and guards `ToolBridge` against unhandled promise rejections on client-aborted requests. See [Cora's harness](https://usecora.space/docs/harness).
- **Antigravity (`agy 1.5.30+`) manual OAuth login (NOT-315).** Detect `--no-browser` support on the installed `agy` binary, read complete output lines before extracting the Google OAuth URL, verify the isolated profile on exit, and keep legacy PTY fallback for older CLIs. See [Subscriptions](https://usecora.space/docs/subscriptions).
- **Preserve OAuth callback verification across external system-browser sign-in (NOT-315).** When the desktop app opens connector authorization in the system browser, issue a single-use short-lived handoff (`/#/authorize-browser/:id`) that binds the provider nonce cookie in the external browser without sharing a panel session. See [Connectors](https://usecora.space/docs/connectors).

## 0.23.0

All changes since 0.22.4: [v0.22.4...v0.23.0](https://github.com/digitaloracles/cora/compare/v0.22.4...v0.23.0).

### New

- **Inline reconnection of expired subscriptions in the agent Brain Account picker (NOT-313).** In **Agent › Brain** (`#/agent/:id/cervello`) and everywhere `modelChain()` renders the **4 · Account** selector, each disconnected, failed, or in-progress managed subscription now displays a sibling **Reconnect** (or **Continue**) action directly on its dropdown row (`.search-select-row`, outside `role="option"`, never on the resident Server account row). Selecting any non-ready account also renders an actionable warning strip (`.notice.warn.account-reconnect`) below the selector with **Reconnect** (plus **Use an API key** for key-login providers such as Mistral) for managed accounts, or inline **Connect another account** plus owner-only **Recheck** for a disconnected resident server account. Reconnecting invokes `POST /api/subscriptions/:id/login` (or `/key`) on the existing record without creating duplicates, auto-resumes when already `connecting`, and cancelling calls `/cancel` without deleting the subscription. Collapsed model-chain headers now display a status badge when their subscription is not ready. See [Subscriptions](https://usecora.space/docs/subscriptions) and [Harnesses and models](https://usecora.space/docs/models).

### Fixed

- **Preserve inline OAuth reconnection across tab switches and narrow viewports (NOT-313).** `subscriptionLoginActive()` and `refreshSubscriptionViews()` now track `.account-join` and `.model-chain`, so returning from an OAuth browser tab via `visibilitychange` preserves the authorization-code input and refreshes status immediately. Added responsive wrapping for `.chain-summary` on mobile widths (≤ 560 px) so the non-ready badge never clips. See [Subscriptions](https://usecora.space/docs/subscriptions).

## 0.22.4

All changes since 0.22.3: [v0.22.3...v0.22.4](https://github.com/digitaloracles/cora/compare/v0.22.3...v0.22.4).

### Fixed

- **Claude Code MCP attachment reliability via Streamable HTTP (NOT-310).** `runClaude()` now connects Claude Code directly to Cora's loopback Streamable HTTP MCP endpoint (`${mcp.url}/mcp`) with env-expanded `Authorization: Bearer ${CORA_BRIDGE_TOKEN}` and loopback `NO_PROXY` (`127.0.0.1,localhost`), eliminating per-turn `src/mcp-server.js` subprocess spawning and keeping the run token off disk. If Streamable HTTP attachment fails on `system/init`, Cora aborts the attempt immediately and retries once over stdio under the same handshake verification. See [Harnesses and models](https://usecora.space/docs/models) and [Cora's harness](https://usecora.space/docs/harness).
- **Explicit Claude Code `system/init` MCP/tool verification (NOT-310).** `messageStream()` now inspects `system/init` whenever a turn expects Cora tools, confirming that `mcp_servers` reports `cora` as `connected` and `tools` exposes `mcp__cora__*` tools. Missing, `failed`, or `pending` MCP servers—or `tools: []`—abort early and reject with `code: "MCP_UNAVAILABLE"` (eligible for `Brain.loop` fallback and recorded as an `error` trace instead of `done`), while preserving real provider auth/quota errors (`is_error: true`). See [Cora's harness](https://usecora.space/docs/harness).
- **Defense-in-depth raw `<invoke>` XML tool-call leak guard (NOT-310).** Added `rawToolCallLeak()` and `toolLeakVerdict()` in `src/brain.js` (with EN/IT/ES/DE prompt translations) so unexecuted raw `<invoke name="...">` / `<function_calls>` markup outside Markdown code spans is never published as a chat reply. Cora blocks the leaked text, requests one clean rewrite without re-injecting the raw XML, and fails explicitly with `code: "RAW_TOOL_CALL_LEAK"` (triggering `Brain.loop` fallback and `status: "error"` telemetry) if the leak persists. See [Cora's harness](https://usecora.space/docs/harness).

## 0.22.3

All changes since 0.22.2: [v0.22.2...v0.22.3](https://github.com/digitaloracles/cora/compare/v0.22.2...v0.22.3).

### Fixed

- **External Discord server links vs `channel_read` prompt conflict (NOT-304).** The system prompt (Italian, English, Spanish, German) and the `channel_read` tool description now scope the prohibition against browser or `grog discord-read` reading strictly to Cora's authorized channels and threads (`list_channels` and their threads). When `channel_read` rejects a link belonging to another Discord server outside Cora's authorized channels, the reading restriction no longer applies and agents are instructed to follow the owner's or Brain's procedures (such as `grog` where configured) instead of asking to forward the message. See [Agent tools](https://usecora.space/docs/agent-tools) and [Discord](https://usecora.space/docs/discord).
- **Brain procedure recovery on `channel_read` errors and Italian reading/access refusals (NOT-304).** `procedureNote` no longer skips `channel_read` failures via `MEMORY_TOOLS`, so unauthorized-server errors immediately surface matching owner Brain procedures and feed `failureQueries`. `ACCESS_ERROR`, `BLOCK_WORDS`, `ACCESS_ISSUE`, `AUTH_NOUN`, and `SUBJECT_IGNORE` now recognize conjugated reading/access refusal phrasings (such as "Cora mi nega la lettura", "mi rifiuta l'accesso", "cannot read", and "unable to read") on `ask_owner` and final replies while preserving false-positive filtering for already-recovered issues. See [Company Brain](https://usecora.space/docs/company-brain) and [Cora's harness](https://usecora.space/docs/harness).
- **Mid-turn `update` steering with empty initial `goal` (NOT-304).** Added `steeringVerdict()` ahead of completion checks in `nextStep()` (and before closing on `DONE` in the non-agentic chat loop). When an owner mid-turn `update` arrives while a reply is being prepared without having been delivered via `news()`, Cora updates the goal (including when the initial goal was empty), marks those message IDs as delivered, blocks publication of the stale reply, and re-runs the turn with the new instructions across both agentic and non-agentic loops. See [Cora's harness](https://usecora.space/docs/harness).

## 0.22.2

All changes since 0.22.1: [v0.22.1...v0.22.2](https://github.com/digitaloracles/cora/compare/v0.22.1...v0.22.2).

### Fixed

- **Fresh install managed subscriptions, settings validation, and panel account selector (NOT-299).** `Subscriptions.defaultId(provider, service)` now resolves the single ready managed subscription (outside `ownerScoped` mode, excluding accounts with an active sign-in and matching Pi service) when no ready resident subscription is available. `defaultSubscriptionId` and `defaultCredentialId` are persisted in settings, auto-bound when one ready managed account exists, and propagated through `replyChain`, `brainChain`, `Brain.loopOn`, `Brain.sleep`, and `EmbedChats`; skipped disconnected-subscription reasons are preserved in fallback warnings. `PUT /api/settings` (`defaultModel`, `decisionModel`, `brainModel`, `decisionBackups`, `brainBackups`) and `PUT /api/agents` (`model`, `fallbacks`) validate subscription accounts at save time instead of failing at runtime, and the panel's **Default model** row exposes explicit account selection, hides non-existent Server accounts for Gemini/Antigravity, and auto-selects a single ready managed account. See [Subscriptions](https://usecora.space/docs/subscriptions) and [Harnesses and models](https://usecora.space/docs/models).
- **Antigravity (`agy`) file-based OAuth token sync on macOS (NOT-299).** `runGemini` now synchronizes file-backed OAuth tokens (`antigravity-oauth-token`, `oauth_creds.json`, `google_accounts.json`) into each turn's `--gemini-dir` before launching `agy` and persists refreshed tokens back after the turn, preventing first-turn `not signed in` / `AUTH_FAILURE` disconnects. See [Subscriptions](https://usecora.space/docs/subscriptions#gemini-through-antigravity).
- **Clean first-boot defaults (NOT-299).** Connecting the first subscription on a fresh, unconfigured space promotes `defaultModel` and `decisionModel` (with their subscription IDs) from real available models instead of leaving new agents failing on unconfigured Ollama. See [macOS app](https://usecora.space/docs/macos-app).
- **Bundled `npm` harness updates, legacy Mistral Vibe version detection, and resident Muse credentials (NOT-299).** `HarnessUpdates` honors `CORA_NPM_CLI` in both install and update paths so local desktop spaces without a system `npm` install can install and upgrade npm harnesses, detects legacy Mistral Vibe versions from `.dist-info/METADATA` when `vibe --version` is unsupported, and avoids forcing `TBH_CREDENTIAL_BACKEND=file` on resident Muse runs while preserving file isolation for managed Muse accounts. See [Harnesses and models](https://usecora.space/docs/models) and [macOS app](https://usecora.space/docs/macos-app).

## 0.22.1

All changes since 0.22.0: [v0.22.0...v0.22.1](https://github.com/digitaloracles/cora/compare/v0.22.0...v0.22.1).

### Fixed

- **Routine/reminder self-reschedule and `ask_owner` mid-turn answer preservation (NOT-300).** `set_routine`, `set_reminder`, and `delete_routine` now report `routineChanged` metadata so a running routine or reminder updating or rescheduling itself advances the turn's expected `updatedAt` instead of self-aborting via the external edit guard, while external edits or cancellations continue to halt the old invocation immediately. Self-rescheduled reminders preserve their new future `runAt` occurrence without being archived as `completed` or emitting a spurious unverified reminder notice. Owner answers arriving mid-turn after `ask_owner` clear the stale `asked` flag, and halted turns never acknowledge unserved `deliveredMessageIds` (acknowledging only already-answered status replies, plus explicit stop messages on owner stop), ensuring pending owner decisions remain queued for immediate handling. See [Routines and reminders](https://usecora.space/docs/routines-and-reminders) and [Cora's harness](https://usecora.space/docs/harness).
- **Mid-turn `status` reply coalescing and cooldown throttling (NOT-300).** Human messages arriving while an `evaluateMessage` call is already in flight now coalesce into a single follow-up evaluation batch instead of firing serial duplicate evaluations. `status` auto-replies enforce a cooldown and duplicate-suppression window when no new work steps occurred (or immediately after an agent `say`), while always delivering the incoming messages to the working agent. See [Cora's harness](https://usecora.space/docs/harness).
- **`goalCheck` irreversible-constraint handling, `goalMet` stability across plan nudges, and `goalFor` chronological precedence (NOT-300).** `goalCheck` now treats irreversible past side effects (such as an already-published `say` message) as non-retryable instead of looping `met: false, blocked: false`, backed by a structural stall guard in `goalVerdict` that exits after consecutive rounds without new tool progress or repeating the same stalled constraint. Once a goal is verified `met: true`, that verdict is preserved across `planVerdict` nudges while the goal remains unchanged—preventing contradictory `raggiunto -> non ancora` flips. `goalFor` explicitly gives chronological precedence to later owner decisions and corrections over earlier tentative proposals. See [Cora's harness](https://usecora.space/docs/harness).
- **Brain cross-project procedure isolation and false-positive block/error filtering (NOT-300).** Contrast/avoidance clauses describing prevented defects (e.g., "invece di restare bloccata", "instead of staying blocked") no longer trigger `declaresBlock()`. When the channel or thread `scope` names a Brain project, `findProcedures` now restricts project-owned pages to projects in that scope so incidental mentions or file paths in queries cannot pull in procedures from unrelated projects. `procedureVerdict` only appends prior `failureQueries` when the reply mentions an access error, and `toolFailure("shell")` ignores grep/source-code lines, TAP test headers, and bare `401`/`403` tokens. See [Company Brain](https://usecora.space/docs/company-brain) and [Cora's harness](https://usecora.space/docs/harness).
- **Disconnected subscription handling and `ModelHealth` hard-cooling order (NOT-300).** `Subscriptions.defaultId(provider)` now falls back to a single `ready` non-resident subscription when the resident subscription is `disconnected` (outside `ownerScoped` mode). `ModelHealth` distinguishes soft cooling (timeouts) from hard cooling (`authentication` and `rate_limit` with explicit future `resetsAt`), orders soft before hard cooling, and exposes `runnable()` used by `callDecisionChain`. `callDecisionChain`, `Brain.loop`, and nightly `sleep` skip `disconnected` subscriptions whenever healthy alternatives exist and resume them automatically once reconnected. See [Subscriptions](https://usecora.space/docs/subscriptions) and [Harnesses and models](https://usecora.space/docs/models).

## 0.22.0

All changes since 0.21.4: [v0.21.4...v0.22.0](https://github.com/digitaloracles/cora/compare/v0.21.4...v0.22.0).

### New

- **Native thread handoff on `thread_open` (NOT-294).** `thread_open` now accepts an optional `task` parameter so an agent in an authorized chat turn can open a dedicated Discord thread and immediately start a real turn there—inheriting requester authorization, enforcing preflight auth checks and a bounded handoff depth (`MAX_THREAD_HANDOFF_DEPTH = 2`) before opening the thread, targeting only the handing-off agent without waking unrelated colleagues mentioned in `task` or triggering false disengagement, and returning a structured `Cora thread handoff receipt` (`handoff_started: true`). Plain `thread_open` calls without `task` preserve existing behavior. See [Agent tools](https://usecora.space/docs/agent-tools) and [Cora's harness](https://usecora.space/docs/harness).

### Fixed

- **Handoff-aware `goalCheck` and mid-turn `ownerSaid` / `evaluateMessage` fixes (NOT-294).** `goalVerdict` / `goalCheck` now receive Cora-verified thread handoffs recorded strictly from `thread_open` tool execution (`handoff_started: true`) in a dedicated trusted section, allowing the origin thread to close cleanly once dedicated-thread work has been handed off and origin-thread obligations are met (while continuing to reject plain `thread_open` without handoff, future reminders, and text promises, and suppressing redundant origin-thread continuation notices after a confirmed handoff). In mid-turn handling, `evaluateMessage` now receives prior mid-turn `ownerSaid` context, routes binding specifications to `update`, and suppresses speculative `reply` messages on all non-`status` intents (`continue`, `update`, `stop`), while `collectNews` keeps consecutive owner/updater `continue` clarifications after an `update` in `ownerSaid` (triggering a goal refresh on non-trivial clarifications) so `goalFor` retains the full owner intent. Prompt translations remain synchronized across EN/IT/ES/DE. See [Cora's harness](https://usecora.space/docs/harness).

## 0.21.4

All changes since 0.21.3: [v0.21.3...v0.21.4](https://github.com/digitaloracles/cora/compare/v0.21.3...v0.21.4).

### Fixed

- **Preserve `PASS` in `goalCheck`, reminder verification, and agentic retries (NOT-292).** Extracted `stripReply(text, agent)` in `src/brain.js` to strip `<think>` blocks, timestamps, agent name prefixes, and outer quotes without turning `PASS` into `null`, while keeping `cleanReply(text, agent)` unchanged so `PASS` is still suppressed from chat publication and chat-facing checks. `goalVerdict()` now passes `stripReply(raw, agent)` as `answer` to `goalCheck()`, `verifyReminder()` falls back to `stripReply(evidence?.output, agent)` when `result.text` is `null`, the agentic retry prompt surfaces `PASS` instead of `(niente)`, and `goalCheck`'s system prompt clarifies that `PASS` indicates no additional message to publish (when expected by the routine or after delivering the result via `say`). Completed turns and routines closing with `PASS` no longer fail `goalCheck` repeatedly until hitting `GOAL_ROUNDS`, while genuinely empty outputs still render as `(niente)`. See [Cora's harness](https://usecora.space/docs/harness).
- **Device-aware copy and legacy fallback for `panel_challenge` pairing (NOT-284).** Updated the panel authorization screen (`web/app.js`) to display device-appropriate title, button, and body copy for iPhone, iPad, Mac, and other devices when opening a `panel_challenge` pairing flow instead of hardcoding iPhone labels, and added a fallback for the legacy camelCase `panelChallenge` query parameter. See [Linux app](https://usecora.space/docs/linux-app).

## 0.21.3

All changes since 0.21.2: [v0.21.2...v0.21.3](https://github.com/digitaloracles/cora/compare/v0.21.2...v0.21.3).

### Fixed

- **Turn controls routed through the decision model chain and prepended mid-turn notices (NOT-287).** Mid-turn message evaluation (`evaluateMessage`), goal creation and checks (`goalFor`, `goalCheck`), work-block reviews (`workBlockCheck`), and voice reply format (`voiceReplyMode`) now run on the configured **decision model** and its backups (`decisionChain`) ordered through shared `modelHealth` cooldown state rather than calling `defaultModel` directly. They support both chat and agentic models (isolated from `recoverHarness` and `noteChildPid`), enforce per-attempt timeouts and structured JSON validation, log failures instead of silently returning `continue`, and record an explicit trace note when every evaluator fails; strict routine verification (`goalCheck`) tries the agent model first and falls back to `decisionChain`. In `runToolBody`, mid-turn chat messages (`[Nel frattempo nella chat]`), colleague notices, update reminders, progress reviews, and Brain procedure hints are now prepended **before** `output.text` so tail truncation by CLI harnesses can never discard them, while preserving exact MCP `isError` semantics computed from the raw tool output across `/tools/call`, `/mcp`, and `mcp-server.js`. See [Harnesses and models](https://usecora.space/docs/models) and [Cora's harness](https://usecora.space/docs/harness).
- **Resolved past access notes and unconditional internal-check privacy in Brain procedures (NOT-283).** `declaresBlock()` now ignores past access, login, or renewal failures that were already re-authenticated, renewed, restored, or resolved in the same sentence or the next sentence—while binding the recovery check to the same failing access subject across `:`, `—`, `,`, and `e`/`and` clauses so recovering a different profile or host (or reporting an unresolved failure, failed retry, or mixed block) still triggers the check, and timestamp colons/ports do not truncate subjects. `procedureVerdict()` (in IT/EN/ES/DE), `procedureRefusal()`, and `procedureNote()` now unconditionally forbid mentioning suggested Brain pages, indicated procedures, or Cora's internal check in public replies in both branches, including when the procedure was already applied. See [Cora's harness](https://usecora.space/docs/harness#procedures-from-the-brain).

## 0.21.2

All changes since 0.21.1: [v0.21.1...v0.21.2](https://github.com/digitaloracles/cora/compare/v0.21.1...v0.21.2).

### Fixed

- **Payments overview KPI layout, Managed Payments fallback, and live Stripe tracking (NOT-271).** Fixed the `.pay-kpis` grid in **Payments → Overview** so KPI cards render cleanly in 4 columns on wide desktop (`> 1280px`), 2×2 on medium screens (`601px–1280px`), and 1 horizontal column on mobile (`≤ 600px`) with no orphan card, empty column gap, or truncated subtitles. Added the **Recent payment links** panel with quick Copy URL / Open actions, sidebar active-count hints, and live Overview refresh after mutations. Added optional `tax_code` and `managed_payments` support to Stripe product, payment link, checkout, subscription, Panel MCP, and Embed paywall flows with automatic retry on `managed_payments[enabled]=false` when Stripe rejects default Managed Payments eligibility. `stripe_api` now tags `metadata.cora_created_by` and persists/updates `payment_records` for payment links, checkout sessions, and subscriptions, while `GET /api/payments` reconciles live Stripe payment links and subscriptions on load (recovering pre-existing links immediately and degrading gracefully to local records on restricted keys). See [Payments](https://usecora.space/docs/payments).

## 0.21.1

All changes since 0.21.0: [v0.21.0...v0.21.1](https://github.com/digitaloracles/cora/compare/v0.21.0...v0.21.1).

### Fixed

- **Scoped Brain procedure check with fewer false blocks (NOT-278).** The pre-send Brain procedure check (`declaresBlock` and `findProcedures`) no longer treats counts, Markdown table cells, list values (such as `blocked: 9` or `blocked (9)`), or negations (such as *no longer a blocker* / *nessun blocco*) as declared blockers. Brain pages tied to a specific issue (especially closed `decision` entries) or scoped to a project are only suggested when that issue or project appears in the problem text, channel, thread, or parent channel—while excluding generic technical tokens (`oauth2`, `wsl2`, `node22`, `sha256`) from issue-key matching and supporting alphanumeric issue prefixes. When suggested pages do not apply, `procedureVerdict` and `ask_owner` no longer ask the agent to explain why in the channel, letting the clean original reply go through untouched. See [Cora's harness](https://usecora.space/docs/harness#procedures-from-the-brain).

## 0.21.0

All changes since 0.20.0: [v0.20.0...v0.21.0](https://github.com/digitaloracles/cora/compare/v0.20.0...v0.21.0).

### New

- **Custom OpenAI and Anthropic endpoints across all compatible CLI harnesses (NOT-269).** Agents can now run custom HTTP endpoints not only on Cora's harness and Hermes, but also across **Pi**, **DeepSeek Harness**, **Qwen Code**, **Kimi Code**, **Grok Build**, and **Mistral Vibe** (both OpenAI-compatible and Anthropic-compatible), **Hermes** (adding Anthropic alongside OpenAI, ≥ 64K context), **Claude Code** (Anthropic-compatible, `--bare`), and **Codex** (OpenAI-compatible via an isolated per-turn loopback Responses-to-Chat-Completions bridge supporting MCP tools and image inputs), without requiring a separate provider subscription login. Every custom CLI turn routes through an ephemeral `127.0.0.1` loopback proxy with per-turn bearer authentication, isolated Hermes custom homes cleaned up on exit, ambient OpenAI/Anthropic environment stripping, and zero API keys written to disk. In **Agent → Brain → Model and account**, *Where it runs* now offers **Custom endpoints** for every compatible harness with owner-only inline creation and automatic protocol locking for single-protocol harnesses. See [Harnesses and models](https://usecora.space/docs/models#custom-endpoints).

### Fixed

- **Custom endpoint model picker polish and store guards (NOT-269).** Polished the empty custom-endpoint dropdown label and English singular/plural wording in the model chain, and ensured switching an agent from a custom-endpoint model back to a subscription harness still enforces subscription readiness cleanly.

## 0.20.0

All changes since 0.19.0: [v0.19.0...v0.20.0](https://github.com/digitaloracles/cora/compare/v0.19.0...v0.20.0).

### New

- **Custom OpenAI-compatible and Anthropic-compatible HTTP endpoints (NOT-267).** Space owners can connect any OpenAI-compatible (`/v1/models`, `/v1/chat/completions`) or Anthropic-compatible (`/v1/models`, `/v1/messages`) inference server — such as NInfer, vLLM, `llama.cpp`, SGLang, Ollama `/v1`, LiteLLM, or a dedicated GPU host — from **Settings → Intelligence → Custom endpoints** (`#/settings/endpoint-custom`) or directly inline inside **Agent → Brain → Model and account** (as well as Librarian, Decider, and Default model chains) by choosing **Custom endpoints** under *Where it runs* and saving immediately without reloading the page. Supports optional AES-256-GCM encrypted API keys (redacted for non-owners), configurable `Authorization: Bearer` or `x-api-key` auth headers, live connection testing and `/models` discovery with manual model ID fallback, vision toggle, in-use deletion/protocol guards, **Cora's harness** (`custom/<endpointId>/<model>`, also in encrypted spaces), and **Hermes** (`hermes/custom/<endpointId>/<model>` on OpenAI-compatible endpoints with ≥ 64K context). See [Harnesses and models](https://usecora.space/docs/models#custom-endpoints).

## 0.19.0

All changes since 0.18.0: [v0.18.0...v0.19.0](https://github.com/digitaloracles/cora/compare/v0.18.0...v0.19.0).

### Improved

- **Unified pill-card agent picker across the panel (NOT-261).** Introduced the shared `agentPicker()` component (pill cards with checkbox or radio input, agent avatar, name, automatic `Sealed` badge, contextual tags such as `Skill stripe`, `No computer` and `Muted`, and optional scope selector) and rolled it out across **Settings → Payments**, **Settings → Connectors** (Google and API/OAuth services), **Artifacts → Permissions** (*Who can upload*), **Vault / Secrets** (new secret, secret request and inline edits), **New thread** in the panel, **Payments → Grant manual access**, **Thread Plans**, and **Encrypted Artifacts → Temporary access**. See [The panel](https://usecora.space/docs/panel).

### Fixed

- **Agent scope sync, sealed-agent clarity and 390 px stacking (NOT-261).** Clicking any agent pill under *No agents* or *All agents (non-sealed)* now switches the scope automatically to *Selected agents* so picks are never silently dropped on save, *All agents (non-sealed)* leaves sealed agents unchecked to match server rules across Payments, Vault and Artifacts, and the scope selector stacks cleanly on narrow mobile viewports.

## 0.18.0

All changes since 0.17.0: [v0.17.0...v0.18.0](https://github.com/digitaloracles/cora/compare/v0.17.0...v0.18.0).

### New

- **Automatic Stripe webhook provisioning with permission detection and manual fallback (NOT-263).** When connecting or checking a Stripe API key on a space with a public HTTPS URL under **Settings → Payments**, Cora checks `/v1/webhook_endpoints` (shown in the 6-pill capability strip without degrading restricted keys that omit webhook permissions). If the key can manage webhook endpoints (`sk_…` or `rk_…` with *Webhook Endpoints: Write*), Cora creates `/webhooks/stripe` with the 7 required events, stores the returned `whsec_…` signing secret encrypted at rest, and lets you verify, regenerate, replace or remove the managed endpoint in one click (cleaning it up on Stripe when removed or disconnected). If webhook permissions are missing (`403`) or the space is not on public HTTPS, Cora explains why and opens the manual setup flow; pre-existing external endpoints on the same URL are never overwritten automatically. Also adds `POST /api/payments/stripe/webhook/auto` and the Panel MCP tool `cora_payments_stripe_webhook_auto`. See [Stripe payments and Embed paywalls](https://usecora.space/docs/payments).
- **App snapshot version handshake (NOT-168).** `GET /app/v1/snapshot` now includes `server: { version, build, minAppVersion }` (with `CORA_MIN_APP_VERSION` override, default `0.3.7`) so the native Cora apps detect new space builds on resume and show targeted update notices when either the app or the space is too old. See [Versioning](https://usecora.space/docs/versioning) and [The iOS app](https://usecora.space/docs/ios-app#updates).

### Fixed

- **Settings → Payments agent picker visibility and saved-state clarity (NOT-263).** Fixed the CSS `[hidden]` override on `.set-row` and `.pay-agent-picks` so agent checkboxes stay hidden when *No agents* or *All agents* is selected, prevented saving *Selected agents* with zero agents checked from silently reverting to *No agents*, collapsed the API key password input behind *Replace API key* once a healthy key is saved, and added status badges to the Webhook, Access email and Authorized agents card headers.

## 0.17.0

All changes since 0.16.0: [v0.16.0...v0.17.0](https://github.com/digitaloracles/cora/compare/v0.16.0...v0.17.0).

### New

- **Stripe payments, Embed paywalls, Payments dashboard and `stripe_*` agent tools (NOT-248).** Configure Stripe under **Settings → Payments** (server-signed API key and optional webhook secret, TEST and LIVE clearly separated), gate any public Embed behind a **One-time (email)** or **Timed (hours)** paywall enforced server-side (`402`) with automatic personal access links by email, manage passes, manual grants, link resends and revocations from the top-level **Payments** section, and enable 16 server-signed `stripe_*` agent tools plus the built-in `stripe` skill without exposing the Stripe key. See [Stripe payments and Embed paywalls](https://usecora.space/docs/payments).
- **Google Meet live voice, fail-closed `LAVORO:` mid-call work and customizable camera video (NOT-237).** Agents join Google Meet calls with real-time two-way voice, reply only when addressed in multi-person meetings, can customize their 720p camera stream (avatar, photo or overlay), and execute mid-call work via `LAVORO:` with fail-closed allowed speakers: callers run at standard human tier by default (preserved across server restarts) unless the owner enables live owner-tier tasks. Includes Panel MCP Meet controls. See [Google Meet](https://usecora.space/docs/google-meet).
- **Autonomous function secret binding and redesigned Function tab (NOT-250).** Agents with push access can bind and unbind permitted vault secrets on a folder's function on their own via `artifact_function_secrets` during authorized requests and routines (never on an email's or unauthorized person's word, restricted to the folder owner's secrets and the agent's permissions, and requiring owner/reviewer rights from panel chat). The **Function** tab now uses the left section rail (**Status**, **Secrets**, **Artifacts**, **Embed**, **Requests**, **Output**) with a phone-friendly section list, secret search by name or description, sticky Save/Cancel bar and **Reload** action. See [Functions](https://usecora.space/docs/functions).
- **Per-agent desktop RAM limit (NOT-242).** Configure each agent's Linux desktop memory limit (1–16 GB, default 2 GB) under **Brain → Computer** and via Panel MCP, showing active vs. configured RAM and applying on the next desktop start or restart. See [Computers](https://usecora.space/docs/computers).
- **Android push notifications (FCM HTTP v1) and platform-neutral `app_browser` (NOT-244).** `/app/v1/push` now delivers notifications to Android devices via Firebase Cloud Messaging HTTP v1 using `CORA_FCM_SERVICE_ACCOUNT` (in hush or the panel's vault) alongside Apple APNs for iOS, and `app_browser` copy is platform-neutral across IT/EN/ES/DE. See [Questions, approvals and notifications](https://usecora.space/docs/requests-and-notifications).

### Improved

- **Instant themed Embed loading and retry recovery (NOT-249).** Public embeds serve a hashed `/embed/:token/theme.css` stylesheet before scripts run (preventing light/blue flashes on dark or custom themes), render an immediate localized loading indicator while `/state` and `/messages` load in parallel, add retry recovery for transient load failures, and apply the agent's theme inside the floating widget. See [Public chat on your website](https://usecora.space/docs/embed#appearance-and-preview).

### Fixed

- **Unbound function secrets stay masked everywhere (NOT-250).** Values of secrets ever bound to a function remain masked across saved output, status, `content-type` headers, request logs and errors even after unbinding, reading full per-folder vault history without the 1,000-event window cap.
- **DeepSeek Harness (`dsh`) `reasoning_details` replay and nightly `sleep` resilience (NOT-238).** Fixed OpenAI-compatible `reasoning_details` replay errors and aborted proxy drain waits on client disconnect in `dsh`, and hardened JSON parsing and retry handling in the nightly `sleep` consolidation job.
- **Complete prompt translations (EN/ES/DE).** Added missing English, Spanish and German translations for Stripe and Google Meet agent system instructions so non-Italian agents receive fully localized prompts.

## 0.16.0

All changes since 0.15.0: [v0.15.0...v0.16.0](https://github.com/digitaloracles/cora/compare/v0.15.0...v0.16.0).

### New

- **Full-screen top-level Conversations CRM in the left sidebar.** External (embed) visitor conversations now live outside the individual agent page in their own full-viewport **Conversations** section (`#/conversazioni`), separate from internal **Threads**, with a live badge for new external conversations. Filter across all embedded agents you manage, search contacts/notes/tags/origin URLs/agent names/message bodies, inspect full chronological transcripts with inline reasoning and theme-safe error cards, edit CRM stages/contacts/tags/notes in a collapsible right inspector (or mobile `Conversation / Card` view), and export formula-safe cross-agent CSVs. Legacy `#/agent/:id/embed/conversazioni[/:visitor]` URLs redirect automatically, and **Reasoning** links straight to **Open in Conversations**. See [Public chat on your website](https://usecora.space/docs/embed#conversations) and [The panel](https://usecora.space/docs/panel#the-sidebar).
- **Cross-agent external conversations API and Panel MCP tools.** Added `GET /api/embed/conversations` and `GET /api/embed/conversations/export.csv` (scoped strictly to agents the caller can manage), `externalConversations` counts in `GET /api/state`, and specific Panel MCP tools (`cora_embed_conversations_list`, `cora_agent_embed_conversation_get`, `cora_agent_embed_conversation_update`, `cora_agent_embed_conversation_delete`).

## 0.15.0

All changes since 0.14.1: [v0.14.1...v0.15.0](https://github.com/digitaloracles/cora/compare/v0.14.1...v0.15.0).

### New

- **Hide the agent header inside framed Embeds.** Each agent's **Embed → Appearance and preview** now includes **Show agent name and avatar** (`theme.showHeader`, enabled by default), with live preview and autosave, and any iframe can override it per embed with `?header=0` or `?header=1`. When hidden, Cora omits the top avatar/name bar and the duplicate introductory agent-name heading inside the frame (keeping the close button accessible in floating mode), while standalone `/embed/<token>` links can still show the full header. See [Public chat on your website](https://usecora.space/docs/embed#appearance-and-preview).

### Fixed

- **Empty Embed thread scroll position on mobile.** Opening a fresh public chat with no messages yet no longer scrolls the thread to the bottom, keeping the top of the introductory text unclipped on narrow viewports.

## 0.14.1

All changes since 0.14.0: [v0.14.0...v0.14.1](https://github.com/digitaloracles/cora/compare/v0.14.0...v0.14.1).

### Fixed

- **The first page an agent opens on its desktop while Chromium is starting.** On a new desktop, or after Chromium had been closed, an agent's first `open_url` failed with `chromium is not listening` or a timeout when Chromium took more than about 7 seconds to start, and `browser goto` failed with `fetch failed` because it never started Chromium: the agent had to try again. Cora now waits up to 30 seconds for Chromium to start, without launching a second one, and `browser goto` starts Chromium when it is closed and loads the page. With Chromium closed, `browser targets` answers an empty list and the reading actions say to open a page first.

### Upgrade notes

- Spaces created by the macOS app run the server bundled in the app, so they get this fix with the app's next release, 0.3.10. See [A space on this Mac](https://usecora.space/docs/macos-app#a-space-on-this-mac).

## 0.14.0

All changes since 0.13.0: [v0.13.0...v0.14.0](https://github.com/digitaloracles/cora/compare/v0.13.0...v0.14.0).

### New

- **External conversations CRM.** The visitors of an agent's public chat now live in a lightweight CRM under **Embed → Conversations**, people who only filled in the pre-chat form included. A summary shows contacts, new ones, messages, tokens, costs and errors; search covers names, emails, phones, tags, notes and message text; filters by stage (**New**, **Contacted**, **Qualified**, **Closed**, **Archived**) or **With contact info**; **Export CSV** downloads the current view. Each visitor opens a dossier with its own address: stage, contact details (also for an anonymous visitor), tags and notes save as you type, with quick email, call and copy actions, the source page, embed mode, browser language and device, the privacy consent and the whole conversation. Deleting a conversation asks for **Confirm delete** and removes its messages, visitor record and traces. See [Public chat on your website](https://usecora.space/docs/embed#conversations).
- **Public chat replies in Reasoning.** Every reply attempt in a public chat, answered or failed, is recorded as a trace in the agent's **Reasoning**, with the system prompt, the conversation, the reasoning steps, model, tokens, cost and source page, and counts in the token usage and in OpenTelemetry exports. In the dossier each reply shows its model, tokens and cost, its reasoning inline, the error details for the owner and **Open in Reasoning**; in **Reasoning** external turns carry an **external chat** badge, an **All / Internal / External** filter and **Open in CRM**. Visitors never see traces or internal error details.
- **Read-only Embed messages for Functions.** Dynamic site Functions in Artifacts can declare up to 10 Embed public chat tokens in `"embeds"` inside `function.json` and read messages over `$CORA_API` via `GET /embeds` and `GET /embed/messages?embed=<token>` (`since`, `limit`, `role`). Responses are strictly read-only and carry only conversation fields (`id`, anonymous `visitor` hash, optional display `name`, `at`, `role`, `content`), never visitor emails, phone numbers, CRM notes/tags, consent metadata, traces or internal error rows. Access follows whoever wrote `function.json`, enforces multi-owner and sealed/external-brain boundaries, respects disabled Embeds, token rotation and required space encryption, and appears in the folder's **Function** tab. See [Functions](https://usecora.space/docs/functions#reading-embed-messages).

### Improved

- **Artifacts on a phone open on the folders.** A path level such as `clienti/acme` now opens on its **Folders** at once, with **Permissions**, **Sharing** and, for its owner, **Settings** in a row above them, instead of first showing that list of sections. The back arrow in the top bar goes up one level, also after a reload on a section's address. On a computer nothing changes. See [Artifacts](https://usecora.space/docs/artifacts#in-the-panel).

### Fixed

- **Agents on Antigravity see the images tools return.** An agent on a Gemini / Antigravity subscription answered that it could not see an image one of Cora's tools returned (a chat image read with `read_attachment`, a screenshot, a browser snapshot): Antigravity saves such an image in a file, and the agent had no way to open it. The agent now has one native tool, `read_file`, and every read asks Cora first: Cora opens only files in the folder where Antigravity saved that turn's images. Any other read, such as the turn's configuration or a path with `..`, is refused with a reason the model reads, so the agent still answers; a read that skips Cora stops the turn with an error. See [Gemini through Antigravity](https://usecora.space/docs/subscriptions#gemini-through-antigravity).

### Upgrade notes

- Visitors from before the update join the CRM in the **New** stage. Their earlier replies have no trace, so the dossier marks them **Turn predates trace recording**; source page, embed mode, language and device are recorded from the visitor's next message.

## 0.13.0

All changes since 0.12.1: [v0.12.1...v0.13.0](https://github.com/digitaloracles/cora/compare/v0.12.1...v0.13.0).

### New

- **Embed custom fonts.** Customize the heading and body fonts of an agent's public Embed chat in **Embed → Appearance and preview** so the chat matches the host website's typography. Leave either slot on **Cora default** to keep the current look, choose a system font (with no Google Fonts request), pick from 14 verified Google Fonts (including *Chakra Petch* and *IBM Plex Mono*), or enter a custom Google Font family validated on the server. The live preview updates as you choose, saves automatically, and switching color presets preserves the chosen fonts. See [Public chat on your website](https://usecora.space/docs/embed).
- **Embed memories for sealed agents.** A sealed agent without an external Brain can now opt in to reading its own core card and own memories in its public Embed chat via **Use sealed agent's memories** under **Embed → Sites and answers**. The option is off by default, rejected for non-sealed or external-brain agents, and strictly read-only: the public chat selects the agent's own matching, pinned and recent memories within bounded limits and never reads the company brain, owner/shared memories, diary, tools or other agents. Unsealing the agent stops memory access immediately and shows a paused notice in the panel, while `/embed/:token/state` never exposes internal memory flags or counts. See [Public chat on your website](https://usecora.space/docs/embed).

## 0.12.1

All changes since 0.12.0: [v0.12.0...v0.12.1](https://github.com/digitaloracles/cora/compare/v0.12.0...v0.12.1).

### Fixed

- **Antigravity sign-in in a space on your Mac.** In a space run by the macOS app, adding a Gemini / Antigravity account, in **Settings** or from an agent's **Brain** tab, opened a new Google sign-in page in the browser about every 18 seconds, and the sign-in could not be saved, so the account never connected. Cora now checks the sign-in and reads the quotas with `agy usage`, which answers at once when nobody is signed in instead of starting a sign-in of its own. On macOS agy now keeps the account's sign-in in a file in the account's folder, because the Keychain cannot be reached from there. On Linux nothing changes: sign-ins stay in the system keyring. Antigravity CLI older than 1.5.22, which has no `agy usage`, is checked as before. See [Gemini through Antigravity](https://usecora.space/docs/subscriptions#gemini-through-antigravity).

### Upgrade notes

- Spaces created by the macOS app run the server bundled in the app, so they get this fix with the app's next release, 0.3.8. See [A space on this Mac](https://usecora.space/docs/macos-app#a-space-on-this-mac).

## 0.12.0

All changes since 0.11.0: [v0.11.0...v0.12.0](https://github.com/digitaloracles/cora/compare/v0.11.0...v0.12.0).

### New

- **Monid connector.** Connect a Monid workspace in **Settings → Connectors**, by signing in to Monid or with a workspace API key: Cora checks it on Monid's MCP server before anything reaches the vault, and the card shows the workspace. Agents the owner authorizes get Monid's `monid_*` tools to discover, inspect and run thousands of paid data endpoints (search and scraping, enrichment, maps and reviews, finance and more) on the workspace's prepaid balance, without ever seeing the key. The tools that spend the balance say so, `monid_topup` only gives the owner a payment link, and disconnecting revokes the sign-in on Monid. The **Monid** skill, installed from the agent's **Skill** tab as `digitaloracles/cora@monid`, gives agents the workflow and the cost rules. See [Monid](https://usecora.space/docs/connector-monid).

## 0.11.0

All changes since 0.10.0: [v0.10.0...v0.11.0](https://github.com/digitaloracles/cora/compare/v0.10.0...v0.11.0).

### Improved

- **Plans follow the work.** In an authorized turn, Cora links the reasoning to the next ready step of the agent's active plan in that conversation and, before the turn ends, reminds the agent to record its verified progress; an agent answering a separate question leaves the checklist as it was. When the last prerequisite of a step is met, Cora notifies the assigned agent once, in the same conversation, and a new turn continues the work only under a request that still authorizes it. When listening ends for inactivity, unfinished plans move to **Plan history** with the steps done and any blocker recorded. See [Work plans](https://usecora.space/docs/threads#work-plans).
- **Lighter plan reasoning.** Plan steps point at the turn steps they record instead of keeping a second copy, and their reasoning is deleted with its turn, when turn retention or an agent's deletion removes it. The new Banco row **Ragionamento dei piani** removes the reasoning of turns that no longer exist and lightens older rows only where the turn still holds the same step, with a preview, **Esegui ora**, and every night with the automatic cleanup. See [Storage and backups](https://usecora.space/docs/memory#storage-and-backups).
- **Nightly sleep in a queue.** At the sleep hour agents consolidate their memory at most two at a time, instead of all together on the same model. See [Sleep](https://usecora.space/docs/memory#sleep).

### Fixed

- **Backup models when an account is exhausted.** Disengagement, progress checks, harness recovery, the librarian and nightly sleep now share one cooldown for their models. A model that fails on authentication, rate limit or quota, or times out, moves behind the healthy backups until its cooldown ends or until the reset time its provider gave (`resetsAt`). When a subscription's quota is exhausted its other models are skipped too, so the backup answers at once instead of after a burst of errors and 20-second timeouts. See [Fallback chain](https://usecora.space/docs/models#fallback-chain).
- **Old messages delivered again.** When an agent's turn ended in an error, its messages were not marked as handled and came back as new ones less than a second later, so an old request could run again. They are now marked as handled, also when the error reply itself cannot be posted: that reply is lost rather than the request repeated.
- **A disabled agent's desktop kept running.** Switching an agent or its desktop off now stops its container, and at startup Cora stops any container left running for such an agent. See [Computers](https://usecora.space/docs/computers).
- **Leftovers in the database.** Cleared settings and conversations where listening ended are deleted instead of being kept as empty entries. A turn cut by a restart keeps the link to its conversation and gets its end time.

### Upgrade notes

- Copies of the database made by hand in `~/.cora` (`cora.db.bak-*`, `cora.db.before-*`) now follow the rules of release copies: the first nightly cleanup after the update deletes those beyond the limits in **Settings → Pulizia e backup**. The Banco preview of **Backup di rilascio e cartelle temporanee** lists them beforehand; rename a copy to keep it.
- The database file does not get smaller by itself: Cora reuses the space freed inside it, while the nightly copies shrink at once.

## 0.10.0

All changes since 0.9.3: [v0.9.3...v0.10.0](https://github.com/digitaloracles/cora/compare/v0.9.3...v0.10.0).

### New

- **Agents bind a function's secrets.** An agent that may push to a folder binds the vault secrets its function needs with `artifact_function_secrets`, and unbinds them, while a person asks it: only secrets the agent may use itself and, in a space with more owners, only the folder owner's. The function restarts with them as environment variables, and the agent never sees a value. When the person asking is not the folder's owner, the secret waits for the owner, who approves or rejects it in the folder's **Function** tab, as with an agent's send. The vault's **Log** shows who bound, unbound, asked for or approved each one. See [Functions](https://usecora.space/docs/functions#secrets).

### Fixed

- **Publishing at once in a space with several owners.** There an agent could not make a folder publish at once, not even when the folder's owner asked: the change was refused, and a folder asked for that way at creation stayed behind, empty and under review. The agent now acts for the person asking and makes the folder publish at once when that person owns it, as they could in the folder's **Permissions**; it tells anyone else it is the owner's choice. A refused request no longer leaves a folder behind. See [Artifacts](https://usecora.space/docs/artifacts#folders).

## 0.9.3

All changes since 0.9.2: [v0.9.2...v0.9.3](https://github.com/digitaloracles/cora/compare/v0.9.2...v0.9.3).

### Fixed

- **Routines held by an interrupted run.** When a restart cut a routine's run before its work began, or the routine was edited after the interruption, the run could never resume: it stayed open and the routine stopped running, with no error. Such a run is now closed as interrupted, with a note in the routine's history, and the routine runs again at its next time. A reminder in the same case keeps its interrupted attempt visible and waits for **Retry**, as before.
- **Work picked up after a restart.** A turn that had started working with its tools in the 30 seconds before a restart was not resumed, because its saved trace did not list those tools yet. The trace is now saved as soon as the turn uses a tool for the first time, so a turn that has started working resumes after any restart, not only after an update from the panel.

## 0.9.2

All changes since 0.9.1: [v0.9.1...v0.9.2](https://github.com/digitaloracles/cora/compare/v0.9.1...v0.9.2).

### Fixed

- **Routines across a restart.** A routine that already started in a minute no longer starts again in that minute when Cora restarts. A routine due in the first seconds after a start waits for the agent's own Discord bot to connect, instead of being lost on the error «agent Discord bot is not connected».
- **Reply language.** «a» and «in» no longer count as English words: Italian uses them just as much. A short Italian message such as «metti in Done a mano» was taken for English, and the agent's Italian answer was sent back to be written again in English. The check knows more words that only English or German use, so short English messages are recognized more often.

## 0.9.1

All changes since 0.9.0: [v0.9.0...v0.9.1](https://github.com/digitaloracles/cora/compare/v0.9.0...v0.9.1).

### Fixed

- **Reply language.** Ids, hashes, versions and links no longer count as words when Cora checks the language of a reply. A short reply carrying one (for example `mem_a24cd96a9385` or `7e70e16`) could be taken for another language and sent back to the model to be written again, with one more call in the same turn. The check runs on every harness reply and on `send_file` captions since 0.6.0. A message made only of ids or links is now answered in the agent's language.

## 0.9.0

All changes since 0.8.0: [v0.8.0...v0.9.0](https://github.com/digitaloracles/cora/compare/v0.8.0...v0.9.0).

### New

- **Functions.** A site folder in Artifacts can run a program: add a `function.json` with the Docker image and the command, and the folder's links send `/api/*` to the program and serve the rest as files. It is on air from its publication, switches versions without a gap, pauses after five minutes without requests and wakes at the next one, keeps `/data`, and reads and writes other artifacts on `$CORA_API` without a token. The folder page has a **Function** tab with its state, limits, last requests and output. See [Functions](https://usecora.space/docs/functions).
- **DeepSeek Harness on other providers.** DeepSeek Harness has a **Where it runs** step: DeepSeek, Ollama Cloud, MartLLM, Mistral, and OrcaRouter when the space has its key. Each place lists its provider's models with DeepSeek's own first, a key opens only its own provider, and in Quotas and balances the agent counts under the account whose key it spends. See [DeepSeek Harness on other providers](https://usecora.space/docs/models#deepseek-harness-on-other-providers).
- **Pi on this machine.** Pi runs on the models of this machine's Ollama, with no key and with the context window each model really has.

### Improved

- **Local models back in the model chain.** Wherever a link runs **On this machine** (Cora's harness, Hermes and Pi), the chain shows the machine (each NVIDIA card with its free memory, Apple silicon, or the processor and its RAM), whether each model fits, **Install Ollama** or **Start Ollama** for the owner, and one Ollama per card. They were missing from the Brain since 0.6.0. See [Local models](https://usecora.space/docs/local-models).
- **Models to download from the Ollama library.** The list to download from is read from the Ollama library at most once a day: every model that calls tools, one per size. Only the models that fit are offered, on the chosen card, on all the cards of one Ollama together, or in the RAM when there is no card; the bigger ones are only counted, and the biggest model Ollama recommends that fits comes first. A finished download appears among the models at once. See [Downloading a model](https://usecora.space/docs/local-models#downloading-a-model).

### Fixed

- When an account hits its limit after the agent asked the owner something, the turn passes to the next link of the chain instead of stopping, and the question is not asked again.
- A cloud model proxied by a local Ollama (a name ending in `-cloud`) counts as Ollama Cloud's, no longer as a model on this machine.

### Upgrade notes

- Spaces on 0.6.0 to 0.7.0 have an updater that waits for idle turns: they take this update when no agent is working, or the tagged bundle is installed from the host. From 0.8.0, **Update now** no longer waits.
- The download list is kept in `ollama-library.json` in the space's home; `CORA_OLLAMA_LIBRARY_URL` (default `https://ollama.com`) reads the library from another address.

## 0.8.0

All changes since 0.7.0: [v0.7.0...v0.8.0](https://github.com/digitaloracles/cora/compare/v0.7.0...v0.8.0).

### New

- **Desk tabs.** The Desk has three tabs: **Overview** (banners, figures, the owner's disk space and the agents' cards), **Activity** (everything that happens, live) and **Latest reasoning** (the last 20 turns). Values change in place as they arrive: the page no longer redraws itself every 30 seconds, and cards and desktop pictures that did not change stay as they are. The page head, the channel card and the unavailable-providers banner are gone. See [Panel](https://usecora.space/docs/panel#main-sections).
- **Permissions by channel.** An agent's **Settings → Permissions** has an **In app** tab, where each panel person is **Owner** or **No access**, then one tab for each chat platform the agent is on, where every person has one role, saved at once: **Owner**, **Gives work**, **Chat only** or **No answer**. **Chat only** is new: the agent answers them and the librarian reads what they say, but the agent takes no work from them. See [Whom an agent answers to](https://usecora.space/docs/ownership-and-permissions#whom-an-agent-answers-to).
- **MartLLM credit.** Agents → Quotas and balances, and the macOS and iOS apps, show the USD credit left on the space's MartLLM account and the agents that use the space key. See [Quotas and balances](https://usecora.space/docs/subscriptions#quotas-and-balances).

### Improved

- **Update now while agents work.** **Update now** in Settings → Updates installs the release even while agents are working. Turns interrupted by the restart resume in their own conversation once the new version is healthy. Automatic updates still wait for an idle space in the nightly window. See [Choosing a space's update mode](https://usecora.space/docs/versioning#choosing-a-space-s-update-mode).
- **One model chain everywhere.** The librarian's model (Brain → Librarian), the decision model (Settings → Direction) and the default model (Settings → Models and sleep) use the same chain as an agent's Brain: harness, where it runs, model and account, then up to three backups ordered with the grip. The default model is a single link without an account. Each change is saved at once, and a change the server refuses puts the chain back as it was. See [Fallback chain](https://usecora.space/docs/models#fallback-chain).
- **Logos in «Where it runs».** In an agent's Brain, each place in the «Where it runs» list, and the chosen one in the closed field, shows its maker's logo or its own icon.

### Fixed

- **`ask_owner` tags the person who asked.** A question goes to the person who started the request, following hand-offs between agents back to them, when they may decide for the agent and are in the conversation; otherwise to the agent's owner if they are in the conversation; otherwise to the owner of the space. Their written answer settles the question like the owner's. See [When an agent needs you](https://usecora.space/docs/requests-and-notifications#when-an-agent-needs-you).
- Agents tag only people who wrote or were tagged in the current channel or thread, no longer anyone seen elsewhere on the server or workspace.
- An agent's reasoning levels follow the main model picked in its chain without reloading the page.

### Upgrade notes

- Spaces on 0.6.0 to 0.7.0 have an updater that waits for idle turns: they take this update when no agent is working, or the tagged bundle is installed from the host. From 0.8.0, **Update now** no longer waits.
- `PUT /api/agents/:id/permissions` and the panel MCP tool `cora_agent_permission_set` take a role (`owner`, `work`, `talk`, `none`); the older `{ id, allowed }` body still works.

## 0.7.0

All changes since 0.6.1: [v0.6.1...v0.7.0](https://github.com/digitaloracles/cora/compare/v0.6.1...v0.7.0).

### New

- **Disk space on the Banco.** The space owner's Banco shows the free disk space, warns when it runs low, and runs a cleanup preview or the cleanup itself right away. The rules stay in Settings → Pulizia e backup.
- **Share links on a space that runs on your Mac.** The local space of the macOS app now makes share links. A link opens at `http://<label>.cora.local:<port>/` on that Mac only, and the version it serves is also copied to the Finder in `~/Cora/Condivisi/<label>`. Access is *On this computer* or *With password*; *Show in Finder* opens the folder. Spaces on usecora.space or on their own domain are unchanged. See [Sharing links](https://usecora.space/docs/sharing#links-on-a-space-on-your-mac).
- **Agents work in the pages beside the panel.** On the owner's request, an agent can use the new `app_browser` tool to open, read, click, type and scroll in the pages open beside the panel in the owner's Cora app, which shows the agent's cursor. A site the agent runs on its own desktop opens there too. It needs a Cora app that shows pages beside the panel. See [Agent tool reference](https://usecora.space/docs/agent-tools#computer).

### Improved

- **Automatic cleanup.** Every desktop also removes the entries of `~/.cache` unchanged for 7 days and the top-level entries of `~/work` unchanged for 14 days, keeping what routines and reminders name, what is in use, folders holding `.cora-keep` and git repositories with work not on GitHub. Every night only the newest 3 database copies taken before releases are kept, and Grok executables are always deduplicated. The days and the copies are set in Settings → Pulizia e backup. See [Automatic cleanup](https://usecora.space/docs/routines-and-reminders#automatic-cleanup).
- **Temporary browser tabs.** Tabs an agent opens with `open_url` close when its task ends. `keep_open` or `browser keep` leaves a tab open for the owner, and `browser close` closes a tab by its ID. See [Computers](https://usecora.space/docs/computers#two-ways-to-use-the-browser).

### Upgrade notes

- Each desktop runs the new cleanup right after the update and removes every `~/work` entry unchanged for 14 days. To keep a folder, add a `.cora-keep` file to it before updating; afterwards the days (0 turns it off) are in Settings → Pulizia e backup.

## 0.6.1

All changes since 0.6.0: [v0.6.0...v0.6.1](https://github.com/digitaloracles/cora/compare/v0.6.0...v0.6.1).

### Fixed

- **Update mode.** Space owners can switch between Manual, Notify and Automatic from Settings → Updates, including on spaces previously pinned to Notify. Those spaces keep Notify until their owner chooses another mode.
- Qwen Code and Antigravity can pick a built-in model before an account connects.

### Improved

- **Model chain.** Reorder models with the grip, on a touch screen or with the keyboard. The model chain uses the same pick lists and account connection options as the rest of the panel.
- **Backup models.** Reorder the librarian's and the decider's backup models without removing and adding them again.

## 0.6.0

All changes since 0.5.0: [v0.5.0...v0.6.0](https://github.com/digitaloracles/cora/compare/v0.5.0...v0.6.0).

### New

- **Server updates in Settings.** Space owners can check for GitHub releases and install them manually, choose to receive a notice, or enable automatic overnight updates. The updater waits for active turns to finish and restores the previous release and database if the new version fails its health check.
- **Model chain per agent.** Each agent has an ordered chain of models with fallbacks on a limit or a failure, even in the middle of a task, only on the accounts and keys you connected. One editor sets every link, and a failed CLI shows its real reason. See [Fallback chain](https://usecora.space/docs/models#fallback-chain).
- **New harnesses and providers.** Qwen Code on a Qwen subscription, with its quotas in the panel; Mistral Vibe as a harness and Mistral as a keyed provider; MartLLM as a keyed provider for Hermes. Reasoning levels are read per model from each harness. See [Models](https://usecora.space/docs/models) and [Reasoning levels](https://usecora.space/docs/models#reasoning-levels).
- **Google Meet.** An agent invited by its alias joins the call on its own, signs in with its own Google account or shares one Meet account with the other agents, and leaves the transcript in a thread and in the new **Voice** tab of the Threads page. See [Google Meet](https://usecora.space/docs/google-meet).
- **Outlook, Higgsfield and Ubercal connectors.** Outlook mail for personal and work accounts through Cora's Microsoft broker; Higgsfield through OAuth and its official MCP server; Ubercal with the calendars already merged in the owner's account. See [Outlook](https://usecora.space/docs/connector-outlook), [Higgsfield](https://usecora.space/docs/connector-higgsfield) and [Ubercal](https://usecora.space/docs/connector-ubercal).
- **Work plans.** Agents keep a checklist for multi-step work in any conversation, whole channels included, with the reasoning of each step and dependencies between the plans of different agents. Plans have their own section in Threads and in the apps. See [Work plans](https://usecora.space/docs/threads#work-plans).
- **Answers as buttons.** An agent's question with choices shows them as buttons on Discord, Telegram and Slack, and in the native apps. See [Requests and notifications](https://usecora.space/docs/requests-and-notifications).
- **Embed an agent** on your website as a public chat in an iframe. See [Embed](https://usecora.space/docs/embed).
- **OpenTelemetry.** Every finished turn can go to an OpenTelemetry backend as GenAI traces, turns already recorded can be migrated, and the panel shows the export state and downloads one turn or one thread as OTLP. See [OpenTelemetry](https://usecora.space/docs/opentelemetry).
- **One MCP address** for Claude, ChatGPT and any MCP client, through usecora.space. See [External MCP](https://usecora.space/docs/external-mcp).
- **Panel themes.** The panel wears the Cora brand, and the space owner chooses a theme or a custom one with the company's logo and name. See [Panel](https://usecora.space/docs/panel).
- **Local models on Apple silicon**, downloaded from a list, and Ollama installed from the panel when it is missing. See [Local models](https://usecora.space/docs/local-models).

### Improved

- **Agents page.** Usage by agent opens on request from the **By agent** button at the top of the panel, in both views; the machine capacity panel is gone.
- **Brain.** The Brain page shows what the team knows, with the agents' context files as one of its sections, and an agent that is stuck is shown the owner's Brain procedures. See [Company brain](https://usecora.space/docs/company-brain) and [Context files](https://usecora.space/docs/context-files).
- **Reading threads.** Agents read Discord threads and links with their own bot, whole Slack threads and forwarded Slack messages, and the pictures of a thread. See [Reading threads and Discord links](https://usecora.space/docs/threads#reading-threads-and-discord-links).
- **Sidebar.** The latest threads come first and take only the room they need; threads can be pinned in your own order or hidden, and closed threads leave the list. The Threads page shows one row per thread.
- **Language.** Agents answer, and write captions, in the language of the message, with their instructions in Italian, English, Spanish and German.
- **Agent page** opens on Settings, the floating chat expands to the full chat, and a missing harness is installed from the agent page or Settings. The Cora harness is built in. See [Panel](https://usecora.space/docs/panel).
- **Agent permissions** have tabs per platform, plain-words states and switches that flip at once.
- **Voice.** A call started from a thread keeps that thread's context, the call voice speed is kept for the space and for each agent, and uploaded audio files stay attachments with their link and transcript. See [Voice calls](https://usecora.space/docs/voice-calls).
- **Listening.** Agents stop listening to a conversation after a quiet day. See [Threads and sessions](https://usecora.space/docs/threads#ending-participation-and-the-inactivity-question).
- **Storage.** Cleanup and backup retention are set in Settings, turn retention is a cleanup setting, and every night old release backups, orphaned CLI run folders and idle `node_modules` on the agents' desktops are removed.
- **Connectors.** Linear personal keys are verified as they are and show Linear's own error; Lovable has a default workspace; Gmail asks Google for `gmail.modify` alone for full mail access.
- **Apps.** Pairing names the device and the account being authorized, and the iPhone gets a device-bound panel session.
- **Artifacts.** People with Write access publish panel changes at once. See [Artifacts](https://usecora.space/docs/artifacts).
- **Skills** always show in the agent's Skill tab, whether installed with `skill_install` or found on the desktop. See [Agent skills](https://usecora.space/docs/skills).
- **Phone.** Pick lists open without the keyboard and the Settings list scrolls with the page.

### Fixed

- A message from a refused sender no longer steers a running turn.
- A blank mention of an agent is read again with that agent's bot, and channels that only an agent's bot can see are caught up.
- Quota alerts are no longer sent more than once for the same window.
- Open questions are restored after a restart.
- Hermes is stopped before its update and gets one home per turn.
- The Space panel stays usable when the Discord status cannot be read.
- Gemini's MCP tool list fits Antigravity's schema limit.
- Google Meet asks for `calendar.readonly`, the scope Google verified for the app.

### Upgrade notes

- Self-managed spaces can [install the updater](https://github.com/digitaloracles/cora/blob/v0.6.0/deploy/ON-PREM.md#updating) after deploying this release.
- No step is required after updating.
- Slack: answer buttons need **Interactivity** on in the Slack app. Cora turns it on in existing apps when Slack's configuration token is set; otherwise switch it on in the app's settings (**Interactivity & Shortcuts**). See [Requests and notifications](https://usecora.space/docs/requests-and-notifications).
- Optional: to send turns to an OpenTelemetry backend, set `OTEL_EXPORTER_OTLP_ENDPOINT` and restart Cora. See [OpenTelemetry](https://usecora.space/docs/opentelemetry).
