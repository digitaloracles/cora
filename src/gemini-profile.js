import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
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
