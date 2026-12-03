import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LOCAL_CATALOG } from "./ollama-setup.js";

const DAY = 86_400_000;
const RETRY = 3_600_000;
const TOKENS = { K: 1024, M: 1024 * 1024 };
const BYTES = { KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 };
const CAPABILITIES = new Set(["tools", "vision", "thinking", "embedding", "audio", "cloud"]);
// The size badges of a family ("0.8b", "270m", "e4b", "8x7b"); pulls are written in capitals ("28.2M").
const SIZE_BADGE = /^(?:e?\d+(?:\.\d+)?[mb]|\d+x\d+(?:\.\d+)?b)$/;
const CLOUD_TAG = /(^|[:-])cloud$/;

// The models picked by hand before the library was read: they keep their description, and they are
// what the panel suggests when Ollama's own picks do not fit.
const CURATED = new Map(LOCAL_CATALOG.map((model) => [model.name, model]));
const FIXED = LOCAL_CATALOG.map((model) => ({ ...model, curated: true }));

const text = (html) => String(html).replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&#39;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

/** A context window as the library writes it: "256K" is 262144 tokens, "1M" 1048576. */
export function contextTokens(value) {
  const match = /^(\d+(?:\.\d+)?)\s*([KM])$/i.exec(String(value || "").trim());
  return match ? Math.round(Number(match[1]) * TOKENS[match[2].toUpperCase()]) : 0;
}

/** A tag's download: "17GB - 20GB" is a tag built differently for different machines, "-" one that only runs in the cloud. */
export function downloadSize(value) {
  const sizes = [...String(value || "").matchAll(/(\d+(?:\.\d+)?)\s*(KB|MB|GB|TB)/gi)].map(([, amount, unit]) => Math.round(Number(amount) * BYTES[unit.toUpperCase()]));
  return sizes.length ? { min: Math.min(...sizes), max: Math.max(...sizes) } : null;
}

/** The families of ollama.com/library, in its order (the most pulled first): what each can do, its sizes, when it last changed. */
export function parseLibrary(html) {
  const families = new Map();
  for (const item of String(html).split(/<li\b/).slice(1)) {
    const name = /href="\/library\/([^"/?#:]+)"/.exec(item)?.[1];
    if (!name || families.has(name)) continue;
    const words = [...item.matchAll(/<span\b[^>]*>([^<]*)<\/span>/g)].map(([, word]) => word.trim()).filter(Boolean);
    const can = new Set(words.filter((word) => CAPABILITIES.has(word)));
    families.set(name, {
      name,
      tools: can.has("tools"), vision: can.has("vision"), thinking: can.has("thinking"), cloud: can.has("cloud"),
      sizes: [...new Set(words.filter((word) => SIZE_BADGE.test(word)))],
      updated: /title="([A-Z][a-z]{2} \d{1,2}, \d{4}[^"]*)"/.exec(item)?.[1] || "",
    });
  }
  return [...families.values()];
}

/** The tags a family's page lists, each with its download, context and inputs. */
export function parseFamily(html, name) {
  const rows = new Map();
  for (const chunk of String(html).split(`href="/library/${name}:`).slice(1)) {
    const tag = /^([^"]+)"/.exec(chunk)?.[1];
    if (!tag || rows.has(tag)) continue;
    const cells = [...chunk.matchAll(/<p\b[^>]*class="[^"]*col-span-2[^"]*"[^>]*>([\s\S]*?)<\/p>/g)].map(([, cell]) => text(cell));
    // The page writes every row twice, once for phones: the wide copy has the three columns.
    if (cells.length < 3) continue;
    rows.set(tag, { tag, size: downloadSize(cells[0]), context: contextTokens(cells[1]), vision: /image/i.test(cells[2]) });
  }
  return [...rows.values()];
}

/**
 * What of a family can be downloaded here: one model per size the library shows, or its latest when it
 * shows none. Cloud tags, Apple's MLX builds and the other quantizations are left out. A tag built
 * differently for different machines is judged by its biggest build.
 */
export function familyModels(family, rows) {
  const local = rows.filter((row) => row.size && !CLOUD_TAG.test(row.tag) && !/-mlx$/.test(row.tag));
  const picked = family.sizes.length
    ? family.sizes.map((size) => local.find((row) => row.tag === size)).filter(Boolean)
    : local.filter((row) => row.tag === "latest");
  return picked.map((row) => ({
    name: row.tag === "latest" ? family.name : `${family.name}:${row.tag}`,
    size: row.size.max,
    ...(row.size.min < row.size.max ? { sizeMin: row.size.min } : {}),
    context: row.context,
    tools: true,
    ...(row.vision ? { vision: true } : {}),
    ...(family.thinking ? { thinking: true } : {}),
  }));
}

/** The models Ollama itself recommends to run on a machine, with the memory it says each takes. */
export function parseRecommendations(data) {
  return (data?.recommendations || [])
    .filter((item) => Number(item.vram_bytes) > 0 && !CLOUD_TAG.test(String(item.model)))
    .map((item) => ({ name: String(item.model).replace(/:latest$/, ""), vram: Number(item.vram_bytes) }));
}

/** The list the panel offers, in the library's order. */
function assemble(state) {
  const picks = new Map((state.recommendations || []).map((item) => [item.name, item.vram]));
  return (state.order || []).flatMap((name) => (state.families?.[name]?.models || []).map((model) => {
    const curated = CURATED.get(model.name);
    return {
      ...model,
      ...(curated ? { about: curated.about, curated: true } : {}),
      ...(picks.has(model.name) ? { recommended: true, vram: picks.get(model.name) } : {}),
    };
  }));
}

/**
 * The Ollama library, as the panel's list of models to download: read from ollama.com at most once a
 * day and kept on disk, a family's page read again only when the library says it changed. Before the
 * first read, and while ollama.com does not answer, the models picked by hand.
 */
export class OllamaLibrary {
  constructor({ base = "https://ollama.com", file = "", live = true, fetchImpl = (...args) => fetch(...args), now = () => Date.now(), concurrency = 4, onChange = null } = {}) {
    this.base = String(base || "").replace(/\/$/, "");
    this.file = file;
    this.live = Boolean(live && this.base);
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.concurrency = concurrency;
    this.onChange = onChange;
    this.state = this.load();
    this.version = this.state ? 1 : 0;
    this.tried = 0;
    this.reading = null;
  }

  load() {
    if (!this.file) return null;
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      return Array.isArray(data?.order) && data.families ? data : null;
    } catch {
      return null;
    }
  }

  save() {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.state));
      renameSync(`${this.file}.tmp`, this.file);
    } catch {}
  }

  /** The models to offer: asking is what starts a read, when the last one is a day old. */
  catalog() {
    const now = this.now();
    if (this.live && !this.reading && now - (this.state?.at || 0) > DAY && now - this.tried > RETRY) this.refresh().catch(() => {});
    const models = this.state ? assemble(this.state) : [];
    return models.length ? models : FIXED;
  }

  refresh() {
    this.reading ||= this.read().finally(() => { this.reading = null; });
    return this.reading;
  }

  async read() {
    this.tried = this.now();
    const families = parseLibrary(await this.get("/library", "text")).filter((family) => family.tools);
    if (families.length < 10) throw new Error("the Ollama library answered without its models");
    const before = this.state?.families || {};
    const after = {};
    const queue = [...families];
    const worker = async () => {
      for (let family = queue.shift(); family; family = queue.shift()) {
        const old = before[family.name];
        if (old && family.updated && old.updated === family.updated) {
          after[family.name] = old;
          continue;
        }
        try {
          const rows = parseFamily(await this.get(`/library/${encodeURIComponent(family.name)}`, "text"), family.name);
          after[family.name] = { updated: family.updated, models: familyModels(family, rows) };
        } catch {
          // A page that did not answer keeps what it said last time.
          if (old) after[family.name] = old;
        }
      }
    };
    await Promise.all(Array.from({ length: this.concurrency }, worker));
    if (!Object.values(after).some((entry) => entry.models.length)) throw new Error("no page of the Ollama library answered");
    let recommendations = this.state?.recommendations || [];
    try {
      recommendations = parseRecommendations(await this.get("/api/experimental/model-recommendations", "json"));
    } catch {}
    this.state = { at: this.now(), order: families.map((family) => family.name), families: after, recommendations };
    this.version += 1;
    this.save();
    this.onChange?.();
    return assemble(this.state);
  }

  async get(path, kind) {
    const response = await this.fetchImpl(`${this.base}${path}`, {
      headers: { "User-Agent": "Cora (+https://github.com/digitaloracles/cora)", Accept: kind === "json" ? "application/json" : "text/html" },
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return kind === "json" ? response.json() : response.text();
  }
}
