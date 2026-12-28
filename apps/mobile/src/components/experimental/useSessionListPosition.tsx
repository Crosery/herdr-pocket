import { useCallback, useLayoutEffect, useRef, useState, type ComponentProps, type ComponentRef } from "react";
import {
  ScrollView, View, type FlatList, type FlatListProps, type LayoutChangeEvent,
  type NativeScrollEvent, type NativeSyntheticEvent,
} from "react-native";
import { resolveNeedsYouQueuePillVisible } from "../../lib/mobileScrollStability";

type CellProps<T> = ComponentProps<NonNullable<FlatListProps<T>["CellRendererComponent"]>>;

// Native pixels round on both sides of the scroll bridge. One logical pixel covers both conversions.
const SCROLL_ROUNDING_DP = 1;
type PendingRestore = { y: number; issuedAtHeight: number; retriedClampHeight: number };

/** Search replaces the whole list. An animation frame alone doesn't guarantee measured content. */
export function useSessionListPosition<T>(inSearch: boolean, totalNeedsYou: number) {
  const flatListRef = useRef<FlatList<T>>(null);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const lastScrollYRef = useRef(0);
  const viewportHeight = useRef(0);
  const pendingScrollRestoreRef = useRef<PendingRestore | null>(null);
  const needsYouBottomRef = useRef<number | null>(null);
  const previousCount = useRef(totalNeedsYou);
  const [showQueuePill, setShowQueuePill] = useState(false);

  const updatePill = useCallback(() => {
    // A long virtualized queue may not have mounted its last row yet.
    const ready = totalNeedsYou === 1 || needsYouBottomRef.current !== null;
    setShowQueuePill((prev) => {
      const show =
        ready &&
        resolveNeedsYouQueuePillVisible({
          currentlyVisible: prev,
          totalNeedsYou,
          scrollOffsetY: lastScrollYRef.current,
          needsYouSectionBottomY: needsYouBottomRef.current,
        });
      return prev === show ? prev : show;
    });
  }, [totalNeedsYou]);

  useLayoutEffect(() => {
    if (previousCount.current === totalNeedsYou) return;
    previousCount.current = totalNeedsYou;
    needsYouBottomRef.current = null;
    updatePill();
  }, [totalNeedsYou, updatePill]);

  useLayoutEffect(() => {
    if (inSearch && lastScrollYRef.current > 0) {
      pendingScrollRestoreRef.current = { y: lastScrollYRef.current, issuedAtHeight: 0, retriedClampHeight: 0 };
    } else if (!inSearch && scrollRef.current && pendingScrollRestoreRef.current !== null) {
      // Non-virtualized fallback mounts all children synchronously.
      scrollRef.current.scrollTo({ y: pendingScrollRestoreRef.current.y, animated: false });
      pendingScrollRestoreRef.current = null;
    }
  }, [inSearch]);

  const scrollTo = useCallback((y: number, animated: boolean) => {
    if (flatListRef.current) flatListRef.current.scrollToOffset({ offset: y, animated });
    else if (scrollRef.current) scrollRef.current.scrollTo({ y, animated });
    else return false;
    return true;
  }, []);

  const cancelRestore = useCallback(() => { pendingScrollRestoreRef.current = null; }, []);
  const scrollToTop = useCallback(() => { cancelRestore(); scrollTo(0, true); }, [cancelRestore, scrollTo]);
  const onListLayout = useCallback((event: LayoutChangeEvent) => {
    const { height } = event.nativeEvent.layout;
    if (Number.isFinite(height) && height > 0) viewportHeight.current = height;
  }, []);
  const onContentSizeChange = useCallback((_width: number, height: number) => {
    const pending = pendingScrollRestoreRef.current;
    if (inSearch || !pending || height <= pending.issuedAtHeight) return;
    // Advance the virtualized window, but a size notification is not a native scroll receipt.
    if (pending.issuedAtHeight >= pending.y + viewportHeight.current) return;
    if (scrollTo(pending.y, false)) pending.issuedAtHeight = height;
  }, [inSearch, scrollTo]);

  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = event.nativeEvent.contentOffset.y;
    if (inSearch || !Number.isFinite(y)) return;
    const pending = pendingScrollRestoreRef.current;
    if (pending && Math.abs(y - pending.y) > SCROLL_ROUNDING_DP) {
      // Android can deliver the first, clamped offset AFTER the next size event.
      // Re-issue once per obsolete layout; never adopt its offset or fight a user drag.
      const measured = event.nativeEvent.contentSize?.height;
      const viewport = event.nativeEvent.layoutMeasurement?.height ?? viewportHeight.current;
      if (measured > pending.retriedClampHeight && measured < pending.issuedAtHeight && measured < pending.y + viewport) {
        pending.retriedClampHeight = measured;
        scrollTo(pending.y, false);
      }
      return;
    }
    if (pending) cancelRestore();
    lastScrollYRef.current = Math.max(0, y);
    updatePill();
  }, [cancelRestore, inSearch, scrollTo, updatePill]);

  const measureQueueEnd = useCallback((event: LayoutChangeEvent) => {
    const { y, height } = event.nativeEvent.layout;
    if (height > 0 && Number.isFinite(y + height)) {
      needsYouBottomRef.current = y + height;
      updatePill();
    }
  }, [updatePill]);

  // Keep CellRenderer identity permanently stable so changes to `totalNeedsYou` never cause
  // React Native FlatList to unmount/remount every visible row (destroying in-flight taps).
  const totalNeedsYouRef = useRef(totalNeedsYou);
  totalNeedsYouRef.current = totalNeedsYou;
  const measureQueueEndRef = useRef(measureQueueEnd);
  measureQueueEndRef.current = measureQueueEnd;

  // The section heading occupies index zero. Only the OUTER cell has list-relative Y;
  // an onLayout on renderItem's child would always report Y=0. Preserve virtualizer events.
  const CellRenderer = useCallback(({ children, index, onLayout, onFocusCapture, style }: CellProps<T>) => (
    <View
      style={style}
      onFocusCapture={onFocusCapture}
      onLayout={totalNeedsYouRef.current > 0 && index === totalNeedsYouRef.current ? event => {
        onLayout?.(event);
        measureQueueEndRef.current(event);
      } : onLayout}
    >{children}</View>
  ), []);

  return {
    flatListRef, scrollRef, handleScroll, scrollToTop, showQueuePill, CellRenderer,
    onContentSizeChange, onListLayout, onScrollBeginDrag: cancelRestore, measureQueueEnd,
  };
}
