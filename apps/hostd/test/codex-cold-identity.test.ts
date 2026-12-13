import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readCodexRolloutRateLimits } from "../src/usage.ts";

test("cold login ignores older anonymous files even with a tied or future mtime and a later append", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hp-cold-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sessions = join(dir, "sessions");
  mkdirSync(sessions);
  const file = join(sessions, "rollout-old.jsonl");
  const auth = join(dir, "auth.json");
  const change = new Date("2025-01-01T00:00:00Z");
  const future = new Date("2026-01-01T00:00:00Z");
  const line = (timestamp: Date, account_id?: string) => JSON.stringify({
    type: "token_count", timestamp, rate_limits: { account_id, primary: { used_percent: 100 } },
  });
  writeFileSync(file, line(future));
  const created = statSync(file).birthtimeMs;
  await t.waitFor(() => {
    writeFileSync(auth, JSON.stringify({ tokens: { account_id: "current" } }));
    utimesSync(auth, change, change);
    assert.ok(statSync(auth).ctimeMs > created);
  });
  const read = () => readCodexRolloutRateLimits(dir, { accountId: "current" });
  for (const time of [change, future]) {
    writeFileSync(file, `${line(time)}\n{}\n`);
    utimesSync(file, time, time);
    assert.deepEqual(await read(), []);
  }
  writeFileSync(file, line(future, "current"));
  utimesSync(file, future, future);
  assert.equal((await read())[0]?.usedPct, 100);
});
