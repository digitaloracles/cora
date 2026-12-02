import assert from "node:assert/strict";
import { test } from "node:test";
import { knowledgeWorld } from "./knowledge-fixtures.js";
import { cleanVoiceSpeed } from "../src/store.js";
import { sonioxVoiceFor } from "../src/voice-calls.js";

test("a voice speed is kept between 0.5 and 2, and anything else leaves it to the next level", () => {
  assert.equal(cleanVoiceSpeed(1), 1);
  assert.equal(cleanVoiceSpeed("1.157"), 1.16);
  for (const value of [undefined, null, "", "fast", 0.2, 9]) assert.equal(cleanVoiceSpeed(value), null);
});

test("the space's voice speed and an agent's voice and speed saved in the panel survive and reach the call", async (t) => {
  const f = await knowledgeWorld();
  t.after(() => f.close());
  const calls = f.app.brain.voiceCalls;
  const fallback = calls.speechSpeed({ id: "x", name: "X" });

  const settings = await f.request(f.admin, "/api/settings", { method: "PUT", body: { voiceSpeed: 1 } });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));
  assert.equal(f.app.store.settings.voiceSpeed, 1, "the space keeps the speed it was given");
  const agent = f.app.store.createAgent({ name: "Radix", model: "ollama/test", gender: "male", brainOwnerId: "local-owner", enabled: false, tools: false });
  assert.equal(calls.speechSpeed(f.app.store.agent(agent.id)), 1, "an agent without its own speed speaks at the space's");

  const saved = await f.request(f.admin, `/api/agents/${agent.id}`, { method: "PUT", body: { voice: "Riccardo", voiceSpeed: 1.1 } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const stored = f.app.store.agent(agent.id);
  assert.equal(stored.voice, "Riccardo");
  assert.equal(stored.voiceSpeed, 1.1);
  assert.equal(calls.speechSpeed(stored), 1.1, "the agent's own speed wins over the space's");
  assert.equal(sonioxVoiceFor(stored, f.app.store.agents()), "Riccardo", "the voice picked in the panel is the one it speaks with");

  await f.request(f.admin, `/api/agents/${agent.id}`, { method: "PUT", body: { voiceSpeed: "" } });
  await f.request(f.admin, "/api/settings", { method: "PUT", body: { voiceSpeed: "" } });
  assert.equal(f.app.store.agent(agent.id).voiceSpeed, null);
  assert.equal(f.app.store.settings.voiceSpeed, null);
  assert.equal(calls.speechSpeed(f.app.store.agent(agent.id)), fallback, "cleared, it goes back to the measured default");
});
