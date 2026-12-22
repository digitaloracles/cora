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
  assert.deepEqual((await ids("claude")).map((model) => [model.id, model.label]), [["claude/claude-opus-5-5", "Opus 5.5"], ["claude/claude-haiku-5-5", "Haiku 5.5"]], "Claude uses clean live models from initialize instead of discarding them");
  const claude = Object.fromEntries((await ids("claude")).map((model) => [model.id, model.efforts]));
  assert.deepEqual(claude["claude/claude-opus-5-5"], ["low", "medium", "high", "xhigh", "max"], "Claude Code's levels, not Cora's three");
  assert.deepEqual(claude["claude/claude-haiku-5-5"], ["off", "low", "medium", "high"], "a model Claude Code lets switch off says so");
  assert.deepEqual((await f.app.llm.capabilities("claude/claude-sonnet-5-5")).efforts, ["low", "medium", "high", "xhigh", "max"], "a previously saved Claude model absent from live list still retains Claude Code 2.1 effort levels");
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

test("Claude live catalog surfaces new models (Opus 5.6, Sonnet 5.6) and POST /api/models/refresh forces live discovery", async (t) => {
  const cli = fakeCli();
  const f = await knowledgeWorld({ claudeBin: cli.claude, codexBin: cli.codex, grokBin: cli.grok, museBin: cli.muse, codexModelsFile: cli.models });
  t.after(() => f.close());

  // Without a connected account, Claude falls back to its built-in models.
  const withoutAccount = (await f.app.llm.listModels({ fresh: true })).filter((model) => model.provider === "claude");
  assert.ok(withoutAccount.some((model) => model.id === "claude/claude-opus-5-5"), "fallback list answers when no account is connected");

  const claudeAccount = f.app.store.createSubscription({ provider: "claude", label: "Claude", connectedBy: { id: f.alice.user.id, name: "Alice" } });
  f.app.store.updateSubscription(claudeAccount.id, { status: "ready" });
  const codexAccount = f.app.store.createSubscription({ provider: "codex", label: "Codex", connectedBy: { id: f.alice.user.id, name: "Alice" } });
  f.app.store.updateSubscription(codexAccount.id, { status: "ready" });

  // Cached raw-id labels and dirty [1m] entries written by older versions are cleaned immediately.
  writeFileSync(join(f.app.store.home, "model-catalogs.json"), JSON.stringify({
    claude: {
      account: claudeAccount.id,
      at: Date.now(),
      models: [
        { name: "claude-opus-5-6[1m]", label: "Opus 1M" },
        { name: "claude-opus-5-6", label: "claude-opus-5-6", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { name: "claude-sonnet-5-6", label: "claude-sonnet-5-6", efforts: ["low", "medium", "high", "xhigh", "max"] },
      ],
    },
  }));
  f.app.subscriptions.catalogs = null;
  f.app.llm.forgetModels();
  const fromDisk = (await f.app.llm.listModels()).filter((model) => model.provider === "claude");
  assert.deepEqual(fromDisk.map((model) => [model.id, model.label]), [
    ["claude/claude-opus-5-6", "Opus 5.6"],
    ["claude/claude-sonnet-5-6", "Sonnet 5.6"],
  ]);

  // Simulate Claude Code upgrading and serving Opus 5.6 + Sonnet 5.6 + Fable 5.2 + Haiku 5.5 live.
  const levels = ["low", "medium", "high", "xhigh", "max"];
  cli.set({
    claudeModels: [
      { value: "default", resolvedModel: "claude-opus-5-6", supportsEffort: true, supportedEffortLevels: levels, supportsThinkingOff: false },
      { value: "claude-opus-5-6[1m]", resolvedModel: "claude-opus-5-6", supportsEffort: true, supportedEffortLevels: levels, supportsThinkingOff: false },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-6", supportsEffort: true, supportedEffortLevels: levels, supportsThinkingOff: false },
      { value: "fable", resolvedModel: "claude-fable-5-2", supportsEffort: true, supportedEffortLevels: levels, supportsThinkingOff: false },
      { value: "haiku", resolvedModel: "claude-haiku-5-5", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"], supportsThinkingOff: true },
    ],
  });

  // Warm the cache first so codex is already cached.
  await f.app.llm.listModels({ fresh: true });
  const beforeClaudeCalls = cli.calls().filter((call) => call.flavor === "claude-catalog").length;
  const beforeCodexCalls = cli.calls().filter((call) => call.flavor === "codex-catalog").length;

  // Now simulate a brand-new model appearing on Claude and refresh ONLY Claude via POST /api/models/refresh.
  cli.set({
    claudeModels: [
      { value: "default", resolvedModel: "claude-opus-5-6", supportsEffort: true, supportedEffortLevels: levels, supportsThinkingOff: false },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-6", supportsEffort: true, supportedEffortLevels: levels, supportsThinkingOff: false },
      { value: "haiku-next", resolvedModel: "claude-haiku-5-6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"], supportsThinkingOff: true },
    ],
  });
  const refresh = await f.request(f.alice, "/api/models/refresh", { method: "POST", body: { harness: "claude" } });
  assert.equal(refresh.status, 200);
  const refreshedClaude = refresh.data.models.filter((model) => model.provider === "claude");
  assert.deepEqual(refreshedClaude.map((model) => [model.id, model.label]), [
    ["claude/claude-opus-5-6", "Opus 5.6"],
    ["claude/claude-sonnet-5-6", "Sonnet 5.6"],
    ["claude/claude-haiku-5-6", "Haiku 5.6"],
  ]);
  assert.equal(cli.calls().filter((call) => call.flavor === "claude-catalog").length, beforeClaudeCalls + 1, "Claude CLI queried once on targeted refresh");
  assert.equal(cli.calls().filter((call) => call.flavor === "codex-catalog").length, beforeCodexCalls, "Codex CLI not re-queried on Claude-only refresh");

  // Non-owner authenticated user can also trigger POST /api/models/refresh when configuring an agent.
  const memberRefresh = await f.request(f.bob, "/api/models/refresh", { method: "POST", body: { harness: "claude" } });
  assert.equal(memberRefresh.status, 200);
  assert.ok(memberRefresh.data.models.some((model) => model.id === "claude/claude-opus-5-6"));
});
