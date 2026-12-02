import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fakeCli } from "./helpers.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";

test("subscription CLIs list the models their provider serves today through the connected account, with the machine's cache as fallback", async (t) => {
  const cli = fakeCli();
  const f = await knowledgeWorld({ claudeBin: cli.claude, codexBin: cli.codex, grokBin: cli.grok, museBin: cli.muse, codexModelsFile: cli.models });
  t.after(() => f.close());
  const ids = async (provider) => (await f.app.llm.listModels({ fresh: true })).filter((model) => model.provider === provider);

  assert.deepEqual((await ids("codex")).map((model) => model.id), ["codex/gpt-6-sol"], "without an account the machine's own cache still answers");
  assert.deepEqual((await ids("muse")).map((model) => model.id), ["muse/muse-wonder-1.0", "muse/muse-spark-1.3"]);
  assert.ok(!cli.calls().some((call) => call.flavor === "codex-catalog"), "no account, no CLI asked");

  for (const provider of ["claude", "codex", "grok", "muse"]) {
    const account = f.app.store.createSubscription({ provider, label: provider, connectedBy: { id: f.alice.user.id, name: "Alice" } });
    f.app.store.updateSubscription(account.id, { status: "ready" });
  }
  const claudeAccount = f.app.store.subscriptions().find((record) => record.provider === "claude");
  writeFileSync(join(f.app.store.home, "model-catalogs.json"), JSON.stringify({
    claude: { account: claudeAccount.id, at: Date.now(), models: [{ name: "claude-opus-5-5[1m]", label: "Opus alias" }] },
  }));
  const claudeLevels = await f.app.subscriptions.models("claude", { fresh: true });
  assert.deepEqual(claudeLevels.map((model) => model.name), ["claude-opus-5-5", "claude-haiku-5-5"], "Claude's answer to initialize gives each model's levels, aliases folded");
  const codex = await ids("codex");
  assert.deepEqual(codex.map((model) => [model.id, model.label]), [["codex/gpt-6.1-terra", "GPT-6.1 Terra"], ["codex/gpt-6-sol", "GPT-6-Sol"]], "a new model shows up, a hidden one does not");
  assert.ok(codex.every((model) => model.vision && model.thinking && model.tools));
  assert.deepEqual((await ids("grok")).map((model) => [model.id, model.label]), [["grok/grok-4.8", "Grok 4.8"], ["grok/grok-4.7-build-fast", "Grok 4.7 Build Fast"]]);
  assert.deepEqual((await ids("muse")).map((model) => [model.id, model.label, model.thinking]), [["muse/muse-wonder-1.1", "Muse Wonder 1.1", false]]);
  assert.deepEqual((await ids("claude")).map((model) => model.id), ["claude/claude-opus-5-5", "claude/claude-sonnet-5-5", "claude/claude-haiku-5-5", "claude/claude-fable-5-2", "claude/claude-fable-5-1"], "Claude keeps the ids agents already run on");
  const claude = Object.fromEntries((await ids("claude")).map((model) => [model.id, model.efforts]));
  assert.deepEqual(claude["claude/claude-opus-5-5"], ["low", "medium", "high", "xhigh", "max"], "Claude Code's levels, not Cora's three");
  assert.deepEqual(claude["claude/claude-haiku-5-5"], ["off", "low", "medium", "high"], "a model Claude Code lets switch off says so");
  assert.deepEqual(claude["claude/claude-sonnet-5-5"], ["low", "medium", "high", "xhigh", "max"], "a model Claude Code did not answer for keeps Claude Code 2.1's levels");
  assert.deepEqual(codex.map((model) => [model.id, model.efforts.at(-1), model.defaultEffort]), [["codex/gpt-6.1-terra", "ultra", "low"], ["codex/gpt-6-sol", "max", "medium"]], "each Codex model its own top level and default");
  assert.deepEqual((await ids("grok")).map((model) => [model.id, model.efforts, model.defaultEffort]), [["grok/grok-4.8", ["low", "medium", "high", "xhigh"], "high"], ["grok/grok-4.7-build-fast", ["low", "medium", "high"], "high"]]);
  assert.deepEqual((await ids("muse")).map((model) => [model.efforts, model.defaultEffort]), [[["minimal", "low", "medium", "high", "xhigh", "max"], "high"]]);
  const catalog = cli.calls().find((call) => call.flavor === "codex-catalog");
  assert.ok(catalog.home && catalog.home !== process.env.CODEX_HOME, "the catalog is read through the connected account's own home");

  const saved = join(f.app.store.home, "model-catalogs.json");
  assert.ok(existsSync(saved));
  assert.equal(JSON.parse(readFileSync(saved, "utf8")).codex.models[0].name, "gpt-6.1-terra", "the last answer survives a restart");
  assert.equal((await f.app.llm.capabilities("codex/gpt-6.1-terra")).vision, true, "an agent on a new model gets its traits");
});
