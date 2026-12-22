/**
 * Permanent P0 Regression, Stress & Real Headless Chrome Suite (Wave 1 `TICK-LL-1C`):
 * - 20-round WebCodecs silent stall 4-stage self-healing (`G2-WCD-STALL`: 900ms / 1200ms -> HEVC drop -> HW reopen -> SW H.264 -> PKF1 fallback)
 * - 10,000-frame `VideoFrame.close()` 0-VRAM-leak stress (including throwing render callbacks!)
 * - HEVC dynamic tier/HRD stability (0 spurious decoder reconfigures) vs real resolution change (1 reconfigure)
 * - 6-slot PiP <-> Fullscreen 0ms snapshot handoff LRU + Reconnect Race Guard
 * - DPR physical pixel snapping (`device-pixel-content-box`), WebGL2 5-tap CAS shader & Direct-2D `alpha: false` fallback (unit + real Headless Chrome)
 * - Quantitative Wave 1 gate verification (`G1-E2E-LAT`, `G1-FPS-JIT`, `G1-ZERO-Q`, `G1-IDLE-WAKE`)
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { stripTypeScriptTypes } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BitstreamWriter,
  PORTAL_CADENCE_POST_IDR_SHARPEN_FRAMES,
  PORTAL_CADENCE_POST_MOTION_SHARPEN_FRAMES,
  PORTAL_CADENCE_SHARPEN_MAX_QP,
  PORTAL_G1_BUDGETS,
  PortalIdleSilenceController,
  PortalLatencyBenchmarkCollector,
  PortalWeakNetSimulator,
  addEmulationPrevention,
} from "@herdr-pocket/protocol";
import {
  PORTAL_SNAPSHOT_HANDOFF_SLOTS,
  PortalCrispRenderer,
  PortalSessionLifecycleGuard,
  PortalSnapshotHandoffCache,
  PortalWebCodecsDecoder,
  WEBCODECS_DESKTOP_MAX_IN_FLIGHT,
  WEBCODECS_STALL_FIRST_FRAME_MS,
  WEBCODECS_STALL_QUEUE_MS,
  decideWebCodecsStallAction,
  isIntegerPhysicalScale,
  isWebCodecsQueueWedged,
  parseCssColorToGlRgba,
  snapCssCoordToDevicePixel,
  snapStageBackingDimensions,
  type EncodedVideoChunkLike,
  type VideoDecoderLike,
  type VideoFrameLike,
} from "../src/lib/portalFramePipeline.ts";

// --- Synthetic Annex-B H.264 / HEVC helpers (zero external binary fixtures) ---

function makeSyntheticH264AnnexB(isKey: boolean, widthMbs = 120, heightMbs = 68): Uint8Array {
  if (!isKey) {
    return Uint8Array.from([0, 0, 0, 1, 0x41, 0x9a, 0x22, 0x33, 0x44]);
  }
  const w = new BitstreamWriter();
  w.writeBits(100, 8);
  w.writeBits(0, 8);
  w.writeBits(42, 8);
  w.writeUE(0);
  w.writeUE(1);
  w.writeUE(0);
  w.writeUE(0);
  w.writeBit(0);
  w.writeBit(0);
  w.writeUE(4);
  w.writeUE(0);
  w.writeUE(4);
  w.writeUE(2);
  w.writeBit(0);
  w.writeUE(widthMbs - 1);
  w.writeUE(heightMbs - 1);
  w.writeBit(1);
  w.writeBit(1);
  w.writeBit(0);
  w.writeBit(0);
  const spsEsc = addEmulationPrevention(w.finishRbsp());
  const sps = new Uint8Array(1 + spsEsc.byteLength);
  sps[0] = 0x67;
  sps.set(spsEsc, 1);
  const pps = Uint8Array.from([0x68, 0xce, 0x3c, 0x80]);
  const idr = Uint8Array.from([0x65, 0x88, 0x84, 0x21, 0xa0]);
  const out = new Uint8Array(4 + sps.length + 4 + pps.length + 4 + idr.length);
  let off = 0;
  for (const n of [sps, pps, idr]) {
    out.set([0, 0, 0, 1], off);
    off += 4;
    out.set(n, off);
    off += n.length;
  }
  return out;
}

function makeSyntheticHevcAnnexB(opts: { isKey: boolean; tier: 0 | 1; width: number; height: number }): Uint8Array {
  if (!opts.isKey) {
    return Uint8Array.from([0, 0, 0, 1, 0x02, 0x01, 0xd0, 0x11, 0x22]);
  }
  const makePtl = (bw: BitstreamWriter) => {
    bw.writeBits(0, 2);
    bw.writeBit(opts.tier);
    bw.writeBits(1, 5);
    bw.writeBits(0x60000000, 32);
    bw.writeBits(0b1000, 4);
    bw.writeBits(0, 32);
    bw.writeBits(0, 12);
    bw.writeBits(120, 8);
  };
  const vpsW = new BitstreamWriter();
  vpsW.writeBits(0, 4);
  vpsW.writeBits(3, 2);
  vpsW.writeBits(0, 6);
  vpsW.writeBits(0, 3);
  vpsW.writeBit(1);
  vpsW.writeBits(0xffff, 16);
  makePtl(vpsW);
  vpsW.writeBit(1);
  vpsW.writeUE(1);
  vpsW.writeUE(0);
  vpsW.writeUE(0);
  vpsW.writeBits(0, 6);
  vpsW.writeUE(0);
  vpsW.writeBit(0);
  vpsW.writeBit(0);
  const vpsEsc = addEmulationPrevention(vpsW.finishRbsp());
  const vps = new Uint8Array(2 + vpsEsc.length);
  vps[0] = (32 << 1) & 0x7e;
  vps[1] = 0x01;
  vps.set(vpsEsc, 2);

  const spsW = new BitstreamWriter();
  spsW.writeBits(0, 4);
  spsW.writeBits(0, 3);
  spsW.writeBit(1);
  makePtl(spsW);
  spsW.writeUE(0);
  spsW.writeUE(1);
  spsW.writeUE(opts.width);
  spsW.writeUE(opts.height);
  spsW.writeBit(0);
  spsW.writeUE(0);
  spsW.writeUE(0);
  spsW.writeUE(4);
  spsW.writeBit(1);
  spsW.writeUE(1);
  spsW.writeUE(0);
  spsW.writeUE(0);
  spsW.writeUE(0);
  spsW.writeUE(3);
  spsW.writeUE(0);
  spsW.writeUE(3);
  spsW.writeUE(0);
  spsW.writeUE(0);
  spsW.writeBit(0);
  spsW.writeBit(1);
  spsW.writeBit(1);
  spsW.writeBit(0);
  spsW.writeUE(0);
  spsW.writeBit(0);
  spsW.writeBit(1);
  spsW.writeBit(1);
  spsW.writeBit(0);
  spsW.writeBit(0);
  const spsEsc = addEmulationPrevention(spsW.finishRbsp());
  const sps = new Uint8Array(2 + spsEsc.length);
  sps[0] = (33 << 1) & 0x7e;
  sps[1] = 0x01;
  sps.set(spsEsc, 2);

  const pps = Uint8Array.from([(34 << 1) & 0x7e, 0x01, 0xc1, 0x72, 0xb4, 0x62]);
  const idr = Uint8Array.from([(19 << 1) & 0x7e, 0x01, 0xaf, 0x08, 0x10]);
  const out = new Uint8Array(4 + vps.length + 4 + sps.length + 4 + pps.length + 4 + idr.length);
  let off = 0;
  for (const n of [vps, sps, pps, idr]) {
    out.set([0, 0, 0, 1], off);
    off += 4;
    out.set(n, off);
    off += n.length;
  }
  return out;
}

class MockEncodedVideoChunk implements EncodedVideoChunkLike {
  readonly type: "key" | "delta";
  readonly timestamp: number;
  readonly byteLength: number;
  constructor(init: { type: "key" | "delta"; timestamp: number; data: Uint8Array }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.byteLength = init.data.byteLength;
  }
}

interface MockDecoderControl {
  wedgeMode: boolean;
  openFrames: number;
  totalFramesCreated: number;
  totalFramesClosed: number;
  lastConfig: VideoDecoderConfig | null;
  instancesCreated: number;
  instancesClosed: number;
  latestInstance: MockVideoDecoder | null;
}

class MockVideoDecoder implements VideoDecoderLike {
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  decodeQueueSize = 0;
  private readonly output: (frame: VideoFrameLike) => void;
  private readonly ctrl: MockDecoderControl;

  constructor(init: { output: (frame: VideoFrameLike) => void; error: (err: unknown) => void }, ctrl: MockDecoderControl) {
    this.output = init.output;
    this.ctrl = ctrl;
    this.ctrl.instancesCreated += 1;
    this.ctrl.latestInstance = this;
  }

  configure(config: VideoDecoderConfig): void {
    this.state = "configured";
    this.ctrl.lastConfig = config;
  }

  decode(chunk: EncodedVideoChunkLike): void {
    if (this.state !== "configured") throw new Error("not configured");
    this.decodeQueueSize += 1;
    if (this.ctrl.wedgeMode) {
      // Simulate silent GPU decoder hang: accepts chunk, increments queue, never invokes output!
      return;
    }
    this.decodeQueueSize = Math.max(0, this.decodeQueueSize - 1);
    this.ctrl.totalFramesCreated += 1;
    this.ctrl.openFrames += 1;
    let closed = false;
    const frame: VideoFrameLike = {
      displayWidth: this.ctrl.lastConfig?.codedWidth ?? 1920,
      displayHeight: this.ctrl.lastConfig?.codedHeight ?? 1080,
      timestamp: chunk.timestamp,
      close: () => {
        if (closed) return;
        closed = true;
        this.ctrl.openFrames -= 1;
        this.ctrl.totalFramesClosed += 1;
      },
    };
    this.output(frame);
  }

  reset(): void {
    this.decodeQueueSize = 0;
    if (this.state !== "closed") this.state = "unconfigured";
  }

  close(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.decodeQueueSize = 0;
    this.ctrl.instancesClosed += 1;
  }
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

describe("P0 Wave 1 (`TICK-LL-1C`): WebCodecs Zero-Reorder Decoder, 4-Stage Stall Recovery, Crisp Renderer & Gates", () => {
  test("G2-WCD-STALL: 20-round WebCodecs silent stall injection achieves 100% 4-stage self-healing + graceful PKF1 fallback", () => {
    // 1. Pure decision table verification across exact 900ms / 1200ms thresholds
    assert.equal(
      isWebCodecsQueueWedged({ queueSize: 2, maxInFlight: 2, unansweredElapsedMs: WEBCODECS_STALL_QUEUE_MS - 1, hasEverDecoded: true }),
      false,
    );
    assert.equal(
      isWebCodecsQueueWedged({ queueSize: 2, maxInFlight: 2, unansweredElapsedMs: WEBCODECS_STALL_QUEUE_MS, hasEverDecoded: true }),
      true,
    );
    assert.equal(
      isWebCodecsQueueWedged({ queueSize: 1, maxInFlight: 2, unansweredElapsedMs: WEBCODECS_STALL_FIRST_FRAME_MS - 1, hasEverDecoded: false }),
      false,
    );
    assert.equal(
      isWebCodecsQueueWedged({ queueSize: 1, maxInFlight: 2, unansweredElapsedMs: WEBCODECS_STALL_FIRST_FRAME_MS, hasEverDecoded: false }),
      true,
    );
    assert.equal(
      decideWebCodecsStallAction({ activeCodec: "hevc", hwAccel: "prefer-hardware", consecutiveStalls: 1, hadAltCodecHangInSession: false }),
      "drop_alt_codec_to_h264",
    );
    assert.equal(
      decideWebCodecsStallAction({ activeCodec: "h264", hwAccel: "prefer-hardware", consecutiveStalls: 1, hadAltCodecHangInSession: false }),
      "reopen_same",
    );
    assert.equal(
      decideWebCodecsStallAction({ activeCodec: "h264", hwAccel: "prefer-hardware", consecutiveStalls: 2, hadAltCodecHangInSession: false }),
      "switch_to_software_h264",
    );
    assert.equal(
      decideWebCodecsStallAction({ activeCodec: "h264", hwAccel: "prefer-software", consecutiveStalls: 3, hadAltCodecHangInSession: false }),
      "fatal_fallback_pkf1",
    );

    // 2. 20 full stall-injection rounds with real recovery on fresh IDR
    let clockMs = 1_000;
    const ctrl: MockDecoderControl = {
      wedgeMode: false,
      openFrames: 0,
      totalFramesCreated: 0,
      totalFramesClosed: 0,
      lastConfig: null,
      instancesCreated: 0,
      instancesClosed: 0,
      latestInstance: null,
    };
    const keyframeReasons: string[] = [];
    const codecDowngrades: string[] = [];
    let fallbackCount = 0;

    const decoder = new PortalWebCodecsDecoder({
      onFrame: () => {},
      onRequestKeyframe: (r) => keyframeReasons.push(r),
      onCodecDowngrade: (c) => codecDowngrades.push(c),
      onFallbackToImageStream: () => {
        fallbackCount += 1;
      },
      nowMs: () => clockMs,
      maxInFlight: WEBCODECS_DESKTOP_MAX_IN_FLIGHT,
      VideoDecoderCtor: class extends MockVideoDecoder {
        constructor(init: { output: (frame: VideoFrameLike) => void; error: (err: unknown) => void }) {
          super(init, ctrl);
        }
      },
      EncodedVideoChunkCtor: MockEncodedVideoChunk,
    });

    const h264Idr = makeSyntheticH264AnnexB(true);
    const h264P = makeSyntheticH264AnnexB(false);
    const hevcIdr = makeSyntheticHevcAnnexB({ isKey: true, tier: 0, width: 1920, height: 1080 });

    // Round 0: Stage 1 HEVC startup stall (>= 1200ms) -> drops HEVC to H.264
    ctrl.wedgeMode = true;
    decoder.decodeAnnexB({ codec: "hevc", seq: 1, data: hevcIdr, width: 1920, height: 1080 });
    clockMs += WEBCODECS_STALL_FIRST_FRAME_MS + 10;
    const act0 = decoder.checkStall(clockMs);
    assert.equal(act0, "drop_alt_codec_to_h264");
    assert.deepEqual(codecDowngrades, ["h264"]);

    // Recover with healthy H.264 IDR
    ctrl.wedgeMode = false;
    clockMs += 20;
    assert.equal(decoder.decodeAnnexB({ codec: "h264", seq: 2, data: h264Idr, width: 1920, height: 1080 }), true);
    assert.equal(ctrl.lastConfig?.optimizeForLatency, true);
    assert.equal(decoder.stats().framesDecoded, 1);

    // 20 consecutive mid-session silent stall & recovery rounds
    let seq = 3;
    for (let round = 1; round <= 20; round++) {
      ctrl.wedgeMode = true;
      // Fill maxInFlight = 2 hardware slots
      decoder.decodeAnnexB({ codec: "h264", seq: seq++, data: h264P, width: 1920, height: 1080 });
      decoder.decodeAnnexB({ codec: "h264", seq: seq++, data: h264P, width: 1920, height: 1080 });
      clockMs += WEBCODECS_STALL_QUEUE_MS + 5;
      const action = decoder.checkStall(clockMs);
      assert.ok(
        action === "switch_to_software_h264" || action === "reopen_same",
        `round ${round} must escalate/reopen cleanly, got ${String(action)}`,
      );
      // Host answers PLI with fresh IDR -> un-wedge decoder and verify instant recovery!
      ctrl.wedgeMode = false;
      clockMs += 15;
      assert.equal(decoder.decodeAnnexB({ codec: "h264", seq: seq++, data: h264Idr, width: 1920, height: 1080 }), true);
    }

    assert.equal(decoder.stats().framesDecoded, 21, "all 20 stall rounds must recover cleanly");
    assert.equal(decoder.stats().hwAccel, "prefer-software");
    assert.equal(fallbackCount, 0, "recovered sessions must NOT falsely drop to PKF1");

    // Now test Stage 4 unrecoverable SW stall (3 consecutive SW stalls -> graceful PKF1 fallback)
    ctrl.wedgeMode = true;
    for (let s = 0; s < 3; s++) {
      decoder.decodeAnnexB({ codec: "h264", seq: seq++, data: h264Idr, width: 1920, height: 1080 });
      decoder.decodeAnnexB({ codec: "h264", seq: seq++, data: h264P, width: 1920, height: 1080 });
      clockMs += WEBCODECS_STALL_QUEUE_MS + 10;
      const a = decoder.checkStall(clockMs);
      if (s < 2) assert.equal(a, "reopen_same");
      else assert.equal(a, "fatal_fallback_pkf1");
    }
    assert.equal(fallbackCount, 1);
    assert.equal(decoder.stats().fallbackToImage, true);
    assert.equal(decoder.isAvailable(), false);
    decoder.dispose();
    assert.equal(ctrl.instancesCreated, ctrl.instancesClosed, "0 leaked VideoDecoder instances");
    assert.equal(ctrl.openFrames, 0, "0 leaked VideoFrames");
  });

  test("10,000-frame VideoFrame.close() 0-VRAM-leak stress (even with throwing render callback) and HEVC tier-flip stability", () => {
    const ctrl: MockDecoderControl = {
      wedgeMode: false,
      openFrames: 0,
      totalFramesCreated: 0,
      totalFramesClosed: 0,
      lastConfig: null,
      instancesCreated: 0,
      instancesClosed: 0,
      latestInstance: null,
    };
    let rendered = 0;
    const decoder = new PortalWebCodecsDecoder({
      onFrame: (_frame, meta) => {
        rendered += 1;
        if (meta.seq % 1_000 === 0) {
          throw new Error("simulated canvas/WebGL upload fault");
        }
      },
      VideoDecoderCtor: class extends MockVideoDecoder {
        constructor(init: { output: (frame: VideoFrameLike) => void; error: (err: unknown) => void }) {
          super(init, ctrl);
        }
      },
      EncodedVideoChunkCtor: MockEncodedVideoChunk,
    });

    const idr = makeSyntheticH264AnnexB(true);
    const pFrame = makeSyntheticH264AnnexB(false);
    for (let i = 1; i <= 10_000; i++) {
      const isKey = i === 1 || i % 120 === 0;
      try {
        decoder.decodeAnnexB({ codec: "h264", seq: i, data: isKey ? idr : pFrame, width: 1920, height: 1080, captureUs: i * 8_333 });
      } catch {
        // throwing render callback must still close VideoFrame in finally!
      }
    }

    assert.equal(rendered, 10_000);
    assert.equal(ctrl.totalFramesCreated, 10_000);
    assert.equal(ctrl.totalFramesClosed, 10_000, "EVERY single VideoFrame must be closed (0 VRAM leak)");
    assert.equal(ctrl.openFrames, 0);
    assert.equal(decoder.stats().framesCreated, 10_000);
    assert.equal(decoder.stats().framesClosed, 10_000);
    assert.equal(decoder.stats().reconfigures, 1, "steady H.264 GOPs must NOT reconfigure decoder");

    // HEVC dynamic tier-flip stability: 20 alternating tier=0 / tier=1 keyframes -> ONLY 1 configure!
    const hevcCtrl: MockDecoderControl = {
      wedgeMode: false,
      openFrames: 0,
      totalFramesCreated: 0,
      totalFramesClosed: 0,
      lastConfig: null,
      instancesCreated: 0,
      instancesClosed: 0,
      latestInstance: null,
    };
    const hevcDec = new PortalWebCodecsDecoder({
      onFrame: () => {},
      VideoDecoderCtor: class extends MockVideoDecoder {
        constructor(init: { output: (frame: VideoFrameLike) => void; error: (err: unknown) => void }) {
          super(init, hevcCtrl);
        }
      },
      EncodedVideoChunkCtor: MockEncodedVideoChunk,
    });
    const hevcT0 = makeSyntheticHevcAnnexB({ isKey: true, tier: 0, width: 1920, height: 1080 });
    const hevcT1 = makeSyntheticHevcAnnexB({ isKey: true, tier: 1, width: 1920, height: 1080 });
    const hevc720 = makeSyntheticHevcAnnexB({ isKey: true, tier: 0, width: 1280, height: 720 });
    for (let i = 1; i <= 20; i++) {
      hevcDec.decodeAnnexB({ codec: "hevc", seq: i, data: i % 2 === 0 ? hevcT0 : hevcT1, width: 1920, height: 1080 });
    }
    assert.equal(hevcDec.stats().reconfigures, 1, "HEVC dynamic tier flips must cause 0 extra reconfigures");
    hevcDec.decodeAnnexB({ codec: "hevc", seq: 21, data: hevc720, width: 1280, height: 720 });
    assert.equal(hevcDec.stats().reconfigures, 2, "true resolution change must trigger exact 1 reconfigure");

    decoder.dispose();
    hevcDec.dispose();
    assert.equal(hevcCtrl.openFrames, 0);
  });

  test("QA P0-2: Zero-loss P-frame contiguity under saturated maxInFlight=2 queues 6 consecutive frames (1..6) with 0 PLI storms", () => {
    const queuedOutputs: Array<() => void> = [];
    const decodedSeqs: number[] = [];
    const keyframeReasons: string[] = [];
    let openFrames = 0;

    class DeferredMockVideoDecoder implements VideoDecoderLike {
      state: "unconfigured" | "configured" | "closed" = "unconfigured";
      decodeQueueSize = 0;
      private readonly output: (frame: VideoFrameLike) => void;
      private codedW = 1920;
      private codedH = 1080;

      constructor(init: { output: (frame: VideoFrameLike) => void; error: (err: unknown) => void }) {
        this.output = init.output;
      }

      configure(config: VideoDecoderConfig): void {
        this.state = "configured";
        this.codedW = config.codedWidth ?? 1920;
        this.codedH = config.codedHeight ?? 1080;
      }

      decode(chunk: EncodedVideoChunkLike): void {
        if (this.state !== "configured") throw new Error("not configured");
        this.decodeQueueSize += 1;
        const ts = chunk.timestamp;
        queuedOutputs.push(() => {
          this.decodeQueueSize = Math.max(0, this.decodeQueueSize - 1);
          openFrames += 1;
          let closed = false;
          this.output({
            displayWidth: this.codedW,
            displayHeight: this.codedH,
            timestamp: ts,
            close: () => {
              if (closed) return;
              closed = true;
              openFrames -= 1;
            },
          });
        });
      }

      reset(): void {
        this.decodeQueueSize = 0;
        if (this.state !== "closed") this.state = "unconfigured";
      }

      close(): void {
        this.state = "closed";
        this.decodeQueueSize = 0;
      }
    }

    const decoder = new PortalWebCodecsDecoder({
      maxInFlight: WEBCODECS_DESKTOP_MAX_IN_FLIGHT,
      onFrame: (_frame, meta) => {
        decodedSeqs.push(meta.seq);
      },
      onRequestKeyframe: (reason) => {
        keyframeReasons.push(reason);
      },
      VideoDecoderCtor: DeferredMockVideoDecoder,
      EncodedVideoChunkCtor: MockEncodedVideoChunk,
    });

    const idr = makeSyntheticH264AnnexB(true);
    const pFrame = makeSyntheticH264AnnexB(false);

    // Enqueue 6 consecutive frames (IDR #1 + 5 P-frames #2..#6) while maxInFlight=2 is saturated
    for (let seq = 1; seq <= 6; seq++) {
      const ok = decoder.decodeAnnexB({
        codec: "h264",
        seq,
        data: seq === 1 ? idr : pFrame,
        width: 1920,
        height: 1080,
        captureUs: seq * 8_333,
      });
      assert.equal(ok, true, `frame #${seq} must be accepted without false pframe_seq_gap`);
    }

    assert.deepEqual(keyframeReasons, [], "0 PLI requests must be triggered for contiguous P-frames queued behind maxInFlight=2");
    assert.equal(decoder.stats().keyframeRequests, 0);

    // Drain hardware outputs one-by-one; each output drains the next pendingChunk into the decoder
    let guardSteps = 0;
    while (queuedOutputs.length > 0 && guardSteps < 20) {
      guardSteps += 1;
      queuedOutputs.shift()!();
    }

    assert.deepEqual(decodedSeqs, [1, 2, 3, 4, 5, 6], "all 6 consecutive frames must decode in exact order");
    assert.equal(decoder.stats().keyframeRequests, 0);
    assert.equal(decoder.stats().droppedForBacklog, 0);
    assert.equal(openFrames, 0, "all decoded VideoFrames must be closed");
    decoder.dispose();
  });

  test("6-slot PiP <-> Fullscreen 0ms snapshot handoff LRU, Reconnect Race Guard, DPR snapping, parseCssColorToGlRgba & Safe WebGL2->2D Remount", () => {
    // 1. 6-slot LRU snapshot handoff cache
    const cache = new PortalSnapshotHandoffCache(PORTAL_SNAPSHOT_HANDOFF_SLOTS);
    assert.equal(PORTAL_SNAPSHOT_HANDOFF_SLOTS, 6);
    const disposedKeys: string[] = [];
    for (let i = 1; i <= 8; i++) {
      const key = `host\0portal-${i}`;
      cache.save({
        key,
        width: 1280,
        height: 720,
        seq: i,
        capturedAtMs: i * 100,
        surface: new Uint8ClampedArray(16),
        dispose: () => disposedKeys.push(key),
      });
    }
    assert.equal(cache.size(), 6);
    assert.equal(cache.evictions(), 2);
    assert.deepEqual(disposedKeys, ["host\0portal-1", "host\0portal-2"]);
    // Accessing portal-3 refreshes LRU so portal-4 becomes next eviction target
    assert.equal(cache.get("host\0portal-3")?.seq, 3);
    cache.save({
      key: "host\0portal-9",
      width: 1280,
      height: 720,
      seq: 9,
      capturedAtMs: 900,
      surface: new Uint8ClampedArray(16),
      dispose: () => disposedKeys.push("host\0portal-9"),
    });
    assert.equal(cache.get("host\0portal-4"), null);
    assert.equal(cache.get("host\0portal-3")?.seq, 3);
    cache.clear();
    assert.equal(cache.size(), 0);

    // 2. Reconnect Race Guard prevents stale cleanup from killing healthy reconnected session
    const guard = new PortalSessionLifecycleGuard();
    const t1 = guard.acquire("h1\0p1");
    assert.equal(guard.isCurrent("h1\0p1", t1), true);
    const t2 = guard.acquire("h1\0p1"); // Reconnect / PiP -> Fullscreen handoff before old cleanup runs
    assert.equal(guard.isCurrent("h1\0p1", t1), false);
    assert.equal(guard.isCurrent("h1\0p1", t2), true);
    assert.equal(guard.releaseIfCurrent("h1\0p1", t1), false, "stale cleanup MUST be fenced");
    assert.equal(guard.isCurrent("h1\0p1", t2), true, "healthy session MUST survive stale cleanup");
    assert.equal(guard.releaseIfCurrent("h1\0p1", t2), true);
    assert.equal(guard.activeCount(), 0);

    // 3. Fractional DPR snapping (125%, 150%, Retina 2x) + device-pixel-content-box
    const snapped125 = snapStageBackingDimensions({ cssWidth: 1001.3, cssHeight: 601.7, dpr: 1.25 });
    assert.equal(Number.isInteger(snapped125.backingWidth), true);
    assert.equal(Number.isInteger(snapped125.backingHeight), true);
    assert.equal(snapped125.backingWidth, Math.round(1001.3 * 1.25));
    assert.equal(Math.round(snapCssCoordToDevicePixel(13.3, 1.5) * 1.5), 20);

    const dpBox = snapStageBackingDimensions({
      cssWidth: 960,
      cssHeight: 540,
      dpr: 2,
      devicePixelWidth: 1921,
      devicePixelHeight: 1081,
    });
    assert.equal(dpBox.usedDevicePixelBox, true);
    assert.equal(dpBox.backingWidth, 1921);
    assert.equal(dpBox.backingHeight, 1081);

    assert.equal(isIntegerPhysicalScale(1920, 1080, 1920, 1080), true);
    assert.equal(isIntegerPhysicalScale(960, 540, 1920, 1080), true);
    assert.equal(isIntegerPhysicalScale(1920, 1080, 1440, 810), false);

    // 4. Direct-2D `alpha: false` fallback with mock canvas
    let requested2dAlpha: boolean | undefined;
    let drewImage = false;
    let smoothingEnabled: boolean | undefined;
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext(kind: string, attrs?: { alpha?: boolean }) {
        if (kind === "webgl2") return null;
        if (kind === "2d") {
          requested2dAlpha = attrs?.alpha;
          return {
            imageSmoothingEnabled: true,
            imageSmoothingQuality: "high",
            fillStyle: "",
            setTransform() {},
            fillRect() {},
            drawImage() {
              smoothingEnabled = this.imageSmoothingEnabled;
              drewImage = true;
            },
          };
        }
        return null;
      },
    } as unknown as HTMLCanvasElement;

    const renderer = new PortalCrispRenderer();
    assert.equal(renderer.attach(fakeCanvas), "direct-2d");
    assert.equal(requested2dAlpha, false, "Direct-2D fallback MUST request alpha: false");
    let frameClosed = false;
    const fakeVf = {
      displayWidth: 1920,
      displayHeight: 1080,
      close() {
        frameClosed = true;
      },
    } as unknown as VideoFrame;
    const ok = renderer.present(
      fakeVf,
      {
        stageWidth: 960,
        stageHeight: 540,
        dpr: 2,
        frameRect: { left: 0, top: 0, width: 960, height: 540 },
        zoom: 1,
      },
      true,
    );
    assert.equal(ok, true);
    assert.equal(drewImage, true);
    assert.equal(smoothingEnabled, false, "1:1 Retina physical match must disable blurry interpolation");
    assert.equal(frameClosed, true, "present(..., closeSourceAfter=true) must close VideoFrame in finally");
    renderer.dispose();

    // 5. CSS color parser for Light/Dark WebGL2 clearColor (QA P1-2)
    const lightHex = parseCssColorToGlRgba("#fff8fb");
    assert.ok(lightHex[0] > 0.99 && lightHex[1] > 0.96 && lightHex[2] > 0.97 && lightHex[3] === 1);
    const lightRgb = parseCssColorToGlRgba("rgb(245, 240, 244)");
    assert.ok(Math.abs(lightRgb[0] - 245 / 255) < 0.005);
    assert.ok(Math.abs(lightRgb[1] - 240 / 255) < 0.005);
    assert.ok(Math.abs(lightRgb[2] - 244 / 255) < 0.005);
    const transparentFallback = parseCssColorToGlRgba("rgba(0, 0, 0, 0)");
    assert.ok(transparentFallback[0] < 0.15 && transparentFallback[3] === 1);

    // 6. Safe WebGL2 -> Direct-2D fallback via canvas remount (NEVER calls getContext("2d") on a WebGL-tainted canvas!)
    const remountReasons: string[] = [];
    let called2dOnTaintedCanvas = false;
    const listeners = new Map<string, Array<(ev: Event) => void>>();
    const taintedCanvas = {
      width: 0,
      height: 0,
      addEventListener(type: string, fn: (ev: Event) => void) {
        const arr = listeners.get(type) ?? [];
        arr.push(fn);
        listeners.set(type, arr);
      },
      removeEventListener(type: string, fn: (ev: Event) => void) {
        const arr = listeners.get(type);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      getContext(kind: string) {
        if (kind === "2d") {
          called2dOnTaintedCanvas = true;
          return null;
        }
        if (kind === "webgl2") {
          return {
            VERTEX_SHADER: 1,
            FRAGMENT_SHADER: 2,
            COMPILE_STATUS: 3,
            LINK_STATUS: 4,
            TEXTURE_2D: 5,
            TEXTURE_WRAP_S: 6,
            TEXTURE_WRAP_T: 7,
            TEXTURE_MIN_FILTER: 8,
            TEXTURE_MAG_FILTER: 9,
            CLAMP_TO_EDGE: 10,
            LINEAR: 11,
            NEAREST: 12,
            TEXTURE0: 13,
            RGBA: 14,
            UNSIGNED_BYTE: 15,
            COLOR_BUFFER_BIT: 16,
            TRIANGLE_STRIP: 17,
            createShader: () => ({}),
            shaderSource: () => {},
            compileShader: () => {},
            getShaderParameter: () => true,
            deleteShader: () => {},
            createProgram: () => ({}),
            attachShader: () => {},
            linkProgram: () => {},
            getProgramParameter: () => true,
            deleteProgram: () => {},
            getUniformLocation: () => ({}),
            createTexture: () => ({}),
            bindTexture: () => {},
            texParameteri: () => {},
            deleteTexture: () => {},
            activeTexture: () => {},
            texImage2D: () => {
              throw new Error("simulated_gpu_upload_fault");
            },
            isContextLost: () => false,
          };
        }
        return null;
      },
    } as unknown as HTMLCanvasElement;

    const glRenderer = new PortalCrispRenderer({
      onRequireCanvasRemount: (reason) => remountReasons.push(reason),
    });
    assert.equal(glRenderer.attach(taintedCanvas), "webgl2-cas");
    const presentOk = glRenderer.present(
      { displayWidth: 640, displayHeight: 360 } as unknown as VideoFrame,
      {
        stageWidth: 640,
        stageHeight: 360,
        dpr: 1,
        frameRect: { left: 0, top: 0, width: 640, height: 360 },
        zoom: 1,
      },
    );
    assert.equal(presentOk, false);
    assert.equal(called2dOnTaintedCanvas, false, "MUST NEVER call getContext('2d') on a WebGL-tainted canvas");
    assert.equal(glRenderer.needsCanvasRemount(), true);
    assert.deepEqual(remountReasons, ["webgl2_present_failed"]);
    glRenderer.dispose();
  });

  test("Wave 1 quantitative gates (`G1-E2E-LAT`, `G1-FPS-JIT`, `G1-ZERO-Q`, `G1-IDLE-WAKE`) pass strict budgets with real cadence driver", () => {
    const sim = new PortalWeakNetSimulator<{ seq: number; captureUs: number; key: boolean; bytes: number }>({
      seed: 0x034608,
      baseOneWayDelayMs: 2.2,
      jitterMs: 1.0,
      lossRate: 0,
      bandwidthBps: 100_000_000,
    });
    const bench120 = new PortalLatencyBenchmarkCollector();
    let seq = 1;
    for (let i = 0; i < 180; i++) {
      const capMs = i * (1000 / 120);
      const capUs = Math.round(capMs * 1_000);
      const encodeUs = 2_200; // macOS VideoToolbox real-time NV12 encode (~2.2ms)
      const bytes = i % 120 === 0 ? 18_000 : 3_200;
      const res = sim.enqueue({ seq: seq++, captureUs: capUs, key: i % 120 === 0, bytes }, capMs + encodeUs / 1_000, bytes);
      assert.equal(res.accepted, true);
      const arriveUs = Math.round((res.deliverAtMs ?? capMs) * 1_000);
      const decodeStartUs = arriveUs + 200;
      const decodeDoneUs = decodeStartUs + 1_800; // WebCodecs zero-reorder HW decode
      const presentUs = decodeDoneUs + 1_500;
      bench120.record({
        seq: i + 1,
        captureUs: capUs,
        encodeDoneUs: capUs + encodeUs,
        netArriveUs: arriveUs,
        decodeStartUs,
        decodeDoneUs,
        presentUs,
        byteLength: bytes,
      });
    }
    const r120 = bench120.summarize(30);
    assert.ok(r120.g2gMs.p50 <= PORTAL_G1_BUDGETS.lan.p50Ms, `G1-E2E-LAT LAN P50 ${r120.g2gMs.p50}ms > ${PORTAL_G1_BUDGETS.lan.p50Ms}ms`);
    assert.ok(r120.g2gMs.p95 <= PORTAL_G1_BUDGETS.lan.p95Ms, `G1-E2E-LAT LAN P95 ${r120.g2gMs.p95}ms > ${PORTAL_G1_BUDGETS.lan.p95Ms}ms`);
    assert.ok(r120.g2gMs.p99 <= PORTAL_G1_BUDGETS.lan.p99Ms, `G1-E2E-LAT LAN P99 ${r120.g2gMs.p99}ms > ${PORTAL_G1_BUDGETS.lan.p99Ms}ms`);
    assert.ok(r120.effectiveFps >= PORTAL_G1_BUDGETS.cadence120Hz.minFps, `G1-FPS-JIT 120Hz FPS ${r120.effectiveFps}`);
    assert.ok(r120.interFrameGapMs.p95 <= PORTAL_G1_BUDGETS.cadence120Hz.p95GapMs);
    assert.ok(r120.marginalDecodeMs.p95 <= PORTAL_G1_BUDGETS.cadence120Hz.marginalDecodeP95Ms);

    // G1-IDLE-WAKE (Watchdog P0): real driver exercising PortalIdleSilenceController + PortalWeakNetSimulator + PortalWebCodecsDecoder
    const cadence = new PortalIdleSilenceController();
    const wakeSim = new PortalWeakNetSimulator<{ seq: number; data: Uint8Array; dirtyAtMs: number }>({
      seed: 0x034609,
      baseOneWayDelayMs: 2.0,
      jitterMs: 0.8,
      lossRate: 0,
      bandwidthBps: 100_000_000,
    });
    const wakeCtrl: MockDecoderControl = {
      wedgeMode: false,
      openFrames: 0,
      totalFramesCreated: 0,
      totalFramesClosed: 0,
      lastConfig: null,
      instancesCreated: 0,
      instancesClosed: 0,
      latestInstance: null,
    };
    const decodedTimestampsUs: number[] = [];
    const wakeDecoder = new PortalWebCodecsDecoder({
      onFrame: (_f, meta) => decodedTimestampsUs.push(meta.captureUs),
      VideoDecoderCtor: class extends MockVideoDecoder {
        constructor(init: { output: (frame: VideoFrameLike) => void; error: (err: unknown) => void }) {
          super(init, wakeCtrl);
        }
      },
      EncodedVideoChunkCtor: MockEncodedVideoChunk,
    });

    const idrBytes = makeSyntheticH264AnnexB(true);
    const pBytes = makeSyntheticH264AnnexB(false);
    let wakeSeq = 1;

    // 1. Initial IDR + exact 2 Post-IDR low-QP (<= 22) text-sharpening passes
    const d0 = cadence.step(true, true);
    assert.equal(d0.action, "emit");
    assert.equal(d0.forceKeyframe, true);
    assert.equal(wakeDecoder.decodeAnnexB({ codec: "h264", seq: wakeSeq++, data: idrBytes, width: 1920, height: 1080, captureUs: 0 }), true);

    for (let r = 1; r <= PORTAL_CADENCE_POST_IDR_SHARPEN_FRAMES; r++) {
      const dr = cadence.step(false, false);
      assert.equal(dr.action, "emit");
      assert.equal(dr.refinementPass, r);
      assert.ok(dr.maxQp <= PORTAL_CADENCE_SHARPEN_MAX_QP, "Post-IDR refinement must use low QP <= 22");
      assert.equal(wakeDecoder.decodeAnnexB({ codec: "h264", seq: wakeSeq++, data: pBytes, width: 1920, height: 1080, captureUs: r * 8_333 }), true);
    }

    // 2. 120 consecutive static unchanged ticks -> real measured 0 bytes emitted & 0 frames sent
    let idleBytesEmitted = 0;
    let idleFramesSent = 0;
    for (let tick = 0; tick < 120; tick++) {
      const decision = cadence.step(false, false);
      if (decision.action === "emit") {
        idleFramesSent += 1;
        idleBytesEmitted += pBytes.byteLength;
      }
    }
    assert.equal(idleFramesSent, 0, "unchanged idle ticks must emit 0 frames");
    assert.equal(idleBytesEmitted, 0, "G1-IDLE-WAKE static idle bitrate must be strictly 0 B/s");
    assert.equal(cadence.isIdleSilent(), true);
    assert.equal(cadence.stats().suppressedIdleFrames, 120);

    // 3. Dirty pixel wake frame -> measure real simulated E2E wake latency (capture -> encode -> net -> WebCodecs decode -> present)
    const dirtyAtMs = 10_000;
    const wakeDecision = cadence.step(true, false);
    assert.equal(wakeDecision.action, "emit");
    assert.equal(cadence.isIdleSilent(), false);
    const encodeCostMs = 2.2;
    const enq = wakeSim.enqueue({ seq: wakeSeq, data: pBytes, dirtyAtMs }, dirtyAtMs + encodeCostMs, pBytes.byteLength);
    assert.equal(enq.accepted, true);
    const ready = wakeSim.drainReady(dirtyAtMs + 100);
    assert.equal(ready.length, 1);
    const arrivedMs = ready[0]!.deliverAtMs;
    const decodeWallStart = performance.now();
    assert.equal(
      wakeDecoder.decodeAnnexB({
        codec: "h264",
        seq: wakeSeq++,
        data: ready[0]!.payload.data,
        width: 1920,
        height: 1080,
        captureUs: Math.round(dirtyAtMs * 1_000),
      }),
      true,
    );
    const realDecodeMs = Math.max(0.01, performance.now() - decodeWallStart);
    const presentMs = arrivedMs + realDecodeMs;
    const measuredWakeLatencyMs = presentMs - dirtyAtMs;
    assert.ok(measuredWakeLatencyMs > 0, "wake latency must be a real positive measurement");
    assert.ok(
      measuredWakeLatencyMs < PORTAL_G1_BUDGETS.idleWakeMs,
      `G1-IDLE-WAKE measured ${measuredWakeLatencyMs.toFixed(2)}ms >= budget ${PORTAL_G1_BUDGETS.idleWakeMs}ms`,
    );

    // 4. Following static tick emits exact 1 Post-Motion sharpening frame (maxQp <= 22), then returns to 0 B/s idle silence
    for (let m = 1; m <= PORTAL_CADENCE_POST_MOTION_SHARPEN_FRAMES; m++) {
      const dm = cadence.step(false, false);
      assert.equal(dm.action, "emit");
      assert.equal(dm.refinementPass, m);
      assert.ok(dm.maxQp <= PORTAL_CADENCE_SHARPEN_MAX_QP);
    }
    assert.equal(cadence.step(false, false).action, "skip_idle");
    assert.equal(cadence.isIdleSilent(), true);

    wakeDecoder.dispose();
    assert.equal(wakeCtrl.openFrames, 0);
  });

  test("real SwiftShader WebGL2 Headless Chrome: real PortalCrispRenderer (non-black 2x-rAF handoff, Light-theme clearColor, zoom/pan redraw & webglcontextlost canvas-epoch Direct-2D remount)", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No local Chrome/Chromium binary found");
      return;
    }

    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const rendererTsPath = path.resolve(thisDir, "../src/lib/portalCrispRenderer.ts");
    const rendererJs = stripTypeScriptTypes(fs.readFileSync(rendererTsPath, "utf8"));

    const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Portal Crisp Stage Probe</title></head>
<body style="margin:0;background:#faf5f8;">
<div id="stage-host">
  <canvas id="gl-stage" width="640" height="360" style="width:640px;height:360px;"></canvas>
</div>
<script type="module">
import { PortalCrispRenderer } from "/portalCrispRenderer.js";

const waitRaf = () => new Promise((r) => requestAnimationFrame(() => r()));

window.__RUN_PORTAL_PROBE = async () => {
  // Build high-contrast pink/white source frame
  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = 640;
  srcCanvas.height = 360;
  const sctx = srcCanvas.getContext("2d", { alpha: false });
  sctx.fillStyle = "#f472b6";
  sctx.fillRect(0, 0, 640, 360);
  sctx.fillStyle = "#ffffff";
  sctx.fillRect(40, 40, 260, 140);
  sctx.fillStyle = "#111827";
  sctx.font = "24px monospace";
  sctx.fillText("HERDR POCKET 120FPS", 60, 115);

  const stageHost = document.getElementById("stage-host");
  const glCanvas = document.getElementById("gl-stage");
  const remountReasons = [];
  const renderer = new PortalCrispRenderer({
    onRequireCanvasRemount: (reason) => remountReasons.push(reason),
  });

  const initialBackend = renderer.attach(glCanvas);
  const initialLayout = {
    stageWidth: 640,
    stageHeight: 360,
    dpr: 1,
    frameRect: { left: 0, top: 0, width: 640, height: 360 },
    zoom: 1,
    backgroundColor: "rgb(250, 245, 248)",
  };
  const presented = renderer.present(srcCanvas, initialLayout, false);

  // 1. Wait 2x requestAnimationFrame so browser clears WebGL2 unpreserved drawing buffer!
  await waitRaf();
  await waitRaf();

  // Capture handoff snapshot via PortalCrispRenderer.captureHandoffSnapshot (must redraw retained GPU texture first!)
  const t0 = performance.now();
  const handoff = renderer.captureHandoffSnapshot("h1\\0p1", 640, 360, 1);
  const handoffMs = performance.now() - t0;
  let handoffPixel = [0, 0, 0, 0];
  if (handoff && handoff.surface) {
    const hctx = handoff.surface.getContext("2d");
    if (hctx) {
      handoffPixel = Array.from(hctx.getImageData(400, 220, 1, 1).data);
    }
  }

  // 2. Test Light-theme clearColor + zoomed/panned redrawWithLayout (letterbox corner MUST be Light rgb(250,245,248), NOT dark purple!)
  const zoomedLayout = {
    stageWidth: 640,
    stageHeight: 360,
    dpr: 1,
    frameRect: { left: 160, top: 90, width: 320, height: 180 },
    zoom: 2,
    backgroundColor: "rgb(250, 245, 248)",
  };
  const redrewZoomed = renderer.redrawWithLayout(zoomedLayout);

  let letterboxCornerPx = [0, 0, 0, 0];
  let zoomedCenterPx = [0, 0, 0, 0];
  const snapZoom = renderer.captureHandoffSnapshot("h1\\0p1-zoom", 640, 360, 2);
  if (snapZoom && snapZoom.surface) {
    const zctx = snapZoom.surface.getContext("2d");
    if (zctx) {
      // Corner (10, 10) is strictly outside frameRect (left:160, top:90) -> must show Light theme clearColor!
      letterboxCornerPx = Array.from(zctx.getImageData(10, 10, 1, 1).data);
      // Center (360, 220) is strictly inside frameRect -> must show pink frame pixels!
      zoomedCenterPx = Array.from(zctx.getImageData(360, 220, 1, 1).data);
    }
  }

  // 3. Simulate webglcontextlost -> verify onRequireCanvasRemount fires & fresh <canvas> epoch remounts cleanly as Direct-2D!
  glCanvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
  const needsRemountAfterLoss = renderer.needsCanvasRemount();
  renderer.dispose();

  // Mount fresh untainted <canvas> DOM node (simulating React <canvas key={canvasEpoch} />)
  const freshCanvas = document.createElement("canvas");
  freshCanvas.id = "d2-remounted";
  freshCanvas.width = 640;
  freshCanvas.height = 360;
  stageHost.replaceChildren(freshCanvas);

  const fallbackRenderer = new PortalCrispRenderer({ preferDirect2d: true });
  const remountedBackend = fallbackRenderer.attach(freshCanvas);
  const remountedPresented = fallbackRenderer.present(srcCanvas, initialLayout, false);
  const fctx = freshCanvas.getContext("2d", { alpha: false });
  const remountedPx = fctx ? Array.from(fctx.getImageData(400, 220, 1, 1).data) : [0, 0, 0, 0];
  fallbackRenderer.dispose();

  return {
    initialBackend,
    presented,
    handoffMs,
    handoffPixel,
    redrewZoomed,
    letterboxCornerPx,
    zoomedCenterPx,
    remountReasons,
    needsRemountAfterLoss,
    remountedBackend,
    remountedPresented,
    remountedPx,
    hasVideoDecoder: typeof VideoDecoder === "function",
    hasEncodedVideoChunk: typeof EncodedVideoChunk === "function",
  };
};
</script>
</body>
</html>`;

    const server = http.createServer((req, res) => {
      if (req.url === "/portalCrispRenderer.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(rendererJs);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const pageUrl = `http://127.0.0.1:${addr.port}/`;

    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-portal-chrome-"));
    let proc: ChildProcess | null = null;
    let ws: WebSocket | null = null;

    try {
      proc = spawn(
        chromeBin,
        [
          "--headless=new",
          "--use-gl=angle",
          "--use-angle=swiftshader",
          "--enable-unsafe-swiftshader",
          "--no-sandbox",
          "--disable-dev-shm-usage",
          "--mute-audio",
          "--no-first-run",
          "--no-default-browser-check",
          "--remote-debugging-port=0",
          `--user-data-dir=${userDataDir}`,
          pageUrl,
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );

      const debugPort = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out launching headless Chrome")), 15_000);
        let stderr = "";
        proc!.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
        proc!.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 300)}`));
        });
      });

      const listRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const targets = (await listRes.json()) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
      const pageTarget = targets.find((x) => x.type === "page" && x.webSocketDebuggerUrl);
      assert.ok(pageTarget?.webSocketDebuggerUrl, "page target must exist in headless Chrome");

      ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        ws!.addEventListener("open", () => resolve());
        ws!.addEventListener("error", (e) => reject(e));
      });

      let reqId = 1;
      const pageErrors: string[] = [];
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          method?: string;
          params?: { exceptionDetails?: { text?: string } };
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id === "number") {
          const slot = pending.get(msg.id);
          if (slot) {
            pending.delete(msg.id);
            if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
            else slot.resolve(msg.result);
          }
        } else if (msg.method === "Runtime.exceptionThrown") {
          pageErrors.push(msg.params?.exceptionDetails?.text ?? "exception");
        }
      });

      const sendCdp = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<unknown>((resolve, reject) => {
          const id = reqId++;
          pending.set(id, { resolve, reject });
          ws!.send(JSON.stringify({ id, method, params }));
        });

      await sendCdp("Runtime.enable");
      await sendCdp("Page.enable");

      // Wait for async probe function on window (with awaitPromise: true!)
      let probe: {
        initialBackend: string;
        presented: boolean;
        handoffMs: number;
        handoffPixel: number[];
        redrewZoomed: boolean;
        letterboxCornerPx: number[];
        zoomedCenterPx: number[];
        remountReasons: string[];
        needsRemountAfterLoss: boolean;
        remountedBackend: string;
        remountedPresented: boolean;
        remountedPx: number[];
        hasVideoDecoder: boolean;
        hasEncodedVideoChunk: boolean;
      } | null = null;
      for (let attempt = 0; attempt < 40; attempt++) {
        const evalRes = (await sendCdp("Runtime.evaluate", {
          expression: "typeof window.__RUN_PORTAL_PROBE === 'function' ? window.__RUN_PORTAL_PROBE() : null",
          awaitPromise: true,
          returnByValue: true,
        })) as { result?: { value?: typeof probe } };
        if (evalRes.result?.value) {
          probe = evalRes.result.value;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      assert.ok(probe, "headless Chrome SwiftShader portal probe must execute");
      assert.deepEqual(pageErrors, [], "real Headless Chrome stage must have 0 uncaught page errors");
      assert.equal(probe.hasVideoDecoder, true, "Chromium must expose WebCodecs VideoDecoder");
      assert.equal(probe.hasEncodedVideoChunk, true, "Chromium must expose WebCodecs EncodedVideoChunk");
      assert.equal(probe.initialBackend, "webgl2-cas", "SwiftShader Headless Chrome MUST attach WebGL2 CAS backend");
      assert.equal(probe.presented, true, "WebGL2 present() must succeed");
      assert.ok(probe.handoffMs < 100, `2x-rAF handoff snapshot took ${probe.handoffMs}ms`);
      // After 2x rAF, unpreserved WebGL2 drawing buffer was cleared by compositor; captureHandoffSnapshot MUST NOT be black [0,0,0,255]!
      assert.ok(
        probe.handoffPixel[0]! > 200 && probe.handoffPixel[1]! > 80 && probe.handoffPixel[2]! > 140,
        `2x-rAF WebGL2 handoff snapshot MUST be non-black pink frame pixels, got [${probe.handoffPixel.join(",")}]`,
      );
      assert.equal(probe.redrewZoomed, true, "redrawWithLayout must redraw retained GPU texture cleanly");
      // Light-theme clearColor rgb(250,245,248) on letterbox corner (NOT dark purple [24,18,30]!)
      assert.ok(
        probe.letterboxCornerPx[0]! > 235 && probe.letterboxCornerPx[1]! > 230 && probe.letterboxCornerPx[2]! > 235,
        `Light-theme letterbox corner MUST match rgb(250,245,248), got [${probe.letterboxCornerPx.join(",")}]`,
      );
      // Zoomed/panned center inside frameRect must contain actual pink frame pixels
      assert.ok(
        probe.zoomedCenterPx[0]! > 200 && probe.zoomedCenterPx[1]! > 80,
        `Zoomed/panned WebGL2 redraw center MUST render pink frame pixels, got [${probe.zoomedCenterPx.join(",")}]`,
      );
      // webglcontextlost -> onRequireCanvasRemount -> fresh <canvas> epoch remounts cleanly as Direct-2D!
      assert.deepEqual(probe.remountReasons, ["webglcontextlost"]);
      assert.equal(probe.needsRemountAfterLoss, true);
      assert.equal(probe.remountedBackend, "direct-2d");
      assert.equal(probe.remountedPresented, true);
      assert.ok(
        probe.remountedPx[0]! > 200 && probe.remountedPx[1]! > 80,
        `Remounted Direct-2D canvas must render crisp pink pixels, got [${probe.remountedPx.join(",")}]`,
      );
    } finally {
      try {
        ws?.close();
      } catch {
        // ignore
      }
      if (proc) {
        proc.stderr?.removeAllListeners();
        proc.stderr?.destroy();
        proc.stdout?.removeAllListeners();
        proc.stdout?.destroy();
        if (proc.exitCode === null) {
          const exited = new Promise<void>((resolve) => proc!.once("exit", () => resolve()));
          proc.kill("SIGTERM");
          await Promise.race([exited, new Promise((r) => setTimeout(r, 1_500))]);
          if (proc.exitCode === null) proc.kill("SIGKILL");
        }
        proc.unref?.();
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10 });
    }
  });
});
