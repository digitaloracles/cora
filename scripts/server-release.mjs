import { readFileSync, writeFileSync } from "node:fs";
import { COMMIT_PATTERN, VERSION_PATTERN, newerVersion } from "../src/server-update-state.js";

const [previous, commit, base, out] = process.argv.slice(2);
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const version = pkg.version;
if (!VERSION_PATTERN.test(version) || lock.version !== version || lock.packages?.[""]?.version !== version) {
  throw new Error("The server package and lockfile must agree on a stable SemVer");
}
if (version === previous) process.exit(0);
if (!newerVersion(version, previous) || !COMMIT_PATTERN.test(commit)) throw new Error("The release must increase the server version");

const sections = readFileSync("CHANGELOG.md", "utf8").split(/^## /m).slice(1);
const notes = sections.find((part) => part.startsWith(version + "\n"))?.slice(version.length).trim();
if (!notes) throw new Error("Add release notes for " + version + " to CHANGELOG.md");
writeFileSync(base + "/.cora-release.json", JSON.stringify({ version, commit }) + "\n");
writeFileSync(out + "/notes.md", notes + "\n\n[Full changelog](https://usecora.space/docs/changelog)\n");
console.log("v" + version);
