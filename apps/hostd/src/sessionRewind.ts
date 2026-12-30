import type { ConvEvent } from "@herdr-pocket/protocol";

export interface SessionPageSnapshot {
  ids: string[];
  /** Non-system event IDs in chronological order (immune to local-command coalescing ID shifts). */
  stableIds: string[];
  tailTs: number;
  tailPos?: string;
  more: boolean;
}

export type SessionPageRewindVerdict = "none" | "clear" | "rewind" | "empty_filtered";

const COMPOSITE_POS_RE = /^(\d+)(.*)$/;
const COMPOSITE_SUFFIX_NUM_RE = /^([:#][^0-9]*)(\d+)$/;

/** Compares two opaque Uniflo `pos` cursors (decimal byte offsets or composite `N:c0` / `N#1`) monotonically. */
export function compareSessionPos(a: string, b: string): number {
  if (a === b) return 0;
  const ma = COMPOSITE_POS_RE.exec(a);
  const mb = COMPOSITE_POS_RE.exec(b);
  if (ma && mb) {
    const ba = BigInt(ma[1]!);
    const bb = BigInt(mb[1]!);
    if (ba !== bb) return ba < bb ? -1 : 1;
    const sa = ma[2] ?? "";
    const sb = mb[2] ?? "";
    if (sa === sb) return 0;
    const na = COMPOSITE_SUFFIX_NUM_RE.exec(sa);
    const nb = COMPOSITE_SUFFIX_NUM_RE.exec(sb);
    if (na && nb && na[1] === nb[1]) {
      const nsa = BigInt(na[2]!);
      const nsb = BigInt(nb[2]!);
      if (nsa !== nsb) return nsa < nsb ? -1 : 1;
    }
    return sa < sb ? -1 : 1;
  }
  return a < b ? -1 : 1;
}

function lastPosOf(events: readonly ConvEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const raw = events[i]?.pos;
    if (typeof raw === "string" && raw.trim()) return raw.trim();
  }
  return undefined;
}

export function buildSessionPageSnapshot(events: readonly ConvEvent[], more: boolean): SessionPageSnapshot {
  const ids: string[] = [];
  const stableIds: string[] = [];
  for (const e of events) {
    ids.push(e.id);
    if (e.kind !== "system") stableIds.push(e.id);
  }
  return {
    ids,
    stableIds,
    tailTs: events.length > 0 ? (events[events.length - 1]!.ts ?? 0) : 0,
    tailPos: lastPosOf(events),
    more,
  };
}

/**
 * Distinguishes genuine in-place transcript truncation/rewind from normal forward sliding-window
 * advancement in `UnifloAdapter.events(key, limit)`.
 *
 * Critical invariant: `UnifloAdapter.events(key, 40)` asks Uniflo for 40 RAW events and then strips
 * `usage` (~20-30% of every step) + boilerplate `system` events. Therefore `cur.events.length` is
 * routinely 25..39 even when `cur.more === true`! We MUST check `cur.more` (NEVER `length < 40`)
 * before treating disappeared leading IDs as a rewind, and compare monotonic `pos` (not `<=` on
 * same-second `ts`) when a burst advances past the entire 40-event window.
 */
export function detectSessionPageRewind(
  prev: SessionPageSnapshot,
  cur: { events: readonly ConvEvent[]; more: boolean },
): SessionPageRewindVerdict {
  if (prev.ids.length === 0) return "none";

  if (cur.events.length === 0) {
    // If `more === true`, all raw tail events in this 40-event window were filtered (`usage`/noise);
    // the transcript was NOT cleared.
    return cur.more ? "empty_filtered" : "clear";
  }

  const curIds = new Set<string>();
  for (const e of cur.events) curIds.add(e.id);

  if (!cur.more) {
    // Uniflo returned the entire transcript from byte 0: any previously seen event ID missing now
    // (after accounting for system command coalescing) means the transcript shrank/rewound in place.
    const checkIds = prev.stableIds.length > 0 ? prev.stableIds : prev.ids;
    if (checkIds.some((prevId) => !curIds.has(prevId))) {
      return "rewind";
    }
    return "none";
  }

  // `cur.more === true`: `cur.events` is a sliding tail window; older events before `firstStillIdx`
  // naturally slide out the front as new steps append.
  const checkIds = prev.stableIds.length > 0 ? prev.stableIds : prev.ids;
  const firstStillIdx = checkIds.findIndex((prevId) => curIds.has(prevId));
  if (firstStillIdx >= 0) {
    for (let j = firstStillIdx + 1; j < checkIds.length; j += 1) {
      if (!curIds.has(checkIds[j]!)) {
        return "rewind";
      }
    }
    return "none";
  }

  // Zero overlap between the previous window and the current window: either a >=40-event burst
  // fast-forwarded past the entire old window, or a >=40-event rewind moved backward.
  const curTailPos = lastPosOf(cur.events);
  if (curTailPos !== undefined && prev.tailPos !== undefined) {
    return compareSessionPos(curTailPos, prev.tailPos) < 0 ? "rewind" : "none";
  }
  const curTailTs = cur.events[cur.events.length - 1]?.ts ?? 0;
  if (curTailTs > 0 && prev.tailTs > 0 && curTailTs < prev.tailTs) {
    return "rewind";
  }
  return "none";
}
