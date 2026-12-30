/**
 * Host-side Screen Capture Watchdog & Viewer Background Park Controller.
 *
 * Tracks `lastSampleAtMs`, `lastInputAtMs`, and viewer visibility state:
 * - Issues active `Refresh()` probes when capture stalls (`>= PORTAL_CAPTURE_STALL_REFRESH_MS`).
 * - Rebuilds the capture session with exponential backoff (`1s -> 2s -> ... -> 16s`) after
 *   repeated unresponsiveness (`>= PORTAL_CAPTURE_REBUILD_FAIL_THRESHOLD`).
 * - Parks capture cleanly when the viewer stays backgrounded/hidden `>= PORTAL_HIDDEN_PARK_MS`
 *   (30s) to conserve CPU/battery, and immediately wakes on foreground return.
 */
import {
  PORTAL_CAPTURE_REBUILD_BASE_MS,
  PORTAL_CAPTURE_REBUILD_FAIL_THRESHOLD,
  PORTAL_CAPTURE_REBUILD_MAX_MS,
  PORTAL_CAPTURE_STALL_REFRESH_MS,
  PORTAL_HIDDEN_PARK_MS,
  PORTAL_PULSE_INTERVAL_MS,
  type PortalPulseMessage,
  type PortalQualityMode,
  type PortalStreamEvent,
} from "@herdr-pocket/protocol";

const PORTAL_IDLE_HEARTBEAT_GAP_MS = 550;
/** Threshold (ms) after which an unreturned in-flight capture is flagged stalled instead of fake `idle: true`. */
export const PORTAL_CAPTURE_STALL_SIGNAL_MS = 1_500;

export interface CaptureWatchdogCallbacks {
  onRefresh?: (portalId: string, reason: "stall" | "unpark" | "input_stall") => void;
  onRebuild?: (portalId: string, attempt: number, backoffMs: number) => void;
  onParkChange?: (portalId: string, parked: boolean) => void;
}

export interface CaptureWatchdogOptions {
  portalId: string;
  stallRefreshMs?: number;
  rebuildFailThreshold?: number;
  rebuildBaseMs?: number;
  rebuildMaxMs?: number;
  hiddenParkMs?: number;
  now?: () => number;
  callbacks?: CaptureWatchdogCallbacks;
}

export interface CaptureWatchdogSnapshot {
  portalId: string;
  lastSampleAtMs: number;
  lastInputAtMs: number;
  viewerHiddenSinceMs: number | null;
  parked: boolean;
  consecutiveStalls: number;
  rebuildAttempts: number;
  nextRebuildAllowedAtMs: number;
  refreshCount: number;
  rebuildCount: number;
}

export type CaptureWatchdogAction =
  | { kind: "none" }
  | { kind: "parked" }
  | { kind: "refresh"; reason: "stall" | "input_stall"; consecutiveStalls: number }
  | { kind: "rebuild"; attempt: number; backoffMs: number }
  | { kind: "backoff_wait"; retryAtMs: number };

export function computeCaptureRebuildBackoffMs(
  attempt: number,
  baseMs = PORTAL_CAPTURE_REBUILD_BASE_MS,
  maxMs = PORTAL_CAPTURE_REBUILD_MAX_MS,
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const raw = baseMs * 2 ** (safeAttempt - 1);
  return Math.min(maxMs, Math.max(baseMs, Math.floor(raw)));
}

export class PortalCaptureWatchdog {
  private readonly portalId: string;
  private readonly stallRefreshMs: number;
  private readonly rebuildFailThreshold: number;
  private readonly rebuildBaseMs: number;
  private readonly rebuildMaxMs: number;
  private readonly hiddenParkMs: number;
  private readonly now: () => number;
  private readonly callbacks: CaptureWatchdogCallbacks;

  private lastSampleAtMs: number;
  private lastInputAtMs = 0;
  private viewerHiddenSinceMs: number | null = null;
  private parked = false;
  private consecutiveStalls = 0;
  private rebuildAttempts = 0;
  private lastProbeAtMs = 0;
  private nextRebuildAllowedAtMs = 0;
  private refreshCount = 0;
  private rebuildCount = 0;

  constructor(opts: CaptureWatchdogOptions) {
    this.portalId = opts.portalId;
    this.stallRefreshMs = Math.max(200, Math.floor(opts.stallRefreshMs ?? PORTAL_CAPTURE_STALL_REFRESH_MS));
    this.rebuildFailThreshold = Math.max(
      1,
      Math.floor(opts.rebuildFailThreshold ?? PORTAL_CAPTURE_REBUILD_FAIL_THRESHOLD),
    );
    this.rebuildBaseMs = Math.max(100, Math.floor(opts.rebuildBaseMs ?? PORTAL_CAPTURE_REBUILD_BASE_MS));
    this.rebuildMaxMs = Math.max(this.rebuildBaseMs, Math.floor(opts.rebuildMaxMs ?? PORTAL_CAPTURE_REBUILD_MAX_MS));
    this.hiddenParkMs = Math.max(1_000, Math.floor(opts.hiddenParkMs ?? PORTAL_HIDDEN_PARK_MS));
    this.now = opts.now ?? (() => Date.now());
    this.callbacks = opts.callbacks ?? {};
    this.lastSampleAtMs = this.now();
  }

  get isParked(): boolean {
    return this.parked;
  }

  /** Records a freshly delivered capture frame, resetting stall & rebuild backoff state. */
  recordSample(atMs = this.now()): void {
    this.lastSampleAtMs = Math.max(this.lastSampleAtMs, Math.floor(atMs));
    this.consecutiveStalls = 0;
    this.rebuildAttempts = 0;
    this.nextRebuildAllowedAtMs = 0;
    this.lastProbeAtMs = 0;
  }

  /** Records viewer interactive input (pointer, key, wheel, text) to prioritize prompt response. */
  recordInput(atMs = this.now()): void {
    this.lastInputAtMs = Math.max(this.lastInputAtMs, Math.floor(atMs));
    if (this.parked) {
      this.setViewerHidden(false, atMs);
    }
  }

  /** Updates whether the viewer surface is backgrounded/hidden. */
  setViewerHidden(hidden: boolean, atMs = this.now()): boolean {
    const t = Math.floor(atMs);
    if (hidden) {
      if (this.viewerHiddenSinceMs === null) {
        this.viewerHiddenSinceMs = t;
      }
      return this.parked;
    }
    this.viewerHiddenSinceMs = null;
    if (this.parked) {
      this.parked = false;
      this.lastSampleAtMs = t;
      this.consecutiveStalls = 0;
      this.callbacks.onParkChange?.(this.portalId, false);
      this.refreshCount += 1;
      this.callbacks.onRefresh?.(this.portalId, "unpark");
      return true;
    }
    return false;
  }

  /** Evaluates watchdog timers and executes park, active Refresh probe, or capture rebuild. */
  evaluate(atMs = this.now()): CaptureWatchdogAction {
    const t = Math.floor(atMs);

    if (this.viewerHiddenSinceMs !== null) {
      if (!this.parked && t - this.viewerHiddenSinceMs >= this.hiddenParkMs) {
        this.parked = true;
        this.consecutiveStalls = 0;
        this.callbacks.onParkChange?.(this.portalId, true);
        return { kind: "parked" };
      }
      if (this.parked) {
        return { kind: "parked" };
      }
    }

    const sinceSampleMs = t - this.lastSampleAtMs;
    const hasPendingInput = this.lastInputAtMs > this.lastSampleAtMs;
    const stallThreshold = hasPendingInput
      ? Math.min(this.stallRefreshMs, Math.floor(this.stallRefreshMs / 2))
      : this.stallRefreshMs;

    if (sinceSampleMs < stallThreshold) {
      return { kind: "none" };
    }
    if (this.lastProbeAtMs > 0 && t - this.lastProbeAtMs < stallThreshold) {
      return { kind: "none" };
    }

    this.lastProbeAtMs = t;
    this.consecutiveStalls += 1;

    if (this.consecutiveStalls < this.rebuildFailThreshold) {
      const reason = hasPendingInput ? "input_stall" : "stall";
      this.refreshCount += 1;
      this.callbacks.onRefresh?.(this.portalId, reason);
      return { kind: "refresh", reason, consecutiveStalls: this.consecutiveStalls };
    }

    if (t < this.nextRebuildAllowedAtMs) {
      return { kind: "backoff_wait", retryAtMs: this.nextRebuildAllowedAtMs };
    }

    this.rebuildAttempts += 1;
    const backoffMs = computeCaptureRebuildBackoffMs(
      this.rebuildAttempts,
      this.rebuildBaseMs,
      this.rebuildMaxMs,
    );
    this.nextRebuildAllowedAtMs = t + backoffMs;
    this.rebuildCount += 1;
    this.callbacks.onRebuild?.(this.portalId, this.rebuildAttempts, backoffMs);
    return { kind: "rebuild", attempt: this.rebuildAttempts, backoffMs };
  }

  snapshot(): CaptureWatchdogSnapshot {
    return {
      portalId: this.portalId,
      lastSampleAtMs: this.lastSampleAtMs,
      lastInputAtMs: this.lastInputAtMs,
      viewerHiddenSinceMs: this.viewerHiddenSinceMs,
      parked: this.parked,
      consecutiveStalls: this.consecutiveStalls,
      rebuildAttempts: this.rebuildAttempts,
      nextRebuildAllowedAtMs: this.nextRebuildAllowedAtMs,
      refreshCount: this.refreshCount,
      rebuildCount: this.rebuildCount,
    };
  }
}

export interface LiveDisplayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Verifies live `CGDisplayBounds` before reusing an existing capture slot.
 * Returns `false` when bounds are missing/invalid or drifted beyond 1px (forcing clean rebuild).
 */
export function areDisplayBoundsReusable(
  cached: LiveDisplayBounds | null | undefined,
  live: LiveDisplayBounds | null | undefined,
): boolean {
  if (!cached || !live) return false;
  if (live.width <= 0 || live.height <= 0 || cached.width <= 0 || cached.height <= 0) return false;
  return (
    Math.abs(cached.x - live.x) <= 1 &&
    Math.abs(cached.y - live.y) <= 1 &&
    Math.abs(cached.width - live.width) <= 1 &&
    Math.abs(cached.height - live.height) <= 1
  );
}

export interface PortalWatcherPulseTarget {
  lastPulseSentAt: number;
  lastSentSeq: number;
  lastSentAt?: number;
  fps: number;
  rttEwmaMs: number;
  effectiveQuality: number;
  qualityMode: PortalQualityMode;
  encoderFrames: number;
  inputSeq: number;
  browser?: { pending?: unknown };
  watchdog?: PortalCaptureWatchdog;
  refine?: { poll(nowMs: number): unknown; readonly isRefining: boolean };
  send: (ev: PortalStreamEvent) => void;
}

/**
 * Distinguishes confirmed static idle (`unchanged` completed recently, no blocked capture)
 * from an in-flight blocked/stalled capture so heartbeats NEVER masquerade a hung bridge as `idle: true`.
 */
export function evaluatePortalCapturePulseHealth(opts: {
  parked: boolean;
  lastSentSeq: number;
  lastSampleAtMs: number;
  inFlightElapsedMs: number;
  consecutiveStalls: number;
  now: number;
}): { captureHealthy: boolean; captureStalled: boolean; captureStalledMs: number } {
  if (opts.parked) {
    return { captureHealthy: true, captureStalled: false, captureStalledMs: 0 };
  }
  const inFlightMs = Math.max(0, Math.floor(opts.inFlightElapsedMs));
  const sinceSampleMs = opts.lastSampleAtMs > 0 ? Math.max(0, Math.floor(opts.now - opts.lastSampleAtMs)) : 0;
  const captureStalled =
    inFlightMs >= PORTAL_CAPTURE_STALL_SIGNAL_MS ||
    opts.consecutiveStalls > 0 ||
    (opts.lastSentSeq > 0 && opts.lastSampleAtMs > 0 && sinceSampleMs >= PORTAL_CAPTURE_STALL_REFRESH_MS);
  if (captureStalled) {
    return { captureHealthy: false, captureStalled: true, captureStalledMs: Math.max(inFlightMs, sinceSampleMs) };
  }
  return { captureHealthy: opts.lastSentSeq > 0 || opts.lastSampleAtMs > 0, captureStalled: false, captureStalledMs: 0 };
}

/**
 * Evaluates watchdog + adaptive refinement and emits strictly 1Hz `portal_pulse`
 * plus truthful `portal_heartbeat` (`idle: true` ONLY when capture is confirmed healthy,
 * never while a capture call is blocked in flight).
 */
export function tickPortalWatcherPulse(
  portalId: string,
  entry: PortalWatcherPulseTarget,
  itemDims: { width?: number; height?: number },
  now = Date.now(),
  inFlightCaptureElapsedMs = 0,
): void {
  entry.watchdog?.evaluate(now);
  entry.refine?.poll(now);
  const parked = entry.watchdog?.isParked ?? false;
  const wdSnap = entry.watchdog?.snapshot();
  const lastSampleAtMs = Math.max(wdSnap?.lastSampleAtMs ?? 0, entry.lastSentAt ?? 0);
  const health = evaluatePortalCapturePulseHealth({
    parked,
    lastSentSeq: entry.lastSentSeq,
    lastSampleAtMs,
    inFlightElapsedMs: inFlightCaptureElapsedMs,
    consecutiveStalls: wdSnap?.consecutiveStalls ?? 0,
    now,
  });
  if (entry.lastPulseSentAt === 0 || now - entry.lastPulseSentAt >= PORTAL_PULSE_INTERVAL_MS) {
    entry.lastPulseSentAt = now;
    const pulse: PortalPulseMessage = {
      kind: "portal_pulse",
      portalId,
      encoderFrames: entry.encoderFrames,
      inputSeq: entry.inputSeq,
      mode: entry.qualityMode,
      parked,
      refining: entry.refine?.isRefining ?? false,
      captureHealthy: health.captureHealthy,
      captureStalled: health.captureStalled,
      ...(health.captureStalled ? { captureStalledMs: health.captureStalledMs } : {}),
      at: now,
    };
    entry.send(pulse as unknown as PortalStreamEvent);
  }
  if (entry.lastSentSeq > 0 && !entry.browser?.pending && !parked && now - (entry.lastSentAt ?? 0) >= PORTAL_IDLE_HEARTBEAT_GAP_MS) {
    entry.send({
      kind: "portal_heartbeat",
      portalId,
      lastSentSeq: entry.lastSentSeq,
      fps: entry.fps,
      idle: !health.captureStalled,
      ...(health.captureStalled ? { captureStalled: true, captureStalledMs: health.captureStalledMs } : {}),
      ...(entry.rttEwmaMs > 0 ? { rttMs: Math.round(entry.rttEwmaMs) } : {}),
      quality: entry.effectiveQuality,
      ...(itemDims.width ? { width: itemDims.width } : {}),
      ...(itemDims.height ? { height: itemDims.height } : {}),
      at: now,
    });
  }
}
