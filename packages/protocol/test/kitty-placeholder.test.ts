import assert from "node:assert/strict";
import test from "node:test";
import {
  KITTY_PLACEHOLDER_DIACRITICS,
  KITTY_VIRTUAL_PLACEHOLDER,
  isKittyDiacritic,
  kittyPlaceholderEnd,
  parseTerminalChatTranscript,
  stripKittyPlaceholders,
  stripTermAnsi,
} from "../src/index.ts";

const cell = "\u{10eeee}";
const row = "\u0305";
const column = "\u030d";
const idMsb = "\u{1d244}";

test("terminal chat removes Kitty cells even when ANSI sequences separate their metadata", () => {
  const color = "\x1b[38;2;0;0;1m";
  const title = "\x1b]0;preview\x07";
  const image = "\x1b_Ga=p,i=1\x1b\\";
  const line = "图" + cell + color + row + title + column + image + idMsb + "\x1b[0m文";
  assert.equal(stripTermAnsi(line), "图文");
  const parsed = parseTerminalChatTranscript("$ preview\r\n" + line + "\r\n" + cell + row + "\r\n$ ");
  assert.deepEqual(parsed.turns[0]?.outputLines, ["图文"]);
  assert.equal(parsed.currentPrompt, "$");
});

test("all 297 ordered Kitty diacritics consume their precise UTF-16 width in any slot", () => {
  assert.equal(KITTY_VIRTUAL_PLACEHOLDER, cell.codePointAt(0));
  assert.equal(KITTY_PLACEHOLDER_DIACRITICS.length, 297);
  assert.equal(KITTY_PLACEHOLDER_DIACRITICS[0], row.codePointAt(0));
  assert.equal(KITTY_PLACEHOLDER_DIACRITICS[1], column.codePointAt(0));
  assert.equal(KITTY_PLACEHOLDER_DIACRITICS.at(-1), idMsb.codePointAt(0));
  const prefix = "终端\u{1f4bb}";
  let previous = -1;
  for (const cp of KITTY_PLACEHOLDER_DIACRITICS) {
    assert.ok(cp > previous);
    assert.ok(isKittyDiacritic(cp));
    previous = cp;
    const mark = String.fromCodePoint(cp);
    for (const meta of [mark, row + mark, row + column + mark]) {
      const text = prefix + cell + meta + "后";
      assert.equal(kittyPlaceholderEnd(text, prefix.length), prefix.length + cell.length + meta.length);
      assert.equal(stripKittyPlaceholders(text), prefix + "后");
    }
  }
});

test("only an actual cell consumes marks; non-Kitty marks and a fourth mark stay intact", () => {
  const acute = "\u0301";
  const normal = "Cafe" + acute + " 汉字 " + row + "\u{1f469}\u200d\u{1f4bb}\ufe0f";
  assert.equal(isKittyDiacritic(acute.codePointAt(0)!), false);
  assert.equal(stripKittyPlaceholders(normal), normal);
  assert.equal(stripKittyPlaceholders(cell + acute + row), acute + row);
  assert.equal(stripKittyPlaceholders(cell + row + acute + idMsb), acute + idMsb);
  const full = cell + row + column + idMsb;
  assert.equal(kittyPlaceholderEnd(full + row, 0), full.length);
  assert.equal(stripKittyPlaceholders(full + row), row);
  assert.equal(stripKittyPlaceholders(cell + full + normal + cell + cell + column), normal);
  assert.equal(stripKittyPlaceholders(cell + row + "\n" + column), "\n" + column);
});

test("the cell scanner never advances from an ordinary or partial UTF-16 code point", () => {
  assert.equal(kittyPlaceholderEnd(cell, 0), cell.length);
  for (const index of [-1, 1, cell.length]) assert.equal(kittyPlaceholderEnd(cell, index), index);
  assert.equal(kittyPlaceholderEnd(row, 0), 0);
  assert.equal(stripKittyPlaceholders(cell.slice(0, 1)), cell.slice(0, 1));
  const partialMark = idMsb.slice(0, 1);
  assert.equal(stripKittyPlaceholders(cell + partialMark), partialMark);
});
