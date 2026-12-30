/**
 * Hook wrapping `mobileSearchScrollRestore` for `ClassicAgentsHub` (`agents.tsx`),
 * restoring exact FlashList scroll position after search cancel and toggling the
 * out-of-viewport `需要你` floating jump pill only after the blocked section scrolls off-screen.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import type { FlashListRef } from "@shopify/flash-list";
import {
  cancelSearchScrollRestore,
  createSearchScrollRestoreState,
  onSearchListContentSizeChange,
  onSearchListScroll,
  onSearchModeTransition,
  resolveStrictOutOfViewportNeedsYouVisible,
} from "../lib/mobileSearchScrollRestore";

export function useClassicAgentsScrollRestore<T>(opts: {
  inSearch: boolean;
  blockedCount: number;
  blockedSectionBottomEstimate: number | null;
}) {
  const { inSearch, blockedCount, blockedSectionBottomEstimate } = opts;
  const listRef = useRef<FlashListRef<T>>(null);
  const restoreRef = useRef(createSearchScrollRestoreState());
  const [showNeedsYouPill, setShowNeedsYouPill] = useState(false);

  useLayoutEffect(() => {
    restoreRef.current = onSearchModeTransition(restoreRef.current, inSearch);
  }, [inSearch]);

  useEffect(() => {
    if (blockedSectionBottomEstimate === null) setShowNeedsYouPill(false);
  }, [blockedSectionBottomEstimate]);

  const onScrollBeginDrag = () => {
    restoreRef.current = cancelSearchScrollRestore(restoreRef.current);
  };

  const onScroll = (ev: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = ev.nativeEvent.contentOffset.y;
    const next = onSearchListScroll(restoreRef.current, {
      inSearch,
      offsetY: y,
      contentHeight: ev.nativeEvent.contentSize?.height,
      viewportHeight: ev.nativeEvent.layoutMeasurement?.height,
    });
    restoreRef.current = next.state;
    if (next.replayRestoreOffset !== null) {
      listRef.current?.scrollToOffset({ offset: next.replayRestoreOffset, animated: false });
    }
    setShowNeedsYouPill((prev) => {
      const show = resolveStrictOutOfViewportNeedsYouVisible({
        currentlyVisible: prev,
        totalNeedsYou: blockedCount,
        scrollOffsetY: y,
        needsYouSectionBottomY: blockedSectionBottomEstimate,
      });
      return prev === show ? prev : show;
    });
  };

  const onContentSizeChange = (_w: number, h: number) => {
    const next = onSearchListContentSizeChange(restoreRef.current, { inSearch, contentHeight: h });
    restoreRef.current = next.state;
    if (next.scrollToOffset !== null) {
      listRef.current?.scrollToOffset({ offset: next.scrollToOffset, animated: false });
    }
  };

  const scrollToTop = () => {
    restoreRef.current = cancelSearchScrollRestore(restoreRef.current);
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  };

  return { listRef, showNeedsYouPill, onScrollBeginDrag, onScroll, onContentSizeChange, scrollToTop };
}
