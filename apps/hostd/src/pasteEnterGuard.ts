import { stripVTControlCharacters } from "node:util";
import type { AgentStatus } from "@herdr-pocket/protocol";
import type { PasteOptions } from "./hcscreen.ts";
import {
  AUTH_MODAL_RE,
  INTERACTIVE_PROMPT_TAIL_BASE_RE,
  findFramedComposerRange,
  isNonInteractiveFooterOrSwarmLine,
  isSingleConfirmOrChoicePromptLine,
  matchesInteractiveChineseApprovalPrompt,
} from "./screenApprovalGuard.ts";

/** Default delays (ms) before re-checking the composer and retrying Enter after paste. */
export const DEFAULT_PASTE_ENTER_RETRY_DELAYS_MS: readonly number[] = [260, 480];

/** Error thrown when post-paste verification positively proves Enter was not accepted. */
export const PASTE_ENTER_NOT_ACCEPTED_ERROR =
  "消息已填入终端输入框但回车未被接收（可能被弹窗拦截或终端未就绪），请切到终端确认";

/** Minimum single-line character length where TUIs may collapse a paste into a `[Paste #N]` token. */
const LONG_PASTE_PLACEHOLDER_THRESHOLD_CHARS = 80;
const SCAN_TAIL_LINES = 32;
const EXTENDED_FRAMED_MAX_INNER_LINES = 18;
const UNFRAMED_SCAN_DEPTH = 12;
/** Lines immediately above a detected composer inspected for active inline spinner/working hints. */
const ABOVE_COMPOSER_WORKING_LOOKBACK_LINES = 3;
/** Bottom tail window inspected for working hints when no composer range is detected. */
const NO_COMPOSER_WORKING_TAIL_LINES = 6;

const SINGLE_LINE_SLASH_CMD_RE = /^\/[a-zA-Z0-9._:-]+(?:[ \t][^\r\n]*)?$/;
const COMPOSER_BORDER_RE = /^[╭╰┌└─━═┄┈-][─━═┄┈-]{6,}[╮╯┐┘─━═┄┈-]?$/;
const BOX_TOP_BORDER_RE = /^[╭┌][─━═┄┈-]{6,}[╮┐]?$/;
const BOX_BOTTOM_BORDER_RE = /^[╰└][─━═┄┈-]{6,}[╯┘]?$/;
const COMPOSER_PROMPT_LINE_RE = /^[❯›>▌](?:\s.*)?$/;
const EMPTY_COMPOSER_PROMPT_RE = /^[❯›>▌]\s*$/;
const OMP_BAND_HEADER_RE =
  /^[\uE000-\uF8FF\u2800-\u28FF\u25D0-\u25D3\s]*(?:π(?:-[\w.-]+)?|pi)[\s\u2800-\u28FF\u25D0-\u25D3]*(?:>|[·•|]|[\uE0B0-\uE0D4])/i;
const OMP_BAND_WORKING_RE =
  /[\u2800-\u28FF\u25D0-\u25D3\u238B]|\b\d+(?:\.\d+)?\s*[dhms]\s*(?:>|[\uE0B0-\uE0D4])/i;
const OMP_BAND_PROMPT_LINE_RE = /^╰─(?:\s.*)?$/;
const OMP_BOX_CLOSED_LINE_RE = /─+╯$/;
const PANEL_TITLED_TOP_BORDER_RE = /^╭─+\s*[^─╮\s]/;
const PASTE_PLACEHOLDER_RE = /\[(?:Pasted?(?:\s+(?:text|content))?(?:\s+#\d+)?[^\]]{0,48})\]/gi;
const WORKING_HINT_RE = /\besc\s+(?:to\s+)?(?:interrupt|cancel)\b|\bctx\s*[·•|]\s*workin(?:g)?\b|按\s*esc\s*中断/i;
const INLINE_WORKING_ABOVE_RE =
  /^[⣾⣽⣻⢿⡿⣟⣯⣷⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✢✶✳✻✽◐◑◒◓]\s+\S|^[●⏺•]\s+Running\b|\(\s*(?:[^()]*[•·]\s*)?esc\s+(?:to\s+)?(?:cancel|interrupt)\s*\)\s*$|\(\s*按\s*esc\s*(?:键)?\s*(?:取消|中断)\s*\)\s*$/i;
const COMPOSER_FOOTER_RE =
  /\b(?:ctx\s*[·•|]\s*(?:idle|done|reviewing|workin(?:g)?|swarm_wait)|shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts|for\s+shortcuts|context\s+left|bypass\s+permissions\s+on|plan\s+mode\s+on|accept\s+edits\s+on|auto-?accept\s+edits|alt\+s\s+board|alt\+x\s+dismiss)\b|\b\d+\s+artifacts?\s*[·•|]\s*\/artifact\s+to\s+review\b|\b\d+\s+posts?\s*[·•|]\s*alt\+s\b|\b\d+(?:\.\d+)?%\s*(?:ctx|context|\/\s*\d+[kKmM]?)\b|^[●⏺•○]?\s*(?:Swarm\(|Agent\()|^[●⏺•○]\s+\[[0-2]?\d:\d{2}(?::\d{2})?\]\s+\S|^(?:π|pi)\s*(?:>|[·•|])/i;
const PLACEHOLDER_DRAFT_RE =
  /^(?:ask\s+(?:anything|[a-z0-9._-]+\s+to\s+do\s+anything|a\s+follow-up\s+question)|type\s+(?:a\s+|your\s+)?(?:message|prompt)(?:\.{3}|…)?)$/i;
const MODAL_HARD_VETO_RE =
  /\bsecret\s+detected\b|\[LOCK(?:\s*#\d+)?\]|\bpress\s+enter\s+to\s+(?:confirm|approve|select)\b|\b(?:yes|allow)\s*,\s*and\s+don'?t\s+ask\b|\bdo\s+you\s+trust\b|\btrust\s+(?:this|the)\s+(?:folder|directory|workspace|files)\b/i;
const FOREGROUND_OR_TARGET_ERR_RE =
  /\b(?:foreground|exited\s+to\s+shell|target\b|session\s+changed|not\s+live|terminal\s+gone)\b/i;

export type PasteSubmitScreenState = "empty" | "working" | "pending_paste" | "veto" | "unknown";

export interface SendOptions extends PasteOptions {
  /** Explicitly control pre-paste subscreen dismissal (defaults to `!opts?.checkTarget`). */
  dismissSubscreens?: boolean;
  /** Host-calibrated pre-send status (preserves `falseWorking`/`falseReviewBlocked` demotions). */
  calibratedStatus?: AgentStatus;
}

export interface PasteScreenDetectors {
  harness?: string;
  beforeText?: string;
  detectInteraction?: (screen: string) => boolean;
  isApprovalOrQuestion?: (screen: string) => boolean;
  endsInPanel?: (screen: string) => boolean;
}

interface ComposerRange {
  blockStart: number;
  blockEnd: number;
  innerStart: number;
  innerEnd: number;
  kind: "framed" | "unframed" | "omp_band" | "omp_box";
  headerWorking?: boolean;
}

/** True when a payload is multiline or long enough that a TUI may collapse it into a `[Paste #N]` token. */
export function isLongOrMultilinePayload(text: string): boolean {
  return text.includes("\n") || text.includes("\r") || text.length >= LONG_PASTE_PLACEHOLDER_THRESHOLD_CHARS;
}

/**
 * Allows post-paste verification to continue unless raw status transitioned from
 * pre-paste idle/done (or a different status) into a newly active working/blocked state.
 */
export function canContinuePasteVerifyStatus(preRawStatus: AgentStatus, curRawStatus: AgentStatus): boolean {
  if (curRawStatus === "idle" || curRawStatus === "done") return true;
  if (curRawStatus === "working" || curRawStatus === "blocked") {
    return preRawStatus === curRawStatus;
  }
  return false;
}

/** True when a post-paste screen check and verified Enter retry should run. */
export function shouldVerifyPasteSubmit(opts: {
  enter: boolean;
  text: string;
  status: string;
  hasVerifyForeground: boolean;
  isShell: boolean;
}): boolean {
  if (!opts.enter || opts.hasVerifyForeground || opts.isShell) return false;
  if (opts.status !== "idle" && opts.status !== "done") return false;
  const trimmed = opts.text.trim();
  if (!trimmed) return false;
  return !(trimmed.length <= 240 && SINGLE_LINE_SLASH_CMD_RE.test(trimmed));
}

function normalizeTextLines(raw: string): string[] {
  return stripVTControlCharacters(raw)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function stripBoxSides(line: string): string {
  return line.replace(/^[│┃]\s?/, "").replace(/\s?[│┃]$/, "").trim();
}

function stripComposerPromptGlyph(line: string, allowBoxEnd = false): string {
  let out = line.trim();
  const hadBandStart = /^╰─(?:\s|$)/.test(out);
  out = out.replace(/^(?:[❯›>▌]|╰─)\s?/, "");
  if (hadBandStart || allowBoxEnd) {
    out = out.replace(/\s*─+╯$/, "");
  }
  return out.trim();
}

function isFooterLine(line: string): boolean {
  return isNonInteractiveFooterOrSwarmLine(line) || COMPOSER_FOOTER_RE.test(line);
}

function isHardModalOrApprovalLine(line: string): boolean {
  return (
    MODAL_HARD_VETO_RE.test(line) ||
    AUTH_MODAL_RE.test(line) ||
    INTERACTIVE_PROMPT_TAIL_BASE_RE.test(line) ||
    matchesInteractiveChineseApprovalPrompt(line)
  );
}

function isUnmatchedComposerPromptOrChoice(
  line: string,
  sentLines: ReadonlySet<string>,
  normSent: string,
  stripPromptGlyph: boolean,
  allowBoxEnd = false,
): boolean {
  const cleaned = line.trim();
  if (!cleaned) return false;
  const content = stripPromptGlyph
    ? stripComposerPromptGlyph(cleaned, allowBoxEnd)
    : (allowBoxEnd ? cleaned.replace(/\s*─+╯$/, "").trim() : cleaned);
  if (isHardModalOrApprovalLine(cleaned) || (content !== cleaned && isHardModalOrApprovalLine(content))) {
    return true;
  }
  const checkTarget = cleaned.startsWith("╰─") ? content : cleaned;
  if (!isSingleConfirmOrChoicePromptLine(cleaned) && !(checkTarget && isSingleConfirmOrChoicePromptLine(checkTarget))) {
    return false;
  }
  const norm = content.replace(/\s+/g, "");
  if (!norm) return false;
  if (sentLines.has(norm)) return false;
  if (norm.length >= 2 && normSent.includes(norm)) return false;
  return true;
}

function isComposerPromptStart(line: string): boolean {
  return COMPOSER_PROMPT_LINE_RE.test(line) || OMP_BAND_PROMPT_LINE_RE.test(line);
}

function findOmpBandComposer(
  lines: readonly string[],
  sentLines: ReadonlySet<string>,
  normSent: string,
): ComposerRange | null {
  if (lines.length < 2) return null;
  const minHeaderIdx = Math.max(0, lines.length - SCAN_TAIL_LINES);
  for (let i = lines.length - 2; i >= minHeaderIdx; i -= 1) {
    const header = lines[i]!;
    const promptLine = lines[i + 1]!;
    if (!OMP_BAND_HEADER_RE.test(header) || !OMP_BAND_PROMPT_LINE_RE.test(promptLine)) continue;

    let innerEnd = lines.length;
    if (OMP_BOX_CLOSED_LINE_RE.test(promptLine)) {
      innerEnd = i + 2;
    } else {
      for (let j = i + 2; j < lines.length; j += 1) {
        if (OMP_BOX_CLOSED_LINE_RE.test(lines[j]!)) {
          innerEnd = j + 1;
          break;
        }
      }
    }

    const headerWorking = OMP_BAND_WORKING_RE.test(header) || WORKING_HINT_RE.test(header);
    if (headerWorking) {
      return { blockStart: i, blockEnd: innerEnd, innerStart: i + 1, innerEnd, kind: "omp_band", headerWorking: true };
    }
    if (isUnmatchedComposerPromptOrChoice(promptLine, sentLines, normSent, true, true)) continue;
    let invalid = false;
    for (let k = i + 2; k < innerEnd; k += 1) {
      const allowEnd = k === innerEnd - 1 && OMP_BOX_CLOSED_LINE_RE.test(lines[k]!);
      if (isUnmatchedComposerPromptOrChoice(lines[k]!, sentLines, normSent, false, allowEnd)) {
        invalid = true;
        break;
      }
    }
    if (invalid) continue;
    return { blockStart: i, blockEnd: innerEnd, innerStart: i + 1, innerEnd, kind: "omp_band", headerWorking: false };
  }
  return null;
}

function findOmpBoxComposer(
  lines: readonly string[],
  sentLines: ReadonlySet<string>,
  normSent: string,
  opts: PasteScreenDetectors,
): ComposerRange | null {
  let endLimit = lines.length;
  while (endLimit > 0 && isFooterLine(lines[endLimit - 1]!)) endLimit -= 1;
  if (endLimit === 0) return null;
  const boxEndIdx = endLimit - 1;
  if (!OMP_BOX_CLOSED_LINE_RE.test(lines[boxEndIdx]!)) return null;

  const minIdx = Math.max(0, boxEndIdx - EXTENDED_FRAMED_MAX_INNER_LINES);
  for (let i = boxEndIdx; i >= minIdx; i -= 1) {
    const line = lines[i]!;
    if (OMP_BAND_PROMPT_LINE_RE.test(line)) {
      if (i > 0 && (/^[│┃]/.test(lines[i - 1]!) || PANEL_TITLED_TOP_BORDER_RE.test(lines[i - 1]!))) {
        return null;
      }
      const blockLines = lines.slice(i, boxEndIdx + 1);
      if (opts.endsInPanel?.(blockLines.join("\n"))) return null;
      if (isUnmatchedComposerPromptOrChoice(line, sentLines, normSent, true, i === boxEndIdx)) return null;
      for (let k = i + 1; k <= boxEndIdx; k += 1) {
        if (isUnmatchedComposerPromptOrChoice(lines[k]!, sentLines, normSent, false, k === boxEndIdx)) return null;
      }
      return { blockStart: i, blockEnd: boxEndIdx + 1, innerStart: i, innerEnd: boxEndIdx + 1, kind: "omp_box" };
    }
    if (COMPOSER_BORDER_RE.test(line)) break;
  }
  return null;
}

function findExtendedFramedComposer(
  lines: readonly string[],
  sentLines: ReadonlySet<string>,
  normSent: string,
): { start: number; end: number } | null {
  if (lines.length < 3) return null;
  const minPromptIdx = Math.max(1, lines.length - SCAN_TAIL_LINES);
  for (let i = lines.length - 2; i >= minPromptIdx; i -= 1) {
    const promptLine = stripBoxSides(lines[i]!);
    const upperLine = lines[i - 1]!;
    if (!COMPOSER_BORDER_RE.test(upperLine)) continue;
    if (!isComposerPromptStart(promptLine)) continue;
    if (isUnmatchedComposerPromptOrChoice(promptLine, sentLines, normSent, true, true)) continue;
    let closingIdx = -1;
    let invalid = false;
    const maxEnd = Math.min(lines.length - 1, i + EXTENDED_FRAMED_MAX_INNER_LINES);
    for (let end = i + 1; end <= maxEnd; end += 1) {
      const candidate = lines[end]!;
      if (COMPOSER_BORDER_RE.test(candidate)) {
        closingIdx = end;
        break;
      }
      const stripped = stripBoxSides(candidate);
      if (isUnmatchedComposerPromptOrChoice(stripped, sentLines, normSent, false, OMP_BOX_CLOSED_LINE_RE.test(stripped))) {
        invalid = true;
        break;
      }
    }
    if (closingIdx < 0 || invalid) continue;
    const below = lines.slice(closingIdx + 1);
    const hasFooter = below.some(isFooterLine);
    const isRoundedBox = BOX_TOP_BORDER_RE.test(upperLine) && BOX_BOTTOM_BORDER_RE.test(lines[closingIdx]!);
    const isEmptyFrame = closingIdx === i + 1 && EMPTY_COMPOSER_PROMPT_RE.test(promptLine);
    if (hasFooter || ((isRoundedBox || isEmptyFrame) && (below.length === 0 || below.every(isFooterLine)))) {
      return { start: i - 1, end: closingIdx };
    }
  }
  return null;
}

function findUnframedComposer(
  lines: readonly string[],
  sentLines: ReadonlySet<string>,
  normSent: string,
): ComposerRange | null {
  let footerStart = lines.length;
  while (footerStart > 0 && isFooterLine(lines[footerStart - 1]!)) footerStart -= 1;
  if (footerStart >= lines.length) return null;
  const minIdx = Math.max(0, footerStart - UNFRAMED_SCAN_DEPTH);
  for (let i = footerStart - 1; i >= minIdx; i -= 1) {
    const line = lines[i]!;
    if (COMPOSER_BORDER_RE.test(line)) continue;
    if (isComposerPromptStart(line) && !isUnmatchedComposerPromptOrChoice(line, sentLines, normSent, true, true)) {
      const inner = lines.slice(i, footerStart).filter((l) => !COMPOSER_BORDER_RE.test(l));
      if (
        inner.some(
          (l, idx) =>
            idx > 0 && isUnmatchedComposerPromptOrChoice(l, sentLines, normSent, false, idx === inner.length - 1 && OMP_BOX_CLOSED_LINE_RE.test(l)),
        )
      ) {
        return null;
      }
      return { blockStart: i, blockEnd: footerStart, innerStart: i, innerEnd: footerStart, kind: "unframed" };
    }
  }
  return null;
}

function matchesPendingDraft(draft: string, sentText: string, beforeText?: string): boolean {
  const normDraft = draft.replace(/\s+/g, "");
  const normSent = sentText.replace(/\s+/g, "");
  if (!normDraft || !normSent) return false;
  if (PLACEHOLDER_DRAFT_RE.test(draft.trim()) && normDraft !== normSent) return false;
  if (normDraft === normSent) return true;

  if (isLongOrMultilinePayload(sentText)) {
    const placeholders = draft.match(PASTE_PLACEHOLDER_RE);
    if (placeholders?.length) {
      const stripped = draft.replace(PASTE_PLACEHOLDER_RE, "").replace(/\s+/g, "");
      const prevNorm = beforeText ? stripVTControlCharacters(beforeText) : "";
      if (!stripped && placeholders.some((tok) => !prevNorm || !prevNorm.includes(tok))) {
        return true;
      }
    }
  }

  if (normDraft.length >= 6 && normSent.includes(normDraft)) return true;
  if (normSent.length >= 6 && normDraft.includes(normSent.slice(0, Math.min(24, normSent.length)))) return true;
  if (normSent.length >= 12 && normDraft.includes(normSent.slice(-Math.min(24, normSent.length)))) return true;

  if (/…|\.{3,}/.test(normDraft)) {
    const parts = normDraft.split(/…|\.{3,}/).filter((part) => part.length >= 4);
    if (parts.length >= 2 && parts.some((p) => p.length >= 6) && parts.every((p) => normSent.includes(p))) {
      return true;
    }
  }
  return false;
}

function toFramedComposerRange(raw: { start: number; end: number } | null): ComposerRange | null {
  if (!raw) return null;
  return { blockStart: raw.start, blockEnd: raw.end + 1, innerStart: raw.start + 1, innerEnd: raw.end, kind: "framed" };
}

/**
 * Classifies whether a live terminal snapshot still holds the just-pasted message
 * unsubmitted inside the active composer. Strictly vetoes approval/auth/panel/secret modals.
 */
export function inspectPasteSubmitScreen(
  screen: string,
  sentText: string,
  opts: PasteScreenDetectors = {},
): PasteSubmitScreenState {
  if (!screen) return "unknown";
  const tail = normalizeTextLines(screen).slice(-SCAN_TAIL_LINES);
  if (!tail.length) return "unknown";
  const tailRaw = tail.join("\n");
  if (MODAL_HARD_VETO_RE.test(tailRaw)) return "veto";

  const sentLines = new Set(
    sentText
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => l.replace(/\s+/g, ""))
      .filter(Boolean),
  );
  const normSent = sentText.replace(/\s+/g, "");

  const ompBand = findOmpBandComposer(tail, sentLines, normSent);
  const framedBase = findFramedComposerRange(tail);
  const framedExt = findExtendedFramedComposer(tail, sentLines, normSent);
  const framedBest =
    framedBase && framedExt
      ? (framedExt.end >= framedBase.end ? framedExt : framedBase)
      : (framedBase ?? framedExt);
  const framed = toFramedComposerRange(framedBest);

  let range: ComposerRange | null = null;
  if (ompBand && framed) {
    range = framed.blockStart > ompBand.blockStart ? framed : ompBand;
  } else {
    range = ompBand ?? framed ?? findUnframedComposer(tail, sentLines, normSent) ?? findOmpBoxComposer(tail, sentLines, normSent, opts);
  }

  if (!range) {
    if (opts.detectInteraction?.(tailRaw) || opts.isApprovalOrQuestion?.(tailRaw) || opts.endsInPanel?.(tailRaw)) {
      return "veto";
    }
    return WORKING_HINT_RE.test(tail.slice(-NO_COMPOSER_WORKING_TAIL_LINES).join("\n")) ? "working" : "unknown";
  }

  const aboveLines = tail.slice(0, range.blockStart);
  const belowLines = tail.slice(range.blockEnd);
  const outsideText = [...aboveLines, ...belowLines].join("\n");
  if (
    opts.detectInteraction?.(outsideText) ||
    opts.isApprovalOrQuestion?.(outsideText) ||
    opts.endsInPanel?.(outsideText)
  ) {
    return "veto";
  }
  if (range.headerWorking) return "working";
  if (belowLines.length > 0 && WORKING_HINT_RE.test(belowLines.join("\n"))) return "working";
  if (aboveLines.slice(-ABOVE_COMPOSER_WORKING_LOOKBACK_LINES).some((line) => INLINE_WORKING_ABOVE_RE.test(line))) {
    return "working";
  }

  const innerLines = tail
    .slice(range.innerStart, range.innerEnd)
    .map(stripBoxSides)
    .filter((l) => l.length > 0 && !COMPOSER_BORDER_RE.test(l));
  if (!innerLines.length) return "empty";

  const isOmpStyle = range.kind === "omp_band" || range.kind === "omp_box" || /^╰─(?:\s|$)/.test(innerLines[0]!);
  const first = stripComposerPromptGlyph(innerLines[0]!, isOmpStyle && innerLines.length === 1);
  const rest = innerLines.slice(1).map((line, idx, arr) =>
    isOmpStyle && idx === arr.length - 1 ? line.replace(/\s*─+╯$/, "").trim() : line,
  );
  const draft = [first, ...rest].join("\n").trim();
  const normDraft = draft.replace(/\s+/g, "");
  if (!normDraft || (PLACEHOLDER_DRAFT_RE.test(draft) && normDraft !== normSent)) return "empty";
  return matchesPendingDraft(draft, sentText, opts.beforeText) ? "pending_paste" : "unknown";
}

export interface ConfirmPasteSubmittedDeps {
  text: string;
  harness?: string;
  beforeText?: string;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  canContinue: () => boolean;
  snapshot: () => Promise<string | null>;
  sendEnter: () => Promise<void>;
  detectInteraction?: (screen: string) => boolean;
  isApprovalOrQuestion?: (screen: string) => boolean;
  endsInPanel?: (screen: string) => boolean;
}

/**
 * After `paste()` writes the payload and initial `\r`, checks whether the pasted text
 * is still sitting unsubmitted in an idle composer (e.g. TUI swallowed `\r` right after
 * `/new`) and retries raw `\r` at most twice while re-verifying all target & modal vetoes,
 * followed by a final post-retry verification snapshot.
 */
export async function confirmPasteSubmitted(
  deps: ConfirmPasteSubmittedDeps,
): Promise<{ status: PasteSubmitScreenState | "stopped" | "error" | "unconfirmed"; retries: number }> {
  const delays = deps.retryDelaysMs ?? DEFAULT_PASTE_ENTER_RETRY_DELAYS_MS;
  const wait = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const detectors: PasteScreenDetectors = {
    harness: deps.harness,
    beforeText: deps.beforeText,
    detectInteraction: deps.detectInteraction,
    isApprovalOrQuestion: deps.isApprovalOrQuestion,
    endsInPanel: deps.endsInPanel,
  };
  let retries = 0;

  const inspectNow = async (): Promise<PasteSubmitScreenState | "stopped"> => {
    if (!deps.canContinue()) return "stopped";
    let screen: string | null = null;
    try {
      screen = await deps.snapshot();
    } catch {
      return "unknown";
    }
    if (!screen) return "unknown";
    if (!deps.canContinue()) return "stopped";
    return inspectPasteSubmitScreen(screen, deps.text, detectors);
  };

  for (const delayMs of delays) {
    if (delayMs > 0) await wait(delayMs);
    const state = await inspectNow();
    if (state !== "pending_paste") return { status: state, retries };

    if (!deps.canContinue()) return { status: "stopped", retries };
    try {
      await deps.sendEnter();
      retries += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      if (FOREGROUND_OR_TARGET_ERR_RE.test(msg) || !deps.canContinue()) {
        return { status: "stopped", retries };
      }
      return { status: "error", retries };
    }
  }

  if (retries === 0) return { status: "unconfirmed", retries };
  const finalVerifyDelayMs = delays.every((d) => d <= 0) ? 0 : (delays[0] || DEFAULT_PASTE_ENTER_RETRY_DELAYS_MS[0]!);
  if (finalVerifyDelayMs > 0) await wait(finalVerifyDelayMs);
  return { status: await inspectNow(), retries };
}
