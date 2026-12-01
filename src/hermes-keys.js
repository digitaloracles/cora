/** Where a Hermes model that is not on this machine's Ollama actually runs. */
export const HERMES_KEY_PROVIDERS = ["ollama", "deepseek", "martllm"];

/** Pi knows how to drive only some of them: MartLLM is a Hermes end. */
const PI_KEY_PROVIDERS = ["ollama", "deepseek"];

/** What each keyed end is called in messages. */
export const HERMES_KEY_LABELS = { ollama: "Ollama", deepseek: "DeepSeek", martllm: "MartLLM" };

export const HERMES_ENDS = {
  // /api/tags is a public catalog: a bad key still gets 200. The key is checked with POST /api/me.
  ollama: { baseUrl: "https://ollama.com/v1", modelsUrl: "https://ollama.com/api/tags", authUrl: "https://ollama.com/api/me" },
  // DeepSeek's OpenAI-compatible root, the one Hermes setup asks for. The path is /chat/completions.
  // /models refuses a key the account does not own.
  deepseek: { baseUrl: "https://api.deepseek.com", modelsUrl: "https://api.deepseek.com/models" },
  // MartLLM, a marketplace with an OpenAI-compatible root. /v1/models is public, so the key is
  // checked with GET /v1/balance, which refuses a missing or wrong key.
  martllm: { baseUrl: "https://api.martllm.com/v1", modelsUrl: "https://api.martllm.com/v1/models", authUrl: "https://api.martllm.com/v1/balance", authMethod: "GET" },
};

export const DEEPSEEK_CATALOG = [
  // Levels as dsh's and Pi's catalog (pi-ai) gives them: V4 Pro has no low.
  { name: "deepseek-flash", label: "DeepSeek V4.1 Flash", vision: true, efforts: ["off", "low", "high", "max"] },
  { name: "deepseek-v4-pro", label: "DeepSeek V4 Pro", vision: false, efforts: ["off", "high", "max"] },
];

/**
 * The key a Hermes or Pi model id needs: ollama, deepseek or (Hermes only) martllm.
 * Empty means this machine's Ollama, which has no key of its own (or, for Pi, an account).
 * `hermes|pi/ollama/<name>`, `hermes|pi/deepseek/<name>` and `hermes/martllm/<vendor>/<name>` are the keyed forms.
 */
export function hermesKeyBackend(model) {
  const parts = String(model || "").split("/");
  if (parts.length < 3) return "";
  if (parts[0] === "hermes") return HERMES_KEY_PROVIDERS.includes(parts[1]) ? parts[1] : "";
  if (parts[0] === "pi") return PI_KEY_PROVIDERS.includes(parts[1]) ? parts[1] : "";
  return "";
}

/** The model name Hermes sends to that endpoint, after `hermes/<backend>/`. */
export function hermesRemoteModel(model) {
  return String(model || "").split("/").slice(2).join("/");
}

/**
 * The key a model id needs: a keyed Hermes end (`hermes/ollama/...`,
 * `hermes/deepseek/...`) or DeepSeek Harness itself (`deepseek/...`), which
 * runs on dsh with the person's DeepSeek key or the space one.
 * Empty means the model runs on the machine, on a subscription, or on the
 * space's own router key.
 */
export function modelKeyBackend(model) {
  const backend = hermesKeyBackend(model);
  if (backend) return backend;
  return String(model || "").split("/")[0] === "deepseek" ? "deepseek" : "";
}
