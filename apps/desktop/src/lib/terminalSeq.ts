export type TerminalDataSeqVerdict = "ok" | "gap" | "stale_or_ooo";

/**
 * Full-reset prefix written before fallback screen lines in desktop xterm:
 * resets SGR attributes (`0m`), clears viewport (`2J`), clears scrollback (`3J`), and homes cursor (`H`).
 */
export const FALLBACK_SCREEN_CLEAR_PREFIX = "\x1b[0m\x1b[2J\x1b[3J\x1b[H";

/**
 * Strict sequence classifier for ordered raw `terminal_data` streams:
 * - Initial frame (`lastSeq === null`) must start at `seq === 1`; any other value is a `"gap"` requiring resync.
 * - Exact next frame (`incomingSeq === lastSeq + 1`) is `"ok"`.
 * - Forward jump (`incomingSeq > lastSeq + 1`) is a `"gap"` requiring full resync.
 * - Duplicate or late/out-of-order frame (`incomingSeq <= lastSeq`) is `"stale_or_ooo"` and must be dropped without mutating `lastSeq`.
 */
export function classifyTerminalDataSeq(
  lastSeq: number | null,
  incomingSeq: number,
): TerminalDataSeqVerdict {
  if (lastSeq === null) {
    return incomingSeq === 1 ? "ok" : "gap";
  }
  if (incomingSeq === lastSeq + 1) return "ok";
  if (incomingSeq > lastSeq + 1) return "gap";
  return "stale_or_ooo";
}

/** Formats a fallback snapshot screen payload with SGR reset, viewport + scrollback clear (`\x1b[3J`), and cursor home. */
export function formatFallbackScreenWrite(lines: readonly string[]): string {
  return `${FALLBACK_SCREEN_CLEAR_PREFIX}${lines.join("\r\n")}`;
}
