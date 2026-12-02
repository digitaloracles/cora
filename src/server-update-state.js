import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const COMMIT_PATTERN = /^[a-f0-9]{40}$/;
export const UPDATE_MODES = ["manual", "notify", "automatic"];
export const RELEASE_REPOSITORY = "digitaloracles/cora";

export function newerVersion(candidate, current) {
  if (!VERSION_PATTERN.test(candidate) || !VERSION_PATTERN.test(current)) return false;
  const installed = current.split(".");
  for (const [i, part] of candidate.split(".").entries()) {
    if (BigInt(part) !== BigInt(installed[i])) return BigInt(part) > BigInt(installed[i]);
  }
  return false;
}

export function readJsonFile(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}

export function writeJsonFile(file, data, { exclusive = false } = {}) {
  const temp = file + "." + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(data) + "\n", { flag: "wx", mode: 0o600 });
    if (exclusive) linkSync(temp, file);
    else renameSync(temp, file);
  } finally {
    removeFile(temp);
  }
}

export function removeFile(file) {
  try { unlinkSync(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

export function updatePaths(home) {
  const dir = join(home, "server-updates");
  return Object.fromEntries(["installation", "policy", "request", "status", "transaction"].map((name) => [name, join(dir, name + ".json")]));
}

export function updatePolicy(paths, installation) {
  if (installation.lockedMode === "notify") return "notify";
  const mode = readJsonFile(paths.policy)?.mode;
  return UPDATE_MODES.includes(mode) ? mode : "notify";
}

export function readVersion(root) {
  const version = readJsonFile(join(root, "package.json"))?.version;
  const receipt = readJsonFile(join(root, ".cora-release.json"));
  if (!VERSION_PATTERN.test(version)) throw new Error("Invalid server version");
  return { version, commit: receipt?.version === version && COMMIT_PATTERN.test(receipt.commit) ? receipt.commit : null };
}
