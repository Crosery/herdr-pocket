import type * as MonacoNs from "monaco-editor";

export type MonacoModule = typeof MonacoNs;

export interface PrewarmedMonacoBundle {
  monaco: MonacoModule;
  syncPocketMonacoThemes: (monaco: MonacoModule, activeScheme: "light" | "dark") => string;
}

/** Wait until initial desktop shell first paint and workspace restore settle before idle prewarming Monaco. */
export const MONACO_IDLE_PREWARM_DELAY_MS = 1_500;

/** Upper bound for requestIdleCallback so idle prewarming completes promptly on busy desktop sessions. */
export const MONACO_IDLE_CALLBACK_TIMEOUT_MS = 4_000;

/** Matches the desktop/mobile shell breakpoint (BP.mobile) so narrow mobile viewports skip automatic idle prewarm. */
export const MONACO_IDLE_PREWARM_MIN_VIEWPORT_WIDTH_PX = 860;

let cachedBundleSync: PrewarmedMonacoBundle | null = null;
let inflightPrewarm: Promise<MonacoModule | null> | null = null;
let idleScheduled = false;

/** Synchronously returns the prewarmed Monaco engine + theme helper when already hot in memory. */
export function getPrewarmedMonacoBundleSync(): PrewarmedMonacoBundle | null {
  return cachedBundleSync;
}

/** Records a loaded Monaco loader bundle synchronously so subsequent mounts skip async loading. */
export function registerLoadedMonacoBundle(bundle: PrewarmedMonacoBundle): void {
  cachedBundleSync = bundle;
}

/**
 * Idempotently prewarms the bundled Monaco engine, themes, and hot model path via dynamic import.
 * Never statically imports `monacoLoader` or `monaco-editor` so cold startup HTML stays free of Monaco chunks.
 */
export function prewarmMonacoEngine(): Promise<MonacoModule | null> {
  if (cachedBundleSync) {
    return Promise.resolve(cachedBundleSync.monaco);
  }
  if (inflightPrewarm) {
    return inflightPrewarm;
  }
  inflightPrewarm = import("./monacoLoader")
    .then(async (loader) => {
      const monaco = await loader.loadMonacoEngine();
      loader.prewarmMonacoWorkersAndThemes(monaco);
      cachedBundleSync = {
        monaco,
        syncPocketMonacoThemes: loader.syncPocketMonacoThemes,
      };
      return monaco;
    })
    .catch(() => null)
    .finally(() => {
      inflightPrewarm = null;
    });
  return inflightPrewarm;
}

interface IdleCallbackHost {
  requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
}

/**
 * Schedules one-time background idle prewarming on desktop viewports.
 * Skips when `document.hidden` or narrow mobile viewport unless explicitly triggered by opening a file.
 */
export function scheduleMonacoIdlePrewarm(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  if (cachedBundleSync !== null || idleScheduled) {
    return () => {};
  }
  if (window.innerWidth > 0 && window.innerWidth < MONACO_IDLE_PREWARM_MIN_VIEWPORT_WIDTH_PX) {
    return () => {};
  }

  idleScheduled = true;
  let disposed = false;
  let delayTimer: ReturnType<typeof setTimeout> | null = null;
  let idleHandle: number | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  const win = window as unknown as IdleCallbackHost;

  const triggerIfEligible = () => {
    if (disposed) return;
    if (document.hidden || (window.innerWidth > 0 && window.innerWidth < MONACO_IDLE_PREWARM_MIN_VIEWPORT_WIDTH_PX)) {
      idleScheduled = false;
      return;
    }
    void prewarmMonacoEngine();
  };

  delayTimer = setTimeout(() => {
    delayTimer = null;
    if (disposed) return;
    if (typeof win.requestIdleCallback === "function") {
      idleHandle = win.requestIdleCallback(
        () => {
          idleHandle = null;
          triggerIfEligible();
        },
        { timeout: MONACO_IDLE_CALLBACK_TIMEOUT_MS },
      );
    } else {
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null;
        triggerIfEligible();
      }, 0);
    }
  }, MONACO_IDLE_PREWARM_DELAY_MS);

  return () => {
    disposed = true;
    if (delayTimer !== null) {
      clearTimeout(delayTimer);
      delayTimer = null;
    }
    if (idleHandle !== null && typeof win.cancelIdleCallback === "function") {
      win.cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (cachedBundleSync === null && inflightPrewarm === null) {
      idleScheduled = false;
    }
  };
}

/** Resets prewarm module state for isolated unit tests. */
export function __resetMonacoPrewarmForTest(): void {
  cachedBundleSync = null;
  inflightPrewarm = null;
  idleScheduled = false;
}
