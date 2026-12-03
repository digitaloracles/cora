import assert from "node:assert/strict";
import { test } from "node:test";
import { LLM, machineAvailable } from "../src/llm.js";

// NOT-189: with no card a local model runs in the machine's own memory, so the panel measures what fits on it.

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                              100000.
Pages active:                            500000.
Pages inactive:                          200000.
Pages speculative:                        50000.
`;

test("what a model could take of the machine's memory: on Linux what the system has available, on a Mac also what it hands back at once", async () => {
  assert.equal(await machineAvailable({ platform: "linux", run: async () => assert.fail("no vm_stat on Linux"), free: () => 8 * 1024 ** 3 }), 8192);
  assert.equal(await machineAvailable({ platform: "darwin", run: async () => VM_STAT, free: () => 1024 ** 3 }), Math.round((350000 * 16384) / 1048576),
    "free, inactive and speculative pages: free memory alone leaves most of a Mac out");
  assert.equal(await machineAvailable({ platform: "darwin", run: async () => "", free: () => 2 * 1024 ** 3 }), 2048, "without vm_stat, what the system calls free");
});

test("the machine report says how much of the machine is free when there is no card to run models on", async () => {
  const llm = new LLM({ ollamaUrl: "http://127.0.0.1:11434" });
  llm.ollamaHostList = () => [{ url: "http://127.0.0.1:11434", local: true }];
  llm.ollamaReport = async (host) => ({ ...host, reachable: true, version: "0.40.19", models: [], loaded: [] });
  const report = await llm.hardware();
  if (report.gpus.length) return;
  assert.ok(report.machine.free > 0, "a number of MiB");
  assert.ok(report.machine.free <= report.machine.ram, "never more than the machine has");
});
