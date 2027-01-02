import { workspace } from "./workspaceAccess";
import { recordLastClickLabel, startDesktopFreezeWatchdogClient } from "./freezeWatchdogClient";
import { formatOptionalMs } from "./globalErrorDedup"; import { logger } from "./log";
import {
  startContinuousRafLongFrameDetector,
  summarizeNormalRpcWindow,
  type ContinuousLongFrameSnapshot,
  type ContinuousRafLongFrameDetector,
} from "./perfTelemetrySamplers";
import { getAgentByKeyIndex, liveStore } from "./store";
export { makeLagTracker, setActivePreviewContext, setActiveUploadContext, adjustInFlightRpcCount } from "./freezeWatchdogClient";
export { startContinuousRafLongFrameDetector, summarizeNormalRpcWindow } from "./perfTelemetrySamplers";

export interface FrameStats {
  frames: number;
  sampleMs: number;
  fpsAvg: number;
  fpsMin: number;
  fpsP5: number;
  frameP50Ms: number;
  frameP95Ms: number;
  frameMaxMs: number;
  droppedFrames: number;
  jankFrames: number;
  severeFreezeFrames: number;
  /** RAF frame-drop buckets (`>=50ms`, `>=100ms`, `>=250ms`) so WKWebView without `longtask` reports jank accurately. */
  rafLongFrames50ms: number;
  rafLongFrames100ms: number;
  rafLongFrames250ms: number;
}

interface RpcSample {
  method: string;
  ms: number;
  direct: boolean;
  ok: boolean;
  local?: boolean;
  linkKind?: string;
}

const RPC_SAMPLE_CAP = 2000;
const CLICK_SAMPLE_CAP = 500;
const KEY_SAMPLE_CAP = 500;
const SLOW_RPC_MS = 2000;
const SLOW_CLICK_PAINT_MS = 80;
const SLOW_KEY_PAINT_MS = 50;
const SLOW_RPC_EXCLUDED = new Set(["agent.create", "tools.update", "sessions.resume"]);
const STARTUP_SAMPLE_DELAY_MS = 3000;
const PERIODIC_INTERVAL_MS = 30_000;
const PERIODIC_WINDOW_MS = 5000;
const SPLIT_WINDOW_MS = 1200;
const IDLE_RAF_CUTOFF_MS = 35_000;
const RAF_DROPPED_FRAME_MS = 25;
const RAF_JANK_FRAME_MS = 33.4;
export const RAF_LONG_FRAME_50_MS = 50;
export const RAF_LONG_FRAME_100_MS = 100;
export const RAF_LONG_FRAME_250_MS = 250;

let webglCountProvider: () => number = () => 0;
let mountedTabsCountProvider: (() => number) | null = null;
let started = false;
let rpcSamples: RpcSample[] = [];
let clickPaintSamples: number[] = [];
let keyPaintSamples: number[] = [];
let longTaskSupported = false;
let longTasks = 0;
let longTaskMaxMs = 0;
let lastUserInputAt = 0;
let splitSamplerCancel: (() => void) | null = null;

/** Checks whether the current WebView/browser exposes PerformanceObserver `longtask` entries (false on macOS WKWebView). */
export function detectLongTaskSupport(
  obs: { supportedEntryTypes?: readonly string[] } | null | undefined =
    typeof PerformanceObserver === "function" ? PerformanceObserver : null,
): boolean {
  try {
    return Array.isArray(obs?.supportedEntryTypes) && obs.supportedEntryTypes.includes("longtask");
  } catch {
    return false;
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function quantile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.floor((sortedAsc.length - 1) * p)));
  return sortedAsc[idx]!;
}

/** Computes FPS and frame-time percentiles from inter-frame `requestAnimationFrame` deltas in milliseconds. */
export function computeFrameStats(deltasMs: readonly number[]): FrameStats {
  const valid = deltasMs.filter((d) => Number.isFinite(d) && d > 0);
  if (valid.length === 0) {
    return {
      frames: 0,
      sampleMs: 0,
      fpsAvg: 0,
      fpsMin: 0,
      fpsP5: 0,
      frameP50Ms: 0,
      frameP95Ms: 0,
      frameMaxMs: 0,
      droppedFrames: 0,
      jankFrames: 0,
      severeFreezeFrames: 0,
      rafLongFrames50ms: 0,
      rafLongFrames100ms: 0,
      rafLongFrames250ms: 0,
    };
  }
  let sum = 0;
  let droppedFrames = 0;
  let jankFrames = 0;
  let severeFreezeFrames = 0;
  let rafLongFrames50ms = 0;
  let rafLongFrames100ms = 0;
  let rafLongFrames250ms = 0;
  for (const d of valid) {
    sum += d;
    if (d > RAF_DROPPED_FRAME_MS) droppedFrames += 1;
    if (d > RAF_JANK_FRAME_MS) jankFrames += 1;
    if (d >= RAF_LONG_FRAME_50_MS) rafLongFrames50ms += 1;
    if (d >= RAF_LONG_FRAME_100_MS) {
      severeFreezeFrames += 1;
      rafLongFrames100ms += 1;
    }
    if (d >= RAF_LONG_FRAME_250_MS) rafLongFrames250ms += 1;
  }
  const sorted = [...valid].sort((a, b) => a - b);
  const frameP50Ms = round1(quantile(sorted, 0.5));
  const frameP95Ms = round1(quantile(sorted, 0.95));
  const frameMaxMs = round1(sorted[sorted.length - 1]!);
  return {
    frames: valid.length,
    sampleMs: Math.round(sum),
    fpsAvg: round1((valid.length * 1000) / Math.max(1, sum)),
    fpsMin: round1(1000 / Math.max(1, frameMaxMs)),
    fpsP5: round1(1000 / Math.max(1, frameP95Ms)),
    frameP50Ms,
    frameP95Ms,
    frameMaxMs,
    droppedFrames,
    jankFrames,
    severeFreezeFrames,
    rafLongFrames50ms,
    rafLongFrames100ms,
    rafLongFrames250ms,
  };
}

/** Registers the active WebGL terminal renderer count reader cleanly without import cycles. */
export function registerWebglCounter(reader: () => number): void {
  webglCountProvider = reader;
}

/** Registers the mounted shell tab count reader cleanly without import cycles. */
export function registerMountedTabsCounter(reader: (() => number) | null): void {
  mountedTabsCountProvider = reader;
}

/** Records a click-to-next-animation-frame latency sample and warns when visible click paint exceeds 80ms. */
export function recordClickPaintSample(paintMs: number, label: string): void {
  if (!Number.isFinite(paintMs) || paintMs < 0) return;
  lastUserInputAt = Date.now();
  recordLastClickLabel(label);
  clickPaintSamples.push(paintMs);
  if (clickPaintSamples.length > CLICK_SAMPLE_CAP) clickPaintSamples.splice(0, clickPaintSamples.length - CLICK_SAMPLE_CAP);
  if (paintMs > SLOW_CLICK_PAINT_MS) logger.warn("perf.click", `slow click paint (${Math.round(paintMs)}ms)`, { ms: Math.round(paintMs), label: label.slice(0, 64) });
}

/** Records a keydown-to-next-animation-frame latency sample and warns when paint exceeds 50ms. */
export function recordKeyPaintSample(paintMs: number, keyLabel: string): void {
  if (!Number.isFinite(paintMs) || paintMs < 0) return;
  lastUserInputAt = Date.now();
  keyPaintSamples.push(paintMs);
  if (keyPaintSamples.length > KEY_SAMPLE_CAP) {
    keyPaintSamples.splice(0, keyPaintSamples.length - KEY_SAMPLE_CAP);
  }
  if (paintMs > SLOW_KEY_PAINT_MS) {
    logger.warn("perf.key", `slow key paint (${Math.round(paintMs)}ms)`, {
      ms: Math.round(paintMs),
      key: keyLabel.slice(0, 32),
    });
  }
}

/** Records a client RPC completion for periodic summary stats and immediate slow-RPC warnings. */
export function recordClientRpcSample(
  method: string,
  ms: number,
  viaDirect: boolean,
  ok: boolean,
  meta?: { local?: boolean; linkKind?: string; timerThrottled?: boolean },
): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  if (meta?.timerThrottled) {
    // Wall-clock inflation from OS App Nap / hidden-window timer throttling must not pollute perf.rpc slow warnings.
    logger.info("perf.rpc", `timer-throttled rpc ${method} (${Math.round(ms)}ms)`, {
      method,
      ms: Math.round(ms),
      direct: viaDirect,
      ok,
      timerThrottled: true,
      ...(meta.local !== undefined ? { local: meta.local } : {}),
      ...(meta.linkKind ? { linkKind: meta.linkKind } : {}),
    });
    return;
  }
  rpcSamples.push({
    method,
    ms,
    direct: viaDirect,
    ok,
    ...(meta?.local !== undefined ? { local: meta.local } : {}),
    ...(meta?.linkKind ? { linkKind: meta.linkKind } : {}),
  });
  if (rpcSamples.length > RPC_SAMPLE_CAP) {
    rpcSamples.splice(0, rpcSamples.length - RPC_SAMPLE_CAP);
  }
  if (ms > SLOW_RPC_MS && !SLOW_RPC_EXCLUDED.has(method)) {
    logger.warn("perf.rpc", `slow rpc ${method}`, {
      method,
      ms: Math.round(ms),
      direct: viaDirect,
      ok,
      ...(meta?.local !== undefined ? { local: meta.local } : {}),
      ...(meta?.linkKind ? { linkKind: meta.linkKind } : {}),
    });
  }
}

export function resetPerfTelemetryForTest(): void {
  rpcSamples = [];
  clickPaintSamples = [];
  keyPaintSamples = [];
  longTaskSupported = false;
  longTasks = 0;
  longTaskMaxMs = 0;
  lastUserInputAt = 0;
}

function summarizeKeyWindow(): Record<string, unknown> {
  const batch = keyPaintSamples;
  keyPaintSamples = [];
  if (batch.length === 0) {
    return { keyCount: 0 };
  }
  const sorted = [...batch].sort((a, b) => a - b);
  return {
    keyCount: batch.length,
    keyP50Ms: round1(quantile(sorted, 0.5)),
    keyMaxMs: round1(sorted[sorted.length - 1]!),
  };
}

function summarizeClickWindow(): Record<string, unknown> {
  const batch = clickPaintSamples;
  clickPaintSamples = [];
  if (batch.length === 0) {
    return { clickCount: 0 };
  }
  const sorted = [...batch].sort((a, b) => a - b);
  return {
    clickCount: batch.length,
    clickP50Ms: round1(quantile(sorted, 0.5)),
    clickMaxMs: round1(sorted[sorted.length - 1]!),
  };
}

function summarizeRpcWindow(): Record<string, unknown> {
  const batch = rpcSamples;
  rpcSamples = [];
  return summarizeNormalRpcWindow(batch);
}

export function collectShellContext() {
  let ws: ReturnType<typeof workspace> | null = null;
  try { ws = workspace(); } catch { ws = null; }
  const shell = ws ? ws.store.get() : null;
  const live = liveStore.get(), byKey = getAgentByKeyIndex(live.agents);
  const mountedTabs = mountedTabsCountProvider?.() ?? 0;
  const activeTabId = ws && shell && mountedTabs ? ws.activeTabIdForSpace(shell, k => byKey.get(k), live.spaces) : null;
  const activeTab = activeTabId && shell ? shell.tabs.find(t => t.id === activeTabId) : null;
  const leaves = ws && activeTab ? ws.tabLeaves(activeTab) : [];
  let termPanes = 0;
  let chatPanes = 0;
  for (const leaf of leaves) {
    if (leaf.content.kind !== "agent") continue;
    const ag = byKey.get(leaf.content.agentKey);
    const mode = leaf.content.mode ?? (ag?.isShell ? "term" : "chat");
    if (mode === "term") termPanes += 1;
    else chatPanes += 1;
  }
  let workingAgents = 0;
  for (const agent of byKey.values()) if (agent.status === "working") workingAgents++;
  return {
    layout: {
      isSplit: leaves.length > 1,
      splitPanes: leaves.length,
      termPanes,
      chatPanes,
      webglTerminals: webglCountProvider(),
      mountedTabs,
      totalTabs: shell ? shell.tabs.length : 0,
    },
    totalAgents: byKey.size,
    workingAgents,
    ...(typeof window !== "undefined"
      ? {
          dpr: window.devicePixelRatio || 1,
          viewport: `${window.innerWidth}x${window.innerHeight}`,
        }
      : {}),
  };
}

function isDocumentActiveForRafSampling(): boolean {
  if (typeof document === "undefined") return true;
  if (document.hidden || document.visibilityState !== "visible") return false;
  if (typeof document.hasFocus === "function" && !document.hasFocus()) return false;
  return true;
}

function sampleRafWindow(
  durationMs: number,
  onDone: (stats: FrameStats) => void,
): () => void {
  if (
    typeof window === "undefined" ||
    typeof requestAnimationFrame !== "function" ||
    !isDocumentActiveForRafSampling()
  ) {
    return () => {};
  }
  let cancelled = false;
  let rafId = 0;
  let startAt = 0;
  let prevAt = 0;
  const deltas: number[] = [];

  const cleanup = () => {
    cancelled = true;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onInactive);
    }
    window.removeEventListener("blur", onInactive);
  };

  const onInactive = () => {
    if (!isDocumentActiveForRafSampling()) cleanup();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onInactive);
  }
  window.addEventListener("blur", onInactive);

  const step = (now: number) => {
    if (cancelled) return;
    if (!isDocumentActiveForRafSampling()) {
      cleanup();
      return;
    }
    if (startAt === 0) {
      startAt = now;
      prevAt = now;
      rafId = requestAnimationFrame(step);
      return;
    }
    deltas.push(now - prevAt);
    prevAt = now;
    if (now - startAt >= durationMs) {
      cleanup();
      onDone(computeFrameStats(deltas));
      return;
    }
    rafId = requestAnimationFrame(step);
  };

  rafId = requestAnimationFrame(step);
  return cleanup;
}

function isLowFpsStats(stats: FrameStats): boolean {
  return (stats.frames > 0 && stats.fpsAvg < 40) || stats.frameP95Ms > 34 || stats.severeFreezeFrames >= 2;
}

/** Captures a 1.2s RAF window across split open/close/sash drag transitions and emits `perf.split`. */
export function reportSplitTransitionPerf(trigger: "open" | "close" | "sash", panes: number): void {
  if (typeof window === "undefined" || typeof document === "undefined" || !isDocumentActiveForRafSampling()) {
    return;
  }
  splitSamplerCancel?.();
  splitSamplerCancel = sampleRafWindow(SPLIT_WINDOW_MS, (stats) => {
    splitSamplerCancel = null;
    if (stats.frames === 0) return;
    const warn = isLowFpsStats(stats);
    const data = {
      trigger,
      panes,
      ...stats,
      webglTerminals: webglCountProvider(),
    };
    if (warn) logger.warn("perf.split", `split transition slow (${trigger}, ${stats.fpsAvg} fps)`, data);
    else logger.info("perf.split", `split transition (${trigger}, ${stats.fpsAvg} fps)`, data);
  });
}

/** Builds the structured `perf.fps` payload with explicit `longTaskSupported` and RAF `>=50ms` buckets. */
export function buildPerfFpsPayload(opts: {
  stats: FrameStats;
  longTaskSupported: boolean;
  longTasks: number;
  longTaskMaxMs: number;
  continuousLongFrames?: ContinuousLongFrameSnapshot | null;
  extra?: ReturnType<typeof collectShellContext>["layout"];
}): Record<string, unknown> {
  return {
    ...opts.stats,
    longTaskSupported: opts.longTaskSupported,
    longTasks: opts.longTaskSupported ? opts.longTasks : null,
    longTaskMaxMs: opts.longTaskSupported ? opts.longTaskMaxMs : null,
    ...(opts.continuousLongFrames ?? {}),
    ...(opts.extra ?? {}),
  };
}

/** Starts periodic client FPS, long-task, and RPC latency telemetry when the window is visible. */
export function startDesktopPerfTelemetry(): () => void {
  if (started || typeof window === "undefined") return () => {};
  started = true;

  const nav = navigator as Navigator & { deviceMemory?: number };
  longTaskSupported = false;
  let longTaskObserver: PerformanceObserver | null = null;
  if (typeof PerformanceObserver === "function" && detectLongTaskSupport(PerformanceObserver)) {
    try {
      longTaskObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTasks += 1;
          if (entry.duration > longTaskMaxMs) longTaskMaxMs = Math.round(entry.duration);
        }
      });
      longTaskObserver.observe({ entryTypes: ["longtask"] });
      longTaskSupported = true;
    } catch {
      longTaskObserver = null;
      longTaskSupported = false;
    }
  }

  logger.info("sys.info", "web client profile", {
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    dpr: window.devicePixelRatio || 1,
    cores: navigator.hardwareConcurrency || undefined,
    memoryGb: nav.deviceMemory || undefined,
    longTaskSupported,
  });

  const markActivity = () => {
    lastUserInputAt = Date.now();
  };
  if (lastUserInputAt === 0) lastUserInputAt = Date.now();
  window.addEventListener("pointerdown", markActivity, { capture: true, passive: true });
  window.addEventListener("keydown", markActivity, { capture: true, passive: true });
  window.addEventListener("wheel", markActivity, { capture: true, passive: true });

  let continuousDetector: ContinuousRafLongFrameDetector | null = null;
  if (!longTaskSupported) {
    continuousDetector = startContinuousRafLongFrameDetector({
      isActive: () => isDocumentActiveForRafSampling() && Date.now() - lastUserInputAt <= IDLE_RAF_CUTOFF_MS,
    });
  }

  let activeWindowCancel: (() => void) | null = null;
  const stopActiveSampleOnBackground = () => {
    if (!isDocumentActiveForRafSampling() && activeWindowCancel) {
      activeWindowCancel();
      activeWindowCancel = null;
    }
  };
  window.addEventListener("blur", stopActiveSampleOnBackground);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", stopActiveSampleOnBackground);
  }

  const runSample = () => {
    if (
      !isDocumentActiveForRafSampling() ||
      Date.now() - lastUserInputAt > IDLE_RAF_CUTOFF_MS
    ) {
      return;
    }
    activeWindowCancel?.();
    activeWindowCancel = sampleRafWindow(PERIODIC_WINDOW_MS, (stats) => {
      activeWindowCancel = null;
      if (stats.frames === 0) return;
      const ltCount = longTasks;
      const ltMax = longTaskMaxMs;
      longTasks = 0;
      longTaskMaxMs = 0;
      const continuousLongFrames = continuousDetector ? continuousDetector.drain() : null;
      // Keep the original 24 FPS fields (logger caps at 24); emit continuous RAF & RPC distributions separately.
      const { layout, ...context } = collectShellContext();
      const payload = buildPerfFpsPayload({ stats, longTaskSupported, longTasks: ltCount, longTaskMaxMs: ltMax, extra: layout });
      if (isLowFpsStats(stats)) logger.warn("perf.fps", `low client fps (${stats.fpsAvg} fps, p95 ${stats.frameP95Ms}ms)`, payload);
      else logger.info("perf.fps", `client fps ${stats.fpsAvg} (p95 ${stats.frameP95Ms}ms)`, payload);
      if (continuousLongFrames) logger.info("perf.raf_continuous", "continuous RAF long-frame summary", { ...continuousLongFrames });
      const rpcFull = summarizeRpcWindow();
      const { rpcNormalCount, rpcSlowCount, rpcP50Ms, rpcByMethod, ...rpcCore } = rpcFull;
      logger.info("perf.rpc", "client RPC and input latency", { ...context, ...rpcCore, ...summarizeClickWindow(), ...summarizeKeyWindow() });
      if (Number(rpcCore.rpcCount) > 0) logger.info("perf.rpc_dist", "client RPC distribution", { rpcNormalCount, rpcSlowCount, rpcP50Ms, rpcByMethod });
    });
  };

  const stopFreezeWatchdog = startDesktopFreezeWatchdogClient({
    readShellInfo: () => {
      const shell = workspace().store.get(), live = liveStore.get();
      const mountedTabs = mountedTabsCountProvider?.() ?? 0;
      const byKey = getAgentByKeyIndex(live.agents);
      const activeId = mountedTabs ? workspace().activeTabIdForSpace(shell, k => byKey.get(k), live.spaces) : null;
      const tab = shell.tabs.find((t) => t.id === activeId);
      const leaves = tab ? workspace().tabLeaves(tab) : [];
      const leaf = (tab?.split?.focusedPaneId ? leaves.find((l) => l.id === tab.split!.focusedPaneId) : undefined) ?? leaves[0];
      return {
        pagePath: typeof window !== "undefined" ? window.location?.pathname || "/" : "/",
        activeTabKind: leaf?.content.kind ?? "idle",
        totalTabs: shell.tabs.length, mountedTabs,
        activeFileExt: leaf?.content.kind === "file" ? leaf.content.path : undefined,
      };
    },
  });
  const startupTimer = window.setTimeout(runSample, STARTUP_SAMPLE_DELAY_MS);
  const intervalTimer = window.setInterval(runSample, PERIODIC_INTERVAL_MS);

  return () => {
    started = false;
    stopFreezeWatchdog();
    window.removeEventListener("pointerdown", markActivity, true); window.removeEventListener("keydown", markActivity, true); window.removeEventListener("wheel", markActivity, true);
    window.removeEventListener("blur", stopActiveSampleOnBackground);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", stopActiveSampleOnBackground);
    window.clearTimeout(startupTimer); window.clearInterval(intervalTimer);
    activeWindowCancel?.(); activeWindowCancel = null;
    splitSamplerCancel?.(); splitSamplerCancel = null;
    continuousDetector?.stop(); continuousDetector = null;
    longTaskObserver?.disconnect(); longTaskObserver = null;
  };
}

// ---------------------------------------------------------------------------
// Cmd+T End-to-End Latency Telemetry (`perf.cmd_t`, uploaded to Relay logs)
// ---------------------------------------------------------------------------

export interface CmdTTraceRecord {
  traceId: string;
  hostId: string;
  remote: boolean;
  split: boolean;
  linkKind: string;
  agentKey: string | null;
  startedAt: number;
  jsCommitMs: number | null;
  optimisticPaintMs: number | null;
  spacesRpcMs: number;
  rpcMs: number | null;
  hostSpawnMs: number | null;
  attachMs: number | null;
  firstPaintMs: number | null;
  totalMs: number;
  ok: boolean;
  error?: string;
}

interface ActiveCmdTTrace {
  record: CmdTTraceRecord;
  insertedAt: number;
  rpcDoneAt: number | null;
  attachedAt: number | null;
  flushed: boolean;
  safetyTimer: ReturnType<typeof setTimeout> | null;
}

const CMD_T_SAFETY_FLUSH_MS = 12_000;
/** Hard TTL (2x safety flush) for lazily purging abandoned in-flight Cmd+T traces on insert. */
const CMD_T_ACTIVE_TTL_MS = CMD_T_SAFETY_FLUSH_MS * 2;
/** Hard cap on concurrent in-flight Cmd+T trace entries so abandoned traces never leak memory or timers. */
export const MAX_ACTIVE_CMD_T_TRACES = 256;
const CMD_T_HISTORY_CAP = 40;
let cmdTSeq = 0;
const activeCmdTById = new Map<string, ActiveCmdTTrace>();
const activeCmdTByAgent = new Map<string, ActiveCmdTTrace>();
const recentCmdTTraces: CmdTTraceRecord[] = [];

function perfNowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function dropActiveCmdTEntry(entry: ActiveCmdTTrace): void {
  entry.flushed = true;
  if (entry.safetyTimer) {
    clearTimeout(entry.safetyTimer);
    entry.safetyTimer = null;
  }
  activeCmdTById.delete(entry.record.traceId);
  if (entry.record.agentKey && activeCmdTByAgent.get(entry.record.agentKey) === entry) {
    activeCmdTByAgent.delete(entry.record.agentKey);
  }
}

function pruneActiveCmdTMaps(nowMs: number, maxEntries = MAX_ACTIVE_CMD_T_TRACES): void {
  const cutoff = nowMs - CMD_T_ACTIVE_TTL_MS;
  for (const entry of activeCmdTById.values()) {
    if (entry.insertedAt >= cutoff) break;
    dropActiveCmdTEntry(entry);
  }
  for (const [agentKey, entry] of activeCmdTByAgent) {
    if (entry.flushed || !activeCmdTById.has(entry.record.traceId) || entry.insertedAt < cutoff) {
      activeCmdTByAgent.delete(agentKey);
    } else {
      break;
    }
  }
  while (activeCmdTById.size > maxEntries) {
    const oldest = activeCmdTById.values().next().value;
    if (!oldest) break;
    dropActiveCmdTEntry(oldest);
  }
  while (activeCmdTByAgent.size > maxEntries) {
    const oldestKey = activeCmdTByAgent.keys().next().value;
    if (oldestKey === undefined) break;
    activeCmdTByAgent.delete(oldestKey);
  }
}

function flushCmdTTrace(entry: ActiveCmdTTrace, ok: boolean, error?: string): CmdTTraceRecord {
  if (entry.flushed) return entry.record;
  entry.flushed = true;
  if (entry.safetyTimer) {
    clearTimeout(entry.safetyTimer);
    entry.safetyTimer = null;
  }
  activeCmdTById.delete(entry.record.traceId);
  if (entry.record.agentKey && activeCmdTByAgent.get(entry.record.agentKey) === entry) {
    activeCmdTByAgent.delete(entry.record.agentKey);
  }
  const now = perfNowMs();
  entry.record.ok = ok;
  if (error) entry.record.error = error.slice(0, 160);
  entry.record.totalMs = Math.max(0, Math.round(now - entry.record.startedAt));
  recentCmdTTraces.push({ ...entry.record });
  if (recentCmdTTraces.length > CMD_T_HISTORY_CAP) {
    recentCmdTTraces.splice(0, recentCmdTTraces.length - CMD_T_HISTORY_CAP);
  }
  const r = entry.record;
  const payload = {
    totalMs: r.totalMs,
    jsCommitMs: r.jsCommitMs,
    optimisticPaintMs: r.optimisticPaintMs,
    spacesRpcMs: r.spacesRpcMs,
    rpcMs: r.rpcMs,
    hostSpawnMs: r.hostSpawnMs,
    attachMs: r.attachMs,
    firstPaintMs: r.firstPaintMs,
    remote: r.remote,
    split: r.split,
    linkKind: r.linkKind,
    hostId: r.hostId,
    ok: r.ok,
    ...(r.error ? { error: r.error } : {}),
  };
  const msg = `cmd_t ${r.remote ? "remote" : "local"} total=${r.totalMs}ms (js=${formatOptionalMs(r.jsCommitMs)}, opt=${formatOptionalMs(r.optimisticPaintMs)}, rpc=${formatOptionalMs(r.rpcMs)}, host=${formatOptionalMs(r.hostSpawnMs)}, attach=${formatOptionalMs(r.attachMs)}, paint=${formatOptionalMs(r.firstPaintMs)}, link=${r.linkKind})`;
  if (!r.ok || r.totalMs >= 800) {
    logger.warn("perf.cmd_t", msg, payload);
  } else {
    logger.info("perf.cmd_t", msg, payload);
  }
  return entry.record;
}

/** Begins an end-to-end `Cmd+T` latency trace from keydown/click entry. */
export function startCmdTTrace(opts: {
  hostId: string;
  remote: boolean;
  split?: boolean;
  linkKind: string;
  startedAt?: number;
}): string {
  const nowMs = perfNowMs();
  pruneActiveCmdTMaps(nowMs, MAX_ACTIVE_CMD_T_TRACES - 1);
  const traceId = `cmdt-${++cmdTSeq}`;
  const startedAt = opts.startedAt ?? nowMs;
  const entry: ActiveCmdTTrace = {
    record: {
      traceId,
      hostId: opts.hostId,
      remote: opts.remote,
      split: Boolean(opts.split),
      linkKind: opts.linkKind,
      agentKey: null,
      startedAt,
      jsCommitMs: null,
      optimisticPaintMs: null,
      spacesRpcMs: 0,
      rpcMs: null,
      hostSpawnMs: null,
      attachMs: null,
      firstPaintMs: null,
      totalMs: 0,
      ok: false,
    },
    insertedAt: nowMs,
    rpcDoneAt: null,
    attachedAt: null,
    flushed: false,
    safetyTimer: null,
  };
  entry.safetyTimer = setTimeout(() => {
    // A trace that timed out waiting for its first terminal paint must NEVER be recorded as `ok: true`.
    flushCmdTTrace(entry, false, "first_paint_timeout");
  }, CMD_T_SAFETY_FLUSH_MS);
  (entry.safetyTimer as { unref?: () => void }).unref?.();
  activeCmdTById.set(traceId, entry);
  return traceId;
}

/** Records synchronous JS store/placement completion before the next animation frame. */
export function markCmdTJsCommit(traceId: string, now?: number): void {
  const entry = activeCmdTById.get(traceId);
  if (!entry || entry.flushed || entry.record.jsCommitMs !== null) return;
  entry.record.jsCommitMs = Math.max(0, Math.round((now ?? perfNowMs()) - entry.record.startedAt));
}

/** Records when the optimistic tab/pane appeared on screen (target <16ms). */
export function markCmdTOptimisticPaint(traceId: string, now?: number): void {
  const entry = activeCmdTById.get(traceId);
  if (!entry || entry.flushed || entry.record.optimisticPaintMs !== null) return;
  entry.record.optimisticPaintMs = Math.max(0, Math.round((now ?? perfNowMs()) - entry.record.startedAt));
}

/** Records completion of the spawn RPC (`agent.create` / `localTermCreateShell` / `pane.split`) and binds `agentKey`. */
export function markCmdTRpcDone(
  traceId: string,
  opts: { agentKey: string; rpcMs: number; hostSpawnMs?: number | null; spacesRpcMs?: number; linkKind?: string },
): void {
  const entry = activeCmdTById.get(traceId);
  if (!entry || entry.flushed) return;
  const nowMs = perfNowMs();
  entry.rpcDoneAt = nowMs;
  if (entry.record.agentKey && entry.record.agentKey !== opts.agentKey && activeCmdTByAgent.get(entry.record.agentKey) === entry) {
    activeCmdTByAgent.delete(entry.record.agentKey);
  }
  entry.record.agentKey = opts.agentKey;
  entry.record.rpcMs = Math.max(0, Math.round(opts.rpcMs));
  if (opts.hostSpawnMs !== undefined) {
    entry.record.hostSpawnMs = opts.hostSpawnMs === null ? null : Math.max(0, Math.round(opts.hostSpawnMs));
  }
  if (opts.spacesRpcMs !== undefined) {
    entry.record.spacesRpcMs = Math.max(0, Math.round(opts.spacesRpcMs));
  }
  if (opts.linkKind) entry.record.linkKind = opts.linkKind;
  activeCmdTByAgent.delete(opts.agentKey);
  pruneActiveCmdTMaps(nowMs, MAX_ACTIVE_CMD_T_TRACES);
  if (activeCmdTById.has(traceId) && !entry.flushed) {
    while (activeCmdTByAgent.size >= MAX_ACTIVE_CMD_T_TRACES) {
      const oldestKey = activeCmdTByAgent.keys().next().value;
      if (oldestKey === undefined) break;
      activeCmdTByAgent.delete(oldestKey);
    }
    activeCmdTByAgent.set(opts.agentKey, entry);
  }
}

/** Records when `TerminalSurface` attaches to the live PTY stream for `agentKey`. */
export function markCmdTTerminalAttached(agentKey: string, now?: number): void {
  const entry = activeCmdTByAgent.get(agentKey);
  if (!entry || entry.flushed || entry.attachedAt !== null) return;
  const ts = now ?? perfNowMs();
  entry.attachedAt = ts;
  const base = entry.rpcDoneAt ?? entry.record.startedAt;
  entry.record.attachMs = Math.max(0, Math.round(ts - base));
}

/** Records first terminal frame/bytes painted and flushes the `perf.cmd_t` telemetry entry. */
export function completeCmdTFirstPaint(agentKey: string, now?: number): CmdTTraceRecord | null {
  const entry = activeCmdTByAgent.get(agentKey);
  if (!entry || entry.flushed) return null;
  const ts = now ?? perfNowMs();
  if (entry.attachedAt === null) {
    entry.attachedAt = ts;
    const base = entry.rpcDoneAt ?? entry.record.startedAt;
    entry.record.attachMs = Math.max(0, Math.round(ts - base));
  }
  entry.record.firstPaintMs = Math.max(0, Math.round(ts - entry.record.startedAt));
  return flushCmdTTrace(entry, true);
}

/** Marks a `Cmd+T` trace as failed and flushes telemetry immediately. */
export function failCmdTTrace(traceId: string, error: string): CmdTTraceRecord | null {
  const entry = activeCmdTById.get(traceId);
  if (!entry || entry.flushed) return null;
  return flushCmdTTrace(entry, false, error);
}

/** Returns recent completed `perf.cmd_t` traces (for diagnostics & automated tests). */
export function getRecentCmdTTraces(): readonly CmdTTraceRecord[] {
  return recentCmdTTraces;
}

/** Clears active and historical `perf.cmd_t` state (for tests). */
export function resetCmdTTracesForTest(): void {
  for (const e of activeCmdTById.values()) {
    if (e.safetyTimer) clearTimeout(e.safetyTimer);
  }
  activeCmdTById.clear();
  activeCmdTByAgent.clear();
  recentCmdTTraces.length = 0;
}

export interface PortOpenUiState {
  openingPort: number | null;
  statusText: string | null;
}

/**
 * Pure synchronous state transition when the user clicks a port entry to preview:
 * guarantees immediate (<16ms) UI feedback BEFORE any remote tunnel/portal RPC settles.
 */
export function transitionPortOpenState(
  prev: PortOpenUiState,
  event: { type: "start"; port: number; remote: boolean } | { type: "finish"; port: number },
): PortOpenUiState {
  if (event.type === "start") return { openingPort: event.port, statusText: event.remote ? `正在连接端口 :${event.port}…` : `正在打开 :${event.port}…` };
  return prev.openingPort === event.port ? { openingPort: null, statusText: null } : prev;
}
