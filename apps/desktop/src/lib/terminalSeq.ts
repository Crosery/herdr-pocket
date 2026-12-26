/**
 * Returns true whenever a sequenced `terminal_data` frame deviates from strict
 * monotonic +1 ordering (`seq !== lastRawSeq + 1`), covering both forward gaps
 * (dropped packets) and backward/duplicate out-of-order frames (e.g. `seq=1`
 * arriving after `seq=2`).
 */
export function isRawTerminalSeqOutOfOrder(lastRawSeq: number | null, seq: number): boolean {
  return lastRawSeq !== null && seq !== lastRawSeq + 1;
}

/**
 * Formats a fallback screen repaint for xterm.js: clears scrollback (`CSI 3 J`),
 * clears visible viewport (`CSI 2 J`), homes cursor (`CSI H`), then writes lines
 * so repeated fallback snapshots never accumulate duplicate copies in scrollback.
 */
export function formatFallbackScreenWrite(lines: readonly string[]): string {
  return `\x1b[3J\x1b[2J\x1b[H${lines.join("\r\n")}`;
}
