import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { centerChatPage, chatPageSize, indexThread, locateChatPage, matchChatSlot, extendForSelection } from "./chatWindow";
import { captureReadingAnchor } from "./chatLayoutTelemetry";
import type { ThreadSegment } from "./chatThreadLedger";

interface PageRequest {
  scope: string;
  key: string;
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
  const [size, setSize] = useState(() => chatPageSize(0));
  const [held, hold] = useState<{ scope: string; first: string; last: string } | null>(null);
  const [request, setRequest] = useState<PageRequest | null>(null);
  const committed = useRef<{ scope: string; first?: string; matchId?: string; applied: PageRequest | null } | null>(null);
  const index = useMemo(() => indexThread(segments), [segments]);
  const { slots } = index;
  const page = useMemo(() => {
    const target = matchChatSlot(index, matchId);
    const last = committed.current?.scope === scope ? committed.current : null;
    const key = request?.scope === scope && request !== last?.applied ? request.key : atBottom ? null : last?.first;
    const start = key ? slots.findIndex(slot => slot.key === key) : -1;
    const location = target >= 0 && matchId !== last?.matchId
      ? centerChatPage(target, slots.length, size) : start < 0 ? slots.length : start;
    const visible = extendForSelection(index, location, size, held?.scope === scope ? held : undefined);
    const match = target >= visible.first && target < visible.end ? target - visible.first : -1;
    return { ...visible, match };
  }, [scope, index, held, slots, request, atBottom, size, matchId]);

  useLayoutEffect(() => {
    committed.current = { scope, matchId, first: slots[page.first]?.key, applied: request };
  }, [page, request, scope, matchId, slots]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!visible || !el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      if (el.clientHeight) setSize(chatPageSize(el.clientHeight));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible, scrollRef]);

  const shift = useCallback((el: HTMLElement) => {
    if (!before.current && !after.current) return;
    const next = locateChatPage(page, index, size, el.getBoundingClientRect(),
      before.current?.getBoundingClientRect(), after.current?.getBoundingClientRect());
    const slot = slots[next];
    if (slot && next !== page.first) setRequest({ scope, key: slot.key });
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
