import type { ScreenSnapshot } from "./hcscreen.ts";

// Text alone is never proof: a user can literally type the same English string.
// This CLI paints its mode hint in the VT palette's dark-gray foreground (8)
// after a single empty prompt, and leaves the caret at the insertion column.
const PROMPT = "> ";
const MODE = "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";
const BORDER = /^[─━═┄┈-]{8,}$/;
const HINT_SGR = "\x1b[0;38;5;8m";
const RESET = "\x1b[0m";

/** Remove only a verified placeholder in the classifier's view. Never
 * change the actual terminal, the approval scanner, or the visible history.
 * VT snapshots can prepend scrollback while cursor.y stays viewport-relative. */
export function idleComposerText(harness: string, frame: ScreenSnapshot, history = 0): string {
  const { text, cursor, ansi } = frame;
  if (harness.toLowerCase() !== "antigravity" || !cursor?.visible || cursor.x !== PROMPT.length ||
      !ansi || !text.includes(MODE)) return text;
  const lines = text.split("\n");
  const row = lines.findLastIndex(line => line.startsWith(">"));
  if (row <= 0 || row < cursor.y || row - cursor.y > history || lines.length - row > frame.rows - cursor.y ||
      lines[row] !== PROMPT + MODE || !BORDER.test(lines[row - 1]!) || !BORDER.test(lines[row + 1] ?? "")) return text;
  const colored = ansi.split("\n")[row]?.trimEnd();
  if (!colored?.endsWith(HINT_SGR + MODE + RESET) ||
      colored.replace(/\x1b\[[\d;]*m/g, "") !== lines[row]) return text;
  lines[row] = PROMPT;
  return lines.join("\n");
}
