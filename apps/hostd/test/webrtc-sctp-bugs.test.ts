import assert from "node:assert/strict";
import test from "node:test";
import {
  WEBRTC_FAST_CHANNEL,
  patchWeriftSctpInternals,
  patchWeriftSctpTransport,
} from "../src/webrtc.ts";

function createRealLikeSctp() {
  let transmitCount = 0;
  let flightDecreases = 0;
  const sctp: Record<string, unknown> = {
    associationState: 4,
    rto: 0.16,
    srtt: 0.04,
    rttvar: 0.01,
    cwnd: 19200,
    flightSize: 0,
    outboundQueue: [] as unknown[],
    sentQueue: [] as unknown[],
    flush: { execute: () => {}, subscribe: () => {} },
    updateRto: () => {},
    // Broken werift-sctp@0.0.11 maybeAbandon placeholder (must be replaced by patchWeriftSctpInternals)
    maybeAbandon: () => false,
    updateAdvancedPeerAckPoint: () => {},
    timer3Start: () => {},
    timer3Restart: () => {},
    timer3Cancel: () => {},
    timer3Expired: () => {},
    sendChunk: async () => {},
    flightSizeIncrease: (c: { bookSize?: number }) => {
      sctp.flightSize = Number(sctp.flightSize) + (c.bookSize ?? 1200);
    },
    flightSizeDecrease: (c: { bookSize?: number }) => {
      flightDecreases += 1;
      sctp.flightSize = Math.max(0, Number(sctp.flightSize) - (c.bookSize ?? 1200));
    },
    transmit: async () => {
      transmitCount += 1;
    },
    send: async () => {},
    receiveSackChunk: async () => {},
  };
  return {
    sctp,
    getTransmitCount: () => transmitCount,
    getFlightDecreases: () => flightDecreases,
  };
}

test("Fix #9: maybeAbandon abandons ONLY the expired/unreliable target message, never sentQueue[0] ordered RPC", () => {
  const { sctp } = createRealLikeSctp();
  assert.equal(patchWeriftSctpInternals(sctp as never), true);

  const orderedRpc0 = {
    tsn: 100,
    streamId: 1,
    streamSeqNum: 7,
    flags: 0x03, // FIRST | LAST
    sentCount: 1,
    acked: false,
    abandoned: false,
    retransmit: false,
    bookSize: 1200,
  };
  const portalFrag1 = {
    tsn: 101,
    streamId: 9,
    streamSeqNum: 42,
    flags: 0x02, // FIRST
    maxRetransmits: 0,
    sentCount: 1,
    acked: false,
    abandoned: false,
    retransmit: false,
    bookSize: 1200,
  };
  const portalFrag2 = {
    tsn: 102,
    streamId: 9,
    streamSeqNum: 42,
    flags: 0x01, // LAST
    maxRetransmits: 0,
    sentCount: 1,
    acked: false,
    abandoned: false,
    retransmit: false,
    bookSize: 1200,
  };
  const orderedFast = {
    tsn: 103,
    streamId: 3,
    streamSeqNum: 12,
    flags: 0x03,
    sentCount: 1,
    acked: false,
    abandoned: false,
    retransmit: false,
    bookSize: 64,
  };

  (sctp.sentQueue as unknown[]).push(orderedRpc0, portalFrag1, portalFrag2, orderedFast);

  const abandoned = (sctp.maybeAbandon as (c: unknown) => boolean)(portalFrag1);
  assert.equal(abandoned, true, "maxRetransmits === 0 with sentCount === 1 must abandon");
  assert.equal(orderedRpc0.abandoned, false, "ordered hp-rpc at sentQueue[0] must NEVER be abandoned");
  assert.equal(orderedFast.abandoned, false, "ordered hp-fast after target must NEVER be abandoned");
  assert.equal(portalFrag1.abandoned, true);
  assert.equal(portalFrag2.abandoned, true, "sibling fragment of same unreliable message must abandon together");
});

test("Fix #10: batched-SACK receiveSackChunk enforces cooldown and prevents duplicate fast-retransmit storms", async () => {
  const { sctp, getFlightDecreases } = createRealLikeSctp();
  assert.equal(patchWeriftSctpInternals(sctp as never), true);

  const lost = { tsn: 200, streamId: 1, sentCount: 1, acked: false, abandoned: false, retransmit: false, bookSize: 1200 };
  const acked1 = { tsn: 201, streamId: 1, sentCount: 1, acked: true, abandoned: false, retransmit: false, bookSize: 1200 };
  const acked2 = { tsn: 202, streamId: 1, sentCount: 1, acked: true, abandoned: false, retransmit: false, bookSize: 1200 };
  sctp.flightSize = 1200;
  (sctp.sentQueue as unknown[]).push(lost, acked1, acked2);

  // Fire 10 back-to-back SACKs within 1ms (reproducing burst SACK storm on lossy TUN path).
  const receiveSack = sctp.receiveSackChunk as (chunk: { cumulativeTsn: number; gaps?: Array<[number, number]> }) => Promise<void>;
  for (let i = 0; i < 10; i++) {
    await receiveSack({ cumulativeTsn: 199, gaps: [[2, 3]] });
  }

  assert.equal(getFlightDecreases(), 1, "must fast-retransmit lost TSN at most once within cooldown window");
  assert.equal(lost.sentCount, 2, "lost chunk must be retransmitted once, not 10x");
});

test("Fix #11: safeFlush never deadlocks hp-fast behind a blocking bulk sctp.send and computes expiry in epoch seconds", async () => {
  const { sctp } = createRealLikeSctp();
  const sentCalls: Array<{ streamId: number; opts: { expiry?: number; maxRetransmits?: number; ordered?: boolean } }> = [];
  let releaseBulkFlush: (() => void) | null = null;

  sctp.send = (streamId: number, _ppId: number, _data: Buffer, opts: { expiry?: number; maxRetransmits?: number; ordered?: boolean }) => {
    sentCalls.push({ streamId, opts });
    if (streamId === 2) {
      // Simulate real werift-sctp blocking on `while (outboundQueue.length) await flush.asPromise()`
      (sctp.outboundQueue as unknown[]).push({ tsn: 300, streamId, sentCount: 0 });
      return new Promise<void>((resolve) => {
        releaseBulkFlush = resolve;
      });
    }
    return Promise.resolve();
  };

  const bulkChannel = { id: 2, label: "hp-bulk", ordered: true, addBufferedAmount: () => {} };
  const portalChannel = { id: 4, label: "hp-portal", ordered: false, maxPacketLifeTime: 500, maxRetransmits: 0, addBufferedAmount: () => {} };
  const fastChannel = { id: 6, label: WEBRTC_FAST_CHANNEL, ordered: true, addBufferedAmount: () => {} };

  const transport: Record<string, unknown> = {
    sctp,
    dataChannels: { 2: bulkChannel, 4: portalChannel, 6: fastChannel },
    dataChannelQueue: [
      [bulkChannel, 51, Buffer.alloc(24_000)],
      [portalChannel, 53, Buffer.alloc(100)],
    ],
    dataChannelFlush: async () => {},
  };

  patchWeriftSctpTransport(transport as never);

  const flush = transport.dataChannelFlush as () => Promise<void>;
  const p1 = flush();
  // Enqueue hp-fast pong while bulk send's flush.asPromise() is STILL pending!
  (transport.dataChannelQueue as unknown[]).push([fastChannel, 51, Buffer.from('{"type":"pong"}')]);
  const p2 = flush();
  await Promise.all([p1, p2]);

  assert.equal(sentCalls.length, 3, "bulk, portal, and hp-fast must all enqueue without deadlocking");
  assert.equal(sentCalls[2]!.streamId, 6, "hp-fast must be flushed immediately even while bulk awaits SACK");
  const portalExpiry = sentCalls[1]!.opts.expiry;
  assert.ok(typeof portalExpiry === "number", "maxPacketLifeTime must produce numeric expiry");
  const nowSec = Date.now() / 1000;
  assert.ok(
    portalExpiry > nowSec - 1 && portalExpiry < nowSec + 10,
    `expiry must be epoch seconds (~${nowSec.toFixed(0)}), got ${portalExpiry}`,
  );
  (releaseBulkFlush as (() => void) | null)?.();
});
