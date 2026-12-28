import type { ChatRow } from "./chatFold";
import type { ThreadSegment } from "./chatThreadLedger";
import { CHAT_MEASURED_TAIL_ROWS } from "./chatLayoutTelemetry";

// Matches chat-tools.css .bubble-row's intrinsic height and .t3-chat-column gap.
// Estimates only stand in for unmeasured unmounted rows. Measured rows use real heights.
export const CHAT_WINDOW_DEFAULT_STRIDE_PX = 44 + 10;
export const CHAT_WINDOW_GAP_PX = 10;
/** Minimum mounted pixel height relative to viewport height before dynamically growing window size. */
export const CHAT_WINDOW_MIN_HEIGHT_MULTIPLIER = 2.5;
/** Target mounted height multiplier when expanding window size so expansion converges in one pass. */
export const CHAT_WINDOW_TARGET_HEIGHT_MULTIPLIER = 2.65;
/** Safety ceiling on dynamically grown window row count for ultra-dense compact threads. */
export const CHAT_WINDOW_MAX_DYNAMIC_ROWS = 240;

const MIN_MEASURED_STRIDE_PX = 24;
const HYSTERESIS_RELEASE_RATIO = 1.45;
const HYSTERESIS_MIN_DEADBAND_PX = 96;
const SLACK_TRIGGER_RATIO = 0.35;

export interface ChatSlotHeightCache {
  readonly heights: Map<string, number>;
  measuredSum: number;
  measuredCount: number;
}

export function createChatSlotHeightCache(): ChatSlotHeightCache {
  return { heights: new Map(), measuredSum: 0, measuredCount: 0 };
}

export function recordChatSlotHeight(cache: ChatSlotHeightCache, key: string, height: number): boolean {
  if (!Number.isFinite(height) || height <= 0) return false;
  const rounded = Math.round(height);
  const prev = cache.heights.get(key);
  if (prev === rounded) return false;
  if (prev !== undefined) {
    cache.measuredSum += rounded - prev;
  } else {
    cache.measuredSum += rounded;
    cache.measuredCount += 1;
  }
  cache.heights.set(key, rounded);
  return true;
}

export function estimateSlotStride(cache?: ChatSlotHeightCache): number {
  if (!cache || cache.measuredCount <= 0) return CHAT_WINDOW_DEFAULT_STRIDE_PX;
  return Math.max(MIN_MEASURED_STRIDE_PX, Math.round(cache.measuredSum / cache.measuredCount) + CHAT_WINDOW_GAP_PX);
}

export function slotHeightWithGap(key: string, cache?: ChatSlotHeightCache): number {
  const measured = cache?.heights.get(key);
  if (measured !== undefined && measured > 0) return measured + CHAT_WINDOW_GAP_PX;
  return estimateSlotStride(cache);
}

export function buildSlotOffsets(slots: readonly RowAddress[], cache?: ChatSlotHeightCache): Float64Array {
  const offsets = new Float64Array(slots.length + 1);
  if (!cache || cache.measuredCount <= 0) {
    for (let i = 0; i < slots.length; i++) {
      offsets[i + 1] = (i + 1) * CHAT_WINDOW_DEFAULT_STRIDE_PX;
    }
    return offsets;
  }
  const fallback = estimateSlotStride(cache);
  let acc = 0;
  for (let i = 0; i < slots.length; i++) {
    const measured = cache.heights.get(slots[i]!.key);
    acc += measured !== undefined && measured > 0 ? measured + CHAT_WINDOW_GAP_PX : fallback;
    offsets[i + 1] = acc;
  }
  return offsets;
}

function findSlotAtOffset(offsets: Float64Array, targetOffset: number, minIdx: number, maxIdx: number): number {
  if (maxIdx <= minIdx) return Math.max(0, minIdx);
  let lo = minIdx;
  let hi = maxIdx;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1]! <= targetOffset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

interface RowAddress {
  key: string;
  segment: number;
  offset: number;
  turn?: string;
}

export function indexThread(segments: ThreadSegment[]) {
  const slots: RowAddress[] = [];
  for (let segment = 0; segment < segments.length; segment++) {
    const part = segments[segment]!;
    if (part.kind === "rows") {
      for (let offset = 0; offset < part.rows.length; offset++) {
        const row = part.rows[offset]!;
        if (row.kind !== "turn_end") slots.push({
          segment, offset, key: "row:" + row.id,
          turn: row.kind === "user" || row.kind === "peer" ? row.id : undefined,
        });
      }
    } else if (part.kind === "captured") {
      slots.push({ segment, offset: 0, key: "cap:" + part.cap.id });
    } else {
      const outgoing = part.kind === "outgoing";
      slots.push({
        segment, offset: 0, key: "send:" + (outgoing ? part.send.id : part.sendKey),
        turn: outgoing ? undefined : part.row.id,
      });
    }
  }
  return { segments, slots };
}

function chatRowContainsEventId(row: ChatRow, eventId: string): boolean {
  if (row.id === eventId || row.id.startsWith(`${eventId}:`)) return true;
  if (row.kind === "tool") {
    return row.step.id === eventId || row.step.result?.id === eventId;
  }
  if (row.kind === "activity_group") {
    if (row.tools.some((t) => t.id === eventId || t.result?.id === eventId)) return true;
    return row.entries.some(
      (entry) =>
        entry.id === eventId ||
        entry.id.startsWith(`${eventId}:`) ||
        (entry.kind === "tool" && (entry.step.id === eventId || entry.step.result?.id === eventId)),
    );
  }
  return false;
}

export function matchChatSlot(index: ThreadIndex, id: string | undefined) {
  if (!id) return -1;
  return index.slots.findIndex(slot => {
    const segment = index.segments[slot.segment]!;
    const row = segment.kind === "receipt" ? segment.row : segment.kind === "rows" ? segment.rows[slot.offset] : undefined;
    return row != null && chatRowContainsEventId(row, id);
  });
}

export type ThreadIndex = ReturnType<typeof indexThread>;

/** The same row segment key survives at both window edges. Do not split the
 * final visible bubble from its turn_end marker or invent a live tail. */
export function paintWindow(index: ThreadIndex, start: number, size: number, heights?: ChatSlotHeightCache) {
  const { segments, slots } = index;
  const count = slots.length;
  const first = Math.min(Math.max(0, count - size), Math.max(0, start));
  const end = Math.min(count, first + size);
  const low = slots[first], high = slots[end];
  const tail = end >= count;
  const parts: ThreadSegment[] = [];
  if (low && (first || !tail)) {
    const limit = high ? high.segment + (high.offset ? 1 : 0) : segments.length;
    for (let i = first ? low.segment : 0; i < limit; i++) {
      const part = segments[i]!;
      if (part.kind !== "rows") parts.push(part);
      else {
        const left = first && i === low.segment ? low.offset : 0;
        const right = i === high?.segment ? high.offset : part.rows.length;
        parts.push(left || right !== part.rows.length ? { ...part, rows: part.rows.slice(left, right) } : part);
      }
    }
  }
  let preceding: string | null = null;
  for (let i = first - 1; i >= 0; i--) {
    const turn = slots[i]!.turn;
    if (turn) { preceding = turn; break; }
  }
  let beforePx = 0;
  let afterPx = 0;
  if (heights && heights.measuredCount > 0) {
    const offsets = buildSlotOffsets(slots, heights);
    beforePx = first ? Math.max(0, offsets[first]! - CHAT_WINDOW_GAP_PX) : 0;
    afterPx = tail ? 0 : Math.max(0, offsets[count]! - offsets[end]! - CHAT_WINDOW_GAP_PX);
  } else {
    beforePx = first ? first * CHAT_WINDOW_DEFAULT_STRIDE_PX - CHAT_WINDOW_GAP_PX : 0;
    afterPx = tail ? 0 : (count - end) * CHAT_WINDOW_DEFAULT_STRIDE_PX - CHAT_WINDOW_GAP_PX;
  }
  return {
    segments: (!first && tail) ? segments : parts,
    first, end, preceding, tail,
    before: beforePx,
    after: afterPx,
  };
}

/** The chat tail stays in the measured CSS band. For larger screens use at
 * least a full viewport of overscan before and after the viewport. */
export function chatPageSize(viewport: number): number {
  return Math.max(CHAT_MEASURED_TAIL_ROWS, Math.ceil(viewport / CHAT_WINDOW_DEFAULT_STRIDE_PX) * 3);
}

/** Computes a dynamically grown window size when compact rows leave mounted height < 2.5 * vh. */
export function computeDynamicChatWindowSize(
  currentSize: number,
  mountedCount: number,
  totalSlots: number,
  mountedHeightPx: number,
  viewportHeightPx: number,
): number {
  if (
    viewportHeightPx <= 0 ||
    mountedHeightPx <= 0 ||
    mountedCount <= 0 ||
    currentSize >= totalSlots ||
    mountedHeightPx >= viewportHeightPx * CHAT_WINDOW_MIN_HEIGHT_MULTIPLIER
  ) {
    return currentSize;
  }
  const avgStride = Math.max(MIN_MEASURED_STRIDE_PX, (mountedHeightPx + CHAT_WINDOW_GAP_PX) / mountedCount);
  const needed = Math.ceil((viewportHeightPx * CHAT_WINDOW_TARGET_HEIGHT_MULTIPLIER) / avgStride);
  const cap = Math.min(totalSlots, CHAT_WINDOW_MAX_DYNAMIC_ROWS);
  return Math.max(currentSize, Math.min(cap, needed));
}

export function centerChatPage(target: number, count: number, size: number) {
  return Math.max(0, Math.min(count - size, target - Math.floor(size / 2)));
}

export function extendForSelection(
  index: ThreadIndex,
  location: number,
  size: number,
  held?: { first: string; last: string },
  heights?: ChatSlotHeightCache,
) {
  if (!held) return paintWindow(index, location, size, heights);
  const start = Math.min(Math.max(0, index.slots.length - size), Math.max(0, location));
  const low = index.slots.findIndex(slot => slot.key === held.first);
  const high = index.slots.findIndex(slot => slot.key === held.last);
  if (low < 0 || high < low) return paintWindow(index, location, size, heights);
  const first = Math.min(start, low);
  return paintWindow(index, first, Math.max(start + size, high + 1) - first, heights);
}

/** True when either virtual spacer currently intrudes into the visible scroll viewport. */
export function isSpacerIntersectingViewport(
  viewport: Pick<DOMRect, "top" | "bottom">,
  before?: Pick<DOMRect, "bottom"> | null,
  after?: Pick<DOMRect, "top"> | null,
): boolean {
  return Boolean(
    (before != null && before.bottom > viewport.top) ||
    (after != null && after.top < viewport.bottom),
  );
}

export interface LocateChatPageOptions {
  heights?: ChatSlotHeightCache;
  mountedHeight?: number;
}

export function locateChatPage(
  current: Pick<ReturnType<typeof paintWindow>, "first" | "end"> &
    Partial<Pick<ReturnType<typeof paintWindow>, "before" | "after">>,
  index: ThreadIndex,
  size: number,
  viewport: DOMRect,
  before?: DOMRect,
  after?: DOMRect,
  options?: LocateChatPageOptions,
) {
  const { first, end } = current;
  const count = index.slots.length;
  const height = Math.max(1, viewport.height);
  const cache = options?.heights;
  const offsets = buildSlotOffsets(index.slots, cache);
  const hasBefore = Boolean(before && first > 0);
  const hasAfter = Boolean(after && end < count);
  if (!hasBefore && !hasAfter) return first;

  const midpoint = viewport.top + height / 2;

  // Deep scrollbar drag / fling into a blank spacer maps directly to the proportional slot.
  if (hasBefore && before!.bottom >= midpoint) {
    const renderedBefore =
      current.before && current.before > 0
        ? current.before
        : before!.height > 0
          ? before!.height
          : offsets[first]!;
    const beforeTop = before!.bottom - renderedBefore;
    const fraction = renderedBefore > 0 ? Math.max(0, Math.min(1, (midpoint - beforeTop) / renderedBefore)) : 0;
    const target = findSlotAtOffset(offsets, fraction * offsets[first]!, 0, first - 1);
    return centerChatPage(target, count, size);
  }
  if (hasAfter && after!.top <= midpoint) {
    const remaining = offsets[count]! - offsets[end]!;
    const renderedAfter =
      current.after && current.after > 0
        ? current.after
        : after!.height > 0
          ? after!.height
          : remaining;
    const fraction = renderedAfter > 0 ? Math.max(0, Math.min(1, (midpoint - after!.top) / renderedAfter)) : 1;
    const target = findSlotAtOffset(offsets, offsets[end]! + fraction * remaining, end, count - 1);
    return centerChatPage(target, count, size);
  }

  const mountedHeight =
    hasBefore && hasAfter && Number.isFinite(before!.bottom) && Number.isFinite(after!.top)
      ? Math.max(0, after!.top - before!.bottom)
      : options?.mountedHeight && options.mountedHeight > 0
        ? options.mountedHeight
        : Math.max(0, offsets[end]! - offsets[first]! - (end > first ? CHAT_WINDOW_GAP_PX : 0));

  const topBuffer = hasBefore ? viewport.top - before!.bottom : Infinity;
  const botBuffer = hasAfter ? after!.top - viewport.bottom : Infinity;
  const avgStride = estimateSlotStride(cache);
  const slack = Math.max(0, mountedHeight - height);
  const baseTrigger = Math.min(height * 0.5, (size * avgStride) / 4);
  const triggerMargin = Math.max(1, slack > 0 ? Math.min(baseTrigger, slack * SLACK_TRIGGER_RATIO) : baseTrigger);
  const releaseMargin = Math.max(triggerMargin + HYSTERESIS_MIN_DEADBAND_PX, triggerMargin * HYSTERESIS_RELEASE_RATIO);

  const beforeIntruding = hasBefore && before!.bottom > viewport.top;
  const afterIntruding = hasAfter && after!.top < viewport.bottom;
  const above = hasBefore && (beforeIntruding || topBuffer < triggerMargin);
  const below = hasAfter && (afterIntruding || botBuffer < triggerMargin);
  if (!above && !below) return first;

  let dir: "up" | "down";
  if (above && below) {
    if (beforeIntruding && !afterIntruding) dir = "up";
    else if (afterIntruding && !beforeIntruding) dir = "down";
    else return first;
  } else {
    dir = above ? "up" : "down";
  }

  const windowLen = Math.max(size, end - first);
  const baseStepCap = Math.max(1, Math.floor(size / 3));
  const stepCap = (dir === "up" ? beforeIntruding : afterIntruding)
    ? Math.max(baseStepCap, Math.floor(size / 2))
    : baseStepCap;

  if (dir === "up") {
    const startBotBuffer = hasAfter ? botBuffer : Math.max(0, mountedHeight - height - topBuffer);
    let bestFirst = first;
    const limit = Math.min(stepCap, first);
    for (let step = 1; step <= limit; step++) {
      const candFirst = first - step;
      const candEnd = Math.min(count, candFirst + windowLen);
      const predTop = topBuffer + (offsets[first]! - offsets[candFirst]!);
      const predBot = startBotBuffer - (offsets[end]! - offsets[candEnd]!);
      // Asymmetric hysteresis veto: never shift UP into a state that immediately triggers DOWN.
      if (!beforeIntruding && predBot < triggerMargin) break;
      bestFirst = candFirst;
      if (predTop >= predBot) break;
      if (!beforeIntruding && predTop >= triggerMargin && predBot <= releaseMargin) break;
    }
    return bestFirst;
  }

  const startTopBuffer = hasBefore ? topBuffer : Math.max(0, mountedHeight - height - botBuffer);
  const maxDown = Math.max(0, count - size - first);
  let bestFirst = first;
  const limit = Math.min(stepCap, maxDown);
  for (let step = 1; step <= limit; step++) {
    const candFirst = first + step;
    const candEnd = Math.min(count, candFirst + windowLen);
    const predTop = startTopBuffer - (offsets[candFirst]! - offsets[first]!);
    const predBot = botBuffer + (offsets[candEnd]! - offsets[end]!);
    // Asymmetric hysteresis veto: never shift DOWN into a state that immediately triggers UP.
    if (!afterIntruding && predTop < triggerMargin) break;
    bestFirst = candFirst;
    if (predBot >= predTop) break;
    if (!afterIntruding && predBot >= triggerMargin && predTop <= releaseMargin) break;
  }
  return bestFirst;
}
