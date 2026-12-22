import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveEfforts } from "../src/llm.js";
import { dshPatch } from "../src/cli.js";
import { clampEffort, claudeEfforts, claudeLabel, codexEfforts, geminiVariant, grokEfforts, groupGeminiModels, kimiEfforts, museEfforts, normalizeClaudeModels } from "../src/reasoning.js";

test("a level a model lacks moves to the nearest one it has, above first; a model without levels gets none", () => {
  assert.equal(clampEffort(["off", "high", "max"], "low"), "high", "DeepSeek V4 Pro has no low");
  assert.equal(clampEffort(["low", "high", "max"], "medium"), "high", "Kimi has no medium");
  assert.equal(clampEffort(["minimal", "low", "medium", "high", "xhigh", "max"], "ultra"), "max", "Muse tops out at max");
  assert.equal(clampEffort(["low", "medium", "high", "xhigh", "max"], "off"), "low", "Claude Code cannot switch thinking off");
  assert.equal(clampEffort(["none", "low", "high"], "off"), "none", "off and none are the same level");
  assert.equal(clampEffort([], "high"), "", "a model with no level is sent none");
  assert.equal(clampEffort(["low", "medium", "high"], ""), "", "Automatic leaves the harness's default");
  assert.equal(clampEffort(undefined, "medium"), "medium", "a model nobody described keeps the generic levels");
  assert.equal(clampEffort(undefined, "xhigh"), "high");
  assert.equal(clampEffort(["low", "high"], "bogus"), "");
});

test("each harness's catalog row gives the model's own levels and default, as the real CLIs answer", () => {
  // Claude Code 2.1.355, control_request initialize: clean resolved ids, readable labels, aliases/1m folded.
  assert.deepEqual(claudeEfforts([
    { value: "default", resolvedModel: "claude-opus-5-6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"], supportsThinkingOff: false },
    { value: "claude-opus-5-6[1m]", resolvedModel: "claude-opus-5-6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"], supportsThinkingOff: false },
    { value: "claude-sonnet-5-6[1m]", resolvedModel: "claude-sonnet-5-6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"], supportsThinkingOff: false },
    { value: "claude-fable-5-2[1m]", resolvedModel: "claude-fable-5-2", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"], supportsThinkingOff: false },
    { value: "opus", resolvedModel: "claude-opus-5-6", supportedEffortLevels: ["low"] },
    { value: "bad", resolvedModel: "claude-opus-5-6[1m]", supportedEffortLevels: ["low"] },
  ]).map((model) => [model.name, model.label, model.efforts.length]), [
    ["claude-opus-5-6", "Opus 5.6", 5],
    ["claude-sonnet-5-6", "Sonnet 5.6", 5],
    ["claude-fable-5-2", "Fable 5.2", 5],
  ]);
  assert.equal(claudeLabel("claude-opus-5-6"), "Opus 5.6");
  assert.equal(claudeLabel("claude-sonnet-5-6"), "Sonnet 5.6");
  assert.equal(claudeLabel("claude-haiku-5-5"), "Haiku 5.5");
  assert.equal(claudeLabel("claude-opus-6"), "Opus 6");
  assert.deepEqual(normalizeClaudeModels([
    { name: "claude-opus-5-6[1m]", label: "Opus 1M" },
    { name: "claude-opus-5-6", label: "claude-opus-5-6", efforts: ["low", "max"] },
    { name: "claude-sonnet-5-6", label: "", efforts: ["low", "high"] },
    { name: "claude-opus-5-6", label: "Duplicate" },
  ]), [
    { name: "claude-opus-5-6", label: "Opus 5.6", efforts: ["low", "max"] },
    { name: "claude-sonnet-5-6", label: "Sonnet 5.6", efforts: ["low", "high"] },
  ]);
  // Codex 0.172 `debug models`.
  assert.deepEqual(codexEfforts({ default_reasoning_level: "low", supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"].map((effort) => ({ effort, description: "" })) }),
    { efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low" });
  // Grok Build 1.0.92 models_cache.json, listed highest first.
  assert.deepEqual(grokEfforts({ supports_reasoning_effort: true, reasoning_effort: "high", reasoning_efforts: [{ value: "high", default: true }, { value: "medium" }, { value: "low" }] }),
    { efforts: ["low", "medium", "high"], defaultEffort: "high" });
  // Muse Code 1.4.25 model/list.
  assert.deepEqual(museEfforts({ variants: ["minimal", "low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: "max" }), { efforts: ["minimal", "low", "medium", "high", "xhigh", "max"], defaultEffort: "max" });
  assert.deepEqual(museEfforts({ variants: "unknown" }), {});
  // Kimi Code /models: a model with levels, one that always thinks with none to set.
  assert.deepEqual(kimiEfforts({ supports_reasoning: true, reasoning: { type: "only", effort: { valid: ["low", "high", "max"], default: "max" } } }), { efforts: ["low", "high", "max"], defaultEffort: "max" });
  assert.deepEqual(kimiEfforts({ supports_reasoning: true, reasoning: { type: "only" } }), { efforts: [] });
});

test("Antigravity's one-model-per-level list becomes one model with its levels; a single-level model stays itself", () => {
  const listed = [
    ["gemini-4-neon-high", "Gemini 4 Neon (High)"], ["gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)"], ["gemini-4-neon-medium", "Gemini 4 Neon (Medium)"], ["gemini-4-neon-low", "Gemini 4 Neon (Low)"],
    ["gemini-4-carbon-medium", "Gemini 4 Carbon (Medium)"], ["gemini-4-carbon-high", "Gemini 4 Carbon (High)"], ["gemini-4-carbon-low", "Gemini 4 Carbon (Low)"],
    ["gemini-pro-orchestrator", "Orchestrator (Carbon)"], ["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"],
  ].map(([name, label]) => ({ name, label }));
  assert.deepEqual(groupGeminiModels(listed), [
    { name: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
    { name: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "high" },
    { name: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", efforts: [] },
    { name: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)", efforts: [] },
  ]);
  assert.deepEqual(geminiVariant("gemini-4-neon-xhigh"), { name: "gemini-4-neon", effort: "xhigh" });
  assert.equal(geminiVariant("gpt-oss-120b-medium"), null);
});

test("Hermes, Pi and the routers take the levels of the model behind them", () => {
  const models = deriveEfforts([
    { id: "kimi/k3", provider: "kimi", efforts: ["low", "high", "max"], defaultEffort: "high" },
    { id: "codex/gpt-6-sol", provider: "codex", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "medium" },
    { id: "ollama/mistral-large-4:cloud", provider: "ollama", thinking: true },
    { id: "ollama/bge-m3", provider: "ollama", thinking: false },
    { id: "orcarouter/anthropic/claude-fable-5", provider: "orcarouter", reasoning: true },
    { id: "orcarouter/meta/llama-5", provider: "orcarouter", reasoning: false },
    { id: "deepseek/deepseek-v4-pro", provider: "deepseek" },
    { id: "hermes/deepseek/deepseek-v4-pro", provider: "hermes", backend: "deepseek" },
    { id: "hermes/kimi/k3", provider: "hermes", backend: "kimi" },
    { id: "hermes/mistral-large-4:cloud", provider: "hermes" },
    { id: "hermes/orcarouter/anthropic/claude-fable-5", provider: "hermes" },
    { id: "pi/openai-codex/gpt-6-sol", provider: "pi" },
    { id: "pi/deepseek/deepseek-flash", provider: "pi", backend: "deepseek" },
    { id: "pi/ollama/bge-m3", provider: "pi", backend: "ollama" },
  ]);
  const levels = Object.fromEntries(models.map((model) => [model.id, [model.efforts, model.defaultEffort]]));
  assert.deepEqual(levels["ollama/mistral-large-4:cloud"], [["low", "medium", "high"], undefined]);
  assert.deepEqual(levels["ollama/bge-m3"], [[], undefined]);
  assert.deepEqual(levels["orcarouter/anthropic/claude-fable-5"][0], ["low", "medium", "high"]);
  assert.deepEqual(levels["orcarouter/meta/llama-5"][0], []);
  assert.deepEqual(levels["deepseek/deepseek-v4-pro"][0], ["off", "high", "max"]);
  assert.deepEqual(levels["hermes/deepseek/deepseek-v4-pro"][0], ["none", "high", "max"], "Hermes calls off none");
  assert.deepEqual(levels["hermes/kimi/k3"], [["low", "high", "max"], "high"]);
  assert.deepEqual(levels["hermes/mistral-large-4:cloud"][0], ["low", "medium", "high"]);
  assert.deepEqual(levels["hermes/orcarouter/anthropic/claude-fable-5"][0], ["low", "medium", "high"]);
  assert.deepEqual(levels["pi/openai-codex/gpt-6-sol"], [["low", "medium", "high", "xhigh", "max"], "medium"], "Pi has no ultra");
  assert.deepEqual(levels["pi/deepseek/deepseek-flash"][0], ["off", "low", "high", "max"]);
  assert.deepEqual(levels["pi/ollama/bge-m3"][0], []);
});

test("dsh is told DeepSeek's own level, never a translated one", () => {
  assert.match(dshPatch({ model: "deepseek-v4-pro", effort: "high", workDir: "/tmp/w" }), /reasoningEffort: high/);
  assert.doesNotMatch(dshPatch({ model: "deepseek-v4-pro", effort: "xhigh", workDir: "/tmp/w" }), /reasoningEffort/);
});
