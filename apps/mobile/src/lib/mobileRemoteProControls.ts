/**
 * Mobile Pro Remote Control State Machines & Helpers (Zero-RN-Dependency Pure Module).
 *
 * Centralizes:
 * 1. Quality / low-latency streaming tiers (`smooth` / `hd` / `low_latency` / `saver`) without
 *    breaking legacy `MOBILE_PRESETS` contracts.
 * 2. Adjustable trackpad sensitivity presets (`0.65x` .. `1.85x`).
 * 3. Sticky modifier key state machine (single-tap one-shot latch + double-tap/long-press lock).
 * 4. rAF-aligned, zero-jitter `MobilePointerMoveCoalescer` with adaptive direct/relay pacing
 *    and immediate flush prior to discrete clicks/wheels.
 * 5. External open-source remote desktop fallback synthesis when connected to older hostd builds.
 */
import {
  RDP_DEFAULT_PORT,
  RUSTDESK_DIRECT_PORT,
  SUNSHINE_HTTPS_PORT,
  SUNSHINE_WEBUI_PORT,
  VNC_DEFAULT_PORT,
  buildAllRemoteDesktopLaunchPlans,
  type HostRemoteDesktopInfo,
  type HostRemoteDesktopService,
  type PortalQualityMode,
  type RemoteAddressStrategy,
  type RemoteDesktopLaunchPlan,
} from "@herdr-pocket/protocol";
import { clampMobileTrackpadSensitivity } from "./portalCursorMath";

// ---------------------------------------------------------------------------
// 1. Quality / Latency Streaming Tiers
// ---------------------------------------------------------------------------

export type MobileRemoteQualityTierId = "low_latency" | "smooth" | "hd" | "saver";

export interface MobileRemoteQualityTier {
  readonly id: MobileRemoteQualityTierId;
  readonly label: string;
  readonly shortLabel: string;
  readonly desc: string;
  readonly fps: number;
  readonly maxWidth: number;
  readonly quality: number;
  readonly qualityMode: PortalQualityMode;
  readonly legacyPresetId: "crisp30" | "ultra24" | "saver15";
}

export const MOBILE_REMOTE_QUALITY_TIERS: readonly MobileRemoteQualityTier[] = [
  {
    id: "low_latency",
    label: "极致低延迟 60帧",
    shortLabel: "低延迟",
    desc: "60fps · 1280p 极速跟手 · 滑动光标与拖拽零拖影",
    fps: 60,
    maxWidth: 1280,
    quality: 68,
    qualityMode: "hd60",
    legacyPresetId: "crisp30",
  },
  {
    id: "smooth",
    label: "流畅 30帧",
    shortLabel: "流畅",
    desc: "默认推荐 · 1440p 清晰与跟手平衡",
    fps: 30,
    maxWidth: 1440,
    quality: 78,
    qualityMode: "hd30",
    legacyPresetId: "crisp30",
  },
  {
    id: "hd",
    label: "高清 24帧",
    shortLabel: "高清",
    desc: "1920p 文字锐利 · 适合看代码、终端与细小按钮",
    fps: 24,
    maxWidth: 1920,
    quality: 86,
    qualityMode: "sharp_hold",
    legacyPresetId: "ultra24",
  },
  {
    id: "saver",
    label: "省流 15帧",
    shortLabel: "省流",
    desc: "1080p 弱网稳定 · 降低流量消耗",
    fps: 15,
    maxWidth: 1080,
    quality: 68,
    qualityMode: "smooth",
    legacyPresetId: "saver15",
  },
] as const;

export const MOBILE_QUICK_CYCLE_TIER_IDS: readonly MobileRemoteQualityTierId[] = [
  "smooth",
  "hd",
  "low_latency",
] as const;

export function getMobileQualityTier(id: MobileRemoteQualityTierId): MobileRemoteQualityTier {
  return MOBILE_REMOTE_QUALITY_TIERS.find((t) => t.id === id) ?? MOBILE_REMOTE_QUALITY_TIERS[1]!;
}

export function qualityTierFromLegacyPreset(presetId: "crisp30" | "ultra24" | "saver15"): MobileRemoteQualityTierId {
  if (presetId === "ultra24") return "hd";
  if (presetId === "saver15") return "saver";
  return "smooth";
}

/** Cycles through `流畅 -> 高清 -> 极致低延迟 -> 流畅` for 1-tap toolbar switching. */
export function nextMobileQuickQualityTier(current: MobileRemoteQualityTierId): MobileRemoteQualityTier {
  const idx = MOBILE_QUICK_CYCLE_TIER_IDS.indexOf(current);
  const nextId = MOBILE_QUICK_CYCLE_TIER_IDS[(idx + 1) % MOBILE_QUICK_CYCLE_TIER_IDS.length]!;
  return getMobileQualityTier(nextId);
}

// ---------------------------------------------------------------------------
// 2. Adjustable Trackpad Sensitivity Presets
// ---------------------------------------------------------------------------

export interface TrackpadSensitivityPreset {
  readonly value: number;
  readonly label: string;
  readonly shortLabel: string;
}

export const MOBILE_TRACKPAD_SENSITIVITY_PRESETS: readonly TrackpadSensitivityPreset[] = [
  { value: 0.65, label: "精细 0.65x", shortLabel: "0.65x" },
  { value: 1.0, label: "标准 1.0x", shortLabel: "1.0x" },
  { value: 1.4, label: "敏捷 1.4x", shortLabel: "1.4x" },
  { value: 1.85, label: "极速 1.85x", shortLabel: "1.85x" },
] as const;

export function cycleTrackpadSensitivity(current: number): number {
  const clamped = clampMobileTrackpadSensitivity(current);
  const idx = MOBILE_TRACKPAD_SENSITIVITY_PRESETS.findIndex((p) => Math.abs(p.value - clamped) < 0.08);
  const next = MOBILE_TRACKPAD_SENSITIVITY_PRESETS[(idx + 1) % MOBILE_TRACKPAD_SENSITIVITY_PRESETS.length]!;
  return next.value;
}

export function formatTrackpadSensitivityShort(value: number): string {
  const clamped = clampMobileTrackpadSensitivity(value);
  return `${clamped.toFixed(2).replace(/(\.\d)0$/, "$1")}x`;
}

// ---------------------------------------------------------------------------
// 3. Sticky Modifier Key State Machine (One-Shot Latch + Double-Tap / Long-Press Lock)
// ---------------------------------------------------------------------------

export type StickyModifierKey = "meta" | "ctrl" | "alt" | "shift";

/** Window (ms) within which a second tap on a latched modifier promotes it to locked hold. */
export const STICKY_MODIFIER_DOUBLE_TAP_MS = 320;

export interface StickyModifierState {
  readonly latched: readonly StickyModifierKey[];
  readonly locked: readonly StickyModifierKey[];
  readonly lastTapByKey: Readonly<Partial<Record<StickyModifierKey, number>>>;
}

export const INITIAL_STICKY_MODIFIERS: StickyModifierState = {
  latched: [],
  locked: [],
  lastTapByKey: {},
};

export function getStickyModifierStatus(
  state: StickyModifierState,
  key: StickyModifierKey,
): "off" | "latched" | "locked" {
  if (state.locked.includes(key)) return "locked";
  if (state.latched.includes(key)) return "latched";
  return "off";
}

/**
 * Handles a tap on a modifier chip:
 * - Off -> One-shot latch (auto-releases after next key/click)
 * - Latched within `STICKY_MODIFIER_DOUBLE_TAP_MS` -> Locked hold (stays active across keys)
 * - Latched after window OR already locked -> Off
 */
export function tapStickyModifier(
  state: StickyModifierState,
  key: StickyModifierKey,
  nowMs: number,
): StickyModifierState {
  const prevTap = state.lastTapByKey[key];
  if (state.locked.includes(key)) {
    return {
      latched: state.latched.filter((k) => k !== key),
      locked: state.locked.filter((k) => k !== key),
      lastTapByKey: { ...state.lastTapByKey, [key]: undefined },
    };
  }
  if (state.latched.includes(key)) {
    if (typeof prevTap === "number" && nowMs - prevTap <= STICKY_MODIFIER_DOUBLE_TAP_MS) {
      return {
        latched: state.latched.filter((k) => k !== key),
        locked: [...state.locked, key],
        lastTapByKey: { ...state.lastTapByKey, [key]: undefined },
      };
    }
    return {
      latched: state.latched.filter((k) => k !== key),
      locked: state.locked,
      lastTapByKey: { ...state.lastTapByKey, [key]: undefined },
    };
  }
  return {
    latched: [...state.latched, key],
    locked: state.locked,
    lastTapByKey: { ...state.lastTapByKey, [key]: nowMs },
  };
}

/** Explicitly toggles locked hold on a modifier chip (e.g. via long-press). */
export function toggleLockStickyModifier(
  state: StickyModifierState,
  key: StickyModifierKey,
): StickyModifierState {
  if (state.locked.includes(key)) {
    return {
      latched: state.latched.filter((k) => k !== key),
      locked: state.locked.filter((k) => k !== key),
      lastTapByKey: { ...state.lastTapByKey, [key]: undefined },
    };
  }
  return {
    latched: state.latched.filter((k) => k !== key),
    locked: [...state.locked, key],
    lastTapByKey: { ...state.lastTapByKey, [key]: undefined },
  };
}

/** Returns deduplicated active modifiers (`locked` + `latched`) for input RPC payloads. */
export function getActiveStickyModifiers(state: StickyModifierState): StickyModifierKey[] {
  const out: StickyModifierKey[] = [...state.locked];
  for (const k of state.latched) {
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

/** Releases one-shot latched modifiers after an input event while preserving locked holds. */
export function consumeOneShotStickyModifiers(state: StickyModifierState): StickyModifierState {
  if (state.latched.length === 0) return state;
  return {
    latched: [],
    locked: state.locked,
    lastTapByKey: {},
  };
}

// ---------------------------------------------------------------------------
// 4. rAF-Coalesced Zero-Jitter Pointer Move Controller
// ---------------------------------------------------------------------------

/** Normalized deadzone threshold (~0.5px on 1440px width) filtering stationary finger micro-jitter. */
export const POINTER_JITTER_EPSILON_NORM = 0.0004;
/** Minimum pacing (ms) between outbound pointer move RPCs on direct LAN/VPN links (~83Hz ceiling). */
export const POINTER_RAF_MIN_INTERVAL_DIRECT_MS = 12;
/** Minimum pacing (ms) between outbound pointer move RPCs on relay links (~42Hz ceiling). */
export const POINTER_RAF_MIN_INTERVAL_RELAY_MS = 24;

export interface PointerMoveSample {
  readonly action: "move" | "drag";
  readonly nx: number;
  readonly ny: number;
}

export interface MobilePointerMoveCoalescerOptions {
  /** Sends a coalesced pointer move/drag sample to the host. */
  dispatch: (sample: PointerMoveSample) => Promise<unknown> | void;
  /** Returns true when the current transport is a low-latency direct link. */
  isDirect?: () => boolean;
  /** Clock provider for deterministic testing. */
  now?: () => number;
  /** Optional rAF scheduler override (defaults to `globalThis.requestAnimationFrame` when present). */
  requestFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
  /** Optional timer scheduler override for pace deferral & headless environments. */
  setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  /** Custom micro-jitter suppression epsilon in normalized `[0, 1]` coordinates. */
  jitterEpsilon?: number;
}

export interface PointerMoveCoalescerStats {
  enqueued: number;
  dispatched: number;
  coalesced: number;
  jitterDropped: number;
}

/**
 * Aligns rapid pointer move/drag updates to animation frames (`requestAnimationFrame`),
 * drops sub-pixel stationary finger jitter, caps send rate by transport (direct vs relay),
 * and supports synchronous `flushNow()` before discrete clicks/wheels so clicks never lag.
 */
export class MobilePointerMoveCoalescer {
  private readonly dispatch: MobilePointerMoveCoalescerOptions["dispatch"];
  private readonly isDirect: () => boolean;
  private readonly now: () => number;
  private readonly reqFrame: ((cb: () => void) => number) | null;
  private readonly cxlFrame: ((id: number) => void) | null;
  private readonly setTimerFn: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimerFn: (id: ReturnType<typeof setTimeout>) => void;
  private readonly jitterEpsilon: number;

  private pending: PointerMoveSample | null = null;
  private lastDispatched: PointerMoveSample | null = null;
  private lastDispatchedAt = 0;
  private inFlight = false;
  private rafId: number | null = null;
  private timerId: ReturnType<typeof setTimeout> | null = null;

  private enqueuedCount = 0;
  private dispatchedCount = 0;
  private coalescedCount = 0;
  private jitterDroppedCount = 0;

  constructor(opts: MobilePointerMoveCoalescerOptions) {
    this.dispatch = opts.dispatch;
    this.isDirect = opts.isDirect ?? (() => true);
    this.now = opts.now ?? (() => Date.now());
    const g = globalThis as {
      requestAnimationFrame?: (cb: () => void) => number;
      cancelAnimationFrame?: (id: number) => void;
    };
    this.reqFrame =
      opts.requestFrame ??
      (typeof g.requestAnimationFrame === "function" ? (cb) => g.requestAnimationFrame!(cb) : null);
    this.cxlFrame =
      opts.cancelFrame ??
      (typeof g.cancelAnimationFrame === "function" ? (id) => g.cancelAnimationFrame!(id) : null);
    this.setTimerFn = opts.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimerFn = opts.clearTimer ?? ((id) => clearTimeout(id));
    this.jitterEpsilon = opts.jitterEpsilon ?? POINTER_JITTER_EPSILON_NORM;
  }

  get stats(): PointerMoveCoalescerStats {
    return {
      enqueued: this.enqueuedCount,
      dispatched: this.dispatchedCount,
      coalesced: this.coalescedCount,
      jitterDropped: this.jitterDroppedCount,
    };
  }

  enqueue(sample: PointerMoveSample): boolean {
    const nx = Math.max(0, Math.min(1, Number.isFinite(sample.nx) ? sample.nx : 0.5));
    const ny = Math.max(0, Math.min(1, Number.isFinite(sample.ny) ? sample.ny : 0.5));
    const normSample: PointerMoveSample = { action: sample.action, nx, ny };
    this.enqueuedCount += 1;

    // Suppress sub-pixel micro-jitter against the last dispatched point unless hitting an edge or changing action.
    const ref = this.pending ?? this.lastDispatched;
    const atEdge = nx === 0 || nx === 1 || ny === 0 || ny === 1;
    if (
      ref &&
      ref.action === normSample.action &&
      !atEdge &&
      Math.hypot(nx - ref.nx, ny - ref.ny) < this.jitterEpsilon
    ) {
      this.jitterDroppedCount += 1;
      return false;
    }

    if (this.pending !== null) {
      this.coalescedCount += 1;
    }
    this.pending = normSample;
    this.scheduleNext();
    return true;
  }

  /** Immediately flushes any pending move position before a discrete click/down/up/wheel. */
  flushNow(): boolean {
    this.clearSchedules();
    if (!this.pending || this.inFlight) return false;
    this.dispatchPending();
    return true;
  }

  /** Drops any pending queued sample and cancels timers/rAF (e.g. on gesture cancel or unmount). */
  cancel(): void {
    this.pending = null;
    this.clearSchedules();
  }

  /** Resets jitter reference & pending queue (e.g. when switching portals). */
  reset(): void {
    this.cancel();
    this.lastDispatched = null;
    this.lastDispatchedAt = 0;
  }

  private clearSchedules(): void {
    if (this.rafId !== null && this.cxlFrame) {
      this.cxlFrame(this.rafId);
    }
    this.rafId = null;
    if (this.timerId !== null) {
      this.clearTimerFn(this.timerId);
      this.timerId = null;
    }
  }

  private scheduleNext(): void {
    if (this.inFlight || !this.pending || this.rafId !== null || this.timerId !== null) return;
    const minInterval = this.isDirect() ? POINTER_RAF_MIN_INTERVAL_DIRECT_MS : POINTER_RAF_MIN_INTERVAL_RELAY_MS;
    const elapsed = this.lastDispatchedAt > 0 ? this.now() - this.lastDispatchedAt : minInterval;
    const remaining = minInterval - elapsed;
    if (remaining > 0) {
      this.timerId = this.setTimerFn(() => {
        this.timerId = null;
        this.scheduleOrDispatch();
      }, remaining);
      return;
    }
    if (this.reqFrame) {
      this.rafId = this.reqFrame(() => {
        this.rafId = null;
        this.dispatchPending();
      });
    } else {
      this.dispatchPending();
    }
  }

  private scheduleOrDispatch(): void {
    if (this.inFlight || !this.pending) return;
    if (this.reqFrame) {
      this.rafId = this.reqFrame(() => {
        this.rafId = null;
        this.dispatchPending();
      });
    } else {
      this.dispatchPending();
    }
  }

  private dispatchPending(): void {
    if (this.inFlight || !this.pending) return;
    const sample = this.pending;
    this.pending = null;
    this.lastDispatched = sample;
    this.lastDispatchedAt = this.now();
    this.dispatchedCount += 1;
    this.inFlight = true;
    const finish = () => {
      this.inFlight = false;
      if (this.pending) this.scheduleNext();
    };
    try {
      const res = this.dispatch(sample);
      if (res && typeof (res as Promise<unknown>).finally === "function") {
        void (res as Promise<unknown>).catch(() => {}).finally(finish);
      } else {
        finish();
      }
    } catch {
      finish();
    }
  }
}

// ---------------------------------------------------------------------------
// 5. Fallback External Remote Desktop Synthesis (for Legacy Hosts)
// ---------------------------------------------------------------------------

/**
 * Builds fallback install/connect cards when connected to an older hostd that does not yet
 * return `capabilities.remoteDesktop`, using the host's platform and optional active direct IP.
 */
export function resolveMobileRemoteDesktopPlans(opts: {
  remoteDesktop?: HostRemoteDesktopInfo | null;
  hostPlatform?: string | null;
  fallbackAddress?: string | null;
  strategy?: RemoteAddressStrategy;
}): { info: HostRemoteDesktopInfo; plans: RemoteDesktopLaunchPlan[]; isFallback: boolean } {
  if (opts.remoteDesktop && opts.remoteDesktop.services.length > 0) {
    return {
      info: opts.remoteDesktop,
      plans: buildAllRemoteDesktopLaunchPlans(opts.remoteDesktop, { strategy: opts.strategy }),
      isFallback: false,
    };
  }
  const platform = (opts.hostPlatform ?? "darwin").toLowerCase();
  const isWin = platform.startsWith("win");
  const isMac = platform === "darwin" || platform === "macos";
  const services: HostRemoteDesktopService[] = [
    {
      id: "sunshine",
      name: "Sunshine",
      license: "GPL-3.0",
      installed: false,
      running: false,
      port: SUNSHINE_HTTPS_PORT,
      webUiPort: SUNSHINE_WEBUI_PORT,
      installCommand: isWin
        ? "winget install --id LizardByte.Sunshine -e"
        : isMac
          ? "brew install LizardByte/homebrew/sunshine"
          : "flatpak install -y flathub dev.lizardbyte.app.Sunshine",
    },
    {
      id: "rustdesk",
      name: "RustDesk",
      license: "AGPL-3.0",
      installed: false,
      running: false,
      port: RUSTDESK_DIRECT_PORT,
      installCommand: isWin
        ? "winget install --id RustDesk.RustDesk -e"
        : isMac
          ? "brew install --cask rustdesk"
          : "flatpak install -y flathub com.rustdesk.RustDesk",
    },
    isWin
      ? {
          id: "rdp",
          name: "Windows 远程桌面",
          license: "系统原生",
          installed: true,
          running: false,
          port: RDP_DEFAULT_PORT,
          enableCommand:
            "Set-ItemProperty -Path 'HKLM:\\System\\CurrentControlSet\\Control\\Terminal Server' -Name 'fDenyTSConnections' -Value 0; Enable-NetFirewallRule -DisplayGroup 'Remote Desktop'",
        }
      : {
          id: "vnc",
          name: isMac ? "macOS 屏幕共享" : "Linux VNC 共享",
          license: isMac ? "系统原生" : "开源协议",
          installed: isMac,
          running: false,
          port: VNC_DEFAULT_PORT,
          ...(isMac
            ? { enableCommand: 'open "x-apple.systempreferences:com.apple.Sharing-Settings.extension"' }
            : { installCommand: "sudo apt install -y tigervnc-scraping-server" }),
        },
  ];
  const fallbackAddr = opts.fallbackAddress?.trim() || null;
  const info: HostRemoteDesktopInfo = {
    platform,
    addresses: fallbackAddr ? [{ address: fallbackAddr, kind: "lan" }] : [],
    preferredAddress: fallbackAddr,
    vpnAddress: null,
    services,
    probedAt: 0,
  };
  return {
    info,
    plans: buildAllRemoteDesktopLaunchPlans(info, { strategy: opts.strategy }),
    isFallback: true,
  };
}
