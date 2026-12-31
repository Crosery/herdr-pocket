/**
 * Cold-start bootstrap helpers for `apps/mobile/src/app/_layout.tsx`.
 *
 * Shift Left Layer 1:
 * - Enables `react-native-screens` `enableFreeze(true)` so inactive tab trees stop reconciling.
 * - Starts Keychain/Keystore token reads (`loadToken()`) at module load in parallel with settings hydration.
 * - Defers non-first-screen decorative & terminal fonts until after Frame 0 paint so cold start never blocks on `return null`.
 */
export const MOBILE_QUERY_STALE_TIME_MS = 15_000;

export interface MobileColdStartDeps {
  enableFreeze?: (enabled: boolean) => void;
  preventSplashAutoHide?: () => Promise<unknown>;
  loadToken: () => Promise<string | null>;
}

/** Runs parallel cold-start initialization once at root module evaluation. */
export function initMobileColdStart(deps: MobileColdStartDeps): { freezeEnabled: boolean; tokenPromise: Promise<string | null> } {
  let freezeEnabled = false;
  if (typeof deps.enableFreeze === "function") {
    deps.enableFreeze(true);
    freezeEnabled = true;
  }
  deps.preventSplashAutoHide?.().catch(() => undefined);
  const tokenPromise = deps.loadToken().catch(() => null);
  return { freezeEnabled, tokenPromise };
}

/** Schedules non-blocking deferred loading of heavy decorative & terminal fonts after first paint. */
export function scheduleDeferredMobileFonts(loadFonts: () => Promise<unknown>): () => void {
  const timer = setTimeout(() => {
    void loadFonts().catch(() => undefined);
  }, 0);
  return () => {
    clearTimeout(timer);
  };
}
