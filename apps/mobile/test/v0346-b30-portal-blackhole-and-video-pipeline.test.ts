/**
 * Permanent deterministic regression suite for B-13 & R-02 Mobile Portal low-latency upgrades:
 * 1. B-13 Input Lane Decoupling & Blackhole Root-Cause Fix (`MobilePortalInputLaneController` +
 *    `MobilePortalInputWatch`): interactive inputs preempt frame ACKs, resolved RPCs confirm
 *    immediately (no false 1.8-2.6s blackhole under 1Hz pulse drift or host rehome reset), and
 *    genuine silent blackholes trigger automatic bypass + deterministic discrete input recovery.
 * 2. B-13 Slow-Network Backpressure Governance (`MobileRelayPortalFrameCoalescer` +
 *    `MobilePortalAdaptiveQualityController`): O(1) raster coalescing + keyframe-safe video
 *    backpressure dropping far below 16 MiB + smooth quality step-down and recovery.
 * 3. R-02 Zero-Reencode URI Pool (`MobilePortalFrameUriPool`) & H.264/HEVC Hardware Video
 *    Decode Pipeline (`decodeMobileRelayBinaryPackets`, `MobilePortalVideoDecoderController`):
 *    decodes `video/h264` & `video/hevc` `PKV2` frames when enabled, eliminates redundant Base64
 *    re-encoding via WeakMap & Blob object URLs, smoothly degrades to `raster_binary` on error,
 *    and reports truthful FPS + `decodeMode` telemetry.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

installMobileTsxHooks({
  namespace: "hp-b30-portal-video",
  stubs: {},
});

const {
  PORTAL_BACKPRESSURE_CRITICAL_BYTES,
  PORTAL_BACKPRESSURE_HIGH_WATER_BYTES,
  PORTAL_INPUT_BLACKHOLE_MS,
  encodePortalVideoFrame,
} = await import("@herdr-pocket/protocol");
const { MobilePortalInputWatch } = await import("../src/lib/portalFreezeWatch.ts");
const { MobilePortalInputLaneController } = await import("../src/lib/mobilePortalInputLane.ts");
const {
  MobileRelayPortalFrameCoalescer,
  decodeMobileRelayBinaryPackets,
} = await import("../src/lib/mobileRelayBinaryPortal.ts");
const {
  MobilePortalAdaptiveQualityController,
  MobilePortalFrameUriPool,
  MobilePortalVideoDecoderController,
  detectMobilePortalVideoCapabilities,
} = await import("../src/lib/mobilePortalVideoPipeline.ts");

type PortalFramePayload = import("@herdr-pocket/protocol").PortalFramePayload;
type PortalInputAction = import("@herdr-pocket/protocol").PortalInputAction;
type ServerFrame = import("@herdr-pocket/protocol").ServerFrame;
type MobilePortalBackpressureEvent = import("../src/lib/mobileRelayBinaryPortal.ts").MobilePortalBackpressureEvent;
type MobilePortalDecodeTelemetrySnapshot = import("../src/lib/mobilePortalVideoPipeline.ts").MobilePortalDecodeTelemetrySnapshot;

function makeBytes(len: number, seed: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) out[i] = (seed + i * 31) & 0xff;
  return out;
}

describe("B-13: Mobile Portal Input Lane Decoupling, Blackhole Elimination & 16 MiB Backpressure Guard", () => {
  test("1. Interactive inputs preempt & defer frame ACKs, confirm on RPC resolution, and survive host watcher rehome pulse reset", async () => {
    let clock = 10_000;
    const events: string[] = [];
    let resolveInteractive!: () => void;

    const iw = new MobilePortalInputWatch({ portalId: "ptl-b13" });
    const lane = new MobilePortalInputLaneController({
      now: () => clock,
      inputWatch: () => iw,
      sendRpc: (inp, opts) => {
        events.push(`rpc:${inp.type}:${opts.priority}:${opts.inputSeq ?? 0}`);
        return new Promise((resolve) => {
          resolveInteractive = () => resolve({});
        });
      },
      sendAckRpc: async (seq) => {
        events.push(`ack:${seq}`);
      },
    });

    // Dispatch an interactive click while frames arrive and try to ACK seq 10, 11, 12
    const clickP = lane.dispatchInput({ type: "pointer", action: "click", nx: 0.4, ny: 0.6, button: "left" });
    lane.enqueueFrameAck(10);
    lane.enqueueFrameAck(11);
    lane.enqueueFrameAck(12);

    // Interactive RPC must be on the wire immediately; frame ACKs MUST yield until click finishes
    assert.deepEqual(events, ["rpc:pointer:interactive:1"]);
    assert.equal(lane.stats.ackDeferredByInteractive >= 1, true);
    assert.equal(lane.stats.ackSent, 0);

    // Complete click RPC -> confirms seq 1 authoritatively even BEFORE any 1Hz portal_pulse arrives,
    // then immediately flushes ONLY the coalesced latest frame ACK (seq 12)!
    resolveInteractive();
    await clickP;
    await Promise.resolve();
    assert.deepEqual(events, ["rpc:pointer:interactive:1", "ack:12"]);

    // Advance 2.5s without any portal_pulse -> ZERO false-positive input_blackhole!
    clock += 2_500;
    assert.equal(iw.evaluate(clock).blackhole, false);
    assert.equal(iw.isBypassActive, false);

    // Simulate hostd watcher rehome resetting host pulse.inputSeq from 4 -> 0 -> 1
    iw.recordPulseInputSeq(4);
    iw.recordInputDispatched(clock); // sentSeq = 2
    iw.recordRpcConfirmed(2);
    iw.recordPulseInputSeq(0); // watcher recreated on host!
    iw.recordPulseInputSeq(1);
    clock += 3_000;
    assert.equal(iw.evaluate(clock).blackhole, false, "host watcher pulse.inputSeq reset after rehome must never false-trigger blackhole");

    lane.close();
  });

  test("2. Genuine silent blackhole (>=1.8s hanging input) evicts direct link and retries the stalled discrete click cleanly", async () => {
    let clock = 50_000;
    const sent: Array<{ input: PortalInputAction; seq?: number }> = [];
    const recovered: string[] = [];
    const resolvers: Array<() => void> = [];

    let lane!: InstanceType<typeof MobilePortalInputLaneController>;
    const iw = new MobilePortalInputWatch({
      portalId: "ptl-real-bh",
      onBypassFallback: (reason) => {
        lane.handleBlackholeBypass(reason);
      },
    });
    lane = new MobilePortalInputLaneController({
      now: () => clock,
      inputWatch: () => iw,
      sendRpc: (input, opts) => {
        sent.push({ input, seq: opts.inputSeq });
        return new Promise((resolve) => {
          resolvers.push(() => resolve({}));
        });
      },
      sendAckRpc: async () => {},
      onRecoverBlackhole: (reason) => {
        recovered.push(reason);
      },
    });

    // Click hangs silently on wedged direct channel
    const firstClick = lane.dispatchInput({ type: "key", key: "Enter", action: "press" });
    assert.equal(sent.length, 1);

    clock += PORTAL_INPUT_BLACKHOLE_MS;
    const verdict = iw.evaluate(clock);
    assert.equal(verdict.blackhole, true);
    assert.equal(verdict.bypassActive, true);
    assert.equal(recovered.length, 1);
    assert.equal(sent.length, 2, "must automatically retry stalled discrete input once on recovery path");
    assert.equal(sent[1]!.input.type, "key");

    // Fallback retry succeeds -> clears blackhole state immediately
    resolvers[1]!();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(iw.isBypassActive, false);

    // Clean up hung first promise
    resolvers[0]!();
    await firstClick;
    lane.close();
  });

  test("3. Slow-network coalescer sheds frames well below 16 MiB and adaptive controller steps down & recovers", () => {
    const delivered: ServerFrame[] = [];
    const bpEvents: MobilePortalBackpressureEvent[] = [];
    const flushHolder: { cb: (() => void) | null } = { cb: null };

    const coalescer = new MobileRelayPortalFrameCoalescer({
      onFrame: (f) => delivered.push(f),
      scheduleFlush: (cb) => {
        flushHolder.cb = cb;
        return () => {
          flushHolder.cb = null;
        };
      },
      acceptVideoFrames: true,
      maxPendingBytes: 128 * 1024,
      criticalBytes: 256 * 1024,
      onBackpressure: (ev) => bpEvents.push(ev),
    });

    // Push 100 KiB keyframe + 3x 100 KiB delta frames before flush -> critical threshold sheds stale deltas & requests keyframe
    const makeVideoPkt = (seq: number, keyframe: boolean, bytes: number) =>
      encodePortalVideoFrame({
        streamId: "s-vid",
        portalId: "ptl-slow",
        seq,
        codec: "h264",
        keyframe,
        lengthPrefixed: false,
        srgb: true,
        refinement: false,
        timestampUs: seq * 33_000,
        width: 1280,
        height: 720,
        logicalWidth: 1280,
        logicalHeight: 720,
        qpHint: 28,
        payload: makeBytes(bytes, seq),
      });

    coalescer.ingestBinary(makeVideoPkt(1, true, 100 * 1024));
    coalescer.ingestBinary(makeVideoPkt(2, false, 100 * 1024));
    coalescer.ingestBinary(makeVideoPkt(3, false, 100 * 1024)); // crosses 256 KiB critical!

    assert.ok(coalescer.stats().pendingBytes < PORTAL_BACKPRESSURE_HIGH_WATER_BYTES);
    assert.ok(coalescer.stats().pressureDrops > 0);
    assert.equal(bpEvents.some((e) => e.critical && e.requestKeyframe), true);

    // Fresh IDR keyframe arrives cleanly and supersedes prior stale slices
    coalescer.ingestBinary(makeVideoPkt(4, true, 80 * 1024));
    flushHolder.cb?.();
    assert.equal(delivered.length, 1);
    assert.equal((delivered[0] as { event?: { seq?: number; keyframe?: boolean } }).event?.seq, 4);
    assert.equal((delivered[0] as { event?: { keyframe?: boolean } }).event?.keyframe, true);

    // Adaptive quality controller degrades on critical pressure and steps back up after clean windows
    let clock = 1_000;
    const adaptive = new MobilePortalAdaptiveQualityController({ now: () => clock });
    const degraded = adaptive.observeWindow({
      pendingBytes: PORTAL_BACKPRESSURE_CRITICAL_BYTES,
      droppedFrames: 5,
      deliveredFrames: 4,
      rttMs: 700,
      presetMaxWidth: 1920,
      presetQuality: 86,
      presetFps: 30,
    });
    assert.equal(degraded.changed, true);
    assert.ok(degraded.config.level >= 2);
    assert.ok(degraded.config.maxWidth < 1920 && degraded.config.fps < 30);

    // 4 consecutive clean windows step quality back up smoothly
    let recovered = false;
    for (let i = 0; i < 6; i += 1) {
      clock += 3_000;
      const step = adaptive.observeWindow({
        pendingBytes: 0,
        droppedFrames: 0,
        deliveredFrames: 20,
        rttMs: 35,
        presetMaxWidth: 1920,
        presetQuality: 86,
        presetFps: 30,
      });
      if (step.changed && step.reason === "network_recovered") recovered = true;
    }
    assert.equal(recovered, true);
  });
});

describe("R-02: Zero-Reencode URI Pool & H.264/HEVC Hardware Video Decode Pipeline + Telemetry", () => {
  test("1. decodeMobileRelayBinaryPackets decodes H.264 & HEVC PKV2 zero-copy when acceptVideoFrames=true while keeping legacy default safe", () => {
    const h264Payload = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e, 0x99]);
    const hevcPayload = new Uint8Array([0, 0, 0, 5, 0x40, 0x01, 0x0c, 0x01, 0xff]);
    const h264Pkt = encodePortalVideoFrame({
      streamId: "s-v1",
      portalId: "ptl-v",
      seq: 7,
      codec: "h264",
      keyframe: true,
      lengthPrefixed: false,
      srgb: true,
      refinement: false,
      timestampUs: 700_000,
      width: 1920,
      height: 1080,
      logicalWidth: 960,
      logicalHeight: 540,
      qpHint: 24,
      payload: h264Payload,
    });
    const hevcPkt = encodePortalVideoFrame({
      streamId: "s-v2",
      portalId: "ptl-v",
      seq: 8,
      codec: "hevc",
      keyframe: false,
      lengthPrefixed: true,
      srgb: true,
      refinement: false,
      timestampUs: 733_000,
      width: 1920,
      height: 1080,
      logicalWidth: 960,
      logicalHeight: 540,
      qpHint: 26,
      payload: hevcPayload,
    });

    // Legacy default preserves compatibility for <Image>-only callers
    assert.equal(decodeMobileRelayBinaryPackets(h264Pkt).length, 0);

    // Hardware/WebView pipeline opt-in decodes zero-copy video frames with exact bitstream format
    const dH264 = decodeMobileRelayBinaryPackets(h264Pkt, { acceptVideoFrames: true });
    assert.equal(dH264.length, 1);
    assert.equal(dH264[0]!.event.mime, "video/h264");
    assert.equal(dH264[0]!.event.streamFormat, "annexb");
    assert.equal(dH264[0]!.event.keyframe, true);
    assert.deepEqual(dH264[0]!.event.rawBytes, h264Payload);

    const dHevc = decodeMobileRelayBinaryPackets(hevcPkt, { acceptVideoFrames: true });
    assert.equal(dHevc.length, 1);
    assert.equal(dHevc[0]!.event.mime, "video/hevc");
    assert.equal(dHevc[0]!.event.streamFormat, "hvcc");
    assert.equal(dHevc[0]!.event.keyframe, false);
    assert.deepEqual(dHevc[0]!.event.rawBytes, hevcPayload);
  });

  test("2. MobilePortalFrameUriPool avoids redundant Base64 re-encoding via WeakMap cache and manages Blob object URL revocation", () => {
    const raw = makeBytes(256, 7);
    const created: string[] = [];
    const revoked: string[] = [];
    let serial = 0;

    // Blob URL path (Web / HarmonyOS WebView): ZERO Base64 encoding + deterministic revocation
    const blobPool = new MobilePortalFrameUriPool({
      useBlobUrls: true,
      createObjectURL: () => {
        const u = `blob:portal-frame-${++serial}`;
        created.push(u);
        return u;
      },
      revokeObjectURL: (u) => revoked.push(u),
    });
    const u1 = blobPool.resolve({ mime: "image/jpeg", data: "", rawBytes: raw });
    const u2 = blobPool.resolve({ mime: "image/jpeg", data: "", rawBytes: raw });
    assert.equal(u1, "blob:portal-frame-1");
    assert.equal(u2, u1, "same rawBytes reference must hit WeakMap cache with zero re-encoding");
    assert.equal(blobPool.stats().blobUrlCount, 1);
    assert.equal(blobPool.stats().cacheHits, 1);
    assert.equal(blobPool.stats().encodeCount, 0);

    blobPool.pruneUnusedBlobUrls(new Set());
    assert.deepEqual(revoked, ["blob:portal-frame-1"]);

    // Base64 path (React Native): WeakMap caches encoded data URI across fullscreen/rotation re-seeds
    const rnPool = new MobilePortalFrameUriPool({ useBlobUrls: false });
    const b1 = rnPool.resolve({ mime: "image/jpeg", data: "", rawBytes: raw });
    const b2 = rnPool.resolve({ mime: "image/jpeg", data: "", rawBytes: raw });
    assert.ok(b1 && b1.startsWith("data:image/jpeg;base64,"));
    assert.equal(b2, b1);
    assert.equal(rnPool.stats().encodeCount, 1);
    assert.equal(rnPool.stats().cacheHits, 1);
  });

  test("3. MobilePortalVideoDecoderController gates initial IDR, decodes HW H.264, degrades smoothly to raster_binary on failure, and emits telemetry", async () => {
    let clock = 20_000;
    const fallbacks: string[] = [];
    const keyframes: string[] = [];
    const telemetry: MobilePortalDecodeTelemetrySnapshot[] = [];
    let shouldFailDecode = false;

    const caps = detectMobilePortalVideoCapabilities({
      hasVideoDecoder: true,
      hasNativeHwVideoView: false,
      hasBlobObjectUrl: true,
    });
    assert.equal(caps.decodeMode, "webcodecs_hw");
    assert.deepEqual(caps.codecs, ["h264", "hevc"]);

    const ctrl = new MobilePortalVideoDecoderController({
      capabilities: caps,
      now: () => clock,
      decodeHardwareFrame: () => !shouldFailDecode,
      onFallbackToRaster: (r) => fallbacks.push(r),
      onRequestKeyframe: (r) => keyframes.push(r),
      onTelemetry: (s) => telemetry.push(s),
    });

    const mkFrame = (seq: number, keyframe: boolean, codec: "h264" | "jpeg" = "h264"): PortalFramePayload => ({
      portalId: "ptl-v",
      seq,
      mime: codec === "h264" ? "video/h264" : "image/jpeg",
      codec,
      keyframe,
      data: "",
      rawBytes: makeBytes(64, seq),
      width: 1280,
      height: 720,
      at: clock,
    });

    // Delta before initial IDR -> dropped cleanly + requests IDR keyframe
    assert.equal(await ctrl.ingestFrame(mkFrame(1, false, "h264")), "dropped_awaiting_keyframe");
    assert.equal(keyframes.length, 1);

    // IDR + delta succeed on HW pipeline
    assert.equal(await ctrl.ingestFrame(mkFrame(2, true, "h264")), "decoded_video");
    clock += 33;
    assert.equal(await ctrl.ingestFrame(mkFrame(3, false, "h264")), "decoded_video");
    assert.equal(ctrl.decodeMode, "webcodecs_hw");
    assert.ok(ctrl.snapshot(clock).fps >= 2);
    assert.ok(telemetry.length >= 1);
    assert.equal(telemetry[0]!.decodeMode, "webcodecs_hw");

    // 2 consecutive HW decode failures -> automatic smooth downgrade to raster_binary
    shouldFailDecode = true;
    await ctrl.ingestFrame(mkFrame(4, true, "h264"));
    await ctrl.ingestFrame(mkFrame(5, true, "h264"));
    assert.equal(ctrl.decodeMode, "raster_binary");
    assert.equal(fallbacks.length, 1);
    assert.deepEqual(ctrl.advertisedVideoCodecs, []);

    // Raster JPEG frame continues seamlessly after fallback
    clock += 50;
    assert.equal(await ctrl.ingestFrame(mkFrame(6, true, "jpeg")), "use_raster");
    assert.equal(ctrl.snapshot(clock).codec, "jpeg");
  });
});
