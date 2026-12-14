import assert from "node:assert/strict";
import { test } from "node:test";
import { Relay } from "../src/server.ts";

// Give each non-empty host one slot per round, then emit host prefixes in insertion order.
function expectedSnapshot(lists: string[][]) {
  const counts = lists.map(() => 0);
  let budget = 4_000;
  for (let round = 0; budget && round < Math.max(0, ...lists.map((list) => list.length)); round++) {
    for (const [i, list] of lists.entries()) {
      if (list.length > round) {
        counts[i] = round + 1;
        if (!--budget) break;
      }
    }
  }
  return lists.flatMap((list, i) => list.slice(0, counts[i]));
}

test("snapshot preserves whole host prefixes, fair remainder order and isolation at either side of the cap", (t) => {
  const relay = new Relay({ dbPath: ":memory:", log() {} });
  t.after(() => relay.close());
  const router = relay as unknown as { agents: Map<string, string[]>; allAgents(): string[] };
  for (const sizes of [
    [], [0, 0], [2_000, 0, 1_999], [2_000, 2_000], [2_000, 2_000, 1],
    [2_000, 0, 1_999, 701, 1_500, 0, 3], [1_333, 2_000, 1_334],
    Array.from({ length: 2_048 }, (_, i) => (i * 37) % 53),
    Array.from({ length: 4_012 }, (_, i) => i % 3 + 1),
  ]) {
    router.agents.clear();
    const lists = sizes.map((size, i) => Array.from({ length: size }, (_, j) => `${i}/${j}`));
    lists.forEach((list, i) => router.agents.set(`host-${i}`, list));
    const expected = expectedSnapshot(lists);
    const snapshot = router.allAgents();
    assert.deepEqual(snapshot, expected);
    snapshot.length = 0;
    assert.deepEqual(router.allAgents(), expected, "a reader cannot truncate a host's stored list");
  }
});
