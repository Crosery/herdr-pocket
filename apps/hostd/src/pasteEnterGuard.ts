import { stripVTControlCharacters } from "node:util";
import { findFramedComposerRange, isNonInteractiveFooterOrSwarmLine, isSingleConfirmOrChoicePromptLine } from "./screenApprovalGuard.ts";

/** Default delays (ms) before re-checking the composer and retrying Enter after paste. */
export const DEFAULT_PASTE_ENTER_RETRY_DELAYS_MS: readonly number[] = [260, 480];

const SCAN_TAIL_LINES = 32;
const EXTENDED_FRAMED_MAX_INNER_LINES = 18;
const UNFRAMED_SCAN_DEPTH = 12;

const SINGLE_LINE_SLASH_CMD_RE = /^\/[a-zA-Z0-9._:-]+(?:[ \t][^\r\n]*)?$/;
const COMPOSER_BORDER_RE = /^[╭╰┌└─━═┄┈-][─━═┄┈-]{6,}[╮╯┐┘─━═┄┈-]?$/;
const BOX_TOP_BORDER_RE = /^[╭┌][─━═┄┈-]{6,}[╮┐]?$/;
const BOX_BOTTOM_BORDER_RE = /^[╰└][─━═┄┈-]{6,}[╯┘]?$/;
const COMPOSER_PROMPT_LINE_RE = /^[❯›>▌](?:\s.*)?$/;
const PASTE_PLACEHOLDER_RE = /\[(?:Pasted(?:\s+(?:text|content))?(?:\s+#\d+)?[^\]]{0,48})\]/gi;
const WORKING_HINT_RE = /\besc\s+(?:to\s+)?(?:interrupt|cancel)\b|\bctx\s*[·•|]\s*workin(?:g)?\b|按\s*esc\s*中断/i;
const COMPOSER_FOOTER_RE =
  /\b(?:ctx\s*[·•|]\s*(?:idle|done|reviewing|workin(?:g)?|swarm_wait)|shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts|for\s+shortcuts|context\s+left|bypass\s+permissions\s+on|plan\s+mode\s+on|accept\s+edits\s+on|auto-?accept\s+edits|alt\+s\s+board|alt\+x\s+dismiss)\b|\b\d+\s+artifacts?\s*[·•|]\s*\/artifact\s+to\s+review\b|\b\d+\s+posts?\s*[·•|]\s*alt\+s\b|\b\d+(?:\.\d+)?%\s*(?:ctx|context|\/\s*\d+[kKmM]?)\b|^[●⏺•○]?\s*(?:Swarm\(|Agent\()|^[●⏺•○]\s+\[[0-2]?\d:\d{2}(?::\d{2})?\]\s+\S|^(?:π|pi)\s*(?:>|[·•|])/i;
const PLACEHOLDER_DRAFT_RE =
  /^(?:ask\s+(?:anything|[a-z0-9._-]+\s+to\s+do\s+anything|a\s+follow-up\s+question)|type\s+(?:a\s+|your\s+)?(?:message|prompt)(?:\.{3}|…)?)$/i;
const MODAL_HARD_VETO_RE =
  /\bsecret\s+detected\b|\[LOCK(?:\s*#\d+)?\]|\bpress\s+enter\s+to\s+(?:confirm|approve|select)\b|\b(?:yes|allow)\s*,\s*and\s+don'?t\s+ask\b|\bdo\s+you\s+trust\b|\btrust\s+(?:this|the)\s+(?:folder|directory|workspace|files)\b/i;

export type PasteSubmitScreenState = "empty" | "working" | "pending_paste" | "veto" | "unknown";

export interface PasteScreenDetectors {
  harness?: string;
  beforeText?: string;
  detectInteraction?: (screen: string) => boolean;
  isApprovalOrQuestion?: (screen: string) => boolean;
  endsInPanel?: (screen: string) => boolean;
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

function isFooterLine(line: string): boolean {
  return isNonInteractiveFooterOrSwarmLine(line) || COMPOSER_FOOTER_RE.test(line);
}

function isUnmatchedPromptChoiceLine(line: string, sentLines: ReadonlySet<string>): boolean {
  const norm = line.replace(/\s+/g, "");
  return !sentLines.has(norm) && isSingleConfirmOrChoicePromptLine(line);
}

function findExtendedFramedComposer(lines: readonly string[], sentLines: ReadonlySet<string>): { start: number; end: number } | null {
  if (lines.length < 3) return null;
  const minPromptIdx = Math.max(1, lines.length - SCAN_TAIL_LINES);
  for (let i = lines.length - 2; i >= minPromptIdx; i -= 1) {
    const promptLine = stripBoxSides(lines[i]!);
    const upperLine = lines[i - 1]!;
    if (!COMPOSER_BORDER_RE.test(upperLine)) continue;
    if (!COMPOSER_PROMPT_LINE_RE.test(promptLine) || isSingleConfirmOrChoicePromptLine(promptLine)) continue;
    let closingIdx = -1;
    let invalid = false;
    const maxEnd = Math.min(lines.length - 1, i + EXTENDED_FRAMED_MAX_INNER_LINES);
    for (let end = i + 1; end <= maxEnd; end += 1) {
      const candidate = lines[end]!;
      if (COMPOSER_BORDER_RE.test(candidate)) {
        closingIdx = end;
        break;
      }
      if (isUnmatchedPromptChoiceLine(stripBoxSides(candidate), sentLines)) {
        invalid = true;
        break;
      }
    }
    if (closingIdx < 0 || invalid) continue;
    const below = lines.slice(closingIdx + 1);
    const hasFooter = below.some(isFooterLine);
    const isRoundedBox = BOX_TOP_BORDER_RE.test(upperLine) && BOX_BOTTOM_BORDER_RE.test(lines[closingIdx]!);
    if (hasFooter || (isRoundedBox && (below.length === 0 || below.every(isFooterLine)))) {
      return { start: i - 1, end: closingIdx };
    }
  }
  return null;
}

function findUnframedComposer(lines: readonly string[], sentLines: ReadonlySet<string>): { start: number; end: number } | null {
  let footerStart = lines.length;
  while (footerStart > 0 && isFooterLine(lines[footerStart - 1]!)) footerStart -= 1;
  if (footerStart >= lines.length) return null;
  const minIdx = Math.max(0, footerStart - UNFRAMED_SCAN_DEPTH);
  for (let i = footerStart - 1; i >= minIdx; i -= 1) {
    const line = lines[i]!;
    if (COMPOSER_BORDER_RE.test(line)) continue;
    if (COMPOSER_PROMPT_LINE_RE.test(line) && !isSingleConfirmOrChoicePromptLine(line)) {
      const inner = lines.slice(i, footerStart).filter((l) => !COMPOSER_BORDER_RE.test(l));
      if (inner.some((l, idx) => idx > 0 && isUnmatchedPromptChoiceLine(l, sentLines))) return null;
      return { start: i - 1, end: footerStart };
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
  const tailRaw = tail.join("\n");
  if (MODAL_HARD_VETO_RE.test(tailRaw)) return "veto";

  const sentLines = new Set(
    sentText
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => l.replace(/\s+/g, ""))
      .filter(Boolean),
  );
  const framed = findFramedComposerRange(tail) ?? findExtendedFramedComposer(tail, sentLines);
  const range = framed ?? findUnframedComposer(tail, sentLines);
  if (!range) {
    if (opts.detectInteraction?.(tailRaw) || opts.isApprovalOrQuestion?.(tailRaw) || opts.endsInPanel?.(tailRaw)) {
      return "veto";
    }
    return WORKING_HINT_RE.test(tailRaw) ? "working" : "unknown";
  }

  const outsideLines = [...tail.slice(0, Math.max(0, range.start + (framed ? 0 : 1))), ...tail.slice(range.end + (framed ? 1 : 0))];
  const outsideText = outsideLines.join("\n");
  if (
    opts.detectInteraction?.(outsideText) ||
    opts.isApprovalOrQuestion?.(outsideText) ||
    opts.endsInPanel?.(outsideText)
  ) {
    return "veto";
  }
  if (WORKING_HINT_RE.test(outsideText)) return "working";

  const innerLines = tail
    .slice(range.start + 1, range.end)
    .map(stripBoxSides)
    .filter((l) => l.length > 0 && !COMPOSER_BORDER_RE.test(l));
  if (!innerLines.length) return "empty";

  const first = innerLines[0]!.replace(/^[❯›>▌]\s?/, "");
  const draft = [first, ...innerLines.slice(1)].join("\n").trim();
  const normDraft = draft.replace(/\s+/g, "");
  const normSent = sentText.replace(/\s+/g, "");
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
 * `/new`) and retries raw `\r` at most twice while re-verifying all target & modal vetoes.
 */
export async function confirmPasteSubmitted(
  deps: ConfirmPasteSubmittedDeps,
): Promise<{ status: PasteSubmitScreenState | "stopped" | "error" | "unconfirmed"; retries: number }> {
  const delays = deps.retryDelaysMs ?? DEFAULT_PASTE_ENTER_RETRY_DELAYS_MS;
  const wait = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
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

    const state = inspectPasteSubmitScreen(screen, deps.text, {
      harness: deps.harness,
      beforeText: deps.beforeText,
      detectInteraction: deps.detectInteraction,
      isApprovalOrQuestion: deps.isApprovalOrQuestion,
      endsInPanel: deps.endsInPanel,
    });
    if (state !== "pending_paste") return { status: state, retries };

    if (!deps.canContinue()) return { status: "stopped", retries };
    try {
      await deps.sendEnter();
      retries += 1;
    } catch {
      return { status: "error", retries };
    }
  }
  return { status: "unconfirmed", retries };
}
