import type { CaptureWindowResult } from "./osCapture.ts";

export interface PortalSingleFlightResult {
  cap: CaptureWindowResult | null;
  generation: string;
  requestedVideoCodec?: "h264" | "hevc";
  startedAt: number;
  finishedAt: number;
  shared: boolean;
  invalidated: boolean;
}

interface PortalInFlightSlot {
  generation: string;
  requestedVideoCodec?: "h264" | "hevc";
  startedAt: number;
  invalidated: boolean;
  promise: Promise<PortalSingleFlightResult>;
}

/** Stable capture generation tying an in-flight bridge capture to `(windowId, geometryEpoch, controlEpoch)`. */
export function makePortalCaptureGeneration(
  windowId: string,
  geometryEpoch: number,
  controlEpoch: number,
): string {
  return `${windowId}\u0000${geometryEpoch}\u0000${controlEpoch}`;
}

/**
 * Per-portal, control-generation single-flight capture coordinator.
 *
 * Prevents slow capture bridges from being amplified by concurrent `rpc portal.frame`,
 * duplicate subscribes, or in-flight config tweaks while strictly fencing old-window
 * captures whenever `(windowId, geometryEpoch, controlEpoch)` advances.
 */
export class PortalSingleFlightCoordinator {
  private readonly flights = new Map<string, PortalInFlightSlot>();

  hasInFlight(portalId: string, generation?: string): boolean {
    const slot = this.flights.get(portalId);
    if (!slot) return false;
    return generation === undefined || slot.generation === generation;
  }

  activeGeneration(portalId: string): string | undefined {
    return this.flights.get(portalId)?.generation;
  }

  /** Elapsed duration (ms) of the currently blocked in-flight capture for `portalId`, or `0` if idle. */
  inFlightElapsedMs(portalId: string, now = Date.now()): number {
    const slot = this.flights.get(portalId);
    if (!slot) return 0;
    return Math.max(0, Math.floor(now - slot.startedAt));
  }

  invalidate(portalId: string): void {
    const slot = this.flights.get(portalId);
    if (slot) slot.invalidated = true;
    this.flights.delete(portalId);
  }

  async run(opts: {
    portalId: string;
    generation: string;
    requestedVideoCodec?: "h264" | "hevc";
    execute: () => Promise<CaptureWindowResult | null>;
  }): Promise<PortalSingleFlightResult> {
    const existing = this.flights.get(opts.portalId);
    if (existing && existing.generation === opts.generation) {
      const res = await existing.promise;
      return { ...res, shared: true, invalidated: existing.invalidated };
    }
    const startedAt = Date.now();
    const slot: PortalInFlightSlot = {
      generation: opts.generation,
      requestedVideoCodec: opts.requestedVideoCodec,
      startedAt,
      invalidated: false,
      promise: Promise.resolve({
        cap: null,
        generation: opts.generation,
        requestedVideoCodec: opts.requestedVideoCodec,
        startedAt,
        finishedAt: startedAt,
        shared: false,
        invalidated: false,
      }),
    };
    const work = (async (): Promise<PortalSingleFlightResult> => {
      try {
        const cap = await opts.execute();
        return {
          cap,
          generation: opts.generation,
          requestedVideoCodec: opts.requestedVideoCodec,
          startedAt,
          finishedAt: Date.now(),
          shared: false,
          invalidated: slot.invalidated,
        };
      } finally {
        if (this.flights.get(opts.portalId) === slot) {
          this.flights.delete(opts.portalId);
        }
      }
    })();
    slot.promise = work;
    this.flights.set(opts.portalId, slot);
    return work;
  }
}

/**
 * Decides whether a `portal.input(config)` update should bump `pumpGen` and restart the window loop.
 * When the watcher has NOT delivered its first frame yet (`hasSentAnyFrame === false`) and a capture
 * for the exact same control generation is already in flight on the bridge, keep that capture running
 * and let the updated config take effect on the next tick so an in-flight first frame is never dropped.
 */
export function shouldRestartWindowWatcherOnConfig(opts: {
  hasSentAnyFrame: boolean;
  hasInFlightCapture: boolean;
  dimensionsOrQualityChanged?: boolean;
}): boolean {
  if (opts.dimensionsOrQualityChanged) return true;
  if (!opts.hasSentAnyFrame && opts.hasInFlightCapture) return false;
  return true;
}

/**
 * Returns true if a watcher can consume a freshly produced in-flight frame whose mime is `frameMime`.
 * Image frames (`image/*`) are universally accepted; video keyframes (`video/h264`, `video/hevc`) are
 * accepted when the watcher currently advertises that codec OR originally advertised it and is still
 * awaiting its very first frame (`lastSentSeq === 0`) during a slow-bridge first-frame fallback race.
 */
export function canWatcherAcceptInFlightFrame(
  watcher: {
    binaryFrames?: boolean;
    videoCodecs?: readonly string[];
    lastSentSeq: number;
    everAcceptedVideo?: boolean;
  },
  frameMime: string,
  isKeyframe?: boolean,
): boolean {
  const isVideo = frameMime === "video/h264" || frameMime === "video/hevc";
  if (!isVideo) return true;
  if (!watcher.binaryFrames) return false;
  const codec = frameMime === "video/hevc" ? "hevc" : "h264";
  if (watcher.videoCodecs?.includes(codec)) return true;
  return Boolean(watcher.lastSentSeq === 0 && watcher.everAcceptedVideo && isKeyframe);
}

/**
 * Delivers a freshly completed in-flight frame to any active watcher on the same portal
 * still awaiting its first frame (`lastSentSeq === 0`), preventing slow-bridge first frames
 * from being discarded when the initiating watcher was replaced or shared by `rpc portal.frame`.
 */
export function hasPendingFirstFrameWatcher<
  TW extends { portalId?: string; binaryFrames?: boolean; videoCodecs?: readonly string[]; lastSentSeq: number; everAcceptedVideo?: boolean },
>(opts: {
  portalId: string;
  watchers: Iterable<TW>;
  frameMime: string;
  isKeyframe?: boolean;
}): boolean {
  for (const w of opts.watchers) {
    if (w.portalId !== opts.portalId || w.lastSentSeq > 0) continue;
    if (canWatcherAcceptInFlightFrame(w, opts.frameMime, opts.isKeyframe)) return true;
  }
  return false;
}

export function rescueInFlightFirstFrameToWatchers<
  TW extends { portalId?: string; binaryFrames?: boolean; videoCodecs?: readonly string[]; lastSentSeq: number; everAcceptedVideo?: boolean; pendingKeyframe?: boolean },
>(opts: {
  portalId: string;
  watchers: Iterable<TW>;
  frameMime: string;
  isKeyframe?: boolean;
  deliver: (watcher: TW) => boolean;
}): number {
  let delivered = 0;
  for (const w of opts.watchers) {
    if (w.portalId !== opts.portalId || w.lastSentSeq > 0) continue;
    if (!canWatcherAcceptInFlightFrame(w, opts.frameMime, opts.isKeyframe)) continue;
    if (opts.deliver(w)) delivered += 1;
  }
  return delivered;
}
