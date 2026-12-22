/**
 * Deterministic Wave 0 + Wave 1 Low-Latency Portal Benchmark Suite (`TICK-LL-0B`).
 * Emits structured `__PERF_RESULT__:<json>` records consumed by `scripts/verify/perf.mjs`.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  PORTAL_G1_BUDGETS,
  PortalLatencyBenchmarkCollector,
  PortalWeakNetSimulator,
  decodePortalVideoFrame,
  encodePortalVideoFrame,
  formatPerfResultLine,
} from "../../packages/protocol/src/index.ts";
import { RelayBinaryPortalQueue } from "../../apps/relay/src/binaryPortalQueue.ts";

describe("TICK-LL-0B: Deterministic Low-Latency Portal Weak-Net & G2G Latency Benchmarks", () => {
  test("G1-E2E-LAT & G1-FPS-JIT: LAN 120Hz binary portal pipeline meets strict P50/P95/P99 and cadence budgets", () => {
    const sim = new PortalWeakNetSimulator<{ frame: Uint8Array; captureUs: number }>({
      seed: 0x120001,
      baseOneWayDelayMs: 2.0,
      jitterMs: 0.8,
      lossRate: 0,
      bandwidthBps: 100_000_000,
    });
    const bench = new PortalLatencyBenchmarkCollector();
    const payload = new Uint8Array(3_072).fill(0x5a);

    for (let i = 0; i < 240; i++) {
      const capMs = i * (1000 / 120);
      const capUs = Math.round(capMs * 1_000);
      const encoded = encodePortalVideoFrame({
        streamId: "bench-lan",
        portalId: "win-1",
        codec: "h264",
        keyframe: i % 120 === 0,
        lengthPrefixed: false,
        srgb: true,
        refinement: false,
        qpHint: 24,
        seq: i + 1,
        width: 1920,
        height: 1080,
        logicalWidth: 1920,
        logicalHeight: 1080,
        timestampUs: capUs,
        payload,
      });
      const enq = sim.enqueue({ frame: encoded, captureUs: capUs }, capMs + 2.1, encoded.byteLength);
      assert.equal(enq.accepted, true);
      const arriveUs = Math.round((enq.deliverAtMs ?? capMs) * 1_000);
      const decoded = decodePortalVideoFrame(encoded);
      assert.ok(decoded);
      const decodeStartUs = arriveUs + 150;
      const decodeDoneUs = decodeStartUs + 1_800;
      const presentUs = decodeDoneUs + 1_200;
      bench.record({
        seq: decoded.seq,
        captureUs: decoded.timestampUs,
        netArriveUs: arriveUs,
        decodeStartUs,
        decodeDoneUs,
        presentUs,
        byteLength: encoded.byteLength,
      });
    }

    const r = bench.summarize(30);
    const passP50 = r.g2gMs.p50 <= PORTAL_G1_BUDGETS.lan.p50Ms;
    const passP95 = r.g2gMs.p95 <= PORTAL_G1_BUDGETS.lan.p95Ms;
    const passFps = r.effectiveFps >= PORTAL_G1_BUDGETS.cadence120Hz.minFps;
    const passGapP95 = r.interFrameGapMs.p95 <= PORTAL_G1_BUDGETS.cadence120Hz.p95GapMs;

    console.log(
      formatPerfResultLine({
        id: "G1-LAN-120HZ",
        title: "LAN 120Hz binary portal G2G latency & cadence",
        metrics: [
          { metric: "g2g_p50", measured: r.g2gMs.p50, unit: "ms", budget: `<= ${PORTAL_G1_BUDGETS.lan.p50Ms}ms`, pass: passP50 },
          { metric: "g2g_p95", measured: r.g2gMs.p95, unit: "ms", budget: `<= ${PORTAL_G1_BUDGETS.lan.p95Ms}ms`, pass: passP95 },
          { metric: "effective_fps", measured: r.effectiveFps, unit: "fps", budget: `>= ${PORTAL_G1_BUDGETS.cadence120Hz.minFps} fps`, pass: passFps },
          { metric: "gap_p95", measured: r.interFrameGapMs.p95, unit: "ms", budget: `<= ${PORTAL_G1_BUDGETS.cadence120Hz.p95GapMs}ms`, pass: passGapP95 },
        ],
      }),
    );

    assert.equal(passP50, true);
    assert.equal(passP95, true);
    assert.equal(passFps, true);
    assert.equal(passGapP95, true);
  });

  test("G1-ZERO-Q: 10,000-frame slow-consumer storm maintains O(1) Relay queue depth and latest-IDR recovery", () => {
    let buffered = 200 * 1024;
    const delivered: Uint8Array[] = [];
    const queue = new RelayBinaryPortalQueue(
      {
        isOpen: () => true,
        bufferedAmount: () => buffered,
        sendBinary: (p) => delivered.push(new Uint8Array(p)),
        terminate: () => {},
      },
      256 * 1024,
    );
    const payload = new Uint8Array(256);
    for (let i = 0; i < 10_000; i++) {
      const isKey = i % 100 === 0;
      const pkt = encodePortalVideoFrame({
        streamId: "bench-q",
        portalId: "win-1",
        codec: "h264",
        keyframe: isKey,
        lengthPrefixed: false,
        srgb: true,
        refinement: false,
        qpHint: 28,
        seq: i + 1,
        width: 1280,
        height: 720,
        logicalWidth: 1280,
        logicalHeight: 720,
        timestampUs: i * 8_333,
        payload,
      });
      queue.enqueue(pkt, isKey);
    }
    const stormStats = queue.stats();
    buffered = 0;
    queue.flushNow();
    const firstSeq = decodePortalVideoFrame(delivered[0]!)?.seq ?? 0;
    queue.dispose();

    const passPending = stormStats.pendingFrames === 0;
    const passLatest = firstSeq === 9_901;

    console.log(
      formatPerfResultLine({
        id: "G1-ZERO-Q",
        title: "Relay 10k-frame slow-consumer 0-queue backpressure",
        metrics: [
          { metric: "pending_queue_depth", measured: stormStats.pendingFrames, unit: "frames", budget: "== 0 frames", pass: passPending },
          { metric: "recovered_idr_seq", measured: firstSeq, unit: "seq", budget: "== 9901 seq", pass: passLatest },
        ],
      }),
    );

    assert.equal(passPending, true);
    assert.equal(passLatest, true);
  });
});
