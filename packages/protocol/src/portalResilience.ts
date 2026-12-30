/**
 * Remote Desktop Resilience, Adaptive Sharpness, Freeze Self-Healing & Route Preference SSOT.
 *
 * Re-exported via `packages/protocol/src/portalVideoCodec.ts` so Hostd, Relay, Desktop, and
 * Mobile share exact timing constants, telemetry envelopes, and pure-Chinese route labels.
 */

/** Relay grace window (ms) preserving active streams during brief host network blips. */
export const HOST_RESUME_GRACE_MS = 30_000;
/** WebSocket close code sent by relay when a newer host instance supersedes the old socket. */
export const HOST_WS_CLOSE_REPLACED_CODE = 4000;

/** Idle duration (ms) after viewer hides/backgrounds before host parks capture to save power. */
export const PORTAL_HIDDEN_PARK_MS = 30_000;
/** Stall duration (ms) without capture samples before watchdog issues an active Refresh probe. */
export const PORTAL_CAPTURE_STALL_REFRESH_MS = 2_000;
/** Consecutive failed refresh probes before watchdog rebuilds the capture session. */
export const PORTAL_CAPTURE_REBUILD_FAIL_THRESHOLD = 3;
/** Exponential backoff base and ceiling (ms) for capture session rebuild retries. */
export const PORTAL_CAPTURE_REBUILD_BASE_MS = 1_000;
export const PORTAL_CAPTURE_REBUILD_MAX_MS = 16_000;

/** Adaptive text crispness refinement cadence (ms): starts at 100ms, doubles up to 1.6s, stops by 30s. */
export const PORTAL_ADAPTIVE_REFINE_START_MS = 100;
export const PORTAL_ADAPTIVE_REFINE_MAX_INTERVAL_MS = 1_600;
export const PORTAL_ADAPTIVE_REFINE_MAX_DURATION_MS = 30_000;
export const PORTAL_ADAPTIVE_REFINE_HIGH_BITRATE_DEBT_CLEAR = 0;

/** 160x90 luma grid dimensions and micro-change 4fps throttle thresholds. */
export const PORTAL_MICRO_CHANGE_GRID_WIDTH = 160;
export const PORTAL_MICRO_CHANGE_GRID_HEIGHT = 90;
export const PORTAL_MICRO_CHANGE_RATIO_THRESHOLD = 0.01;
export const PORTAL_MICRO_CHANGE_MAX_FPS = 4;
export const PORTAL_MICRO_CHANGE_MIN_INTERVAL_MS = 1_000 / PORTAL_MICRO_CHANGE_MAX_FPS;
export const PORTAL_INPUT_FULL_FPS_GRACE_MS = 1_500;

/** 1Hz end-to-end host->viewer pulse telemetry cadence (ms). */
export const PORTAL_PULSE_INTERVAL_MS = 1_000;
/** Freeze detection & automatic surfaceEpoch rebuild thresholds (ms). */
export const PORTAL_FREEZE_QUIET_MS = 3_500;
export const PORTAL_FREEZE_NOT_DRAWN_MS = 2_000;
export const PORTAL_FREEZE_VIDEO_LOST_MS = 3_500;
export const PORTAL_FREEZE_AUTO_RECOVER_MS = 6_000;
/** Silent input blackhole detection window (ms) before automatic channel bypass/fallback. */
export const PORTAL_INPUT_BLACKHOLE_MS = 1_800;
/** Interactive `portal.input` failover budget (ms) over direct/WebRTC — strictly below `PORTAL_INPUT_BLACKHOLE_MS`. */
export const PORTAL_INTERACTIVE_INPUT_FAILOVER_MS = 1_500;
/** Minimum cooldown (ms) between consecutive automatic input-blackhole recovery actions. */
export const PORTAL_INPUT_RECOVERY_COOLDOWN_MS = 4_000;
/** Slow-network inbound byte watermarks keeping pending portal media far below the 16 MiB wire ceiling. */
export const PORTAL_BACKPRESSURE_LOW_WATER_BYTES = 384 * 1024;
export const PORTAL_BACKPRESSURE_HIGH_WATER_BYTES = 1_536 * 1024;
export const PORTAL_BACKPRESSURE_CRITICAL_BYTES = 4 * 1024 * 1024;
/** Rate limit for client->host viewer diagnostic log reports (20 entries per 60s window). */
export const PORTAL_VIEWER_LOG_MAX_PER_MIN = 20;
export const PORTAL_VIEWER_LOG_WINDOW_MS = 60_000;

/** Maximum global unicast IPv6 (`2000::/3`) addresses advertised per host offer. */
export const DIRECT_IPV6_MAX_ADDRS = 4;
/** 7-day TTL (ms) for network-fingerprint route memory records. */
export const DIRECT_ROUTE_MEMORY_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
/** RTT hysteresis multiplier preventing rapid oscillation between similar direct routes. */
export const DIRECT_ROUTE_SWITCH_HYSTERESIS = 1.3;
/** Exponential backoff base & cap (ms) for failed direct route candidates. */
export const DIRECT_ROUTE_FAIL_BACKOFF_BASE_MS = 3_000;
export const DIRECT_ROUTE_FAIL_BACKOFF_MAX_MS = 120_000;
/** Fast direct re-probe schedule (ms) after falling back to relay. */
export const DIRECT_FAST_REPROBE_DELAYS_MS = [10_000, 20_000, 30_000] as const;
/** Stagger interval (ms) between hedged direct dial attempts against proxy fake SYN-ACK hangs. */
export const DIRECT_HEDGED_DIAL_STAGGER_MS = 250;

export type PortalQualityMode = "smooth" | "hd30" | "hd60" | "raw60" | "sharp_hold";
export type PortalFreezeCause = "quiet" | "not_drawn" | "video_lost";
export type DirectRoutePreference = "auto" | "relay_only" | "tailnet_only" | "no_tailnet";
export type PortalMobileZoomMode = "fit" | "fill" | "native";
export type PortalInputLane = "interactive" | "control" | "ack";
export type PortalDecodeMode = "webcodecs_hw" | "webview_hw" | "raster_binary";

export interface PortalAdaptiveQualityTier {
  readonly level: number;
  readonly maxWidth: number;
  readonly quality: number;
  readonly fps: number;
}

/**
 * Deterministic slow-network adaptive degradation ladder (level 0 = full preset, higher = lighter).
 * Guarantees graceful step-down before any 16 MiB wire backlog builds while preserving legibility.
 */
export const PORTAL_ADAPTIVE_DEGRADE_LADDER: readonly PortalAdaptiveQualityTier[] = [
  { level: 0, maxWidth: 1920, quality: 86, fps: 30 },
  { level: 1, maxWidth: 1280, quality: 70, fps: 20 },
  { level: 2, maxWidth: 960, quality: 60, fps: 12 },
  { level: 3, maxWidth: 720, quality: 50, fps: 8 },
] as const;

/**
 * Classifies a `portal.input` payload into its priority lane:
 * - `"interactive"`: direct human input (pointer/key/wheel/text) — strictly decoupled from frames/ACKs.
 * - `"ack"`: frame delivery receipt — lowest priority, coalesced latest-wins.
 * - `"control"`: stream config, clipboard, navigate, or permission prompts.
 */
export function classifyPortalInputLane(input: unknown): PortalInputLane {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "control";
  const t = (input as { type?: unknown }).type;
  if (t === "pointer" || t === "key" || t === "wheel" || t === "text") return "interactive";
  if (t === "ack") return "ack";
  return "control";
}

/**
 * Resolves bounded `{ maxWidth, quality, fps }` for a slow-network degradation level,
 * clamping to the user's chosen preset ceiling and honoring `sharp_hold` resolution lock.
 */
export function resolveAdaptivePortalTier(opts: {
  level: number;
  presetMaxWidth: number;
  presetQuality: number;
  presetFps: number;
  sharpHold?: boolean;
}): { level: number; maxWidth: number; quality: number; fps: number } {
  const maxIdx = PORTAL_ADAPTIVE_DEGRADE_LADDER.length - 1;
  const clamped = Math.max(0, Math.min(maxIdx, Math.floor(Number.isFinite(opts.level) ? opts.level : 0)));
  const tier = PORTAL_ADAPTIVE_DEGRADE_LADDER[clamped]!;
  const safeW = Math.max(480, Math.round(opts.presetMaxWidth || tier.maxWidth));
  const safeQ = Math.max(40, Math.min(92, Math.round(opts.presetQuality || tier.quality)));
  const safeFps = Math.max(1, Math.min(60, Math.round(opts.presetFps || tier.fps)));
  if (clamped === 0) {
    return { level: 0, maxWidth: safeW, quality: safeQ, fps: safeFps };
  }
  if (opts.sharpHold) {
    // Sharpness-first mode locks resolution & crispness and sheds frame rate only.
    return { level: clamped, maxWidth: safeW, quality: safeQ, fps: Math.min(safeFps, tier.fps) };
  }
  return {
    level: clamped,
    maxWidth: Math.min(safeW, tier.maxWidth),
    quality: Math.min(safeQ, tier.quality),
    fps: Math.min(safeFps, tier.fps),
  };
}

/** Sharpness-first preset: locks resolution and prioritizes crisp text over frame rate. */
export const PORTAL_SHARP_HOLD_PRESET = {
  id: "sharp_hold" as const,
  label: "文字锐利优先",
  shortLabel: "锐利",
  desc: "锁定分辨率 · 宁降帧不糊字",
  fps: 20,
  maxWidth: 2048,
  quality: 88,
  lockResolution: true,
} as const;

/** Pure Chinese user-facing labels for direct route preference (no English enums or jargon). */
export const DIRECT_ROUTE_PREFERENCE_LABELS: Readonly<Record<DirectRoutePreference, string>> = {
  auto: "自动选路",
  relay_only: "仅中继",
  tailnet_only: "优先虚拟组网",
  no_tailnet: "跳过虚拟组网",
};

export const DIRECT_ROUTE_PREFERENCE_OPTIONS: ReadonlyArray<{
  value: DirectRoutePreference;
  label: string;
}> = [
  { value: "auto", label: DIRECT_ROUTE_PREFERENCE_LABELS.auto },
  { value: "relay_only", label: DIRECT_ROUTE_PREFERENCE_LABELS.relay_only },
  { value: "tailnet_only", label: DIRECT_ROUTE_PREFERENCE_LABELS.tailnet_only },
  { value: "no_tailnet", label: DIRECT_ROUTE_PREFERENCE_LABELS.no_tailnet },
];

export const PORTAL_MOBILE_ZOOM_LABELS: Readonly<Record<PortalMobileZoomMode, string>> = {
  fit: "适应",
  fill: "填充",
  native: "1:1",
};

export const PORTAL_FREEZE_BANNER_COPY: Readonly<Record<PortalFreezeCause, { title: string; detail: string }>> = {
  quiet: { title: "画面暂时静止", detail: "正在探测远端采集状态，若持续静止将自动恢复" },
  not_drawn: { title: "画面渲染卡顿", detail: "已收到新画面但画布未刷新，正在自动重建渲染层" },
  video_lost: { title: "视频帧传输受阻", detail: "远端正在输出画面但链路丢帧，正在请求关键帧" },
};

export interface PortalPulseMessage {
  kind: "portal_pulse";
  portalId: string;
  encoderFrames: number;
  inputSeq: number;
  mode: PortalQualityMode;
  parked?: boolean;
  refining?: boolean;
  /** True only when host capture recently completed and confirmed healthy/unchanged. */
  captureHealthy?: boolean;
  /** True when host capture is currently blocked/stalled without completing a sample. */
  captureStalled?: boolean;
  /** Elapsed duration (ms) of the blocked host capture when `captureStalled` is true. */
  captureStalledMs?: number;
  at: number;
}

export type PortalViewerLogCategory = "freeze" | "input_blackhole" | "route" | "surface_rebuild";

export interface PortalViewerLogEntry {
  kind: "viewer_log";
  portalId: string;
  category: PortalViewerLogCategory;
  level: "info" | "warn" | "error";
  message: string;
  cause?: PortalFreezeCause;
  surfaceEpoch?: number;
  at: number;
}

/** Extended optional resilience parameters carried safely on existing `portal.input` config actions. */
export interface PortalResilienceConfigExt {
  qualityMode?: PortalQualityMode;
  viewerHidden?: boolean;
  viewerLog?: PortalViewerLogEntry;
  inputSeq?: number;
}

const VALID_QUALITY_MODES: ReadonlySet<string> = new Set<PortalQualityMode>([
  "smooth",
  "hd30",
  "hd60",
  "raw60",
  "sharp_hold",
]);

const VALID_ROUTE_PREFS: ReadonlySet<string> = new Set<DirectRoutePreference>([
  "auto",
  "relay_only",
  "tailnet_only",
  "no_tailnet",
]);

const VALID_FREEZE_CAUSES: ReadonlySet<string> = new Set<PortalFreezeCause>([
  "quiet",
  "not_drawn",
  "video_lost",
]);

export function isPortalQualityMode(v: unknown): v is PortalQualityMode {
  return typeof v === "string" && VALID_QUALITY_MODES.has(v);
}

export function isDirectRoutePreference(v: unknown): v is DirectRoutePreference {
  return typeof v === "string" && VALID_ROUTE_PREFS.has(v);
}

export function normalizeDirectRoutePreference(v: unknown): DirectRoutePreference {
  return isDirectRoutePreference(v) ? v : "auto";
}

export function formatRoutePreferenceLabel(pref: DirectRoutePreference): string {
  return DIRECT_ROUTE_PREFERENCE_LABELS[pref] ?? DIRECT_ROUTE_PREFERENCE_LABELS.auto;
}

export function sanitizePortalPulseMessage(raw: unknown): PortalPulseMessage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind !== "portal_pulse" || typeof obj.portalId !== "string" || !obj.portalId) return null;
  const encoderFrames = typeof obj.encoderFrames === "number" && Number.isFinite(obj.encoderFrames)
    ? Math.max(0, Math.floor(obj.encoderFrames))
    : 0;
  const inputSeq = typeof obj.inputSeq === "number" && Number.isFinite(obj.inputSeq)
    ? Math.max(0, Math.floor(obj.inputSeq))
    : 0;
  const mode: PortalQualityMode = isPortalQualityMode(obj.mode) ? obj.mode : "hd60";
  const at = typeof obj.at === "number" && Number.isFinite(obj.at) ? Math.floor(obj.at) : Date.now();
  return {
    kind: "portal_pulse",
    portalId: obj.portalId,
    encoderFrames,
    inputSeq,
    mode,
    ...(typeof obj.parked === "boolean" ? { parked: obj.parked } : {}),
    ...(typeof obj.refining === "boolean" ? { refining: obj.refining } : {}),
    ...(typeof obj.captureHealthy === "boolean" ? { captureHealthy: obj.captureHealthy } : {}),
    ...(typeof obj.captureStalled === "boolean" ? { captureStalled: obj.captureStalled } : {}),
    ...(typeof obj.captureStalledMs === "number" && Number.isFinite(obj.captureStalledMs)
      ? { captureStalledMs: Math.max(0, Math.floor(obj.captureStalledMs)) }
      : {}),
    at,
  };
}

export function sanitizeViewerLogEntry(raw: unknown): PortalViewerLogEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind !== "viewer_log" || typeof obj.portalId !== "string" || !obj.portalId) return null;
  const cat = obj.category;
  if (cat !== "freeze" && cat !== "input_blackhole" && cat !== "route" && cat !== "surface_rebuild") return null;
  const level = obj.level === "warn" || obj.level === "error" ? obj.level : "info";
  const msg = typeof obj.message === "string" ? obj.message.trim().slice(0, 320) : "";
  if (!msg) return null;
  const cause = typeof obj.cause === "string" && VALID_FREEZE_CAUSES.has(obj.cause)
    ? (obj.cause as PortalFreezeCause)
    : undefined;
  const surfaceEpoch = typeof obj.surfaceEpoch === "number" && Number.isFinite(obj.surfaceEpoch)
    ? Math.max(0, Math.floor(obj.surfaceEpoch))
    : undefined;
  const at = typeof obj.at === "number" && Number.isFinite(obj.at) ? Math.floor(obj.at) : Date.now();
  return {
    kind: "viewer_log",
    portalId: obj.portalId,
    category: cat,
    level,
    message: msg,
    ...(cause ? { cause } : {}),
    ...(surfaceEpoch !== undefined ? { surfaceEpoch } : {}),
    at,
  };
}
