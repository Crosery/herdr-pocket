import type { AssistantItem } from "@herdr-pocket/protocol";
import { resolveIsAssistantTurnActive } from "./assistantExecProgress";

/** Distance (px) from the bottom edge within which the thread remains pinned to live updates. */
export const ASSISTANT_SCROLL_PIN_THRESHOLD_PX = 72;
export const ASSISTANT_SCROLL_AT_BOTTOM_EPSILON_PX = 4;
export const USER_UPWARD_INTENT_WINDOW_MS = 180;
/** Hit zone width (px) on the right edge for macOS overlay scrollbars where offsetWidth === clientWidth. */
export const OVERLAY_SCROLLBAR_EDGE_PX = 20;
/** Tolerance (px) when matching an async DOM scroll event against an instant programmatic scrollTop write. */
export const PROGRAMMATIC_SCROLL_ECHO_EPSILON_PX = 2;
/** Fallback release window (ms) if a browser suppresses the scroll event for a programmatic scrollTop write. */
export const PROGRAMMATIC_SCROLL_LATCH_FALLBACK_MS = 80;

export interface ScrollContainerMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export interface ScrollIntentSnapshot {
  lastUpwardInputAtMs: number;
  scrollbarDragging: boolean;
  programmaticScrollDepth: number;
  pendingProgrammaticTargetTop: number | null;
  cancelProgrammaticLatch: (() => void) | null;
}

export function createInitialScrollIntentSnapshot(): ScrollIntentSnapshot {
  return {
    lastUpwardInputAtMs: Number.NEGATIVE_INFINITY,
    scrollbarDragging: false,
    programmaticScrollDepth: 0,
    pendingProgrammaticTargetTop: null,
    cancelProgrammaticLatch: null,
  };
}

export function clearProgrammaticScrollLatch(intent: ScrollIntentSnapshot): void {
  intent.pendingProgrammaticTargetTop = null;
  const cancel = intent.cancelProgrammaticLatch;
  intent.cancelProgrammaticLatch = null;
  cancel?.();
}

/**
 * Arms a single-echo expected-target latch for an instant `el.scrollTop = target` write.
 * Unlike `queueMicrotask` (which drains before the browser dispatches the async DOM `scroll` event),
 * this holds until the matching `scroll` echo arrives or 2 animation frames / fallback timeout elapse.
 */
export function beginInstantProgrammaticScroll(intent: ScrollIntentSnapshot, targetTop: number): void {
  clearProgrammaticScrollLatch(intent);
  intent.pendingProgrammaticTargetTop = targetTop;
  let released = false;
  let raf1: number | null = null;
  let raf2: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const release = () => {
    if (released) return;
    released = true;
    if (raf1 !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf1);
    if (raf2 !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf2);
    if (timer !== null) clearTimeout(timer);
    raf1 = raf2 = null;
    timer = null;
    if (intent.cancelProgrammaticLatch === release) {
      intent.cancelProgrammaticLatch = null;
      intent.pendingProgrammaticTargetTop = null;
    }
  };
  intent.cancelProgrammaticLatch = release;
  if (typeof requestAnimationFrame === "function") {
    raf1 = requestAnimationFrame(() => {
      raf1 = null;
      raf2 = requestAnimationFrame(() => {
        raf2 = null;
        release();
      });
    });
  }
  if (typeof setTimeout === "function") {
    timer = setTimeout(release, PROGRAMMATIC_SCROLL_LATCH_FALLBACK_MS);
  }
}

/**
 * Resolves whether a DOM `scroll` event is a programmatic echo.
 * Consumes an instant expected-target latch immediately when the observed scrollTop matches,
 * or disarms it if the user has already displaced scrollTop away from the programmatic target.
 */
export function consumeProgrammaticScrollEcho(intent: ScrollIntentSnapshot, actualScrollTop: number): boolean {
  if (intent.programmaticScrollDepth > 0) return true;
  const expected = intent.pendingProgrammaticTargetTop;
  if (expected === null) return false;
  clearProgrammaticScrollLatch(intent);
  return Math.abs(actualScrollTop - expected) <= PROGRAMMATIC_SCROLL_ECHO_EPSILON_PX;
}

/**
 * Detects pointer presses inside both classic scrollbar gutters (`offsetWidth > clientWidth`)
 * and macOS overlay scrollbar tracks (rightmost `OVERLAY_SCROLLBAR_EDGE_PX` of the scroller).
 */
export function isPointerInScrollbarTrack(
  el: Pick<HTMLElement, "offsetWidth" | "clientWidth" | "getBoundingClientRect">,
  clientX: number,
  offsetX: number,
): boolean {
  const gutterWidth = el.offsetWidth - el.clientWidth;
  if (gutterWidth > 0) return offsetX >= el.clientWidth;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && clientX >= rect.right - OVERLAY_SCROLLBAR_EDGE_PX && clientX <= rect.right + 2;
}

export function hasActiveUpwardUserIntent(intent: ScrollIntentSnapshot, nowMs: number): boolean {
  if (intent.programmaticScrollDepth > 0) return false;
  return intent.scrollbarDragging || nowMs - intent.lastUpwardInputAtMs <= USER_UPWARD_INTENT_WINDOW_MS;
}

export interface AssistantScrollTransitionInput {
  wasPinned: boolean;
  prevScrollTop: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  prevScrollHeight?: number;
  prevClientHeight?: number;
  hasUpwardUserIntent: boolean;
  isProgrammatic: boolean;
}

export interface AssistantScrollTransitionResult {
  pinned: boolean;
  shouldRestoreBottom: boolean;
  showJumpToLatest: boolean;
  nextRecordedScrollTop: number;
}

/**
 * Distinguishes genuine user upward scroll gestures (wheel, trackpad micro-ticks, touch inertia,
 * and classic/overlay scrollbar drags) from passive browser scroll-clamp / shrink-then-grow layout
 * adjustments so streaming turns never false-unpin while user scrolls never snap back or teleport.
 */
export function evaluateAssistantScrollTransition(
  input: AssistantScrollTransitionInput,
): AssistantScrollTransitionResult {
  const maxTop = Math.max(0, input.scrollHeight - input.clientHeight);
  const top = Math.max(0, Math.min(input.scrollTop, maxTop));
  const distanceFromBottom = Math.max(0, maxTop - top);

  if (input.isProgrammatic) {
    return {
      pinned: input.wasPinned,
      shouldRestoreBottom: false,
      showJumpToLatest: !input.wasPinned && distanceFromBottom > ASSISTANT_SCROLL_PIN_THRESHOLD_PX,
      nextRecordedScrollTop: top,
    };
  }

  const effectivePrev = Math.min(Math.max(0, input.prevScrollTop), maxTop);
  const movedUp = top < effectivePrev - 1;
  const hasLayoutSnapshot =
    typeof input.prevScrollHeight === "number" &&
    typeof input.prevClientHeight === "number";
  const layoutChanged =
    !hasLayoutSnapshot ||
    Math.abs(input.scrollHeight - input.prevScrollHeight!) > 1 ||
    Math.abs(input.clientHeight - input.prevClientHeight!) > 1;

  if (input.wasPinned) {
    const upwardOrUserUnpin =
      (input.hasUpwardUserIntent && (movedUp || distanceFromBottom > ASSISTANT_SCROLL_AT_BOTTOM_EPSILON_PX)) ||
      (!layoutChanged && (movedUp || distanceFromBottom > ASSISTANT_SCROLL_AT_BOTTOM_EPSILON_PX));
    if (upwardOrUserUnpin) {
      return {
        pinned: false,
        shouldRestoreBottom: false,
        showJumpToLatest: distanceFromBottom > ASSISTANT_SCROLL_PIN_THRESHOLD_PX,
        nextRecordedScrollTop: top,
      };
    }
    if (layoutChanged && distanceFromBottom > 1) {
      return {
        pinned: true,
        shouldRestoreBottom: true,
        showJumpToLatest: false,
        nextRecordedScrollTop: maxTop,
      };
    }
    return {
      pinned: true,
      shouldRestoreBottom: false,
      showJumpToLatest: false,
      nextRecordedScrollTop: top,
    };
  }

  // Only re-pin when the user actually reaches true bottom (<= 4px); never flip
  // pinned=true mid-descent at 72px, which previously caused +64..+70px teleports.
  const shouldRePin =
    distanceFromBottom <= ASSISTANT_SCROLL_AT_BOTTOM_EPSILON_PX &&
    !(input.hasUpwardUserIntent && movedUp);

  if (shouldRePin) {
    return {
      pinned: true,
      shouldRestoreBottom: false,
      showJumpToLatest: false,
      nextRecordedScrollTop: top,
    };
  }

  return {
    pinned: false,
    shouldRestoreBottom: false,
    showJumpToLatest: distanceFromBottom > ASSISTANT_SCROLL_PIN_THRESHOLD_PX,
    nextRecordedScrollTop: top,
  };
}

/**
 * Returns true when the scroll container is already at or near its bottom edge
 * so incoming streaming tokens, execution steps, or thinking indicators keep focus pinned.
 */
export function isNearScrollBottom(
  metrics: ScrollContainerMetrics,
  thresholdPx = ASSISTANT_SCROLL_PIN_THRESHOLD_PX,
): boolean {
  const { scrollTop, clientHeight, scrollHeight } = metrics;
  if (!Number.isFinite(scrollTop) || !Number.isFinite(clientHeight) || !Number.isFinite(scrollHeight)) {
    return true;
  }
  const distanceFromBottom = scrollHeight - (scrollTop + clientHeight);
  return distanceFromBottom <= Math.max(0, thresholdPx);
}

/**
 * Computes a compact deterministic signature for the live assistant thread so React
 * scroll-pinning effects trigger on streaming text deltas, thinking deltas, live traceSteps,
 * execution step updates, action state changes, and busy label transitions.
 */
export function computeAssistantThreadSignature(
  items: readonly AssistantItem[],
  busy: boolean,
  busyLabel: string | null,
): string {
  const count = items.length;
  const last = count > 0 ? items[count - 1]! : null;
  const lastStepsLen = last?.steps?.length ?? 0;
  const lastStepTail = lastStepsLen > 0 ? last!.steps![lastStepsLen - 1]!.length : 0;
  const traceSteps = last?.traceSteps ?? [];
  const traceDigest = traceSteps
    .map((s) => `${s.id ?? ""}:${s.status ?? ""}:${s.title?.length ?? 0}:${s.detail?.length ?? 0}`)
    .join(",");
  return [
    count,
    last?.id ?? "",
    last?.text.length ?? 0,
    last?.streaming ? 1 : 0,
    last?.thinking?.length ?? 0,
    last?.thinkingStreaming ? 1 : 0,
    lastStepsLen,
    lastStepTail,
    traceSteps.length,
    traceDigest,
    last?.action?.state ?? "",
    last?.error ? 1 : 0,
    busy ? 1 : 0,
    busyLabel ?? "",
  ].join("|");
}

/**
 * Prevents mounting a second standalone AssistantThinkingOrb row when the latest
 * non-errored assistant draft item already owns the active turn's live steps/thinking/stream.
 */
export function shouldRenderStandaloneThinkingOrb(
  items: readonly AssistantItem[],
  busy: boolean,
): boolean {
  if (!busy) return false;
  const last = items.at(-1);
  if (!last || !resolveIsAssistantTurnActive(last, { busy, isLatestPendingAssistantItem: true })) {
    return true;
  }
  const ownsActiveTurn =
    Boolean(last.streaming) ||
    Boolean(last.thinkingStreaming) ||
    Boolean(last.thinking?.trim()) ||
    (last.steps?.length ?? 0) > 0 ||
    (last.traceSteps?.length ?? 0) > 0 ||
    last.text.length === 0;
  return !ownsActiveTurn;
}

export function focusPreventScroll(el: HTMLElement | null | undefined): void {
  if (!el) return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
}

/**
 * Finds the most recent non-notice user/assistant turn plus the latest notice (if any),
 * so background fleet notices never overwrite the companion's reaction to the live chat.
 */
export function selectLatestConversationContext(items: readonly AssistantItem[]): {
  lastConversation: AssistantItem | null;
  lastNotice: AssistantItem | null;
  latestHasError: boolean;
} {
  let lastConversation: AssistantItem | null = null;
  let lastNotice: AssistantItem | null = null;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i]!;
    if (it.role === "notice" || it.notice) {
      if (!lastNotice) lastNotice = it;
    } else if (!lastConversation) {
      lastConversation = it;
    }
    if (lastConversation && lastNotice) break;
  }
  // Only let errors from the real conversation (or from a notice when there is no conversation yet) override mood.
  const latestHasError = lastConversation
    ? Boolean(lastConversation.error)
    : Boolean(lastNotice?.error);
  return { lastConversation, lastNotice, latestHasError };
}
