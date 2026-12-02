# Cora server release notes

Release entries are copied into GitHub Releases. See the [public changelog](https://usecora.space/docs/changelog).

## 0.7.0

All changes since 0.6.0: [v0.6.0...v0.7.0](https://github.com/digitaloracles/cora/compare/v0.6.0...v0.7.0).

### Improved

- **Model and account from pick lists.** In an agent's **Brain → Model and account**, after the harness each link is chosen from lists: where it runs (for harnesses that run in more than one place), the model and the account. The **Account** list ends with **Connect another account** (and **Use an API key** for Mistral, or **Add your key** for a model on a key): the sign-in or the key form opens under the list, and the new account or key is chosen as soon as it is ready. See [Fallback chain](https://usecora.space/docs/models#fallback-chain) and [Subscriptions](https://usecora.space/docs/subscriptions).
- **Order by dragging a grip.** The links of an agent's model chain, the librarian's backups (**Brain → Librarian**) and the decision model's backups (**Settings → Direction**) are reordered by dragging their grip with a mouse or a finger, or with the arrow keys. The chain's new order takes effect with **Save**; the backups' is saved at once. See [Company brain](https://usecora.space/docs/company-brain) and [Listening](https://usecora.space/docs/listening).
- **Qwen Code and Antigravity CLI** offer their models in the Brain before an account is connected, from a built-in list, as Claude Code, Codex and Mistral Vibe already did. See [Models](https://usecora.space/docs/models).

### Upgrade notes

- No step is required after updating.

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
