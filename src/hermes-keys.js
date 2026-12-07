/** Where a Hermes model that is not on this machine's Ollama actually runs. */
export const HERMES_KEY_PROVIDERS = ["ollama", "deepseek", "martllm", "mistral"];

/** Pi knows how to drive only some of them: MartLLM and Mistral are Hermes ends. */
const PI_KEY_PROVIDERS = ["ollama", "deepseek"];

/** What each keyed end is called in messages. */
export const HERMES_KEY_LABELS = { ollama: "Ollama", deepseek: "DeepSeek", martllm: "MartLLM", mistral: "Mistral" };

export const HERMES_ENDS = {
  // /api/tags is a public catalog: a bad key still gets 200. The key is checked with POST /api/me.
  ollama: { baseUrl: "https://ollama.com/v1", modelsUrl: "https://ollama.com/api/tags", authUrl: "https://ollama.com/api/me" },
  // DeepSeek's OpenAI-compatible root, the one Hermes setup asks for. The path is /chat/completions.
  // /models refuses a key the account does not own.
  deepseek: { baseUrl: "https://api.deepseek.com", modelsUrl: "https://api.deepseek.com/models" },
  // MartLLM, a marketplace with an OpenAI-compatible root. /v1/models is public, so the key is
  // checked with GET /v1/balance, which refuses a missing or wrong key.
  martllm: { baseUrl: "https://api.martllm.com/v1", modelsUrl: "https://api.martllm.com/v1/models", authUrl: "https://api.martllm.com/v1/balance", authMethod: "GET" },
  // Mistral's OpenAI-compatible API (La Plateforme). /models answers only a key it knows, with each model's capabilities.
  mistral: { baseUrl: "https://api.mistral.ai/v1", modelsUrl: "https://api.mistral.ai/v1/models" },
};

export const DEEPSEEK_CATALOG = [
  // Levels as dsh's and Pi's catalog (pi-ai) gives them: V4 Pro has no low.
  { name: "deepseek-flash", label: "DeepSeek V4.1 Flash", vision: true, efforts: ["off", "low", "high", "max"] },
  { name: "deepseek-v4-pro", label: "DeepSeek V4 Pro", vision: false, efforts: ["off", "high", "max"] },
];

/**
 * The key a Hermes or Pi model id needs: ollama or deepseek (either), or MartLLM and Mistral
 * (Hermes only). Empty means this machine's Ollama, which has no key of its own (or, for Pi,
 * an account). `hermes|pi/ollama/<name>`, `hermes|pi/deepseek/<name>`,
 * `hermes/martllm/<vendor>/<name>` and `hermes/mistral/<name>` are the keyed forms.
 */
export function hermesKeyBackend(model) {
  const parts = String(model || "").split("/");
  if (parts.length < 3) return "";
  if (parts[0] === "hermes") return HERMES_KEY_PROVIDERS.includes(parts[1]) ? parts[1] : "";
  if (parts[0] === "pi") return PI_KEY_PROVIDERS.includes(parts[1]) ? parts[1] : "";
  return "";
}

/**
 * The models a Mistral key can run with tools, from its /v1/models: chat models that call
 * functions, not deprecated, with at least `minContext` tokens when Mistral says how many. One
 * row per model: Mistral lists each one again under every alias, and the shortest `-latest`
 * alias (`mistral-large-latest`) is the one that keeps following its family.
 */
export function mistralKeyModels(data, { minContext = 0 } = {}) {
  const groups = new Map();
  for (const model of Array.isArray(data?.data) ? data.data : []) {
    const id = String(model?.id || "");
    if (!/^[\w.:-]{1,100}$/.test(id)) continue;
    const caps = model.capabilities || {};
    if (caps.completion_chat !== true || caps.function_calling !== true || model.deprecation || model.archived) continue;
    const context = Number(model.max_context_length) || 0;
    if (minContext && context && context < minContext) continue;
    const family = String(model.name || id);
    const ids = [id, ...(Array.isArray(model.aliases) ? model.aliases.map(String) : [])].filter((name) => /^[\w.:-]{1,100}$/.test(name));
    const latest = ids.filter((name) => name.endsWith("-latest")).sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
    const name = latest || (ids.includes(family) ? family : id);
    if (!groups.has(family)) groups.set(family, { name, label: name, vision: caps.vision === true, ...(context ? { context } : {}) });
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** What Hermes offers on Mistral before a space key has listed the account's own models. */
export const MISTRAL_CATALOG = [
  { name: "mistral-large-latest", label: "Mistral Large", vision: true },
  { name: "mistral-medium-latest", label: "Mistral Medium", vision: true },
  { name: "mistral-small-latest", label: "Mistral Small", vision: true },
  { name: "codestral-latest", label: "Codestral", vision: false },
];

/** The model name Hermes sends to that endpoint, after `hermes/<backend>/`. */
export function hermesRemoteModel(model) {
  return String(model || "").split("/").slice(2).join("/");
}

/** Where DeepSeek Harness runs a model besides DeepSeek's own API, as Hermes does: `deepseek/<place>/<model>`. */
export const DSH_PLACES = ["ollama", "martllm", "mistral", "orcarouter"];

/** The place a DeepSeek Harness id runs on: DeepSeek's API (`deepseek/<model>`) or one of {@link DSH_PLACES}. */
export function dshPlace(model) {
  const parts = String(model || "").split("/");
  if (parts[0] !== "deepseek") return "";
  if (parts[1] === "custom" && parts.length >= 4 && /^ep_[a-f0-9]{12}$/.test(parts[2])) return "custom";
  return parts.length > 2 && DSH_PLACES.includes(parts[1]) ? parts[1] : "deepseek";
}

/**
 * The key a model id needs: a keyed Hermes end (`hermes/ollama/...`,
 * `hermes/deepseek/...`, `hermes/martllm/...`, `hermes/mistral/...`) or DeepSeek Harness
 * (`deepseek/...`), which runs on dsh with the person's key or the space one for its place:
 * DeepSeek, Ollama Cloud, MartLLM or Mistral. Empty means the model runs on the machine, on a
 * subscription, or on the space's own router key (OrcaRouter, for Hermes and dsh alike).
 */
export function modelKeyBackend(model) {
  const backend = hermesKeyBackend(model);
  if (backend) return backend;
  const place = dshPlace(model);
  return place === "orcarouter" || place === "custom" ? "" : place;
}
