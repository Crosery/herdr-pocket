import {
  JS_LAG_FREEZE_THRESHOLD_MS,
  JS_LAG_SAMPLE_INTERVAL_MS,
  WEBVIEW_HEARTBEAT_INTERVAL_MS,
  sanitizeFileExt,
  sanitizeTraceId,
} from "@herdr-pocket/protocol";
import { isTauri } from "./bridge";
import { logger } from "./log";

export const JS_LAG_SLEEP_JUMP_GUARD_MS = 3_000;
const CLICK_LABEL_MAX_LEN = 64;

export interface ActivePreviewContext {
  traceId: string;
  ext: string;
}

export interface NativeHeartbeatPayload {
  pagePath: string;
  activeTabKind: string;
  totalTabs: number;
  activeFileExt?: string;
  inFlightPreviewId?: string;
  inFlightUploadId?: string;
  inFlightRpcs: number;
}

let lastClickLabel = "";
let latestWvRssMb: number | null = null;
const activePreviews = new Map<string, ActivePreviewContext>();
const activeUploads = new Set<string>();
let inFlightRpcs = 0;

export function recordLastClickLabel(label: string): void {
  lastClickLabel = label.trim().slice(0, CLICK_LABEL_MAX_LEN);
}

export function recordLatestWebViewRssMb(mb: number | null | undefined): void {
  latestWvRssMb = typeof mb === "number" && Number.isFinite(mb) && mb >= 0 ? Math.round(mb) : null;
}

export function setActivePreviewContext(ctx: ActivePreviewContext | null, removeTraceId?: string): void {
  if (ctx) {
    const cleanId = sanitizeTraceId(ctx.traceId);
    activePreviews.delete(cleanId);
    activePreviews.set(cleanId, { traceId: cleanId, ext: sanitizeFileExt(ctx.ext) });
    return;
  }
  if (removeTraceId) {
    activePreviews.delete(sanitizeTraceId(removeTraceId));
  } else {
    activePreviews.clear();
  }
}

export function setActiveUploadContext(traceId: string | null, removeTraceId?: string): void {
  if (traceId) {
    const cleanId = sanitizeTraceId(traceId);
    activeUploads.delete(cleanId);
    activeUploads.add(cleanId);
    return;
  }
  if (removeTraceId) {
    activeUploads.delete(sanitizeTraceId(removeTraceId));
  } else {
    activeUploads.clear();
  }
}

export function adjustInFlightRpcCount(delta: number): void {
  inFlightRpcs = Math.max(0, inFlightRpcs + delta);
}

function latestFrom<V>(iter: Iterable<V>): V | null {
  let last: V | null = null;
  for (const v of iter) last = v;
  return last;
}

export function getWatchdogRuntimeContext(): {
  lastClickLabel: string;
  wvRssMb: number | null;
  activePreview: ActivePreviewContext | null;
  activeUploadId: string | null;
  inFlightRpcs: number;
} {
  return { lastClickLabel, wvRssMb: latestWvRssMb, activePreview: latestFrom(activePreviews.values()), activeUploadId: latestFrom(activeUploads.values()), inFlightRpcs };
}

export function resetWatchdogClientForTest(): void {
  lastClickLabel = "";
  latestWvRssMb = null;
  activePreviews.clear();
  activeUploads.clear();
  inFlightRpcs = 0;
}

export interface LagTrackerOptions {
  intervalMs?: number;
  thresholdMs?: number;
  sleepJumpGuardMs?: number;
  monotonicNowMs?: () => number;
  wallNowMs?: () => number;
  isHidden?: () => boolean;
  onFreeze: (blockMs: number, maxBlockMs: number) => void;
}

export interface LagTrackerHandle {
  stop: () => void;
  pause: () => void;
  resume: () => void;
  tickNow: () => number;
  maxBlockMs: () => number;
}

/**
 * Continuous fixed-interval main-thread drift lag tracker: captures stalls across sampling
 * windows (`now - prev - intervalMs`), auto-pauses when hidden (zero idle CPU burn), and
 * excludes OS sleep / App Nap wall-clock jumps.
 */
export function makeLagTracker(opts: LagTrackerOptions): LagTrackerHandle {
  const intervalMs = opts.intervalMs ?? JS_LAG_SAMPLE_INTERVAL_MS;
  const thresholdMs = opts.thresholdMs ?? JS_LAG_FREEZE_THRESHOLD_MS;
  const sleepJumpGuardMs = opts.sleepJumpGuardMs ?? JS_LAG_SLEEP_JUMP_GUARD_MS;
  const monoNow = opts.monotonicNowMs ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const wallNow = opts.wallNowMs ?? (() => Date.now());
  const isHidden = opts.isHidden ?? (() => typeof document !== "undefined" && Boolean(document.hidden));

  let timer: ReturnType<typeof setInterval> | null = null;
  let prevMono = monoNow();
  let prevWall = wallNow();
  let maxObserved = 0;
  let stopped = false;

  const tickNow = (): number => {
    if (stopped || isHidden()) return 0;
    const curMono = monoNow();
    const curWall = wallNow();
    const monoDelta = Math.max(0, curMono - prevMono);
    const wallDelta = curWall - prevWall;
    prevMono = curMono;
    prevWall = curWall;
    if (Math.abs(wallDelta - monoDelta) >= sleepJumpGuardMs || wallDelta < -sleepJumpGuardMs) {
      return 0;
    }
    const blockMs = Math.max(0, Math.round(monoDelta - intervalMs));
    if (blockMs > maxObserved) maxObserved = blockMs;
    if (blockMs >= thresholdMs) {
      opts.onFreeze(blockMs, maxObserved);
    }
    return blockMs;
  };

  const pause = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const resume = (): void => {
    if (stopped || isHidden() || timer !== null) return;
    prevMono = monoNow();
    prevWall = wallNow();
    timer = setInterval(() => {
      tickNow();
    }, intervalMs);
    (timer as { unref?: () => void }).unref?.();
  };

  const onVis = () => {
    if (isHidden()) pause();
    else resume();
  };
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVis);
  }
  if (!isHidden()) resume();

  return {
    stop: () => {
      stopped = true;
      pause();
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVis);
      }
    },
    pause,
    resume,
    tickNow,
    maxBlockMs: () => maxObserved,
  };
}

/** Emits a structured `perf.freeze` telemetry record at `warn` level so it flushes immediately to disk/relay without polluting `console.error`. */
export function reportDesktopJsLagFreeze(
  blockMs: number,
  shell: { pagePath: string; totalTabs: number; mountedTabs?: number },
): void {
  const rt = getWatchdogRuntimeContext();
  logger.warn("perf.freeze", `main thread blocked ${blockMs}ms`, {
    source: "js_lag_tracker",
    blockMs,
    pagePath: shell.pagePath,
    lastClickLabel: rt.lastClickLabel || undefined,
    activePreview: rt.activePreview ?? undefined,
    totalTabs: shell.totalTabs,
    mountedTabs: shell.mountedTabs,
    wvRssMb: rt.wvRssMb ?? undefined,
  });
}

export function startDesktopFreezeWatchdogClient(opts: {
  readShellInfo: () => { pagePath: string; activeTabKind: string; totalTabs: number; mountedTabs?: number; activeFileExt?: string };
  sendHeartbeat?: (ctx: NativeHeartbeatPayload) => Promise<void> | void;
}): () => void {
  const onMemPressure = (ev: Event) => {
    const detail = (ev as CustomEvent<{ wvRssMb?: number }>).detail;
    if (typeof detail?.wvRssMb === "number") recordLatestWebViewRssMb(detail.wvRssMb);
  };
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pocket:memory-pressure", onMemPressure);
    window.addEventListener("pocket:memory-pressure-clear", onMemPressure);
  }

  const lag = makeLagTracker({
    onFreeze: (blockMs) => {
      reportDesktopJsLagFreeze(blockMs, opts.readShellInfo());
    },
  });

  let hbTimer: ReturnType<typeof setInterval> | null = null;
  let invokeFn: ((cmd: string, args: Record<string, unknown>) => Promise<unknown>) | null = null;
  const pushHeartbeat = () => {
    if (typeof document !== "undefined" && document.hidden) return;
    const shell = opts.readShellInfo();
    const rt = getWatchdogRuntimeContext();
    const payload: NativeHeartbeatPayload = {
      pagePath: shell.pagePath,
      activeTabKind: shell.activeTabKind,
      totalTabs: shell.totalTabs,
      ...(shell.activeFileExt ? { activeFileExt: sanitizeFileExt(shell.activeFileExt) } : {}),
      ...(rt.activePreview ? { inFlightPreviewId: rt.activePreview.traceId } : {}),
      ...(rt.activeUploadId ? { inFlightUploadId: rt.activeUploadId } : {}),
      inFlightRpcs: rt.inFlightRpcs,
    };
    if (opts.sendHeartbeat) {
      void opts.sendHeartbeat(payload);
      return;
    }
    if (!isTauri()) return;
    if (invokeFn) {
      void invokeFn("webview_heartbeat", { ctx: payload }).catch(() => {});
    } else {
      void import("@tauri-apps/api/core")
        .then((mod) => {
          invokeFn = mod.invoke;
          return mod.invoke("webview_heartbeat", { ctx: payload });
        })
        .catch(() => {});
    }
  };

  const stopHb = () => {
    if (hbTimer !== null) {
      clearInterval(hbTimer);
      hbTimer = null;
    }
  };
  const startHb = () => {
    if (hbTimer !== null || (typeof document !== "undefined" && document.hidden)) return;
    pushHeartbeat();
    hbTimer = setInterval(pushHeartbeat, WEBVIEW_HEARTBEAT_INTERVAL_MS);
    (hbTimer as { unref?: () => void }).unref?.();
  };
  const onVis = () => {
    if (typeof document !== "undefined" && document.hidden) stopHb();
    else startHb();
  };
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVis);
  }
  if (opts.sendHeartbeat || isTauri()) startHb();

  return () => {
    lag.stop();
    stopHb();
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVis);
    }
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("pocket:memory-pressure", onMemPressure);
      window.removeEventListener("pocket:memory-pressure-clear", onMemPressure);
    }
  };
}
