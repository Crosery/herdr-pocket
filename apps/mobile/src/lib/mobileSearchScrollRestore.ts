/**
 * Search-Cancel Scroll Position Restoration & Out-of-Viewport `需要你` Attention Banner
 * State Machine for Mobile Sessions / Agents Lists (#129).
 *
 * Pure, zero-RN-dependency state machine shared across `ClassicAgentsHub` (`agents.tsx`)
 * and tests so cancelling search restores the exact prior scroll offset (cancelling on
 * user drag) and the floating `需要你` banner only appears once the target section has
 * genuinely scrolled out of the viewport.
 */
import { resolveNeedsYouQueuePillVisible } from "./mobileScrollStability";

const SCROLL_RESTORE_ROUNDING_DP = 1;

export interface SearchScrollRestoreState {
  readonly lastScrollY: number;
  readonly pendingRestoreY: number | null;
  readonly issuedAtHeight: number;
  readonly retriedClampHeight: number;
  readonly viewportHeight: number;
}

export function createSearchScrollRestoreState(): SearchScrollRestoreState {
  return {
    lastScrollY: 0,
    pendingRestoreY: null,
    issuedAtHeight: 0,
    retriedClampHeight: 0,
    viewportHeight: 0,
  };
}

/** Records a scroll offset while outside search, or reconciles an in-flight restore. */
export function onSearchListScroll(
  state: SearchScrollRestoreState,
  input: {
    inSearch: boolean;
    offsetY: number;
    contentHeight?: number;
    viewportHeight?: number;
  },
): { state: SearchScrollRestoreState; replayRestoreOffset: number | null } {
  const y = input.offsetY;
  if (input.inSearch || !Number.isFinite(y)) {
    return { state, replayRestoreOffset: null };
  }
  const safeY = Math.max(0, y);
  const vp =
    typeof input.viewportHeight === "number" && Number.isFinite(input.viewportHeight) && input.viewportHeight > 0
      ? input.viewportHeight
      : state.viewportHeight;

  if (state.pendingRestoreY !== null) {
    if (Math.abs(safeY - state.pendingRestoreY) <= SCROLL_RESTORE_ROUNDING_DP) {
      return {
        state: { ...state, lastScrollY: safeY, pendingRestoreY: null, issuedAtHeight: 0, retriedClampHeight: 0, viewportHeight: vp },
        replayRestoreOffset: null,
      };
    }
    const measured = input.contentHeight ?? 0;
    if (
      measured > state.retriedClampHeight &&
      measured < state.issuedAtHeight &&
      measured < state.pendingRestoreY + vp
    ) {
      return {
        state: { ...state, retriedClampHeight: measured, viewportHeight: vp },
        replayRestoreOffset: state.pendingRestoreY,
      };
    }
    return { state: { ...state, viewportHeight: vp }, replayRestoreOffset: null };
  }

  return {
    state: { ...state, lastScrollY: safeY, viewportHeight: vp },
    replayRestoreOffset: null,
  };
}

/** Transitions search mode; captures `lastScrollY` on enter and arms restore on exit. */
export function onSearchModeTransition(
  state: SearchScrollRestoreState,
  inSearch: boolean,
): SearchScrollRestoreState {
  if (inSearch) {
    return state.lastScrollY > 0
      ? { ...state, pendingRestoreY: state.lastScrollY, issuedAtHeight: 0, retriedClampHeight: 0 }
      : state;
  }
  return state;
}

/** Computes whether `onContentSizeChange` should issue a programmatic `scrollToOffset`. */
export function onSearchListContentSizeChange(
  state: SearchScrollRestoreState,
  input: { inSearch: boolean; contentHeight: number },
): { state: SearchScrollRestoreState; scrollToOffset: number | null } {
  if (input.inSearch || state.pendingRestoreY === null) {
    return { state, scrollToOffset: null };
  }
  const h = Number.isFinite(input.contentHeight) ? Math.max(0, input.contentHeight) : 0;
  if (h <= state.issuedAtHeight) {
    return { state, scrollToOffset: null };
  }
  if (state.issuedAtHeight >= state.pendingRestoreY + state.viewportHeight && state.issuedAtHeight > 0) {
    return { state, scrollToOffset: null };
  }
  return {
    state: { ...state, issuedAtHeight: h },
    scrollToOffset: state.pendingRestoreY,
  };
}

/** Immediately cancels any pending restore when the user starts dragging the list. */
export function cancelSearchScrollRestore(state: SearchScrollRestoreState): SearchScrollRestoreState {
  if (state.pendingRestoreY === null) return state;
  return { ...state, pendingRestoreY: null, issuedAtHeight: 0, retriedClampHeight: 0 };
}

/**
 * Determines whether the floating `需要你` attention pill should be visible:
 * - Multi-row queues (`totalNeedsYou > 1`) strictly require a measured bottom edge
 *   (`needsYouSectionBottomY !== null`) so the banner never pops while rows remain in view.
 * - Single-row queues (`totalNeedsYou === 1`) use the exact measured bottom edge whenever
 *   available, falling back to `NEEDS_YOU_FALLBACK_SCROLL_THRESHOLD_DP + hysteresis` only
 *   before the first `onLayout` report.
 */
export function resolveStrictOutOfViewportNeedsYouVisible(input: {
  currentlyVisible: boolean;
  totalNeedsYou: number;
  scrollOffsetY: number;
  needsYouSectionBottomY: number | null;
}): boolean {
  if (input.totalNeedsYou <= 0) return false;
  if (input.totalNeedsYou > 1 && input.needsYouSectionBottomY === null) return false;
  return resolveNeedsYouQueuePillVisible({
    currentlyVisible: input.currentlyVisible,
    totalNeedsYou: input.totalNeedsYou,
    scrollOffsetY: input.scrollOffsetY,
    needsYouSectionBottomY: input.needsYouSectionBottomY,
  });
}
