import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import {
  centerChatPage,
  chatPageSize,
  computeDynamicChatWindowSize,
  createChatSlotHeightCache,
  extendForSelection,
  indexThread,
  isSpacerIntersectingViewport,
  locateChatPage,
  matchChatSlot,
  recordChatSlotHeight,
  type ChatSlotHeightCache,
} from "./chatWindow";
import { captureReadingAnchor } from "./chatLayoutTelemetry";
import type { ThreadSegment } from "./chatThreadLedger";

interface PageRequest {
  scope: string;
  key: string;
}

interface ScopeHeightState {
  scope: string;
  cache: ChatSlotHeightCache;
  calibrated: boolean;
  mountedHeight: number;
}

function isNonSlotLeadingBanner(el: HTMLElement): boolean {
  return (
    el.classList.contains("chat-top-status") ||
    el.classList.contains("chat-load-more") ||
    el.classList.contains("t3-blocked-bar") ||
    el.dataset.testid === "agent-dormant-waking"
  );
}

function isNonSlotTrailingRow(el: HTMLElement): boolean {
  return el.classList.contains("t3-working-row") || el.classList.contains("t3-error-card");
}

function resolveMountedSlotRange(
  column: HTMLElement,
  beforeEl: HTMLElement | null,
  afterEl: HTMLElement | null,
  expectedCount: number,
): { startIdx: number; stopIdx: number } {
  const children = column.children;
  if (expectedCount <= 0 || children.length === 0) return { startIdx: 0, stopIdx: 0 };
  let startIdx = beforeEl ? Array.prototype.indexOf.call(children, beforeEl) + 1 : -1;
  let stopIdx = afterEl ? Array.prototype.indexOf.call(children, afterEl) : -1;
  if (startIdx < 0 && stopIdx >= 0) {
    startIdx = Math.max(0, stopIdx - expectedCount);
  } else if (startIdx >= 0 && stopIdx < 0) {
    stopIdx = Math.min(children.length, startIdx + expectedCount);
  } else if (startIdx < 0 && stopIdx < 0) {
    let lo = 0;
    while (lo < children.length && isNonSlotLeadingBanner(children[lo] as HTMLElement)) lo += 1;
    let hi = children.length;
    while (hi > lo && isNonSlotTrailingRow(children[hi - 1] as HTMLElement)) hi -= 1;
    startIdx = lo;
    stopIdx = hi;
  }
  return { startIdx: Math.max(0, startIdx), stopIdx: Math.max(0, stopIdx) };
}

function measureMountedSlots(
  column: HTMLElement,
  beforeEl: HTMLElement | null,
  afterEl: HTMLElement | null,
  slots: readonly { key: string }[],
  first: number,
  end: number,
  cache: ChatSlotHeightCache,
): number {
  const expectedCount = end - first;
  const { startIdx, stopIdx } = resolveMountedSlotRange(column, beforeEl, afterEl, expectedCount);
  const count = stopIdx - startIdx;
  if (count <= 0) return 0;
  const children = column.children;
  const firstRect = (children[startIdx] as HTMLElement).getBoundingClientRect();
  const lastRect = (children[stopIdx - 1] as HTMLElement).getBoundingClientRect();
  const mountedHeight = Math.max(0, lastRect.bottom - firstRect.top);
  if (count === expectedCount) {
    for (let i = 0; i < count; i++) {
      const h = (children[startIdx + i] as HTMLElement).getBoundingClientRect().height;
      recordChatSlotHeight(cache, slots[first + i]!.key, h);
    }
  }
  return mountedHeight;
}

export function useChatWindow(
  segments: ThreadSegment[],
  scope: string,
  atBottom: boolean,
  matchId: string | undefined,
  visible: boolean,
  scrollRef: RefObject<HTMLDivElement | null>,
) {
  const before = useRef<HTMLDivElement>(null);
  const after = useRef<HTMLDivElement>(null);
  const [baseSize, setBaseSize] = useState(() => chatPageSize(0));
  const [dynamicCap, setDynamicCap] = useState<{ scope: string; size: number }>({ scope, size: 0 });
  const [metricsTick, setMetricsTick] = useState(0);
  const [held, hold] = useState<{ scope: string; first: string; last: string } | null>(null);
  const [request, setRequest] = useState<PageRequest | null>(null);
  const committed = useRef<{ scope: string; first?: string; matchId?: string; applied: PageRequest | null } | null>(null);
  const heightsRef = useRef<ScopeHeightState>({
    scope,
    cache: createChatSlotHeightCache(),
    calibrated: false,
    mountedHeight: 0,
  });
  if (heightsRef.current.scope !== scope) {
    heightsRef.current = {
      scope,
      cache: createChatSlotHeightCache(),
      calibrated: false,
      mountedHeight: 0,
    };
  }

  const size = Math.max(baseSize, dynamicCap.scope === scope ? dynamicCap.size : 0);
  const index = useMemo(() => indexThread(segments), [segments]);
  const { slots } = index;
  const page = useMemo(() => {
    const target = matchChatSlot(index, matchId);
    const last = committed.current?.scope === scope ? committed.current : null;
    const key = request?.scope === scope && request !== last?.applied ? request.key : atBottom ? null : last?.first;
    const start = key ? slots.findIndex(slot => slot.key === key) : -1;
    const location = target >= 0 && matchId !== last?.matchId
      ? centerChatPage(target, slots.length, size) : start < 0 ? slots.length : start;
    const activeHeights =
      metricsTick > 0 || heightsRef.current.cache.measuredCount > 0 ? heightsRef.current.cache : undefined;
    const visiblePage = extendForSelection(
      index,
      location,
      size,
      held?.scope === scope ? held : undefined,
      activeHeights,
    );
    const match = target >= visiblePage.first && target < visiblePage.end ? target - visiblePage.first : -1;
    return { ...visiblePage, match };
  }, [scope, index, held, slots, request, atBottom, size, matchId, metricsTick]);

  useLayoutEffect(() => {
    committed.current = { scope, matchId, first: slots[page.first]?.key, applied: request };
    const el = scrollRef.current;
    if (!visible || !el || el.clientHeight <= 0) return;
    const column = el.querySelector<HTMLElement>(".t3-chat-column");
    if (!column) return;
    const state = heightsRef.current;
    const mountedHeight = measureMountedSlots(
      column,
      before.current,
      after.current,
      slots,
      page.first,
      page.end,
      state.cache,
    );
    if (mountedHeight > 0) state.mountedHeight = mountedHeight;

    // Dynamically expand window row count when compact rows leave mounted height < 2.5 * vh.
    const nextDynamic = computeDynamicChatWindowSize(
      size,
      page.end - page.first,
      slots.length,
      mountedHeight,
      el.clientHeight,
    );
    if (nextDynamic > size) {
      setDynamicCap({ scope, size: nextDynamic });
    } else if (!state.calibrated && atBottom && page.before > 0 && state.cache.measuredCount > 0) {
      // Calibrate initial before-spacer estimate from real measured rows while safely bottom-pinned.
      state.calibrated = true;
      setMetricsTick((v) => v + 1);
    }
  }, [page, request, scope, matchId, slots, visible, scrollRef, size, atBottom]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!visible || !el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      if (el.clientHeight) setBaseSize(chatPageSize(el.clientHeight));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible, scrollRef]);

  const shift = useCallback((el: HTMLElement) => {
    if (!before.current && !after.current) return;
    const column = el.querySelector<HTMLElement>(".t3-chat-column");
    const state = heightsRef.current;
    if (column) {
      const measured = measureMountedSlots(
        column,
        before.current,
        after.current,
        slots,
        page.first,
        page.end,
        state.cache,
      );
      if (measured > 0) state.mountedHeight = measured;
    }
    const viewport = el.getBoundingClientRect();
    const beforeRect = before.current?.getBoundingClientRect();
    const afterRect = after.current?.getBoundingClientRect();
    const next = locateChatPage(page, index, size, viewport, beforeRect, afterRect, {
      heights: state.cache,
      mountedHeight: state.mountedHeight,
    });
    const slot = slots[next];
    if (!slot || next === page.first) return;

    const spacerVisible = isSpacerIntersectingViewport(viewport, beforeRect, afterRect);
    if (spacerVisible) {
      const midpoint = viewport.top + viewport.height / 2;
      const deepJump = Boolean(
        (beforeRect && beforeRect.bottom >= midpoint) || (afterRect && afterRect.top <= midpoint),
      );
      flushSync(() => setRequest({ scope, key: slot.key }));
      // If a deep scrollbar jump landed on a spacer whose estimate differed sharply from real
      // heights, align viewport midpoint onto the newly mounted center row before paint.
      if (deepJump && column) {
        const postVp = el.getBoundingClientRect();
        const postBefore = before.current?.getBoundingClientRect();
        const postAfter = after.current?.getBoundingClientRect();
        if (isSpacerIntersectingViewport(postVp, postBefore, postAfter)) {
          const { startIdx, stopIdx } = resolveMountedSlotRange(column, before.current, after.current, size);
          const midIdx = startIdx + Math.floor((stopIdx - startIdx) / 2);
          const targetNode = column.children[midIdx] as HTMLElement | undefined;
          if (targetNode) {
            const targetRect = targetNode.getBoundingClientRect();
            const desiredTop =
              targetRect.top - postVp.top + el.scrollTop - Math.max(0, (el.clientHeight - targetRect.height) / 2);
            const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
            el.scrollTop = Math.max(0, Math.min(maxTop, Math.round(desiredTop)));
          }
        }
      }
    } else {
      setRequest({ scope, key: slot.key });
    }
  }, [page, index, size, slots, scope]);

  // Preserve the DOM nodes carrying both selection endpoints. Scrolling with
  // a selection must still page into history, including on touch devices.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !visible || !el.ownerDocument) return;
    const doc = el.ownerDocument;
    const track = () => {
      const selection = doc.getSelection();
      const first = slots[page.first], last = slots[page.end - 1];
      if (first && last && selection && !selection.isCollapsed &&
          (el.contains(selection.anchorNode) || el.contains(selection.focusNode))) {
        if (held?.scope !== scope || held.first !== first.key || held.last !== last.key) {
          hold({ scope, first: first.key, last: last.key });
        }
        return;
      }
      if (!held) return;
      hold(null);
      if (held.scope !== scope || atBottom || page.end - page.first <= size) return;
      // Shrink around the actual reading row, not the old edge of a drag.
      const column = el.querySelector<HTMLElement>(".t3-chat-column");
      const row = column && captureReadingAnchor(el, column)?.row;
      if (!column || !row) return;
      const offset = before.current ? Array.prototype.indexOf.call(column.children, before.current) + 1 : 0;
      const pivot = page.first + Array.prototype.indexOf.call(column.children, row) - offset;
      const slot = slots[centerChatPage(pivot, slots.length, size)];
      if (slot) setRequest({ scope, key: slot.key });
    };
    track();
    doc.addEventListener("selectionchange", track);
    return () => doc.removeEventListener("selectionchange", track);
  }, [visible, scrollRef, slots, page.first, page.end, held, scope, atBottom, size]);

  // Called from click handlers only: mounting the destination and positioning
  // it must happen in the same input task, not a smooth flight over empty space.
  const reveal = useCallback((id: string) => {
    const target = slots.findIndex(slot => slot.turn === id);
    if (target < 0) return;
    const key = slots[centerChatPage(target, slots.length, size)]!.key;
    flushSync(() => setRequest({ scope, key }));
  }, [slots, scope, size]);

  return { page, before, after, shift, reveal };
}
