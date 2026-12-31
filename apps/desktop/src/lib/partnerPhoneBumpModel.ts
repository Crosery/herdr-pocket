/**
 * Deterministic state machine & timing contract for the Atmamis dual-phone
 * near-field partner contact exchange animation ("双机轻碰连接").
 *
 * Pure TypeScript with zero DOM or React dependencies so unit tests can drive
 * every transition and rapid-replay edge case deterministically.
 */

/** Stage 1 (0–260ms): both phones tilt gently in 3D perspective and glide until their top edges meet. */
export const BUMP_STAGE_APPROACH_MS = 260;
/** Stage 2 (260–680ms): top-edge contact triggers multi-layer pearlescent radial glow, ripple, and soft micro-rebound. */
export const BUMP_STAGE_GLOW_END_MS = 680;
/** Stage 3 (680–1050ms): partner avatar and contact card glide into the receiving screen and settle into connected breath. */
export const BUMP_STAGE_SETTLE_END_MS = 1_050;
/** Fast calm settle duration (ms) when `prefers-reduced-motion: reduce` is enabled. */
export const BUMP_REDUCED_MOTION_SETTLE_MS = 120;

export type PartnerBumpPhase =
  | "idle"
  | "approaching"
  | "kiss_glow"
  | "card_transfer"
  | "connected";

export interface PartnerBumpPhaseMeta {
  phase: PartnerBumpPhase;
  statusLabel: string;
  actionLabel: string;
  peerBadgeText: string;
  isAnimating: boolean;
}

export interface PartnerBumpTimelineDeps {
  onPhaseChange: (phase: PartnerBumpPhase, runId: number) => void;
  reducedMotion?: () => boolean;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * Resolves concise, zero-emoji Chinese copy for the current bump stage.
 */
export function resolvePartnerBumpPhaseMeta(opts: {
  phase: PartnerBumpPhase;
  hasInvite: boolean;
  peerName?: string;
}): PartnerBumpPhaseMeta {
  const cleanPeer = (opts.peerName || "").trim();
  switch (opts.phase) {
    case "approaching":
      return {
        phase: "approaching",
        statusLabel: "双机靠近微倾中…",
        actionLabel: "重播碰一碰",
        peerBadgeText: cleanPeer ? `${cleanPeer} 靠近中` : "好友手机靠近中",
        isAnimating: true,
      };
    case "kiss_glow":
      return {
        phase: "kiss_glow",
        statusLabel: "顶缘轻碰 · 近场光波交接",
        actionLabel: "重播碰一碰",
        peerBadgeText: "近场光波同步中",
        isAnimating: true,
      };
    case "card_transfer":
      return {
        phase: "card_transfer",
        statusLabel: "伙伴名片顺滑送达…",
        actionLabel: "重播碰一碰",
        peerBadgeText: cleanPeer ? `${cleanPeer} 名片落位` : "名片流转落位",
        isAnimating: true,
      };
    case "connected":
      return {
        phase: "connected",
        statusLabel: cleanPeer ? `已与 ${cleanPeer} 牵手连接` : "已牵手连接 · 名片已就绪",
        actionLabel: "再碰一次",
        peerBadgeText: cleanPeer ? `${cleanPeer} · 已牵手` : "已牵手连接",
        isAnimating: false,
      };
    case "idle":
    default:
      return {
        phase: "idle",
        statusLabel: opts.hasInvite ? "邀请已就绪 · 靠近碰一碰" : "双机待机 · 贴近传名片",
        actionLabel: "预览碰一碰",
        peerBadgeText: cleanPeer ? `${cleanPeer} · 待连接` : opts.hasInvite ? "待好友轻碰加入" : "等待受邀好友",
        isAnimating: false,
      };
  }
}

/**
 * Monotonic, leak-free timeline controller for the 3-stage near-field phone
 * bump sequence. Rapid repeat `trigger()` calls immediately cancel all prior
 * timers and increment `runId` so stale callbacks can never ghost-transition.
 */
export class PartnerBumpTimelineController {
  private readonly deps: PartnerBumpTimelineDeps;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private timers: Array<ReturnType<typeof setTimeout>> = [];
  private runId = 0;
  private phase: PartnerBumpPhase = "idle";
  private disposed = false;

  constructor(deps: PartnerBumpTimelineDeps) {
    this.deps = deps;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h));
  }

  get currentPhase(): PartnerBumpPhase {
    return this.phase;
  }

  get currentRunId(): number {
    return this.runId;
  }

  get pendingTimerCount(): number {
    return this.timers.length;
  }

  trigger(): number {
    if (this.disposed) return this.runId;
    this.clearTimers();
    const activeRun = ++this.runId;

    if (this.deps.reducedMotion?.()) {
      this.transition("card_transfer", activeRun);
      this.schedule(BUMP_REDUCED_MOTION_SETTLE_MS, activeRun, () => {
        this.transition("connected", activeRun);
      });
      return activeRun;
    }

    this.transition("approaching", activeRun);
    this.schedule(BUMP_STAGE_APPROACH_MS, activeRun, () => {
      this.transition("kiss_glow", activeRun);
    });
    this.schedule(BUMP_STAGE_GLOW_END_MS, activeRun, () => {
      this.transition("card_transfer", activeRun);
    });
    this.schedule(BUMP_STAGE_SETTLE_END_MS, activeRun, () => {
      this.transition("connected", activeRun);
    });
    return activeRun;
  }

  reset(): void {
    if (this.disposed) return;
    this.clearTimers();
    const activeRun = ++this.runId;
    this.transition("idle", activeRun);
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.runId += 1;
  }

  private transition(next: PartnerBumpPhase, expectedRun: number): void {
    if (this.disposed || expectedRun !== this.runId) return;
    this.phase = next;
    this.deps.onPhaseChange(next, expectedRun);
  }

  private schedule(delayMs: number, expectedRun: number, fn: () => void): void {
    const handle = this.setTimer(() => {
      this.timers = this.timers.filter((t) => t !== handle);
      if (this.disposed || expectedRun !== this.runId) return;
      fn();
    }, delayMs);
    this.timers.push(handle);
  }

  private clearTimers(): void {
    for (const h of this.timers) {
      this.clearTimer(h);
    }
    this.timers = [];
  }
}
