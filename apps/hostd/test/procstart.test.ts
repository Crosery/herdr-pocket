import { test } from "node:test";
import assert from "node:assert/strict";
import { ProcessStarts, parseEtime, parsePsStarts } from "../src/procstart.ts";

test("ps etime parses on macOS and Linux forms", () => {
  assert.equal(parseEtime("05:07"), (5 * 60 + 7) * 1000);
  assert.equal(parseEtime("  01:02:03"), ((1 * 60 + 2) * 60 + 3) * 1000);
  assert.equal(parseEtime("3-04:05:06"), (((3 * 24 + 4) * 60 + 5) * 60 + 6) * 1000);
  assert.equal(parseEtime("一 11月/30 23:04:20 2026"), undefined);
  assert.equal(parseEtime(""), undefined);
  const now = 1_000_000_000;
  const m = parsePsStarts("  83002      01:00\n  501 2-00:00:00\ngarbage\n", now);
  assert.equal(m.get(83002), now - 60_000);
  assert.equal(m.get(501), now - 2 * 86_400_000);
  assert.equal(m.size, 2);
});

test("start times are looked up once per pid in the background and forgotten when the pid goes", async () => {
  const asked: number[][] = [];
  let learned = 0;
  const starts = new ProcessStarts(
    () => learned++,
    async (pids) => {
      asked.push(pids);
      return pids.filter((p) => p !== 9).map((p) => `${p} 00:10`).join("\n");
    },
    "darwin",
  );
  assert.equal(starts.get(7), undefined);
  starts.observe(new Set([7, 9]));
  await new Promise((r) => setImmediate(r));
  assert.ok(Math.abs(Date.now() - 10_000 - starts.get(7)!) < 2_000);
  assert.equal(starts.get(9), undefined);
  assert.equal(learned, 1);
  starts.observe(new Set([7, 9]));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, [[7, 9]], "known and missing pids are not asked again");
  starts.observe(new Set());
  assert.equal(starts.get(7), undefined);

  const win = new ProcessStarts(() => {}, async () => assert.fail("no ps on Windows"), "win32");
  win.observe(new Set([1]));
  assert.equal(win.get(1), undefined);
});
