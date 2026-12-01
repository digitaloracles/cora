import { test } from "node:test";
import assert from "node:assert/strict";
import { spokenKeys } from "../src/thread-topics.js";

test("spoken keys: a key said aloud counts as speech recognition writes it, a spaced one only when a thread has it", () => {
  const map = { topic: ["NOT-101"], owners: new Map([["NOT-43", [{ id: "t43" }]]]) };
  assert.deepEqual(spokenKeys("Primo, guarda NOT-43", map), ["NOT-43"]);
  assert.deepEqual(spokenKeys("passa a not 43 e poi a Not-101", map), ["NOT-43", "NOT-101"], "in the order said");
  assert.deepEqual(spokenKeys("ci sentiamo alle 12 30, forfettario 85 mila", map), []);
  assert.deepEqual(spokenKeys("ref 73 per favore", map), [], "a spaced key no thread has is not a key");
  assert.deepEqual(spokenKeys("REF-73 per favore", map), ["REF-73"], "a written key is a key");
  assert.deepEqual(spokenKeys("", map), []);
});
