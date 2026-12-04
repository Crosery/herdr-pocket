import assert from "node:assert/strict";
import test from "node:test";
import { KittyApcSplitter } from "../src/lib/kittyProtocol.ts";
import { seeded } from "../../../tests/_seed.ts";
test("cached APC cursors choose the first actual delimiter after each emitted segment", () => {
  const pick = seeded(161);
  for (let i = 0; i < 400; i++) {
    const expected = [],
      chunks = [];
    for (let n = 1 + pick(40); n; n--) {
      const start = pick(2) ? "\x1b_G" : "\x9fG",
        end = ["\x07", "\x9c", "\x1b\\"][pick(3)]!;
      const raw = `a=p;${pick(5) ? "" : "\x1b_G"}${pick(8)}`,
        vt = `text\x07\x9c\x1b\\`;
      chunks.push(vt, start, raw, end);
      expected.push({ kind: "vt", data: vt }, { kind: "kitty", raw });
    }
    assert.deepEqual(new KittyApcSplitter().push(chunks.join("")), expected);
  }
});
