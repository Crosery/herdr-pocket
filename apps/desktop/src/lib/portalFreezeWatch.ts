/**
 * Desktop Portal Real-Rendered-Frame Freeze Watchdog, Input Blackhole Detector & Viewer Log Limiter.
 *
 * Counts ONLY genuinely rendered frames painted onto the visible `<canvas>` (never unrendered
 * decode packets). Detects three freeze causes (`not_drawn` at 2s, `video_lost` & `quiet` at 3.5s),
 * displays a gentle pure-Chinese banner, and auto-increments `surfaceEpoch` at 6s to rebuild the
 * canvas & stream. `PortalInputWatch` detects silent input channel blackholes at 1.8s and switches
 * to the fallback input path while emitting rate-limited `viewer_log` telemetry (<= 20/min).
 */
import {
  PORTAL_FREEZE_AUTO_RECOVER_MS,
  PORTAL_FREEZE_BANNER_COPY,
  PORTAL_FREEZE_NOT_DRAWN_MS,
  PORTAL_FREEZE_QUIET_MS,
  PORTAL_FREEZE_VIDEO_LOST_MS,
  PORTAL_INPUT_BLACKHOLE_MS,
  PORTAL_VIEWER_LOG_MAX_PER_MIN,
  PORTAL_VIEWER_LOG_WINDOW_MS,
  type PortalFreezeCause,
  type PortalInputAction,
  type PortalPulseMessage,
  type PortalViewerLogCategory,
  type PortalViewerLogEntry,
} from "@herdr-pocket/protocol";

/** Maximum automatic surface rebuilds before a live frame sequence resumes. */
export const PORTAL_FREEZE_MAX_AUTO_REBUILDS = 3;

/** Truthful banner copy when zero frames have ever painted (never claim static previous frame). */
export const PORTAL_AWAITING_FIRST_FRAME_COPY = {
  title: "首帧尚未到达",
  detail: "暂未收到有效画面帧，正在尝试拉取首帧或切换图片流",
} as const;

/** Truthful, user-friendly banner copy when transport is alive but no new frame has arrived yet. */
export const PORTAL_CAPTURE_STALLED_COPY = {
  title: "画面没更新，正在恢复…",
  detail: "连接在线，等待新画面返回，先保留当前画面",
} as const;

export interface FreezeBannerState {
  cause: PortalFreezeCause;
  title: string;
  detail: string;
  stalledMs: number;
  surfaceEpoch: number;
  awaitingFirstFrame?: boolean;
  captureStalled?: boolean;
}

export interface PortalFreezeWatchCallbacks {
  onBannerChange?: (banner: FreezeBannerState | null) => void;
  onRebuildSurface?: (surfaceEpoch: number, cause: PortalFreezeCause, config: Extract<PortalInputAction, { type: "config" }>) => void;
  onViewerLog?: (entry: PortalViewerLogEntry) => void;
}

export class ViewerLogRateLimiter {
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly timestamps: number[] = [];
  private dropped = 0;

  constructor(maxPerWindow = PORTAL_VIEWER_LOG_MAX_PER_MIN, windowMs = PORTAL_VIEWER_LOG_WINDOW_MS) {
    this.maxPerWindow = Math.max(1, Math.floor(maxPerWindow));
    this.windowMs = Math.max(1_000, Math.floor(windowMs));
  }

  allow(nowMs = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0]! <= cutoff) {
      this.timestamps.shift();
    }
    if (this.timestamps.length >= this.maxPerWindow) {
      this.dropped += 1;
      return false;
    }
    this.timestamps.push(nowMs);
    return true;
  }

  get droppedCount(): number {
    return this.dropped;
  }

  remainingInWindow(nowMs = Date.now()): number {
    const cutoff = nowMs - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0]! <= cutoff) {
      this.timestamps.shift();
    }
    return Math.max(0, this.maxPerWindow - this.timestamps.length);
  }
}

export class PortalFreezeWatch {
  private readonly portalId: string;
  private readonly callbacks: PortalFreezeWatchCallbacks;
  private readonly limiter: ViewerLogRateLimiter;

  private renderedFrames = 0;
  private lastRenderedAtMs: number;
  private lastPacketAtMs = 0;
  private lastPulseAtMs = 0;
  private lastPulseEncoderFrames = 0;
  private encoderFramesAdvancedAtMs = 0;
  private lastInputAtMs = 0;
  private surfaceEpoch = 0;
  private lastAutoRebuildAtMs = 0;
  private consecutiveAutoRebuilds = 0;
  private framesAtLastRebuild = 0;
  private activeBanner: FreezeBannerState | null = null;
  private startedAtMs: number;
  private captureStalledSinceMs = 0;

  constructor(opts: {
    portalId: string;
    nowMs?: number;
    callbacks?: PortalFreezeWatchCallbacks;
    limiter?: ViewerLogRateLimiter;
  }) {
    const t = Math.floor(opts.nowMs ?? Date.now());
    this.portalId = opts.portalId;
    this.callbacks = opts.callbacks ?? {};
    this.limiter = opts.limiter ?? new ViewerLogRateLimiter();
    this.startedAtMs = t;
    this.lastRenderedAtMs = t;
  }

  get currentSurfaceEpoch(): number {
    return this.surfaceEpoch;
  }

  get totalRenderedFrames(): number {
    return this.renderedFrames;
  }

  get banner(): FreezeBannerState | null {
    return this.activeBanner;
  }

  /** Called ONLY when a frame is actually painted onto the visible canvas. */
  recordRenderedFrame(nowMs = Date.now()): void {
    const t = Math.floor(nowMs);
    this.renderedFrames += 1;
    this.lastRenderedAtMs = t;
    this.lastPacketAtMs = Math.max(this.lastPacketAtMs, t);
    this.encoderFramesAdvancedAtMs = 0;
    this.captureStalledSinceMs = 0;
    // A PiP recovery requests one still via portal.frame. Clear the visible
    // warning on that paint, but only a subsequent paint proves continued flow.
    if (this.renderedFrames > this.framesAtLastRebuild + 1) this.consecutiveAutoRebuilds = 0;
    if (this.activeBanner !== null) {
      this.activeBanner = null;
      this.callbacks.onBannerChange?.(null);
    }
  }

  /** Called when an encoded/raw frame arrives on the transport before canvas painting. */
  recordPacketReceived(nowMs = Date.now()): void {
    this.lastPacketAtMs = Math.max(this.lastPacketAtMs, Math.floor(nowMs));
    this.encoderFramesAdvancedAtMs = 0;
  }

  /**
   * Called when a host `portal_heartbeat` arrives.
   * Only confirmed static idle (`idle !== false && !captureStalled`) suppresses freeze detection;
   * a heartbeat signaling an in-flight blocked capture marks `captureStalled` instead of faking healthy idle.
   */
  recordHeartbeat(
    nowMs = Date.now(),
    hb?: { idle?: boolean; captureStalled?: boolean; captureStalledMs?: number },
  ): void {
    const t = Math.floor(nowMs);
    if (hb && (hb.captureStalled === true || hb.idle === false)) {
      if (this.captureStalledSinceMs === 0) this.captureStalledSinceMs = t;
      return;
    }
    this.captureStalledSinceMs = 0;
    this.lastPulseAtMs = Math.max(this.lastPulseAtMs, t);
  }

  /**
   * Called when a 1Hz host `portal_pulse` telemetry message arrives.
   * Transport-alive pulses with `captureStalled: true` or `captureHealthy: false` NEVER suppress
   * stall detection — only confirmed healthy/unchanged pulses (or legacy pulses lacking health flags) do.
   */
  recordPulse(pulse: PortalPulseMessage, nowMs = Date.now()): void {
    const t = Math.floor(nowMs);
    if (pulse.captureStalled === true || pulse.captureHealthy === false) {
      if (this.captureStalledSinceMs === 0) this.captureStalledSinceMs = t;
    } else {
      this.captureStalledSinceMs = 0;
      this.lastPulseAtMs = t;
    }
    if (pulse.encoderFrames > this.lastPulseEncoderFrames) {
      this.lastPulseEncoderFrames = pulse.encoderFrames;
      if (pulse.encoderFrames > this.renderedFrames && this.encoderFramesAdvancedAtMs === 0) {
        this.encoderFramesAdvancedAtMs = t;
      }
    } else {
      this.encoderFramesAdvancedAtMs = 0;
    }
  }

  /** Called when the user interacts with the stage (expects timely visual feedback). */
  recordUserInput(nowMs = Date.now()): void {
    this.lastInputAtMs = Math.max(this.lastInputAtMs, Math.floor(nowMs));
  }

  /** Resets tracking when switching target portal without losing monotonically increasing `surfaceEpoch`. */
  resetForStream(nowMs = Date.now()): void {
    const t = Math.floor(nowMs);
    this.lastRenderedAtMs = t;
    this.lastPacketAtMs = 0;
    this.lastPulseAtMs = 0;
    this.lastPulseEncoderFrames = 0;
    this.encoderFramesAdvancedAtMs = 0;
    this.lastInputAtMs = 0;
    this.consecutiveAutoRebuilds = 0;
    this.captureStalledSinceMs = 0;
    this.startedAtMs = t;
    if (this.activeBanner !== null) {
      this.activeBanner = null;
      this.callbacks.onBannerChange?.(null);
    }
  }

  /** Resets timers cleanly when the stage returns from a hidden/backgrounded tab. */
  noteVisibilityResume(nowMs = Date.now()): void {
    const t = Math.floor(nowMs);
    this.lastRenderedAtMs = t;
    this.lastPulseAtMs = Math.max(this.lastPulseAtMs, t);
    this.encoderFramesAdvancedAtMs = 0;
    this.captureStalledSinceMs = 0;
    if (this.renderedFrames === 0) this.startedAtMs = t;
  }

  /** Resets watchdog state cleanly after an explicit user-triggered reconnect click. */
  recordManualReconnect(nowMs = Date.now()): number {
    const t = Math.floor(nowMs);
    this.surfaceEpoch += 1;
    this.lastAutoRebuildAtMs = t;
    this.consecutiveAutoRebuilds = 0;
    this.lastRenderedAtMs = t;
    this.lastPacketAtMs = 0;
    this.lastInputAtMs = 0;
    this.encoderFramesAdvancedAtMs = 0;
    this.captureStalledSinceMs = 0;
    this.startedAtMs = t;
    if (this.activeBanner !== null) {
      this.activeBanner = null;
      this.callbacks.onBannerChange?.(null);
    }
    return this.surfaceEpoch;
  }

  private emitLog(
    category: PortalViewerLogCategory,
    level: "info" | "warn" | "error",
    message: string,
    nowMs: number,
    cause?: PortalFreezeCause,
  ): void {
    if (!this.limiter.allow(nowMs)) return;
    this.callbacks.onViewerLog?.({
      kind: "viewer_log",
      portalId: this.portalId,
      category,
      level,
      message,
      ...(cause ? { cause } : {}),
      surfaceEpoch: this.surfaceEpoch,
      at: nowMs,
    });
  }

  evaluate(nowMs = Date.now()): {
    cause: PortalFreezeCause | null;
    stalledMs: number;
    rebuilt: boolean;
    surfaceEpoch: number;
    banner: FreezeBannerState | null;
  } {
    const t = Math.floor(nowMs);
    const sinceRender = Math.max(0, t - this.lastRenderedAtMs);
    const packetsAfterRender = this.lastPacketAtMs > this.lastRenderedAtMs;
    const encoderMovedWithoutPackets =
      this.encoderFramesAdvancedAtMs > 0 &&
      this.lastPacketAtMs < this.encoderFramesAdvancedAtMs;

    const captureStalled = this.captureStalledSinceMs > 0 && sinceRender >= PORTAL_FREEZE_QUIET_MS;
    let cause: PortalFreezeCause | null = null;
    if (packetsAfterRender && sinceRender >= PORTAL_FREEZE_NOT_DRAWN_MS) {
      cause = "not_drawn";
    } else if (
      encoderMovedWithoutPackets &&
      t - this.encoderFramesAdvancedAtMs >= PORTAL_FREEZE_VIDEO_LOST_MS
    ) {
      cause = "video_lost";
    } else if (
      captureStalled ||
      (sinceRender >= PORTAL_FREEZE_QUIET_MS &&
        (this.lastPulseAtMs === 0 ||
          t - this.lastPulseAtMs >= PORTAL_FREEZE_QUIET_MS ||
          this.lastInputAtMs > this.lastRenderedAtMs))
    ) {
      cause = "quiet";
    } else if (this.renderedFrames === 0 && t - this.startedAtMs >= PORTAL_FREEZE_QUIET_MS) {
      cause = packetsAfterRender ? "not_drawn" : "quiet";
    }

    if (!cause) {
      if (this.activeBanner !== null) {
        this.activeBanner = null;
        this.callbacks.onBannerChange?.(null);
      }
      return {
        cause: null,
        stalledMs: sinceRender,
        rebuilt: false,
        surfaceEpoch: this.surfaceEpoch,
        banner: null,
      };
    }

    const awaitingFirstFrame = this.renderedFrames === 0 && !packetsAfterRender;
    let rebuilt = false;
    const rebuildCooldownMs =
      PORTAL_FREEZE_AUTO_RECOVER_MS * (1 << Math.min(2, this.consecutiveAutoRebuilds));
    // While host explicitly reports a single-flight capture blocked in flight after first paint,
    // keep the slow bridge calm (show truthful stall banner & block blind clicks without storming rebuilds).
    const allowAutoRebuild = !(captureStalled && this.renderedFrames > 0);
    if (
      allowAutoRebuild &&
      this.consecutiveAutoRebuilds < PORTAL_FREEZE_MAX_AUTO_REBUILDS &&
      sinceRender >= rebuildCooldownMs &&
      (this.lastAutoRebuildAtMs === 0 || t - this.lastAutoRebuildAtMs >= rebuildCooldownMs)
    ) {
      this.surfaceEpoch += 1;
      this.consecutiveAutoRebuilds += 1;
      this.framesAtLastRebuild = this.renderedFrames;
      this.lastAutoRebuildAtMs = t;
      this.lastRenderedAtMs = t;
      this.lastPacketAtMs = 0;
      this.lastInputAtMs = 0;
      this.encoderFramesAdvancedAtMs = 0;
      rebuilt = true;
      this.emitLog(
        "surface_rebuild",
        "warn",
        `auto-rebuild surfaceEpoch=${this.surfaceEpoch} attempt=${this.consecutiveAutoRebuilds} cause=${cause}${awaitingFirstFrame ? " awaitingFirstFrame=1" : ""} stalledMs=${sinceRender}`,
        t,
        cause,
      );
      // Recreating a canvas cannot repair a missing video stream or zero-first-frame blackout.
      // Renegotiate image delivery on that subscription, even if no decoder was ever fed.
      this.callbacks.onRebuildSurface?.(this.surfaceEpoch, cause, {
        type: "config",
        keyframe: true,
        ...(cause === "video_lost" || awaitingFirstFrame ? { videoCodecs: [] } : {}),
      });
    }

    const copy =
      awaitingFirstFrame && cause === "quiet"
        ? PORTAL_AWAITING_FIRST_FRAME_COPY
        : captureStalled && cause === "quiet"
          ? PORTAL_CAPTURE_STALLED_COPY
          : PORTAL_FREEZE_BANNER_COPY[cause];
    const nextBanner: FreezeBannerState = {
      cause,
      title: copy.title,
      detail: copy.detail,
      stalledMs: sinceRender,
      surfaceEpoch: this.surfaceEpoch,
      ...(awaitingFirstFrame ? { awaitingFirstFrame: true } : {}),
      ...(captureStalled ? { captureStalled: true } : {}),
    };
    const changed =
      !this.activeBanner ||
      this.activeBanner.cause !== nextBanner.cause ||
      this.activeBanner.surfaceEpoch !== nextBanner.surfaceEpoch ||
      Boolean(this.activeBanner.awaitingFirstFrame) !== Boolean(nextBanner.awaitingFirstFrame) ||
      Boolean(this.activeBanner.captureStalled) !== Boolean(nextBanner.captureStalled);
    this.activeBanner = nextBanner;
    if (changed) {
      if (!rebuilt) {
        this.emitLog("freeze", "warn", `freeze detected cause=${cause}${awaitingFirstFrame ? " awaitingFirstFrame=1" : ""}${captureStalled ? " captureStalled=1" : ""} stalledMs=${sinceRender}`, t, cause);
      }
      this.callbacks.onBannerChange?.(nextBanner);
    }

    return {
      cause,
      stalledMs: sinceRender,
      rebuilt,
      surfaceEpoch: this.surfaceEpoch,
      banner: nextBanner,
    };
  }
}

export interface PortalInputWatchCallbacks {
  onBypassFallback?: (reason: string, pendingSeq: number) => void;
  onViewerLog?: (entry: PortalViewerLogEntry) => void;
}

/**
 * Detects silent input blackholes (dispatched input unacknowledged for >= 1.8s)
 * and automatically activates relay/fallback bypass with rate-limited `viewer_log`.
 */
export class PortalInputWatch {
  private readonly portalId: string;
  private readonly callbacks: PortalInputWatchCallbacks;
  private readonly limiter: ViewerLogRateLimiter;

  private sentSeq = 0;
  private confirmedSeq = 0;
  private oldestPendingAtMs = 0;
  private bypassActive = false;

  constructor(opts: {
    portalId: string;
    callbacks?: PortalInputWatchCallbacks;
    limiter?: ViewerLogRateLimiter;
  }) {
    this.portalId = opts.portalId;
    this.callbacks = opts.callbacks ?? {};
    this.limiter = opts.limiter ?? new ViewerLogRateLimiter();
  }

  get isBypassActive(): boolean {
    return this.bypassActive;
  }

  get lastSentSeq(): number {
    return this.sentSeq;
  }

  get lastConfirmedSeq(): number {
    return this.confirmedSeq;
  }

  recordInputDispatched(nowMs = Date.now()): number {
    const t = Math.floor(nowMs);
    this.sentSeq += 1;
    if (this.oldestPendingAtMs === 0) {
      this.oldestPendingAtMs = t;
    }
    return this.sentSeq;
  }

  recordInputConfirmed(seq: number): void {
    if (seq > this.confirmedSeq) {
      this.confirmedSeq = seq;
    }
    if (this.confirmedSeq >= this.sentSeq) {
      this.oldestPendingAtMs = 0;
      this.bypassActive = false;
    }
  }

  recordPulseInputSeq(pulseInputSeq: number): void {
    this.recordInputConfirmed(pulseInputSeq);
  }

  evaluate(nowMs = Date.now()): { blackhole: boolean; bypassActive: boolean; pendingMs: number } {
    const t = Math.floor(nowMs);
    if (this.oldestPendingAtMs === 0 || this.confirmedSeq >= this.sentSeq) {
      return { blackhole: false, bypassActive: this.bypassActive, pendingMs: 0 };
    }
    const pendingMs = Math.max(0, t - this.oldestPendingAtMs);
    if (pendingMs >= PORTAL_INPUT_BLACKHOLE_MS) {
      const triggeredNow = !this.bypassActive;
      this.bypassActive = true;
      if (triggeredNow) {
        const reason = `silent input blackhole (${pendingMs}ms, sentSeq=${this.sentSeq}, ackSeq=${this.confirmedSeq})`;
        if (this.limiter.allow(t)) {
          this.callbacks.onViewerLog?.({
            kind: "viewer_log",
            portalId: this.portalId,
            category: "input_blackhole",
            level: "warn",
            message: reason,
            at: t,
          });
        }
        this.callbacks.onBypassFallback?.(reason, this.sentSeq);
      }
      return { blackhole: true, bypassActive: true, pendingMs };
    }
    return { blackhole: false, bypassActive: this.bypassActive, pendingMs };
  }
}
