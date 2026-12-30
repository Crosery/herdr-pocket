/**
 * Pure mobile chat-fold event equality, finality-preserving advancement, and dual-ID
 * assistant coalescing helpers. User-visible message tool promotion delegates directly
 * to `@herdr-pocket/protocol`'s `resolveUserVisibleToolPromotions` single source of truth.
 */
import {
  FINAL_ASSISTANT_DUP_WINDOW_MS,
  canCoalesceFinalDuplicateAssistant,
  compareConvEvents,
  normalizeAssistantDedupText,
  resolveUserVisibleToolPromotions,
  type ConvEvent,
  type PromotedToolMessageMeta,
  type UserVisibleToolPromotionPlan,
} from "@herdr-pocket/protocol";

export {
  FINAL_ASSISTANT_DUP_WINDOW_MS,
  canCoalesceFinalDuplicateAssistant,
  normalizeAssistantDedupText,
  resolveUserVisibleToolPromotions,
  type PromotedToolMessageMeta,
  type UserVisibleToolPromotionPlan,
};

export const KEEP_EVENTS = 4000;

const MAX_JSON_COMPARE_DEPTH = 4;
const droppedHeadWatermarkByLive = new WeakMap<ConvEvent[], ConvEvent>();

function recordDroppedHeadWatermark(target: ConvEvent[], prev: ConvEvent[], newlyDropped?: ConvEvent): void {
  const prevWatermark = droppedHeadWatermarkByLive.get(prev);
  let next = prevWatermark;
  if (newlyDropped && (!next || compareConvEventsSafe(newlyDropped, next) > 0)) {
    next = newlyDropped;
  }
  if (next) droppedHeadWatermarkByLive.set(target, next);
}

/**
 * Returns the newest dropped head event if `mergeEvents` had to evict old head entries
 * from `live` to stay within `KEEP_EVENTS`, so `combineOlderAndLiveEvents` never stitches
 * a disconnected historical `older` page across a missing middle gap.
 */
export function getTrimmedLiveDroppedWatermark(live: readonly ConvEvent[]): ConvEvent | undefined {
  return droppedHeadWatermarkByLive.get(live as ConvEvent[]);
}

export function compareConvEventsSafe(a: ConvEvent, b: ConvEvent): number {
  const aPos = a.pos as unknown;
  const bPos = b.pos as unknown;
  if ((aPos !== undefined && typeof aPos !== "string") || (bPos !== undefined && typeof bPos !== "string")) {
    const na = aPos !== undefined && typeof aPos !== "string" ? ({ ...a, pos: String(aPos) } as ConvEvent) : a;
    const nb = bPos !== undefined && typeof bPos !== "string" ? ({ ...b, pos: String(bPos) } as ConvEvent) : b;
    return compareConvEvents(na, nb);
  }
  return compareConvEvents(a, b);
}

export function sameJsonValueQuick(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  if (depth > MAX_JSON_COMPARE_DEPTH || a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameJsonValueQuick(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const keysA = Object.keys(oa);
  const keysB = Object.keys(ob);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    if (!Object.hasOwn(ob, k) || !sameJsonValueQuick(oa[k], ob[k], depth + 1)) return false;
  }
  return true;
}

/**
 * Fast structural equality across all `ConvEvent` fields, including `is_error`,
 * `session`, `model`, `injected`, `synthetic`, `reason`, and `peer?.id`.
 */
export function sameConvEventQuick(a: ConvEvent, b: ConvEvent): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.session !== b.session ||
    a.kind !== b.kind ||
    a.ts !== b.ts ||
    a.pos !== b.pos ||
    a.partial !== b.partial ||
    a.truncated !== b.truncated
  ) {
    return false;
  }
  if ("ok" in a && "ok" in b && a.ok !== b.ok) return false;
  switch (a.kind) {
    case "user_message":
      return b.kind === "user_message" && a.text === b.text && a.injected === b.injected && a.synthetic === b.synthetic;
    case "assistant_message":
      return b.kind === "assistant_message" && a.text === b.text && a.model === b.model;
    case "reasoning":
      return b.kind === "reasoning" && a.text === b.text;
    case "system":
      return b.kind === "system" && a.subtype === b.subtype && a.peer?.id === b.peer?.id && a.text === b.text && a.summary === b.summary;
    case "tool_call":
      return b.kind === "tool_call" && a.name === b.name && a.call_id === b.call_id && sameJsonValueQuick(a.input, b.input);
    case "tool_result":
      return (
        b.kind === "tool_result" &&
        a.call_id === b.call_id &&
        a.name === b.name &&
        a.is_error === b.is_error &&
        a.output === b.output
      );
    case "turn_end":
      return b.kind === "turn_end" && a.reason === b.reason;
    case "usage":
      return b.kind === "usage" && a.input === b.input && a.output === b.output && a.cost_usd === b.cost_usd && a.model === b.model;
    default:
      return true;
  }
}

/**
 * Monotonic finality gate matching Desktop `advancesEvent`:
 * a final event replaces provisional text, while a late partial can never overwrite a
 * finalized event or shorten a known prefix even if replayed with a newer sequence.
 */
export function advancesConvEvent(old: ConvEvent, next: ConvEvent): boolean {
  if (sameConvEventQuick(old, next)) return false;
  if (old.kind !== next.kind || old.session !== next.session) return true;
  if (old.partial === true && !next.partial) return true;
  if (old.partial === false && next.partial === true) return false;
  if ("text" in old && "text" in next && typeof old.text === "string" && typeof next.text === "string") {
    if (
      old.text.length > next.text.length &&
      old.text.startsWith(next.text) &&
      (next.partial || next.truncated || next.ts <= old.ts)
    ) {
      return false;
    }
    if (next.text.length > old.text.length && next.text.startsWith(old.text)) {
      return true;
    }
  }
  return compareConvEventsSafe(next, old) >= 0;
}

function sameOrderKey(a: ConvEvent, b: ConvEvent): boolean {
  if (a.pos !== b.pos || a.kind !== b.kind) return false;
  if (!a.pos && a.ts !== b.ts) return false;
  return true;
}

/**
 * Union by id (advancing copy wins, never regressing finalized events to stale partials), in
 * conversation order. Fast-paths streaming tail updates and chronological appends (<= 16 incoming
 * events) in O(1)/O(tail) without allocating a Map or running O(N log N) sort.
 */
export function mergeEvents(old: ConvEvent[], add: ConvEvent[]): ConvEvent[] {
  if (add.length === 0) return old;
  if (old.length === 0) {
    if (add.length === 1) return [add[0]!];
    const byId = new Map<string, ConvEvent>();
    for (const e of add) {
      const prev = byId.get(e.id);
      if (!prev || advancesConvEvent(prev, e)) byId.set(e.id, e);
    }
    const sorted = [...byId.values()].sort(compareConvEventsSafe);
    if (sorted.length > KEEP_EVENTS) {
      const cut = sorted.length - KEEP_EVENTS;
      const out = sorted.slice(cut);
      recordDroppedHeadWatermark(out, old, sorted[cut - 1]!);
      return out;
    }
    return sorted;
  }

  if (add.length <= 16) {
    let cur = old;
    let cloned = false;
    let fastOk = true;
    for (let i = 0; i < add.length; i += 1) {
      const e = add[i]!;
      const len = cur.length;
      const tailStart = len > 32 ? len - 32 : 0;
      let hitIdx = -1;
      for (let j = len - 1; j >= tailStart; j -= 1) {
        if (cur[j]!.id === e.id) {
          hitIdx = j;
          break;
        }
      }
      if (hitIdx >= 0) {
        const prevItem = cur[hitIdx]!;
        if (!advancesConvEvent(prevItem, e)) continue;
        if (!sameOrderKey(prevItem, e)) {
          fastOk = false;
          break;
        }
        if (!cloned) {
          cur = cur.slice();
          cloned = true;
        }
        cur[hitIdx] = e;
        continue;
      }
      if (compareConvEventsSafe(cur[len - 1]!, e) < 0) {
        // Ensure e.id does not also exist earlier in `cur` before tailStart (zero-alloc scan).
        let earlierCollision = false;
        for (let k = 0; k < tailStart; k += 1) {
          if (cur[k]!.id === e.id) {
            earlierCollision = true;
            break;
          }
        }
        if (earlierCollision) {
          fastOk = false;
          break;
        }
        if (!cloned) {
          cur = cur.slice();
          cloned = true;
        }
        cur.push(e);
        continue;
      }
      fastOk = false;
      break;
    }
    if (fastOk) {
      if (!cloned) return old;
      if (cur.length > KEEP_EVENTS) {
        const cut = cur.length - KEEP_EVENTS;
        const out = cur.slice(cut);
        recordDroppedHeadWatermark(out, old, cur[cut - 1]!);
        return out;
      }
      recordDroppedHeadWatermark(cur, old);
      return cur;
    }
  }

  const byId = new Map<string, ConvEvent>();
  for (let i = 0; i < old.length; i += 1) {
    const item = old[i]!;
    byId.set(item.id, item);
  }
  let changed = false;
  for (let i = 0; i < add.length; i += 1) {
    const e = add[i]!;
    const prev = byId.get(e.id);
    if (prev && !advancesConvEvent(prev, e)) continue;
    byId.set(e.id, e);
    changed = true;
  }
  if (!changed) return old;
  const sorted = [...byId.values()].sort(compareConvEventsSafe);
  if (sorted.length > KEEP_EVENTS) {
    const cut = sorted.length - KEEP_EVENTS;
    const out = sorted.slice(cut);
    recordDroppedHeadWatermark(out, old, sorted[cut - 1]!);
    return out;
  }
  recordDroppedHeadWatermark(sorted, old);
  return sorted;
}
