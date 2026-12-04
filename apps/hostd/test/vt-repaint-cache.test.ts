import assert from "node:assert/strict";
import test from "node:test";
import { Screen } from "../src/vt.ts";
import { seeded } from "../../../tests/_seed.ts";

test("intermediate snapshots never change the next paint after edits, scroll, erase, resize or alt-screen switches", () => {
  const pick = seeded(3701);
  for (let run = 0; run < 180; run++) {
    const incremental = new Screen(20, 8, 40),
      fresh = new Screen(20, 8, 40);
    const ops = [
      "text\r\n",
      "漢\u0301",
      "\x1b[2J",
      "\x1b[0J",
      "\x1b[1J",
      "\x1b[2K",
      "\x1b[3X",
      "\x1b[4P",
      "\x1b[2@",
      "\x1b[2S",
      "\x1b[1T",
      "\x1b[2L",
      "\x1b[3M",
      "\x1b[?1049h",
      "\x1b[?1049l",
      "\x1b[41m",
      "\x1b[0m",
      "\x1b[2;2H",
    ];
    for (let i = 0; i < 32; i++) {
      incremental.ansiLines(40);
      if (pick(12) === 0) {
        const w = 1 + pick(25),
          h = 1 + pick(8);
        incremental.resize(w, h);
        fresh.resize(w, h);
      } else {
        const s = ops[pick(ops.length)]!;
        incremental.write(s);
        fresh.write(s);
      }
    }
    assert.deepEqual(incremental.ansiLines(40), fresh.ansiLines(40));
  }
});

test("fractional column input retains the VT constructor's existing row-length coercion", () => {
  const screen = new Screen(3.5, 2);
  screen.write("ok");
  assert.deepEqual(screen.ansiLines(), ["ok"]);
});
