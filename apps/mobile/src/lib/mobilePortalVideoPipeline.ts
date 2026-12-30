/**
 * Mobile Low-Latency Portal Video Pipeline, Zero-Copy Frame URI Pool & Adaptive Slow-Network Controller (R-02 & B-13).
 *
 * Eliminates redundant Base64 re-encoding hotspots, adds hardware-accelerated H.264/HEVC
 * decode coordination (WebCodecs `VideoDecoder` / WebView HW canvas bridge) with smooth
 * degradation to zero-JSON binary raster frames, emits real FPS & `decodeMode` telemetry,
 * and steps quality down cleanly before any 16 MiB slow-network backlog forms.
 */
import {
  PORTAL_ADAPTIVE_DEGRADE_LADDER,
  PORTAL_BACKPRESSURE_CRITICAL_BYTES,
  PORTAL_BACKPRESSURE_HIGH_WATER_BYTES,
  PORTAL_BACKPRESSURE_LOW_WATER_BYTES,
  resolveAdaptivePortalTier,
  type PortalDecodeMode,
  type PortalFramePayload,
} from "@herdr-pocket/protocol";
import { encodeBytesToBase64Native } from "./direct";
import { resolveMobilePortalFrameUri } from "./portalGestures";

/** Consecutive hardware decode errors before automatically downgrading to binary raster mode. */
export const MOBILE_VIDEO_DECODE_FALLBACK_ERRORS = 2;
/** Consecutive healthy telemetry windows before adaptive slow-network quality steps back up. */
export const MOBILE_ADAPTIVE_RECOVERY_WINDOWS = 4;
/** Minimum cadence (ms) between adaptive quality config RPCs to avoid oscillation. */
export const MOBILE_ADAPTIVE_STEP_COOLDOWN_MS = 2_000;
/** Minimum cadence (ms) between `portal.decode_mode` telemetry reports. */
export const MOBILE_DECODE_TELEMETRY_INTERVAL_MS = 10_000;

export interface MobilePortalVideoCapabilities {
  readonly decodeMode: PortalDecodeMode;
  readonly codecs: readonly ("h264" | "hevc")[];
  readonly supportsWebCodecs: boolean;
  readonly supportsWebViewHw: boolean;
  readonly supportsBlobObjectUrl: boolean;
}

/**
 * Probes runtime hardware video decoding & zero-Base64 Blob URL capabilities cleanly
 * across React Native (iOS/Android), HarmonyOS WebView, and Web/Desktop browsers.
 */
export function detectMobilePortalVideoCapabilities(envOverride?: {
  hasVideoDecoder?: boolean;
  hasNativeHwVideoView?: boolean;
  hasBlobObjectUrl?: boolean;
  platformOs?: string;
}): MobilePortalVideoCapabilities {
  const g = globalThis as {
    VideoDecoder?: unknown;
    URL?: { createObjectURL?: unknown; revokeObjectURL?: unknown };
    Blob?: unknown;
    expo?: { modules?: { PocketNative?: { supportsHardwareVideoDecode?: boolean } } };
  };
  const supportsWebCodecs = envOverride?.hasVideoDecoder ?? typeof g.VideoDecoder === "function";
  const supportsWebViewHw =
    envOverride?.hasNativeHwVideoView ??
    Boolean(g.expo?.modules?.PocketNative?.supportsHardwareVideoDecode);
  const platformOs = envOverride?.platformOs ?? (typeof navigator !== "undefined" && navigator.product === "ReactNative" ? "native" : "web");
  const supportsBlobObjectUrl =
    envOverride?.hasBlobObjectUrl ??
    (platformOs !== "native" &&
      typeof g.URL?.createObjectURL === "function" &&
      typeof g.URL?.revokeObjectURL === "function" &&
      typeof g.Blob === "function");

  if (supportsWebCodecs) {
    return {
      decodeMode: "webcodecs_hw",
      codecs: ["h264", "hevc"],
      supportsWebCodecs: true,
      supportsWebViewHw,
      supportsBlobObjectUrl,
    };
  }
  if (supportsWebViewHw) {
    return {
      decodeMode: "webview_hw",
      codecs: ["h264"],
      supportsWebCodecs: false,
      supportsWebViewHw: true,
      supportsBlobObjectUrl,
    };
  }
  return {
    decodeMode: "raster_binary",
    codecs: [],
    supportsWebCodecs: false,
    supportsWebViewHw: false,
    supportsBlobObjectUrl,
  };
}

/**
 * Zero-reencode Frame URI pool:
 * - Caches resolved URIs in a `WeakMap<Uint8Array, string>` so fullscreen/rotation re-seeds
 *   and duplicate frame replays incur ZERO Base64 re-encoding or string copies.
 * - Uses zero-Base64 `blob:` object URLs when supported (Web / HarmonyOS WebView) with
 *   deterministic `URL.revokeObjectURL` cleanup when evicted from the active 2-slot buffer.
 * - Falls back cleanly to native `PocketNative.bytesToBase64` / `resolveMobilePortalFrameUri`.
 */
export class MobilePortalFrameUriPool {
  private readonly cache = new WeakMap<Uint8Array, string>();
  private readonly liveBlobUrls = new Set<string>();
  private readonly useBlobUrls: boolean;
  private readonly createObjectURL?: (blob: Blob) => string;
  private readonly revokeObjectURL?: (url: string) => void;
  private encodeCount = 0;
  private cacheHits = 0;
  private blobUrlCount = 0;

  constructor(opts?: {
    useBlobUrls?: boolean;
    createObjectURL?: (blob: Blob) => string;
    revokeObjectURL?: (url: string) => void;
  }) {
    const caps = detectMobilePortalVideoCapabilities();
    this.useBlobUrls = opts?.useBlobUrls ?? caps.supportsBlobObjectUrl;
    this.createObjectURL =
      opts?.createObjectURL ??
      (typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? (b) => URL.createObjectURL(b)
        : undefined);
    this.revokeObjectURL =
      opts?.revokeObjectURL ??
      (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function"
        ? (u) => URL.revokeObjectURL(u)
        : undefined);
  }

  resolve(frame: Pick<PortalFramePayload, "mime" | "data" | "rawBytes"> | null | undefined): string | null {
    if (!frame) return null;
    if (frame.rawBytes && frame.rawBytes.byteLength > 0) {
      const hit = this.cache.get(frame.rawBytes);
      if (hit) {
        this.cacheHits += 1;
        return hit;
      }
      const mime = frame.mime && frame.mime.trim() ? frame.mime.trim() : "image/jpeg";
      if (this.useBlobUrls && this.createObjectURL && typeof Blob === "function") {
        try {
          const copyView = new Uint8Array(frame.rawBytes.buffer, frame.rawBytes.byteOffset, frame.rawBytes.byteLength);
          const url = this.createObjectURL(new Blob([copyView as unknown as BlobPart], { type: mime }));
          this.liveBlobUrls.add(url);
          this.cache.set(frame.rawBytes, url);
          this.blobUrlCount += 1;
          return url;
        } catch {
          // Fall through to native Base64 encoding.
        }
      }
      const nativeB64 = encodeBytesToBase64Native(frame.rawBytes);
      if (nativeB64 !== null) {
        const uri = `data:${mime};base64,${nativeB64}`;
        this.cache.set(frame.rawBytes, uri);
        this.encodeCount += 1;
        return uri;
      }
      const fallbackUri = resolveMobilePortalFrameUri(frame);
      if (fallbackUri) {
        this.cache.set(frame.rawBytes, fallbackUri);
        this.encodeCount += 1;
      }
      return fallbackUri;
    }
    return resolveMobilePortalFrameUri(frame);
  }

  /** Revokes any Blob object URLs that are no longer referenced by active double-buffer slots. */
  pruneUnusedBlobUrls(activeUris: ReadonlySet<string>): void {
    if (!this.revokeObjectURL || this.liveBlobUrls.size === 0) return;
    for (const url of [...this.liveBlobUrls]) {
      if (!activeUris.has(url)) {
        this.liveBlobUrls.delete(url);
        try {
          this.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
    }
  }

  dispose(): void {
    this.pruneUnusedBlobUrls(new Set());
  }

  stats(): { encodeCount: number; cacheHits: number; blobUrlCount: number; liveBlobUrls: number } {
    return {
      encodeCount: this.encodeCount,
      cacheHits: this.cacheHits,
      blobUrlCount: this.blobUrlCount,
      liveBlobUrls: this.liveBlobUrls.size,
    };
  }
}

export interface MobilePortalDecodeTelemetrySnapshot {
  readonly decodeMode: PortalDecodeMode;
  readonly codec: string;
  readonly fps: number;
  readonly decodedFrames: number;
  readonly droppedFrames: number;
  readonly fallbackReason: string | null;
}

export interface MobilePortalVideoPipelineOptions {
  capabilities?: MobilePortalVideoCapabilities;
  /** Optional concrete HW frame decoder callback (WebCodecs `VideoDecoder` / WebView bridge). */
  decodeHardwareFrame?: (frame: PortalFramePayload) => boolean | Promise<boolean>;
  /** Invoked when hardware decoding is unavailable or fails so host switches cleanly to binary raster frames. */
  onFallbackToRaster?: (reason: string) => void;
  /** Invoked when a video stream needs a fresh IDR keyframe (e.g. after delta dropped before first IDR). */
  onRequestKeyframe?: (reason: string) => void;
  /** Throttled telemetry sink reporting real FPS and active `decodeMode`. */
  onTelemetry?: (snap: MobilePortalDecodeTelemetrySnapshot) => void;
  now?: () => number;
}

export function isPortalVideoFramePayload(frame: Pick<PortalFramePayload, "mime" | "codec"> | null | undefined): boolean {
  if (!frame) return false;
  return (
    frame.mime === "video/h264" ||
    frame.mime === "video/hevc" ||
    frame.codec === "h264" ||
    frame.codec === "hevc"
  );
}

/**
 * Coordinates hardware-accelerated `video/h264` / `video/hevc` decoding with deterministic
 * keyframe gating, automatic raster fallback on decode errors, and real FPS / decodeMode telemetry.
 */
export class MobilePortalVideoDecoderController {
  private readonly decodeHw?: MobilePortalVideoPipelineOptions["decodeHardwareFrame"];
  private readonly onFallbackToRaster?: MobilePortalVideoPipelineOptions["onFallbackToRaster"];
  private readonly onRequestKeyframe?: MobilePortalVideoPipelineOptions["onRequestKeyframe"];
  private readonly onTelemetry?: MobilePortalVideoPipelineOptions["onTelemetry"];
  private readonly now: () => number;

  private mode: PortalDecodeMode;
  private activeCodec = "jpeg";
  private awaitingKeyframe = true;
  private consecutiveErrors = 0;
  private fallbackReason: string | null = null;
  private decodedFrames = 0;
  private droppedFrames = 0;
  private recentDecodedTimestamps: number[] = [];
  private lastTelemetryAtMs = 0;
  private keyframeRequestedForStream = false;

  constructor(opts: MobilePortalVideoPipelineOptions = {}) {
    const caps = opts.capabilities ?? detectMobilePortalVideoCapabilities();
    this.mode = caps.decodeMode;
    this.decodeHw = opts.decodeHardwareFrame;
    this.onFallbackToRaster = opts.onFallbackToRaster;
    this.onRequestKeyframe = opts.onRequestKeyframe;
    this.onTelemetry = opts.onTelemetry;
    this.now = opts.now ?? (() => Date.now());
  }

  get decodeMode(): PortalDecodeMode {
    return this.mode;
  }

  get advertisedVideoCodecs(): ("h264" | "hevc")[] {
    if (this.mode === "webcodecs_hw") return ["h264", "hevc"];
    if (this.mode === "webview_hw") return ["h264"];
    return [];
  }

  /** Accepts an incoming frame. Returns `"decoded_video"`, `"dropped_awaiting_keyframe"`, or `"use_raster"`. */
  async ingestFrame(frame: PortalFramePayload): Promise<"decoded_video" | "dropped_awaiting_keyframe" | "use_raster"> {
    const nowMs = this.now();
    if (!isPortalVideoFramePayload(frame)) {
      this.activeCodec = frame.codec || (frame.mime === "image/png" ? "png" : frame.mime === "image/webp" ? "webp" : "jpeg");
      this.recordDecodedFrame(nowMs);
      return "use_raster";
    }

    // Video frame arrived while running without a working hardware decoder -> trigger immediate smooth downgrade.
    if (this.mode === "raster_binary" || !this.decodeHw) {
      this.droppedFrames += 1;
      this.degradeToRaster("hw_decoder_unavailable");
      return "use_raster";
    }

    const isKey = frame.keyframe === true;
    if (this.awaitingKeyframe && !isKey) {
      this.droppedFrames += 1;
      if (!this.keyframeRequestedForStream) {
        this.keyframeRequestedForStream = true;
        this.onRequestKeyframe?.("awaiting_initial_idr");
      }
      return "dropped_awaiting_keyframe";
    }

    try {
      const ok = await this.decodeHw(frame);
      if (!ok) {
        this.handleDecodeError(`hw_decode_rejected:${frame.codec ?? frame.mime}`);
        return "use_raster";
      }
      this.awaitingKeyframe = false;
      this.keyframeRequestedForStream = false;
      this.consecutiveErrors = 0;
      this.activeCodec = frame.codec ?? (frame.mime === "video/hevc" ? "hevc" : "h264");
      this.recordDecodedFrame(nowMs);
      return "decoded_video";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.handleDecodeError(`hw_decode_exception:${msg.slice(0, 64)}`);
      return "use_raster";
    }
  }

  private handleDecodeError(reason: string): void {
    this.droppedFrames += 1;
    this.consecutiveErrors += 1;
    this.awaitingKeyframe = true;
    if (this.consecutiveErrors >= MOBILE_VIDEO_DECODE_FALLBACK_ERRORS) {
      this.degradeToRaster(reason);
    } else {
      this.onRequestKeyframe?.(reason);
    }
  }

  private degradeToRaster(reason: string): void {
    const alreadyRaster = this.mode === "raster_binary" && this.fallbackReason !== null;
    this.mode = "raster_binary";
    this.fallbackReason = reason;
    this.awaitingKeyframe = true;
    this.emitTelemetry(this.now(), true);
    if (!alreadyRaster) {
      this.onFallbackToRaster?.(reason);
    }
  }

  private recordDecodedFrame(nowMs: number): void {
    this.decodedFrames += 1;
    this.recentDecodedTimestamps.push(nowMs);
    const cutoff = nowMs - 1_000;
    while (this.recentDecodedTimestamps.length > 0 && this.recentDecodedTimestamps[0]! < cutoff) {
      this.recentDecodedTimestamps.shift();
    }
    this.emitTelemetry(nowMs, false);
  }

  private emitTelemetry(nowMs: number, force: boolean): void {
    if (!this.onTelemetry) return;
    if (!force && this.lastTelemetryAtMs > 0 && nowMs - this.lastTelemetryAtMs < MOBILE_DECODE_TELEMETRY_INTERVAL_MS) {
      return;
    }
    this.lastTelemetryAtMs = nowMs;
    this.onTelemetry(this.snapshot(nowMs));
  }

  snapshot(nowMs = this.now()): MobilePortalDecodeTelemetrySnapshot {
    const cutoff = nowMs - 1_000;
    const fps = this.recentDecodedTimestamps.filter((t) => t >= cutoff).length;
    return {
      decodeMode: this.mode,
      codec: this.activeCodec,
      fps,
      decodedFrames: this.decodedFrames,
      droppedFrames: this.droppedFrames,
      fallbackReason: this.fallbackReason,
    };
  }

  resetForStream(): void {
    this.awaitingKeyframe = true;
    this.keyframeRequestedForStream = false;
    this.consecutiveErrors = 0;
    this.recentDecodedTimestamps = [];
  }
}

export interface AdaptiveQualityConfig {
  level: number;
  maxWidth: number;
  quality: number;
  fps: number;
}

/**
 * Deterministic slow-network adaptive quality controller:
 * steps quality down along `PORTAL_ADAPTIVE_DEGRADE_LADDER` whenever backpressure or
 * dropped-frame ratio rises (well before any 16 MiB backlog forms), and smoothly recovers
 * after sustained clean windows.
 */
export class MobilePortalAdaptiveQualityController {
  private level = 0;
  private cleanWindows = 0;
  private lastStepAtMs = 0;
  private readonly maxLevel = PORTAL_ADAPTIVE_DEGRADE_LADDER.length - 1;
  private readonly now: () => number;

  constructor(opts?: { now?: () => number }) {
    this.now = opts?.now ?? (() => Date.now());
  }

  get currentLevel(): number {
    return this.level;
  }

  observeWindow(input: {
    pendingBytes: number;
    droppedFrames: number;
    deliveredFrames: number;
    rttMs?: number | null;
    presetMaxWidth: number;
    presetQuality: number;
    presetFps: number;
    sharpHold?: boolean;
  }): { changed: boolean; config: AdaptiveQualityConfig; reason: string | null } {
    const nowMs = this.now();
    const total = input.droppedFrames + input.deliveredFrames;
    const dropRatio = total > 0 ? input.droppedFrames / total : 0;
    const severe =
      input.pendingBytes >= PORTAL_BACKPRESSURE_CRITICAL_BYTES ||
      (input.droppedFrames >= 3 && dropRatio >= 0.4) ||
      (typeof input.rttMs === "number" && input.rttMs >= 650);
    const elevated =
      input.pendingBytes >= PORTAL_BACKPRESSURE_HIGH_WATER_BYTES ||
      (input.droppedFrames >= 2 && dropRatio >= 0.2) ||
      (typeof input.rttMs === "number" && input.rttMs >= 350);
    const clean =
      input.pendingBytes <= PORTAL_BACKPRESSURE_LOW_WATER_BYTES &&
      input.droppedFrames === 0 &&
      (input.rttMs == null || input.rttMs < 180);

    let nextLevel = this.level;
    let reason: string | null = null;
    const cooldownOk = this.lastStepAtMs === 0 || nowMs - this.lastStepAtMs >= MOBILE_ADAPTIVE_STEP_COOLDOWN_MS;

    if (severe && this.level < this.maxLevel) {
      nextLevel = Math.min(this.maxLevel, this.level + (input.pendingBytes >= PORTAL_BACKPRESSURE_CRITICAL_BYTES ? 2 : 1));
      this.cleanWindows = 0;
      reason = "critical_backpressure";
    } else if (elevated && cooldownOk && this.level < this.maxLevel) {
      nextLevel = this.level + 1;
      this.cleanWindows = 0;
      reason = "elevated_backpressure";
    } else if (clean && this.level > 0) {
      this.cleanWindows += 1;
      if (this.cleanWindows >= MOBILE_ADAPTIVE_RECOVERY_WINDOWS && cooldownOk) {
        nextLevel = this.level - 1;
        this.cleanWindows = 0;
        reason = "network_recovered";
      }
    } else if (!clean) {
      this.cleanWindows = 0;
    }

    const changed = nextLevel !== this.level;
    if (changed) {
      this.level = nextLevel;
      this.lastStepAtMs = nowMs;
    }

    return {
      changed,
      reason,
      config: resolveAdaptivePortalTier({
        level: this.level,
        presetMaxWidth: input.presetMaxWidth,
        presetQuality: input.presetQuality,
        presetFps: input.presetFps,
        sharpHold: input.sharpHold,
      }),
    };
  }

  reset(): void {
    this.level = 0;
    this.cleanWindows = 0;
    this.lastStepAtMs = 0;
  }
}
