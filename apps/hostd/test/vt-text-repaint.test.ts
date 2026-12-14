import assert from "node:assert/strict";
import test from "node:test";
import { seeded } from "../../../tests/_seed.ts";
import { Screen } from "../src/vt.ts";

test("text and ANSI keep the same visible row boundaries across background erases and split controls", () => {
  const screen = new Screen(8, 4);
  screen.write("title\x1b[4;1H\x1b[48:2::8:9:10m\x1b[2K");
  assert.equal(screen.toText(), "title\n\n\n");
  assert.deepEqual(screen.ansiLines(), ["title", "", "", "\x1b[0;48;2;8;9;10m        \x1b[0m"]);
  screen.write("\x1b[m\x1b[2");
  assert.equal(screen.toText(), "title\n\n\n");
  screen.write("K");
  assert.deepEqual(screen.ansiLines(), ["title"]);
  assert.equal(screen.toText(), "title");
  screen.write("\x1b[H\x1b[2K\u4e2de");
  assert.equal(screen.toText(), "\u4e2de");
  screen.write("\u0301");
  assert.equal(screen.toText(), "\u4e2de\u0301");
});

test("mixed text and ANSI observations match a cold replay after row edits, scroll and resize", () => {
  const pick = seeded(20261214);
  const controls = [
    "abc\r\n", "\u4e2d\u6587", "\u0301", "\x1b[2;3H", "\x1b[H", "\x1b[3X", "\x1b[4P", "\x1b[2@",
    "\x1b[2K", "\x1b[1J", "\x1b[2J", "\x1b[3J", "\x1b[2S", "\x1b[T", "\x1b[L", "\x1b[M",
    "\x1b[41m", "\x1b[39m", "\x1b[0m", "\x1b[?1049h", "\x1b[?1049l", "\x1bc", "\x1b[31", "mred",
  ];
  for (let round = 0; round < 96; round++) {
    const watched = new Screen(16, 5, 12);
    const replay = new Screen(16, 5, 12);
    for (let step = 0; step < 64; step++) {
      watched.toText(pick(13));
      if (pick(2)) watched.ansiLines(pick(13));
      if (pick(12)) {
        const control = controls[pick(controls.length)]!;
        watched.write(control);
        replay.write(control);
      } else {
        const cols = 1 + pick(30);
        const rows = 1 + pick(8);
        watched.resize(cols, rows);
        replay.resize(cols, rows);
      }
    }
    assert.equal(watched.toText(12), replay.toText(12));
    assert.deepEqual(watched.ansiLines(12), replay.ansiLines(12));
    assert.deepEqual(watched.cursor, replay.cursor);
  }
});
