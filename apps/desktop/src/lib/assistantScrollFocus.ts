import type { AssistantItem } from "@herdr-pocket/protocol";

/** Distance (px) from the bottom edge within which the thread remains pinned to live updates. */
export const ASSISTANT_SCROLL_PIN_THRESHOLD_PX = 72;
export const ASSISTANT_SCROLL_AT_BOTTOM_EPSILON_PX = 4;
export const USER_UPWARD_INTENT_WINDOW_MS = 180;

export interface ScrollContainerMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export interface ScrollIntentSnapshot {
  lastUpwardInputAtMs: number;
  scrollbarDragging: boolean;
  programmaticScrollDepth: number;
}

export function createInitialScrollIntentSnapshot(): ScrollIntentSnapshot {
  return {
    lastUpwardInputAtMs: Number.NEGATIVE_INFINITY,
    scrollbarDragging: false,
    programmaticScrollDepth: 0,
  };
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
 * Distinguishes genuine user upward scroll gestures from passive browser scroll-clamp /
 * overflow-anchor / shrink-then-grow layout adjustments so streaming turns never false-unpin.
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
  const movedDown = top > input.prevScrollTop + 1;

  if (input.wasPinned) {
    if (input.hasUpwardUserIntent && (movedUp || distanceFromBottom > ASSISTANT_SCROLL_AT_BOTTOM_EPSILON_PX)) {
      return {
        pinned: false,
        shouldRestoreBottom: false,
        showJumpToLatest: distanceFromBottom > ASSISTANT_SCROLL_PIN_THRESHOLD_PX,
        nextRecordedScrollTop: top,
      };
    }
    if (distanceFromBottom > 1) {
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

  const shouldRePin =
    distanceFromBottom <= ASSISTANT_SCROLL_AT_BOTTOM_EPSILON_PX ||
    (!input.hasUpwardUserIntent && movedDown && distanceFromBottom <= ASSISTANT_SCROLL_PIN_THRESHOLD_PX);

  if (shouldRePin && !(input.hasUpwardUserIntent && movedUp)) {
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
  if (!last || last.role !== "assistant" || Boolean(last.error)) {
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
