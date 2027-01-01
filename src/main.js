#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { AgentTransfer } from "./agent-transfer.js";
import { AgentBots } from "./agent-bots.js";
import { FishLive } from "./fish-live.js";
import { LocalVoice } from "./local-voice.js";
import { VoiceCalls } from "./voice-calls.js";
import { Artifacts } from "./artifacts.js";
import { AppPages } from "./app-pages.js";
import { BoxPorts } from "./box-ports.js";
import { LocalNames } from "./local-names.js";
import { Vault } from "./vault.js";
import { GithubApps } from "./github-apps.js";
import { Channels } from "./channels.js";
import { Slack } from "./slack.js";
import { SlackBots } from "./slack-bots.js";
import { Telegram } from "./telegram.js";
import { TelegramBots } from "./telegram-bots.js";
import { hushStore } from "./secrets.js";
import { Traces } from "./traces.js";
import { OtlpExporter } from "./otel.js";
import { Push } from "./push.js";
import { Apns } from "./apns.js";
import { Fcm } from "./fcm.js";
import { QuotaAlerts } from "./quota-alerts.js";
import { Brain } from "./brain.js";
import { ModelHealth } from "./model-health.js";
import { DeciderHealth } from "./decider-health.js";
import { ToolBridge } from "./bridge.js";
import { Boxes, plainKeys } from "./box.js";
import { config, resolveDiscordToken } from "./config.js";
import { logTransitions } from "./connection-log.js";
import { Discord } from "./discord.js";
import { LLM } from "./llm.js";
import { OllamaLibrary } from "./ollama-library.js";
import { Credentials } from "./credentials.js";
import { CustomEndpoints } from "./custom-endpoints.js";
import { CompanyBrain } from "./company-brain.js";
import { Doc, findDoc } from "./doc.js";
import { Librarian } from "./librarian.js";
import { Orchestrator } from "./orchestrator.js";
import { StorageMaintenance } from "./storage-maintenance.js";
import { Scheduler } from "./scheduler.js";
import { SlackApps } from "./slack-apps.js";
import { DEFAULT_DECISION_MODEL, DEFAULT_MODEL, Store, TURN_ACTIVITY_TYPES } from "./store.js";
import { Subscriptions } from "./subscriptions.js";
import { SubscriptionUsage } from "./subscription-usage.js";
import { providerUsageData, providerUsageRecords } from "./provider-usage.js";
import { Voice } from "./voice.js";
import { GoogleConnector } from "./connectors/google.js";
import { KeyConnectors } from "./connectors/key-connectors.js";
import { EmailChannel } from "./email-channel.js";
import { MailDomains } from "./mail-domains.js";
import { KnowledgeSources } from "./knowledge.js";
import { Meet } from "./meet.js";
import { createWeb } from "./web.js";
import { Functions } from "./functions.js";
import { HarnessUpdates } from "./harness-updates.js";
import { Skills } from "./skills.js";
import { Payments } from "./payments.js";
import { ServerUpdates } from "./server-updates.js";

export function startCora(overrides = {}) {
  const cfg = { ...config, ...overrides };
  const serverUpdates = new ServerUpdates({ home: cfg.home });
  const manualRestart = serverUpdates.manualRestart();
  const store = new Store(cfg.home);
  if (cfg.useResidentSubscriptions !== undefined) store.updateSettings({ useResidentSubscriptions: cfg.useResidentSubscriptions });
  let web = null;
  let quotaAlerts = null;
  const activity = (entry) => {
    const record = { at: new Date().toISOString(), ...entry };
    if (TURN_ACTIVITY_TYPES.has(record.type)) return;
    if (record.agentId && !record.agentName) record.agentName = store.agent(record.agentId)?.name;
    store.appendActivity(record);
    web?.broadcast(record);
    if (record.type === "error") console.error(`! ${record.agentName ? `${record.agentName}: ` : ""}${record.text}`);
  };

  // A dedicated listening bot (CORA_DISCORD_LISTENER_TOKEN) is optional: without it cora listens through an agent's own bot.
  const listenerToken = cfg.discordToken ?? resolveDiscordToken();
  const discord = new Discord({ token: listenerToken, apiBase: cfg.discordApi, gatewayUrl: cfg.discordGateway });
  const telegram = new Telegram({ token: cfg.telegramToken, apiBase: cfg.telegramApi, pollTimeout: cfg.telegramPollTimeout, chats: store.value("telegramChats", []) });
  const slack = new Slack({ botToken: cfg.slackToken, appToken: cfg.slackAppToken, apiBase: cfg.slackApi });
  const bridge = new ToolBridge();
  let llm = null;
  const promoteCleanDefaults = (record) => {
    if (!llm || !record || record.status !== "ready") return;
    if (record.resident && !store.settings.useResidentSubscriptions) return;
    if (cfg.ownerMemory === true && !record.resident) return;
    if (llm.ollamaKey || llm.localOllama) return;
    const picks = llm.recommendedModelsFor(record.provider, record.service || "");
    if (!picks) return;
    const patch = {};
    const subId = record.resident ? "" : record.id;
    if (store.settings.defaultModel === DEFAULT_MODEL && !store.settings.defaultSubscriptionId) {
      patch.defaultModel = picks.defaultModel;
      patch.defaultSubscriptionId = subId;
    }
    if (store.settings.decisionModel === DEFAULT_DECISION_MODEL && !store.settings.decisionSubscriptionId) {
      patch.decisionModel = picks.decisionModel;
      patch.decisionSubscriptionId = subId;
    }
    if (Object.keys(patch).length) {
      store.updateSettings(patch);
      web?.broadcast({ type: "settings" });
    }
  };
  const subscriptions = new Subscriptions({ store, claudeBin: cfg.claudeBin, codexBin: cfg.codexBin, grokBin: cfg.grokBin, museBin: cfg.museBin, geminiBin: cfg.geminiBin, kimiBin: cfg.kimiBin, qwenBin: cfg.qwenBin, mistralBin: cfg.mistralBin, piBin: cfg.piBin, fetchImpl: cfg.kimiFetch || null, timezone: cfg.timezone, residentDirectories: cfg.residentDirectories, ownerScoped: cfg.ownerMemory === true, emit: (event) => web?.broadcast(event), onReady: promoteCleanDefaults, onCatalogUpdated: () => { llm?.forgetModels?.(); web?.broadcast({ type: "models" }); } });
  // What this machine can download, from the Ollama library: read at most once a day, never by the tests.
  const ollamaLibrary = overrides.ollamaLibrary || new OllamaLibrary({ base: cfg.ollamaLibraryUrl, file: join(cfg.home, "ollama-library.json"), live: !process.env.NODE_TEST_CONTEXT });
  ollamaLibrary.onChange = () => web?.broadcast({ type: "ollama-library" });
  llm = new LLM({
    ollamaUrl: cfg.ollamaUrl,
    ollamaKey: cfg.ollamaKey,
    orcaUrl: cfg.orcaUrl,
    orcaKey: cfg.orcaKey,
    hermesBin: cfg.hermesBin,
    hermesHome: cfg.hermesHome,
    hermesBaseUrl: cfg.hermesBaseUrl,
    hermesEnds: cfg.hermesEnds,
    deepseekBin: cfg.deepseekBin,
    deepseekKey: cfg.deepseekKey,
    mistralKey: cfg.mistralKey,
    deepseekHome: cfg.deepseekHome || join(cfg.home, "dsh-home"),
    martllmKey: cfg.martllmKey,
    claudeBin: cfg.claudeBin,
    codexBin: cfg.codexBin,
    grokBin: cfg.grokBin,
    museBin: cfg.museBin,
    geminiBin: cfg.geminiBin,
    kimiBin: cfg.kimiBin,
    qwenBin: cfg.qwenBin,
    mistralBin: cfg.mistralBin,
    piBin: cfg.piBin,
    grokHome: cfg.grokHome || join(cfg.home, "grok-home"),
    codexModelsFile: cfg.codexModelsFile,
    cliWorkDir: join(cfg.home, "cli-work"),
    bridge,
    subscriptions,
    library: ollamaLibrary,
    onLlmCall: (call) => store.recordLlmCall(call),
  });
  // A harness that is behind its provider lists fewer models: Cora keeps them current itself.
  const harnessUpdates = overrides.harnessUpdates || new HarnessUpdates({
    store,
    bins: { claude: cfg.claudeBin, codex: cfg.codexBin, grok: cfg.grokBin, gemini: cfg.geminiBin, muse: cfg.museBin, kimi: cfg.kimiBin, qwen: cfg.qwenBin, mistral: cfg.mistralBin, pi: cfg.piBin, hermes: cfg.hermesBin, deepseek: cfg.deepseekBin },
    busy: (provider) => llm.harnessBusy(provider) || subscriptions.store.subscriptions().some((record) => record.provider === provider && (subscriptions.logins.has(record.id) || subscriptions.busy.has(record.id))),
    interrupt: (provider) => llm.interruptHarness(provider),
    homes: { hermes: cfg.hermesHome },
    changed: async (provider) => {
      subscriptions.forgetCatalog(provider);
      llm.forgetModels();
      await llm.listModels({ fresh: true }).catch(() => {});
      web?.broadcast({ type: "models" });
    },
    emit: (event) => web?.broadcast(event),
  });
  llm.harnessVersion = subscriptions.harnessVersion = (provider) => harnessUpdates.version(provider);
  llm.harnessInstallation = subscriptions.harnessInstallation = (provider) => harnessUpdates.installation?.(provider);
  const credentials = new Credentials({ store, key: cfg.vaultKey || cfg.sessionKey || cfg.adminPassword });
  llm.credentials = credentials;
  const customEndpoints = new CustomEndpoints({ store, key: cfg.vaultKey || cfg.sessionKey || cfg.adminPassword, ...(cfg.customEndpointsFetch ? { fetchImpl: cfg.customEndpointsFetch } : {}) });
  llm.customEndpoints = customEndpoints;
  subscriptions.usage = new SubscriptionUsage({ store, subscriptions, providerRecords: () => providerUsageRecords(llm),
    read: overrides.subscriptionUsageReader || ((record, signal) => record.server ? providerUsageData(record, { llm, config: cfg }, signal) : subscriptions.usageData(record.id, signal)),
    emit: () => { web?.broadcast({ type: "subscription-usage" }); try { quotaAlerts?.check(); } catch (error) { activity({ type: "warning", text: `avvisi quote: ${error.message}` }); } } });
  // SSH into a desktop: the keys that already open this machine, plus the ones added in the panel.
  const sshKeys = () => {
    let host = [];
    try { host = plainKeys(readFileSync(cfg.sshAuthorizedKeys, "utf8")); } catch {}
    return [...new Set([...host, ...store.settings.sshKeys])];
  };
  const mailboxFor = (agent) => store.value(`agentMailbox:${agent.id}`, null);
  const boxes = new Boxes({ desktopCacheDir: join(cfg.home, "desktop-cache-policy"), docker: cfg.docker, image: cfg.boxImage, cameraMode: cfg.boxCamera, videoDevices: cfg.boxVideoDevices, timezone: cfg.timezone, access: (agent) => agent.id.startsWith("meet_") ? {} : ({ sshPort: store.sshPort(agent.id), keys: sshKeys() }), sealed: (id) => Boolean(store.agent(id)?.sealed),
    gitAttribution: { enabled: cfg.gitAttribution, email: cfg.gitCoauthorEmail },
    mailbox: { endpoint: cfg.mailEndpoint, domain: cfg.mailDomain, namespace: cfg.mailNamespace, token: cfg.mailRegistrationToken, identity: mailboxFor,
      changed: (agent, state) => {
        const previous = mailboxFor(agent);
        const mailbox = { ...previous, ...state };
        store.setValue(`agentMailbox:${agent.id}`, mailbox);
        if (state.status === "blocked") activity({ type: "error", agentId: agent.id, text: state.error });
        if (previous?.email !== mailbox.email || previous?.status !== mailbox.status) web?.broadcast({ type: "mailbox", agentId: agent.id, mailbox });
      },
    },
  });
  const live = (event) => web?.broadcast(event);
  const traces = new Traces({ store, emit: live, exporter: OtlpExporter.fromEnv({ agentName: (id) => store.agent(id)?.name || "", log: activity }) });
  const push = new Push({ store, secret: cfg.vapidKey, subject: cfg.publicUrl, log: activity, apns: cfg.apns || null, fcm: cfg.fcm || null });
  const tokenFor = cfg.botTokenFor || ((name) => process.env[name] || process.env[name.replace(/^CORA_/, "CORO_")] || "");
  const bots = new AgentBots({ store, apiBase: cfg.discordApi, gatewayUrl: cfg.discordGateway, tokenFor, log: activity });
  const tgBots = new TelegramBots({ store, apiBase: cfg.telegramApi, pollTimeout: cfg.telegramPollTimeout, tokenFor, log: activity });
  const storeSecret = cfg.storeSecret || ((name, value) => hushStore(name, value, { bin: cfg.hushBin }));
  const mailDomains = new MailDomains({ store, boxes, endpoint: cfg.mailEndpoint, namespace: cfg.mailNamespace, token: cfg.mailRegistrationToken, defaultDomain: cfg.mailDomain, resendApi: cfg.resendApi, storeSecret, tokenFor });
  const slackApps = new SlackApps({ store, apiBase: cfg.slackApi, refreshToken: cfg.slackConfigToken || tokenFor("CORA_SLACK_CONFIG_TOKEN"), storeSecret, log: activity });
  const skBots = new SlackBots({ store, apiBase: cfg.slackApi, tokenFor, log: activity, apps: slackApps });
  const channels = new Channels({ store, discord, bots, telegram, tgBots, slack, skBots });
  const pickListener = () => {
    if (listenerToken) return;
    const listener = bots.listener();
    if (listener?.token === discord.token || (!listener && !discord.token)) return;
    discord.useToken(listener?.token || "");
    activity({ type: "discord", text: listener ? `ascolto Discord con il bot di ${store.agent(listener.agentId)?.name}` : "nessun bot di agente con Message Content: Discord non è ascoltato" });
    if (listener && channels.on("discord")) discord.start();
  };
  bots.onChange = pickListener;
  const doc = new Doc({
    root: findDoc(cfg.docDir),
    key: cfg.typesafeKey,
    usageLog: join(cfg.home, "doc-usage.jsonl"),
    rulesFile: join(cfg.home, "doc-rules.json"),
    store,
    customEndpoints,
    sealKey: cfg.vaultKey || cfg.sessionKey || cfg.adminPassword,
    envBackend: { url: cfg.docJevUrl, model: cfg.docJevModel, apiKey: cfg.docJevApiKey, authHeader: cfg.docJevAuthHeader },
  });
  const voice = new Voice({ key: cfg.sonioxKey, api: cfg.sonioxApi, ttsUrl: cfg.sonioxTtsUrl, ffmpeg: cfg.ffmpeg });
  // The company brain lives in Postgres (pgvector); without its URL the agents simply have no brain to read.
  const companyBrain = new CompanyBrain({ url: cfg.brainDatabaseUrl, embed: (model, texts) => llm.embed(model, texts, cfg.brainEmbedUrl), embedModel: () => store.settings.brainEmbedModel, log: activity, assertWritable: () => store.assertContentWriteAllowed() });
  const knowledge = new KnowledgeSources({ store, internal: companyBrain, storeSecret, tokenFor, allowLocal: cfg.knowledgeAllowLocal === true, ownerMemory: cfg.ownerMemory === true });
  store.tasks.setKnowledge(knowledge);
  store.tasks.setLogger(activity);
  store.plans.canShare = (firstId, secondId) => {
    if (firstId === secondId) return true;
    const first = store.agent(firstId), second = store.agent(secondId);
    if (!first || !second || knowledge.isSealed(first) || knowledge.isSealed(second)) return false;
    if (!knowledge.ownerMemory) return true;
    const owners = knowledge.proprietorIds(first);
    const otherOwners = knowledge.proprietorIds(second);
    return owners.length > 0 && owners.length === otherOwners.length && owners.every((id) => otherOwners.includes(id));
  };
  knowledge.onSealChanged = async (agent) => {
    const desktop = await boxes.inspect(agent.id);
    if (desktop.exists || agent.tools) await boxes.upgrade(agent);
  };
  const modelHealth = new ModelHealth();
  const deciderHealth = new DeciderHealth({ store, modelHealth, emit: live });
  const brain = new Brain({ store, llm, boxes, channels, timezone: cfg.timezone, log: activity, ownerInstructionsPath: cfg.ownerInstructions, traces, push, doc, companyBrain,
    knowledge,
    gitAttribution: { enabled: cfg.gitAttribution, email: cfg.gitCoauthorEmail },
    mailboxFor,
    modelHealth,
    deciderHealth,
  });
  const skills = new Skills({ store, boxes, home: cfg.home, githubApi: cfg.githubApi, githubRaw: cfg.githubRaw, skillsApi: cfg.skillsApi, auditApi: cfg.skillsAuditApi, githubToken: cfg.skillsGithubToken, log: activity });
  brain.skills = skills;
  const filesDir = join(cfg.home, "files");
  const orchestrator = new Orchestrator({ store, discord, brain, log: activity, bots, channels, telegram, tgBots, slack, skBots, emit: live, filesDir, notifier: push, watching: () => web?.watching(), voice });
  knowledge.agentChannels = (agent) => brain.channelIdsFor(agent);
  channels.sealedChannel = (channelId, parentId) => knowledge.sealedChannel(channelId, parentId);
  knowledge.channelParent = (channelId) => channels.info(channelId)?.parentId || null;
  quotaAlerts = new QuotaAlerts({ store, subscriptions, timezone: cfg.timezone, notify: (notice) => (push.enabled ? push.notify(notice) : Promise.resolve()),
    ownerOf: (record) => (knowledge.ownerMemory ? record.connectedBy?.id || "unavailable" : "") });
  if (knowledge.ownerMemory) {
    push.ownerForAgent = (agent) => knowledge.ownerId(agent);
    orchestrator.memoryOwner = (agent) => knowledge.ownerId(agent);
  }
  knowledge.isBusy = (agent) => brain.sleeping.has(agent.id) || [...orchestrator.states.values()].some((state) => state.working?.has(agent.id)) || [...brain.activeTurns.values()].some((workers) => workers.has(agent.id));
  // DMs to an agent's own bot reach the orchestrator, where that one agent answers.
  bots.onDirect = (agentId, raw) => orchestrator.onDirectMessage(agentId, raw).catch((error) => activity({ type: "error", agentId, text: `dm: ${error.message}` }));
  // Every agent bot that may read content also listens: a private channel is heard if one of them is in it.
  bots.onInteraction = (interaction, client) => orchestrator.onInteraction(interaction, client).catch((error) => activity({ type: "error", channelId: interaction.channel_id, text: `pulsante: ${error.message}` }));
  bots.onGuild = (raw, agentId) => orchestrator.onMessage(raw, agentId).catch((error) => activity({ type: "error", channelId: raw.channel_id, text: error.message }));
  // Every agent's Slack app listens: a channel is heard as long as one of them is in it.
  skBots.onGuild = (event, agentId) => orchestrator.onSlackMessage(event, agentId).catch((error) => activity({ type: "error", agentId, text: `slack: ${error.message}` }));
  skBots.onDirect = (agentId, event) => orchestrator.onSlackDirect(agentId, event).catch((error) => activity({ type: "error", agentId, text: `slack dm: ${error.message}` }));
  skBots.onInteractive = (agentId, payload) => orchestrator.onSlackChoice(payload, agentId).catch((error) => activity({ type: "error", agentId, text: `pulsante Slack: ${error.message}` }));
  brain.ask = (agent, request, where) => orchestrator.askOwner(agent, request, where);
  // Threads opened and written in through Cora, never through another bot.
  brain.openThread = (agent, currentId, options) => orchestrator.openThread(agent, currentId, options);
  brain.canHandoffThread = (options) => orchestrator.canHandoffThread(options);
  brain.handoffThread = (options) => orchestrator.handoffThread(options);
  brain.threadFor = (agent, threadId) => orchestrator.threadFor(agent, threadId);
  brain.readChannel = (agent, target, options) => orchestrator.readChannel(agent, target, options);
  brain.conversationAgents = (channelId) => orchestrator.conversationAgents(channelId);
  // A private word to the owner from Cora: where a secret's link goes when they ask an agent for it.
  brain.messageOwner = (text) => orchestrator.messageOwner(text);
  brain.messagePersonFor = (agent, text) => orchestrator.messagePerson(text, knowledge.contactFor(knowledge.ownerId(agent)));
  // Where the owner reviews the brain: the address people reach this Cora on.
  const instanceUrl = cfg.publicHost ? `https://${cfg.publicHost}` : cfg.cloudUrl && cfg.cloudSpace ? `https://${cfg.cloudSpace}.${new URL(cfg.cloudUrl).host}` : "";
  orchestrator.instanceUrl = instanceUrl;
  const googleConnector = new GoogleConnector({ store, enabled: cfg.googleConnectorEnabled !== false, access: cfg.googleConnectorAccess, broker: cfg.googleConnectorBroker || (cfg.cloudUrl && cfg.cloudSpace ? "https://connect.fluxkit.dev" : ""), space: cfg.cloudSpace, storeSecret, tokenFor, ...(cfg.gmailApi ? { api: cfg.gmailApi } : {}) });
  const email = new EmailChannel({ store, boxes, channels, orchestrator, instanceUrl, key: cfg.sessionKey || cfg.adminPassword, log: activity, googleConnector, mailDomains });
  brain.email = email;
  orchestrator.email = email;
  // The agents' pictures are served from here, so Slack and Discord fetch them from this address.
  store.setAvatarBase(instanceUrl);
  // What the agents make on their desktops, versioned and reviewed on this server.
  // Shares answer on <label>--<space>.<cloud domain>, routed by the cloud: to a space on its own address too,
  // with the share's host in a pass the cloud signs.
  const shareSuffix = cfg.cloudUrl && cfg.cloudSpace ? `--${cfg.cloudSpace}.${new URL(cfg.cloudUrl).host}` : "";
  // A space that runs on this computer alone (the Mac app): links answer on <label>.cora.local here, their files sit in the Finder.
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(String(cfg.host || "").toLowerCase());
  let localSharesTimer = null;
  const localShares = !shareSuffix && !cfg.publicHost && loopback && cfg.localShares
    ? { get port() { return web?.server?.address()?.port || cfg.port; }, dir: cfg.localShareDir, names: new LocalNames({ domain: cfg.localShareDomain, port: cfg.port, log: activity }) }
    : null;
  const artifacts = new Artifacts({
    store, home: cfg.home, boxes, companyBrain, knowledge, log: activity, instanceUrl, shareSuffix, localShares,
    push: { notify: (notice) => (push.enabled ? push.notify(notice) : Promise.resolve()) },
    notice: (channelId, text) => orchestrator.notice(channelId, text),
  });
  brain.artifacts = artifacts;
  // The pages beside the panel in the person's Cora app, which an agent may drive on the owner's word.
  // On a space of this computer alone, the app runs here too: an agent's desktop ports open on this loopback.
  const onThisComputer = !cfg.publicHost && ["127.0.0.1", "localhost", "::1"].includes(String(cfg.host || "").toLowerCase());
  const appPages = new AppPages({ log: activity, local: onThisComputer, boxPorts: new BoxPorts({ boxes, log: activity }) });
  brain.appPages = appPages;
  if (localShares) {
    artifacts.syncLocalShares({ now: true });
    // Links that expire, folders that go: checked once a minute.
    localSharesTimer = setInterval(() => artifacts.syncLocalShares(), 60000);
    localSharesTimer.unref();
  }
  const meet = new Meet({ store, boxes, googleConnector, voice, artifacts, log: activity, instanceUrl, timezone: cfg.timezone,
    notice: (channelId, text) => orchestrator.notice(channelId, text),
    // A meeting is written down in a thread of its own too, beside the conversation that sent the agent.
    thread: async ({ agent, origin, callName, startedAt, endedAt, lines }) => {
      const channelId = await orchestrator.callTranscript({ agent, origin, callName, startedAt });
      if (channelId) await orchestrator.writeTranscript(channelId, lines, { ended: true, startedAt, endedAt });
      return channelId;
    } });
  brain.meet = meet;
  // Secrets by name: encrypted here, put into an agent's hush, never shown back.
  const vault = new Vault({
    store, key: cfg.vaultKey || cfg.sessionKey, boxes, log: activity, instanceUrl, access: artifacts, shareSuffix,
    push: { notify: (notice) => (push.enabled ? push.notify(notice) : Promise.resolve()) },
    notice: (channelId, text) => orchestrator.notice(channelId, text),
  });
  vault.knowledge = knowledge;
  // Functions: a site folder with a function.json runs its program in a sealed container of its own, on its links.
  const functions = new Functions({ docker: cfg.docker, home: cfg.home, store, artifacts, vault, log: activity });
  artifacts.onPublished = (folderId, commitId) => functions.published(folderId, commitId);
  artifacts.onDeleted = (folderId) => functions.deleted(folderId);
  // Functions Docker kept running while Cora was away are taken back; the other published ones start.
  functions.boot().catch((error) => activity({ type: "warning", text: `funzioni: ${error.message}` }));
  brain.functions = functions;
  googleConnector.knowledge = knowledge;
  googleConnector.log = activity;
  // Connectors that take a key or an app: the value is checked with the service and kept in the vault.
  const keyConnectors = new KeyConnectors({ store, vault, google: googleConnector, log: activity, broker: cfg.connectorBroker || (cfg.cloudUrl && cfg.cloudSpace ? cfg.cloudUrl : ""), space: cfg.cloudSpace, ...(cfg.graphApi ? { graphApi: cfg.graphApi } : {}) });
  brain.connectors = keyConnectors;
  brain.vault = vault;
  // Live voice calls in Discord voice channels: Fish Audio's key from the environment, or the vault's when it keeps one.
  const fish = new FishLive({ key: cfg.fishKey });
  const fishFromVault = () => {
    if (cfg.fishKey) return;
    const secret = ["FISH_AUDIO_CORA", "FISH_AUDIO_API_KEY"].map((name) => store.vaultSecret(name)).find(Boolean);
    try { fish.setKey(secret ? vault.value(secret) : ""); } catch { fish.setKey(""); }
  };
  fishFromVault();
  const localVoice = new LocalVoice({
    store,
    sealKey: cfg.vaultKey || cfg.sessionKey || cfg.adminPassword,
    envUrl: cfg.localVoiceUrl,
    envKey: cfg.localVoiceKey,
    vaultKeyFor: () => {
      const secret = ["CORA_LOCAL_VOICE_API_KEY", "LOCAL_VOICE_API_KEY"].map((name) => store.vaultSecret(name)).find(Boolean);
      try { return secret ? vault.value(secret).toString("utf8").trim() : ""; } catch { return ""; }
    },
  });
  // Notifications to the iOS app: the APNs key, its id and the team from the environment, or from the vault (CORA_APNS_KEY_P8, CORA_APNS_KEY_ID, CORA_APNS_TEAM_ID).
  let apnsLoaded = "";
  push.loadApns = () => {
    if (cfg.apns) return;
    const read = (name, fallback) => {
      if (fallback) return fallback;
      const secret = store.vaultSecret(name);
      try { return secret ? vault.value(secret).toString("utf8").trim() : ""; } catch { return ""; }
    };
    const key = read("CORA_APNS_KEY_P8", cfg.apnsKey), keyId = read("CORA_APNS_KEY_ID", cfg.apnsKeyId), teamId = read("CORA_APNS_TEAM_ID", cfg.apnsTeamId);
    const signature = key && keyId && teamId ? `${keyId}.${teamId}.${key.length}` : "";
    if (signature === apnsLoaded) return;
    apnsLoaded = signature;
    push.apns?.close?.();
    push.apns = null;
    if (!signature) return;
    try { push.apns = new Apns({ key, keyId, teamId, topic: cfg.apnsTopic }); activity({ type: "settings", text: `notifiche iOS attive (APNs ${keyId})` }); }
    catch (error) { activity({ type: "error", text: `notifiche iOS: chiave APNs non valida (${error.message})` }); }
  };
  push.loadApns();
  // Notifications to the Android app: the Firebase service account JSON from the environment or vault (CORA_FCM_SERVICE_ACCOUNT).
  let fcmLoaded = "";
  push.loadFcm = () => {
    if (cfg.fcm) return;
    let raw = cfg.fcmServiceAccount || "";
    if (!raw) {
      const secret = store.vaultSecret("CORA_FCM_SERVICE_ACCOUNT");
      try { raw = secret ? vault.value(secret).toString("utf8").trim() : ""; } catch { raw = ""; }
    }
    const signature = raw ? createHash("sha256").update(raw).digest("hex") : "";
    if (signature === fcmLoaded) return;
    fcmLoaded = signature;
    push.fcm?.close?.();
    push.fcm = null;
    if (!signature) return;
    try { push.fcm = new Fcm({ serviceAccount: raw }); activity({ type: "settings", text: `notifiche Android attive (FCM ${push.fcm.projectId})` }); }
    catch (error) { activity({ type: "error", text: `notifiche Android: chiave FCM non valida (${error.message})` }); }
  };
  push.loadFcm();
  const voiceCalls = new VoiceCalls({
    store, bots, llm, fish, voice, localVoice, log: activity, emit: live, language: (agent) => agent.voiceLanguage || store.settings.language || "it",
    // In a call the agent knows what it knows in writing, and every call is written down in a thread of its own.
    context: (agent, options) => brain.callContext(agent, options),
    transcript: {
      open: (options) => orchestrator.callTranscript(options),
      write: (channelId, lines, options) => orchestrator.writeTranscript(channelId, lines, options),
      // The thread an agent was called from reads the call as it goes, without it being posted there.
      mirror: (channelIds, lines, options) => orchestrator.mirrorCall(channelIds, lines, options),
    },
    // The thread the agent was called from is in its voice prompt: the call continues what was written there.
    origin: (agent, channelId, options) => brain.callOrigin(agent, channelId, options),
  });
  voiceCalls.refreshKey = fishFromVault;
  orchestrator.callVoice = voiceCalls;
  brain.voiceCalls = voiceCalls;
  voiceCalls.dispatch = (work) => orchestrator.fromCall(work);
  meet.voiceCalls = voiceCalls;
  brain.allowedGuild = (guildId) => orchestrator.allowedGuild(guildId);
  // Each agent's own GitHub App: made from the panel, its hour-long tokens written on the agent's desktop.
  const github = new GithubApps({
    store, boxes, apiBase: cfg.githubApi, webBase: cfg.githubWeb, keyFor: tokenFor, storeSecret, sessionKey: cfg.sessionKey, instanceUrl, log: activity,
  });
  brain.github = github;
  const librarian = new Librarian({
    brain: companyBrain, store, llm, log: activity, traces, timezone: cfg.timezone, knowledge, modelHealth,
    channelLabel: (id) => brain.channelLabel(id),
    notify: (notice) => (push.enabled ? push.notify(notice) : Promise.resolve()),
    messageOwner: (text, ownerId) => ownerId ? orchestrator.messagePerson(text, knowledge.contactFor(ownerId)) : orchestrator.messageOwner(text),
    reviewUrl: () => (instanceUrl ? `${instanceUrl}/#/brain/revisione` : ""),
  });
  const storage = new StorageMaintenance({ store, home: cfg.home, timezone: cfg.timezone, docker: cfg.docker, boxes, brainEnabled: () => companyBrain.enabled, log: activity });
  const scheduler = new Scheduler({ storage, store, orchestrator, brain, librarian, companyBrain: knowledge.ownerMemory ? { enabled: companyBrain.enabled, exportAll: () => knowledge.exportAll() } : companyBrain, artifacts, backups: join(cfg.home, "backups"), timezone: cfg.timezone, tickMs: cfg.schedulerTickMs, log: activity });
  companyBrain.onNote = () => librarian.requestRun({ reason: "memoria" });
  // Cora's own app on Slack keeps its name and wears Cora's mark, served by this instance.
  const syncMainSlackApp = (options) => slackApps.sync({ key: "main", botToken: slack.botToken, name: "Cora", iconUrl: instanceUrl ? `${instanceUrl}/assets/icon-512.png` : "" }, options);
  const agentTransfer = new AgentTransfer({ store, knowledge, companyBrain, vault, keyConnectors, activity, timezone: cfg.timezone, allowLocal: cfg.agentImportAllowLocal === true });
  const payments = new Payments({
    store,
    key: cfg.vaultKey || cfg.sessionKey || cfg.adminPassword,
    mailDomains,
    skills,
    instanceUrl,
    ...(cfg.stripeApi ? { stripeApi: cfg.stripeApi } : {}),
    ...(cfg.paymentsFetch ? { fetchImpl: cfg.paymentsFetch } : {}),
    ...(cfg.paymentsEmailSender ? { emailSender: cfg.paymentsEmailSender } : {}),
    log: activity,
  });
  brain.payments = payments;
  web = createWeb({ storage, config: { ...cfg, filesDir }, store, subscriptions, discord, telegram, slack, channels, boxes, llm, orchestrator, brain, deciderHealth, bots, tgBots, skBots, activity, storeSecret, traces, push, voice, localVoice, companyBrain, librarian, slackApps, syncMainSlackApp, artifacts, vault, functions, credentials, customEndpoints, github, mailDomains, email, googleConnector, keyConnectors, knowledge, agentTransfer, voiceCalls, harnessUpdates, serverUpdates, skills, meet, appPages, payments });

  discord.on("message", (message) => {
    // An agent already receives guild messages on its own gateway.
    if (!listenerToken) return;
    orchestrator.onMessage(message).catch((error) => activity({ type: "error", channelId: message.channel_id, text: error.message }));
  });
  discord.on("interaction", (interaction) => {
    orchestrator.onInteraction(interaction).catch((error) => activity({ type: "error", channelId: interaction.channel_id, text: `pulsante: ${error.message}` }));
  });
  discord.on("status", (status) => web.broadcast({ type: "discord", state: status.state, error: status.error }));
  logTransitions(discord, activity, { type: "discord", label: "Discord" });
  discord.on("warning", (text) => activity({ type: "warning", text }));
  // Long tasks a restart cut short start again once: when Discord is up, or after a while if Cora lives elsewhere.
  let resumed = false;
  let stopping = false;
  let catchUpTimer = null;
  const resume = () => {
    if (stopping || resumed) return;
    resumed = true;
    const ids = orchestrator.resumeInterrupted({ manualRestart });
    if (ids.length) activity({ type: "settings", text: `riprendo ${ids.length} lavori interrotti dal riavvio` });
  };
  let resumeFallback = null;
  // Give the gateway a moment to deliver the servers' channels, then answer what was missed.
  const catchUpSoon = () => {
    if (stopping) return;
    clearTimeout(catchUpTimer);
    catchUpTimer = setTimeout(() => {
      if (stopping) return;
      orchestrator.catchUp().catch((error) => activity({ type: "error", text: `recupero messaggi: ${error.message}` }));
      resume();
    }, 3000);
  };
  // An agent's bot or app that had to start a new session missed what was written meanwhile.
  bots.onReconnect = catchUpSoon;
  skBots.onReconnect = catchUpSoon;
  discord.on("ready", () => {
    if (stopping) return;
    activity({ type: "discord", text: `connesso come ${discord.user?.username}` });
    catchUpSoon();
  });
  slack.on("message", (event) => {
    orchestrator.onSlackMessage(event).catch((error) => activity({ type: "error", text: `slack: ${error.message}` }));
  });
  slack.on("interactive", (payload) => {
    orchestrator.onSlackChoice(payload).catch((error) => activity({ type: "error", text: `pulsante Slack: ${error.message}` }));
  });
  slack.on("status", (status) => web.broadcast({ type: "slack", state: status.state, error: status.error }));
  logTransitions(slack, activity, { type: "slack", label: "Slack" });
  const publishSlackChannels = () => {
    if (stopping) return;
    channels.adoptSlackChannels();
    web.broadcast({ type: "slack-channels" });
  };
  slack.on("channels", publishSlackChannels);
  skBots.onChannels = publishSlackChannels;
  slack.on("ready", () => {
    if (stopping) return;
    activity({ type: "slack", text: `connessa come @${slack.user?.name} su ${slack.team?.name || "Slack"}` });
    if (slack.team?.id && slack.team.id !== store.settings.slackTeamId) store.updateSettings({ slackTeamId: slack.team.id });
    slack.listChannels().catch(() => {});
    syncMainSlackApp().catch(() => {});
    catchUpSoon();
  });
  telegram.on("message", (message) => {
    orchestrator.onTelegramMessage(message).catch((error) => activity({ type: "error", text: `telegram: ${error.message}` }));
  });
  telegram.on("callback", (query) => {
    orchestrator.onTelegramChoice(query).catch((error) => activity({ type: "error", text: `pulsante Telegram: ${error.message}` }));
  });
  telegram.on("status", (status) => web.broadcast({ type: "telegram", state: status.state, error: status.error }));
  telegram.on("ready", () => activity({ type: "telegram", text: `connesso come @${telegram.user?.username}` }));
  telegram.on("chat", () => {
    store.setValue("telegramChats", [...telegram.chats.values()]);
    web.broadcast({ type: "telegram-chats" });
  });
  // Agents' own bots listen as well: their private chats, and groups the main bot is not in.
  tgBots.onMessage = (agentId, message) => {
    orchestrator.onTelegramMessage(message, agentId).catch((error) => activity({ type: "error", agentId, text: `telegram: ${error.message}` }));
  };
  tgBots.onCallback = (agentId, query) => {
    orchestrator.onTelegramChoice(query, agentId).catch((error) => activity({ type: "error", agentId, text: `pulsante Telegram: ${error.message}` }));
  };
  tgBots.onChat = (info) => {
    if (info.type === "private" || JSON.stringify(telegram.chats.get(info.id)) === JSON.stringify(info)) return;
    telegram.chats.set(info.id, info);
    store.setValue("telegramChats", [...telegram.chats.values()]);
    web.broadcast({ type: "telegram-chats" });
  };
  discord.on("guild", (guild) => {
    if (!store.settings.ownerIds.length && store.settings.guildIds.includes(guild.id) && guild.ownerId) {
      store.updateSettings({ ownerIds: [guild.ownerId] });
      activity({ type: "settings", text: `proprietario impostato: owner di ${guild.name}` });
    }
  });

  const ready = Promise.all([bridge.start(), (store.settings.useResidentSubscriptions ? subscriptions.discoverResidents() : Promise.resolve()).then(() => subscriptions.consolidate()).then(() => {
    for (const record of store.subscriptions()) {
      if (record.status === "ready") promoteCleanDefaults(record);
    }
  })]).then(() => new Promise((resolve) => web.server.listen(cfg.port, cfg.host, resolve)));
  let activationTimer = null;
  let updateActivityTimer = null;
  const activate = () => {
    if (stopping) return;
    if (serverUpdates.probation()) {
      activationTimer = setTimeout(activate, 250);
      return;
    }
    try { serverUpdates.refreshRunner(); }
    catch (error) { activity({ type: "error", text: `aggiornamento dell’updater: ${error.message}` }); }
    const reportUpdate = () => serverUpdates.recordResult(store, activity);
    reportUpdate();
    updateActivityTimer = setInterval(reportUpdate, 5000).unref();
    resumeFallback = setTimeout(resume, 20000);
    github.start();
    if (overrides.subscriptionUsageIntervalMs !== 0) subscriptions.usage.start(overrides.subscriptionUsageIntervalMs);
    console.log(`> cora on http://${cfg.host}:${web.server.address().port}`);
    if (!cfg.adminPassword) console.error("! CORA_ADMIN_PASSWORD is not set: the panel refuses every login");
    channels.apply();
    if (companyBrain.enabled) (knowledge.ownerMemory ? Promise.all(knowledge.ownerIds().map((id) => knowledge.ownerBrain(id).notes())).then((sets) => sets.flat()) : companyBrain.notes()).then((notes) => {
      if (!stopping && notes.length) librarian.requestRun({ reason: "memorie in attesa" });
    }).catch(() => { if (!stopping) activity({ type: "error", text: "bibliotecario: il brain non risponde" }); });
    slackCatalogTimer = setInterval(() => {
      if (stopping || !channels.on("slack")) return;
      channels.refreshSlackCatalog().catch(() => {});
    }, 60000);
    botTimer = setInterval(() => {
      orchestrator.checkEngagements().catch((error) => activity({ type: "error", text: `ascolto: ${error.message}` }));
      bots.sync();
      tgBots.sync();
      skBots.sync();
      pickListener();
      if (cfg.mailDomain && cfg.mailRegistrationToken) {
        for (const agent of store.agents()) if (agent.enabled && agent.tools && mailboxFor(agent)?.status !== "ready") boxes.ensure(agent).catch((error) => activity({ type: "error", agentId: agent.id, text: `desktop: ${error.message}` }));
      }
    }, 60000);
    scheduler.start();
    // Never under the test runner: a check there would upgrade the developer's own CLIs.
    if (cfg.harnessAutoUpdate !== false && !process.env.NODE_TEST_CONTEXT) harnessUpdates.start();
    meet.resume();
    meet.startCalendar();
    email.start();
    googleConnector.start();
    if (cfg.startBoxes !== false) {
      for (const agent of store.agents()) {
        if (agent.enabled && agent.tools) boxes.ensure(agent, { upgrade: true }).catch((error) => activity({ type: "error", agentId: agent.id, text: `desktop: ${error.message}` }));
        else boxes.inspect(agent.id).then((state) => (state?.running ? boxes.stop(agent.id) : null)).catch((error) => activity({ type: "error", agentId: agent.id, text: `desktop: ${error.message}` }));
      }
    }
  };
  ready.then(activate);

  let botTimer = null;
  let slackCatalogTimer = null;
  const stop = async () => {
    stopping = true;
    localShares?.names.close();
    clearInterval(localSharesTimer);
    functions.close();
    clearTimeout(catchUpTimer);
    clearTimeout(activationTimer);
    clearInterval(updateActivityTimer);
    clearTimeout(resumeFallback);
    clearInterval(botTimer);
    clearInterval(slackCatalogTimer);
    meet.stop();
    meet.stopCalendar();
    scheduler.stop();
    await storage.pending;
    await storage.desktopCache.queue;
    harnessUpdates.stop();
    github.stop();
    await email.stop();
    await googleConnector.stop();
    await librarian.stop();
    await subscriptions.usage.close();
    await subscriptions.close();
    voiceCalls.stop();
    discord.stop();
    bots.stop();
    telegram.stop();
    tgBots.stop();
    slack.stop();
    skBots.stop();
    await web.stopInvitations();
    const closed = new Promise((resolve) => web.server.close(resolve));
    web.server.closeAllConnections?.();
    await closed;
    await bridge.stop();
    await traces.exporter?.shutdown();
    await companyBrain.close();
    push.apns?.close?.();
    push.fcm?.close?.();
    store.close();
  };
  return { ready, stop, store, modelHealth, appPages, agentTransfer, subscriptions, discord, telegram, slack, channels, orchestrator, scheduler, brain, boxes, llm, bridge, bots, tgBots, skBots, traces, push, voice, companyBrain, librarian, artifacts, vault, functions, github, mailDomains, email, googleConnector, keyConnectors, knowledge, harnessUpdates, skills, meet, server: web.server };
}

const isMain = (() => {
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
})();

if (isMain) {
  const app = startCora();
  const shutdown = () => app.stop().finally(() => process.exit(0));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
