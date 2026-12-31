/**
 * Pure TypeScript timing & phase state machine for Mobile's dual-phone
 * near-field partner contact exchange stage (`MobilePartnerPhoneBumpStage`).
 * Zero React Native imports so Node unit tests execute every transition directly.
 */

/** Stage 1 (0–260ms): both slim phone models tilt gently and approach top-edge contact. */
export const MOBILE_BUMP_APPROACH_MS = 260;
/** Stage 2 (260–680ms): top-edge contact radial pearlescent glow + ripple + elastic rebound. */
export const MOBILE_BUMP_GLOW_END_MS = 680;
/** Stage 3 (680–1050ms): partner contact card glides into the receiving handset and settles. */
export const MOBILE_BUMP_SETTLE_END_MS = 1_050;
/** Fast calm settle duration (ms) when system reduced-motion preference is enabled. */
export const MOBILE_BUMP_REDUCED_SETTLE_MS = 120;

export type MobilePartnerBumpPhase =
  | "idle"
  | "approaching"
  | "kiss_glow"
  | "card_transfer"
  | "connected";

export interface MobilePartnerBumpMeta {
  phase: MobilePartnerBumpPhase;
  statusLabel: string;
  actionLabel: string;
  peerBadgeText: string;
  isAnimating: boolean;
}

export interface MobilePartnerBumpDeps {
  onPhaseChange: (phase: MobilePartnerBumpPhase, runId: number) => void;
  reducedMotion?: () => boolean;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export function resolveMobilePartnerBumpMeta(opts: {
  phase: MobilePartnerBumpPhase;
  hasInvite: boolean;
  peerName?: string;
}): MobilePartnerBumpMeta {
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

export class MobilePartnerBumpController {
  private readonly deps: MobilePartnerBumpDeps;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private timers: Array<ReturnType<typeof setTimeout>> = [];
  private runId = 0;
  private phase: MobilePartnerBumpPhase = "idle";
  private disposed = false;

  constructor(deps: MobilePartnerBumpDeps) {
    this.deps = deps;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h));
  }

  get currentPhase(): MobilePartnerBumpPhase {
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
      this.schedule(MOBILE_BUMP_REDUCED_SETTLE_MS, activeRun, () => {
        this.transition("connected", activeRun);
      });
      return activeRun;
    }

    this.transition("approaching", activeRun);
    this.schedule(MOBILE_BUMP_APPROACH_MS, activeRun, () => {
      this.transition("kiss_glow", activeRun);
    });
    this.schedule(MOBILE_BUMP_GLOW_END_MS, activeRun, () => {
      this.transition("card_transfer", activeRun);
    });
    this.schedule(MOBILE_BUMP_SETTLE_END_MS, activeRun, () => {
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

  private transition(next: MobilePartnerBumpPhase, expectedRun: number): void {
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
