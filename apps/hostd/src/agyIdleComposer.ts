import type { ScreenSnapshot } from "./hcscreen.ts";
import { isAntigravityModeHintLines } from "./agyReviewBlockGate.ts";

// Text alone is never proof for generic (non-Approve-plan) blocks: a user can literally type
// the same English string. This CLI paints its mode hint in the VT palette's dark-gray
// foreground (8 / 90 / dim 2) after a single empty prompt and leaves the caret at column 2.
const PROMPT = "> ";
const BORDER = /^[─━═┄┈-]{8,}$/;
const GRAY_HINT_LINE_RE = /^\s*(?:\x1b\[(?:0;)?(?:38;5;8|90|2)m)+([^\x1b]+)\x1b\[0m$/;
const PROMPT_PREFIX_RE = /^(?:\x1b\[[\d;]*m)*>(?:\x1b\[[\d;]*m)*\s/;
const MAX_WRAPPED_HINT_LINES = 4;

function isPaintedGrayHintLine(ansiLine: string, plainLine: string, isFirst: boolean): boolean {
  const trimmedAnsi = ansiLine.trimEnd();
  if (trimmedAnsi.replace(/\x1b\[[\d;]*m/g, "") !== plainLine) return false;
  if (isFirst) {
    if (!plainLine.startsWith(PROMPT)) return false;
    const prefix = PROMPT_PREFIX_RE.exec(trimmedAnsi);
    if (!prefix) return false;
    const m = GRAY_HINT_LINE_RE.exec(trimmedAnsi.slice(prefix[0].length));
    return Boolean(m && m[1] === plainLine.slice(PROMPT.length));
  }
  const m = GRAY_HINT_LINE_RE.exec(trimmedAnsi);
  return Boolean(m && m[1] === plainLine.trimStart());
}

/** Remove only a verified dark-gray placeholder (single-line or narrow-wrapped) in the
 * classifier's view. Never change the actual terminal, approval scanner, or visible history. */
export function idleComposerText(harness: string, frame: ScreenSnapshot, history = 0): string {
  const { text, cursor, ansi } = frame;
  if (harness.toLowerCase() !== "antigravity" || !cursor?.visible || cursor.x !== PROMPT.length ||
      !ansi || !/shift\+tab\s+to\s+cycle/i.test(text)) return text;
  const lines = text.split("\n");
  const ansiLines = ansi.split("\n");
  const row = lines.findLastIndex((line) => line.startsWith(">"));
  if (row <= 0 || row < cursor.y || row - cursor.y > history || lines.length - row > frame.rows - cursor.y ||
      !BORDER.test(lines[row - 1]!)) return text;

  let closing = -1;
  const maxEnd = Math.min(lines.length - 1, row + MAX_WRAPPED_HINT_LINES);
  for (let end = row + 1; end <= maxEnd; end += 1) {
    if (BORDER.test(lines[end]!)) {
      closing = end;
      break;
    }
  }
  if (closing < 0) return text;

  const innerPlain = lines.slice(row, closing);
  if (!isAntigravityModeHintLines(innerPlain)) return text;
  for (let i = 0; i < innerPlain.length; i += 1) {
    if (!isPaintedGrayHintLine(ansiLines[row + i] ?? "", innerPlain[i]!, i === 0)) return text;
  }

  lines.splice(row, closing - row, PROMPT);
  return lines.join("\n");
}
