import assert from "node:assert/strict";
import test from "node:test";
import {
  KITTY_PLACEHOLDER_DIACRITICS,
  KITTY_VIRTUAL_PLACEHOLDER,
  stripKittyPlaceholders,
} from "@herdr-pocket/protocol";
import { KittyUnicodePlaceholderRewriter, encodeKittySentinel } from "../src/lib/kittyProtocol";

test("#143: a desktop stream consumes precisely the image cell removed from plain text", () => {
  // Include non-BMP row and column marks, then an extra mark belonging to the text.
  const last = KITTY_PLACEHOLDER_DIACRITICS.length - 1;
  const index = { row: last, col: last - 1, idMsb: 0 };
  const mark = (i: number) => KITTY_PLACEHOLDER_DIACRITICS[i]!;
  const cell = String.fromCodePoint(KITTY_VIRTUAL_PLACEHOLDER, mark(index.row), mark(index.col), mark(index.idMsb));
  const suffix = String.fromCodePoint(mark(last)) + "e\u0301";
  const plain = stripKittyPlaceholders(cell + suffix);
  assert.equal(plain, suffix);
  const sentinel = encodeKittySentinel(index);
  for (let split = 0; split <= cell.length; split++) {
    const stream = new KittyUnicodePlaceholderRewriter();
    const actual = stream.push(cell.slice(0, split)) + stream.push(cell.slice(split) + suffix) + stream.flush();
    assert.equal(actual, sentinel + plain);
  }
});
