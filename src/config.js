import { existsSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { CORA_GIT_COAUTHOR_EMAIL } from "./git-attribution.js";

const env = process.env;

/** CORA_<NAME>, or the name it had before the rename (CORO_<NAME>). */
const setting = (name) => env[`CORA_${name}`] ?? env[`CORO_${name}`];

function firstExisting(paths) {
  return paths.find((path) => existsSync(path)) || paths[paths.length - 1];
}

export const config = {
  home: setting("HOME") || join(homedir(), ".cora"),
  host: setting("LISTEN_HOST") || "127.0.0.1",
  desktopBuild: Boolean(setting("APP_BUILD")),
  port: Number(env.PORT || setting("PORT") || 4370),
  adminPassword: setting("ADMIN_PASSWORD") || "",
  sessionKey: setting("SESSION_KEY") || "",
  // The vault's own key when set (hush CORA_VAULT_KEY); otherwise one derived from the session key.
  vaultKey: setting("VAULT_KEY") || "",
  discordApi: setting("DISCORD_API") || "https://discord.com/api/v10",
  discordGateway: setting("DISCORD_GATEWAY") || "",
  telegramToken: env.TELEGRAM_BOT_TOKEN || "",
  telegramApi: setting("TELEGRAM_API") || "https://api.telegram.org",
  slackToken: env.SLACK_BOT_TOKEN || "",
  slackAppToken: env.SLACK_APP_TOKEN || "",
  // Slack's app configuration refresh token: the apps' name, description and icon follow the panel.
  slackConfigToken: env.SLACK_CONFIG_TOKEN || "",
  slackApi: setting("SLACK_API") || "https://slack.com/api",
  docker: setting("DOCKER") || firstExisting(["/usr/local/bin/docker", "/usr/bin/docker", "docker"]),
  boxImage: setting("BOX_IMAGE") || "cora-box:latest",
  boxCamera: setting("BOX_CAMERA") || "auto",
  boxVideoDevices: setting("BOX_VIDEO_DEVICES") || "",
  gitAttribution: setting("GIT_ATTRIBUTION") !== "0",
  gitCoauthorEmail: setting("GIT_COAUTHOR_EMAIL") || CORA_GIT_COAUTHOR_EMAIL,
  googleConnectorEnabled: setting("GOOGLE_CONNECTOR_ENABLED") === "1",
  googleConnectorAccess: setting("GOOGLE_CONNECTOR_ACCESS") || "send",
  mailEndpoint: (setting("MAIL_ENDPOINT") || "https://ambox.dev").replace(/\/$/, ""),
  mailDomain: setting("MAIL_DOMAIN") || "",
  mailNamespace: setting("MAIL_NAMESPACE") || "",
  mailRegistrationToken: setting("MAIL_REGISTRATION_TOKEN") || "",
  resendApi: (setting("RESEND_API") || "https://api.resend.com").replace(/\/$/, ""),
  ollamaUrl: (env.OLLAMA_URL || "https://ollama.com").replace(/\/$/, ""),
  ollamaKey: env.OLLAMA_API_KEY || "",
  // Where the list of models to download for this machine comes from: the Ollama library ("" keeps the list picked by hand).
  ollamaLibraryUrl: (setting("OLLAMA_LIBRARY_URL") ?? "https://ollama.com").replace(/\/$/, ""),
  orcaUrl: (setting("ORCAROUTER_URL") || "https://api.orcarouter.ai/v1").replace(/\/$/, ""),
  orcaKey: env.ORCAROUTER_API_KEY || "",
  // The company brain: Postgres with pgvector (hush CORA_BRAIN_DATABASE_URL), embeddings from this machine's Ollama.
  brainDatabaseUrl: env.BRAIN_DATABASE_URL || "",
  ownerMemory: setting("OWNER_MEMORY") === "1",
  brainEmbedUrl: (setting("BRAIN_EMBED_URL") || "http://127.0.0.1:11434").replace(/\/$/, ""),
  // DeepSeek Harness (dsh) on the instance's own DeepSeek key, in a DSH_HOME of Cora's.
  deepseekKey: env.DEEPSEEK_API_KEY || "",
  deepseekBin: setting("DSH_BIN") || "dsh",
  deepseekHome: setting("DSH_HOME") || "",
  deepseekApi: (setting("DEEPSEEK_API") || "https://api.deepseek.com").replace(/\/$/, ""),
  // MartLLM, a model marketplace Hermes can run on: the space key (hush CORA_MARTLLM_API_KEY).
  martllmKey: env.MARTLLM_API_KEY || "",
  // The space's Mistral API key (hush CORA_MISTRAL_API_KEY): Hermes runs Mistral's models on it.
  mistralKey: env.MISTRAL_API_KEY || "",
  // Soniox: agents hear voice messages and answer in a voice of their own. ffmpeg makes the voice notes.
  sonioxKey: env.SONIOX_API_KEY || "",
  // Fish Audio: live voice calls in Discord voice channels (realtime speech to text and streaming speech).
  fishKey: env.FISH_AUDIO_API_KEY || "",
  // Local zero-cost voice gateway (HTTP/WebSocket STT + TTS, e.g. on Mac mini over Tailnet).
  localVoiceUrl: (setting("LOCAL_VOICE_URL") || "").replace(/\/$/, ""),
  localVoiceKey: env.LOCAL_VOICE_API_KEY || setting("LOCAL_VOICE_API_KEY") || "",
  sonioxApi: setting("SONIOX_API") || "https://api.soniox.com",
  githubApi: setting("GITHUB_API") || "https://api.github.com",
  githubWeb: setting("GITHUB_WEB") || "https://github.com",
  // Agent skills: GitHub sources, the skills.sh registry search and its audits.
  githubRaw: setting("GITHUB_RAW") || "https://raw.githubusercontent.com",
  skillsApi: setting("SKILLS_API") || "https://skills.sh",
  skillsAuditApi: setting("SKILLS_AUDIT_API") || "https://www.skills.sh/tele/audit",
  // Optional: lifts the GitHub API limit for skill installs from 60 to 5000 requests an hour.
  skillsGithubToken: env.SKILLS_GITHUB_TOKEN || "",
  sonioxTtsUrl: setting("SONIOX_TTS_URL") || "https://tts-rt.soniox.com/tts",
  ffmpeg: setting("FFMPEG") || firstExisting(["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg", "ffmpeg"]),
  // doc's checks on what agents publish and say; System One uses TypeSafe Cloud or a custom server.
  docDir: setting("DOC_DIR") || "",
  typesafeKey: env.TYPESAFE_API_KEY || "",
  docJevUrl: setting("DOC_JEV_URL") || "",
  docJevModel: setting("DOC_JEV_MODEL") || "",
  docJevApiKey: env.DOC_JEV_API_KEY || "",
  docJevAuthHeader: setting("DOC_JEV_AUTH_HEADER") || "bearer",
  hermesBin: setting("HERMES_BIN") || "hermes",
  hermesHome: setting("HERMES_HOME") || join(homedir(), ".cora", "hermes-home"),
  hermesBaseUrl: setting("HERMES_BASE_URL") || "http://127.0.0.1:11434/v1",
  claudeBin: setting("CLAUDE_BIN") || "claude",
  codexBin: setting("CODEX_BIN") || "codex",
  grokBin: setting("GROK_BIN") || "grok",
  museBin: setting("MUSE_BIN") || "muse",
  geminiBin: setting("GEMINI_BIN") || "agy",
  kimiBin: setting("KIMI_BIN") || "kimi",
  qwenBin: setting("QWEN_BIN") || "qwen",
  mistralBin: setting("MISTRAL_BIN") || "vibe",
  piBin: setting("PI_BIN") || "pi",
  codexModelsFile: setting("CODEX_MODELS") || "",
  hushBin: setting("HUSH_BIN") || "hush",
  vapidKey: env.VAPID_KEY || "",
  apnsKey: env.APNS_KEY_P8 || "",
  apnsKeyId: setting("APNS_KEY_ID") || "",
  apnsTeamId: setting("APNS_TEAM_ID") || "",
  apnsTopic: setting("APNS_TOPIC") || "space.usecora.ios",
  fcmServiceAccount: env.FCM_SERVICE_ACCOUNT || "",
  publicUrl: setting("PUBLIC_URL") || "https://github.com/digitaloracles/cora",
  sshAuthorizedKeys: setting("SSH_AUTHORIZED_KEYS") || join(homedir(), ".ssh", "authorized_keys"),
  sshJump: setting("SSH_JUMP") || `${userInfo().username}@${hostname().replace(/\.local$/i, "").toLowerCase()}`,
  ownerInstructions: setting("OWNER_INSTRUCTIONS") || join(homedir(), ".agents", "AGENTS.md"),
  timezone: setting("TZ") || "Europe/Rome",
  insecureCookies: setting("INSECURE_COOKIES") === "1",
  schedulerTickMs: Number(setting("SCHEDULER_TICK_MS") || 20000),
  // Hosted on usecora.space: people sign in there and arrive with a signed pass. None of these is secret.
  cloudUrl: setting("CLOUD_URL") || "",
  // A space on this computer alone: its links on <label>.cora.local (mDNS on the loopback) and their files in the Finder.
  localShares: setting("LOCAL_SHARES") !== "0",
  localShareDomain: setting("LOCAL_SHARE_DOMAIN") || "cora.local",
  localShareDir: setting("LOCAL_SHARE_DIR") || join(homedir(), "Cora", "Condivisi"),
  cloudKey: setting("CLOUD_KEY") || "",
  cloudSpace: setting("CLOUD_SPACE") || "",
  // MCP gateways that may ask this installation for an MCP access on someone's behalf (one address for Claude and ChatGPT).
  mcpGateways: (setting("MCP_GATEWAYS") || "https://usecora.space").split(",").map((value) => value.trim()).filter(Boolean),
  // A custom agent preview space (NOT-94): minutes it stays open after the first message; 0 is an ordinary space.
  previewMinutes: Math.max(0, Number(setting("PREVIEW_MINUTES") || 0) || 0),
  // An on-premise install answers on its own domain: the passes are signed for that host.
  publicHost: (setting("PUBLIC_HOST") || "").replace(/^https?:\/\//, "").replace(/\/.*$/, ""),
};

/** The Discord bot token comes only from the environment (injected by hush as DISCORD_BOT_TOKEN). */
export function resolveDiscordToken() {
  return env.DISCORD_BOT_TOKEN || "";
}
