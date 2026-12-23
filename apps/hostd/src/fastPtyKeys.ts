/**
 * Direct VT/ANSI byte sequences for common control chords sent over the already-open
 * `HcScreens` PTY channel (~1-5ms) instead of spawning a cold `hc keys` subprocess (~1-2s).
 */
export const FAST_PTY_KEY_SEQUENCES: Readonly<Record<string, string>> = {
  enter: "\r",
  esc: "\x1b",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  tab: "\t",
  "shift+tab": "\x1b[Z",
  backspace: "\x7f",
  space: " ",
  "ctrl+c": "\x03",
  "ctrl+d": "\x04",
  "ctrl+l": "\x0c",
  "ctrl+o": "\x0f",
  "ctrl+t": "\x14",
  "alt+m": "\x1bm",
  "alt+enter": "\x1b\r",
};

const APP_CURSOR_ARROW_SEQUENCES: Readonly<Record<string, string>> = {
  up: "\x1bOA",
  down: "\x1bOB",
  right: "\x1bOC",
  left: "\x1bOD",
};

export function encodeFastPtyKeys(
  mappedKeys: readonly string[],
  opts?: { applicationCursorKeys?: boolean },
): string | null {
  if (mappedKeys.length === 0) return null;
  const appCursor = Boolean(opts?.applicationCursorKeys);
  let seq = "";
  for (const k of mappedKeys) {
    const direct = (appCursor ? APP_CURSOR_ARROW_SEQUENCES[k] : undefined) ?? FAST_PTY_KEY_SEQUENCES[k];
    if (direct !== undefined) {
      seq += direct;
      continue;
    }
    if (k.length === 1 && k.charCodeAt(0) >= 0x20 && k.charCodeAt(0) <= 0x7e) {
      seq += k;
      continue;
    }
    return null;
  }
  return seq;
}
