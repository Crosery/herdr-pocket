import {
  AGY_MODAL_APPROVAL_BASE_RE,
  findFramedComposerRange,
  isSingleConfirmOrChoicePromptLine,
  matchesStrictInteractivePromptLine,
} from "./screenApprovalGuard.ts";

/**
 * Antigravity `Approve plan` false-block verification gate & framed-composer matcher (T-031).
 *
 * Prevents unverified `hc` `blocked / permission / "Approve plan"` transitions (caused by a
 * lingering `· reviewing` footer after an artifact was produced) from flashing a false approval
 * banner before live screen inspection, while ensuring 100% recall on genuine approvals.
 */

export type ReviewBlockVerdictState = "pending" | "confirmed" | "demoted";

interface ReviewBlockVerdictEntry {
  rawSig: string;
  state: ReviewBlockVerdictState;
}

const AGY_RULE_BORDER_RE = /^[─━═┄┈-]{8,}$/;
const AGY_PROMPT_GLYPH_RE = /^>(?:\s.*)?$/;
const AGY_WORKING_FOOTER_RE = /\bctx\s*·\s*workin/i;
const AGY_REVIEW_FOOTER_RE = /\bctx\s*·\s*reviewing\b/i;
const AGY_NON_WORKING_FOOTER_RE = /\bctx\s*·\s*(?:idle|done|reviewing)\b/i;
const AGY_ARTIFACT_HINT_RE = /\b\d+\s+artifacts?\s*·\s*\/artifact\s+to\s+review\b/i;
const AGY_BG_TASK_FOOTER_RE =
  /^[●⏺•]\s+(?:Swarm\(|Agent\(|\[[0-2]?\d:\d{2}(?::\d{2})?\]\s+\S)|\balt\+s\s+board\b|\balt\+x\s+dismiss\b/i;
const AGY_MODE_HINT_RE =
  /^>\s*(?:auto|plan|safe|ask|review|edit|fast|normal|default)\s+mode\b[\s\S]*\(\s*shift\+tab\s+to\s+cycle\s*\)\s*$/i;
const INNER_CHOICE_OR_YN_RE =
  /^(?:[❯›>]\s*)?(?:\d+[.)]\s+\S|[○●◯◉☐☑✓]\s+\S|\[\s*(?:y\s*\/\s*n|yes\s*\/\s*no)\s*\]|\(\s*(?:y\s*\/\s*n|yes\s*\/\s*no)\s*\))/i;

const MAX_FRAMED_INNER_LINES = 4;

/**
 * Stateful CAS gate per agent key for Antigravity `Approve plan` candidates.
 * Every verdict is strictly bound to `rawSig`; any raw status/turn/timestamp transition resets
 * the gate to `pending` so stale confirmations can never leak onto a newer turn.
 */
export class AgyReviewBlockGate {
  private readonly verdicts = new Map<string, ReviewBlockVerdictEntry>();

  get size(): number {
    return this.verdicts.size;
  }

  /**
   * Called during `collect()` when an agent matches `isAntigravityReviewBlockCandidate`.
   * Returns `true` when `blocked` MUST be held back (unverified `pending` or verified `demoted`),
   * and `false` ONLY when `rawSig` has been explicitly confirmed as a genuine block.
   */
  shouldHoldUnverified(agentKey: string, rawSig: string): boolean {
    const entry = this.verdicts.get(agentKey);
    if (entry && entry.rawSig === rawSig) {
      return entry.state !== "confirmed";
    }
    this.verdicts.set(agentKey, { rawSig, state: "pending" });
    return true;
  }

  /** True when `rawSig` has not yet been settled by a live screen read. */
  needsScan(agentKey: string, rawSig: string): boolean {
    const entry = this.verdicts.get(agentKey);
    return !entry || entry.rawSig !== rawSig || entry.state === "pending";
  }

  /** True when `rawSig` is actively held pending its first clean screen verification. */
  isPending(agentKey: string, rawSig: string): boolean {
    const entry = this.verdicts.get(agentKey);
    return Boolean(entry && entry.rawSig === rawSig && entry.state === "pending");
  }

  /**
   * Marks `rawSig` as a genuine screen-verified approval/block and releases it to publish.
   * Returns `true` only when the gate state actually changed (prevents redundant publishes).
   */
  confirmRealBlock(agentKey: string, rawSig: string): boolean {
    const entry = this.verdicts.get(agentKey);
    if (entry && entry.rawSig === rawSig && entry.state === "confirmed") return false;
    this.verdicts.set(agentKey, { rawSig, state: "confirmed" });
    return true;
  }

  /** Marks `rawSig` as screen-verified idle/false-blocked so no immediate rescan loops. */
  markDemoted(agentKey: string, rawSig: string): boolean {
    const entry = this.verdicts.get(agentKey);
    if (entry && entry.rawSig === rawSig && entry.state === "demoted") return false;
    this.verdicts.set(agentKey, { rawSig, state: "demoted" });
    return true;
  }

  clear(agentKey: string): boolean {
    return this.verdicts.delete(agentKey);
  }

  prune(liveKeys: ReadonlySet<string>): void {
    for (const key of [...this.verdicts.keys()]) {
      if (!liveKeys.has(key)) this.verdicts.delete(key);
    }
  }
}

/** True when framed composer inner lines represent Antigravity's `(shift+tab to cycle)` mode hint. */
export function isAntigravityModeHintLines(innerLines: readonly string[]): boolean {
  if (innerLines.length === 0) return false;
  const joined = innerLines.map((l) => l.trim()).filter(Boolean).join(" ");
  return AGY_MODE_HINT_RE.test(joined);
}

export interface AntigravityFramedComposer {
  start: number;
  end: number;
  promptIdx: number;
  innerLines: string[];
  isModeHint: boolean;
}

/**
 * Locates Antigravity's horizontal-rule framed composer (`─── / > ... / ───`) for `Approve plan`
 * false-block checks. Accepts empty `>`, single-line or narrow-wrapped `Auto mode: ... (shift+tab
 * to cycle)` hints, and non-approval user drafts (e.g. residual `> y` after a misclick), while
 * strictly rejecting any choice item, confirm button, or approval prompt inside the frame.
 */
export function findAntigravityReviewComposerRange(
  tail24: readonly string[],
  isApprovalOrQuestion: (text: string) => boolean,
): AntigravityFramedComposer | null {
  if (tail24.length < 3) return null;

  const validateRange = (start: number, end: number): AntigravityFramedComposer | null => {
    if (start < 0 || end <= start + 1 || end >= tail24.length) return null;
    if (end - start - 1 > MAX_FRAMED_INNER_LINES) return null;
    if (!AGY_RULE_BORDER_RE.test(tail24[start]!) || !AGY_RULE_BORDER_RE.test(tail24[end]!)) return null;
    const promptIdx = start + 1;
    const promptLine = tail24[promptIdx]!;
    if (!AGY_PROMPT_GLYPH_RE.test(promptLine)) return null;

    const innerLines = tail24.slice(promptIdx, end);
    for (const line of innerLines) {
      if (
        isSingleConfirmOrChoicePromptLine(line) ||
        INNER_CHOICE_OR_YN_RE.test(line) ||
        matchesStrictInteractivePromptLine(line, AGY_MODAL_APPROVAL_BASE_RE)
      ) {
        return null;
      }
    }
    const isModeHint = isAntigravityModeHintLines(innerLines);
    if (!isModeHint && isApprovalOrQuestion(innerLines.join("\n"))) {
      return null;
    }
    return { start, end, promptIdx, innerLines, isModeHint };
  };

  // Prefer `findFramedComposerRange` SSOT first, then fall back to direct rule-bounded scan
  // for screens where background task/cron rows push `ctx · reviewing` off the bottom edge.
  const guarded = findFramedComposerRange(tail24);
  if (guarded) {
    const valid = validateRange(guarded.start, guarded.end);
    if (valid) return valid;
  }

  for (let i = tail24.length - 2; i >= 1; i -= 1) {
    if (!AGY_PROMPT_GLYPH_RE.test(tail24[i]!) || !AGY_RULE_BORDER_RE.test(tail24[i - 1]!)) continue;
    const maxEnd = Math.min(tail24.length - 1, i + MAX_FRAMED_INNER_LINES);
    for (let end = i + 1; end <= maxEnd; end += 1) {
      if (!AGY_RULE_BORDER_RE.test(tail24[end]!)) continue;
      const valid = validateRange(i - 1, end);
      if (valid) return valid;
      break;
    }
  }
  return null;
}

/**
 * Verifies Antigravity's footer below the framed composer is non-working (`idle`/`done`/`reviewing`,
 * artifact hint, or background cron/Swarm status bar) and never `ctx · working`.
 */
export function hasAntigravityNonWorkingFooter(
  tail24: readonly string[],
  composerEnd: number,
  opts?: { requireReviewOrBg?: boolean },
): boolean {
  const belowComposer = tail24.slice(composerEnd + 1);
  if (belowComposer.some((l) => AGY_WORKING_FOOTER_RE.test(l))) return false;
  if (opts?.requireReviewOrBg) {
    return (
      belowComposer.some((l) => AGY_REVIEW_FOOTER_RE.test(l) || AGY_ARTIFACT_HINT_RE.test(l) || AGY_BG_TASK_FOOTER_RE.test(l)) ||
      tail24.some((l) => AGY_REVIEW_FOOTER_RE.test(l) || AGY_ARTIFACT_HINT_RE.test(l))
    );
  }
  return (
    belowComposer.some((l) => AGY_NON_WORKING_FOOTER_RE.test(l) || AGY_ARTIFACT_HINT_RE.test(l) || AGY_BG_TASK_FOOTER_RE.test(l)) ||
    tail24.some((l) => AGY_ARTIFACT_HINT_RE.test(l))
  );
}
