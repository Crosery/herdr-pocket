/**
 * Desktop WebCodecs zero-reorder hardware video decoder (`H.264` / `HEVC`) with
 * bounded in-flight depth (`maxInFlight = 2`), strict `try/finally { frame.close() }`
 * zero-VRAM-leak lifecycle, and 4-stage silent stall self-healing recovery.
 */
import {
  buildAvcCDescription,
  buildHvcCDescription,
  parseAnnexBToAvcc,
  parseAnnexBToHvcc,
  rewriteH264SpsForZeroReorder,
  uint8ArraysEqual,
} from "@herdr-pocket/protocol";

/** Maximum hardware decode frames allowed in flight on Desktop to cap pipeline latency. */
export const WEBCODECS_DESKTOP_MAX_IN_FLIGHT = 2;
/** Bounded JS pending chunk queue before backlog eviction / stall check. */
export const WEBCODECS_MAX_PENDING_CHUNKS = 6;
/** Hard hardware queue ceiling beyond which delta P-frames are dropped immediately. */
export const WEBCODECS_HARD_QUEUE_DROP_LIMIT = 14;
/** Unanswered duration (ms) at full in-flight depth that indicates a wedged hardware decoder. */
export const WEBCODECS_STALL_QUEUE_MS = 900;
/** Unanswered duration (ms) before first frame output that indicates a wedged startup decoder. */
export const WEBCODECS_STALL_FIRST_FRAME_MS = 1_200;
/** Consecutive software H.264 stalls allowed before graceful fallback to `PKF1` JPEG/PNG. */
export const WEBCODECS_SW_FATAL_STALL_LIMIT = 3;
/** Minimum interval (ms) between keyframe (PLI/IDR) requests to prevent request storms. */
export const WEBCODECS_PLI_THROTTLE_MS = 250;
/** Max duration (ms) waiting for an IDR while non-key packets keep arriving before escalating stall recovery. */
export const WEBCODECS_WAIT_KEY_TIMEOUT_MS = 1_800;

export type WebCodecsActiveCodec = "h264" | "hevc";
export type WebCodecsHwAccel = "prefer-hardware" | "prefer-software";
export type WebCodecsStallAction =
  | "drop_alt_codec_to_h264"
  | "reopen_same"
  | "switch_to_software_h264"
  | "fatal_fallback_pkf1";

export interface WebCodecsQueueWedgeInput {
  queueSize: number;
  maxInFlight: number;
  unansweredElapsedMs: number;
  hasEverDecoded: boolean;
}

function isUnsupportedHardwareConfigError(err: unknown): boolean {
  if (!err) return false;
  const name = typeof (err as { name?: unknown }).name === "string" ? (err as { name: string }).name : "";
  const msg =
    typeof (err as { message?: unknown }).message === "string"
      ? (err as { message: string }).message
      : String(err);
  return (
    name === "NotSupportedError" ||
    /unsupported\s+config|not\s+supported|hardware.*decoder.*unavailable|no\s+hardware\s+decoder/i.test(msg)
  );
}

/**
 * Pure deterministic queue-wedge detector.
 * Triggers when hardware slots are full for `>= 900ms`, or when first-frame startup
 * stays queued with zero output for `>= 1200ms`.
 */
export function isWebCodecsQueueWedged(input: WebCodecsQueueWedgeInput): boolean {
  if (input.queueSize > 36) return true;
  if (input.queueSize >= input.maxInFlight && input.unansweredElapsedMs >= WEBCODECS_STALL_QUEUE_MS) {
    return true;
  }
  if (
    !input.hasEverDecoded &&
    input.queueSize > 0 &&
    input.unansweredElapsedMs >= WEBCODECS_STALL_FIRST_FRAME_MS
  ) {
    return true;
  }
  return false;
}

export interface WebCodecsStallDecisionInput {
  activeCodec: WebCodecsActiveCodec;
  hwAccel: WebCodecsHwAccel;
  consecutiveStalls: number;
  hadAltCodecHangInSession: boolean;
}

/**
 * 4-stage silent stall self-healing state machine:
 * 1. Non-H.264 alt codec (HEVC) -> `drop_alt_codec_to_h264`
 * 2. H.264 HW (1st stall, no prior alt hang) -> `reopen_same`
 * 3. H.264 HW (2nd stall or prior alt hang) -> `switch_to_software_h264`
 * 4. H.264 SW (`>= 3` stalls) -> `fatal_fallback_pkf1` (graceful PKF1 JPEG/PNG fallback)
 */
export function decideWebCodecsStallAction(
  input: WebCodecsStallDecisionInput,
): WebCodecsStallAction {
  if (input.activeCodec !== "h264") {
    return "drop_alt_codec_to_h264";
  }
  if (input.hwAccel !== "prefer-software") {
    if (input.hadAltCodecHangInSession || input.consecutiveStalls >= 2) {
      return "switch_to_software_h264";
    }
    return "reopen_same";
  }
  if (input.consecutiveStalls >= WEBCODECS_SW_FATAL_STALL_LIMIT) {
    return "fatal_fallback_pkf1";
  }
  return "reopen_same";
}

export interface VideoFrameLike {
  displayWidth: number;
  displayHeight: number;
  timestamp: number;
  close(): void;
}

export interface EncodedVideoChunkLike {
  readonly type: "key" | "delta";
  readonly timestamp: number;
  readonly byteLength: number;
}

export interface VideoDecoderLike {
  readonly state: "unconfigured" | "configured" | "closed";
  readonly decodeQueueSize: number;
  configure(config: VideoDecoderConfig): void;
  decode(chunk: EncodedVideoChunkLike): void;
  reset(): void;
  close(): void;
}

export interface DecodedPortalVideoMeta {
  seq: number;
  codec: WebCodecsActiveCodec;
  captureUs: number;
  decodeStartUs: number;
  decodeDoneUs: number;
  width: number;
  height: number;
}

export interface PortalWebCodecsDecoderOptions {
  /** Called synchronously with the decoded `VideoFrame`; frame is ALWAYS closed in `finally`. */
  onFrame: (frame: VideoFrameLike, meta: DecodedPortalVideoMeta) => void;
  /** Called when an IDR keyframe (PLI) is needed from the host. */
  onRequestKeyframe?: (reason: string) => void;
  /** Called when an alt codec (HEVC) stalls and must downgrade to H.264. */
  onCodecDowngrade?: (nextCodec: "h264", reason: string) => void;
  /** Called on Stage 4 fatal fallback so the stage transparently falls back to `PKF1` JPEG/PNG. */
  onFallbackToImageStream?: (reason: string) => void;
  /** Optional clock override for deterministic tests (ms). */
  nowMs?: () => number;
  /** Maximum in-flight hardware decode depth (default `WEBCODECS_DESKTOP_MAX_IN_FLIGHT = 2`). */
  maxInFlight?: number;
  /** Injectable `VideoDecoder` constructor (defaults to `globalThis.VideoDecoder`). */
  VideoDecoderCtor?: new (init: {
    output: (frame: VideoFrameLike) => void;
    error: (err: unknown) => void;
  }) => VideoDecoderLike;
  /** Injectable `EncodedVideoChunk` constructor (defaults to `globalThis.EncodedVideoChunk`). */
  EncodedVideoChunkCtor?: new (init: {
    type: "key" | "delta";
    timestamp: number;
    data: Uint8Array;
  }) => EncodedVideoChunkLike;
}

interface PendingChunkEntry {
  seq: number;
  codec: WebCodecsActiveCodec;
  isKey: boolean;
  timestampUs: number;
  captureUs: number;
  data: Uint8Array;
  width: number;
  height: number;
}

export interface PortalWebCodecsStats {
  framesCreated: number;
  framesClosed: number;
  framesDecoded: number;
  stallsDetected: number;
  recoveriesCompleted: number;
  reconfigures: number;
  keyframeRequests: number;
  droppedForBacklog: number;
  activeCodec: WebCodecsActiveCodec;
  hwAccel: WebCodecsHwAccel;
  fallbackToImage: boolean;
  lastStallAction: WebCodecsStallAction | null;
}

/**
 * Zero-reorder WebCodecs video decoder with 0-VRAM-leak `VideoFrame.close()` enforcement
 * and 4-stage silent stall self-healing.
 */
export class PortalWebCodecsDecoder {
  private readonly opts: PortalWebCodecsDecoderOptions;
  private readonly nowMs: () => number;
  private readonly maxInFlight: number;
  private readonly DecoderCtor: PortalWebCodecsDecoderOptions["VideoDecoderCtor"];
  private readonly ChunkCtor: PortalWebCodecsDecoderOptions["EncodedVideoChunkCtor"];

  private decoder: VideoDecoderLike | null = null;
  private activeCodec: WebCodecsActiveCodec = "h264";
  private hwAccel: WebCodecsHwAccel = "prefer-hardware";
  private fallbackToImage = false;
  private disposed = false;

  private waitingForKey = true;
  private hasEverDecoded = false;
  private consecutiveStalls = 0;
  private hadAltCodecHangInSession = false;
  private lastStallAction: WebCodecsStallAction | null = null;

  private lastFedSeq = 0;
  private lastPliAtMs = -Infinity;
  private unansweredSinceMs: number | null = null;
  private waitingForKeySinceMs: number | null = null;
  private lastStructuralKey: Uint8Array | null = null;
  private lastStructuralVps: Uint8Array | null = null;
  private lastDecoderConfig: { codec: string; description: Uint8Array; codedWidth: number; codedHeight: number } | null = null;
  private lastKeyframeChunk: PendingChunkEntry | null = null;
  private pendingChunks: PendingChunkEntry[] = [];
  private inFlightMetaByTs = new Map<number, { seq: number; codec: WebCodecsActiveCodec; captureUs: number; decodeStartUs: number; width: number; height: number }>();

  private framesCreated = 0;
  private framesClosed = 0;
  private framesDecoded = 0;
  private stallsDetected = 0;
  private recoveriesCompleted = 0;
  private reconfigures = 0;
  private keyframeRequests = 0;
  private droppedForBacklog = 0;

  constructor(opts: PortalWebCodecsDecoderOptions) {
    this.opts = opts;
    this.nowMs = opts.nowMs ?? (() => performance.now());
    this.maxInFlight = Math.max(1, opts.maxInFlight ?? WEBCODECS_DESKTOP_MAX_IN_FLIGHT);
    this.DecoderCtor =
      opts.VideoDecoderCtor ??
      (typeof VideoDecoder !== "undefined"
        ? (VideoDecoder as unknown as PortalWebCodecsDecoderOptions["VideoDecoderCtor"])
        : undefined);
    this.ChunkCtor =
      opts.EncodedVideoChunkCtor ??
      (typeof EncodedVideoChunk !== "undefined"
        ? (EncodedVideoChunk as unknown as PortalWebCodecsDecoderOptions["EncodedVideoChunkCtor"])
        : undefined);
  }

  /** Returns true when WebCodecs constructors exist and fatal image fallback has not occurred. */
  isAvailable(): boolean {
    return Boolean(!this.disposed && !this.fallbackToImage && this.DecoderCtor && this.ChunkCtor);
  }

  /** Returns true once Stage-4 recovery has fallen back permanently to JPEG/PNG image frames. */
  isFallbackToImage(): boolean {
    return this.fallbackToImage;
  }

  /** Ingests one Annex-B H.264/HEVC portal access unit. */
  decodeAnnexB(input: {
    codec: WebCodecsActiveCodec;
    seq: number;
    data: Uint8Array;
    width: number;
    height: number;
    captureUs?: number;
    keyframeHint?: boolean;
  }): boolean {
    if (!this.isAvailable()) return false;
    const now = this.nowMs();

    // Check stall watchdog before enqueuing new work.
    this.checkStall(now);
    if (this.fallbackToImage) return false;

    if (input.codec === "h264") {
      const parsed = parseAnnexBToAvcc(input.data, { forceSrgbVui: true, zeroHrdBitrates: false });
      const isKey = parsed.isKeyframe || Boolean(input.keyframeHint && parsed.sps && parsed.pps);
      if (parsed.avccData.byteLength === 0) return false;

      if (parsed.sps && parsed.pps) {
        const structuralSps = rewriteH264SpsForZeroReorder(parsed.sps, {
          forceSrgbVui: true,
          zeroHrdBitrates: true,
        });
        const needConfigure =
          !this.decoder ||
          this.decoder.state !== "configured" ||
          this.activeCodec !== "h264" ||
          !uint8ArraysEqual(this.lastStructuralKey, structuralSps);
        if (needConfigure) {
          this.activeCodec = "h264";
          const ok = this.configureDecoder({
            codec: parsed.codecString ?? "avc1.64002a",
            description: buildAvcCDescription(parsed.sps, parsed.pps),
            codedWidth: input.width,
            codedHeight: input.height,
          });
          if (!ok) return false;
          this.lastStructuralKey = structuralSps;
          this.lastStructuralVps = null;
        }
      }

      return this.enqueuePreparedChunk({
        seq: input.seq,
        codec: "h264",
        isKey,
        timestampUs: Math.max(0, Math.round(input.captureUs ?? now * 1_000)),
        captureUs: Math.max(0, Math.round(input.captureUs ?? now * 1_000)),
        data: parsed.avccData,
        width: input.width,
        height: input.height,
      });
    }

    // HEVC path with VPS/SPS structural normalization (zero teardown storms on tier/HRD updates).
    const parsed = parseAnnexBToHvcc(input.data);
    const isKey = parsed.isKeyframe || Boolean(input.keyframeHint && parsed.vps && parsed.sps && parsed.pps);
    if (parsed.hvccData.byteLength === 0) return false;

    if (parsed.vps && parsed.sps && parsed.pps) {
      const needConfigure =
        !this.decoder ||
        this.decoder.state !== "configured" ||
        this.activeCodec !== "hevc" ||
        !uint8ArraysEqual(this.lastStructuralVps, parsed.normalizedVps) ||
        !uint8ArraysEqual(this.lastStructuralKey, parsed.normalizedSps);
      if (needConfigure) {
        this.activeCodec = "hevc";
        const ok = this.configureDecoder({
          codec: "hvc1.1.6.L120.B0",
          description: buildHvcCDescription(parsed.vps, parsed.sps, parsed.pps),
          codedWidth: input.width,
          codedHeight: input.height,
        });
        if (!ok) return false;
        this.lastStructuralVps = parsed.normalizedVps;
        this.lastStructuralKey = parsed.normalizedSps;
      }
    }

    return this.enqueuePreparedChunk({
      seq: input.seq,
      codec: "hevc",
      isKey,
      timestampUs: Math.max(0, Math.round(input.captureUs ?? now * 1_000)),
      captureUs: Math.max(0, Math.round(input.captureUs ?? now * 1_000)),
      data: parsed.hvccData,
      width: input.width,
      height: input.height,
    });
  }

  /** Evaluates the silent stall watchdog at `nowMs` and executes 4-stage recovery if wedged. */
  checkStall(now = this.nowMs()): WebCodecsStallAction | null {
    if (this.disposed || this.fallbackToImage) return null;
    if (
      this.waitingForKey &&
      this.waitingForKeySinceMs !== null &&
      now - this.waitingForKeySinceMs >= WEBCODECS_WAIT_KEY_TIMEOUT_MS
    ) {
      return this.handleSilentStall("waiting_for_keyframe_timeout", now);
    }
    if (!this.decoder) return null;
    if (this.unansweredSinceMs === null) return null;
    const elapsed = Math.max(0, now - this.unansweredSinceMs);
    const wedged = isWebCodecsQueueWedged({
      queueSize: this.decoder.decodeQueueSize,
      maxInFlight: this.maxInFlight,
      unansweredElapsedMs: elapsed,
      hasEverDecoded: this.hasEverDecoded,
    });
    if (!wedged) return null;
    return this.handleSilentStall("watchdog_queue_wedged", now);
  }

  /** External watchdog hook when the outer stage observes packets arriving with zero decoded output. */
  forceStepDownOnExternalStall(reason = "external_stage_stall"): WebCodecsStallAction {
    return this.handleSilentStall(reason, this.nowMs());
  }

  stats(): PortalWebCodecsStats {
    return {
      framesCreated: this.framesCreated,
      framesClosed: this.framesClosed,
      framesDecoded: this.framesDecoded,
      stallsDetected: this.stallsDetected,
      recoveriesCompleted: this.recoveriesCompleted,
      reconfigures: this.reconfigures,
      keyframeRequests: this.keyframeRequests,
      droppedForBacklog: this.droppedForBacklog,
      activeCodec: this.activeCodec,
      hwAccel: this.hwAccel,
      fallbackToImage: this.fallbackToImage,
      lastStallAction: this.lastStallAction,
    };
  }

  reset(): void {
    this.pendingChunks.length = 0;
    this.inFlightMetaByTs.clear();
    this.waitingForKey = true;
    this.unansweredSinceMs = null;
    this.waitingForKeySinceMs = null;
    this.lastFedSeq = 0;
    this.lastStructuralKey = null;
    this.lastStructuralVps = null;
    this.lastDecoderConfig = null;
    this.lastKeyframeChunk = null;
    this.closeDecoder();
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }

  private configureDecoder(baseConfig: {
    codec: string;
    description: Uint8Array;
    codedWidth: number;
    codedHeight: number;
  }): boolean {
    const DecoderCtor = this.DecoderCtor;
    if (!DecoderCtor) return false;
    this.lastDecoderConfig = baseConfig;
    this.closeDecoder();
    try {
      const dec = new DecoderCtor({
        output: (frame) => this.handleDecodedFrame(frame),
        error: (err) => {
          if (this.disposed || this.decoder !== dec) return;
          if (this.activeCodec === "h264" && this.hwAccel === "prefer-hardware" && isUnsupportedHardwareConfigError(err)) {
            this.fallbackUnsupportedHardwareToSoftware(this.nowMs());
            return;
          }
          this.handleSilentStall("decoder_error_callback", this.nowMs());
        },
      });
      dec.configure({
        codec: baseConfig.codec,
        description: baseConfig.description,
        codedWidth: baseConfig.codedWidth,
        codedHeight: baseConfig.codedHeight,
        optimizeForLatency: true,
        hardwareAcceleration: this.hwAccel,
      });
      this.decoder = dec;
      this.reconfigures += 1;
      return true;
    } catch (err) {
      if (this.activeCodec === "h264" && this.hwAccel === "prefer-hardware" && isUnsupportedHardwareConfigError(err)) {
        this.stallsDetected += 1;
        this.consecutiveStalls = 0;
        this.hwAccel = "prefer-software";
        this.lastStallAction = "switch_to_software_h264";
        return this.configureDecoder(baseConfig);
      }
      this.handleSilentStall("decoder_configure_threw", this.nowMs());
      return false;
    }
  }

  private fallbackUnsupportedHardwareToSoftware(now: number): void {
    this.stallsDetected += 1;
    this.consecutiveStalls = 0;
    this.hwAccel = "prefer-software";
    this.lastStallAction = "switch_to_software_h264";
    const replayConfig = this.lastDecoderConfig;
    const replayKey = this.lastKeyframeChunk;
    const replayDeltas = this.pendingChunks.filter((c) => !c.isKey);
    this.pendingChunks.length = 0;
    this.inFlightMetaByTs.clear();
    this.unansweredSinceMs = null;
    this.waitingForKey = true;
    this.waitingForKeySinceMs = null;
    this.closeDecoder();
    if (replayConfig && replayKey && this.configureDecoder(replayConfig)) {
      this.waitingForKey = false;
      this.submitChunkNow(replayKey);
      for (const delta of replayDeltas) {
        this.enqueuePreparedChunk(delta);
      }
      return;
    }
    this.requestKeyframeThrottled("stall_switch_to_software_h264", now, true);
  }

  private enqueuePreparedChunk(entry: PendingChunkEntry): boolean {
    const now = this.nowMs();
    if (!this.decoder || this.decoder.state !== "configured") {
      this.waitingForKey = true;
      if (this.waitingForKeySinceMs === null) this.waitingForKeySinceMs = now;
      this.requestKeyframeThrottled("decoder_not_configured", now);
      if (now - this.waitingForKeySinceMs >= WEBCODECS_WAIT_KEY_TIMEOUT_MS) {
        this.handleSilentStall("waiting_for_keyframe_timeout", now);
      }
      return false;
    }

    // Compare monotonic sequence against the tail of `pendingChunks` when hardware slots are full.
    const expectedPrevSeq =
      this.pendingChunks.length > 0
        ? this.pendingChunks[this.pendingChunks.length - 1]!.seq
        : this.lastFedSeq;

    if (!entry.isKey && expectedPrevSeq > 0 && entry.seq <= expectedPrevSeq) {
      return false;
    }

    if (this.waitingForKey) {
      if (!entry.isKey) {
        if (this.waitingForKeySinceMs === null) this.waitingForKeySinceMs = now;
        this.requestKeyframeThrottled("waiting_for_keyframe", now);
        if (now - this.waitingForKeySinceMs >= WEBCODECS_WAIT_KEY_TIMEOUT_MS) {
          this.handleSilentStall("waiting_for_keyframe_timeout", now);
        }
        return false;
      }
      this.waitingForKey = false;
      this.waitingForKeySinceMs = null;
    } else if (!entry.isKey && expectedPrevSeq > 0 && entry.seq > ((expectedPrevSeq + 1) >>> 0)) {
      // Hostd may share a global sequence counter across concurrent portals (e.g. Calculator + AI Browser),
      // so a non-contiguous seq number does NOT necessarily mean an encoded video frame was lost.
      // Keep feeding the P-frame seamlessly; if reference frames truly diverged, VideoDecoder's error
      // callback triggers clean IDR recovery without freezing healthy multi-portal streams.
    }

    const qSize = this.decoder.decodeQueueSize;
    if (qSize > WEBCODECS_HARD_QUEUE_DROP_LIMIT && !entry.isKey) {
      this.droppedForBacklog += 1;
      this.waitingForKey = true;
      this.requestKeyframeThrottled("hard_queue_drop");
      return false;
    }

    if (entry.isKey) {
      this.lastKeyframeChunk = entry;
      if (this.pendingChunks.length > 0) {
        this.droppedForBacklog += this.pendingChunks.length;
        this.pendingChunks.length = 0;
      }
    }

    if (qSize >= this.maxInFlight || this.pendingChunks.length > 0) {
      if (this.pendingChunks.length >= WEBCODECS_MAX_PENDING_CHUNKS) {
        const now = this.nowMs();
        if (this.checkStall(now) !== null) return false;
        this.droppedForBacklog += this.pendingChunks.length;
        this.pendingChunks.length = 0;
        if (!entry.isKey) {
          this.waitingForKey = true;
          this.requestKeyframeThrottled("pending_queue_overflow");
          return false;
        }
      }
      this.pendingChunks.push(entry);
      return true;
    }

    return this.submitChunkNow(entry);
  }

  private submitChunkNow(entry: PendingChunkEntry): boolean {
    if (!this.decoder || this.decoder.state !== "configured" || !this.ChunkCtor) return false;
    const now = this.nowMs();
    const decodeStartUs = Math.round(now * 1_000);
    // Ensure unique monotonically advancing chunk timestamp for exact metadata lookup.
    let ts = entry.timestampUs;
    while (this.inFlightMetaByTs.has(ts)) ts += 1;
    this.inFlightMetaByTs.set(ts, {
      seq: entry.seq,
      codec: entry.codec,
      captureUs: entry.captureUs,
      decodeStartUs,
      width: entry.width,
      height: entry.height,
    });
    if (this.unansweredSinceMs === null) {
      this.unansweredSinceMs = now;
    }
    const prevFedSeq = this.lastFedSeq;
    try {
      const chunk = new this.ChunkCtor({
        type: entry.isKey ? "key" : "delta",
        timestamp: ts,
        data: entry.data,
      });
      this.lastFedSeq = entry.seq;
      this.decoder.decode(chunk);
      return true;
    } catch {
      this.lastFedSeq = prevFedSeq;
      this.inFlightMetaByTs.delete(ts);
      this.handleSilentStall("decode_call_threw", now);
      return false;
    }
  }

  private handleDecodedFrame(frame: VideoFrameLike): void {
    this.framesCreated += 1;
    let closed = false;
    const closeOnce = () => {
      if (closed) return;
      closed = true;
      this.framesClosed += 1;
      frame.close();
    };

    try {
      if (this.disposed) return;
      const now = this.nowMs();
      const meta = this.inFlightMetaByTs.get(frame.timestamp);
      if (meta) this.inFlightMetaByTs.delete(frame.timestamp);
      if (this.inFlightMetaByTs.size > 64) {
        const oldestKey = this.inFlightMetaByTs.keys().next().value;
        if (oldestKey !== undefined) this.inFlightMetaByTs.delete(oldestKey);
      }

      if (this.consecutiveStalls > 0) {
        this.recoveriesCompleted += 1;
        this.consecutiveStalls = 0;
      }
      this.hasEverDecoded = true;
      this.framesDecoded += 1;
      this.unansweredSinceMs =
        this.decoder && this.decoder.decodeQueueSize > 0 ? now : null;

      try {
        this.opts.onFrame(frame, {
          seq: meta?.seq ?? this.lastFedSeq,
          codec: meta?.codec ?? this.activeCodec,
          captureUs: meta?.captureUs ?? frame.timestamp,
          decodeStartUs: meta?.decodeStartUs ?? frame.timestamp,
          decodeDoneUs: Math.round(now * 1_000),
          width: frame.displayWidth || meta?.width || 0,
          height: frame.displayHeight || meta?.height || 0,
        });
      } catch {
        // Isolate renderer exceptions so a single failed canvas/WebGL draw never tears down
        // a healthy hardware VideoDecoder or leaks the VideoFrame (closed unconditionally below).
      }
    } finally {
      // Zero-VRAM-leak invariant: EVERY decoded VideoFrame is unconditionally closed.
      closeOnce();
    }

    this.drainPendingChunks();
  }

  private drainPendingChunks(): void {
    if (!this.decoder || this.decoder.state !== "configured" || this.disposed) return;
    while (this.pendingChunks.length > 0 && this.decoder.decodeQueueSize < this.maxInFlight) {
      const next = this.pendingChunks.shift()!;
      if (!this.submitChunkNow(next)) break;
    }
  }

  private handleSilentStall(reason: string, now: number): WebCodecsStallAction {
    this.stallsDetected += 1;
    this.consecutiveStalls += 1;
    const action = decideWebCodecsStallAction({
      activeCodec: this.activeCodec,
      hwAccel: this.hwAccel,
      consecutiveStalls: this.consecutiveStalls,
      hadAltCodecHangInSession: this.hadAltCodecHangInSession,
    });
    this.lastStallAction = action;
    this.pendingChunks.length = 0;
    this.inFlightMetaByTs.clear();
    this.unansweredSinceMs = null;
    this.waitingForKey = true;
    this.waitingForKeySinceMs = null;
    this.lastStructuralKey = null;
    this.lastStructuralVps = null;
    this.closeDecoder();

    if (action === "drop_alt_codec_to_h264") {
      this.hadAltCodecHangInSession = true;
      this.activeCodec = "h264";
      this.consecutiveStalls = 0;
      this.opts.onCodecDowngrade?.("h264", reason);
      this.requestKeyframeThrottled(`stall_${action}`, now, true);
    } else if (action === "switch_to_software_h264") {
      this.hwAccel = "prefer-software";
      this.consecutiveStalls = 0;
      this.requestKeyframeThrottled(`stall_${action}`, now, true);
    } else if (action === "fatal_fallback_pkf1") {
      this.fallbackToImage = true;
      this.opts.onFallbackToImageStream?.(reason);
    } else {
      this.requestKeyframeThrottled(`stall_${action}`, now, true);
    }
    return action;
  }

  private requestKeyframeThrottled(reason: string, now = this.nowMs(), force = false): void {
    if (!force && now - this.lastPliAtMs < WEBCODECS_PLI_THROTTLE_MS) return;
    this.lastPliAtMs = now;
    this.keyframeRequests += 1;
    this.opts.onRequestKeyframe?.(reason);
  }

  private closeDecoder(): void {
    const dec = this.decoder;
    this.decoder = null;
    if (!dec) return;
    try {
      if (dec.state !== "closed") dec.close();
    } catch {
      // ignore close errors on wedged decoders
    }
  }
}
