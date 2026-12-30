import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Text } from "react-native";
import type { FlashListRef } from "@shopify/flash-list";
import {
  createAgentSearchPager, isAgentSearchOwner, resolveAgentSearchRange,
  type AgentSearchTarget, type ConvEvent,
} from "@herdr-pocket/protocol";
import { findMobileSearchRow, mobileSearchLineCenter, mobileSearchOffset, type SearchRow } from "../lib/mobileAgentSearch";
import type { MobileChatScrollGuardState } from "../lib/mobileScrollStability";

type Cell<T> = { current: T };
type LayoutEvent = { nativeEvent: { lines: readonly { y: number; height: number; text: string }[] } };
type Marker = {
  eventId: string;
  rowId: string;
  target: AgentSearchTarget;
  center: (value: number | undefined) => void;
  dismiss: () => void;
};
export const MobileSearchContext = createContext<Marker | null>(null);

/** Only the requested message switches to selectable, highlighted source. */
export function useMobileSearchText(id: string | undefined, text: string, ink: string, inset: number) {
  const marker = useContext(MobileSearchContext);
  return useMemo(() => {
    if (!marker || id !== marker.eventId) return;
    // Rendered paste boundaries and image placeholders can differ from the
    // verified transcript. Re-map only when this row has one unambiguous match.
    const range = resolveAgentSearchRange(text, marker.target) ??
      resolveAgentSearchRange(text, { query: marker.target.query });
    if (!range) return;
    return {
      onLayout: (e: LayoutEvent) => {
        const center = mobileSearchLineCenter(text, e.nativeEvent.lines, range.start);
        marker.center(center === undefined ? undefined : inset + center);
      },
      content: <>{text.slice(0, range.start)}<Text
        accessibilityLabel="查找命中，点按退出查找"
        onPress={marker.dismiss}
        style={{ color: ink, fontWeight: "700", textDecorationLine: "underline" }}
      >{text.slice(range.start, range.end)}</Text>{text.slice(range.end)}</>,
    };
  }, [id, ink, inset, marker, text]);
}

interface SearchOptions<T extends SearchRow> {
  search?: AgentSearchTarget;
  active: boolean;
  key: string;
  deviceId: string;
  sessionKey?: string | null;
  data: readonly T[];
  events: readonly ConvEvent[];
  cursor?: string | null;
  loading: boolean;
  failed: boolean;
  busy: Cell<boolean>;
  fetchPage: Cell<(before: string, limit: number) => Promise<{ next: string | null; count: number }>>;
  setLoading: (v: boolean) => void;
  list: RefObject<FlashListRef<T> | null>;
  view: Cell<{ y: number; h: number; content: number }>;
  hold: Cell<{ key: string; rel: number } | null>;
  guard: Cell<MobileChatScrollGuardState>;
  report: (message: string) => void;
  cap: number;
}

/**
 * One bounded reader per explicit jump. Reuse the owner's guarded session.events
 * path and its single-flight lock, then hand the exact row back to keepReading.
 */
export function useMobileChatSearch<T extends SearchRow>(opts: SearchOptions<T>) {
  const { search, active, data, events, cursor, loading, failed, busy, fetchPage, setLoading, report, cap } = opts;
  const { key, deviceId, sessionKey, view, list, guard, hold } = opts;
  const [dismissed, setDismissed] = useState(false);
  const [retry, setRetry] = useState(0);
  const stateRef = useRef<{
    search?: AgentSearchTarget; next: ReturnType<typeof createAgentSearchPager>;
    done: boolean; fetched: number; line?: number; failed?: boolean;
  } | null>(null);
  if (!stateRef.current || stateRef.current.search !== search) {
    stateRef.current = { search, next: createAgentSearchPager(32), done: false, fetched: 0 };
  }
  const state = stateRef.current;
  const cancel = useCallback(() => {
    if (!search || state.done) return;
    state.done = true;
    setDismissed(true);
  }, [search, state]);
  const valid = search && isAgentSearchOwner(search, { key, deviceId, sessionKey });
  const event = useMemo(() => valid && search && !dismissed
    ? events.find((item) => item.id === search.eventId) : undefined, [dismissed, events, search, valid]);
  const index = useMemo(() => event ? findMobileSearchRow(data, event.id) : -1, [data, event]);
  const rowId = data[index]?.id;
  const verified = useMemo(() => {
    if (!search || !event || (search.eventKind && search.eventKind !== event.kind)) return false;
    return event.kind !== "user_message" && event.kind !== "assistant_message" && event.kind !== "reasoning"
      ? true : Boolean(resolveAgentSearchRange(event.text, search));
  }, [event, search]);
  const marker = useMemo<Marker | null>(() => {
    if (!search || !rowId || !verified || dismissed) return null;
    return {
      rowId, target: search, eventId: search.eventId,
      center: (value) => { state.line = value; },
      dismiss: () => { state.done = true; setDismissed(true); },
    };
  }, [dismissed, rowId, search, state, verified]);

  useEffect(() => {
    if (!active || !search || state.done || dismissed) return;
    const fail = (message: string) => {
      state.done = true;
      setDismissed(true);
      report(message);
    };
    if (loading && !event) return;
    if (!valid) return fail("原会话已切换，请重新搜索");
    if (!event) {
      if (failed || state.failed) return fail("历史读取失败，请重新搜索");
      if (busy.current) {
        const timer = setTimeout(() => setRetry((v) => v + 1), 120);
        return () => clearTimeout(timer);
      }
      const blocked = state.next(cursor);
      if (blocked || !cursor || state.fetched >= cap) return fail(blocked ?? "已达自动查找上限，请手动加载更早消息");
      busy.current = true;
      setLoading(true);
      void fetchPage.current(cursor, Math.min(300, cap - state.fetched))
        .then(({ count }) => { state.fetched += count; })
        .catch(() => { state.failed = true; })
        .finally(() => {
          busy.current = false;
          setLoading(false);
          setRetry((v) => v + 1);
        });
      return;
    }
    if (!verified) return fail("原文已变化，请重新搜索");
    if (index < 0 || !rowId) return fail("原消息在当前视图不可见");
    guard.current = { ...guard.current, stick: false, scrollingToBottom: false, toTopUntilMs: 0 };
    hold.current = null;
    let frame = 0;
    let ticks = 0;
    let settled = 0;
    let last = -1;
    let requested = false;
    const waitForLine = event.kind === "user_message" || event.kind === "assistant_message";
    const align = () => {
      if (state.done) return;
      ticks++;
      const ref = list.current;
      const height = view.current.h;
      if (ref && height > 0 && ref.props.data?.[index]?.id === rowId) {
        const layout = ref.getLayout(index);
        if (layout && layout.height > 0) {
          const first = ref.getFirstItemOffset();
          const offset = mobileSearchOffset(layout, first, height, state.line);
          if (last !== offset) {
            settled = 0;
            last = offset;
            guard.current = { ...guard.current, lastCorrectedAtMs: Date.now() };
            ref.scrollToOffset({ offset, animated: false });
          } else if (++settled >= 3 && (!waitForLine || state.line !== undefined)) {
            state.done = true;
            hold.current = { key: rowId, rel: layout.y + layout.height + first - view.current.y };
            return;
          }
        } else if (!requested) {
          requested = true;
          void ref.scrollToIndex({ index, animated: false, viewPosition: 0.5 }).catch(() => {});
        }
      }
      if (ticks < 60) frame = requestAnimationFrame(align);
      else fail(last < 0 ? "消息尚未载入，请重新搜索" : "已定位消息，无法确认原文位置");
    };
    frame = requestAnimationFrame(align);
    return () => cancelAnimationFrame(frame);
  }, [active, busy, cap, cursor, dismissed, event, failed, fetchPage, guard, hold, index, list, loading,
    report, retry, rowId, search, setLoading, state, valid, verified, view]);
  return { marker, cancel };
}
