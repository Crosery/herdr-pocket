import { AppState, Dimensions, PixelRatio, Platform } from "react-native";
import { JS_LAG_FREEZE_THRESHOLD_MS, JS_LAG_SAMPLE_INTERVAL_MS } from "@herdr-pocket/protocol";
import { applog, DEFERRED_LOG_UPLOAD_MS } from "./applog";

const STARTUP_DELAY_MS = 3500;
const INTERVAL_MS = 30_000;
const WINDOW_MS = 4000;
const SLEEP_JUMP_GUARD_MS = 3_000;

let activePerfRoute = "unknown";
let sessionFreezeCount = 0;

/** Records a safe, non-sensitive active screen/surface label for perf.freeze diagnostics. */
export function setMobilePerfContext(route: string): void {
  const clean = route.trim().replace(/[^a-zA-Z0-9._:/-]/g, "").slice(0, 64);
  if (clean) activePerfRoute = clean;
}

export function getMobilePerfContext(): { route: string; freezeCount: number } {
  return { route: activePerfRoute, freezeCount: sessionFreezeCount };
}

export function makeMobileLagTracker(opts: {
  intervalMs?: number;
  thresholdMs?: number;
  monotonicNowMs?: () => number;
  wallNowMs?: () => number;
  isActive?: () => boolean;
  onFreeze: (blockMs: number) => void;
}): { stop: () => void; tickNow: () => number } {
  const intervalMs = opts.intervalMs ?? JS_LAG_SAMPLE_INTERVAL_MS;
  const thresholdMs = opts.thresholdMs ?? JS_LAG_FREEZE_THRESHOLD_MS;
  const monoNow = opts.monotonicNowMs ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const wallNow = opts.wallNowMs ?? (() => Date.now());
  const isActive = opts.isActive ?? (() => AppState.currentState === "active");
  let prevMono = monoNow();
  let prevWall = wallNow();
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const tickNow = (): number => {
    if (stopped || !isActive()) {
      prevMono = monoNow();
      prevWall = wallNow();
      return 0;
    }
    const curMono = monoNow();
    const curWall = wallNow();
    const monoDelta = Math.max(0, curMono - prevMono);
    const wallDelta = curWall - prevWall;
    prevMono = curMono;
    prevWall = curWall;
    if (Math.abs(wallDelta - monoDelta) >= SLEEP_JUMP_GUARD_MS || wallDelta < -SLEEP_JUMP_GUARD_MS) return 0;
    const blockMs = Math.max(0, Math.round(monoDelta - intervalMs));
    if (blockMs >= thresholdMs) opts.onFreeze(blockMs);
    return blockMs;
  };

  const pause = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const resume = (): void => {
    if (stopped || !isActive() || timer !== null) return;
    prevMono = monoNow();
    prevWall = wallNow();
    timer = setInterval(() => {
      tickNow();
    }, intervalMs);
    (timer as { unref?: () => void }).unref?.();
  };

  const appStateSub =
    typeof AppState?.addEventListener === "function"
      ? AppState.addEventListener("change", (next) => {
          if (next === "active" && isActive()) resume();
          else pause();
        })
      : null;

  if (isActive()) resume();

  return {
    stop: () => {
      stopped = true;
      pause();
      appStateSub?.remove();
    },
    tickNow,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function summarize(deltas: readonly number[]) {
  if (deltas.length === 0) return null;
  let sum = 0;
  let jank = 0;
  let severe = 0;
  for (const d of deltas) {
    sum += d;
    if (d > 33.4) jank += 1;
    if (d >= 100) severe += 1;
  }
  const sorted = [...deltas].sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.95))] ?? 0;
  const max = sorted[sorted.length - 1] ?? 0;
  const fpsAvg = round1((deltas.length * 1000) / Math.max(1, sum));
  return {
    frames: deltas.length,
    sampleMs: Math.round(sum),
    fpsAvg,
    fpsP5: round1(1000 / Math.max(1, p95)),
    frameP95Ms: round1(p95),
    frameMaxMs: round1(max),
    jankFrames: jank,
    severeFreezeFrames: severe,
  };
}

let started = false;

/** Reports mobile boot specs + periodic foreground RAF FPS metrics to Relay logs. */
export function startMobilePerfTelemetry(): () => void {
  if (started) return () => {};
  started = true;

  const win = Dimensions.get("window");
  applog("info", "sys.mobile_boot", "mobile device profile", {
    os: Platform.OS,
    osVersion: String(Platform.Version),
    viewport: `${Math.round(win.width)}x${Math.round(win.height)}`,
    dpr: PixelRatio.get(),
  });

  let activeRaf = 0;
  let stateSub: { remove(): void } | null = null;
  let appState = AppState.currentState;

  const cancelSample = () => {
    if (activeRaf) {
      cancelAnimationFrame(activeRaf);
      activeRaf = 0;
    }
  };

  const runSample = () => {
    if (appState !== "active" || typeof requestAnimationFrame !== "function") return;
    cancelSample();
    let startAt = 0;
    let prevAt = 0;
    const deltas: number[] = [];
    const step = (now: number) => {
      if (appState !== "active") {
        activeRaf = 0;
        return;
      }
      if (startAt === 0) {
        startAt = now;
        prevAt = now;
        activeRaf = requestAnimationFrame(step);
        return;
      }
      deltas.push(now - prevAt);
      prevAt = now;
      if (now - startAt >= WINDOW_MS) {
        activeRaf = 0;
        const stats = summarize(deltas);
        if (stats) {
          const low = stats.fpsAvg < 40 || stats.frameP95Ms > 34 || stats.severeFreezeFrames >= 2;
          applog(
            low ? "warn" : "info",
            "perf.fps",
            low ? `low mobile fps (${stats.fpsAvg} fps)` : `mobile fps ${stats.fpsAvg}`,
            stats,
          );
        }
        return;
      }
      activeRaf = requestAnimationFrame(step);
    };
    activeRaf = requestAnimationFrame(step);
  };

  stateSub = AppState.addEventListener("change", (next) => {
    appState = next;
    if (next !== "active") cancelSample();
  });

  const lagTracker = makeMobileLagTracker({
    isActive: () => appState === "active",
    onFreeze: (blockMs) => {
      sessionFreezeCount += 1;
      applog(
        "error",
        "perf.freeze",
        `mobile js thread blocked ${blockMs}ms`,
        {
          source: "mobile_lag_tracker",
          blockMs,
          os: Platform.OS,
          route: activePerfRoute,
          freezeCount: sessionFreezeCount,
          appState,
          viewport: `${Math.round(win.width)}x${Math.round(win.height)}`,
        },
        { deferUploadMs: DEFERRED_LOG_UPLOAD_MS },
      );
    },
  });

  const startupTimer = setTimeout(runSample, STARTUP_DELAY_MS);
  const intervalTimer = setInterval(runSample, INTERVAL_MS);

  return () => {
    started = false;
    lagTracker.stop();
    clearTimeout(startupTimer);
    clearInterval(intervalTimer);
    cancelSample();
    stateSub?.remove();
  };
}
