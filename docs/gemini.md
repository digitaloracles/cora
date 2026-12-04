# Gemini subscriptions through Antigravity CLI

Cora uses the official Antigravity CLI with a Google AI Pro or Ultra subscription, independently of Gemini API billing. Consumer Gemini CLI access moved to Antigravity CLI on June 18, 2026.

## Connect an account

Install Antigravity CLI 1.5.22 or newer as the user running Cora, using [Google's installation instructions](https://antigravity.google/docs/getting-started?tab=cli). The `agy` binary and Python 3 must be on the service's PATH. `CORA_GEMINI_BIN` can select another binary path.

In Settings → Gemini / Antigravity, choose Add account, open the official Google authorization page, then paste its authorization code into Cora. Choose that account and an available Antigravity model in the agent's Brain tab. Models are discovered from the signed-in account, including the Gemini, Claude and GPT families it exposes. They all run through the selected Google profile with the `gemini/` provider prefix; they do not require a separate Claude or ChatGPT connection. Changing a model or connecting an account does not switch existing agents automatically.

Each managed account uses a private home under `$CORA_HOME/subscriptions/<id>` and a distinct `ANTIGRAVITY_CREDENTIAL_SCOPE`. The official CLI owns credentials and renewal. Cora stores only account metadata in SQLite; authorization URLs and codes stay in the pending authenticated session. Gemini does not borrow the server's resident login. Cancel and reconnect operate on the selected account. On Linux the CLI's system keyring must be usable by the Cora service; a successful browser authorization alone does not establish a working service login. On macOS the sign-in is kept in a file inside the account's private home (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE`), because macOS finds no Keychain under that home, and agy is told it runs remotely, so it never opens Google's sign-in in the Mac's browser.

Cora confirms a sign-in and reads the quota with `agy usage --json`, which only reads the saved sign-in. `agy -p /usage` without a sign-in starts Google's sign-in, which on a Mac opens a new browser page each time an account is checked; Cora uses it only when the installed CLI is older than 1.5.22.

## Agent tools and execution

A turn gets its own workspace, custom `cora` agent, system instructions and MCP configuration. The custom agent has an empty native tool list; Cora's authorized MCP tools are registered eagerly so the model does not need host filesystem tools to discover their schemas. Native shell, file, browser and scheduling tools are unavailable, with additional deny rules for host reads, writes, commands and URLs. Cora's verifier, authorization boundaries and cancellation still govern the work.

Gemini and Claude models advertise image understanding; GPT-OSS is text-only. Conversation images are exposed through Cora's scoped `read_attachment` tool as MCP image blocks, including when the agent's desktop is disabled. The model does not need host file access to inspect a chat attachment.

Streaming output supplies the final response, intermediate text and token usage. A non-success result, missing final event, nonzero exit or cancellation fails the turn. The workspace and per-turn bridge configuration are removed afterward. Managed account state remains in its private profile and, on Linux, the system keyring.

API keys and cloud-provider overrides are excluded from the subscription environment. API-key mode and automatic use of purchased AI credits are disabled. Subscription capacity remains subject to Google's plan limits.

Quota errors identify the selected model and query the official CLI's quota (`agy usage`) with the same managed account. The reply distinguishes the selected Claude/GPT shared pool, the separate Argon weekly pool and the shared Gemini pool, includes the reported reset in the instance's time zone and reports the remaining quota of the other pool. Missing counters are explicitly unknown; contradictory provider counters are reported as such. These checks consume no model tokens, do not retry an exhausted model, disconnect the account, switch models or enable purchased credits. Chat and interrupted-task replies retain the complete explanation instead of the ordinary short error excerpt.

References: [authentication](https://antigravity.google/docs/install), [headless mode](https://antigravity.google/docs/cli/headless/), [custom agents](https://antigravity.google/docs/subagents/), [MCP](https://antigravity.google/docs/mcp/), [plan limits](https://antigravity.google/docs/plans/).
