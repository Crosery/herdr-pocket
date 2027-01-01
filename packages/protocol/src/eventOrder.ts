import type { PeerAgentRef } from "./agentIdentity.ts";

export interface PeerDelivery {
  id: string;
  sender: PeerAgentRef;
  alias?: string;
  requiresReply?: boolean;
  /** True when this card represents an automatic `peer_reply` receipt rather than an initial dispatch. */
  isReply?: boolean;
  /** Optional channel badge (e.g. "HRP 协作回复", "Uniflo 协作"). */
  channelLabel?: string;
}

// ---------------------------------------------------------------------------
// Conversation events (Uniflo schema v1 body, trimmed for the wire)
// ---------------------------------------------------------------------------

export type EventBody =
  /** `injected`: harness-added blocks stripped from the text, shown folded. */
  | { kind: "user_message"; text: string; synthetic?: boolean; injected?: string; attachments?: readonly string[] }
  | { kind: "assistant_message"; text: string; model?: string }
  | { kind: "reasoning"; text: string }
  | { kind: "tool_call"; call_id: string; name: string; input: unknown }
  | { kind: "tool_result"; call_id: string; name?: string; output: string; is_error: boolean }
  | { kind: "turn_start" }
  | { kind: "turn_end"; reason?: string }
  | { kind: "usage"; input?: number; output?: number; cost_usd?: number; model?: string }
  /** Injected by the harness, not said by anyone. `summary` is the folded one-liner. */
  | { kind: "system"; subtype?: string; text: string; summary?: string; peer?: PeerDelivery };

export type ConvEvent = EventBody & {
  id: string;
  session: string;
  ts: number;
  pos?: string;
  partial?: boolean;
  truncated?: boolean;
};

// ---------------------------------------------------------------------------
// Conversation Event Ordering & Model-Switch Parsing
// ---------------------------------------------------------------------------

const CONV_KIND_RANK: Record<string, number> = Object.assign(Object.create(null) as Record<string, number>, {
  turn_start: 0,
  user_message: 1,
  system: 2,
  reasoning: 3,
  assistant_message: 4,
  tool_call: 5,
  tool_result: 6,
  usage: 7,
  turn_end: 8,
});

function isDecimalOrScientificSuffix(pos: string, i: number, len: number): boolean {
  if (i >= len) return false;
  const c = pos.charCodeAt(i);
  if (c === 46 /* '.' */) {
    return i + 1 < len && pos.charCodeAt(i + 1) >= 48 && pos.charCodeAt(i + 1) <= 57;
  }
  if (c === 101 /* 'e' */ || c === 69 /* 'E' */) {
    let j = i + 1;
    if (j < len && (pos.charCodeAt(j) === 43 /* '+' */ || pos.charCodeAt(j) === 45 /* '-' */)) {
      j += 1;
    }
    return j < len && pos.charCodeAt(j) >= 48 && pos.charCodeAt(j) <= 57;
  }
  return false;
}

function parseConvPosSlow(pos?: string | number | bigint): number | bigint | null {
  if (typeof pos === "string") {
    const len = pos.length;
    if (len === 0) return null;
    let i = 0;
    while (i < len) {
      const c = pos.charCodeAt(i);
      if (c === 32 || (c >= 9 && c <= 13)) {
        i += 1;
        continue;
      }
      if (c > 127 && /\s/.test(pos[i]!)) {
        i += 1;
        continue;
      }
      break;
    }
    if (i >= len) return null;
    const first = pos.charCodeAt(i);
    if (first < 48 || first > 57) return null;
    const digitStart = i;
    i += 1;
    while (i < len) {
      const code = pos.charCodeAt(i);
      if (code < 48 || code > 57) break;
      i += 1;
    }
    if (isDecimalOrScientificSuffix(pos, i, len)) return null;
    let sigStart = digitStart;
    while (sigStart < i - 1 && pos.charCodeAt(sigStart) === 48) sigStart += 1;
    if (i - sigStart <= 15) {
      let n = 0;
      for (let k = sigStart; k < i; k += 1) n = n * 10 + (pos.charCodeAt(k) - 48);
      return n;
    }
    return BigInt(pos.slice(sigStart, i));
  }
  if (typeof pos === "number") {
    return Number.isSafeInteger(pos) && pos >= 0 ? (pos === 0 ? 0 : pos) : null;
  }
  if (typeof pos === "bigint") {
    return pos >= 0n ? pos : null;
  }
  return null;
}

function parseConvPosFastInt(pos: unknown): number {
  if (typeof pos !== "string") return -1;
  const len = pos.length;
  if (len === 0 || len > 15) return -1;
  const c0 = pos.charCodeAt(0);
  if (c0 >= 49 && c0 <= 57) {
    let n = c0 - 48;
    for (let i = 1; i < len; i += 1) {
      const code = pos.charCodeAt(i);
      const d = code - 48;
      if (d < 0 || d > 9) {
        if (code === 46 /* '.' */ || code === 101 /* 'e' */ || code === 69 /* 'E' */) return -1;
        break;
      }
      n = n * 10 + d;
    }
    return n;
  }
  return c0 === 48 && len === 1 ? 0 : -1;
}

/**
 * Parses a Uniflo event `pos` (numeric byte offset / monotonic sequence, including compound
 * strings like `"28639019"`, `"120:c0"`, `"120#1"`, or safe non-negative integers) into a
 * finite non-negative JS safe integer, or `null` when unavailable/unparseable.
 */
export function parseConvPos(pos: unknown): number | null {
  const fast = parseConvPosFastInt(pos);
  if (fast >= 0) return fast;
  if (typeof pos !== "string" && typeof pos !== "number" && typeof pos !== "bigint") return null;
  const slow = parseConvPosSlow(pos);
  if (slow === null) return null;
  if (typeof slow === "number") return Number.isSafeInteger(slow) && slow >= 0 ? slow : null;
  if (slow < 0n || slow > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(slow);
}

/**
 * Finds the stem end index (`>= 0`) of a `#<digits>` or `:c<digits>`/`:C<digits>` event ID suffix,
 * or `-1` if `id` does not carry a valid numeric sub-index (zero allocations).
 */
function findConvIdStemEnd(id: string): number {
  if (typeof id !== "string") return -1;
  const len = id.length;
  if (len < 2) return -1;
  let digitStart = len;
  while (digitStart > 0) {
    const code = id.charCodeAt(digitStart - 1);
    if (code < 48 || code > 57) break;
    digitStart -= 1;
  }
  if (digitStart === len || digitStart === 0) return -1;
  const prev = id.charCodeAt(digitStart - 1);
  let stemEnd = -1;
  if (prev === 35 /* '#' */) {
    stemEnd = digitStart - 1;
  } else if (
    (prev === 99 /* 'c' */ || prev === 67 /* 'C' */) &&
    digitStart >= 2 &&
    id.charCodeAt(digitStart - 2) === 58 /* ':' */
  ) {
    stemEnd = digitStart - 2;
  } else {
    return -1;
  }
  // Ensure numeric sub-index is a safe integer (matching legacy parseConvEventStemAndSub)
  let sigStart = digitStart;
  while (sigStart < len - 1 && id.charCodeAt(sigStart) === 48) sigStart += 1;
  const sigLen = len - sigStart;
  if (sigLen > 15 && !Number.isSafeInteger(Number(id.slice(sigStart)))) return -1;
  return stemEnd;
}

function parseConvIdSub(id: string, stemEnd: number): number {
  const len = id.length;
  const digitStart = id.charCodeAt(stemEnd) === 35 ? stemEnd + 1 : stemEnd + 2;
  let sigStart = digitStart;
  while (sigStart < len - 1 && id.charCodeAt(sigStart) === 48) sigStart += 1;
  if (len - sigStart <= 15) {
    let sub = 0;
    for (let k = sigStart; k < len; k += 1) {
      sub = sub * 10 + (id.charCodeAt(k) - 48);
    }
    return sub;
  }
  return Number(id.slice(sigStart));
}

function compareStringPrefix(a: string, aLen: number, b: string, bLen: number): number {
  const minLen = aLen < bLen ? aLen : bLen;
  for (let i = 0; i < minLen; i += 1) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca !== cb) return ca < cb ? -1 : 1;
  }
  return aLen < bLen ? -1 : aLen > bLen ? 1 : 0;
}

function convToolSamePosSubRank(kind: ConvEvent["kind"]): number {
  return kind === "tool_call" ? 0 : kind === "tool_result" ? 1 : 2;
}

function compareConvSamePos(a: ConvEvent, b: ConvEvent): number {
  const aIsTool = a.kind === "tool_call" || a.kind === "tool_result";
  const bIsTool = b.kind === "tool_call" || b.kind === "tool_result";
  const aRank = aIsTool ? (CONV_KIND_RANK.tool_call ?? 2) : (CONV_KIND_RANK[a.kind] ?? 99);
  const bRank = bIsTool ? (CONV_KIND_RANK.tool_call ?? 2) : (CONV_KIND_RANK[b.kind] ?? 99);
  if (aRank !== bRank) return aRank - bRank;
  if (aIsTool && bIsTool) {
    const aTs = Number.isFinite(a.ts) ? a.ts : 0;
    const bTs = Number.isFinite(b.ts) ? b.ts : 0;
    if (aTs !== bTs) return aTs - bTs;
    const subRankCmp = convToolSamePosSubRank(a.kind) - convToolSamePosSubRank(b.kind);
    if (subRankCmp !== 0) return subRankCmp;
  }

  const aId = typeof a.id === "string" ? a.id : "";
  const bId = typeof b.id === "string" ? b.id : "";
  if (aId === bId) return 0;

  const aStemEnd = findConvIdStemEnd(aId);
  const bStemEnd = findConvIdStemEnd(bId);
  const aStemLen = aStemEnd >= 0 ? aStemEnd : aId.length;
  const bStemLen = bStemEnd >= 0 ? bStemEnd : bId.length;
  const stemCmp = compareStringPrefix(aId, aStemLen, bId, bStemLen);
  if (stemCmp !== 0) return stemCmp;

  const aHasSub = aStemEnd >= 0 ? 1 : 0;
  const bHasSub = bStemEnd >= 0 ? 1 : 0;
  if (aHasSub !== bHasSub) return aHasSub - bHasSub;

  if (aStemEnd >= 0 && bStemEnd >= 0) {
    const aSub = parseConvIdSub(aId, aStemEnd);
    const bSub = parseConvIdSub(bId, bStemEnd);
    if (aSub !== bSub) return aSub - bSub;
  }

  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

function compareConvEventsSlow(
  a: ConvEvent,
  b: ConvEvent,
  ap: number | bigint | null,
  bp: number | bigint | null,
): number {
  if (ap === null || bp === null) {
    if (ap !== null) return -1;
    if (bp !== null) return 1;
    const aTs = Number.isFinite(a.ts) ? a.ts : 0;
    const bTs = Number.isFinite(b.ts) ? b.ts : 0;
    if (aTs !== bTs) return aTs - bTs;
    const aId = typeof a.id === "string" ? a.id : "";
    const bId = typeof b.id === "string" ? b.id : "";
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  }
  if (typeof ap === "number" && typeof bp === "number") {
    if (ap !== bp) return ap - bp;
    return compareConvSamePos(a, b);
  }
  const ab = typeof ap === "bigint" ? ap : Number.isSafeInteger(ap) ? BigInt(ap) : null;
  const bb = typeof bp === "bigint" ? bp : Number.isSafeInteger(bp) ? BigInt(bp) : null;
  if (ab === null || bb === null) {
    return compareConvEventsSlow(a, b, ab, bb);
  }
  if (ab !== bb) return ab < bb ? -1 : 1;
  return compareConvSamePos(a, b);
}

/**
 * Total, deterministic strict weak ordering over `ConvEvent` across live SSE frames and paged RPC fetches.
 * Bucket 0: events with numeric byte-offset `pos`, ordered by `pos`, logical phase rank (`kind`),
 * parsed ID stem & numeric sub-index (`#0 < #1 < #10`, `:c0 < :c2 < :c10`), and raw `id`.
 * Bucket 1: events without numeric `pos`, ordered by finite numeric `ts` and raw `id`.
 */
export function compareConvEvents(a: ConvEvent, b: ConvEvent): number {
  if (a === b) return 0;
  const rawA = a.pos;
  const rawB = b.pos;
  if (rawA === rawB) {
    if (parseConvPosFastInt(rawA) >= 0) {
      return compareConvSamePos(a, b);
    }
    const p = parseConvPosSlow(rawA);
    return p !== null ? compareConvSamePos(a, b) : compareConvEventsSlow(a, b, null, null);
  }
  const ap = parseConvPosFastInt(rawA);
  const bp = parseConvPosFastInt(rawB);
  if (ap >= 0 && bp >= 0) {
    return ap !== bp ? ap - bp : compareConvSamePos(a, b);
  }
  return compareConvEventsSlow(
    a,
    b,
    ap >= 0 ? ap : parseConvPosSlow(rawA),
    bp >= 0 ? bp : parseConvPosSlow(rawB),
  );
}
