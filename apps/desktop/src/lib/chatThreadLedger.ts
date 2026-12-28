import type { ConvEvent } from "@herdr-pocket/protocol";
import { areConvEventListsEquivalent, mergeConvEvents, KEEP_EVENTS, type ChatRow } from "./chatFold";
import type { CapturedCommandEntry, OutgoingSend } from "./chatQueue";
import { interleaveOptimisticSends, type ReconcileOutgoingResult } from "./chatQueueLogic";

export interface ChatThread {
  sessionKey: string | null;
  events: ConvEvent[];
  /** Cache-only rows are provisional until confirmed over either live or page. */
  provisional?: ReadonlySet<string>;
}

export function seedChatThread(sessionKey: string | null, events: ConvEvent[] = []): ChatThread {
  return events.length ? { sessionKey, events, provisional: new Set(events.map(e => e.id)) } : { sessionKey, events };
}

/**
 * Only for batches which passed owner + epoch validation, NOT session_replace:
 * clear, truncate, rewind and reset always start a fresh ledger, even on key reuse.
 * A late first page may evict unconfirmed cache entries, never an observed event.
 */
export function advanceChatThread(
  prev: ChatThread,
  sessionKey: string | null,
  incoming: ConvEvent[],
  mode: "merge" | "page" | "older" = "merge",
): ChatThread {
  const same = prev.sessionKey === sessionKey;
  let base = same ? prev.events : [];
  let provisional = same ? prev.provisional : undefined;
  if (provisional?.size) {
    if (mode === "page") {
      base = base.filter(e => !provisional!.has(e.id));
      provisional = undefined;
    } else if (incoming.some(e => provisional!.has(e.id))) {
      const unconfirmed = new Set(provisional);
      for (const e of incoming) unconfirmed.delete(e.id);
      provisional = unconfirmed.size ? unconfirmed : undefined;
    }
  }
  const events = mergeConvEvents(base, incoming, mode === "older"
    ? { maxEvents: Math.max(KEEP_EVENTS, base.length + incoming.length) } : undefined);
  if (same && provisional === prev.provisional && (events === prev.events || areConvEventListsEquivalent(prev.events, events))) {
    return prev;
  }
  return provisional ? { sessionKey, events, provisional } : { sessionKey, events };
}

type Receipt = Extract<ChatRow, { kind: "user" }>;
export type ThreadSegment =
  | { kind: "rows"; id: string; rows: ChatRow[] }
  | { kind: "receipt"; sendKey: string; row: Receipt }
  | { kind: "outgoing"; send: OutgoingSend }
  | { kind: "captured"; cap: CapturedCommandEntry };

export interface SendKeys {
  scope: string;
  byRow: ReadonlyMap<string, string>;
}

export function advanceSendKeys(
  committed: SendKeys | null,
  scope: string,
  rows: ChatRow[],
  matches?: ReadonlyMap<string, number>,
): SendKeys {
  // Bound identity retention by the actual loaded window. No text matching here:
  // the reconciler owns duplicate attribution and multi-send coalescing.
  const same = committed?.scope === scope ? committed : null;
  if (!matches?.size && !same?.byRow.size) return same ?? { scope, byRow: new Map() };
  const byRow = new Map<string, string>();
  const used = new Set<string>();
  if (same?.byRow.size) {
    for (const row of rows) {
      const key = row.kind === "user" && same.byRow.get(row.id);
      if (key) { byRow.set(row.id, key); used.add(key); }
    }
  }
  if (matches) for (const [sendKey, index] of matches) {
    const row = rows[index];
    if (row?.kind !== "user" || byRow.has(row.id) || used.has(sendKey)) continue;
    byRow.set(row.id, sendKey);
    used.add(sendKey);
  }
  return { scope, byRow };
}

export function segmentThread(
  rows: ChatRow[],
  { unmatched, claimedRowIds }: Pick<ReconcileOutgoingResult<OutgoingSend>, "unmatched" | "claimedRowIds">,
  captures: CapturedCommandEntry[],
  clockOffset: number | undefined,
  keys: SendKeys,
): ThreadSegment[] {
  const head = "seg-" + keys.scope;
  if (!unmatched.length && !captures.length && !keys.byRow.size) {
    return rows.length ? [{ kind: "rows", id: head, rows }] : [];
  }
  const ordered = interleaveOptimisticSends(rows, unmatched, claimedRowIds, clockOffset);
  const sorted = captures.length > 1 ? [...captures].sort((a, b) => a.ts - b.ts) : captures;
  const segments: ThreadSegment[] = [];
  let c = 0;
  let run: ChatRow[] | null = null;
  let id = head;
  function pushCap() {
    const cap = sorted[c++]!;
    segments.push({ kind: "captured", cap });
    id = head + ":cap:" + cap.id;
    run = null;
  }
  for (const item of ordered) {
    const ts = item.kind === "outgoing" ? item.send.ts : item.row.kind === "activity_group" ? item.row.endTs : item.row.ts;
    while (c < sorted.length && (ts === 0 || sorted[c]!.ts <= ts)) pushCap();
    if (item.kind === "outgoing") {
      segments.push(item);
      id = head + ":out:" + item.send.id;
      run = null;
      continue;
    }
    const { row } = item;
    const sendKey = keys.byRow.get(row.id);
    if (sendKey && row.kind === "user") {
      segments.push({ kind: "receipt", sendKey, row });
      id = head + ":out:" + sendKey;
      run = null;
    } else {
      if (!run) {
        run = [];
        segments.push({ kind: "rows", id, rows: run });
      }
      run.push(row);
    }
  }
  while (c < sorted.length) pushCap();
  return segments;
}
