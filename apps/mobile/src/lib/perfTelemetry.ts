import * as ReactNative from "react-native";
import { JS_LAG_FREEZE_THRESHOLD_MS, JS_LAG_SAMPLE_INTERVAL_MS } from "@herdr-pocket/protocol";
import { applog, DEFERRED_LOG_UPLOAD_MS } from "./applog";
import { registerMobileTapTracker } from "./mobileTapHook";
import { resolveMobileRuntimeMetadata } from "./mobileTelemetryMeta";

const getAppState = () => (ReactNative as { AppState?: typeof ReactNative.AppState }).AppState;
const getDimensions = () => (ReactNative as { Dimensions?: typeof ReactNative.Dimensions }).Dimensions;
const getPixelRatio = () => (ReactNative as { PixelRatio?: typeof ReactNative.PixelRatio }).PixelRatio;
const getPlatformOs = () => (ReactNative as { Platform?: { OS?: string; Version?: unknown } }).Platform?.OS ?? "ios";
const getPlatformVersion = () => String((ReactNative as { Platform?: { Version?: unknown } }).Platform?.Version ?? "");

const STARTUP_DELAY_MS = 3500;
const INTERVAL_MS = 30_000;
const WINDOW_MS = 4000;
const SLEEP_JUMP_GUARD_MS = 3_000;
/** Monotonic timestamp captured at JS bundle evaluation so `sys.mobile_boot` reports real startup duration. */
const MOBILE_BUNDLE_INIT_MONO_MS = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
/** Grace window (ms) after iOS/Android returns to foreground so app-switch suspension never logs fake freezes. */
export const MOBILE_RESUME_FREEZE_GRACE_MS = 1_500;

let activePerfRoute = "unknown";
let sessionFreezeCount = 0;
let lastTapAction = "none";
let lastTapAtMs = 0;
let lastSlowTapReportAtMs = 0;
let appStateTransitionGen = 0;

/** Incremented on AppState background/inactive transitions so suspended rAF tap callbacks are dropped cleanly. */
export function notifyMobileAppStateTransitionForPerf(): void {
  appStateTransitionGen += 1;
}

/** Minimum tap-to-next-frame duration (ms) reported as `perf.tap` telemetry on real phones. */
export const MOBILE_SLOW_TAP_THRESHOLD_MS = 150;
const MOBILE_SLOW_TAP_COOLDOWN_MS = 1_000;

/** Records a safe, non-sensitive active screen/surface label for perf.freeze diagnostics. */
export function setMobilePerfContext(route: string): void {
  const clean = route.trim().replace(/[^a-zA-Z0-9._:/-]/g, "").slice(0, 64);
  if (clean) activePerfRoute = clean;
}

/** Records the most recent user tap target and reports `perf.tap` when the next paint lags >= 150ms. */
export function trackMobileTapResponsiveness(target: string): void {
  const clean = target.trim().replace(/[^a-zA-Z0-9._:/-]/g, "").slice(0, 48) || "tap";
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  lastTapAction = clean;
  lastTapAtMs = now;
  const startGen = appStateTransitionGen;
  if (typeof requestAnimationFrame !== "function") return;
  requestAnimationFrame(() => {
    if (appStateTransitionGen !== startGen) return;
    const curState = getAppState()?.currentState;
    if (curState && curState !== "active") return;
    const done = typeof performance !== "undefined" ? performance.now() : Date.now();
    const latencyMs = Math.max(0, Math.round(done - now));
    if (latencyMs < MOBILE_SLOW_TAP_THRESHOLD_MS) return;
    if (done - lastSlowTapReportAtMs < MOBILE_SLOW_TAP_COOLDOWN_MS) return;
    lastSlowTapReportAtMs = done;
    const meta = resolveMobileRuntimeMetadata();
    applog(
      "warn",
      "perf.tap",
      `slow mobile tap ${clean} (${latencyMs}ms)`,
      {
        target: clean,
        latencyMs,
        route: activePerfRoute,
        os: meta.os,
        platform: meta.platform,
        appVersion: meta.appVersion,
      },
      { deferUploadMs: DEFERRED_LOG_UPLOAD_MS },
    );
  });
}

registerMobileTapTracker(trackMobileTapResponsiveness);

export function getMobilePerfContext(): { route: string; freezeCount: number; lastAction: string } {
  return { route: activePerfRoute, freezeCount: sessionFreezeCount, lastAction: lastTapAction };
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
  const isActive = opts.isActive ?? (() => (getAppState()?.currentState ?? "active") === "active");
  let prevMono = monoNow();
  let prevWall = wallNow();
  let resumedAtMono = -Infinity;
  let wasInactive = !isActive();
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const tickNow = (): number => {
    if (stopped || !isActive()) {
      wasInactive = true;
      prevMono = monoNow();
      prevWall = wallNow();
      return 0;
    }
    const curMono = monoNow();
    const curWall = wallNow();
    if (wasInactive) {
      wasInactive = false;
      resumedAtMono = curMono;
      prevMono = curMono;
      prevWall = curWall;
      return 0;
    }
    const monoDelta = Math.max(0, curMono - prevMono);
    const wallDelta = curWall - prevWall;
    prevMono = curMono;
    prevWall = curWall;
    if (curMono - resumedAtMono < MOBILE_RESUME_FREEZE_GRACE_MS) return 0;
    if (Math.abs(wallDelta - monoDelta) >= SLEEP_JUMP_GUARD_MS || wallDelta < -SLEEP_JUMP_GUARD_MS) return 0;
    const blockMs = Math.max(0, Math.round(monoDelta - intervalMs));
    if (blockMs >= thresholdMs) opts.onFreeze(blockMs);
    return blockMs;
  };

  const pause = (): void => {
    wasInactive = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const resume = (fromBackground = false): void => {
    if (stopped || !isActive() || timer !== null) return;
    wasInactive = false;
    const now = monoNow();
    if (fromBackground) resumedAtMono = now;
    prevMono = now;
    prevWall = wallNow();
    timer = setInterval(() => {
      tickNow();
    }, intervalMs);
    (timer as { unref?: () => void }).unref?.();
  };

  const appStateApi = getAppState();
  const appStateSub =
    typeof appStateApi?.addEventListener === "function"
      ? appStateApi.addEventListener("change", (next) => {
          notifyMobileAppStateTransitionForPerf();
          if (next === "active" && isActive()) resume(true);
          else pause();
        })
      : null;

  if (isActive()) resume(false);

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

/** Reports mobile boot specs + real startup duration + periodic foreground RAF FPS metrics to Relay logs. */
export function startMobilePerfTelemetry(opts?: { bootStartedAtMs?: number; nowMs?: () => number }): () => void {
  if (started) return () => {};
  started = true;

  const win = getDimensions()?.get?.("window") ?? { width: 390, height: 844 };
  const bootMeta = resolveMobileRuntimeMetadata({
    platformOs: getPlatformOs(),
    osVersion: getPlatformVersion(),
  });
  const nowMono = opts?.nowMs ? opts.nowMs() : (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
  const bootOrigin = typeof opts?.bootStartedAtMs === "number" && Number.isFinite(opts.bootStartedAtMs) ? opts.bootStartedAtMs : MOBILE_BUNDLE_INIT_MONO_MS;
  const bootDurationMs = Math.max(0, Math.round(nowMono - bootOrigin));
  applog("info", "sys.mobile_boot", "mobile device profile", {
    os: bootMeta.os,
    platform: bootMeta.platform,
    osVersion: bootMeta.osVersion,
    appVersion: bootMeta.appVersion,
    ...(bootMeta.appBuild ? { appBuild: bootMeta.appBuild } : {}),
    bootDurationMs,
    viewport: `${Math.round(win.width)}x${Math.round(win.height)}`,
    dpr: getPixelRatio()?.get?.() ?? 1,
  });

  let activeRaf = 0;
  let stateSub: { remove(): void } | null = null;
  let appState = getAppState()?.currentState ?? "active";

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
          const fpsMeta = resolveMobileRuntimeMetadata();
          applog(
            low ? "warn" : "info",
            "perf.fps",
            low ? `low mobile fps (${stats.fpsAvg} fps)` : `mobile fps ${stats.fpsAvg}`,
            { ...stats, platform: fpsMeta.platform, appVersion: fpsMeta.appVersion },
          );
        }
        return;
      }
      activeRaf = requestAnimationFrame(step);
    };
    activeRaf = requestAnimationFrame(step);
  };

  stateSub = getAppState()?.addEventListener?.("change", (next) => {
    appState = next;
    notifyMobileAppStateTransitionForPerf();
    if (next !== "active") cancelSample();
  }) ?? null;

  const lagTracker = makeMobileLagTracker({
    isActive: () => appState === "active",
    onFreeze: (blockMs) => {
      sessionFreezeCount += 1;
      const freezeMeta = resolveMobileRuntimeMetadata();
      applog(
        "error",
        "perf.freeze",
        `mobile js thread blocked ${blockMs}ms`,
        {
          source: "mobile_lag_tracker",
          blockMs,
          os: freezeMeta.os,
          platform: freezeMeta.platform,
          appVersion: freezeMeta.appVersion,
          route: activePerfRoute,
          freezeCount: sessionFreezeCount,
          lastAction: lastTapAction,
          sinceLastTapMs: lastTapAtMs > 0 ? Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - lastTapAtMs)) : null,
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
