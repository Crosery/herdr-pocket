import type { ConvEvent } from "@herdr-pocket/protocol";
import { KEEP_EVENTS } from "./chatFold";
import { logger } from "./log";

export const CHAT_AUTO_FILL_BUFFER_PX = 96;
/** Extended safe auto-fill round cap for sparse tool-heavy sessions (e.g. 1500+ events folded into 1 row). */
export const CHAT_AUTO_FILL_MAX_ROUNDS = 10;
/** Normal visible-row auto-fill round cap when >= 4 rows are already rendered. */
export const CHAT_AUTO_FILL_NORMAL_ROUNDS = 3;
/** Sparse visible-row threshold below which extended backfill rounds are allowed. */
export const CHAT_AUTO_FILL_SPARSE_MAX_ROWS = 3;
/** Pages fetched per auto-fill burst when events collapse heavily into activity groups. */
export const CHAT_AUTO_FILL_BURST_PAGES = 6;
/** Hard event count safety ceiling during auto-fill to prevent unbounded fetches or memory blowup. */
export const CHAT_AUTO_FILL_HARD_EVENT_CAP = 12_000;
export const CHAT_LAYOUT_GAP_THRESHOLD_PX = 120;
export const CHAT_LAYOUT_MIN_VIEWPORT_PX = 240;
export const CHAT_STICK_BOTTOM_THRESHOLD_PX = 72;
export const CHAT_USER_SCROLL_UP_SLOP_PX = 2;
/** Subpixel rounding epsilon for HiDPI displays (suppresses 0.25-0.5px DPR noise while keeping >=1px upward scroll detection). */
export const CHAT_SUBPIXEL_SCROLL_EPSILON_PX = 0.5;
export const CHAT_USER_WHEEL_UP_GRACE_MS = 250;
export const CHAT_SMOOTH_SCROLL_SETTLE_MS = 600;
export const CHAT_LAYOUT_GAP_SETTLE_DELAY_MS = 120;

// Reuse the existing live-event limit for exceptionally dense collapsed timelines.
// The ordinary 240 → 180 window still applies when the tail fills the viewport.
export function foregroundTailKeep(events: readonly ConvEvent[], keep: number, bufferedPos?: string): number {
  if (!bufferedPos) return keep;
  const start = events.findIndex((event) => event.pos === bufferedPos);
  return start < 0 ? keep : Math.min(KEEP_EVENTS, Math.max(keep, events.length - start));
}

// The column is ordered vertically. Avoid measuring the entire off-screen history to find one row.
function rowAt(column: HTMLElement, y: number): number {
  let lo = 0;
  let hi = column.children.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (column.children[mid]!.getBoundingClientRect().top <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** Protect a complete folded row above the refill line, even during smooth return to bottom. */
export function bufferedChatPosition(el: HTMLElement, column: HTMLElement): string | undefined {
  const bottomTop = el.getBoundingClientRect().top + el.scrollHeight - el.clientHeight - el.scrollTop;
  const first = rowAt(column, bottomTop - CHAT_AUTO_FILL_BUFFER_PX);
  for (let i = Math.max(0, first); i >= 0; i--) {
    const pos = (column.children[i] as HTMLElement | undefined)?.dataset.chatPos;
    if (pos) return pos;
  }
}

/** Under pressure never guess a smaller visible window. Require the actual
 * viewport to be at the bottom and the folded row to belong to this history. */
export function pressureTailPosition(
  el: HTMLElement,
  column: HTMLElement,
  events: readonly ConvEvent[],
): string | undefined {
  if (el.clientHeight <= 0 || el.scrollHeight <= el.clientHeight + CHAT_AUTO_FILL_BUFFER_PX) return;
  const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
  if (Math.abs(gap) > CHAT_USER_SCROLL_UP_SLOP_PX) return;
  const pos = bufferedChatPosition(el, column);
  if (!pos) return;
  const start = events.findIndex(event => event.pos === pos);
  if (start > 0 && events.length - start <= KEEP_EVENTS) return pos;
}

export const CHAT_HISTORY_LOAD_EDGE_PX = 180;

export function shouldPageHistory(top: number, prevTop: number, pinned: boolean, userInput: boolean): boolean {
  return userInput && !pinned && top < prevTop && top <= CHAT_HISTORY_LOAD_EDGE_PX;
}

// Matches the measured :nth-last-child tail in chat-tools.css. When a live append
// moves a bubble into content-visibility:auto, WebKit otherwise substitutes 44px.
export const CHAT_MEASURED_TAIL_ROWS = 48;

export function rememberChatTailSizes(column: HTMLElement): void {
  const rows = column.children;
  const sizes: [HTMLElement, number][] = [];
  for (let i = Math.max(0, rows.length - CHAT_MEASURED_TAIL_ROWS); i < rows.length; i++) {
    const row = rows[i] as HTMLElement;
    if (row.classList.contains("bubble-row")) sizes.push([row, row.getBoundingClientRect().height]);
  }
  // Batch writes after reads. This is an offscreen estimate, never a fixed rendered height.
  for (const [row, height] of sizes) {
    if (height > 0) row.style.containIntrinsicHeight = `auto ${height}px`;
  }
}

export interface ReadingAnchor {
  row: Element;
  contentTop: number;
  viewportTop: number;
  capturedScrollTop: number;
  remainder: number;
}

/** Store a row in both content and viewport coordinates so a concurrent wheel delta is never
 * undone while a browser maxScrollTop clamp on shrinking scrollHeight is never double-subtracted. */
export function captureReadingAnchor(
  el: HTMLElement,
  column: HTMLElement,
  previous?: ReadingAnchor | null,
): ReadingAnchor | null {
  const top = el.getBoundingClientRect().top;
  const row = column.children[Math.max(0, rowAt(column, top + el.clientHeight / 2))];
  if (!row || (row as HTMLElement).dataset?.chatSpacer) return null;
  const remainder = previous && column.contains(previous.row) ? previous.remainder : 0;
  const viewportTop = row.getBoundingClientRect().top - top;
  const capturedScrollTop = el.scrollTop;
  return { row, contentTop: viewportTop + capturedScrollTop, viewportTop, capturedScrollTop, remainder };
}

export function restoreReadingAnchor(el: HTMLElement, column: HTMLElement, anchor: ReadingAnchor | null): number {
  if (!anchor || !column.contains(anchor.row)) return 0;
  const previous = el.scrollTop;
  const currentViewportTop = anchor.row.getBoundingClientRect().top - el.getBoundingClientRect().top;
  const contentTop = currentViewportTop + previous;
  const hasScrollBounds = Number.isFinite(el.scrollHeight) && el.scrollHeight > 0 && Number.isFinite(el.clientHeight);
  const maxScrollTop = hasScrollBounds ? Math.max(0, el.scrollHeight - el.clientHeight) : Infinity;
  const capturedScrollTop = Number.isFinite(anchor.capturedScrollTop) ? anchor.capturedScrollTop : previous;
  const anchorViewportTop = Number.isFinite(anchor.viewportTop)
    ? anchor.viewportTop
    : anchor.contentTop - capturedScrollTop;
  // When scrollHeight shrank below capturedScrollTop before layout effect ran, the browser already
  // clamped scrollTop to maxScrollTop. Restoring via contentTop delta would subtract the clamp a
  // second time and throw visible content backward up; restore directly from viewportTop instead.
  const browserClamped =
    hasScrollBounds &&
    capturedScrollTop > maxScrollTop &&
    previous >= maxScrollTop - 1.5 &&
    previous <= maxScrollTop + 1.5;

  if (!browserClamped && contentTop === anchor.contentTop) return 0;

  let target: number;
  if (browserClamped) {
    const directDelta = currentViewportTop - anchorViewportTop;
    if (directDelta === 0 && anchor.remainder === 0) {
      anchor.contentTop = contentTop;
      anchor.viewportTop = currentViewportTop;
      anchor.capturedScrollTop = previous;
      return 0;
    }
    target = previous + directDelta + anchor.remainder;
  } else {
    target = previous + (contentTop - anchor.contentTop) + anchor.remainder;
  }

  anchor.contentTop = contentTop;
  el.scrollTop = target;
  // WebKit truncates fractional scrollTop. Use the nearer pixel and carry the
  // residual across anchor refreshes, but never carry a viewport clamp.
  if (Math.abs(target - el.scrollTop) > 0.5) el.scrollTop = Math.round(target);
  const remainder = target - el.scrollTop;
  anchor.remainder = Math.abs(remainder) <= 0.5 ? remainder : 0;
  anchor.capturedScrollTop = el.scrollTop;
  anchor.viewportTop = contentTop - el.scrollTop;
  return el.scrollTop - previous;
}

/**
 * True when a scroll event is purely the browser's async echo of a programmatic scrollTop
 * write (e.g. `restoreReadingAnchor`) with no concurrent user scroll movement.
 */
export function isPureProgrammaticScrollEcho(
  isProgrammaticScroll: boolean,
  scrollTop: number,
  expectedProgrammaticScrollTop: number | null,
): boolean {
  return (
    isProgrammaticScroll &&
    expectedProgrammaticScrollTop !== null &&
    Math.abs(scrollTop - expectedProgrammaticScrollTop) <= 1
  );
}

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
  /** True when the scroll offset delta came from a programmatic pin/layout write rather than user input. */
  programmaticScroll?: boolean;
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
  const maxScrollTop = Math.max(0, input.scrollHeight - input.clientHeight);
  const distanceFromBottom = Math.max(0, maxScrollTop - input.scrollTop);
  const overscrollPx = computeOverscrollPastBottomPx(input.scrollTop, input.scrollHeight, input.clientHeight);
  const nearBottom = distanceFromBottom < CHAT_STICK_BOTTOM_THRESHOLD_PX;
  // Clamp prevScrollTop to maxScrollTop so settling back from elastic overscroll does not look like upward scroll.
  const effectivePrevScrollTop = Math.min(input.prevScrollTop, maxScrollTop);
  const scrolledUp = !input.programmaticScroll && input.scrollTop < effectivePrevScrollTop - CHAT_SUBPIXEL_SCROLL_EPSILON_PX;
  const scrolledDown = input.scrollTop > input.prevScrollTop + CHAT_USER_SCROLL_UP_SLOP_PX;
  const userIntendsUp = Boolean(input.userScrollingUp) || scrolledUp;

  if (input.source === "resize") {
    if (userIntendsUp) {
      return { nextStickToBottom: false, shouldPinToBottom: false };
    }
    if (!input.prevStickToBottom) {
      return {
        nextStickToBottom: false,
        shouldPinToBottom: overscrollPx > CHAT_USER_SCROLL_UP_SLOP_PX,
      };
    }
    if (input.hasSelectionInside) {
      return { nextStickToBottom: true, shouldPinToBottom: false };
    }
    return {
      nextStickToBottom: true,
      shouldPinToBottom: distanceFromBottom > 0 || overscrollPx > CHAT_USER_SCROLL_UP_SLOP_PX,
    };
  }

  if (userIntendsUp) {
    return { nextStickToBottom: false, shouldPinToBottom: false };
  }

  if (overscrollPx > CHAT_USER_SCROLL_UP_SLOP_PX && !input.hasSelectionInside && !input.smoothScrollInFlight) {
    return { nextStickToBottom: input.prevStickToBottom || nearBottom, shouldPinToBottom: true };
  }
  if (input.prevStickToBottom && !nearBottom) {
    if (input.hasSelectionInside || input.smoothScrollInFlight) {
      return { nextStickToBottom: true, shouldPinToBottom: false };
    }
    return { nextStickToBottom: true, shouldPinToBottom: true };
  }
  if (!input.prevStickToBottom) {
    return { nextStickToBottom: nearBottom && scrolledDown, shouldPinToBottom: false };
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
  /** True when an older-page fetch already owns the cursor lock (prevents budget burn before React re-renders). */
  inFlight?: boolean;
  /** Currently loaded event count guarded against `CHAT_AUTO_FILL_HARD_EVENT_CAP`. */
  loadedEventCount?: number;
  /** Number of rendered folded rows; sparse views (`<= 3` rows) allow extended backfill up to `CHAT_AUTO_FILL_MAX_ROUNDS`. */
  visibleRowCount?: number;
}

export function shouldAutoFillOlderHistory(input: AutoFillEligibility): boolean {
  const defaultMax =
    typeof input.visibleRowCount === "number" && input.visibleRowCount <= CHAT_AUTO_FILL_SPARSE_MAX_ROWS
      ? CHAT_AUTO_FILL_MAX_ROUNDS
      : CHAT_AUTO_FILL_NORMAL_ROUNDS;
  const maxCount = input.maxAutoFillCount ?? defaultMax;
  return Boolean(
    input.visible &&
      input.activeMode === "chat" &&
      !input.hasActiveSub &&
      !input.isPlainShellChat &&
      input.initialPositioned &&
      input.olderCursor &&
      !input.loadingOlder &&
      !input.inFlight &&
      !input.loadOlderError &&
      input.clientHeight > 0 &&
      input.scrollHeight <= input.clientHeight + CHAT_AUTO_FILL_BUFFER_PX &&
      (input.loadedEventCount ?? 0) < CHAT_AUTO_FILL_HARD_EVENT_CAP &&
      input.autoFillCount < maxCount,
  );
}

export interface AutoFillBurstStepInput {
  isAutoFill: boolean;
  nextCursor: string | null;
  prevCursor: string;
  loadedPages: number;
  maxBurstPages: number;
  accumulatedFoldedRows: number;
  totalEventCount: number;
  viewportFilled: boolean;
}

/**
 * Pure continuation predicate for an in-flight auto-fill burst:
 * stops immediately on stagnant cursor, hard event cap, burst page cap, or once the viewport fills.
 */
export function shouldContinueAutoFillBurst(input: AutoFillBurstStepInput): boolean {
  if (!input.isAutoFill || !input.nextCursor) return false;
  if (input.nextCursor === input.prevCursor) return false;
  if (input.loadedPages >= input.maxBurstPages) return false;
  if (input.totalEventCount >= CHAT_AUTO_FILL_HARD_EVENT_CAP) return false;
  if (input.viewportFilled) return false;
  return input.accumulatedFoldedRows < 10;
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
