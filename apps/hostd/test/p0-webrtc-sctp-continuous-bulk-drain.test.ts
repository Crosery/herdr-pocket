/**
 * Permanent Regression & Chaos Suite (`v0.3.46-beta.10` / `TICK-B10-SPEED` Hostd):
 * Reproduces and permanently locks fixes for `08:09:27` production WebRTC bulk-transfer failures:
 *   1. Progress-aware `waitBufferedAmountBelow` + `BulkLane`: 6 MiB WAN bulk transfer draining
 *      512 KiB in 3.5s (> old 2s hard kill cliff) completes 100% bit-for-bit with 0 false stall
 *      evictions, while `hp-fast` pongs bypass synchronously in <50ms.
 *   2. Continuous SCTP pipeline (`HP_SCTP_OUTBOUND_BULK_PAUSE_CHUNKS = 96`,
 *      `HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS = 48`): `runTransmit()` wakes `safeFlush()` as soon as
 *      `outboundQueue` drains to <=48 (never waiting for 0), preserving `hp-fast`/`DCEP`/`hp-rpc`
 *      heartbeat index-0 priority.
 *   3. True blackhole stall (0 bytes drained for `WEBRTC_DC_PROGRESS_STALL_MS = 10s`) still triggers
 *      graceful `active.cleanup(..., true)` -> `drainControlChannel` (closing `rpcDc` before `pc`).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { WEBRTC_RPC_CHANNEL } from "@herdr-pocket/protocol";
import { BulkLane } from "../src/bulkLane.ts";
import {
  HP_SCTP_INIT_CWND,
  HP_SCTP_NORMAL_BURST_CHUNKS,
  HP_SCTP_OUTBOUND_BULK_PAUSE_CHUNKS,
  HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS,
  WEBRTC_BULK_CHANNEL,
  WEBRTC_DC_DRAIN_POLL_MS,
  WEBRTC_DC_MAX_WAIT_MS,
  WEBRTC_DC_PROGRESS_STALL_MS,
  WEBRTC_FAST_CHANNEL,
  WebRtcDirectServer,
  patchWeriftSctpInternals,
  patchWeriftSctpTransport,
  waitBufferedAmountBelow,
} from "../src/webrtc.ts";

const EXPECTED_USERDATA_MTU = 1200;
const EXPECTED_PAUSE_CHUNKS = 96;
const EXPECTED_RESUME_CHUNKS = 48;
const EXPECTED_INIT_CWND_BYTES = 32 * EXPECTED_USERDATA_MTU;
const EXPECTED_NORMAL_BURST_CHUNKS = 32;
const EXPECTED_DC_POLL_MS = 15;
const EXPECTED_DC_STALL_MS = 10_000;
const EXPECTED_DC_MAX_WAIT_MS = 45_000;
const SIX_MIB_BYTES = 6 * 1024 * 1024;
const HIGH_WATER_BYTES = 512 * 1024;
const LOW_WATER_BYTES = 256 * 1024;
const WAN_DRAIN_TICK_MS = 50;
// ~73 KiB/s -> draining 512 KiB -> 256 KiB (DC_LOW_WATER) takes ~3.5s (> old 2.0s hard cliff that killed healthy WAN peers).
const WAN_DRAIN_BYTES_PER_TICK = 3_700;
const OLD_HARD_STALL_CLIFF_MS = 2_000;
const FAST_PONG_MAX_LATENCY_MS = 50;

interface FakeSubscriber {
  cb: () => void;
}

function makeSubscribable() {
  const subs = new Set<FakeSubscriber>();
  return {
    subscribe(cb: () => void) {
      const entry = { cb };
      subs.add(entry);
      return {
        unSubscribe: () => {
          subs.delete(entry);
        },
      };
    },
    emit() {
      for (const s of [...subs]) s.cb();
    },
    count() {
      return subs.size;
    },
  };
}

describe("TICK-B10-SPEED Hostd: Continuous SCTP Bulk Drain & Progress-Aware Watchdog", () => {
  test("exports centralized SCTP pipeline & progress-aware stall watchdog constants", () => {
    assert.equal(HP_SCTP_OUTBOUND_BULK_PAUSE_CHUNKS, EXPECTED_PAUSE_CHUNKS);
    assert.equal(HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS, EXPECTED_RESUME_CHUNKS);
    assert.equal(HP_SCTP_INIT_CWND, EXPECTED_INIT_CWND_BYTES);
    assert.equal(HP_SCTP_NORMAL_BURST_CHUNKS, EXPECTED_NORMAL_BURST_CHUNKS);
    assert.equal(WEBRTC_DC_DRAIN_POLL_MS, EXPECTED_DC_POLL_MS);
    assert.equal(WEBRTC_DC_PROGRESS_STALL_MS, EXPECTED_DC_STALL_MS);
    assert.equal(WEBRTC_DC_MAX_WAIT_MS, EXPECTED_DC_MAX_WAIT_MS);
  });

  test("Regression 1 (08:09:27 repro): 6 MiB WAN bulk transfer draining 512 KiB in ~3.5s (> old 2s cliff) succeeds bit-for-bit with 0 false kills and <50ms hp-fast pong preemption", async (t) => {
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 11, 23, 8, 9, 22) });

    const server = new WebRtcDirectServer({
      hostId: () => "host-b10-wan",
      onFrame: () => {},
      onClose: () => {},
      chunkedPut: {} as never,
      portalTickets: {} as never,
    });
    t.after(() => {
      server.stop();
      clock.reset();
    });

    const bulkLow = makeSubscribable();
    const sentBulk: string[] = [];
    const sentFast: Array<{ msg: string; latencyMs: number }> = [];
    const cleanupCalls: Array<{ reason?: string; graceful?: boolean }> = [];

    const bulkDc = {
      label: WEBRTC_BULK_CHANNEL,
      readyState: "open" as const,
      bufferedAmount: 0,
      bufferedAmountLowThreshold: LOW_WATER_BYTES,
      bufferedAmountLow: bulkLow,
      send(data: string) {
        sentBulk.push(data);
        bulkDc.bufferedAmount += Buffer.byteLength(data, "utf8");
      },
      close() {},
    };
    const fastDc = {
      label: WEBRTC_FAST_CHANNEL,
      readyState: "open" as const,
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      bufferedAmountLow: makeSubscribable(),
      send(data: string) {
        const parsed = JSON.parse(data) as { sentAt?: number };
        const latencyMs = parsed.sentAt ? Date.now() - parsed.sentAt : 0;
        sentFast.push({ msg: data, latencyMs });
      },
      close() {},
    };
    const rpcDc = {
      label: WEBRTC_RPC_CHANNEL,
      readyState: "open" as const,
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      bufferedAmountLow: makeSubscribable(),
      send() {},
      close() {},
    };

    const active = {
      peerId: "p-wan-6m",
      deviceId: "viewer-mac2",
      pc: {},
      rpcDc,
      fastDc,
      bulkDc,
      portalDc: null,
      fastRpcIds: new Set<string>(),
      closed: false,
      cleanup: (reason?: string, graceful?: boolean) => {
        cleanupCalls.push({ reason, graceful });
        active.closed = true;
      },
    };

    const peer = (
      server as unknown as {
        ensureControlPeer: (a: unknown, onDone: () => void) => import("../src/direct.ts").DirectPeer;
      }
    ).ensureControlPeer(active, () => {});

    // Build a deterministic 6 MiB HTML document.
    const prefix = "<!doctype html><html><head><title>B10 6MiB</title></head><body>";
    const suffix = "</body></html>";
    const bodyRepeat = "<div>HerdrPocket-WAN-Drain-Check-0123456789abcdef</div>";
    const need = SIX_MIB_BYTES - prefix.length - suffix.length;
    const html6Mb = `${prefix}${bodyRepeat.repeat(Math.ceil(need / bodyRepeat.length)).slice(0, need)}${suffix}`;
    assert.equal(Buffer.byteLength(html6Mb, "utf8"), SIX_MIB_BYTES);

    const expectedSha256 = createHash("sha256").update(html6Mb, "utf8").digest("hex");

    // Enqueue 6 MiB RPC result into real BulkLane -> hp-bulk.
    peer.send({
      type: "rpc_result",
      id: "rpc-6mb-html",
      result: { html: html6Mb, title: "B10 6MiB" },
    });

    // Simulate WAN drain (~73 KiB/s -> draining 512 KiB down to 256 KiB takes ~3.5s per cycle,
    // far beyond the old 2s hard kill cliff) while sending hp-fast pongs concurrently.
    let pongsSent = 0;
    let waitCyclesOver2s = 0;
    let inDrainWait = false;
    let currentWaitMs = 0;
    let maxTicks = 4_000;
    while (maxTicks-- > 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const bulkBytesLeft = peer.queueStats?.()?.bulkQueueBytes ?? 0;
      if (bulkBytesLeft === 0 && bulkDc.bufferedAmount === 0 && sentBulk.length > 0) {
        break;
      }
      if (!inDrainWait && bulkDc.bufferedAmount > HIGH_WATER_BYTES) {
        inDrainWait = true;
        currentWaitMs = 0;
      }
      if (inDrainWait) {
        currentWaitMs += WAN_DRAIN_TICK_MS;
      }
      if (maxTicks % 20 === 0) {
        pongsSent += 1;
        peer.send({ type: "pong", t: pongsSent, sentAt: Date.now() });
      }
      clock.tick(WAN_DRAIN_TICK_MS);
      const prevBuf = bulkDc.bufferedAmount;
      bulkDc.bufferedAmount = Math.max(0, bulkDc.bufferedAmount - WAN_DRAIN_BYTES_PER_TICK);
      if (inDrainWait && bulkDc.bufferedAmount <= LOW_WATER_BYTES) {
        if (currentWaitMs > OLD_HARD_STALL_CLIFF_MS) waitCyclesOver2s += 1;
        inDrainWait = false;
        currentWaitMs = 0;
      }
      if (prevBuf > bulkDc.bufferedAmountLowThreshold && bulkDc.bufferedAmount <= bulkDc.bufferedAmountLowThreshold) {
        bulkLow.emit();
      }
    }

    assert.deepEqual(cleanupCalls, [], "healthy WAN drain >2s MUST NEVER trigger bulk stall cleanup");
    assert.equal(active.closed, false, "peer connection must remain open after 6 MiB WAN transfer");
    assert.ok(waitCyclesOver2s >= 1, "test must genuinely exercise >=1 drain cycle exceeding the old 2s cliff");

    // Verify every single hp-fast pong preempted synchronously (< 50ms) during 6 MiB saturation.
    assert.ok(sentFast.length >= 20, `expected >= 20 concurrent pongs during 6 MiB transfer, got ${sentFast.length}`);
    for (const entry of sentFast) {
      assert.ok(
        entry.latencyMs < FAST_PONG_MAX_LATENCY_MS,
        `hp-fast pong latency must stay < ${FAST_PONG_MAX_LATENCY_MS}ms, got ${entry.latencyMs}ms`,
      );
    }

    // Reassemble all `__chunk` frames sent on `hp-bulk` and verify bit-for-bit SHA-256 parity.
    const parts: string[] = [];
    let expectedTotal = 0;
    for (const wire of sentBulk) {
      const frame = JSON.parse(wire) as { type?: string; idx?: number; total?: number; part?: string };
      assert.equal(frame.type, "__chunk");
      expectedTotal = frame.total ?? 0;
      parts[frame.idx!] = frame.part!;
    }
    assert.ok(expectedTotal > 100, `expected >100 SCTP chunks for 6 MiB HTML, got ${expectedTotal}`);
    assert.equal(parts.filter((p) => p !== undefined).length, expectedTotal, "zero missing chunks allowed");
    const reassembled = JSON.parse(parts.join("")) as { type: string; id: string; result: { html: string } };
    assert.equal(reassembled.type, "rpc_result");
    assert.equal(reassembled.id, "rpc-6mb-html");
    assert.equal(
      createHash("sha256").update(reassembled.result.html, "utf8").digest("hex"),
      expectedSha256,
      "6 MiB HTML payload must match source SHA-256 bit-for-bit",
    );

    // Real wall-clock verification of waitBufferedAmountBelow progress reset vs stall exit.
    clock.reset();
    let wallBuf = HIGH_WATER_BYTES + 10_000;
    const wallLow = makeSubscribable();
    const wallDc = {
      readyState: "open" as const,
      get bufferedAmount() {
        return wallBuf;
      },
      bufferedAmountLowThreshold: LOW_WATER_BYTES,
      bufferedAmountLow: wallLow,
    };
    const drainTimer = setInterval(() => {
      wallBuf = Math.max(0, wallBuf - 32_768);
      if (wallBuf <= LOW_WATER_BYTES) wallLow.emit();
    }, 20);
    try {
      const ok = await waitBufferedAmountBelow(wallDc, LOW_WATER_BYTES, {
        pollMs: 10,
        progressStallMs: 90,
        maxWaitMs: 3_000,
      });
      assert.equal(ok, true, "real wall-clock steady drain (> progressStallMs total) must succeed");
    } finally {
      clearInterval(drainTimer);
    }
    assert.equal(wallLow.count(), 0, "waitBufferedAmountBelow must unsubscribe listeners cleanly");
  });

  test("Regression 2 (Sawtooth elimination): outboundQueue draining from 96 -> 48 wakes safeFlush immediately without waiting for 0 while preserving hp-fast/DCEP/hp-rpc heartbeat priority", async () => {
    const sentToWire: Array<{ streamId?: number; tsn?: number }> = [];
    const flushedCalls: Array<{ streamId: number; payload: string }> = [];

    const makeChunk = (streamId: number, tsn: number) => ({
      tsn,
      streamId,
      sentCount: 0,
      acked: false,
      abandoned: false,
      retransmit: false,
      bookSize: EXPECTED_USERDATA_MTU,
    });

    let nextTsn = 1_000;
    const sctp: Record<string, unknown> = {
      associationState: 4, // ESTABLISHED
      rto: 0.16,
      srtt: 0.038,
      rttvar: 0.008,
      cwnd: 48 * EXPECTED_USERDATA_MTU, // 57.6 KB -> caps transmit at 48 chunks so outboundQueue stops at 48 (NOT 0!)
      flightSize: 0,
      outboundQueue: Array.from({ length: HP_SCTP_OUTBOUND_BULK_PAUSE_CHUNKS }, () => makeChunk(5, nextTsn++)),
      sentQueue: [] as unknown[],
      flush: { execute: () => {}, subscribe: () => {} },
      updateRto: () => {},
      maybeAbandon: () => false,
      updateAdvancedPeerAckPoint: () => {},
      timer3Start: () => {},
      timer3Restart: () => {},
      timer3Cancel: () => {},
      timer3Expired: () => {},
      sendChunk: async (c: { streamId?: number; tsn?: number }) => {
        sentToWire.push({ streamId: c.streamId, tsn: c.tsn });
      },
      flightSizeIncrease: (c: { bookSize?: number }) => {
        sctp.flightSize = Number(sctp.flightSize) + (c.bookSize ?? EXPECTED_USERDATA_MTU);
      },
      flightSizeDecrease: (c: { bookSize?: number }) => {
        sctp.flightSize = Math.max(0, Number(sctp.flightSize) - (c.bookSize ?? EXPECTED_USERDATA_MTU));
      },
      transmit: async () => {},
      send: async (streamId: number, _ppid: number, userData: Buffer) => {
        flushedCalls.push({ streamId, payload: userData.toString("utf8") });
        (sctp.outboundQueue as unknown[]).push(makeChunk(streamId, nextTsn++));
      },
    };

    assert.equal(patchWeriftSctpInternals(sctp as never), true);

    const bulkCh = { id: 5, label: WEBRTC_BULK_CHANNEL, ordered: true, addBufferedAmount: () => {} };
    const fastCh = { id: 3, label: WEBRTC_FAST_CHANNEL, ordered: true, addBufferedAmount: () => {} };
    const rpcCh = { id: 1, label: WEBRTC_RPC_CHANNEL, ordered: true, addBufferedAmount: () => {} };

    const sctpTransport: Record<string, unknown> = {
      sctp,
      dataChannelId: 1,
      dataChannels: { 1: rpcCh, 3: fastCh, 5: bulkCh },
      dataChannelQueue: [
        [bulkCh, 51, Buffer.from("BULK-1")],
        [bulkCh, 51, Buffer.from("BULK-2")],
        [rpcCh, 51, Buffer.from('{"type":"pong","t":1}')],
        [fastCh, 51, Buffer.from('{"type":"pong","t":2}')],
        [bulkCh, 51, Buffer.from("BULK-3")],
      ],
      dataChannelFlush: async () => {},
    };
    patchWeriftSctpTransport(sctpTransport as never);

    // Step 1: While outboundQueue is at pause watermark (96), safeFlush MUST emit ONLY high-priority
    // pongs (hp-rpc pong + hp-fast pong) and keep bulk frames queued.
    await (sctpTransport.dataChannelFlush as () => Promise<void>)();
    assert.equal(flushedCalls.length, 2, "only hp-rpc pong and hp-fast pong may bypass at 96 chunks");
    assert.deepEqual(
      flushedCalls.map((c) => c.payload),
      ['{"type":"pong","t":1}', '{"type":"pong","t":2}'],
    );
    assert.equal((sctpTransport.dataChannelQueue as unknown[]).length, 3, "3 bulk frames remain paused");

    // Step 2: Run transmit(). Normal burst is 32 chunks -> outboundQueue drops from 98 to 66 (> 48),
    // then a second transmit after partial SACK frees cwnd drops it to <= 48 (STILL NOT 0!).
    await (sctp.transmit as () => Promise<void>)();
    // Simulate SACK freeing flightSize so next transmit drains below 48 (stopping on cwnd before 0).
    sctp.flightSize = 0;
    sctp.cwnd = 20 * EXPECTED_USERDATA_MTU; // drains 20 chunks: 66 -> 46 (<= 48, NOT 0!)
    await (sctp.transmit as () => Promise<void>)();

    // Allow queueMicrotask(__hpOnBulkResume) to run.
    await new Promise<void>((resolve) => setImmediate(resolve));

    const remainingBulkInDcQueue = (sctpTransport.dataChannelQueue as unknown[]).length;
    assert.equal(
      remainingBulkInDcQueue,
      0,
      `safeFlush MUST wake at outboundQueue <= ${HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS} (before hitting 0) and refill pipeline`,
    );
    assert.deepEqual(
      flushedCalls.slice(2).map((c) => c.payload),
      ["BULK-1", "BULK-2", "BULK-3"],
      "all queued bulk frames must seamlessly refill the SCTP outbound pipeline",
    );
    // Outbound queue NEVER had to drain to 0 to refill!
    assert.ok(
      (sctp.outboundQueue as unknown[]).length >= 40,
      `pipeline must stay filled without emptying to 0, got ${(sctp.outboundQueue as unknown[]).length}`,
    );
  });

  test("Regression 3 (True blackhole graceful shutdown): 0-byte stall past WEBRTC_DC_PROGRESS_STALL_MS invokes cleanup(..., true) -> drainControlChannel", async (t) => {
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 11, 23, 8, 15, 0) });

    const server = new WebRtcDirectServer({
      hostId: () => "host-b10-blackhole",
      onFrame: () => {},
      onClose: () => {},
      chunkedPut: {} as never,
      portalTickets: {} as never,
    });
    t.after(() => {
      server.stop();
      clock.reset();
    });

    const events: string[] = [];
    const rpcStateSub = makeSubscribable();
    let rpcClosed = false;
    let pcClosed = false;
    let cleanupGraceful: boolean | undefined;
    let cleanupReason: string | undefined;

    const fakeSctp: { __hpOnBulkResume?: () => void } = {
      __hpOnBulkResume: () => {},
    };
    const fakePc = {
      sctpTransport: { sctp: fakeSctp },
      close: async () => {
        pcClosed = true;
        events.push("pc.close");
      },
    };
    const fakeRpcDc = {
      label: WEBRTC_RPC_CHANNEL,
      readyState: "open",
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      bufferedAmountLow: makeSubscribable(),
      stateChanged: {
        subscribe(cb: (state: string) => void) {
          return rpcStateSub.subscribe(() => cb("closed"));
        },
      },
      send() {},
      close() {
        rpcClosed = true;
        fakeRpcDc.readyState = "closed";
        events.push("rpcDc.close");
        rpcStateSub.emit();
      },
    };
    const wedgedBulkDc = {
      label: WEBRTC_BULK_CHANNEL,
      readyState: "open" as const,
      // Permanently wedged above DC_HIGH_WATER (768 KiB) with 0 bytes ever draining!
      bufferedAmount: 768 * 1024,
      bufferedAmountLowThreshold: LOW_WATER_BYTES,
      bufferedAmountLow: makeSubscribable(),
      send() {},
      close() {},
    };

    const drainControlChannel = (
      server as unknown as { drainControlChannel: (pc: unknown, dc: unknown) => void }
    ).drainControlChannel.bind(server);

    const active = {
      peerId: "p-blackhole",
      deviceId: "viewer-bh",
      pc: fakePc,
      rpcDc: fakeRpcDc,
      fastDc: null,
      bulkDc: wedgedBulkDc,
      portalDc: null,
      fastRpcIds: new Set<string>(),
      closed: false,
      cleanup: (reason?: string, graceful = false) => {
        if (active.closed) return;
        active.closed = true;
        (active as unknown as { disposePortalBackpressure?: () => void }).disposePortalBackpressure?.();
        cleanupReason = reason;
        cleanupGraceful = graceful;
        if (graceful && fakeRpcDc.readyState === "open") {
          drainControlChannel(fakePc, fakeRpcDc);
        } else {
          void fakePc.close();
        }
      },
    };

    const peer = (
      server as unknown as {
        ensureControlPeer: (a: unknown, onDone: () => void) => import("../src/direct.ts").DirectPeer;
      }
    ).ensureControlPeer(active, () => {});

    peer.send({ type: "rpc_result", id: "r-stuck", result: { html: "S".repeat(64 * 1024) } });

    // At 5s (< 10s WEBRTC_DC_PROGRESS_STALL_MS), MUST NOT have killed yet.
    clock.tick(5_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(active.closed, false, "must not evict before WEBRTC_DC_PROGRESS_STALL_MS (10s)");

    // Advance past 10s stall threshold -> MUST trigger graceful cleanup via drainControlChannel!
    clock.tick(5_100);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(active.closed, true, "true 10s zero-progress blackhole must trigger cleanup");
    assert.equal(cleanupReason, "bulk send budget exceeded or stalled");
    assert.equal(cleanupGraceful, true, "bulk stall cleanup MUST pass graceful=true so peer sees immediate SCTP close");
    assert.equal(rpcClosed, true, "graceful cleanup must close rpcDc via drainControlChannel first");
    assert.equal(pcClosed, true, "pc.close() must follow rpcDc close");
    assert.deepEqual(events, ["rpcDc.close", "pc.close"]);
    assert.equal(fakeSctp.__hpOnBulkResume, undefined, "peer teardown must clear sctp.__hpOnBulkResume reference");

    // Verify BulkLane directly rejects with failure callback when ready() returns false.
    let directFailures = 0;
    const lane = new BulkLane(1024 * 1024, () => {
      directFailures += 1;
    });
    lane.push(["pkt-1"], 5, () => {}, async () => false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(directFailures, 1);

    // [QA P2-3] Verify stalled `hp-get` channel closes dc explicitly when drain fails!
    clock.reset();
    clock.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 11, 23, 8, 16, 0) });
    let getDcClosed = false;
    let streamDestroyed = false;
    const getMsgSub = makeSubscribable();
    let getMsgCb: ((raw: string) => void) | null = null;
    const fakeGetStream = {
      destroy() {
        streamDestroyed = true;
      },
      async *[Symbol.asyncIterator]() {
        yield Buffer.alloc(32 * 1024, 0x41);
        yield Buffer.alloc(32 * 1024, 0x42);
      },
    };
    const getServer = new WebRtcDirectServer({
      hostId: () => "host-get-stall",
      onFrame: () => {},
      onClose: () => {},
      chunkedPut: {} as never,
      portalTickets: {
        openDirectRead: async () => ({
          stream: fakeGetStream,
          size: 64 * 1024,
          mime: "text/html",
          start: 0,
          end: 64 * 1024 - 1,
        }),
      } as never,
    });
    const fakeGetDc = {
      label: "hp-get",
      readyState: "open",
      bufferedAmount: 768 * 1024, // wedged above DC_HIGH_WATER
      bufferedAmountLowThreshold: LOW_WATER_BYTES,
      bufferedAmountLow: makeSubscribable(),
      stateChanged: { subscribe: () => ({ unSubscribe: () => {} }) },
      onMessage: {
        subscribe(cb: (raw: string) => void) {
          getMsgCb = cb;
          return getMsgSub.subscribe(() => {});
        },
      },
      send() {},
      close() {
        getDcClosed = true;
        fakeGetDc.readyState = "closed";
      },
    };
    (getServer as unknown as { attachGetChannel: (dc: unknown, touch: () => void) => void }).attachGetChannel(
      fakeGetDc,
      () => {},
    );
    (getMsgCb as ((raw: string) => void) | null)?.(JSON.stringify({ type: "get", token: "tok-stall" }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    clock.tick(WEBRTC_DC_PROGRESS_STALL_MS + 100);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(streamDestroyed, true, "stalled hp-get must destroy ReadStream");
    assert.equal(getDcClosed, true, "stalled hp-get must explicitly close dc so client stops waiting immediately");
    getServer.stop();
  });
});
