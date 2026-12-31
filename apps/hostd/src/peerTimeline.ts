import { parseConvPos, parseHcPeerEnvelope, resolveHcSenderAgentKey } from "@herdr-pocket/protocol";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { ConvEvent, PeerAgentRef, PeerDelivery } from "@herdr-pocket/protocol";

export function peerEnvelope(id: string, from: string, text: string) {
  return JSON.stringify({ type: "peer_message", id, from, text, replyVia: "atma agents reply <id> <text>" });
}

export function peerReplyEnvelope(id: string, from: string, text: string) {
  return JSON.stringify({
    type: "peer_reply",
    replyTo: id,
    from,
    text,
    note: "Peer reply delivered automatically; do NOT call atma agents reply on a peer_reply.",
  });
}


export interface ParsedPeerEnvelopeSlice {
  start: number;
  end: number;
  slice: string;
  parsed: {
    type: "peer_message" | "peer_reply";
    id: string;
    from: string;
    text: string;
  };
}

const PEER_MESSAGE_PREFIX = '{"type":"peer_message","id":"';
const PEER_REPLY_PREFIX = '{"type":"peer_reply","replyTo":"';

function findNextPeerPrefix(text: string, fromIndex: number): { index: number; len: number } | null {
  const mIdx = text.indexOf(PEER_MESSAGE_PREFIX, fromIndex);
  const rIdx = text.indexOf(PEER_REPLY_PREFIX, fromIndex);
  if (mIdx < 0 && rIdx < 0) return null;
  if (mIdx >= 0 && (rIdx < 0 || mIdx <= rIdx)) return { index: mIdx, len: PEER_MESSAGE_PREFIX.length };
  return { index: rIdx, len: PEER_REPLY_PREFIX.length };
}

function matchPeerPrefixAt(text: string, i: number): number {
  if (text.startsWith(PEER_MESSAGE_PREFIX, i)) return PEER_MESSAGE_PREFIX.length;
  if (text.startsWith(PEER_REPLY_PREFIX, i)) return PEER_REPLY_PREFIX.length;
  return 0;
}

interface OpenEnvelope {
  start: number;
  depth: number;
  firstHit: number;
  partStart: number;
  parts: string[];
  invalid: boolean;
}

/**
 * Scan forward once. A nested candidate is a JSON object, so after validating it we can
 * substitute `{}` in its parent without changing any of the four string fields we read.
 * This keeps the total input to JSON.parse linear even for fully closed nested objects.
 * Defer slicing the original bytes for delivery verification until the hits are disjoint.
 */
export function scanPeerEnvelopeSlices(text: string): ParsedPeerEnvelopeSlice[] {
  if (!text) return [];
  const firstHit = findNextPeerPrefix(text, 0);
  if (!firstHit) return [];
  const stack: OpenEnvelope[] = [];
  const hits: Omit<ParsedPeerEnvelopeSlice, "slice">[] = [];
  let inString = false;
  let escaped = false;
  for (let i = firstHit.index; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    const prefixLen = ch === 123 /* { */ ? matchPeerPrefixAt(text, i) : 0;
    if (prefixLen > 0) {
      // A raw prefix cannot occur inside a valid JSON string (its quotes would be escaped).
      // Recover the next receipt even after a truncated string or dangling backslash.
      if (inString) stack.length = 0;
      stack.push({ start: i, depth: 1, firstHit: hits.length, partStart: i, parts: [], invalid: false });
      i += prefixLen - 1;
      inString = true; // The prefix includes the opening quote of the id / replyTo.
      escaped = false;
      continue;
    }
    const frame = stack.at(-1);
    if (!frame) continue;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === 92 /* backslash */) escaped = true;
      else if (ch === 34 /* quote */) inString = false;
      continue;
    }
    if (ch === 34) inString = true;
    else if (ch === 123) frame.depth++;
    if (ch !== 125 /* } */) continue;
    frame.depth--;
    if (frame.depth !== 0) continue;

    stack.pop();
    const end = i + 1;
    if (!frame.invalid) {
      const tail = text.slice(frame.partStart, end);
      if (frame.parts.length) frame.parts.push(tail);
      try {
        const raw = JSON.parse(frame.parts.length ? frame.parts.join("") : tail) as Record<string, unknown>;
        const { type, id, replyTo, from, text: body } = raw;
        if (type === "peer_message" && typeof id === "string" && typeof from === "string" && typeof body === "string") {
          // A valid outer envelope takes precedence. If it fails, keep its completed children.
          hits.length = frame.firstHit;
          hits.push({ start: frame.start, end, parsed: { type, id, from, text: body } });
        } else if (type === "peer_reply" && typeof replyTo === "string" && typeof from === "string" && typeof body === "string") {
          hits.length = frame.firstHit;
          hits.push({ start: frame.start, end, parsed: { type, id: replyTo, from, text: body } });
        }
      } catch {
        frame.invalid = true;
      }
    }
    const parent = stack.at(-1);
    if (!parent) {
      const next = findNextPeerPrefix(text, end);
      if (!next) break;
      i = next.index - 1;
    } else if (frame.invalid) {
      parent.invalid = true;
    } else if (!parent.invalid) {
      parent.parts.push(text.slice(parent.partStart, frame.start), "{}");
      parent.partStart = end;
    }
  }
  return hits.map((hit) => ({ ...hit, slice: text.slice(hit.start, hit.end) }));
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
    const row =
      raw.type === "peer_reply"
        ? this.deliveries.get(`reply:${raw.id}`) ?? this.deliveries.get(raw.id)
        : this.deliveries.get(raw.id);
    const exactMatch = row ? digest(slice) === row.digest : false;
    const normalizedSlice = normalizePeerEnvelopeText(slice);
    const normalizedMatch =
      row && !exactMatch
        ? digest(normalizedSlice) === (row.normalizedDigest ?? row.digest)
        : false;
    if (
      !row ||
      (row.event && e.id !== row.event) ||
      row.peer.sender.agent !== raw.from ||
      typeof raw.text !== "string" ||
      (!exactMatch && !normalizedMatch)
    ) {
      return null;
    }
    const target = row.recipient;
    const sameRecipientAgent = !owner || owner.agent === target.agent;
    const sameSession = target.sessionKey
      ? target.sessionKey === e.session
      : Boolean(
          owner &&
            owner.sessionKey === e.session &&
            target.programPid &&
            owner.programPid === target.programPid &&
            owner.sessionClearedAt === target.sessionClearedAt,
        );

    if (sameRecipientAgent && sameSession) {
      if (!row.event) {
        if (!owner || e.id === row.baselineEventId) return null;
        if (row.baselinePos !== undefined && (parseConvPos(e.pos) ?? -1) <= row.baselinePos) return null;
        row.event = e.id;
        row.recipient = { ...target, sessionKey: e.session };
        this.save();
      }
      return row;
    }

    // One-shot sibling session reconciliation: when multiple same-cwd agents briefly swap Uniflo
    // session bindings before delivery lands, an UNBOUND delivery with an exact 128-bit UUID +
    // 256-bit SHA-256 digest match on the same host and same harness can bind once to its actual
    // receiving session. Any subsequent replay/paste still fails `row.event && e.id !== row.event`.
    if (!row.event && owner) {
      const targetHost = target.agent.split("/")[0];
      const ownerHost = owner.agent.split("/")[0];
      const targetHarness = target.sessionKey?.split(":")[0];
      const eventHarness = e.session.split(":")[0];
      const sameHost = Boolean(targetHost && ownerHost && targetHost === ownerHost);
      const sameHarness = !targetHarness || !eventHarness || targetHarness === eventHarness;
      if (sameHost && sameHarness && e.id !== row.baselineEventId) {
        row.event = e.id;
        row.recipient = { ...owner, sessionKey: e.session };
        this.save();
        return row;
      }
    }

    return null;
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
      | { kind: "peer"; row: Delivery; text: string; isReply: boolean }
      | { kind: "user"; text: string };
    const segments: Segment[] = [];
    let posCursor = 0;
    for (const hit of verified) {
      const before = e.text.slice(posCursor, hit.start).trim();
      if (before) segments.push({ kind: "user", text: before });
      segments.push({
        kind: "peer",
        row: hit.row,
        text: hit.parsed.text,
        isReply: hit.parsed.type === "peer_reply",
      });
      posCursor = hit.end;
    }
    const after = e.text.slice(posCursor).trim();
    if (after) segments.push({ kind: "user", text: after });

    const materializePeer = (seg: Extract<Segment, { kind: "peer" }>): PeerDelivery =>
      seg.isReply
        ? {
            ...seg.row.peer,
            isReply: true,
            channelLabel: seg.row.peer.channelLabel ?? "HRP 协作回复",
          }
        : seg.row.peer;

    // Standalone verified peer envelope (exact 1-to-1 fast path, preserves original id).
    if (segments.length === 1 && segments[0]!.kind === "peer") {
      const seg = segments[0]!;
      const peer = materializePeer(seg);
      return [
        {
          kind: "system",
          subtype: "peer",
          peer,
          summary: peer.alias,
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
        const peer = materializePeer(seg);
        out.push({
          kind: "system",
          subtype: "peer",
          peer,
          summary: peer.alias,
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
