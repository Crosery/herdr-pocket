import { parseConvPos, parseHcPeerEnvelope, resolveHcSenderAgentKey } from "@herdr-pocket/protocol";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { ConvEvent, PeerAgentRef, PeerDelivery } from "@herdr-pocket/protocol";

export function peerEnvelope(id: string, from: string, text: string) {
  return JSON.stringify({ type: "peer_message", id, from, text, replyVia: "hrp agents reply <id> <text>" });
}

export interface ParsedPeerEnvelopeSlice {
  start: number;
  end: number;
  slice: string;
  parsed: {
    type: "peer_message";
    id: string;
    from: string;
    text: string;
  };
}

const PEER_ENVELOPE_PREFIX = '{"type":"peer_message","id":"';

function tryParsePeerSlice(slice: string): ParsedPeerEnvelopeSlice["parsed"] | null {
  try {
    const raw = JSON.parse(slice) as Record<string, unknown>;
    if (
      raw &&
      typeof raw === "object" &&
      raw.type === "peer_message" &&
      typeof raw.id === "string" &&
      typeof raw.from === "string" &&
      typeof raw.text === "string"
    ) {
      return {
        type: "peer_message",
        id: raw.id,
        from: raw.from,
        text: raw.text,
      };
    }
  } catch {
    // Malformed JSON slice
  }
  return null;
}

/**
 * Strictly linear-time $O(N)$, string-aware balanced JSON object scanner for
 * `{"type":"peer_message","id":"..."}` envelopes that may be coalesced with human user text or
 * adjacent peer envelopes inside a single harness transcript turn.
 *
 * Guarantees $O(N)$ worst-case time even on adversarial inputs (e.g. 100+ KB of repeated
 * unclosed prefixes or deeply nested brackets) by:
 * 1. Failing fast in $O(1)$ on illegal JSON syntax (raw control chars inside strings or
 *    non-delimiter tokens immediately following a closed string literal);
 * 2. Tracking nested candidate start offsets on a single forward pass whenever an outer prefix
 *    stays syntactically valid without closing before EOF, preventing quadratic rescanning.
 */
export function scanPeerEnvelopeSlices(text: string): ParsedPeerEnvelopeSlice[] {
  if (!text || !text.includes(PEER_ENVELOPE_PREFIX)) return [];
  const hits: ParsedPeerEnvelopeSlice[] = [];
  const len = text.length;
  let cursor = 0;

  while (cursor < len) {
    const start = text.indexOf(PEER_ENVELOPE_PREFIX, cursor);
    if (start < 0) break;

    let depth = 0;
    let inString = false;
    let escaped = false;
    let justClosedString = false;
    let syntaxAborted = false;
    let end = -1;
    // Stack of open-object depths for nested PEER_ENVELOPE_PREFIX candidates discovered during
    // a single forward scan (used if the outer prefix never closes).
    const nestedStack: Array<{ start: number; entryDepth: number }> = [];
    const nestedHits: ParsedPeerEnvelopeSlice[] = [];

    for (let i = start; i < len; i += 1) {
      const ch = text.charCodeAt(i);
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === 92 /* \ */) {
          escaped = true;
        } else if (ch === 34 /* " */) {
          inString = false;
          justClosedString = true;
        } else if (ch < 32 /* raw unescaped control char illegal in JSON string */) {
          syntaxAborted = true;
          break;
        }
        continue;
      }

      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) continue;

      if (justClosedString) {
        // After a closing quote in valid JSON, only `,`, `}`, `]`, or `:` may legally follow.
        if (ch !== 44 && ch !== 125 && ch !== 93 && ch !== 58) {
          syntaxAborted = true;
          break;
        }
        justClosedString = false;
      }

      if (ch === 34 /* " */) {
        inString = true;
      } else if (ch === 123 /* { */) {
        if (i > start && text.startsWith(PEER_ENVELOPE_PREFIX, i)) {
          nestedStack.push({ start: i, entryDepth: depth });
        }
        depth += 1;
      } else if (ch === 125 /* } */) {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
        if (nestedStack.length > 0 && nestedStack[nestedStack.length - 1]!.entryDepth === depth) {
          const inner = nestedStack.pop()!;
          const slice = text.slice(inner.start, i + 1);
          const parsed = tryParsePeerSlice(slice);
          if (parsed) nestedHits.push({ start: inner.start, end: i + 1, slice, parsed });
        }
      } else if (
        // Reject characters impossible anywhere in valid JSON outside strings
        ch !== 91 /* [ */ &&
        ch !== 93 /* ] */ &&
        ch !== 44 /* , */ &&
        ch !== 58 /* : */ &&
        ch !== 45 /* - */ &&
        ch !== 46 /* . */ &&
        ch !== 43 /* + */ &&
        !(ch >= 48 && ch <= 57) /* 0-9 */ &&
        ch !== 116 && ch !== 114 && ch !== 117 && ch !== 101 /* true */ &&
        ch !== 102 && ch !== 97 && ch !== 108 && ch !== 115 /* false */ &&
        ch !== 110 /* null */ &&
        ch !== 69 /* E */
      ) {
        syntaxAborted = true;
        break;
      }
    }

    if (end > 0) {
      const slice = text.slice(start, end);
      const parsed = tryParsePeerSlice(slice);
      if (parsed) {
        hits.push({ start, end, slice, parsed });
        cursor = end;
        continue;
      }
      cursor = start + PEER_ENVELOPE_PREFIX.length;
      continue;
    }

    if (syntaxAborted) {
      // Failed fast in O(1); advance past this prefix to inspect any later valid prefix.
      cursor = start + PEER_ENVELOPE_PREFIX.length;
      continue;
    }

    // Reached EOF cleanly without closing outer object: emit any complete non-overlapping nested
    // envelopes discovered during the single linear pass, then stop (never rescan to EOF!).
    let lastNestedEnd = -1;
    for (const nh of nestedHits) {
      if (nh.start >= lastNestedEnd) {
        hits.push(nh);
        lastNestedEnd = nh.end;
      }
    }
    break;
  }
  return hits;
}
interface Delivery {
  peer: PeerDelivery;
  recipient: PeerAgentRef;
  digest: string;
  normalizedDigest?: string;
  event?: string;
  baselinePos?: number;
  baselineEventId?: string;
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
function normalizePeerEnvelopeText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}
const PEER_TIMELINE_MAX_ENTRIES = 2048;
/** Keep delivery provenance after a receipt has been consumed. No prompt bodies on disk. */
export class PeerTimeline {
  private deliveries = new Map<string, Delivery>();
  private path?: string;
  private writing?: Promise<void>;
  private dirty = false;
  async load(path: string) {
    this.path = path;
    try {
      const rows: Delivery[] = JSON.parse(await readFile(path, "utf8"));
      for (const row of rows.slice(-PEER_TIMELINE_MAX_ENTRIES))
        if (row.peer?.id && row.recipient?.agent && row.digest) this.deliveries.set(row.peer.id, row);
    } catch {
      /* Missing or unreadable history is never evidence of delivery. */
    }
  }
  private save() {
    const path = this.path;
    if (!path) return;
    this.dirty = true;
    if (this.writing) return;
    this.writing = (async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      while (this.dirty) {
        this.dirty = false;
        const snapshot = [...this.deliveries.values()].slice(-PEER_TIMELINE_MAX_ENTRIES);
        const tmp = `${path}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(snapshot), { mode: 0o600 });
        await rename(tmp, path);
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.writing = undefined;
      });
  }
  flush() {
    return this.writing;
  }
  record(
    peer: PeerDelivery,
    recipient: PeerAgentRef,
    envelope: string,
    watermark?: { baselinePos?: number; baselineEventId?: string } | null,
  ) {
    if (this.deliveries.has(peer.id)) throw Error("duplicate peer delivery");
    if (this.deliveries.size >= PEER_TIMELINE_MAX_ENTRIES) {
      this.deliveries.delete(this.deliveries.keys().next().value!);
    }
    this.deliveries.set(peer.id, {
      peer,
      recipient,
      digest: digest(envelope),
      normalizedDigest: digest(normalizePeerEnvelopeText(envelope)),
      ...watermark,
    });
    this.save();
  }
  forget(id: string) {
    if (this.deliveries.delete(id)) this.save();
  }
  private verifyRecordedDelivery(
    slice: string,
    raw: ParsedPeerEnvelopeSlice["parsed"],
    e: Extract<ConvEvent, { kind: "user_message" }>,
    owner?: PeerAgentRef,
  ): Delivery | null {
    const row = this.deliveries.get(raw.id);
    const exactMatch = row ? digest(slice) === row.digest : false;
    const normalizedSlice = normalizePeerEnvelopeText(slice);
    const normalizedMatch =
      row && !exactMatch
        ? digest(normalizedSlice) === (row.normalizedDigest ?? row.digest)
        : false;
    if (
      !row ||
      (owner && owner.agent !== row.recipient.agent) ||
      (row.event && e.id !== row.event) ||
      row.peer.sender.agent !== raw.from ||
      typeof raw.text !== "string" ||
      (!exactMatch && !normalizedMatch)
    ) {
      return null;
    }
    const target = row.recipient;
    if (
      target.sessionKey
        ? target.sessionKey !== e.session
        : !owner ||
          owner.sessionKey !== e.session ||
          !target.programPid ||
          owner.programPid !== target.programPid ||
          owner.sessionClearedAt !== target.sessionClearedAt
    ) {
      return null;
    }
    if (!row.event) {
      if (!owner || e.id === row.baselineEventId) return null;
      if (row.baselinePos !== undefined && (parseConvPos(e.pos) ?? -1) <= row.baselinePos) return null;
      row.event = e.id;
      row.recipient = { ...target, sessionKey: e.session };
      this.save();
    }
    return row;
  }

  /**
   * Projects one raw `ConvEvent` into 1..N projected events.
   * Standalone verified peer envelopes keep `id: e.id` (1-to-1). When a harness coalesces a
   * verified `peer_message` envelope with human text or another verified envelope in the same
   * `user_message` turn, splits them deterministically so verified peer messages render as peer
   * cards and human text renders cleanly as a user bubble without leaking raw JSON.
   */
  projectMany(
    e: ConvEvent,
    owner?: PeerAgentRef,
    resolveSender?: (senderAgentKey: string, localId: string) => { ref: PeerAgentRef; alias?: string } | undefined,
  ): ConvEvent[] {
    if (e.kind === "system" && e.peer) {
      const { peer, ...plain } = e;
      return [plain];
    }
    if (
      e.kind !== "user_message" ||
      e.partial ||
      e.synthetic ||
      !e.id ||
      !e.session
    ) {
      return [e];
    }
    const normalizedText = normalizePeerEnvelopeText(e.text);
    const hcEnv = parseHcPeerEnvelope(normalizedText);
    if (hcEnv) {
      const ownerDevice = owner?.agent?.split("/")[0];
      const senderKey = resolveHcSenderAgentKey(hcEnv.from, ownerDevice);
      const senderLocalId = senderKey.split(":").at(-1) ?? hcEnv.from;
      const resolved = resolveSender?.(senderKey, senderLocalId);
      const peer: PeerDelivery = {
        id: `hc:${e.id}`,
        sender: resolved?.ref ?? { agent: senderKey },
        alias: resolved?.alias || hcEnv.from,
      };
      return [
        {
          kind: "system",
          subtype: "peer",
          peer,
          summary: peer.alias,
          text: hcEnv.text,
          id: e.id,
          session: e.session,
          ts: e.ts,
          pos: e.pos,
        },
      ];
    }
    const candidates = scanPeerEnvelopeSlices(e.text);
    if (candidates.length === 0) return [e];

    const verified: Array<ParsedPeerEnvelopeSlice & { row: Delivery }> = [];
    const seenDeliveryIds = new Set<string>();
    for (const cand of candidates) {
      // Emit at most one authenticated peer card per delivery id inside a single raw turn;
      // any second verbatim copy stays intact as inert literal user text.
      if (seenDeliveryIds.has(cand.parsed.id)) continue;
      const row = this.verifyRecordedDelivery(cand.slice, cand.parsed, e, owner);
      if (row) {
        seenDeliveryIds.add(cand.parsed.id);
        verified.push({ ...cand, row });
      }
    }
    if (verified.length === 0) return [e];

    type Segment =
      | { kind: "peer"; row: Delivery; text: string }
      | { kind: "user"; text: string };
    const segments: Segment[] = [];
    let posCursor = 0;
    for (const hit of verified) {
      const before = e.text.slice(posCursor, hit.start).trim();
      if (before) segments.push({ kind: "user", text: before });
      segments.push({ kind: "peer", row: hit.row, text: hit.parsed.text });
      posCursor = hit.end;
    }
    const after = e.text.slice(posCursor).trim();
    if (after) segments.push({ kind: "user", text: after });

    // Standalone verified peer envelope (exact 1-to-1 fast path, preserves original id).
    if (segments.length === 1 && segments[0]!.kind === "peer") {
      const seg = segments[0]!;
      return [
        {
          kind: "system",
          subtype: "peer",
          peer: seg.row.peer,
          summary: seg.row.peer.alias,
          text: seg.text,
          id: e.id,
          session: e.session,
          ts: e.ts,
          pos: e.pos,
        },
      ];
    }

    // Coalesced mixed turn: preserve `e.id` on the first human user segment (or first peer segment
    // when no human text remains) so live-stream replacement, rewind, and outbox matching stay exact.
    const hasUserSegment = segments.some((s) => s.kind === "user");
    let primaryAssigned = false;
    let derivedIdx = 0;
    const out: ConvEvent[] = [];
    for (const seg of segments) {
      if (seg.kind === "user") {
        const usePrimaryId = !primaryAssigned;
        if (usePrimaryId) primaryAssigned = true;
        else derivedIdx += 1;
        out.push({
          ...e,
          id: usePrimaryId ? e.id : `${e.id}#${derivedIdx}`,
          text: seg.text,
          ...(usePrimaryId ? {} : { injected: undefined }),
        });
      } else {
        const usePrimaryId = !hasUserSegment && !primaryAssigned;
        if (usePrimaryId) primaryAssigned = true;
        else derivedIdx += 1;
        out.push({
          kind: "system",
          subtype: "peer",
          peer: seg.row.peer,
          summary: seg.row.peer.alias,
          text: seg.text,
          id: usePrimaryId ? e.id : `${e.id}#${derivedIdx}`,
          session: e.session,
          ts: e.ts,
          pos: e.pos,
        });
      }
    }
    return out;
  }

  project(
    e: ConvEvent,
    owner?: PeerAgentRef,
    resolveSender?: (senderAgentKey: string, localId: string) => { ref: PeerAgentRef; alias?: string } | undefined,
  ): ConvEvent {
    return this.projectMany(e, owner, resolveSender)[0] ?? e;
  }
}
