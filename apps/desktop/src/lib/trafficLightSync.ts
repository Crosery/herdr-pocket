import type { TrafficLightMetrics } from "./native";

/**
 * macOS Space fullscreen transition animation takes ~500ms; re-query once after startup
 * settle so a window restored directly into fullscreen never keeps stale windowed insets.
 */
export const MACOS_FULLSCREEN_SETTLE_RECHECK_MS = 600;

/** Debounce window for resize/focus/visibilitychange traffic-light re-sync queries. */
export const TRAFFIC_LIGHT_RESYNC_DEBOUNCE_MS = 120;

export interface TrafficLightSyncRoot {
  setAttribute(name: string, value: string): void;
  toggleAttribute(name: string, force?: boolean): boolean;
  style: {
    setProperty(name: string, value: string): void;
  };
}

export interface TrafficLightSyncOptions {
  root: TrafficLightSyncRoot;
  queryMetrics: () => Promise<TrafficLightMetrics>;
  onMetrics: (cb: (metrics: TrafficLightMetrics) => void, onReady?: () => void) => () => void;
  win?: Pick<Window, "addEventListener" | "removeEventListener">;
  doc?: Pick<Document, "addEventListener" | "removeEventListener" | "hidden">;
  settleRecheckMs?: number;
  debounceMs?: number;
}

export function applyTrafficLightMetrics(root: TrafficLightSyncRoot, metrics: TrafficLightMetrics): void {
  if (!metrics.supported) return;
  root.style.setProperty("--tl-safe-left", `${Math.round(metrics.safeLeft)}px`);
  root.style.setProperty("--safe-top", metrics.safeTop > 0 ? `${Math.round(metrics.safeTop)}px` : "0px");
  root.toggleAttribute("data-fullscreen", Boolean(metrics.fullscreen));
}

/**
 * Keeps macOS overlay titlebar metrics (`--tl-safe-left`, `--safe-top`, `data-fullscreen`)
 * strictly synchronized across cold restored-fullscreen startup, live fullscreen transitions,
 * display/window resizes, and focus/visibility restores.
 */
export function startTrafficLightSync({
  root,
  queryMetrics,
  onMetrics,
  win = typeof window !== "undefined" ? window : undefined,
  doc = typeof document !== "undefined" ? document : undefined,
  settleRecheckMs = MACOS_FULLSCREEN_SETTLE_RECHECK_MS,
  debounceMs = TRAFFIC_LIGHT_RESYNC_DEBOUNCE_MS,
}: TrafficLightSyncOptions): () => void {
  root.setAttribute("data-titlebar", "overlay");
  let alive = true;
  let seq = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  const refresh = () => {
    if (!alive) return;
    const reqSeq = ++seq;
    void Promise.resolve(queryMetrics())
      .then((metrics) => {
        if (!alive || reqSeq !== seq) return;
        applyTrafficLightMetrics(root, metrics);
      })
      .catch(() => {});
  };

  const scheduleRefresh = () => {
    if (!alive) return;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      refresh();
    }, debounceMs);
  };

  // Register listener FIRST and re-query immediately once the async Tauri listener attaches
  // so an event emitted during WebView boot or Space animation can never be missed.
  const offListener = onMetrics(
    (metrics) => {
      if (!alive) return;
      seq += 1;
      applyTrafficLightMetrics(root, metrics);
    },
    () => {
      refresh();
    },
  );

  // Immediate startup query + post-animation settle check.
  refresh();
  if (settleRecheckMs > 0) {
    settleTimer = setTimeout(() => {
      settleTimer = null;
      refresh();
    }, settleRecheckMs);
  }

  const onVisibilityChange = () => {
    if (!doc?.hidden) scheduleRefresh();
  };
  win?.addEventListener("resize", scheduleRefresh);
  win?.addEventListener("focus", scheduleRefresh);
  doc?.addEventListener("visibilitychange", onVisibilityChange);

  const clearTimers = () => {
    if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (settleTimer !== null) { clearTimeout(settleTimer); settleTimer = null; }
  };

  return () => {
    alive = false;
    clearTimers();
    win?.removeEventListener("resize", scheduleRefresh);
    win?.removeEventListener("focus", scheduleRefresh);
    doc?.removeEventListener("visibilitychange", onVisibilityChange);
    offListener();
  };
}
