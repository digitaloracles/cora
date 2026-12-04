import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GEMINI_READ_REFUSED, geminiCoraCall, geminiHooks, geminiMediaRead, geminiSettings } from "../src/gemini-profile.js";

const read = (path, extra = {}) => ({ toolCallId: "call_1", name: "read_file", kind: "read", args: { Path: path }, rawInput: { Path: path }, locations: [{ path }], ...extra });

test("Antigravity's read_file opens only the files of the run's brain folder", () => {
  const run = mkdtempSync(join(tmpdir(), "cora-gemini-reads-"));
  try {
    const brain = join(run, ".gemini", "antigravity-cli", "brain");
    const steps = join(brain, "conversation", ".system_generated", "steps", "2");
    const config = join(run, ".gemini", "config", "mcp_config.json");
    mkdirSync(steps, { recursive: true });
    mkdirSync(join(run, ".gemini", "config"), { recursive: true });
    mkdirSync(`${brain}-old`, { recursive: true });
    const media = join(steps, "media_0.png");
    writeFileSync(media, "png");
    writeFileSync(config, "{}");
    writeFileSync(`${brain}-old/media_0.png`, "png");
    symlinkSync(config, join(steps, "link.png"));
    assert.equal(geminiMediaRead(read(media), brain), true, "the image a tool returned");
    assert.equal(geminiMediaRead(read(media, { rawInput: { Path: media, IsSkillFile: false } }), brain), true, "a flag next to the path");
    assert.equal(geminiMediaRead(read(media, { rawInput: { Path: media, Paths: [media, config] } }), brain), false, "every path the input names");
    assert.equal(geminiMediaRead(read(`${steps}/../../../../../../config/mcp_config.json`), brain), false, "no way out with ..");
    assert.equal(geminiMediaRead(read(`${steps}/../2/media_0.png`), brain), false, "no .. even when it lands back inside");
    assert.equal(geminiMediaRead(read(config), brain), false, "the run's MCP configuration, with the bridge token");
    assert.equal(geminiMediaRead(read("conversation/.system_generated/steps/2/media_0.png"), brain), false, "a relative path");
    assert.equal(geminiMediaRead(read(join(steps, "missing.png")), brain), false, "a file that is not there");
    assert.equal(geminiMediaRead(read(join(steps, "link.png")), brain), false, "a link out of the folder");
    assert.equal(geminiMediaRead(read(`${brain}-old/media_0.png`), brain), false, "a folder whose name starts the same");
    assert.equal(geminiMediaRead({ ...read(media), locations: [{ path: config }] }, brain), false, "every path the request names");
    assert.equal(geminiMediaRead({ ...read(media), name: "write_file" }, brain), false, "reads only");
    assert.equal(geminiMediaRead({ name: "read_file" }, brain), false, "a read that names no file");
    assert.equal(geminiMediaRead(read(media), ""), false, "a run without Cora's tools");
  } finally { rmSync(run, { recursive: true, force: true }); }
});

test("a permission request is for Cora's own tool by the tool's name, not by its arguments", () => {
  assert.equal(geminiCoraCall({ name: "mcp_cora_read_attachment" }), true);
  assert.equal(geminiCoraCall({ name: "read_file", rawInput: { Path: "/etc/hostname", name: "mcp_cora_remember" } }), false);
  assert.equal(geminiCoraCall({ name: "read_file", title: "mcp_cora_remember" }), false);
  assert.equal(geminiCoraCall({ title: "mcp_cora_remember" }), true, "an Antigravity that gives no name");
  assert.equal(geminiCoraCall({}), false);
});

test("the read hook sends Cora only the reads Cora allows and refuses the others with the reason, so the turn goes on", () => {
  const run = mkdtempSync(join(tmpdir(), "cora-gemini-hook-"));
  try {
    const gemini = join(run, "it's a run", ".gemini");
    const brain = join(gemini, "antigravity-cli", "brain");
    const steps = join(brain, "conversation", ".system_generated", "steps", "2");
    mkdirSync(steps, { recursive: true });
    const media = join(steps, "media_0.png");
    writeFileSync(media, "png");
    const [group] = geminiHooks(brain)["cora-reads"].PreToolUse;
    assert.equal(group.matcher, "read_file");
    const hook = (input, command = group.hooks[0].command) => JSON.parse(execFileSync("sh", ["-c", command], { input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8" }));
    const read = (Path) => ({ hookEventName: "PreToolUse", toolCall: { id: "call_1", name: "read_file", args: { Path } } });
    const refused = { decision: "deny", reason: GEMINI_READ_REFUSED };
    assert.deepEqual(hook(read(media)), { decision: "force_ask" }, "the image goes on to Cora's permission request");
    assert.deepEqual(hook(read(join(gemini, "config", "mcp_config.json"))), refused, "the run's MCP configuration");
    assert.deepEqual(hook(read(`${steps}/../../../../../config/mcp_config.json`)), refused, "..");
    assert.deepEqual(hook(read("conversation/.system_generated/steps/2/media_0.png")), refused, "a relative path");
    assert.deepEqual(hook(read(`file://${media}`)), refused, "a file:// reference");
    assert.deepEqual(hook("not json"), { decision: "force_ask" }, "Cora decides a call the hook cannot read");
    assert.deepEqual(hook({ toolCall: { name: "read_file", args: {} } }), { decision: "force_ask" }, "Cora decides a call that names no file");
    assert.deepEqual(hook(read(media), group.hooks[0].command.replace("gemini-read-hook.js", "missing-hook.js")), { decision: "force_ask" }, "a hook that cannot run leaves the read to Cora");
  } finally { rmSync(run, { recursive: true, force: true }); }
});

test("a run with Cora's tools stays in Default mode", () => {
  const settings = geminiSettings(["remember"]);
  assert.equal(settings.agentMode, "");
  assert.deepEqual(settings.permissions, { deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)"], allow: ["mcp(cora/remember)"] });
});
