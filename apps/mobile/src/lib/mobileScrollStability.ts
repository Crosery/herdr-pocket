/**
 * Pure, zero-RN-dependency scroll stability primitives for Expo Mobile surfaces:
 * - RC-M1: Fixed-layout Assistant Hero frame with GPU-only portrait scale (`transform: [{ scale }]`).
 * - RC-M2: Asymmetric hysteresis (`>= 16dp` deadband) for Sessions Hub overlay QueuePill.
 * - RC-M3: FlashList drag-to-momentum handoff & exact-bottom settle guard for Agent Chat.
 *
 * Kept strictly free of React Native runtime imports so both production components and
 * deterministic Node unit / property-based tests execute the exact same state machine.
 */
import { CONDENSED, PORTRAIT } from "./phoneHeroScroll";
import { NEEDS_YOU_FALLBACK_SCROLL_THRESHOLD_DP } from "./mobileBottomBoundary";

// ---------------------------------------------------------------------------
// RC-M1: GPU-only Assistant Hero scale & layout-churn guard
// ---------------------------------------------------------------------------

/** Fixed Yoga header/hero layout height (dp) so scrolling never resizes the sibling FlatList. */
export const HERO_LAYOUT_HEIGHT_DP = PORTRAIT;

/** Condensed GPU scale ratio applied purely via `transform: [{ scale }]` (`52 / 72`). */
export const HERO_CONDENSED_SCALE = CONDENSED / PORTRAIT;

/** Minimum viewport height delta (dp) required to treat a FlatList `onLayout` as a real resize. */
export const LIST_LAYOUT_HEIGHT_EPSILON_DP = 0.5;

/** Resolves target GPU scale (`1` expanded, `CONDENSED / PORTRAIT` condensed). */
export function resolveHeroPortraitScale(condensed: boolean): number {
  return condensed ? HERO_CONDENSED_SCALE : 1;
}

/**
 * Resolves the visual portrait diameter used as the IdentityModal zoom origin while the outer
 * hero Pressable maintains a fixed `PORTRAIT × PORTRAIT` layout frame.
 */
export function resolveHeroOriginVisualSize(measuredFrameHeight: number, currentScale: number): number {
  const safeFrame = Number.isFinite(measuredFrameHeight) && measuredFrameHeight > 0 ? measuredFrameHeight : PORTRAIT;
  const safeScale = Number.isFinite(currentScale) && currentScale > 0 ? currentScale : 1;
  return Math.max(CONDENSED, Math.min(safeFrame, safeFrame * safeScale));
}

/** True only when `onLayout` reports a real height change beyond sub-pixel rounding noise. */
export function hasMeaningfulLayoutHeightChange(prevHeight: number, nextHeight: number): boolean {
  if (!Number.isFinite(nextHeight) || nextHeight <= 0) return false;
  if (!Number.isFinite(prevHeight) || prevHeight <= 0) return true;
  return Math.abs(nextHeight - prevHeight) >= LIST_LAYOUT_HEIGHT_EPSILON_DP;
}

// ---------------------------------------------------------------------------
// RC-M2: Sessions Hub overlay QueuePill asymmetric hysteresis (>= 16dp)
// ---------------------------------------------------------------------------

/** Extra downward scroll (dp) past the base `需要你` edge before revealing the overlay pill. */
export const QUEUE_PILL_SHOW_HYSTERESIS_DP = 8;

/** Extra upward scroll (dp) back above the base `需要你` edge before hiding the overlay pill. */
export const QUEUE_PILL_HIDE_HYSTERESIS_DP = 16;

/** Total asymmetric deadband width (`8 + 16 = 24dp >= 16dp`) preventing boundary strobing. */
export const QUEUE_PILL_HYSTERESIS_BAND_DP = QUEUE_PILL_SHOW_HYSTERESIS_DP + QUEUE_PILL_HIDE_HYSTERESIS_DP;

/** Matches `shouldCondenseNeedsYouHeader`'s measured bottom inset (dp). */
const QUEUE_PILL_MEASURED_INSET_DP = 12;
const QUEUE_PILL_MIN_MEASURED_BOTTOM_DP = 24;

export interface NeedsYouQueuePillInput {
  /** Current visibility of the overlay attention bar (drives asymmetric hysteresis). */
  readonly currentlyVisible: boolean;
  /** Number of pending attention items in the top `需要你` section. */
  readonly totalNeedsYou: number;
  /** Current vertical scroll offset (`contentOffset.y`). */
  readonly scrollOffsetY: number;
  /** Measured bottom Y (`y + height`) of the last `需要你` row, or `null` before measurement. */
  readonly needsYouSectionBottomY?: number | null;
}

export interface NeedsYouQueuePillThresholds {
  readonly baseThreshold: number;
  readonly showThreshold: number;
  readonly hideThreshold: number;
}

/** Computes the asymmetric show/hide scroll thresholds around the `需要你` section bottom edge. */
export function resolveNeedsYouQueuePillThresholds(
  needsYouSectionBottomY?: number | null,
): NeedsYouQueuePillThresholds {
  const baseThreshold =
    typeof needsYouSectionBottomY === "number" &&
    Number.isFinite(needsYouSectionBottomY) &&
    needsYouSectionBottomY > QUEUE_PILL_MIN_MEASURED_BOTTOM_DP
      ? needsYouSectionBottomY - QUEUE_PILL_MEASURED_INSET_DP
      : NEEDS_YOU_FALLBACK_SCROLL_THRESHOLD_DP;
  return {
    baseThreshold,
    showThreshold: baseThreshold + QUEUE_PILL_SHOW_HYSTERESIS_DP,
    hideThreshold: Math.max(0, baseThreshold - QUEUE_PILL_HIDE_HYSTERESIS_DP),
  };
}

/**
 * Pure asymmetric hysteresis solver for the Sessions Hub overlay `condensedAttentionBar`.
 * Requires scrolling `>= 8dp` past the base edge to show and `>= 16dp` back above it to hide
 * (`24dp` total deadband), eliminating strobing on small touch reversals.
 */
export function resolveNeedsYouQueuePillVisible(input: NeedsYouQueuePillInput): boolean {
  if (input.totalNeedsYou <= 0) return false;
  const y = Number.isFinite(input.scrollOffsetY) ? Math.max(0, input.scrollOffsetY) : 0;
  const { showThreshold, hideThreshold } = resolveNeedsYouQueuePillThresholds(input.needsYouSectionBottomY);
  return input.currentlyVisible ? y > hideThreshold : y > showThreshold;
}

// ---------------------------------------------------------------------------
// RC-M3: FlashList drag-to-momentum handoff & exact-bottom settle guard
// ---------------------------------------------------------------------------

/** 60Hz `scrollEventThrottle` (ms) so `view.current.y` & `hold` stay fresh within 1 frame. */
export const CHAT_SCROLL_EVENT_THROTTLE_MS = 16;

/**
 * Cooldown (ms) after `onScrollEndDrag` bridging the iOS/Android bridge gap before
 * `onMomentumScrollBegin` arrives so `onCommitLayoutEffect` (`keepReading`) never snaps
 * an in-flight fling backward to a stale `hold` offset.
 */
export const CHAT_SCROLL_DRAG_HANDOFF_COOLDOWN_MS = 160;

/** Minimum `|velocity.y|` at drag release indicating momentum coasting will follow. */
export const CHAT_SCROLL_MOMENTUM_VELOCITY_EPSILON = 0.05;

/**
 * Strict bottom tolerance (dp) for `stick` & `settle()` auto-snap to offset `0`.
 * Tightened from `48dp` to `8dp` so releasing a scroll near bottom never teleports from
 * ~48dp straight to `0` on the next `onContentSizeChange`.
 */
export const CHAT_SCROLL_STICK_BOTTOM_EPSILON_DP = 8;

/** Echo suppression window (ms) after a programmatic `keepReading` offset correction. */
export const CHAT_SCROLL_CORRECTION_ECHO_MS = 150;

export interface MobileChatScrollGuardState {
  readonly dragging: boolean;
  readonly momentum: boolean;
  readonly handoffQuietUntilMs: number;
  readonly stick: boolean;
  readonly scrollingToBottom: boolean;
  readonly toTopUntilMs: number;
  readonly lastCorrectedAtMs: number;
}

export function createChatScrollGuardState(): MobileChatScrollGuardState {
  return {
    dragging: false,
    momentum: false,
    handoffQuietUntilMs: 0,
    stick: true,
    scrollingToBottom: false,
    toTopUntilMs: 0,
    lastCorrectedAtMs: 0,
  };
}

/** True while finger drag, momentum coasting, or the drag-to-momentum handoff window is active. */
export function isChatScrollGestureActive(state: MobileChatScrollGuardState, nowMs: number): boolean {
  return state.dragging || state.momentum || nowMs < state.handoffQuietUntilMs;
}

export function beginChatScrollDrag(state: MobileChatScrollGuardState): MobileChatScrollGuardState {
  return {
    ...state,
    dragging: true,
    momentum: false,
    handoffQuietUntilMs: 0,
    stick: false,
    scrollingToBottom: false,
    toTopUntilMs: 0,
  };
}

export function endChatScrollDrag(
  state: MobileChatScrollGuardState,
  input: { offsetY: number; velocityY?: number | null; nowMs: number },
): MobileChatScrollGuardState {
  const safeOffset = Number.isFinite(input.offsetY) ? Math.max(0, input.offsetY) : 0;
  const hasReleaseVelocity =
    typeof input.velocityY === "number" &&
    Number.isFinite(input.velocityY) &&
    Math.abs(input.velocityY) >= CHAT_SCROLL_MOMENTUM_VELOCITY_EPSILON;
  const nextStick = state.scrollingToBottom
    ? state.stick
    : !hasReleaseVelocity && safeOffset < CHAT_SCROLL_STICK_BOTTOM_EPSILON_DP;
  return {
    ...state,
    dragging: false,
    handoffQuietUntilMs: input.nowMs + CHAT_SCROLL_DRAG_HANDOFF_COOLDOWN_MS,
    stick: nextStick,
  };
}

export function beginChatScrollMomentum(state: MobileChatScrollGuardState): MobileChatScrollGuardState {
  return {
    ...state,
    dragging: false,
    momentum: true,
    handoffQuietUntilMs: 0,
    stick: false,
    scrollingToBottom: false,
  };
}

export function endChatScrollMomentum(
  state: MobileChatScrollGuardState,
  input: { offsetY: number },
): MobileChatScrollGuardState {
  const safeOffset = Number.isFinite(input.offsetY) ? Math.max(0, input.offsetY) : 0;
  return {
    ...state,
    dragging: false,
    momentum: false,
    handoffQuietUntilMs: 0,
    stick: state.scrollingToBottom ? state.stick : safeOffset < CHAT_SCROLL_STICK_BOTTOM_EPSILON_DP,
  };
}

export function beginChatScrollToBottom(state: MobileChatScrollGuardState): MobileChatScrollGuardState {
  return {
    ...state,
    dragging: false,
    momentum: false,
    handoffQuietUntilMs: 0,
    stick: true,
    scrollingToBottom: true,
    toTopUntilMs: 0,
  };
}

export function clearChatScrollToBottom(state: MobileChatScrollGuardState): MobileChatScrollGuardState {
  if (!state.scrollingToBottom) return state;
  return { ...state, scrollingToBottom: false };
}

export function pinChatScrollAtBottom(state: MobileChatScrollGuardState): MobileChatScrollGuardState {
  return {
    ...state,
    dragging: false,
    momentum: false,
    handoffQuietUntilMs: 0,
    stick: true,
    toTopUntilMs: 0,
  };
}

export function beginChatJumpToStart(state: MobileChatScrollGuardState, untilMs: number): MobileChatScrollGuardState {
  return {
    ...state,
    stick: false,
    scrollingToBottom: false,
    toTopUntilMs: untilMs,
  };
}

export function recordChatScrollCorrection(state: MobileChatScrollGuardState, nowMs: number): MobileChatScrollGuardState {
  return { ...state, lastCorrectedAtMs: nowMs };
}

/**
 * Allows `onCommitLayoutEffect` (`keepReading`) to anchor reading position ONLY once the user
 * is scrolled away from bottom and completely outside drag, drag-to-momentum handoff, momentum
 * coasting, animated jump-to-bottom, and jump-to-start windows.
 */
export function canRunChatKeepReading(state: MobileChatScrollGuardState, nowMs: number): boolean {
  return (
    !state.stick &&
    !state.scrollingToBottom &&
    !isChatScrollGestureActive(state, nowMs) &&
    nowMs >= state.toTopUntilMs
  );
}

/** Captures the live visible anchor row while the user owns scroll or after programmatic echo settles. */
export function shouldCaptureChatHoldOnScroll(state: MobileChatScrollGuardState, nowMs: number): boolean {
  if (isChatScrollGestureActive(state, nowMs)) return true;
  return (
    !state.stick &&
    !state.scrollingToBottom &&
    nowMs - state.lastCorrectedAtMs > CHAT_SCROLL_CORRECTION_ECHO_MS &&
    nowMs >= state.toTopUntilMs
  );
}

/**
 * Allows `settle()` to close a tiny sub-8dp residual gap to `0` ONLY when genuinely stuck at
 * exact bottom outside any user drag/handoff/momentum/jump window. Never teleports from 48dp to 0.
 */
export function shouldSettleChatToBottom(
  state: MobileChatScrollGuardState,
  offsetY: number,
  nowMs: number,
): boolean {
  if (!Number.isFinite(offsetY)) return false;
  return (
    state.stick &&
    !state.scrollingToBottom &&
    !isChatScrollGestureActive(state, nowMs) &&
    nowMs >= state.toTopUntilMs &&
    offsetY > 0 &&
    offsetY < CHAT_SCROLL_STICK_BOTTOM_EPSILON_DP
  );
}
