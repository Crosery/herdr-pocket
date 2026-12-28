import type { ChatRow } from "./chatFold";

export const MIN_TURNS_FOR_RAIL = 2;

/** Rows in the timeline form one vertical flow. Ask for all mounted anchors
 * once; a selector per turn rescans the same descendants (quadratic at tail). */
export function activeTurnAt(
  anchors: ArrayLike<Pick<HTMLElement, "dataset" | "getBoundingClientRect">>,
  y: number,
  preceding: string | null,
): string | null {
  let lo = 0, hi = anchors.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (anchors[mid]!.getBoundingClientRect().top <= y) lo = mid + 1;
    else hi = mid;
  }
  return anchors[lo - 1]?.dataset.turnRowId ?? preceding;
}

/** Keep one viewport of ticks on either side, including keyboard neighbours.
 * Initial layout is measured from an actual tick, not a copy of its CSS. */
export function tickRange(total: number, step: number, height: number, top: number) {
  const page = step && height ? Math.ceil(height / step) : MIN_TURNS_FOR_RAIL;
  const index = step ? Math.floor(top / step) : 0;
  const start = Math.max(0, Math.min(index - page, total - page * 3));
  return { start, end: Math.min(total, start + page * 3) };
}

export function hasMultipleTurns(rows: readonly ChatRow[]): boolean {
  let count = 0;
  for (const row of rows) {
    if ((row.kind === "user" || row.kind === "peer") && ++count >= MIN_TURNS_FOR_RAIL) return true;
  }
  return false;
}
