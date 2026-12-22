/**
 * How long a model thinks, as each harness says it for each model. The levels are the
 * harness's own words (Claude Code's xhigh, Codex's ultra, Pi's off), kept in one order so
 * a level a model lacks moves to its nearest neighbour instead of being sent as it is.
 */
export const EFFORT_LADDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/** Every level an agent may hold: the ladder, "off" (Pi and dsh's "none"), and "" for the harness's own default. */
export const EFFORTS = ["", "off", ...EFFORT_LADDER];

/** What the panel offers for a model whose harness does not say: the three levels every harness took before. */
export const GENERIC_EFFORTS = ["low", "medium", "high"];

const rank = (level) => (level === "off" ? 0 : EFFORT_LADDER.indexOf(level));

/** The known levels of a list, in ladder order, without repeats. */
export function orderEfforts(levels) {
  const seen = new Set();
  return (Array.isArray(levels) ? levels : [])
    .map((level) => String(level || "").trim().toLowerCase())
    .filter((level) => EFFORTS.includes(level) && level && !seen.has(level) && seen.add(level))
    .sort((a, b) => rank(a) - rank(b));
}

/**
 * The level a run sends for a model: the one asked when the model has it, else the closest
 * one above, else the closest below. An empty list means the model has no level to set; an
 * unknown list (not an array) lets a generic level through as it is.
 */
export function clampEffort(levels, wanted) {
  const level = String(wanted || "");
  if (!level || !EFFORTS.includes(level)) return "";
  if (!Array.isArray(levels)) return GENERIC_EFFORTS.includes(level) ? level : level === "minimal" ? "low" : rank(level) > rank("high") ? "high" : "";
  if (!levels.length) return "";
  if (levels.includes(level)) return level;
  const twin = level === "off" ? "none" : level === "none" ? "off" : "";
  if (twin && levels.includes(twin)) return twin;
  const index = rank(level);
  const above = levels.filter((item) => rank(item) > index).sort((a, b) => rank(a) - rank(b));
  if (above.length) return above[0];
  return [...levels].sort((a, b) => rank(b) - rank(a))[0];
}

export const CLAUDE_MODEL_ID = /^claude-[\w.-]+$/;

/** Human label for a resolved Claude model id (e.g. claude-opus-5-6 -> "Opus 5.6"). */
export function claudeLabel(name) {
  const raw = String(name || "").trim();
  const versioned = /^claude-([a-z]+)-(\d+)-(\d+)(?:-(.+))?$/i.exec(raw);
  if (versioned) {
    const family = `${versioned[1][0].toUpperCase()}${versioned[1].slice(1).toLowerCase()}`;
    return `${family} ${versioned[2]}.${versioned[3]}${versioned[4] ? ` ${versioned[4]}` : ""}`;
  }
  const single = /^claude-([a-z]+)-(\d+)(?:-(.+))?$/i.exec(raw);
  if (single) {
    const family = `${single[1][0].toUpperCase()}${single[1].slice(1).toLowerCase()}`;
    return `${family} ${single[2]}${single[3] ? ` ${single[3]}` : ""}`;
  }
  const bare = /^claude-([a-z0-9-]+)$/i.exec(raw);
  if (bare) {
    return bare[1].split("-").filter(Boolean).map((part) => `${part[0].toUpperCase()}${part.slice(1)}`).join(" ");
  }
  return raw;
}

/** Filters and normalizes a Claude catalog list, stripping aliases/context variants and formatting labels. */
export function normalizeClaudeModels(models) {
  const seen = new Set();
  const out = [];
  for (const model of Array.isArray(models) ? models : []) {
    const name = String(model?.name || "");
    if (!CLAUDE_MODEL_ID.test(name) || seen.has(name)) continue;
    seen.add(name);
    const label = !model.label || model.label === name ? claudeLabel(name) : String(model.label);
    const entry = { name, label };
    if (Array.isArray(model.efforts)) entry.efforts = orderEfforts(model.efforts);
    if (model.defaultEffort && (!entry.efforts || entry.efforts.includes(model.defaultEffort))) entry.defaultEffort = model.defaultEffort;
    out.push(entry);
  }
  return out;
}

/** Claude Code's answer to `initialize`: every clean model id with its label and effort levels. */
export function claudeEfforts(models) {
  const out = [];
  for (const model of Array.isArray(models) ? models : []) {
    const name = String(model?.resolvedModel || "");
    if (!CLAUDE_MODEL_ID.test(name) || out.some((item) => item.name === name)) continue;
    const efforts = model.supportsEffort === false ? [] : orderEfforts(model.supportedEffortLevels);
    out.push({ name, label: claudeLabel(name), efforts: model.supportsThinkingOff ? ["off", ...efforts] : efforts });
  }
  return out;
}

/** Codex's `debug models` row (also its models_cache.json). */
export function codexEfforts(model) {
  const efforts = orderEfforts((model?.supported_reasoning_levels || []).map((level) => (typeof level === "string" ? level : level?.effort)));
  const fallback = String(model?.default_reasoning_level || "");
  return { efforts, ...(efforts.includes(fallback) ? { defaultEffort: fallback } : {}) };
}

/** Grok Build's models_cache.json entry. */
export function grokEfforts(info) {
  if (info?.supports_reasoning_effort === false) return { efforts: [] };
  const listed = Array.isArray(info?.reasoning_efforts) ? info.reasoning_efforts : [];
  const efforts = orderEfforts(listed.map((level) => level?.value || level?.id));
  const fallback = String(listed.find((level) => level?.default)?.value || info?.reasoning_effort || "");
  return efforts.length ? { efforts, ...(efforts.includes(fallback) ? { defaultEffort: fallback } : {}) } : {};
}

/** Muse Code's `model/list` row over MSP. */
export function museEfforts(model) {
  if (!Array.isArray(model?.variants)) return {};
  const efforts = orderEfforts(model.variants);
  const fallback = String(model.defaultReasoningEffort || "");
  return { efforts, ...(efforts.includes(fallback) ? { defaultEffort: fallback } : {}) };
}

/** Kimi Code's /models row. */
export function kimiEfforts(model) {
  const effort = model?.reasoning?.effort || (model?.think_efforts?.support ? { valid: model.think_efforts.valid_efforts, default: model.think_efforts.default_effort } : null);
  if (!effort) return model?.supports_reasoning === false || model?.reasoning ? { efforts: [] } : {};
  const efforts = orderEfforts(effort.valid);
  const fallback = String(effort.default || "");
  return { efforts, ...(efforts.includes(fallback) ? { defaultEffort: fallback } : {}) };
}

/**
 * The reasoning a Qwen Code session offers for its current model: its `reasoning_effort`
 * option, whose values are the model's own levels. "default" is the CLI's own choice, not a
 * level; the session's current value before any choice is the model's default.
 */
export function qwenEfforts(option) {
  if (!option) return { efforts: [] };
  const values = (option.options || []).flatMap((choice) => ("value" in choice ? [choice.value] : (choice.options || []).map((nested) => nested.value)));
  const efforts = orderEfforts(values.filter((value) => value !== "default"));
  const current = String(option.currentValue || "");
  return { efforts, ...(efforts.includes(current) && current !== "none" ? { defaultEffort: current } : {}) };
}

/**
 * A Mistral Vibe model's thinking levels, as its catalog lists them ("off" for the catalog's
 * "none"): Vibe starts a model on high when it has it, else on its last level.
 */
export function mistralEfforts(levels) {
  const efforts = orderEfforts(levels);
  if (!efforts.length) return { efforts: [] };
  return { efforts, defaultEffort: efforts.includes("high") ? "high" : efforts.at(-1) };
}

const GEMINI_LEVEL = /^(.+)-(low|medium|high|xhigh)$/i;
const GEMINI_LABEL = /^(.+?)\s*\((low|medium|high|xhigh)\)\s*$/i;

/**
 * Antigravity lists one model per thinking level ("Gemini 4 Neon (High)"): Cora shows the
 * model once with its levels, which Antigravity sets as the session's thought_level. A model
 * listed at a single level (GPT-OSS 120B (Medium)) is a model of its own, with none to set.
 */
export function groupGeminiModels(models) {
  const groups = new Map();
  for (const model of models) {
    const id = String(model.name).match(GEMINI_LEVEL);
    const label = String(model.label).match(GEMINI_LABEL);
    const key = id && label && id[2].toLowerCase() === label[2].toLowerCase() ? id[1] : "";
    if (!key) { groups.set(model.name, { ...model, efforts: [] }); continue; }
    const group = groups.get(key) || { name: key, label: label[1], variants: [] };
    group.variants?.push({ id: model.name, level: id[2].toLowerCase(), label: model.label, model });
    groups.set(key, group);
  }
  const out = [];
  for (const group of groups.values()) {
    if (!group.variants) { out.push(group); continue; }
    if (group.variants.length === 1) {
      const [only] = group.variants;
      out.push({ ...only.model, efforts: [] });
      continue;
    }
    const efforts = orderEfforts(group.variants.map((variant) => variant.level));
    out.push({ name: group.name, label: group.label, efforts, defaultEffort: efforts.includes("high") ? "high" : efforts.at(-1) });
  }
  return out;
}

/** A Gemini model id with a level in it, as agents saved it before: its model and its level. */
export function geminiVariant(name) {
  const match = String(name || "").match(GEMINI_LEVEL);
  return match && !/^gpt-oss-/i.test(name) ? { name: match[1], effort: match[2].toLowerCase() } : null;
}

/** The levels Pi takes (pi-ai's thinking levels): Codex's ultra is not one of them. */
export const PI_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
