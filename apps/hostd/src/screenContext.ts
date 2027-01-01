import { collapsedQuestionPrompt } from "@herdr-pocket/protocol";
import {
  INTERACTIVE_APPROVAL_BASE_RE, INTERACTIVE_APPROVAL_TAIL_LINES,
  filterScannablePromptLines, findFramedComposerRange, matchesStrictInteractivePromptLine,
} from "./screenApprovalGuard.ts";

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

export function stripTerminalAnsi(screen: string): string {
  return screen
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESCAPE_RE, "");
}

export const AGY_NON_WORKING_FOOTER_RE = /\bctx\s*·\s*(?:idle|done|reviewing)\b/i;
export const AGY_WORKING_FOOTER_RE = /\bctx\s*·\s*workin/i;
export const AGY_ARTIFACT_HINT_RE = /\b\d+\s+artifacts?\s*·\s*\/artifact\s+to\s+review\b/i;
export const AGY_BG_TASK_FOOTER_RE =
  /^[●⏺•]\s+(?:Swarm\(|Agent\(|\[[0-2]?\d:\d{2}(?::\d{2})?\]\s+\S)|\balt\+s\s+board\b|\balt\+x\s+dismiss\b/i;

export const AGY_COMPOSER_PROMPT_LINE_RE = /^>(?:\s.*)?$/;

export const AGY_ACTIVE_SPINNER_RE =
  /^[⣾⣽⣻⢿⡿⣟⣯⣷⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✢✶✳✻✽]\s+\S|^[●⏺•]\s+Running\b|\(\s*(?:[^()]*[•·]\s*)?esc\s+(?:to\s+)?(?:cancel|interrupt)\s*\)/i;

export const IDLE_PROMPT_GLYPH_RE = /^[❯›>▌]\s*$/;
export const COMPOSER_BORDER_LINE_RE = /^[╭╰┌└─━═┄┈-][─━═┄┈-]{6,}[╮╯┐┘─━═┄┈-]?$/;

export const IDLE_COMPOSER_FOOTER_RE =
  /\b(?:shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts|for\s+shortcuts|context\s+left|bypass\s+permissions\s+on|plan\s+mode\s+on|accept\s+edits\s+on|auto-?accept\s+edits)\b|\b\d+(?:\.\d+)?%\s*(?:ctx|context|\/\s*\d+[kKmM]?)\b|\bctx\s*·\s*(?:idle|done|reviewing)\b|\b\d+\s+artifacts?\s*·\s*\/artifact\s+to\s+review\b|[·•|]\s*(?:idle|done|reviewing)\b/i;

export const OMP_ACTIVE_SPINNER_OR_TIMER_RE =
  /[\u2800-\u28FF\u25D0-\u25D3\u238B]|\besc\s+to\s+(?:interrupt|cancel|abort|stop)\b|\b\d+(?:\.\d+)?\s*[dhms]\s*>/i;
export const OMP_IDLE_STATUS_BAR_RE = /^(?:π|pi)\s*(?:>|[·•|])/i;

const VIEWER_SUBSCREEN_TAIL_PATTERNS: readonly RegExp[] = [
  /\btab\s+switch\s+pane\b.*\besc\s+back\b/i,
  /\besc\b[^\n]{0,16}?\b(?:to\s+)?(?:go\s+back|back|close|exit|return)\b/i,
  /\besc\b[^\n]{0,24}?\b(?:back\s+to\s+|to\s+)?(?:board|swarm|roster|chat|overview)\b/i,
  /\b(?:↑\/↓|j\/k|pgup\/pgdn)\b[^\n]{0,40}\besc\b/i,
  /(?:按\s*|(?<![a-z0-9]))esc\s*(?:键)?\s*(?:返回|关闭|退出)/i,
];

const SWARM_NESTED_HEADER_RE =
  /^(?:Swarm\s+(?:board|roster|members|workers|panel|viewer)\b|Swarm\s*[›»>\/·—:-]\s*\S+|(?:Swarm\s+)?Worker\s*[:·›-]\s*[a-z0-9][a-z0-9_-]{0,23}\b|@[a-z0-9][a-z0-9_-]{0,23}\s*[·•|]\s*(?:working|waiting|idle|stopped|killed)\b)/i;

const SWARM_NESTED_TAIL_RE =
  /\besc\b[^\n]{0,24}?\b(?:back\s+to\s+|to\s+)?(?:board|swarm|roster)\b|\b(?:tab\s+switch|enter\s+(?:inspect|open|hide|view)|f\s+follow)\b[^\n]{0,60}\besc\b/i;

export const MODAL_PICKER_TAIL_PATTERNS: readonly RegExp[] = [
  /\besc\b[^\n]{0,16}?\b(?:to\s+)?(?:cancel|dismiss)\b/i,
  /(?:按\s*|(?<![a-z0-9]))esc\s*(?:键)?\s*取消/i,
];

export const WORKING_INLINE_HINT_RE =
  /\(\s*(?:[^()]*[•·]\s*)?esc\s+(?:to\s+)?(?:cancel|interrupt)\s*\)\s*$|\(\s*按\s*esc\s*(?:键)?\s*(?:取消|中断)\s*\)\s*$/i;

const WORKING_SPINNER_PREFIX_RE = /^\s*[✢✶✳✻✽⠋-⣿•]/;

export const PAGER_TAIL_RE =
  /^(?::|\(END\)|.*\s\(END\)|--More--(?:\s*\(\d+%\))?|lines \d+-\d+(?:\/\d+)?(?:\s*\(END\))?|.*\bpress\s+q\s+to\s+quit\b.*|.*\bq\s+(?:to\s+)?(?:quit|close|exit)\b.*\b(?:transcript|pager|manual)\b.*|\btranscript\b.*\bq\s+to\s+(?:quit|exit|return)\b.*)$/i;

export const PAGER_PROCS = new Set(["less", "man", "more", "git-pager", "delta"]);
export const TRANSCRIPT_CTRL_O_RE = /\bctrl\+o\s+to\s+(?:collapse|hide|exit|return)\b|\bshowing\s+detailed\s+transcript\b/i;
export const TABBED_VIEWER_HEADER_RE = /(?:^|\s)(?:Settings\s+Status\s+(?:Config|Usage)|Status\s+Config\s+Usage)(?:\s|$)/i;

/**
 * Hard Veto: returns true when the visible terminal screen is waiting on a
 * human approval, permission decision, auth check, or question picker.
 */
export function isInteractiveApprovalOrQuestion(screen: string): boolean {
  const tail = stripTerminalAnsi(screen)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-INTERACTIVE_APPROVAL_TAIL_LINES);
  return !!collapsedQuestionPrompt(tail) || filterScannablePromptLines(tail).some((line) =>
    matchesStrictInteractivePromptLine(line, INTERACTIVE_APPROVAL_BASE_RE),
  );
}

/**
 * True when the screen unambiguously displays Antigravity's main framed chat composer (`>` between
 * horizontal borders with a `ctx ·` / `alt+s board` footer), which must never be treated as a
 * dismissable Swarm overlay.
 */
function hasFramedAgyComposer(screen: string): boolean {
  const nonEmpty = stripTerminalAnsi(screen).split("\n").map((l) => l.trim()).filter(Boolean);
  if (nonEmpty.length < 3) return false;
  const tail16 = nonEmpty.slice(-16);
  const hasAgyFooter = tail16.slice(-4).some(
    (l) =>
      AGY_NON_WORKING_FOOTER_RE.test(l) ||
      AGY_WORKING_FOOTER_RE.test(l) ||
      AGY_ARTIFACT_HINT_RE.test(l) ||
      /\balt\+s\s+board\b/i.test(l),
  );
  return hasAgyFooter && findFramedComposerRange(tail16) !== null;
}

/**
 * True when Antigravity's `/swarm` board OR a drilled-in nested worker detail panel is open.
 * Strictly obeys Hard Veto for interactive approval/question prompts and active framed composers.
 */
export function isSwarmSubscreen(screen: string): boolean {
  if (!screen) return false;
  const plain = stripTerminalAnsi(screen);
  if (isInteractiveApprovalOrQuestion(plain)) return false;
  if (hasFramedAgyComposer(plain)) return false;
  if (/^Swarm board\b/im.test(plain)) return true;
  const lines = plain.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  if (lines.slice(0, 6).some((l) => SWARM_NESTED_HEADER_RE.test(l))) return true;
  return lines.slice(-6).some((l) => !WORKING_INLINE_HINT_RE.test(l) && SWARM_NESTED_TAIL_RE.test(l));
}

/**
 * True when a full-screen interactive viewer/overlay (e.g. `/swarm board`,
 * nested Swarm worker detail panels, `/status`, `/usage` viewers) is open and captures input even
 * while the agent is `"working"`. Explicitly never matches `"esc to interrupt"` or `"esc to cancel"`.
 */
export function isViewerSubscreen(screen: string): boolean {
  const plain = stripTerminalAnsi(screen);
  if (isInteractiveApprovalOrQuestion(plain)) return false;
  if (hasFramedAgyComposer(plain)) return false;
  if (isSwarmSubscreen(plain)) return true;
  const lines = plain.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.slice(0, 8).some((l) => TABBED_VIEWER_HEADER_RE.test(l)) && !/shift\+tab\s+to\s+cycle/i.test(lines.slice(-4).join("\n"))) {
    return true;
  }
  const tail = lines.slice(-6);
  if (tail.some((l) => TRANSCRIPT_CTRL_O_RE.test(l)) || lines.slice(0, 4).some((l) => TRANSCRIPT_CTRL_O_RE.test(l))) return true;
  return tail.some((l) => !WORKING_INLINE_HINT_RE.test(l) && VIEWER_SUBSCREEN_TAIL_PATTERNS.some((re) => re.test(l)));
}

/**
 * True when the screen shows a viewer sub-screen or modal picker footer
 * ("Esc to cancel", "Enter to confirm · Esc to exit"…), i.e. typed text would go into the panel.
 */
export function endsInPanel(screen: string): boolean {
  const plain = stripTerminalAnsi(screen);
  if (isViewerSubscreen(plain)) return true;
  const tail = plain.split("\n").map((l) => l.trim()).filter(Boolean).slice(-6);
  return tail.some((l) => {
    if (WORKING_INLINE_HINT_RE.test(l) || WORKING_SPINNER_PREFIX_RE.test(l)) return false;
    return MODAL_PICKER_TAIL_PATTERNS.some((re) => re.test(l));
  });
}
