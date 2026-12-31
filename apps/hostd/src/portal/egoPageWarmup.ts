/**
 * Ego-Page Preview Pre-Warm, AI Browser Immediate First-Frame Push & Relay Screencast Cadence Helpers.
 *
 * Extracted from `apps/hostd/src/portal/index.ts` so `index.ts` stays strictly under its
 * file-size ratchet cap while eliminating cold-start PiP stalls and Relay screencast thrashing.
 */
import type { PortalEgoSpaceState, PortalFramePayload, PortalItem, RemoteWindowInfo } from "@herdr-pocket/protocol";
import { EGO_PAGE_FIRST_FRAME_QUALITY, EGO_PAGE_PREWARM_FRESH_MS } from "./egoPage.ts";

export const BROWSER_WINDOW_HINTS = ["ego lite", "google chrome", "safari", "tabbit", "arc", "microsoft edge", "brave browser", "firefox", "chromium"];
export const TERMINAL_APP_NAMES = new Set(["herdr", "atmamis", "herdr pocket", "ghostty", "iterm2", "terminal", "终端", "wezterm", "alacritty", "kitty", "warp", "windowsterminal", "conhost", "cmd", "powershell", "pwsh"]);
export const APP_ALIASES: Record<string, string[]> = {
  "ego lite": ["ego lite", "ego"],
  chrome: ["google chrome", "chrome", "chromium"],
  "google chrome": ["google chrome", "chrome", "chromium"],
  finder: ["访达", "finder"],
  "访达": ["访达", "finder"],
  preview: ["预览", "preview"],
  "预览": ["预览", "preview"],
  tabbit: ["tabbit"],
  safari: ["safari"],
  x11: ["vcxsrv", "x410", "xming", "xwin", "mobaxterm", "msrdc", "wslg", "x11", "xeyes", "xclock", "xcalc"],
};

export interface AgentEgoSpaceBinding {
  agentKey: string;
  serverName?: string;
  spaceId?: number;
  spaceName?: string;
  pageLabel?: string;
  screenPageTitle?: string;
  url?: string;
  lastAction?: string;
  handoffHint?: boolean;
  beforeSpaceIds?: Set<number>;
  confirmedInEgoLite?: boolean;
  taskId?: string;
  portalId?: string;
  updatedAt: number;
}

export function expandAppHints(hints: string[]): string[] {
  return hints.flatMap((h) => {
    const lower = h.trim().toLowerCase();
    return APP_ALIASES[lower] ?? (lower ? [lower] : []);
  });
}

export function titleMatchesHint(w: RemoteWindowInfo, hint?: string): boolean {
  const clean = hint?.trim().toLowerCase();
  if (!clean) return false;
  const app = w.appName.toLowerCase();
  const title = w.title.toLowerCase();
  if (app.includes(clean) || title.includes(clean)) return true;
  const dot = clean.lastIndexOf(".");
  if (dot > 2) {
    const stem = clean.slice(0, dot);
    if (stem.length >= 3 && (title.includes(stem) || app.includes(stem))) return true;
  }
  return false;
}

/** Fast JPEG quality used for background pre-warm first frames so PiP paints immediately (<300ms). */
export const EGO_PAGE_PREWARM_QUALITY = EGO_PAGE_FIRST_FRAME_QUALITY;

/** Maximum caller quality that may immediately consume a fresh pre-warmed first frame before upgrading on live ticks. */
export const EGO_PAGE_PREWARM_SERVE_MAX_QUALITY = 72;

/** Short window (ms) to let live `Page.startScreencast` win before falling back to one-shot screenshot on initial subscribe. */
export const BROWSER_INITIAL_FALLBACK_CAPTURE_DELAY_MS = 120;

/** Minimum cooldown (ms) between Relay-driven browser screencast config restarts to prevent RTT-jitter thrashing. */
export const RELAY_BROWSER_SCREENCAST_SYNC_COOLDOWN_MS = 4_000;

export interface EgoPageWarmCacheEntry {
  frame: PortalFramePayload;
  quality: number;
  at: number;
}

export interface EgoPageWarmBinding {
  taskId?: string;
  portalId?: string;
  spaceId?: number;
  pageLabel?: string;
  serverName?: string;
}

/** Formats human-readable Ego task space subtitle text. */
export function buildEgoSubtitle(egoSpace: PortalEgoSpaceState, url?: string): string {
  const phaseLabel =
    egoSpace.phase === "handoff"
      ? "等你接管"
      : egoSpace.phase === "user"
        ? "已移交"
        : egoSpace.phase === "idle"
          ? "空间就绪"
          : "AI 操作中";
  const parts = [phaseLabel];
  if (egoSpace.activeTabTitle) parts.push(egoSpace.activeTabTitle);
  else if (url) parts.push(url);
  if (egoSpace.lastAction) parts.push(egoSpace.lastAction);
  return parts.join(" · ");
}

/** True when an Ego task space portal has a verified agent binding eligible for background first-frame pre-warm. */
export function shouldPrewarmEgoPortal(
  item: Pick<PortalItem, "id" | "egoSpace"> | undefined,
  binding: EgoPageWarmBinding | undefined,
): boolean {
  const space = item?.egoSpace;
  if (!item || !space?.pagePreview || !binding?.taskId || binding.portalId !== item.id) return false;
  if (space.spaceId === undefined || binding.spaceId !== space.spaceId) return false;
  if (binding.pageLabel !== space.pageLabel || binding.serverName !== space.serverName) return false;
  return true;
}

/**
 * True when a cached pre-warmed Ego page frame is still fresh enough to satisfy an immediate
 * first-frame read (`captureFrame` / watcher tick #1) without incurring another IPC roundtrip.
 */
export function canServePrewarmedEgoFrame(
  entry: EgoPageWarmCacheEntry | undefined,
  opts: { requestedQuality: number; skipWarmCache?: boolean; now?: number },
): boolean {
  if (!entry || opts.skipWarmCache) return false;
  const now = opts.now ?? Date.now();
  if (now - entry.at > EGO_PAGE_PREWARM_FRESH_MS) return false;
  return opts.requestedQuality <= Math.max(entry.quality, EGO_PAGE_PREWARM_SERVE_MAX_QUALITY);
}

/**
 * Prevents Relay browser ACK jitter around RTT thresholds from calling `Page.stopScreencast` +
 * `Page.startScreencast` on every frame (which drops interactive FPS to ~9fps with 300ms+ spikes).
 */
export function shouldSyncRelayBrowserScreencast(opts: {
  transport: string;
  abrChanged: boolean;
  now: number;
  lastAbrChangeAt: number;
  lastRelayBudgetSig?: string;
  nextRelayBudgetSig?: string;
}): boolean {
  if (opts.abrChanged) return true;
  if (opts.transport !== "relay") return false;
  if (opts.nextRelayBudgetSig && opts.nextRelayBudgetSig === opts.lastRelayBudgetSig) return false;
  return opts.now < opts.lastAbrChangeAt || opts.now - opts.lastAbrChangeAt >= RELAY_BROWSER_SCREENCAST_SYNC_COOLDOWN_MS;
}

/**
 * Immediately emits an available cached frame (or triggers a non-blocking fast first capture)
 * when an AI Browser portal opens or switches its active CDP session so floating PiPs never wait
 * for a secondary subscribe + polling roundtrip.
 */
export function warmAiBrowserPortalFirstFrame(opts: {
  item: Pick<PortalItem, "id" | "url">;
  session:
    | {
        getLatestFrame?: () => PortalFramePayload | null;
        captureOnce?: (force?: boolean, qualityOverride?: number) => Promise<PortalFramePayload | null>;
      }
    | null
    | undefined;
  isCurrent: () => boolean;
  bindFrame: (frame: PortalFramePayload) => PortalFramePayload;
  emitFrame: (frame: PortalFramePayload) => void;
  allowCaptureIfEmpty: boolean;
}): void {
  const sess = opts.session;
  if (!sess) return;
  const latest = typeof sess.getLatestFrame === "function" ? sess.getLatestFrame() : null;
  if (latest && (latest.data || latest.rawBytes?.byteLength)) {
    if (opts.isCurrent()) opts.emitFrame(opts.bindFrame(latest));
    return;
  }
  if (!opts.allowCaptureIfEmpty || typeof sess.captureOnce !== "function") return;
  void sess
    .captureOnce(false, EGO_PAGE_PREWARM_QUALITY)
    .then((frame) => {
      if (!frame || (!frame.data && !frame.rawBytes?.byteLength) || !opts.isCurrent()) return;
      opts.emitFrame(opts.bindFrame(frame));
    })
    .catch(() => {});
}
