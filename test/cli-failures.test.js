import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { kimiLastFailure } from "../src/cli.js";

test("Kimi's own log says why its turn failed when the CLI only says 'See log'", () => {
  const home = mkdtempSync(join(tmpdir(), "cora-kimi-log-"));
  try {
    const logs = join(home, "sessions", "wd", "session-1", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "kimi-code.log"), [
      "2026-12-01T17:54:57.092Z INFO  llm config  turnStep=0.1 provider=openai model=kimi-for-coding",
      '2026-12-01T17:54:58.049Z WARN  llm request failed  turnStep=0.1 model=kimi-code/kimi-for-coding errorName=quota_exhausted errorMessage="You\'ve reached your 5-hour usage limit." statusCode=429',
      "",
    ].join("\n"));
    const reason = kimiLastFailure(home);
    assert.match(reason, /quota_exhausted/);
    assert.match(reason, /5-hour usage limit/);
    assert.match(reason, /429/);
    assert.equal(kimiLastFailure(join(home, "missing")), "");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
