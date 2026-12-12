import test from "node:test";
import assert from "node:assert/strict";
await import("../../../scripts/verify/workspace-resolve-hook.mjs" as string);
const { reconcileMobilePendingSends } = await import("../src/lib/mobileChatDedup.ts");

test("one legacy sent copy disappears only after a single idle echo, preserving distinct delivery evidence", () => {
  for (const ts of [1_800_000_000_000, 1_800_000_000_000 + 365 * 86400000]) {
    const first = { id: "a", ts, text: "run again", state: "sent" as const };
    const copy = { ...first, ts: ts + 1, id: "b" };
    const row = { id: "echo", ts: ts + 10, text: first.text, type: "user" };
    const check = (extra = {}, status: "working" | "idle" = "idle", rows = [row]) =>
      reconcileMobilePendingSends([first, { ...copy, ...extra }], rows, { status }, ts + 20);
    assert.deepEqual(check().drop, ["b"]);
    assert.equal(check({}, "idle", [row, { ...row, id: "next" }]).echoes.size, 2);
    for (const extra of [
      { queueId: "q" },
      { baselineIds: ["echo"] },
      { hostTs: ts },
      { baselinePos: 1 },
      { waiting: true },
      { state: "failed" },
    ]) {
      assert.equal(check(extra).shown.length, 1, JSON.stringify(extra));
    }
    assert.equal(check({}, "working").shown.length, 1);
  }
});
