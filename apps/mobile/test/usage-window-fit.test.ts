import assert from "node:assert/strict";
import test from "node:test";
import * as layout from "../src/lib/layoutMetrics.ts";
import * as format from "../src/lib/format.ts";

test("usage window preserves million-token limits and leaves general count formatting alone", () => {
  assert.equal(format.compactNum(1_250_000), "1.3M");
  assert.equal(format.contextTokenLabel(1_050_000), "1.05M");
  assert.equal(format.contextTokenLabel(1_250_000), "1.25M");
  assert.equal(format.contextTokenLabel(220_000), "220k");
  assert.equal(format.contextTokenLabel(0), "0");
  assert.equal(format.contextTokenLabel(undefined), null);
});

test("usage card fits two standard quota windows on iPhone SE and keeps the keyboard and composer reserve", () => {
  assert.ok(layout.usageCardMaxHeight(667, 0) >= 420);
  for (const h of [375, 568, 667, 844, 932, 1024]) {
    for (const keyboard of [0, 216, 336, 380]) {
      const room = layout.usageCardMaxHeight(h, keyboard);
      assert.ok(room >= layout.computePopupMaxHeight(h, keyboard));
      assert.ok(room <= Math.max(120, h - keyboard - 220));
    }
  }
});
