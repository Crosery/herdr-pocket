/**
 * Height-cached windowed virtualizer for Desktop `ChatTimelineRows`.
 *
 * Prevents synchronous mounting of hundreds of `RichMarkdown` / diff / tool rows on
 * session switch (which caused 1.1s-2.9s `perf.click` UI freezes), while preserving:
 * - Zero overhead on short threads (`< TIMELINE_VIRTUALIZATION_THRESHOLD_ROWS`)
 * - Tail-anchored first paint so opening a long chat shows the newest messages immediately
 * - Measured per-row height cache + upward scroll-anchor stabilization
 * - Bottom stickiness when live streaming rows append
 * - Always-mounted pinned indices (e.g. active interactive question or live tail)
 */
import { createElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ChatRow } from "../lib/chatFold";

/** Minimum projected row count before windowed virtualization activates. */
export const TIMELINE_VIRTUALIZATION_THRESHOLD_ROWS = 40;
/** Extra rows kept mounted above and below the scroll viewport to prevent blank flashes during fast scrolling. */
export const TIMELINE_VIRTUAL_OVERSCAN_ROWS = 6;
/** Fallback scroll viewport height (px) before DOM measurement settles. */
export const TIMELINE_VIRTUAL_DEFAULT_VIEWPORT_PX = 720;
/** Pixel threshold from the bottom of the scroll container considered "stuck to bottom". */
export const TIMELINE_VIRTUAL_BOTTOM_STICK_PX = 80;
/** Maximum cached row heights per mounted `ChatTimelineRows` instance. */
const MAX_CACHED_ROW_HEIGHTS = 2_000;
/** Default estimated row height (px) when kind-specific estimate is unavailable. */
const DEFAULT_ESTIMATED_ROW_HEIGHT_PX = 96;
/** Maximum estimated height cap (px) for unmeasured long text bubbles. */
const MAX_ESTIMATED_TEXT_ROW_HEIGHT_PX = 420;
/** Approximate characters per visual line for unmeasured Markdown/user bubbles. */
const ESTIMATED_CHARS_PER_LINE = 72;
/** Approximate line height (px) used for unmeasured row height estimates. */
const ESTIMATED_LINE_HEIGHT_PX = 22;

export interface TimelineVirtualWindow {
  virtualized: boolean;
  startIndex: number;
  endIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  totalHeightPx: number;
  /** Additional pinned row indices outside `[startIndex, endIndex]` that must stay mounted (e.g. active question). */
  extraPinnedIndices: number[];
}

/** Estimates an unmeasured row's rendered height (px) from its kind and text size. */
export function estimateTimelineRowHeight(row: Pick<ChatRow, "kind"> & { text?: string }): number {
  switch (row.kind) {
    case "compact_notice":
    case "session_reset":
    case "model_switch":
      return 36;
    case "system":
      return 48;
    case "tool":
      return 68;
    case "thinking":
      return 74;
    case "user": {
      const lines = Math.min(12, Math.max(1, Math.ceil((row.text?.length ?? 0) / ESTIMATED_CHARS_PER_LINE)));
      return Math.min(MAX_ESTIMATED_TEXT_ROW_HEIGHT_PX, 44 + lines * ESTIMATED_LINE_HEIGHT_PX);
    }
    case "assistant":
    case "peer": {
      const lines = Math.min(16, Math.max(2, Math.ceil((row.text?.length ?? 0) / ESTIMATED_CHARS_PER_LINE)));
      return Math.min(MAX_ESTIMATED_TEXT_ROW_HEIGHT_PX, 56 + lines * ESTIMATED_LINE_HEIGHT_PX);
    }
    case "activity_group":
      return 116;
    case "command_result":
      return 124;
    case "deliverable":
      return 96;
    case "turn_end":
      return 0;
    default:
      return DEFAULT_ESTIMATED_ROW_HEIGHT_PX;
  }
}

export interface ComputeTimelineVirtualWindowInput {
  count: number;
  heights: readonly number[];
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
  threshold?: number;
  /** When true (initial mount before scroll measurement), anchors the window at the tail of the list. */
  anchorTail?: boolean;
  /** Optional indices (e.g. active interactive question row) that remain mounted even when scrolled away. */
  pinnedIndices?: readonly number[];
}

/**
 * Pure O(N) prefix-sum + O(log N) binary-search window calculation.
 * Deterministic and directly unit-tested across thousands of rows and scroll positions.
 */
export function computeTimelineVirtualWindow(input: ComputeTimelineVirtualWindowInput): TimelineVirtualWindow {
  const { count, heights } = input;
  const threshold = input.threshold ?? TIMELINE_VIRTUALIZATION_THRESHOLD_ROWS;
  if (count <= 0) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: -1,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx: 0,
      extraPinnedIndices: [],
    };
  }
  if (count < threshold) {
    let total = 0;
    for (let i = 0; i < count; i += 1) total += Math.max(0, heights[i] ?? DEFAULT_ESTIMATED_ROW_HEIGHT_PX);
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: count - 1,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx: Math.round(total),
      extraPinnedIndices: [],
    };
  }

  const overscan = Math.max(1, input.overscan ?? TIMELINE_VIRTUAL_OVERSCAN_ROWS);
  const viewportHeight = Math.max(120, Number.isFinite(input.viewportHeight) ? input.viewportHeight : TIMELINE_VIRTUAL_DEFAULT_VIEWPORT_PX);

  const offsets = new Float64Array(count + 1);
  for (let i = 0; i < count; i += 1) {
    const h = heights[i];
    offsets[i + 1] = offsets[i]! + (typeof h === "number" && Number.isFinite(h) && h >= 0 ? h : DEFAULT_ESTIMATED_ROW_HEIGHT_PX);
  }
  const totalHeightPx = Math.round(offsets[count]!);

  const effectiveScrollTop = input.anchorTail
    ? Math.max(0, totalHeightPx - viewportHeight)
    : Math.max(0, Math.min(totalHeightPx, Number.isFinite(input.scrollTop) ? input.scrollTop : 0));
  const viewBottom = effectiveScrollTop + viewportHeight;

  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1]! <= effectiveScrollTop) lo = mid + 1;
    else hi = mid;
  }
  const firstVisible = lo;

  lo = firstVisible;
  hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid]! < viewBottom) lo = mid;
    else hi = mid - 1;
  }
  const lastVisible = lo;

  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(count - 1, lastVisible + overscan);
  const topSpacerPx = Math.max(0, Math.round(offsets[startIndex]!));
  const bottomSpacerPx = Math.max(0, Math.round(offsets[count]! - offsets[endIndex + 1]!));

  const extraPinnedIndices: number[] = [];
  if (input.pinnedIndices && input.pinnedIndices.length > 0) {
    const seen = new Set<number>();
    for (const idx of input.pinnedIndices) {
      if (idx >= 0 && idx < count && (idx < startIndex || idx > endIndex) && !seen.has(idx)) {
        seen.add(idx);
        extraPinnedIndices.push(idx);
      }
    }
    extraPinnedIndices.sort((a, b) => a - b);
  }

  return {
    virtualized: true,
    startIndex,
    endIndex,
    topSpacerPx,
    bottomSpacerPx,
    totalHeightPx,
    extraPinnedIndices,
  };
}

/** Finds the nearest vertically scrollable ancestor element for `el`. */
export function findTimelineScrollParent(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur) {
    if (cur.classList.contains("chat-scroll")) return cur;
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(cur);
      if (/(?:auto|scroll|overlay)/.test(style.overflowY)) return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

export interface UseChatTimelineVirtualWindowOptions<T extends { key: string; row: ChatRow }> {
  entries: readonly T[];
  scopeKey: string;
  isVisible: boolean;
  isTailSegment: boolean;
  pinnedIndices?: readonly number[];
  threshold?: number;
  overscan?: number;
}

export interface ChatTimelineVirtualState {
  containerRef: RefObject<HTMLDivElement | null>;
  window: TimelineVirtualWindow;
  measureRow: (rowKey: string, index: number, heightPx: number) => void;
}

/**
 * React hook maintaining a height-cached virtualized slice of `projectedRows`,
 * anchored to the tail on initial mount / session switch and passively updated on scroll.
 */
export function useChatTimelineVirtualWindow<T extends { key: string; row: ChatRow }>(
  opts: UseChatTimelineVirtualWindowOptions<T>,
): ChatTimelineVirtualState {
  const { entries, scopeKey, isVisible, isTailSegment, pinnedIndices, threshold, overscan } = opts;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const heightCacheRef = useRef<Map<string, number>>(new Map());
  const lastScopeRef = useRef<string>(scopeKey);
  const [measureVersion, setMeasureVersion] = useState(0);
  const [scrollState, setScrollState] = useState<{ scrollTop: number; viewportHeight: number; measured: boolean }>({
    scrollTop: 0,
    viewportHeight: TIMELINE_VIRTUAL_DEFAULT_VIEWPORT_PX,
    measured: false,
  });

  if (lastScopeRef.current !== scopeKey) {
    lastScopeRef.current = scopeKey;
    heightCacheRef.current.clear();
  }

  useEffect(() => {
    setScrollState({ scrollTop: 0, viewportHeight: TIMELINE_VIRTUAL_DEFAULT_VIEWPORT_PX, measured: false });
  }, [scopeKey]);

  const shouldVirtualize = entries.length >= (threshold ?? TIMELINE_VIRTUALIZATION_THRESHOLD_ROWS);

  useLayoutEffect(() => {
    if (!shouldVirtualize || !isVisible) return;
    const containerEl = containerRef.current;
    const scrollEl = findTimelineScrollParent(containerEl);
    if (!containerEl || !scrollEl) return;

    let rafId = 0;
    const syncViewport = () => {
      rafId = 0;
      const containerRect = containerEl.getBoundingClientRect();
      const scrollRect = scrollEl.getBoundingClientRect();
      const relativeTop = Math.max(0, scrollRect.top - containerRect.top);
      const viewportHeight = Math.max(120, scrollEl.clientHeight || TIMELINE_VIRTUAL_DEFAULT_VIEWPORT_PX);
      setScrollState((prev) => {
        if (
          prev.measured &&
          Math.abs(prev.scrollTop - relativeTop) < 8 &&
          Math.abs(prev.viewportHeight - viewportHeight) < 8
        ) {
          return prev;
        }
        return { scrollTop: relativeTop, viewportHeight, measured: true };
      });
    };

    const scheduleSync = () => {
      if (rafId !== 0) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(syncViewport);
      } else {
        syncViewport();
      }
    };

    syncViewport();
    scrollEl.addEventListener("scroll", scheduleSync, { passive: true });
    let resizeObs: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      resizeObs = new ResizeObserver(scheduleSync);
      resizeObs.observe(scrollEl);
    }
    return () => {
      scrollEl.removeEventListener("scroll", scheduleSync);
      resizeObs?.disconnect();
      if (rafId !== 0 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
    };
  }, [shouldVirtualize, isVisible, scopeKey, entries.length]);

  const heights = useMemo(() => {
    const cache = heightCacheRef.current;
    const out = new Array<number>(entries.length);
    const hasMeasurements = measureVersion > 0 && cache.size > 0;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      const cached = hasMeasurements ? cache.get(entry.key) : undefined;
      out[i] = cached !== undefined ? cached : estimateTimelineRowHeight(entry.row as Pick<ChatRow, "kind"> & { text?: string });
    }
    return out;
  }, [entries, measureVersion]);

  const win = useMemo(
    () =>
      computeTimelineVirtualWindow({
        count: entries.length,
        heights,
        scrollTop: scrollState.scrollTop,
        viewportHeight: scrollState.viewportHeight,
        anchorTail: isTailSegment && !scrollState.measured,
        pinnedIndices,
        threshold,
        overscan,
      }),
    [entries.length, heights, scrollState.scrollTop, scrollState.viewportHeight, scrollState.measured, isTailSegment, pinnedIndices, threshold, overscan],
  );

  const startIndexRef = useRef(win.startIndex);
  startIndexRef.current = win.startIndex;

  const measureRow = useCallback((rowKey: string, index: number, heightPx: number) => {
    if (!Number.isFinite(heightPx) || heightPx <= 0) return;
    const rounded = Math.round(heightPx);
    const cache = heightCacheRef.current;
    const prev = cache.get(rowKey);
    if (prev !== undefined && Math.abs(prev - rounded) <= 2) return;
    const delta = prev !== undefined ? rounded - prev : 0;
    if (cache.size >= MAX_CACHED_ROW_HEIGHTS && !cache.has(rowKey)) {
      const firstKey = cache.keys().next().value;
      if (firstKey !== undefined) cache.delete(firstKey);
    }
    cache.set(rowKey, rounded);
    if (delta !== 0 && index < startIndexRef.current) {
      const scrollEl = findTimelineScrollParent(containerRef.current);
      if (scrollEl && scrollEl.scrollTop > 0) {
        const distFromBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
        if (distFromBottom > TIMELINE_VIRTUAL_BOTTOM_STICK_PX) {
          scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + delta);
        }
      }
    }
    setMeasureVersion((v) => v + 1);
  }, []);

  return { containerRef, window: win, measureRow };
}

/** Lightweight ResizeObserver wrapper measuring a single virtualized row's rendered height. */
export function VirtualTimelineRowSlot({
  rowKey,
  index,
  onMeasure,
  children,
}: {
  rowKey: string;
  index: number;
  onMeasure: (rowKey: string, index: number, heightPx: number) => void;
  children: ReactNode;
}) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = slotRef.current;
    if (!el) return;
    const report = () => {
      const h = el.getBoundingClientRect().height;
      if (h > 0) onMeasure(rowKey, index, h);
    };
    report();
    if (typeof ResizeObserver !== "function") return;
    const obs = new ResizeObserver(report);
    obs.observe(el);
    return () => obs.disconnect();
  }, [rowKey, index, onMeasure]);

  return createElement("div", { ref: slotRef, "data-virtual-row-index": index, style: { width: "100%" } }, children);
}
