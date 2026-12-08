import type { ConvEvent } from "@herdr-pocket/protocol";
import { logger } from "./log";

export const CHAT_AUTO_FILL_BUFFER_PX = 96;
export const CHAT_LAYOUT_GAP_THRESHOLD_PX = 120;
export const CHAT_LAYOUT_MIN_VIEWPORT_PX = 240;
export const CHAT_STICK_BOTTOM_THRESHOLD_PX = 72;
export const CHAT_USER_SCROLL_UP_SLOP_PX = 2;
export const CHAT_USER_WHEEL_UP_GRACE_MS = 250;
export const CHAT_SMOOTH_SCROLL_SETTLE_MS = 600;
export const CHAT_LAYOUT_GAP_SETTLE_DELAY_MS = 120;

/** Clamped bottom `scrollTop` (`max(0, scrollHeight - clientHeight)`) preventing WKWebView overshoot. */
export function computeClampedBottomScrollTop(scrollHeight: number, clientHeight: number): number {
  if (!Number.isFinite(scrollHeight) || !Number.isFinite(clientHeight)) return 0;
  return Math.max(0, Math.round(scrollHeight - clientHeight));
}

/** Positive pixels by which `scrollTop` exceeds `max(0, scrollHeight - clientHeight)` (elastic / shrink overscroll). */
export function computeOverscrollPastBottomPx(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): number {
  if (!Number.isFinite(scrollTop) || !Number.isFinite(scrollHeight) || !Number.isFinite(clientHeight)) return 0;
  const maxTop = Math.max(0, scrollHeight - clientHeight);
  return Math.max(0, Math.round(scrollTop - maxTop));
}

export interface ChatPinnedScrollReconcileInput {
  prevStickToBottom: boolean;
  prevScrollTop: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  hasPrependAnchor: boolean;
  hasSelectionInside: boolean;
  userScrollingUp?: boolean;
  smoothScrollInFlight?: boolean;
  source: "resize" | "scroll";
}

export interface ChatPinnedScrollReconcileResult {
  nextStickToBottom: boolean;
  shouldPinToBottom: boolean;
}

/**
 * Reconciles sticky-bottom tracking across streaming `ResizeObserver` growth and scroll events.
 * Prevents streaming content expansion from lagging behind the bottom or falsely clearing
 * `stickToBottom`, while immediately yielding to intentional user upward scroll or text selection.
 */
export function reconcilePinnedChatScroll(
  input: ChatPinnedScrollReconcileInput,
): ChatPinnedScrollReconcileResult {
  if (input.hasPrependAnchor) {
    return { nextStickToBottom: false, shouldPinToBottom: false };
  }
  const distanceFromBottom = Math.max(0, input.scrollHeight - input.scrollTop - input.clientHeight);
  const overscrollPx = computeOverscrollPastBottomPx(input.scrollTop, input.scrollHeight, input.clientHeight);
  const nearBottom = distanceFromBottom < CHAT_STICK_BOTTOM_THRESHOLD_PX;
  const scrolledUp = input.scrollTop < input.prevScrollTop - CHAT_USER_SCROLL_UP_SLOP_PX;
  const userIntendsUp = Boolean(input.userScrollingUp) || scrolledUp;

  if (input.source === "resize") {
    if (!input.prevStickToBottom) {
      return {
        nextStickToBottom: false,
        shouldPinToBottom: overscrollPx > CHAT_USER_SCROLL_UP_SLOP_PX,
      };
    }
    if (userIntendsUp && !nearBottom) {
      return { nextStickToBottom: false, shouldPinToBottom: false };
    }
    if (Boolean(input.userScrollingUp) || input.hasSelectionInside) {
      return { nextStickToBottom: !Boolean(input.userScrollingUp), shouldPinToBottom: false };
    }
    return {
      nextStickToBottom: true,
      shouldPinToBottom: distanceFromBottom > 0 || overscrollPx > CHAT_USER_SCROLL_UP_SLOP_PX,
    };
  }

  if (overscrollPx > CHAT_USER_SCROLL_UP_SLOP_PX && !input.hasSelectionInside && !input.smoothScrollInFlight) {
    return { nextStickToBottom: input.prevStickToBottom || nearBottom, shouldPinToBottom: true };
  }

  if (userIntendsUp && !nearBottom) {
    return { nextStickToBottom: false, shouldPinToBottom: false };
  }
  if (input.prevStickToBottom && !userIntendsUp && !nearBottom) {
    if (input.hasSelectionInside || input.smoothScrollInFlight) {
      return { nextStickToBottom: true, shouldPinToBottom: false };
    }
    return { nextStickToBottom: true, shouldPinToBottom: true };
  }
  return { nextStickToBottom: nearBottom, shouldPinToBottom: false };
}

export type ChatLayoutGapAnomaly =
  | "underfilled_with_more"
  | "overscroll_bottom_void"
  | "pinned_bottom_drift";

export interface ChatLayoutMetrics {
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  viewportBottom: number;
  contentBottom: number;
  hasMore: boolean;
  loadingOlder: boolean;
  stickToBottom: boolean;
  rowCount: number;
  eventCount: number;
}

export interface ChatLayoutGapReport {
  anomaly: ChatLayoutGapAnomaly;
  bottomGapPx: number;
  scrollDistanceFromBottom: number;
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  hasMore: boolean;
  stickToBottom: boolean;
  rowCount: number;
  eventCount: number;
}

/**
 * Evaluates real DOM geometry of `.chat-scroll` + `.t3-chat-column` to detect bottom blank-void
 * regressions without false-positiving on genuinely short conversations (`hasMore === false` and
 * `scrollTop === 0`).
 */
export function evaluateChatLayoutGap(metrics: ChatLayoutMetrics): ChatLayoutGapReport | null {
  const {
    clientHeight,
    scrollHeight,
    scrollTop,
    viewportBottom,
    contentBottom,
    hasMore,
    loadingOlder,
    stickToBottom,
    rowCount,
    eventCount,
  } = metrics;

  if (rowCount <= 0 || clientHeight < CHAT_LAYOUT_MIN_VIEWPORT_PX) {
    return null;
  }

  const bottomGapPx = Math.max(0, Math.round(viewportBottom - contentBottom));
  const scrollDistanceFromBottom = Math.max(0, Math.round(scrollHeight - scrollTop - clientHeight));

  const base = {
    bottomGapPx,
    scrollDistanceFromBottom,
    clientHeight: Math.round(clientHeight),
    scrollHeight: Math.round(scrollHeight),
    scrollTop: Math.round(scrollTop),
    hasMore,
    stickToBottom,
    rowCount,
    eventCount,
  };

  // 1. Scrolled past the top yet the last rendered row sits far above the viewport bottom
  //    (phantom scrollHeight / stale spacer / content-visibility height drift).
  if (scrollTop > 24 && bottomGapPx >= CHAT_LAYOUT_GAP_THRESHOLD_PX) {
    return { anomaly: "overscroll_bottom_void", ...base };
  }

  // 2. Older history exists (`hasMore === true`) and we are not loading it, yet rendered content
  //    fails to fill the viewport leaving a large bottom void.
  if (hasMore && !loadingOlder && scrollHeight <= clientHeight + 24 && bottomGapPx >= CHAT_LAYOUT_GAP_THRESHOLD_PX) {
    return { anomaly: "underfilled_with_more", ...base };
  }

  // 3. View is supposed to stay bottom-pinned (`stickToBottom === true`) on scrollable content,
  //    yet `scrollTop` drifted far above the bottom.
  if (stickToBottom && scrollHeight > clientHeight + 32 && scrollDistanceFromBottom >= CHAT_LAYOUT_GAP_THRESHOLD_PX) {
    return { anomaly: "pinned_bottom_drift", ...base };
  }

  return null;
}

export interface AutoFillEligibility {
  visible: boolean;
  activeMode: "chat" | "term";
  hasActiveSub: boolean;
  isPlainShellChat: boolean;
  initialPositioned: boolean;
  olderCursor: string | null;
  loadingOlder: boolean;
  loadOlderError: boolean;
  clientHeight: number;
  scrollHeight: number;
  autoFillCount: number;
  maxAutoFillCount?: number;
}

export function shouldAutoFillOlderHistory(input: AutoFillEligibility): boolean {
  const maxCount = input.maxAutoFillCount ?? 3;
  return Boolean(
    input.visible &&
      input.activeMode === "chat" &&
      !input.hasActiveSub &&
      !input.isPlainShellChat &&
      input.initialPositioned &&
      input.olderCursor &&
      !input.loadingOlder &&
      !input.loadOlderError &&
      input.clientHeight > 0 &&
      input.scrollHeight <= input.clientHeight + CHAT_AUTO_FILL_BUFFER_PX &&
      input.autoFillCount < maxCount,
  );
}

export interface SessionReplacePaginationInput {
  reason?: "clear" | "rotate" | "reset" | "rewind" | "truncate";
  events: readonly ConvEvent[];
  more?: boolean;
  nextBefore?: string | null;
}

export interface SessionReplacePaginationPlan {
  olderCursor: string | null;
  /** True when a legacy host sent a small non-clear `session_replace` without `more` metadata. */
  shouldBackfill: boolean;
}

/**
 * Preserves pagination continuity across `session_replace` stream frames so legitimate `/rewind`
 * or `/resume` (`rotate`) transitions never strand ChatUI with a 30-event slice and `olderCursor = null`.
 */
export function computeSessionReplacePagination(
  input: SessionReplacePaginationInput,
): SessionReplacePaginationPlan {
  const { reason, events, more, nextBefore } = input;
  if (reason === "clear" || reason === "reset" || events.length === 0) {
    return { olderCursor: null, shouldBackfill: false };
  }
  const normalizedNextBefore = typeof nextBefore === "string" && nextBefore.trim() ? nextBefore.trim() : null;
  const firstPos = typeof events[0]?.pos === "string" && events[0].pos.trim() ? events[0].pos.trim() : null;

  if (more === false) {
    return { olderCursor: null, shouldBackfill: false };
  }
  if (more === true) {
    return {
      olderCursor: normalizedNextBefore ?? firstPos,
      shouldBackfill: false,
    };
  }
  // Backwards compatibility with older hostd daemons that omit `more`/`nextBefore` on `session_replace`.
  return {
    olderCursor: normalizedNextBefore ?? firstPos,
    shouldBackfill: events.length < 80,
  };
}

export interface ChatLayoutGapReporter {
  report: (
    ctx: { agentKey: string; sessionKey: string | null },
    metrics: ChatLayoutMetrics,
    now?: number,
  ) => ChatLayoutGapReport | null;
  reset: () => void;
}

export function createChatLayoutGapReporter(
  emitLog: (msg: string, data: Record<string, unknown>) => void = (msg, data) => {
    logger.warn("chat.layout.gap", msg, data);
  },
  cooldownMs = 5_000,
): ChatLayoutGapReporter {
  const lastLoggedAt = new Map<string, number>();

  return {
    report(ctx, metrics, now = Date.now()) {
      const gap = evaluateChatLayoutGap(metrics);
      if (!gap) return null;
      const dedupeKey = `${ctx.agentKey}\0${ctx.sessionKey ?? ""}\0${gap.anomaly}`;
      const prevAt = lastLoggedAt.get(dedupeKey) ?? 0;
      if (now - prevAt >= cooldownMs) {
        lastLoggedAt.set(dedupeKey, now);
        if (lastLoggedAt.size > 64) {
          const oldest = lastLoggedAt.keys().next().value;
          if (oldest !== undefined) lastLoggedAt.delete(oldest);
        }
        emitLog(
          `ChatUI 底部空白异常 (${gap.anomaly}: gap=${gap.bottomGapPx}px, scroll=${gap.scrollHeight}/${gap.clientHeight}, top=${gap.scrollTop}, rows=${gap.rowCount}, more=${gap.hasMore})`,
          {
            anomaly: gap.anomaly,
            bottomGapPx: gap.bottomGapPx,
            scrollDistanceFromBottom: gap.scrollDistanceFromBottom,
            clientHeight: gap.clientHeight,
            scrollHeight: gap.scrollHeight,
            scrollTop: gap.scrollTop,
            hasMore: gap.hasMore,
            stickToBottom: gap.stickToBottom,
            rowCount: gap.rowCount,
            eventCount: gap.eventCount,
            hasSession: Boolean(ctx.sessionKey),
          },
        );
      }
      return gap;
    },
    reset() {
      lastLoggedAt.clear();
    },
  };
}
