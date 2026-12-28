import { test } from "node:test";
import assert from "node:assert/strict";
import { activeTurnAt, tickRange } from "../src/lib/chatTurnGeometry.ts";

test("turn ruler has the same active turn as linear scan for ragged rows with logarithmic geometry reads", () => {
  let seed = 0x347;
  const rand = (bound: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % bound;
  };
  for (const length of [0, 1, 2, 37, 2000]) {
    let reads = 0, top = 0;
    const rows = Array.from({ length }, (_, i) => {
      const y = top += rand(300);
      return { y, dataset: { turnRowId: String(i) }, getBoundingClientRect: () => {
        reads++;
        return { top: y } as DOMRect;
      } };
    });
    for (let run = 0; run < 200; run++) {
      const y = run === 0 ? top : run === 1 ? -1 : rand(top + 1);
      reads = 0;
      const id = rows.filter(r => r.y <= y).at(-1)?.dataset.turnRowId;
      assert.equal(activeTurnAt(rows, y, "previous"), id ?? "previous");
      assert.ok(reads <= Math.ceil(Math.log2(length + 1)), `${reads} reads for ${length}`);
    }
  }
});

test("ruler keeps all visible ticks and the next focus target mounted across scroll and shrink", () => {
  for (const total of [2, 3, 41, 2000]) for (const height of [131, 558, 1080]) {
    const step = 10;
    for (let index = 0; index <= total; ++index) {
      const { start, end } = tickRange(total, step, height, index * step);
      assert.ok(start >= 0 && end <= total && end - start <= Math.ceil(height / step) * 3);
      assert.ok(start <= Math.max(0, index - 1));
      assert.ok(end >= Math.min(total, index + Math.ceil(height / step) + 1));
    }
  }
});
