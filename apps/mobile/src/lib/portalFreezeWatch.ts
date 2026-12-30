/**
 * Mobile Portal Real-Rendered-Frame Freeze Watchdog, Input Blackhole Detector & Viewer Log Limiter.
 *
 * Counts ONLY genuinely rendered frames (`<Image onLoad>` swapped to front surface). Detects
 * `not_drawn` (2s), `video_lost` (3.5s), and `quiet` (3.5s) freeze states with pure-Chinese gentle
 * banners, auto-rebuilds `surfaceEpoch` at 6s, and bypasses silent input blackholes at 1.8s while
 * rate-limiting `viewer_log` reports to <= 20/min.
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
  type PortalPulseMessage,
  type PortalViewerLogCategory,
  type PortalViewerLogEntry,
} from "@herdr-pocket/protocol";

/** Maximum automatic surface rebuilds before a live frame sequence resumes. */
export const PORTAL_FREEZE_MAX_AUTO_REBUILDS = 3;

export const MOBILE_AWAITING_FIRST_FRAME_COPY = {
  title: "首帧尚未到达",
  detail: "暂未收到有效画面帧，正在尝试拉取首帧并恢复画面",
} as const;

export interface MobileFreezeBannerState {
  cause: PortalFreezeCause;
  title: string;
  detail: string;
  stalledMs: number;
  surfaceEpoch: number;
  awaitingFirstFrame?: boolean;
}

export interface MobileFreezeWatchCallbacks {
  onBannerChange?: (banner: MobileFreezeBannerState | null) => void;
  onRebuildSurface?: (surfaceEpoch: number, cause: PortalFreezeCause) => void;
  onViewerLog?: (entry: PortalViewerLogEntry) => void;
}

export class MobileViewerLogRateLimiter {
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
}

export class MobilePortalFreezeWatch {
  private readonly portalId: string;
  private readonly callbacks: MobileFreezeWatchCallbacks;
  private readonly limiter: MobileViewerLogRateLimiter;

  private renderedFrames = 0;
  private lastRenderedAtMs: number;
  private lastPacketAtMs = 0;
  private lastPulseAtMs = 0;
  private lastPulseEncoderFrames = 0;
  private encoderAdvancedAtMs = 0;
  private lastInputAtMs = 0;
  private surfaceEpoch = 0;
  private lastRebuildAtMs = 0;
  private consecutiveAutoRebuilds = 0;
  private framesAtLastRebuild = 0;
  private startedAtMs: number;
  private activeBanner: MobileFreezeBannerState | null = null;

  constructor(opts: {
    portalId: string;
    nowMs?: number;
    callbacks?: MobileFreezeWatchCallbacks;
    limiter?: MobileViewerLogRateLimiter;
  }) {
    const t = Math.floor(opts.nowMs ?? Date.now());
    this.portalId = opts.portalId;
    this.callbacks = opts.callbacks ?? {};
    this.limiter = opts.limiter ?? new MobileViewerLogRateLimiter();
    this.startedAtMs = t;
    this.lastRenderedAtMs = t;
  }

  get currentSurfaceEpoch(): number {
    return this.surfaceEpoch;
  }

  get totalRenderedFrames(): number {
    return this.renderedFrames;
  }

  get banner(): MobileFreezeBannerState | null {
    return this.activeBanner;
  }

  /** Called ONLY after `<Image onLoad>` renders a real frame onto the visible front slot. */
  recordRenderedFrame(nowMs = Date.now()): void {
    const t = Math.floor(nowMs);
    this.renderedFrames += 1;
    this.lastRenderedAtMs = t;
    this.lastPacketAtMs = Math.max(this.lastPacketAtMs, t);
    this.encoderAdvancedAtMs = 0;
    if (this.renderedFrames > this.framesAtLastRebuild + 1) this.consecutiveAutoRebuilds = 0;
    if (this.activeBanner !== null) {
      this.activeBanner = null;
      this.callbacks.onBannerChange?.(null);
    }
  }

  recordPacketReceived(nowMs = Date.now()): void {
    this.lastPacketAtMs = Math.max(this.lastPacketAtMs, Math.floor(nowMs));
    this.encoderAdvancedAtMs = 0;
  }

  recordHeartbeat(nowMs = Date.now()): void {
    this.lastPulseAtMs = Math.max(this.lastPulseAtMs, Math.floor(nowMs));
  }

  recordPulse(pulse: PortalPulseMessage, nowMs = Date.now()): void {
    const t = Math.floor(nowMs);
    this.lastPulseAtMs = t;
    if (pulse.encoderFrames > this.lastPulseEncoderFrames) {
      this.lastPulseEncoderFrames = pulse.encoderFrames;
      if (pulse.encoderFrames > this.renderedFrames && this.encoderAdvancedAtMs === 0) {
        this.encoderAdvancedAtMs = t;
      }
    } else {
      this.encoderAdvancedAtMs = 0;
    }
  }

  recordUserInput(nowMs = Date.now()): void {
    this.lastInputAtMs = Math.max(this.lastInputAtMs, Math.floor(nowMs));
  }

  recordManualReconnect(nowMs = Date.now()): number {
    const t = Math.floor(nowMs);
    this.surfaceEpoch += 1;
    this.lastRebuildAtMs = t;
    this.consecutiveAutoRebuilds = 0;
    this.lastRenderedAtMs = t;
    this.lastPacketAtMs = 0;
    this.lastInputAtMs = 0;
    this.encoderAdvancedAtMs = 0;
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
    banner: MobileFreezeBannerState | null;
  } {
    const t = Math.floor(nowMs);
    const sinceRender = Math.max(0, t - this.lastRenderedAtMs);
    const packetsAfterRender = this.lastPacketAtMs > this.lastRenderedAtMs;
    const encoderMovedWithoutPackets =
      this.encoderAdvancedAtMs > 0 && this.lastPacketAtMs < this.encoderAdvancedAtMs;

    let cause: PortalFreezeCause | null = null;
    if (packetsAfterRender && sinceRender >= PORTAL_FREEZE_NOT_DRAWN_MS) {
      cause = "not_drawn";
    } else if (
      encoderMovedWithoutPackets &&
      t - this.encoderAdvancedAtMs >= PORTAL_FREEZE_VIDEO_LOST_MS
    ) {
      cause = "video_lost";
    } else if (
      sinceRender >= PORTAL_FREEZE_QUIET_MS &&
      (this.lastPulseAtMs === 0 ||
        t - this.lastPulseAtMs >= PORTAL_FREEZE_QUIET_MS ||
        this.lastInputAtMs > this.lastRenderedAtMs)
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
    if (
      this.consecutiveAutoRebuilds < PORTAL_FREEZE_MAX_AUTO_REBUILDS &&
      sinceRender >= rebuildCooldownMs &&
      (this.lastRebuildAtMs === 0 || t - this.lastRebuildAtMs >= rebuildCooldownMs)
    ) {
      this.surfaceEpoch += 1;
      this.consecutiveAutoRebuilds += 1;
      this.framesAtLastRebuild = this.renderedFrames;
      this.lastRebuildAtMs = t;
      this.lastRenderedAtMs = t;
      this.lastPacketAtMs = 0;
      this.lastInputAtMs = 0;
      this.encoderAdvancedAtMs = 0;
      rebuilt = true;
      this.emitLog(
        "surface_rebuild",
        "warn",
        `mobile auto-rebuild surfaceEpoch=${this.surfaceEpoch} attempt=${this.consecutiveAutoRebuilds} cause=${cause}${awaitingFirstFrame ? " awaitingFirstFrame=1" : ""} stalledMs=${sinceRender}`,
        t,
        cause,
      );
      this.callbacks.onRebuildSurface?.(this.surfaceEpoch, cause);
    }

    const copy =
      awaitingFirstFrame && cause === "quiet"
        ? MOBILE_AWAITING_FIRST_FRAME_COPY
        : PORTAL_FREEZE_BANNER_COPY[cause];
    const nextBanner: MobileFreezeBannerState = {
      cause,
      title: copy.title,
      detail: copy.detail,
      stalledMs: sinceRender,
      surfaceEpoch: this.surfaceEpoch,
      ...(awaitingFirstFrame ? { awaitingFirstFrame: true } : {}),
    };
    const changed =
      !this.activeBanner ||
      this.activeBanner.cause !== nextBanner.cause ||
      this.activeBanner.surfaceEpoch !== nextBanner.surfaceEpoch ||
      Boolean(this.activeBanner.awaitingFirstFrame) !== Boolean(nextBanner.awaitingFirstFrame);
    this.activeBanner = nextBanner;
    if (changed) {
      if (!rebuilt) {
        this.emitLog("freeze", "warn", `mobile freeze cause=${cause}${awaitingFirstFrame ? " awaitingFirstFrame=1" : ""} stalledMs=${sinceRender}`, t, cause);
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

export class MobilePortalInputWatch {
  private readonly portalId: string;
  private readonly onBypassFallback?: (reason: string, pendingSeq: number) => void;
  private readonly onViewerLog?: (entry: PortalViewerLogEntry) => void;
  private readonly limiter: MobileViewerLogRateLimiter;

  private sentSeq = 0;
  private confirmedSeq = 0;
  private oldestPendingAtMs = 0;
  private bypassActive = false;
  private lastRawPulseSeq = 0;
  private pulseSeqOffset = 0;
  private lastBypassTriggeredAtMs = 0;
  private recoveryCount = 0;

  constructor(opts: {
    portalId: string;
    onBypassFallback?: (reason: string, pendingSeq: number) => void;
    onViewerLog?: (entry: PortalViewerLogEntry) => void;
    limiter?: MobileViewerLogRateLimiter;
  }) {
    this.portalId = opts.portalId;
    this.onBypassFallback = opts.onBypassFallback;
    this.onViewerLog = opts.onViewerLog;
    this.limiter = opts.limiter ?? new MobileViewerLogRateLimiter();
  }

  get isBypassActive(): boolean {
    return this.bypassActive;
  }

  get totalRecoveries(): number {
    return this.recoveryCount;
  }

  recordInputDispatched(nowMs = Date.now()): number {
    this.sentSeq += 1;
    if (this.oldestPendingAtMs === 0) this.oldestPendingAtMs = Math.floor(nowMs);
    return this.sentSeq;
  }

  recordInputConfirmed(seq: number): void {
    if (seq > this.confirmedSeq) this.confirmedSeq = seq;
    if (this.confirmedSeq >= this.sentSeq) {
      this.oldestPendingAtMs = 0;
      this.bypassActive = false;
    }
  }

  /** Authoritative confirmation when a `portal.input` RPC resolves cleanly from hostd. */
  recordRpcConfirmed(seq: number): void {
    this.recordInputConfirmed(seq);
  }

  /** Clears a failed/aborted input sequence from blocking future blackhole detection if it was the only pending item. */
  recordRpcFailed(seq: number): void {
    if (seq > this.confirmedSeq && seq >= this.sentSeq) {
      this.oldestPendingAtMs = 0;
    }
  }

  /**
   * Reconciles hostd's 1Hz `portal_pulse.inputSeq` safely across watcher rehomes:
   * if a recreated hostd watcher resets its local counter back to 0 (`rawSeq < lastRawPulseSeq`),
   * rebase the offset so mobile's monotonic `sentSeq` never false-triggers `input_blackhole`.
   */
  recordPulseInputSeq(rawSeq: number): void {
    if (!Number.isFinite(rawSeq) || rawSeq < 0) return;
    const clean = Math.floor(rawSeq);
    if (clean < this.lastRawPulseSeq) {
      this.pulseSeqOffset = Math.max(this.pulseSeqOffset, this.confirmedSeq);
    }
    this.lastRawPulseSeq = clean;
    this.recordInputConfirmed(this.pulseSeqOffset + clean);
  }

  /** Resets pending blackhole timer & rebases pulse offset after transport switch or surface rebuild. */
  resetForRehome(): void {
    this.pulseSeqOffset = Math.max(this.pulseSeqOffset, this.sentSeq);
    this.lastRawPulseSeq = 0;
    this.confirmedSeq = Math.max(this.confirmedSeq, this.sentSeq);
    this.oldestPendingAtMs = 0;
    this.bypassActive = false;
  }

  evaluate(nowMs = Date.now()): { blackhole: boolean; bypassActive: boolean; pendingMs: number } {
    const t = Math.floor(nowMs);
    if (this.oldestPendingAtMs === 0 || this.confirmedSeq >= this.sentSeq) {
      return { blackhole: false, bypassActive: this.bypassActive, pendingMs: 0 };
    }
    const pendingMs = Math.max(0, t - this.oldestPendingAtMs);
    if (pendingMs >= PORTAL_INPUT_BLACKHOLE_MS) {
      const cooldownElapsed = this.lastBypassTriggeredAtMs > 0 && t - this.lastBypassTriggeredAtMs >= PORTAL_INPUT_BLACKHOLE_MS * 2;
      const triggeredNow = !this.bypassActive || cooldownElapsed;
      this.bypassActive = true;
      if (triggeredNow) {
        this.lastBypassTriggeredAtMs = t;
        this.recoveryCount += 1;
        const reason = `mobile input blackhole (${pendingMs}ms, sentSeq=${this.sentSeq}, ackSeq=${this.confirmedSeq})`;
        if (this.limiter.allow(t)) {
          this.onViewerLog?.({
            kind: "viewer_log",
            portalId: this.portalId,
            category: "input_blackhole",
            level: "warn",
            message: reason,
            at: t,
          });
        }
        this.onBypassFallback?.(reason, this.sentSeq);
      }
      return { blackhole: true, bypassActive: true, pendingMs };
    }
    return { blackhole: false, bypassActive: this.bypassActive, pendingMs };
  }
}
