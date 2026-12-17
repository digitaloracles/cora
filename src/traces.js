import { randomBytes } from "node:crypto";
import { emptyMeter, mergeMeter } from "./usage.js";

/** A task can run for hours: the trace keeps the latest steps, and saves them as it goes. */
const MAX_STEPS = 300;
const SAVE_EVERY_MS = 30000;
const MAX_TEXT = 20000;
const MAX_ARGS = 8000;

function clip(value, max = MAX_TEXT) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}… [+${text.length - max} caratteri]` : text;
}

function clipArgs(args) {
  const json = JSON.stringify(args ?? {});
  return json.length > MAX_ARGS ? { _troncato: clip(json, MAX_ARGS) } : args ?? {};
}

/**
 * What an agent saw, thought and did in one turn: the prompt, its reasoning
 * (when the model exposes it), every tool call with its result, the answer.
 * Saved in SQLite for the panel and streamed live while the turn runs.
 */
export class Traces {
  constructor({ store, emit = () => {}, exporter = null }) {
    this.store = store;
    this.emit = emit;
    // Finished turns also go to an OpenTelemetry collector, when one is configured (src/otel.js).
    this.exporter = exporter;
    this.live = new Map();
  }

  start({ agentId, kind, channelId = null, model = "", system = "", prompt = "", requestOrigin = null, turnId = "", attemptIndex = 0, parentTraceId = "", primaryModel = "", isFallback = false, fallbackReason = "" }) {
    const trace = new Trace(this, { agentId, kind, channelId, model, system: clip(system, 120000), prompt: clip(prompt, 120000), requestOrigin, turnId: String(turnId || ""), attemptIndex: Math.max(0, Number(attemptIndex) || 0), parentTraceId: String(parentTraceId || ""), primaryModel: String(primaryModel || model || ""), isFallback: Boolean(isFallback), fallbackReason: clip(fallbackReason, 400) });
    this.live.set(trace.id, trace);
    this.store.saveTrace(trace);
    this.emit({ type: "trace", event: "start", trace: trace.summary() });
    return trace;
  }

  /** A trace by id, including one that is still running. */
  get(id) {
    const live = this.live.get(id);
    return live ? live.full() : this.store.trace(id);
  }
}

class Trace {
  constructor(owner, fields) {
    this.owner = owner;
    this.id = `tr_${randomBytes(8).toString("hex")}`;
    this.startedAt = new Date().toISOString();
    this.endedAt = null;
    this.status = "running";
    this.steps = [];
    this.output = "";
    this.error = "";
    this.dropped = 0;
    // What the turn cost, added up over every model call it made.
    this.tokensIn = 0;
    this.tokensOut = 0;
    this.meter = emptyMeter();
    // The goal this turn worked toward, when it had one.
    this.goal = "";
    this.turnId = "";
    this.attemptIndex = 0;
    this.parentTraceId = "";
    this.primaryModel = "";
    this.isFallback = false;
    this.fallbackReason = "";
    this.savedAt = Date.now();
    this.toolNames = new Set();
    Object.assign(this, fields);
    if (!this.turnId) this.turnId = this.id;
    if (!this.primaryModel) this.primaryModel = this.model || "";
  }

  /** Count what a model call used. Harnesses that report nothing leave this at zero. */
  spent(usage) {
    if (!usage) return;
    this.tokensIn += Number(usage?.in) || 0;
    this.tokensOut += Number(usage?.out) || 0;
    mergeMeter(this.meter, usage.meter);
    this.owner.store.saveTrace(this);
    this.savedAt = Date.now();
    this.owner.emit({ type: "trace", event: "usage", trace: this.summary() });
  }

  add(step) {
    if (this.status !== "running") return;
    const entry = { at: Date.now(), ...step };
    if (entry.text !== undefined) entry.text = clip(entry.text);
    if (entry.result !== undefined) entry.result = clip(entry.result);
    if (entry.args !== undefined) entry.args = clipArgs(entry.args);
    if (this.planTask) {
      entry.planTask = this.planTask;
      // The plan step keeps where this step sits in the turn, and reads it from here.
      this.owner.store.plans.record(this.id, this.planTask, entry, this.steps.length + this.dropped);
    }
    this.steps.push(entry);
    if (this.steps.length > MAX_STEPS) {
      const gone = this.steps.shift();
      if (gone.planTask) this.owner.store.plans.keep(this.id, this.dropped, gone);
      this.dropped += 1;
    }
    this.owner.emit({ type: "trace", event: "step", traceId: this.id, agentId: this.agentId, channelId: this.channelId, step: entry });
    // Saved along the way, so a restart in the middle of a long task knows where it was.
    // A tool used for the first time is saved at once: after a restart, a turn that has started working is resumed.
    const firstUse = entry.type === "tool" && !this.toolNames.has(entry.name);
    if (firstUse) this.toolNames.add(entry.name);
    if (firstUse || Date.now() - this.savedAt > SAVE_EVERY_MS) {
      this.savedAt = Date.now();
      try { this.owner.store.saveTrace(this); } catch {}
    }
  }

  finish({ status, output = "", error = "" }) {
    if (this.status !== "running") return;
    this.status = status;
    this.output = clip(output);
    this.error = clip(error, 2000);
    this.endedAt = new Date().toISOString();
    this.owner.live.delete(this.id);
    this.owner.store.saveTrace(this);
    this.owner.emit({ type: "trace", event: "end", trace: this.summary() });
    try { this.owner.exporter?.add(this.finished()); } catch {}
  }

  /** What an exporter needs of a finished turn: no system prompt, which never leaves. */
  finished() {
    return { ...this.summary(), output: this.output, steps: this.steps, dropped: this.dropped, requestOrigin: this.requestOrigin || null };
  }

  summary() {
    return {
      id: this.id, agentId: this.agentId, kind: this.kind, channelId: this.channelId, model: this.model,
      startedAt: this.startedAt, endedAt: this.endedAt, status: this.status, stepCount: this.steps.length + this.dropped,
      tokensIn: this.tokensIn, tokensOut: this.tokensOut, meter: structuredClone(this.meter), goal: this.goal,
      tools: [...new Set(this.steps.filter((step) => step.type === "tool").map((step) => step.name))],
      turnId: this.turnId || this.id, attemptIndex: this.attemptIndex || 0, parentTraceId: this.parentTraceId || "",
      primaryModel: this.primaryModel || this.model || "", isFallback: Boolean(this.isFallback), fallbackReason: this.fallbackReason || "",
      output: this.output.slice(0, 240), error: this.error,
    };
  }

  full() {
    return { ...this.summary(), output: this.output, system: this.system, prompt: this.prompt, steps: this.steps, requestOrigin: this.requestOrigin || null };
  }
}

/** Stand-in when nothing records traces. */
export const NO_TRACE = { id: null, add() {}, finish() {}, spent() {} };
