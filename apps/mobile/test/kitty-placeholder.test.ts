import assert from "node:assert/strict";
import test from "node:test";
import { parseAnsi, parseAnsiLine } from "../src/lib/ansi.ts";
import { installTermRetryProtocolHook } from "./_termRetryLoader.mjs";

installTermRetryProtocolHook();
const { TermScreen } = await import("../src/lib/termscreen.ts");

const cell = "\u{10eeee}";
const row = "\u0612";
const column = "\u06ec";
const id = "\u0483";
const imageColor = "\x1b[38;2;23;254;204m";
const reset = "\x1b[0m";
const grid = (width: number) => imageColor + (cell + row + column + id).repeat(width) + reset;
const text = (line: { runs: { text: string }[] }) => line.runs.map(r => r.text).join("");

test("#143: the reported 139-column image takes 139 cells, not 387", () => {
  // First 30 column indexes are in the old combining range, the remaining ones are not.
  const columns = 139;
  const ansi = imageColor + (cell + row + "\u0305").repeat(30)
    + (cell + row + column).repeat(columns - 30) + reset;
  const line = parseAnsiLine(ansi).line;
  assert.equal(line.cells, columns);
  assert.equal(text(line), " ".repeat(columns));
  assert.ok(line.runs.every(run => !run.fg && !run.bg));
  const screen = new TermScreen();
  screen.screen({ ansi: ansi + "\n" + ansi, cols: columns });
  const view = screen.view();
  assert.equal(view.rows.length, 1);
  assert.equal(text(view.rows[0]!.row), "[终端图片 139×2 · 桌面端可查看]");
  assert.ok(view.widest <= columns);
  assert.equal(screen.plain(), "");
});

test("#143: mixed images, wide text and accented text stay aligned across SGR changes", () => {
  const before = "左e\u0301";
  const after = "右";
  for (const marks of ["", row, row + column, row + column + id, row + reset + column + id, "\u{1d244}"]) {
    const ansi = before + imageColor + cell + marks + reset + after;
    const { line, end } = parseAnsiLine(ansi);
    assert.equal(text(line), before + " " + after);
    assert.equal(line.cells, 2 + 1 + 1 + 2);
    assert.ok(line.runs.every(run => !run.fg));
    assert.deepEqual(end, {});
    const screen = new TermScreen();
    screen.screen({ ansi });
    assert.equal(screen.plain(), before + after);
    assert.equal(text(screen.view().rows[0]!.row), before + " " + after);
  }
  assert.equal(text(parseAnsiLine(grid(1) + row).line), " " + row);
  assert.equal(text(parseAnsiLine("x" + row).line), "x" + row);
  assert.equal(parseAnsiLine("x " + cell + "   ").line.cells, 3);
  assert.equal(parseAnsi("x\n" + cell + "\n").length, 2);
});

test("#143: block folding maps the cursor, preserving blank lines, real backgrounds and inherited SGR", () => {
  const screen = new TermScreen();
  const lines = ["start", "  " + grid(3), grid(2) + "\x1b[1m", "ok", grid(1), "", ""];
  const ansi = lines.join("\n");
  screen.screen({ ansi, cursor: { row: 5, col: 1 } });
  const view = screen.view();
  assert.deepEqual(view.rows.map(r => text(r.row)), [
    "start", "[终端图片 3×2 · 桌面端可查看]", "ok", "[终端图片 1×1 · 桌面端可查看]", "",
  ]);
  assert.equal(view.rows[2]!.row.runs[0]!.bold, true);
  assert.deepEqual(view.cursor, { row: 4, col: 1, visible: true });
  screen.screen({ ansi, cursor: { row: 2, col: 1 } });
  assert.deepEqual(screen.view().cursor, { row: 1, col: 1, visible: true });
  screen.screen({ ansi: grid(1) + "\x1b[41m  " });
  assert.ok(screen.view().rows[0]!.row.runs.some(run => run.bg));
});

test("#143: terminal_rows deltas still address raw rows when an image splits and rejoins", () => {
  const screen = new TermScreen();
  const lines = [grid(2), grid(2), grid(2), "done"];
  const base = { kind: "terminal_rows" as const, cols: 80, rows: lines.length, at: 0 };
  const cursor = { x: 1, y: lines.length - 1, visible: true };
  assert.ok(screen.rows({ ...base, seq: 1, lines, cursor }));
  const a = screen.view();
  assert.equal(a.cursor?.row, 1);
  assert.ok(screen.rows({ ...base, seq: 2, set: [[1, "caption"]] }));
  const b = screen.view();
  assert.equal(b.cursor?.row, 3);
  assert.equal(text(b.rows[1]!.row), "caption");
  assert.equal(b.rows[3]!.id, a.rows[1]!.id);
  assert.equal(b.rows[3]!.row, a.rows[1]!.row);
  assert.ok(screen.rows({ ...base, seq: 3, set: [[1, grid(2)]] }));
  assert.deepEqual(screen.view(), a);
  assert.equal(screen.plain(), "done");
});

test("#143: a narrow terminal does not pan past the folded image label", () => {
  const cols = 20; // TerminalView minimum column count.
  const screen = new TermScreen();
  screen.screen({ ansi: grid(cols), cols, cursor: { row: 0, col: cols - 1 } });
  const view = screen.view();
  assert.equal(text(view.rows[0]!.row), "[图片 20×1]");
  assert.ok(view.widest <= cols);
  assert.ok(view.cursor!.col < view.widest);
});
