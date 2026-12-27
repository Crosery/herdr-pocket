import assert from "node:assert/strict";
import test from "node:test";
import { formatFallbackScreenWrite, isRawTerminalSeqOutOfOrder } from "../src/lib/terminalSeq.ts";

test("isRawTerminalSeqOutOfOrder triggers resync on forward gaps, backward seq=1-after-seq=2, and duplicates", () => {
  // Initial frame never triggers out-of-order.
  assert.equal(isRawTerminalSeqOutOfOrder(null, 1), false);
  assert.equal(isRawTerminalSeqOutOfOrder(null, 2), false);

  // Strict monotonic +1 sequence passes cleanly.
  assert.equal(isRawTerminalSeqOutOfOrder(1, 2), false);
  assert.equal(isRawTerminalSeqOutOfOrder(2, 3), false);

  // Forward gap (dropped frame) triggers resync.
  assert.equal(isRawTerminalSeqOutOfOrder(1, 3), true);
  assert.equal(isRawTerminalSeqOutOfOrder(5, 10), true);

  // Backward out-of-order (seq=1 arriving after seq=2) triggers resync instead of appending duplicate history.
  assert.equal(isRawTerminalSeqOutOfOrder(2, 1), true);

  // Duplicate sequence frame triggers resync.
  assert.equal(isRawTerminalSeqOutOfOrder(2, 2), true);
});

test("formatFallbackScreenWrite clears scrollback (CSI 3 J) before viewport clear and cursor home", () => {
  const payload = formatFallbackScreenWrite(["line-1", "line-2", "$ "]);
  assert.equal(payload, "\x1b[3J\x1b[2J\x1b[Hline-1\r\nline-2\r\n$ ");
  assert.equal(formatFallbackScreenWrite([]), "\x1b[3J\x1b[2J\x1b[H");
});
