/**
 * Live display refresh-rate detection & badge formatting for native and AI browser surfaces.
 *
 * Queries the real OS display refresh rate via Tauri (`NSScreen.maximumFramesPerSecond` on macOS,
 * monitor refresh rate elsewhere) with a lightweight rAF cadence fallback for web/H5 builds.
 * Initializes deterministically to 60Hz so SSR/Node snapshots stay deterministic while live
 * desktop windows dynamically reflect 60Hz / 75Hz / 90Hz / 120Hz ProMotion / 144Hz+ displays.
 */
import { useEffect } from "react";
import { createStore } from "./store";
import { native } from "./native";

export interface DisplayRefreshRateState {
  hz: number;
  source: "default" | "native" | "raf";
}

export const SUPPORTED_REFRESH_RATES = [60, 75, 90, 100, 120, 144, 165, 240] as const;

export const displayRefreshRateStore = createStore<DisplayRefreshRateState>({
  hz: 60,
  source: "default",
});

/** Snaps a raw refresh rate measurement into a clean standard display cadence (`30..240 Hz`). */
export function quantizeRefreshRateHz(rawHz: number): number {
  if (!Number.isFinite(rawHz) || rawHz <= 0) return 60;
  const clamped = Math.max(30, Math.min(240, rawHz));
  let best: number = Math.round(clamped);
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const candidate of SUPPORTED_REFRESH_RATES) {
    const diff = Math.abs(clamped - candidate);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate;
    }
  }
  // Snap to nearest standard rate when within 6Hz (handles 59.94Hz, 74.97Hz, 119.88Hz, etc.).
  return bestDiff <= 6 ? best : Math.round(clamped);
}

/** Formats the native WebView engine pill text for the current display cadence (e.g. `原生 120fps`). */
export function formatNativeEngineBadge(hz: number): string {
  const safe = quantizeRefreshRateHz(hz);
  return `原生 ${safe}fps`;
}

/** Formats the native WebView tooltip describing live frame rate and zero-screencast rendering. */
export function formatNativeEngineTitle(hz: number): string {
  const safe = quantizeRefreshRateHz(hz);
  return `本机原生 WKWebView 渲染（${safe}fps 零回传 · 保留已登录态）`;
}

let inFlightProbe: Promise<number> | null = null;

function probeViaRaf(sampleFrames = 18): Promise<number> {
  if (typeof requestAnimationFrame !== "function" || typeof performance === "undefined") {
    return Promise.resolve(60);
  }
  return new Promise((resolve) => {
    const deltas: number[] = [];
    let lastTs = 0;
    let count = 0;
    const step = (ts: number) => {
      if (lastTs > 0) {
        const dt = ts - lastTs;
        if (dt >= 2 && dt <= 50) {
          deltas.push(dt);
        }
      }
      lastTs = ts;
      count += 1;
      if (count >= sampleFrames) {
        if (deltas.length < 4) {
          resolve(60);
          return;
        }
        deltas.sort((a, b) => a - b);
        const medianMs = deltas[Math.floor(deltas.length / 2)]!;
        resolve(quantizeRefreshRateHz(1000 / medianMs));
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

/** Refreshes `displayRefreshRateStore` from the OS display (Tauri) or rAF cadence (Web/H5). */
export async function refreshDisplayRefreshRate(): Promise<number> {
  if (inFlightProbe) return inFlightProbe;
  const run = (async () => {
    try {
      if (native.available()) {
        const raw = await native.browserDisplayRefreshRate();
        const hz = quantizeRefreshRateHz(raw);
        const cur = displayRefreshRateStore.get();
        if (cur.hz !== hz || cur.source !== "native") {
          displayRefreshRateStore.set({ hz, source: "native" });
        }
        return hz;
      }
      if (typeof window !== "undefined") {
        const hz = await probeViaRaf();
        const cur = displayRefreshRateStore.get();
        if (cur.hz !== hz || cur.source !== "raf") {
          displayRefreshRateStore.set({ hz, source: "raf" });
        }
        return hz;
      }
    } catch {
      // Keep current cached cadence on transient probe failure.
    }
    return displayRefreshRateStore.get().hz;
  })().finally(() => {
    inFlightProbe = null;
  });
  inFlightProbe = run;
  return run;
}

/** Subscribes to live display refresh rate and re-probes when window moves across monitors or resumes visibility. */
export function useDisplayRefreshRate(): number {
  const hz = displayRefreshRateStore.use((s) => s.hz);

  useEffect(() => {
    if (typeof window === "undefined") return;
    void refreshDisplayRefreshRate();
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        void refreshDisplayRefreshRate();
      }, 220);
    };
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        void refreshDisplayRefreshRate();
      }
    };
    window.addEventListener("resize", scheduleRefresh);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      window.removeEventListener("resize", scheduleRefresh);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, []);

  return hz;
}

/** Resets store state back to default 60Hz (tests only). */
export function resetDisplayRefreshRateForTest(): void {
  inFlightProbe = null;
  displayRefreshRateStore.set({ hz: 60, source: "default" });
}
