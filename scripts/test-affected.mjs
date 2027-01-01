#!/usr/bin/env node
// Runs only the tests that cover the files changed against a base ref (default origin/main).
// It never runs the whole suite (owner's rule, 2/12/2026): when it cannot tell which tests cover a change it stops and says why.
// Usage: node scripts/test-affected.mjs [--base <ref>] [--dry-run]
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const base = option("--base", "origin/main");
const dryRun = flag("--dry-run");

if (flag("--full")) {
  console.log("--full is gone: the whole suite is never run (owner's rule, 2/12/2026). Pick the test files that cover your change.");
  process.exit(2);
}

// Shared core: every test path goes through these files, so a change here names no tests by itself; the ones that cover the changed functions are picked by hand.
const CORE = [
  /^package(-lock)?\.json$/,
  /^src\/(main|store|orchestrator|brain|tools|mcp-server|bridge|cli|llm|config|thread-state|rooms|channels|harnesses)\.m?js$/,
  /^test\/(helpers|panel)\.js$/,
];

// Paths that no test exercises.
const NONE = [/^docs\//, /\.md$/, /^LICENSE$/, /^\.gitignore$/, /^deploy\//, /^bin\/(icons|login-link|cli-smoke|hermes-smoke)\.mjs$/, /^web\/.*\.(png|svg|webmanifest)$/, /^scripts\/test-affected\.mjs$/, /^node_modules$/];

const PANEL = {
  files: ["agent-picker", "panel-discord", "connections", "custom-endpoints", "key-connectors", "hermes-keys", "access", "permissions", "agent-roles", "appearance"],
  cora: ["Meet setup stops", "agent remote access", "security seal autosaves", "external configuration MCP", "shared owner controls", "panel auth", "routine workspaces", "subscription preparation", "manual subscription codes", "connector setup", "Linear workspace", "Claude OAuth", "device-code"],
};

// Each area: the paths it owns, the test files that cover it and the cora.test.js groups (name prefixes).
const AREAS = [
  { name: "Google Meet", paths: [/^src\/(meet\.js|meet-voice\.js|desktop-meet\.mjs)$/, /^test\/meet-voice\.test\.js$/], files: ["meet", "meet-voice", "reminders"], cora: ["Meet setup stops"] },
  { name: "storage maintenance", paths: [/^src\/storage-(maintenance|backups|backup-worker|grok|measure|leftovers|leftovers-worker)\.(js|py)$/, /^src\/desktop-cache\.(js|py)$/], files: ["storage-maintenance", "storage-leftovers", "desktop-cache", "artifacts", "brain", "panel-mcp-tools"], cora: [] },
  { name: "panel MCP tools", paths: [/^src\/panel-mcp-tools\.js$/], files: ["panel-mcp-tools"], cora: [] },
  { name: "payments", paths: [/^src\/(payments|stripe-api)\.js$/, /^test\/payments\.test\.js$/], files: ["payments", "panel-mcp-tools"], cora: [] },
  { name: "local models", paths: [/^src\/ollama-(library|setup)\.js$/, /^test\/(ollama-library|ollama-setup|local-inference)\.test\.js$/], files: ["ollama-library", "ollama-setup", "local-inference"], cora: ["what runs the models"] },
  { name: "Firecrawl connector", paths: [/^src\/connectors\/firecrawl\//, /^src\/connectors\/remote-mcp\.js$/, /^test\/firecrawl-fixtures\.js$/, /^test\/connector-firecrawl\.test\.js$/], files: ["connector-firecrawl", "connector-lovable", "key-connectors"], cora: ["Firecrawl connector"] },
  { name: "Monid connector", paths: [/^src\/connectors\/monid\.js$/, /^test\/monid-fixtures\.js$/, /^test\/connector-monid\.test\.js$/], files: ["connector-monid", "key-connectors"], cora: [] },
  { name: "Treg connector", paths: [/^src\/connectors\/treg\.js$/, /^test\/treg-fixtures\.js$/, /^test\/connector-treg\.test\.js$/], files: ["connector-treg", "key-connectors"], cora: [] },
  { name: "tool budget", paths: [/^src\/tool-budget\.js$/, /^test\/tool-budget\.test\.js$/], files: ["tool-budget"], cora: ["a Gemini subscription"] },
  { name: "app access", paths: [/^src\/(app-access|version)\.js$/, /^test\/app-access\.test\.js$/], files: ["app-access"], cora: [] },
  { name: "appearance", paths: [/^src\/appearance\.js$/, /^test\/appearance\.test\.js$/], files: ["appearance"], cora: [] },
  { name: "panel assets", paths: [/^src\/panel-assets\.js$/], files: [], cora: ["panel auth", "agents in Discord"] },
  { name: "agent progress", paths: [/^src\/agent-progress\.js$/], files: ["agent-progress", "model-health"], cora: ["talking with the agents"] },
  { name: "agent analytics", paths: [/^src\/(llm-telemetry|agent-analytics)\.js$/, /^test\/agent-analytics\.test\.js$/], files: ["agent-analytics", "custom-endpoints", "usage", "model-health"], cora: [] },
  { name: "model health", paths: [/^src\/model-health\.js$/, /^test\/model-health\.test\.js$/], files: ["model-health", "agent-progress", "librarian-backups"], cora: [] },
  { name: "thread topics", paths: [/^src\/thread-topics\.js$/], files: ["thread-topics"], cora: ["talking with the agents"] },
  { name: "encrypted conversion", paths: [/^src\/encrypted-conversion\.js$/, /^web\/encrypted-conversion\.js$/, /^web\/encrypted-passkeys\.js$/, /^test\/encrypted-methods\.test\.js$/], files: ["encrypted-methods"], cora: ["encrypted access tools", "personal passkey metadata"] },
  { name: "encrypted space", paths: [/^src\/encrypted-space\.js$/, /^web\/encrypted-space\.js$/, /^web\/encrypted-memory\.js$/, /^web\/encrypted-crypto\.js$/, /^web\/encrypted-files\.js$/, /^web\/encrypted-chat\.js$/], files: ["encrypted-space", "encrypted-files", "encrypted-methods", "artifacts", "sealed", "context"], cora: ["encrypted access tools", "general encryption enforcement"] },
  { name: "agent previews", paths: [/^src\/preview(?:-pipeline|-demo)?\.js$/, /^bin\/preview-demo\.mjs$/, /^deploy\/preview\//, /^test\/preview(?:-pipeline)?\.test\.js$/, /^web\/preview\.(js|css|html)$/], files: ["preview", "preview-pipeline"], cora: [] },
  { name: "embed agent", paths: [/^src\/embed\.js$/, /^web\/embed\.(js|css|html)$/, /^web\/embed-widget\.js\.in$/, /^test\/embed\.test\.js$/], files: ["embed"], cora: [] },
  { name: "sealed agents", paths: [/^test\/sealed(?:-box|-artifacts|-network)?\.test\.js$/], files: ["sealed", "sealed-box", "sealed-artifacts", "sealed-network"], cora: [] },
  { name: "panel", paths: [/^web\/(app|i18n|index|sw)\.(js|html)$/, /^web\/styles\.css$/, /^src\/web\.js$/], ...PANEL },
  { name: "custom endpoints", paths: [/^src\/custom-endpoints\.js$/, /^test\/custom-endpoints\.test\.js$/], files: ["custom-endpoints", "connections", "hermes-keys"], cora: ["what runs the models"] },
  { name: "hermes keys", paths: [/^src\/(hermes-keys|credentials)\.js$/], files: ["hermes-keys", "deepseek", "connections"], cora: ["what runs the models"] },
  { name: "connectors", paths: [/^src\/connectors\//, /^test\/google-connector-fixtures\.js$/, /^test\/lovable-fixtures\.js$/], files: ["key-connectors", "connections", "connector-lovable"], cora: ["external configuration MCP returns a browser handoff", "Linear workspace"] },
  { name: "artifacts", paths: [/^src\/(artifacts|share-host|share-drive)\.js$/], files: ["artifacts", "artifact-shares", "artifact-level-access", "artifact-level-policy", "sealed-artifacts", "cloud", "functions"], cora: ["artifact "] },
  { name: "functions", paths: [/^src\/functions\.js$/], files: ["functions"], cora: [] },
  { name: "prompt languages", paths: [/^src\/prompt-lang\.js$/], files: ["prompt-lang", "preview-files"], cora: ["talking with the agents"] },
  { name: "prompt translations", paths: [/^src\/prompt-lang\/[a-z]+\.js$/], files: ["prompt-lang"], cora: [] },
  { name: "vault", paths: [/^src\/(vault|secrets|send-pages)\.js$/, /^web\/send\.js$/], files: ["vault"], cora: [] },
  { name: "brand pages", paths: [/^src\/(brand-page|panel-mcp-grant)\.js$/, /^web\/fonts\//], files: ["artifact-shares", "vault", "panel-mcp-gateway"], cora: [] },
  { name: "voice", paths: [/^src\/voice\.js$/], files: ["voice", "voice-calls"], cora: ["voice "] },
  { name: "voice calls", paths: [/^src\/(voice-calls|discord-voice|fish-live)\.js$/, /^test\/(voice-calls|discord-voice|fish-live)\.test\.js$/], files: ["voice-calls", "discord-voice", "fish-live", "units"], cora: ["voice calls"] },
  { name: "character", paths: [/^src\/character\.js$/], files: ["character"], cora: ["agent character sheet"] },
  { name: "usage", paths: [/^src\/(usage|provider-usage|subscription-usage|subscription-usage-worker)\.js$/], files: ["usage", "deepseek"], cora: ["subscription usage"] },
  { name: "server updates", paths: [/^src\/server-update[s-]/, /^scripts\/server-release\.mjs$/, /^test\/server-update\.test\.js$/, /^\.github\/workflows\/server-release\.yml$/], files: ["server-update", "panel-mcp-tools"], cora: ["server update settings", "an owner update resumes a chat interrupted before its first tool"] },
  { name: "harness updates", paths: [/^src\/harness-updates\.js$/, /^test\/harness-updates\.test\.js$/], files: ["harness-updates"], cora: ["harness panel update"] },
  { name: "subscriptions", paths: [/^src\/(subscriptions|subscription-browser|gemini-quota)\.js$/, /^src\/subscription-terminal\.py$/, /^test\/subscription-fixtures\.js$/], files: ["connections", "model-catalogs"], cora: ["per-agent subscription", "subscription ", "manual subscription", "Claude OAuth", "device-code", "Gemini "] },
  { name: "Antigravity profile", paths: [/^src\/gemini-(profile|read-hook)\.js$/, /^test\/gemini-reads\.test\.js$/], files: ["gemini-reads", "connections", "model-catalogs"], cora: ["a Gemini subscription", "per-agent subscription", "subscription ", "Gemini "] },
  { name: "mail", paths: [/^src\/(mail-domains|email-channel|desktop-mail|desktop-mailbox)\.m?js$/, /^src\/mail\//, /^test\/mail-fixtures\.js$/], files: ["mail-domains", "key-connectors"], cora: ["a managed default email domain", "agent mailboxes", "email channel"] },
  { name: "discord", paths: [/^src\/(discord|agent-bots)\.js$/], files: ["units"], cora: ["conversation colleague reachability", "agent directory exposes", "agents in Discord", "Discord ", "listening without a dedicated bot", "shared listening", "direct messages"] },
  { name: "telegram", paths: [/^src\/(telegram|telegram-bots|telegram-setup)\.js$/], files: ["permissions"], cora: ["agents in Telegram", "Telegram "] },
  { name: "slack", paths: [/^src\/(slack|slack-bots|slack-apps)\.js$/], files: ["units"], cora: ["agents in Slack", "a fresh memory boundary", "the space owner connects Slack"] },
  { name: "process usage", paths: [/^src\/process-usage\.js$/], files: ["process-usage"] },
  { name: "thread plans", paths: [/^src\/thread-plans\.js$/, /^src\/traces\.js$/, /^test\/thread-plans\.test\.js$/], files: ["thread-plans", "storage-maintenance"], cora: ["thread plans", "thread privacy"] },
  { name: "thread sessions", paths: [/^src\/thread-sessions\.js$/, /^test\/orchestrator-reliability\.test\.js$/], files: ["thread-sessions", "orchestrator-reliability", "reminders"], cora: ["thread goal lifecycle", "harness recovery", "thread privacy"] },
  { name: "scheduler", paths: [/^src\/(scheduler|traces)\.js$/, /^test\/agent-lifecycle-sleep\.test\.js$/], files: ["agent-lifecycle-sleep", "reminders", "units"], cora: ["routine workspaces"] },
  { name: "OpenTelemetry", paths: [/^src\/(otel|otel-migrate|traces)\.js$/, /^scripts\/otel-migrate\.mjs$/, /^test\/otel(-migrate)?\.test\.js$/], files: ["otel", "otel-migrate", "panel-mcp-tools"], cora: [] },
  { name: "knowledge", paths: [/^src\/(company-brain|librarian|brain-db|knowledge|memory|context)\.js$/, /^test\/knowledge-fixtures\.js$/], files: ["brain", "context", "usage", "agent-roles"], cora: ["owner memory", "shared agent owners", "an agent CLI cannot inherit", "a Brain link", "an external agent Brain", "immediate company brain"] },
  { name: "desktop", paths: [/^src\/(box|desktop-github|desktop-git-setup|desktop-ssh|git-attribution|github-apps)\.m?js$/, /^src\/desktop-git\.sh$/, /^box\//, /^test\/git-launcher-fixtures\.js$/], files: ["file-sharing", "github", "artifacts", "box-cdp", "desktop-memory", "desktop-camera"], cora: ["Cora commit attribution", "automatic attribution", "desktop Git attribution", "git_commit"] },
  { name: "access", paths: [/^src\/(access-invitations|pass)\.js$/, /^test\/invitation-fixtures\.js$/], files: ["access", "cloud", "permissions", "agent-roles"], cora: ["access invitations", "invitation delivery", "panel auth", "sharing recipients", "owner isolation", "agent permissions"] },
  { name: "cloud", paths: [/^cloud\//], files: ["cloud"], cora: ["hosted on usecora.space"] },
  { name: "images", paths: [/^src\/(images|png|avatar)\.js$/], files: ["units"], cora: ["router image", "Discord images", "Telegram photos", "Telegram reply photos", "conversation image"] },
  { name: "doc", paths: [/^src\/doc\.js$/], files: [], cora: ["doc in the Cora harness"] },
  { name: "panel MCP", paths: [/^src\/panel-mcp\.js$/], files: [], cora: ["external configuration MCP"] },
  { name: "notifications", paths: [/^src\/push\.js$/], files: [], cora: ["notifications and requests"] },
  { name: "on-prem", paths: [/^bin\/run\.sh$/], files: [], cora: ["installed on the customer's own machine"] },
];

const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).split("\n").filter(Boolean);
const changed = [...new Set([
  ...git("diff", "--name-only", `${base}...HEAD`),
  ...git("diff", "--name-only", "HEAD"),
  ...git("ls-files", "--others", "--exclude-standard"),
])];

const CORA = "test/cora.test.js";
// The top-level groups of test/cora.test.js whose lines changed against the merge base (working tree included), and the changed lines outside every group.
const coraChanges = () => {
  const diff = execFileSync("git", ["diff", "-U0", "--no-color", git("merge-base", base, "HEAD")[0], "--", CORA], { encoding: "utf8" });
  const lines = readFileSync(CORA, "utf8").split("\n");
  const touched = new Set();
  for (const [, start, count] of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const from = Number(start), n = count === undefined ? 1 : Number(count);
    if (n === 0) [from, from + 1].forEach((l) => touched.add(Math.max(l, 1)));
    else for (let l = from; l < from + n; l++) touched.add(l);
  }
  const groups = [];
  lines.forEach((text, i) => {
    const open = text.match(/^(?:test|describe)\((["'`])((?:\\.|(?!\1)[^\\])*)\1/);
    if (!open) return;
    let end = i + 1;
    while (end < lines.length && !lines[end].startsWith("}")) end++;
    groups.push({ name: open[2].replace(/\\(.)/g, "$1"), start: i + 1, end: end + 1 });
  });
  const names = new Set();
  const outside = [];
  for (const l of [...touched].sort((a, b) => a - b)) {
    if (l > lines.length || !lines[l - 1].trim()) continue;
    const group = groups.find((g) => l >= g.start && l <= g.end);
    if (group) names.add(group.name);
    else outside.push(l);
  }
  return { names: [...names], outside };
};

const core = changed.filter((f) => CORE.some((r) => r.test(f)));
const files = new Set(["units"]);
const cora = new Set();
const areas = new Set();
const unknown = [];
let coraOutside = [];
for (const f of changed) {
  if (CORE.some((r) => r.test(f)) || NONE.some((r) => r.test(f))) continue;
  if (f === CORA) {
    if (!existsSync(CORA)) continue;
    const { names, outside } = coraChanges();
    names.forEach((x) => cora.add(x));
    coraOutside = outside;
    continue;
  }
  const test = f.match(/^test\/([a-z0-9-]+)\.test\.js$/);
  if (test) { files.add(test[1]); continue; }
  const hits = AREAS.filter((a) => a.paths.some((r) => r.test(f)));
  if (!hits.length) { unknown.push(f); continue; }
  for (const a of hits) { areas.add(a.name); a.files.forEach((x) => files.add(x)); a.cora.forEach((x) => cora.add(x)); }
}

const nodeArgs = ["--disable-warning=ExperimentalWarning", "--test"];
const run = (extra, list) => {
  console.log(`$ node --test ${extra.join(" ")} ${list.join(" ")}`);
  if (dryRun) return 0;
  return spawnSync(process.execPath, [...nodeArgs, ...extra, ...list], { stdio: "inherit" }).status ?? 1;
};
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const list = [...files].map((f) => `test/${f}.test.js`).filter((f) => existsSync(f) && f !== CORA);

console.log(`changed against ${base}: ${changed.length} file(s)`);
const why = [
  core.length && `shared core changed (${core.join(", ")})`,
  unknown.length && `no test mapping for ${unknown.join(", ")}`,
  coraOutside.length && `${CORA} changed outside its groups (lines ${coraOutside.join(", ")})`,
].filter(Boolean);
if (why.length) {
  console.log(`Not running the whole suite (owner's rule, 2/12/2026): ${why.join("; ")}.`);
  console.log("Run the tests that cover the changed functions yourself, for example:");
  console.log(`  node ${nodeArgs.join(" ")} ${list.join(" ") || "test/<area>.test.js"}`);
  console.log(`  node ${nodeArgs.join(" ")} --test-name-pattern="^(${cora.size ? [...cora].map(escape).join("|") : "<group name>"})" ${CORA}`);
  process.exit(2);
}
if (!areas.size && files.size === 1 && !cora.size) {
  console.log("Only docs/deploy files changed: running the fast unit tests.");
}
console.log(`areas: ${[...areas].join(", ") || "none"}`);
let status = run([], list);
if (cora.size) {
  status = run([`--test-name-pattern=^(${[...cora].map(escape).join("|")})`], [CORA]) || status;
}
process.exit(status);
