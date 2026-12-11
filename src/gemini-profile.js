import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const GEMINI_DENY = ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)"];

export function geminiSettings(toolNames = []) {
  return {
    modelProvider: "", useG1Credits: false, allowNonWorkspaceAccess: false, agentMode: "",
    toolPermission: "request-review", artifactReviewPolicy: "always-proceed",
    disableSlashCommands: true, historySize: 0, showTips: false, showFeedbackSurvey: false,
    statusLine: { enabled: false }, title: { enabled: false },
    permissions: { deny: GEMINI_DENY, allow: toolNames.map((name) => `mcp(cora/${name})`) },
  };
}

export const GEMINI_READ_HOOK = fileURLToPath(new URL("./gemini-read-hook.js", import.meta.url));

export const GEMINI_READ_REFUSED = "Cora refused this read: read_file opens only an image that one of Cora's tools saved for this turn, by the absolute path in its [Resource offloaded to file://...] reference, without file://. Use Cora's tools for any other file.";

const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

/**
 * Antigravity keeps an image a Cora tool returns in a file of the run's brain folder, out of the
 * model's context: the model sees it only by opening that file with read_file. Antigravity lets
 * read_file open its brain folder without asking, even through "..", so a run that has read_file
 * also has this hook. A read Cora would allow becomes a permission request, which Cora decides
 * (geminiMediaRead); the hook refuses any other read with GEMINI_READ_REFUSED, which the model
 * reads before going on, while a refused permission request ends the turn without an answer.
 */
export function geminiHooks(brain) {
  const command = `${[process.execPath, GEMINI_READ_HOOK, resolve(brain)].map(quote).join(" ")} 2>/dev/null || printf '{"decision":"force_ask"}'`;
  return { "cora-reads": { PreToolUse: [{ matcher: "read_file", hooks: [{ type: "command", command, timeout: 10 }] }] } };
}

/** A permission request for one of Cora's own tools: by the tool's name when Antigravity gives it. */
export function geminiCoraCall(call = {}) {
  const name = String(call?.name || "");
  if (name) return name.startsWith("mcp_cora_");
  return /^mcp_cora_/.test(String(call?.title || "")) || /^mcp_cora_/.test(String(call?.rawInput?.name || ""));
}

const within = (file, dir) => file === dir || file.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

/** The files a read_file call names: in its input, and in the locations of a permission request. */
export function geminiReadPaths(call = {}) {
  const named = [call?.rawInput, call?.args].flatMap((input) => input && typeof input === "object" ? Object.entries(input) : [])
    .filter(([key]) => /path|file/i.test(key)).flatMap(([, value]) => Array.isArray(value) ? value : [value]).filter((value) => typeof value === "string");
  return [...named, ...(Array.isArray(call?.locations) ? call.locations.map((item) => item?.path) : [])];
}

/**
 * Whether Cora lets Antigravity's read_file open what a permission request names: files that exist
 * in the run's brain folder, each named by an absolute path without "..", that stay there once
 * links are resolved. Anything else is refused.
 */
export function geminiMediaRead(call = {}, brain = "") {
  if (!brain || String(call?.name || "") !== "read_file") return false;
  const paths = geminiReadPaths(call);
  if (!paths.length) return false;
  let root;
  try { root = realpathSync(brain); } catch { return false; }
  return paths.every((value) => {
    if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0") || value.split(/[\\/]/).includes("..")) return false;
    const target = resolve(value);
    if (!within(target, brain) && !within(target, root)) return false;
    try { return within(realpathSync(target), root); } catch { return false; }
  });
}

export function geminiScope(directory) {
  return `cora-${createHash("sha256").update(directory).digest("hex").slice(0, 32)}`;
}

export function prepareGeminiProfile(directory) {
  const config = join(directory, ".gemini", "config");
  const cli = join(directory, ".gemini", "antigravity-cli");
  mkdirSync(config, { recursive: true, mode: 0o700 });
  mkdirSync(cli, { recursive: true, mode: 0o700 });
  writeFileSync(join(cli, "settings.json"), JSON.stringify(geminiSettings()), { mode: 0o600 });
  writeFileSync(join(config, "mcp_config.json"), JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
}

const GEMINI_AUTH_SUBDIRS = ["", "antigravity-cli"];
const GEMINI_AUTH_FILE = /^(?:antigravity-oauth-token.*|jetski-standalone-oauth-token.*|.*oauth.*token.*|oauth_creds\.json|google_accounts\.json|installation_id|jetski_state\.pbtxt)$/i;

function isGeminiAuthFile(name) {
  if (!name || name === "settings.json" || name === "mcp_config.json" || name.endsWith(".tmp")) return false;
  return GEMINI_AUTH_FILE.test(name);
}

/**
 * Antigravity with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 (macOS) reads its OAuth token file from
 * --gemini-dir/antigravity-cli (and .gemini), not from $HOME/.gemini. Copy the account's auth
 * files into the run's isolated --gemini-dir before starting ACP, and return their hashes so
 * any refreshed token written during the turn can be persisted back atomically.
 */
export function syncGeminiAuthIn(accountHome, runGeminiDir) {
  const snapshot = new Map();
  if (!accountHome || !runGeminiDir) return snapshot;
  const sourceBase = join(accountHome, ".gemini");
  for (const sub of GEMINI_AUTH_SUBDIRS) {
    const srcDir = sub ? join(sourceBase, sub) : sourceBase;
    const dstDir = sub ? join(runGeminiDir, sub) : runGeminiDir;
    let names;
    try { names = readdirSync(srcDir); } catch { continue; }
    for (const name of names) {
      if (!isGeminiAuthFile(name)) continue;
      const srcPath = join(srcDir, name);
      try {
        if (!lstatSync(srcPath).isFile()) continue;
        const data = readFileSync(srcPath);
        mkdirSync(dstDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(dstDir, name), data, { mode: 0o600 });
        snapshot.set(sub ? `${sub}/${name}` : name, createHash("sha256").update(data).digest("hex"));
      } catch {}
    }
  }
  return snapshot;
}

/** Persist any OAuth/auth file created or refreshed during an ACP turn back into the account home. */
export function syncGeminiAuthOut(accountHome, runGeminiDir, snapshot = new Map()) {
  if (!accountHome || !runGeminiDir) return;
  const destBase = join(accountHome, ".gemini");
  for (const sub of GEMINI_AUTH_SUBDIRS) {
    const srcDir = sub ? join(runGeminiDir, sub) : runGeminiDir;
    const dstDir = sub ? join(destBase, sub) : destBase;
    let names;
    try { names = readdirSync(srcDir); } catch { continue; }
    for (const name of names) {
      if (!isGeminiAuthFile(name)) continue;
      const srcPath = join(srcDir, name);
      const rel = sub ? `${sub}/${name}` : name;
      let tmp = "";
      try {
        if (!lstatSync(srcPath).isFile()) continue;
        const data = readFileSync(srcPath);
        const hash = createHash("sha256").update(data).digest("hex");
        if (snapshot.get(rel) === hash) continue;
        mkdirSync(dstDir, { recursive: true, mode: 0o700 });
        tmp = join(dstDir, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
        writeFileSync(tmp, data, { mode: 0o600 });
        renameSync(tmp, join(dstDir, name));
      } catch {
        if (tmp) try { rmSync(tmp, { force: true }); } catch {}
      }
    }
  }
}
