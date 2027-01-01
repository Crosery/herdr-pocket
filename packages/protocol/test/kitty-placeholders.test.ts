import assert from "node:assert/strict";
import test from "node:test";
import {
  KITTY_COMBINING_DIACRITICS,
  KITTY_VIRTUAL_PLACEHOLDER,
  KITTY_VIRTUAL_PLACEHOLDER_CHAR,
  consumeKittyPlaceholder,
  isKittyCombiningDiacritic,
  stripKittyPlaceholders,
  stripTermAnsi,
} from "../src/index.ts";

test("KITTY_COMBINING_DIACRITICS holds all 297 official Kitty diacritics including non-U+0300..U+036F codepoints", () => {
  assert.equal(KITTY_COMBINING_DIACRITICS.size, 297);
  // Diacritics inside U+0300..U+036F
  assert.equal(isKittyCombiningDiacritic(0x0305), true);
  assert.equal(isKittyCombiningDiacritic(0x030d), true);
  // Diacritics outside U+0300..U+036F (e.g. Arabic/Syriac/Musical symbols)
  assert.equal(isKittyCombiningDiacritic(0x0612), true);
  assert.equal(isKittyCombiningDiacritic(0x06ec), true);
  assert.equal(isKittyCombiningDiacritic(0x0730), true);
  assert.equal(isKittyCombiningDiacritic(0x1d244), true);
  // Normal characters must NOT match
  assert.equal(isKittyCombiningDiacritic(0x0041), false);
  assert.equal(isKittyCombiningDiacritic(0x4e2d), false);
  assert.equal(isKittyCombiningDiacritic(KITTY_VIRTUAL_PLACEHOLDER), false);
});

test("consumeKittyPlaceholder consumes U+10EEEE plus up to 3 trailing Kitty diacritics", () => {
  // 0 diacritics
  const s0 = `${KITTY_VIRTUAL_PLACEHOLDER_CHAR}A`;
  assert.equal(consumeKittyPlaceholder(s0, 0), 2);
  assert.equal(s0.slice(consumeKittyPlaceholder(s0, 0)), "A");

  // 2 diacritics (row U+06EC + col U+0305)
  const s2 = `${KITTY_VIRTUAL_PLACEHOLDER_CHAR}\u06ec\u0305X`;
  assert.equal(s2.slice(consumeKittyPlaceholder(s2, 0)), "X");

  // 3 diacritics including astral U+1D244 + 4th diacritic must NOT be over-consumed
  const s4 = `${KITTY_VIRTUAL_PLACEHOLDER_CHAR}\u0612\u0305\u{1d244}\u030dZ`;
  const after3 = consumeKittyPlaceholder(s4, 0);
  assert.equal(s4.slice(after3), "\u030dZ");

  // Non-placeholder index returns unchanged
  assert.equal(consumeKittyPlaceholder("hello", 0), 0);
});

test("stripKittyPlaceholders and stripTermAnsi strip Kitty U+10EEEE blocks cleanly", () => {
  assert.equal(stripKittyPlaceholders("plain ASCII 中文"), "plain ASCII 中文");

  const row =
    `\x1b[0;38;2;23;254;204m` +
    `${KITTY_VIRTUAL_PLACEHOLDER_CHAR}\u0612\u0305` +
    `${KITTY_VIRTUAL_PLACEHOLDER_CHAR}\u0612\u030d` +
    `${KITTY_VIRTUAL_PLACEHOLDER_CHAR}\u0612\u030e` +
    `\x1b[0m`;

  assert.equal(stripTermAnsi(`Header\n${row}\n### 3. Section`), "Header\n\n### 3. Section");
  assert.equal(stripKittyPlaceholders(`L${KITTY_VIRTUAL_PLACEHOLDER_CHAR}\u06ec\u0305R`, " "), "L R");
});
