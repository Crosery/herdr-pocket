import assert from "node:assert/strict";
import test from "node:test";
import { parseAnsi, parseAnsiLine } from "../src/lib/ansi.ts";
import { installTermRetryProtocolHook } from "./_termRetryLoader.mjs";

installTermRetryProtocolHook();
const { TermScreen } = (await import("../src/lib/termscreen.ts")) as typeof import("../src/lib/termscreen.ts");

function makeKittyRow(cols: number, fgSgr = "0;38;2;23;254;204", rowDiacritic = "\u0612"): string {
  // Uses Kitty U+10EEEE + non-0x0300..0x036F row diacritic (0x0612/0x06EC/0x1D244) + col diacritic (0x0305/0x030D)
  const colDiacritics = ["\u0305", "\u030d", "\u030e", "\u0310", "\u0312"];
  let cells = "";
  for (let c = 0; c < cols; c++) {
    cells += `\u{10eeee}${rowDiacritic}${colDiacritics[c % colDiacritics.length]!}`;
  }
  return `\x1b[${fgSgr}m${cells}\x1b[0m`;
}

test("parseAnsiLine strips Kitty U+10EEEE + 297 diacritics without tofu glyphs, fg color leak, or 3x width blowup", () => {
  const raw = makeKittyRow(139, "0;38;2;23;254;204", "\u0612");
  const { line } = parseAnsiLine(raw);

  assert.equal(line.runs.length, 0, "Kitty-only row must not emit colored tofu runs");
  assert.equal(line.cells, 0, "Kitty-only row must not inflate cells to 387");
  assert.deepEqual(line.kitty, { cols: 139, only: true, color: "#17fecc" });

  // Mixed line: 7-col Kitty avatar + 2 spaces + label must preserve exact column alignment (7 + 2 + 5 = 14)
  const mixed = `${makeKittyRow(7, "38;2;23;254;204", "\u06ec")}  Hello`;
  const parsedMixed = parseAnsiLine(mixed).line;
  assert.equal(parsedMixed.cells, 14);
  assert.equal(parsedMixed.kitty?.cols, 7);
  assert.equal(parsedMixed.kitty?.only, false);
  const fullText = parsedMixed.runs.map((r) => r.text).join("");
  assert.equal(fullText, "         Hello");
  assert.equal(fullText.includes("\u{10eeee}"), false);
  assert.equal(parsedMixed.runs.some((r) => r.fg === "#17fecc"), false, "Kitty ID fg color must not color placeholder spaces");
});

test("parseAnsi handles astral Kitty diacritics (e.g. U+1D244) with zero width blowup", () => {
  const raw = `\x1b[38;2;1;2;3m\u{10eeee}\u06ec\u0305\u{1d244}OK\x1b[0m`;
  const lines = parseAnsi(raw);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.cells, 3);
  assert.equal(lines[0]!.runs.map((r) => r.text).join(""), " OK");
});

test("TermScreen.view collapses multi-row Kitty blocks, groups by image ID, remaps cursor accurately, and keeps plain() clean", () => {
  const scr = new TermScreen();
  const block1 = Array.from({ length: 37 }, () => makeKittyRow(139, "0;38;2;23;254;204", "\u0612"));
  const middle = Array.from({ length: 25 }, (_, i) => `row-${i} 表格内容`);
  const block2 = Array.from({ length: 20 }, () => makeKittyRow(90, "0;38;2;23;254;203", "\u06ec"));
  const tail = Array.from({ length: 34 }, (_, i) => (i === 33 ? "╰─ prompt" : `### 3. 配乐情况 ${i}`));
  // Total = 37 + 25 + 20 + 34 = 116 lines; prompt is at raw index 115
  const lines = [...block1, ...middle, ...block2, ...tail];
  assert.equal(lines.length, 116);

  const ok = scr.rows({
    kind: "terminal_rows",
    seq: 1,
    at: 1,
    cols: 200,
    rows: 120,
    lines,
    cursor: { x: 9, y: 115, visible: true },
  });
  assert.equal(ok, true);

  const v1 = scr.view();
  // 37 -> 1 (saved 36), 20 -> 1 (saved 19) => 116 - 55 = 61 rendered rows
  assert.equal(v1.rows.length, 61);
  const row0Text = v1.rows[0]!.row.runs.map((r) => r.text).join("");
  const row26Text = v1.rows[26]!.row.runs.map((r) => r.text).join("");
  assert.equal(row0Text, "[终端图片 139×37 · 桌面端可查看]");
  assert.equal(row26Text, "[终端图片 90×20 · 桌面端可查看]");
  // Cursor remapped from raw 115 -> 60 (exact prompt row)
  assert.deepEqual(v1.cursor, { row: 60, col: 9, visible: true });
  assert.equal(v1.rows[60]!.row.runs.map((r) => r.text).join(""), "╰─ prompt");
  // Widest row must stay compact (nowhere near old 387-cell blowup)
  assert.ok(v1.widest <= 40, `expected compact widest <= 40, got ${v1.widest}`);

  // Referential caching: second view() returns exact same ShownRow object for collapsed blocks
  const v2 = scr.view();
  assert.equal(v2.rows[0]!.row, v1.rows[0]!.row);
  assert.equal(v2.rows[26]!.row, v1.rows[26]!.row);

  // plain() has zero U+10EEEE or Kitty diacritics
  const plain = scr.plain();
  assert.equal(plain.includes("\u{10eeee}"), false);
  assert.equal(plain.includes("\u0612"), false);
  assert.equal(plain.includes("\u06ec"), false);
  assert.ok(plain.includes("╰─ prompt"));
});

test("TermScreen.view preserves trailing Kitty-only block and maps cursor inside collapsed block safely", () => {
  const scr = new TermScreen();
  const lines = [
    "Above image",
    makeKittyRow(40, "0;38;2;10;20;30", "\u06ec"),
    makeKittyRow(40, "0;38;2;10;20;30", "\u0730"),
    makeKittyRow(40, "0;38;2;10;20;30", "\u0732"),
  ];
  scr.screen({
    ansi: lines.join("\n"),
    cols: 80,
    rows: 24,
    cursor: { x: 0, y: 2, visible: true },
  });
  const view = scr.view();
  assert.equal(view.rows.length, 2);
  assert.equal(view.rows[0]!.row.runs.map((r) => r.text).join(""), "Above image");
  assert.equal(view.rows[1]!.row.runs.map((r) => r.text).join(""), "[终端图片 40×3 · 桌面端可查看]");
  assert.deepEqual(view.cursor, { row: 1, col: 0, visible: true });
});
