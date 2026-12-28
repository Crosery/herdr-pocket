import { stripVTControlCharacters } from "node:util";
import type { PasteOptions } from "./hcscreen.ts";
import {
  AUTH_MODAL_RE,
  INTERACTIVE_PROMPT_TAIL_BASE_RE,
  isNonInteractiveFooterOrSwarmLine,
  isSingleConfirmOrChoicePromptLine,
  matchesInteractiveChineseApprovalPrompt,
  matchesStrictInteractivePromptLine,
} from "./screenApprovalGuard.ts";

/** Default delays (ms) before re-checking the composer and retrying Enter after paste. */
export const DEFAULT_PASTE_ENTER_RETRY_DELAYS_MS: readonly number[] = [260, 480];
/** Default delay (ms) after the last retry Enter before taking the final verification snapshot. */
export const DEFAULT_PASTE_FINAL_CHECK_DELAY_MS = 260;

const SCAN_TAIL_LINES = 48;
const EXTENDED_FRAMED_MAX_INNER_LINES = 30;
const UNFRAMED_SCAN_DEPTH = 30;
const OMP_BAND_MAX_INNER_LINES = 30;
const MODAL_ABOVE_CONTEXT_LINES = 14;
const UNMATCHED_WORKING_TAIL_LINES = 5;

const SINGLE_LINE_SLASH_CMD_RE = /^\/[a-zA-Z0-9._:-]+(?:[ \t][^\r\n]*)?$/;
const COMPOSER_BORDER_RE = /^[╭╰┌└─━═┄┈-][─━═┄┈-]{6,}[╮╯┐┘─━═┄┈-]?$/;
const BOX_TOP_BORDER_RE = /^[╭┌][─━═┄┈-]{6,}[╮┐]?$/;
const BOX_BOTTOM_BORDER_RE = /^[╰└][─━═┄┈-]{6,}[╯┘]?$/;
const COMPOSER_PROMPT_LINE_RE = /^[❯›>▌](?:\s.*)?$/;
const EMPTY_COMPOSER_PROMPT_RE = /^[❯›>▌]\s*$/;
const OMP_BAND_HEADER_RE = /^(?:π(?:\s|$)|pi\s*(?:[>›▸▶·•|│┃]|$))/i;
const OMP_BAND_CONT_RE = /[▶▸]\s*[─━═┄┈-]{2,}|\d+(?:\.\d+)?%\s*[─━═┄┈-]{2,}|[─━═┄┈-]{3,}[│┃][─━═┄┈-]{3,}/;
const OMP_BAND_PROMPT_RE = /^[╰└][─━](?:\s.*|(?![─━═┄┈-]).*)?$/;
const PASTE_PLACEHOLDER_RE = /\[(?:Pasted(?:\s+(?:text|content))?(?:\s+#\d+)?[^\]]{0,48})\]/gi;
const WORKING_HINT_RE = /\besc\s+(?:to\s+)?(?:interrupt|cancel)\b|\bctx\s*[·•|]\s*workin(?:g)?\b|按\s*esc\s*中断/i;
const ACTIVE_WORKING_ABOVE_RE =
  /^(?:[⣾⣽⣻⢿⡿⣟⣯⣷⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✢✶✳✻✽●⏺•]\s+.*(?:esc\s+(?:to\s+)?(?:interrupt|cancel)|按\s*esc\s*中断)|(?:esc\s+(?:to\s+)?(?:interrupt|cancel)|按\s*esc\s*中断)\b)|\(\s*(?:[^()]*[•·]\s*)?(?:esc\s+(?:to\s+)?(?:interrupt|cancel)|按\s*esc\s*中断)\s*\)\s*$/i;
const COMPOSER_FOOTER_RE =
  /\b(?:ctx\s*[·•|]\s*(?:idle|done|reviewing|workin(?:g)?|swarm_wait)|shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts|for\s+shortcuts|context\s+left|bypass\s+permissions\s+on|plan\s+mode\s+on|accept\s+edits\s+on|auto-?accept\s+edits|alt\+s\s+board|alt\+x\s+dismiss)\b|\b\d+\s+artifacts?\s*[·•|]\s*\/artifact\s+to\s+review\b|\b\d+\s+posts?\s*[·•|]\s*alt\+s\b|\b\d+(?:\.\d+)?%\s*(?:ctx|context|left|\/\s*\d+[kKmM]?)\b|^[●⏺•○]?\s*(?:Swarm\(|Agent\()|^[●⏺•○]\s+\[[0-2]?\d:\d{2}(?::\d{2})?\]\s+\S|^(?:π|pi)\s*(?:>|[·•|])/i;
const PLACEHOLDER_DRAFT_RE =
  /^(?:ask\s+(?:anything|[a-z0-9._-]+\s+to\s+do\s+anything|a\s+follow-up\s+question)|type\s+(?:a\s+|your\s+)?(?:message|prompt)(?:\.{3}|…)?)$/i;
const MODAL_HARD_VETO_RE =
  /\bsecret\s+detected\b|\[LOCK(?:\s*#\d+)?\]|\bpress\s+enter\s+to\s+(?:confirm|approve|select)\b|\b(?:yes|allow)\s*,\s*and\s+don'?t\s+ask\b|\bdo\s+you\s+trust\b|\btrust\s+(?:this|the)\s+(?:folder|directory|workspace|files)\b/i;

export type PasteSubmitScreenState = "empty" | "working" | "pending_paste" | "veto" | "unknown";

/** Positive proof local to a claimed restart, not a waiver for other guarded sends. */
export interface RestartEchoGuard {
  read: () => Promise<string>;
  owns: (screen: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

export interface HcSendOptions extends PasteOptions {
  restartEcho?: RestartEchoGuard;
  /** Live effective/calibrated status (e.g. Host after falseWorking / falseReviewBlocked demotion). */
  getStatus?: () => string;
  /** Explicitly allow `dismissSubscreens` when `checkTarget` is supplied (e.g. ChatUI send queue). */
  dismissSubscreens?: boolean;
}

export interface PasteScreenDetectors {
  harness?: string;
  beforeText?: string;
  detectInteraction?: (screen: string) => boolean;
  isApprovalOrQuestion?: (screen: string) => boolean;
  endsInPanel?: (screen: string) => boolean;
}

interface SentTextContext {
  sentText: string;
  normSent: string;
  sentLines: ReadonlySet<string>;
  beforeText?: string;
}

interface ComposerMatch {
  kind: "framed" | "omp_band" | "unframed";
  outerStart: number;
  innerStart: number;
  innerEnd: number;
  outerEnd: number;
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

/** True when capturing a pre-paste visible snapshot is useful for collapsed paste placeholder checks. */
export function shouldCapturePasteBeforeText(text: string): boolean {
  return text.includes("\n") || text.includes("\r") || text.length >= 60;
}

/** Evaluates whether post-paste verification may continue checking / retrying Enter. */
export function canContinuePasteVerify(opts: {
  checkTarget?: () => void;
  isLive: boolean;
  isShell: boolean;
  rawStatus: string;
  initialRawStatus: string;
  initialEffectiveStatus: string;
  effectiveStatus?: string;
}): boolean {
  try {
    opts.checkTarget?.();
  } catch {
    return false;
  }
  if (!opts.isLive || opts.isShell) return false;
  const isReady = (st: string) => st === "idle" || st === "done";
  const wasDemoted = isReady(opts.initialEffectiveStatus) && !isReady(opts.initialRawStatus);
  if (wasDemoted) {
    // Caller demoted stale falseWorking / falseReviewBlocked: keep verifying while raw status is unchanged or ready.
    return isReady(opts.rawStatus) || opts.rawStatus === opts.initialRawStatus;
  }
  if (!isReady(opts.rawStatus)) return false;
  return opts.effectiveStatus === undefined || isReady(opts.effectiveStatus);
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

function stripPromptPrefix(line: string, kind: ComposerMatch["kind"]): string {
  return kind === "omp_band" ? line.replace(/^[╰└][─━]\s?/, "") : line.replace(/^[❯›>▌]\s?/, "");
}

function isFooterLine(line: string): boolean {
  return isNonInteractiveFooterOrSwarmLine(line) || COMPOSER_FOOTER_RE.test(line);
}

function buildSentContext(sentText: string, beforeText?: string): SentTextContext {
  const sentLines = new Set(
    sentText
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => l.replace(/\s+/g, ""))
      .filter(Boolean),
  );
  return {
    sentText,
    normSent: sentText.replace(/\s+/g, ""),
    sentLines,
    beforeText,
  };
}

function extractDraftFromInner(innerLines: readonly string[], kind: ComposerMatch["kind"]): string {
  if (!innerLines.length) return "";
  const first = stripPromptPrefix(innerLines[0]!, kind);
  return [first, ...innerLines.slice(1)].join("\n").trim();
}

function lineMatchesSentText(strippedLine: string, normDraft: string, sentCtx: SentTextContext): boolean {
  const normLine = strippedLine.replace(/\s+/g, "");
  if (!normLine) return true;
  if (sentCtx.sentLines.has(normLine)) return true;
  if (normLine.length >= 2 && sentCtx.normSent.includes(normLine)) return true;
  if (
    normLine.length === 1 &&
    sentCtx.normSent.includes(normLine) &&
    (sentCtx.normSent === normDraft || (normDraft.length >= 4 && sentCtx.normSent.includes(normDraft)))
  ) {
    return true;
  }
  if (/…|\.{3,}/.test(normLine)) {
    const parts = normLine.split(/…|\.{3,}/).filter((p) => p.length >= 4);
    if (parts.length >= 2 && parts.every((p) => sentCtx.normSent.includes(p))) return true;
  }
  return false;
}

function hasUnmatchedInteractiveInnerLine(
  innerLines: readonly string[],
  kind: ComposerMatch["kind"],
  sentCtx: SentTextContext,
): boolean {
  if (!innerLines.length) return false;
  for (const line of innerLines) {
    if (MODAL_HARD_VETO_RE.test(line) || AUTH_MODAL_RE.test(line)) return true;
  }
  const draft = extractDraftFromInner(innerLines, kind);
  const normDraft = draft.replace(/\s+/g, "");
  if (!normDraft || (PLACEHOLDER_DRAFT_RE.test(draft) && normDraft !== sentCtx.normSent)) {
    return false;
  }
  for (let idx = 0; idx < innerLines.length; idx += 1) {
    const rawLine = innerLines[idx]!;
    if (!isSingleConfirmOrChoicePromptLine(rawLine)) continue;
    const stripped = idx === 0 ? stripPromptPrefix(rawLine, kind) : rawLine;
    if (!lineMatchesSentText(stripped, normDraft, sentCtx)) return true;
  }
  return false;
}

function isInteractivePromptBetweenBorderAndFooter(line: string): boolean {
  if (COMPOSER_BORDER_RE.test(line) || isNonInteractiveFooterOrSwarmLine(line)) return false;
  return (
    AUTH_MODAL_RE.test(line) ||
    isSingleConfirmOrChoicePromptLine(line) ||
    matchesStrictInteractivePromptLine(line, INTERACTIVE_PROMPT_TAIL_BASE_RE) ||
    matchesInteractiveChineseApprovalPrompt(line)
  );
}

function findFramedComposer(lines: readonly string[], sentCtx: SentTextContext): ComposerMatch | null {
  if (lines.length < 3) return null;
  const minPromptIdx = Math.max(1, lines.length - SCAN_TAIL_LINES);
  for (let i = lines.length - 2; i >= minPromptIdx; i -= 1) {
    const promptLine = stripBoxSides(lines[i]!);
    const upperLine = lines[i - 1]!;
    if (!COMPOSER_BORDER_RE.test(upperLine)) continue;
    if (!COMPOSER_PROMPT_LINE_RE.test(promptLine)) continue;

    let closingIdx = -1;
    const maxEnd = Math.min(lines.length - 1, i + EXTENDED_FRAMED_MAX_INNER_LINES);
    for (let end = i + 1; end <= maxEnd; end += 1) {
      if (COMPOSER_BORDER_RE.test(lines[end]!)) {
        closingIdx = end;
        break;
      }
    }
    if (closingIdx < 0) continue;

    const inner = lines
      .slice(i, closingIdx)
      .map(stripBoxSides)
      .filter((l) => l.length > 0 && !COMPOSER_BORDER_RE.test(l));
    if (hasUnmatchedInteractiveInnerLine(inner, "framed", sentCtx)) continue;

    const below = lines.slice(closingIdx + 1);
    const firstFooterIdx = below.findIndex(isFooterLine);
    if (firstFooterIdx >= 0) {
      if (below.slice(0, firstFooterIdx).some(isInteractivePromptBetweenBorderAndFooter)) continue;
      return { kind: "framed", outerStart: i - 1, innerStart: i, innerEnd: closingIdx, outerEnd: closingIdx + 1 };
    }
    if (below.length === 0 || below.every(isFooterLine)) {
      const isRoundedBox = BOX_TOP_BORDER_RE.test(upperLine) && BOX_BOTTOM_BORDER_RE.test(lines[closingIdx]!);
      if (isRoundedBox || (closingIdx === i + 1 && EMPTY_COMPOSER_PROMPT_RE.test(promptLine))) {
        return { kind: "framed", outerStart: i - 1, innerStart: i, innerEnd: closingIdx, outerEnd: closingIdx + 1 };
      }
    }
  }
  return null;
}

function findOmpBandComposer(lines: readonly string[], sentCtx: SentTextContext): ComposerMatch | null {
  if (lines.length < 2) return null;
  let footerEnd = lines.length;
  while (footerEnd > 0) {
    const line = lines[footerEnd - 1]!;
    if (OMP_BAND_HEADER_RE.test(line) || OMP_BAND_PROMPT_RE.test(line)) break;
    const normLine = line.replace(/\s+/g, "");
    if (sentCtx.sentLines.has(normLine) || (normLine.length >= 4 && sentCtx.normSent.includes(normLine))) break;
    if (isFooterLine(line) || WORKING_HINT_RE.test(line)) {
      footerEnd -= 1;
      continue;
    }
    break;
  }
  if (footerEnd < 2) return null;

  const minPromptIdx = Math.max(1, footerEnd - OMP_BAND_MAX_INNER_LINES);
  for (let i = footerEnd - 1; i >= minPromptIdx; i -= 1) {
    const promptLine = lines[i]!;
    if (COMPOSER_BORDER_RE.test(promptLine) || !OMP_BAND_PROMPT_RE.test(promptLine)) continue;

    let headerIdx = -1;
    const minHeaderIdx = Math.max(0, i - 3);
    for (let h = i - 1; h >= minHeaderIdx; h -= 1) {
      const candidate = lines[h]!;
      if (OMP_BAND_HEADER_RE.test(candidate)) {
        headerIdx = h;
        break;
      }
      if (!OMP_BAND_CONT_RE.test(candidate) && !COMPOSER_BORDER_RE.test(candidate)) {
        break;
      }
    }
    if (headerIdx < 0) continue;

    const inner = lines.slice(i, footerEnd);
    if (hasUnmatchedInteractiveInnerLine(inner, "omp_band", sentCtx)) continue;
    return { kind: "omp_band", outerStart: headerIdx, innerStart: i, innerEnd: footerEnd, outerEnd: footerEnd };
  }
  return null;
}

function findUnframedComposer(lines: readonly string[], sentCtx: SentTextContext): ComposerMatch | null {
  let footerStart = lines.length;
  while (footerStart > 0 && isFooterLine(lines[footerStart - 1]!)) footerStart -= 1;
  if (footerStart >= lines.length || footerStart === 0) return null;
  const minIdx = Math.max(0, footerStart - UNFRAMED_SCAN_DEPTH);
  for (let i = footerStart - 1; i >= minIdx; i -= 1) {
    const line = lines[i]!;
    if (COMPOSER_BORDER_RE.test(line)) continue;
    if (!COMPOSER_PROMPT_LINE_RE.test(line)) continue;
    const inner = lines.slice(i, footerStart).filter((l) => !COMPOSER_BORDER_RE.test(l));
    if (hasUnmatchedInteractiveInnerLine(inner, "unframed", sentCtx)) return null;
    return { kind: "unframed", outerStart: i, innerStart: i, innerEnd: footerStart, outerEnd: footerStart };
  }
  return null;
}

function matchesPendingDraft(draft: string, sentText: string, beforeText?: string): boolean {
  const normDraft = draft.replace(/\s+/g, "");
  const normSent = sentText.replace(/\s+/g, "");
  if (!normDraft || !normSent) return false;
  if (PLACEHOLDER_DRAFT_RE.test(draft.trim()) && normDraft !== normSent) return false;
  if (normDraft === normSent) return true;

  if (sentText.includes("\n") || sentText.includes("\r") || sentText.length >= 80) {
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

  const sentCtx = buildSentContext(sentText, opts.beforeText);
  const framed = findFramedComposer(tail, sentCtx);
  const ompBand = findOmpBandComposer(tail, sentCtx);
  const match =
    ompBand && (!framed || ompBand.innerStart >= framed.outerEnd)
      ? ompBand
      : (framed ?? findUnframedComposer(tail, sentCtx));

  if (!match) {
    const modalWindow = tail.slice(-20).join("\n");
    if (MODAL_HARD_VETO_RE.test(modalWindow)) return "veto";
    const tailRaw = tail.join("\n");
    if (opts.detectInteraction?.(tailRaw) || opts.isApprovalOrQuestion?.(tailRaw) || opts.endsInPanel?.(tailRaw)) {
      return "veto";
    }
    const bottomStatus = tail.slice(-UNMATCHED_WORKING_TAIL_LINES).join("\n");
    return WORKING_HINT_RE.test(bottomStatus) ? "working" : "unknown";
  }

  const aboveLines = tail.slice(0, match.outerStart);
  const rawInner = tail.slice(match.innerStart, match.innerEnd);
  const innerLines =
    match.kind === "framed"
      ? rawInner.map(stripBoxSides).filter((l) => l.length > 0 && !COMPOSER_BORDER_RE.test(l))
      : rawInner.filter((l) => l.length > 0 && !COMPOSER_BORDER_RE.test(l));
  const belowLines = tail.slice(match.outerEnd);

  const modalScope = [...aboveLines.slice(-MODAL_ABOVE_CONTEXT_LINES), ...innerLines, ...belowLines].join("\n");
  if (MODAL_HARD_VETO_RE.test(modalScope)) return "veto";

  const outsideText = [...aboveLines.slice(-MODAL_ABOVE_CONTEXT_LINES), ...belowLines].join("\n");
  if (
    outsideText &&
    (opts.detectInteraction?.(outsideText) ||
      opts.isApprovalOrQuestion?.(outsideText) ||
      opts.endsInPanel?.(outsideText))
  ) {
    return "veto";
  }

  const belowText = belowLines.join("\n");
  if (WORKING_HINT_RE.test(belowText) || aboveLines.slice(-2).some((l) => ACTIVE_WORKING_ABOVE_RE.test(l))) {
    return "working";
  }

  if (!innerLines.length) return "empty";
  const draft = extractDraftFromInner(innerLines, match.kind);
  const normDraft = draft.replace(/\s+/g, "");
  if (!normDraft || (PLACEHOLDER_DRAFT_RE.test(draft) && normDraft !== sentCtx.normSent)) return "empty";
  return matchesPendingDraft(draft, sentText, opts.beforeText) ? "pending_paste" : "unknown";
}

export interface ConfirmPasteSubmittedDeps {
  ownsRestartEcho?: RestartEchoGuard["owns"];
  text: string;
  harness?: string;
  beforeText?: string;
  retryDelaysMs?: readonly number[];
  finalCheckDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  canContinue: () => boolean;
  snapshot: () => Promise<string | null>;
  sendEnter: () => Promise<void>;
  detectInteraction?: (screen: string) => boolean;
  isApprovalOrQuestion?: (screen: string) => boolean;
  endsInPanel?: (screen: string) => boolean;
}

export interface ConfirmPasteSubmittedResult {
  status: PasteSubmitScreenState | "submitted" | "stopped" | "error" | "unconfirmed";
  retries: number;
  error?: unknown;
}

/**
 * Throws a descriptive error when post-paste confirmation proves the message stayed stuck
 * unsubmitted in the composer, was blocked by a modal, or failed guarded Enter retry.
 */
export function assertPasteSubmitOutcome(res: ConfirmPasteSubmittedResult): void {
  if (res.status === "unconfirmed") {
    throw new Error("消息已粘贴到终端输入框，但重试回车后仍未提交，请在终端查看");
  }
  if (res.status === "veto") {
    throw new Error("终端弹出确认或拦截界面，消息未自动提交，请在终端处理");
  }
  if (res.status === "error") {
    if (res.error instanceof Error) throw res.error;
    throw new Error("终端回车重试失败，消息可能未提交");
  }
}

/**
 * After `paste()` writes the payload and initial `\r`, checks whether the pasted text
 * is still sitting unsubmitted in an idle composer (e.g. TUI swallowed `\r` right after
 * `/new`) and retries raw `\r` at most twice while re-verifying all target & modal vetoes,
 * followed by a final verification snapshot after the last retry.
 */
export async function confirmPasteSubmitted(
  deps: ConfirmPasteSubmittedDeps,
): Promise<ConfirmPasteSubmittedResult> {
  const delays = deps.retryDelaysMs ?? DEFAULT_PASTE_ENTER_RETRY_DELAYS_MS;
  const wait = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const inspect = (screen: string): PasteSubmitScreenState =>
    deps.ownsRestartEcho ? (deps.ownsRestartEcho(screen) ? "pending_paste" : "unknown") :
    inspectPasteSubmitScreen(screen, deps.text, {
      harness: deps.harness,
      beforeText: deps.beforeText,
      detectInteraction: deps.detectInteraction,
      isApprovalOrQuestion: deps.isApprovalOrQuestion,
      endsInPanel: deps.endsInPanel,
    });
  let retries = 0;

  for (const delayMs of delays) {
    if (delayMs > 0) await wait(delayMs);
    if (!deps.canContinue()) return { status: "stopped", retries };

    let screen: string | null = null;
    try {
      screen = await deps.snapshot();
    } catch {
      return { status: "unknown", retries };
    }
    if (!screen) return { status: "unknown", retries };
    if (!deps.canContinue()) return { status: "stopped", retries };

    const state = inspect(screen);
    if (state !== "pending_paste") return { status: state, retries };

    if (!deps.canContinue()) return { status: "stopped", retries };
    try {
      await deps.sendEnter();
      retries += 1;
    } catch (error) {
      return { status: "error", retries, error };
    }
  }

  if (retries === 0) return { status: "unknown", retries };

  const finalDelayMs =
    deps.finalCheckDelayMs ??
    (deps.retryDelaysMs
      ? Math.min(delays[delays.length - 1] ?? 0, DEFAULT_PASTE_FINAL_CHECK_DELAY_MS)
      : DEFAULT_PASTE_FINAL_CHECK_DELAY_MS);
  if (finalDelayMs > 0) await wait(finalDelayMs);
  if (!deps.canContinue()) return { status: "stopped", retries };

  let finalScreen: string | null = null;
  try {
    finalScreen = await deps.snapshot();
  } catch {
    return { status: "unknown", retries };
  }
  if (!finalScreen) return { status: "unknown", retries };
  if (!deps.canContinue()) return { status: "stopped", retries };

  const finalState = inspect(finalScreen);
  if (finalState === "pending_paste") return { status: "unconfirmed", retries };
  if (finalState === "veto") return { status: "veto", retries };
  if (finalState === "empty" || finalState === "working") return { status: "submitted", retries };
  return { status: "unknown", retries };
}

export interface RunVerifiedHcPasteDeps {
  text: string;
  enter: boolean;
  harness?: string;
  opts?: HcSendOptions;
  pasteOpts: PasteOptions;
  inspected: boolean;
  initialRawStatus: string;
  initialEffectiveStatus: string;
  getTerminal: () => { isLive: boolean; isShell: boolean; rawStatus: string; cols?: number; rows?: number };
  paste: (cols?: number, rows?: number) => Promise<void>;
  snapshot: () => Promise<string | null>;
  sendRawEnter: (cols?: number, rows?: number) => Promise<void>;
  detectInteraction?: (screen: string) => boolean;
  isApprovalOrQuestion?: (screen: string) => boolean;
  endsInPanel?: (screen: string) => boolean;
}

/**
 * Executes `screens.paste()` with optional pre-paste snapshot capture and post-paste Enter
 * confirmation/retry (preserving full `verifyForeground` + `checkTarget` guards on every retry).
 * Returns `true` when paste completed (skipping CLI fallback), or `false` when unguarded paste
 * failed and caller may fall back to `hc send`.
 */
export async function runVerifiedHcPaste(deps: RunVerifiedHcPasteDeps): Promise<boolean> {
  const initial = deps.getTerminal();
  const restart = deps.inspected && deps.opts?.verifyForeground && deps.opts.checkTarget &&
    deps.pasteOpts.verifyForeground && deps.pasteOpts.checkTarget ? deps.opts.restartEcho : undefined;
  const verify = shouldVerifyPasteSubmit({
    enter: deps.enter,
    text: deps.text,
    status: deps.initialEffectiveStatus,
    hasVerifyForeground: !restart && Boolean(deps.opts?.verifyForeground || deps.inspected),
    isShell: initial.isShell,
  });
  const beforeText =
    verify && !restart && initial.isLive && shouldCapturePasteBeforeText(deps.text)
      ? ((await deps.snapshot()) ?? undefined)
      : undefined;

  try {
    await deps.paste(initial.cols, initial.rows);
  } catch (err) {
    if (deps.pasteOpts.checkTarget || deps.pasteOpts.verifyForeground) throw err;
    return false;
  }

  if (verify) {
    assertPasteSubmitOutcome(
      await confirmPasteSubmitted({
        text: deps.text,
        harness: deps.harness,
        beforeText,
        canContinue: () => {
          const cur = deps.getTerminal();
          return canContinuePasteVerify({
            checkTarget: deps.pasteOpts.checkTarget,
            isLive: cur.isLive,
            isShell: cur.isShell,
            rawStatus: cur.rawStatus,
            initialRawStatus: deps.initialRawStatus,
            initialEffectiveStatus: deps.initialEffectiveStatus,
            effectiveStatus: deps.opts?.getStatus?.(),
          });
        },
        snapshot: restart?.read ?? deps.snapshot,
        ownsRestartEcho: restart?.owns,
        sleep: restart?.sleep,
        sendEnter: async () => {
          // A claimed retry goes through the same serialized guarded editor
          // as the original paste; the final foreground check runs inside it.
          if (!restart) await deps.pasteOpts.verifyForeground?.();
          deps.pasteOpts.checkTarget?.();
          const cur = deps.getTerminal();
          await deps.sendRawEnter(cur.cols, cur.rows);
        },
        detectInteraction: deps.detectInteraction,
        isApprovalOrQuestion: deps.isApprovalOrQuestion,
        endsInPanel: deps.endsInPanel,
      }),
    );
  }
  return true;
}
