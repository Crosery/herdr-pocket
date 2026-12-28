import type { ChatRow } from "./chatFold";
import type { ThreadSegment } from "./chatThreadLedger";
import { CHAT_MEASURED_TAIL_ROWS } from "./chatLayoutTelemetry";

// Matches chat-tools.css .bubble-row's intrinsic height and .t3-chat-column gap.
// Estimates only stand in for unmounted rows. The paint window uses real boxes.
const STRIDE = 44 + 10;
const GAP = 10;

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
export function paintWindow(index: ThreadIndex, start: number, size: number) {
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
  return {
    segments: (!first && tail) ? segments : parts,
    first, end, preceding, tail,
    before: first ? first * STRIDE - GAP : 0,
    after: tail ? 0 : (count - end) * STRIDE - GAP,
  };
}

/** The chat tail stays in the measured CSS band. For larger screens use at
 * least a full viewport of overscan before and after the viewport. */
export function chatPageSize(viewport: number): number {
  return Math.max(CHAT_MEASURED_TAIL_ROWS, Math.ceil(viewport / STRIDE) * 3);
}

export function centerChatPage(target: number, count: number, size: number) {
  return Math.max(0, Math.min(count - size, target - Math.floor(size / 2)));
}

export function extendForSelection(
  index: ThreadIndex, location: number, size: number, held?: { first: string; last: string },
) {
  if (!held) return paintWindow(index, location, size);
  const start = Math.min(Math.max(0, index.slots.length - size), Math.max(0, location));
  const low = index.slots.findIndex(slot => slot.key === held.first);
  const high = index.slots.findIndex(slot => slot.key === held.last);
  if (low < 0 || high < low) return paintWindow(index, location, size);
  const first = Math.min(start, low);
  return paintWindow(index, first, Math.max(start + size, high + 1) - first);
}

export function locateChatPage(
  current: Pick<ReturnType<typeof paintWindow>, "first" | "end">,
  index: ThreadIndex,
  size: number,
  viewport: DOMRect,
  before?: DOMRect,
  after?: DOMRect,
) {
  const { first, end } = current;
  const height = viewport.height;
  const overscan = Math.min(height, size * STRIDE / 3);
  const above = before && viewport.top - before.bottom < overscan;
  const below = after && after.top - viewport.bottom < overscan;
  if (!above && !below) return first;
  // Shift by one third for ordinary scroll so the reading anchor survives.
  // Dragging the scrollbar deep into a spacer instead maps directly to its row.
  const midpoint = viewport.top + height / 2;
  if (above && before.bottom >= midpoint) {
    const target = first - 1 - Math.floor((before.bottom - midpoint) / STRIDE);
    return centerChatPage(target, index.slots.length, size);
  }
  if (below && after.top <= midpoint) {
    const target = end + Math.floor((midpoint - after.top) / STRIDE);
    return centerChatPage(target, index.slots.length, size);
  }
  if (above && below) return first;
  const step = Math.max(1, Math.floor(size / 3));
  return Math.max(0, Math.min(index.slots.length - size, above ? first - step : end - size + step));
}
