import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import * as ExpoRouter from "expo-router";
import type { Href } from "expo-router";

export interface LiveRouterLike {
  push: (href: Href, options?: any) => void;
  navigate: (href: Href, options?: any) => void;
  replace: (href: Href, options?: any) => void;
  back: (options?: any) => void;
  goBack?: (options?: any) => void;
  dismiss?: (count?: number, options?: any) => void;
  dismissAll?: (options?: any) => void;
  dismissTo?: (href: Href, options?: any) => void;
  canGoBack?: () => boolean;
  canDismiss?: () => boolean;
  setParams?: (params: any) => void;
  prefetch?: (href: Href, options?: any) => void;
  linkTo?: (href: Href, options?: any) => void;
}

export interface RootNavigationLike {
  isReady?: () => boolean;
  canGoBack?: () => boolean;
  getRootState?: () => { key?: unknown } | undefined;
  setParams?: (params: any) => void;
  dispatch?: (action: any) => void;
  addListener?: (event: any, cb: (...args: any[]) => void) => (() => void) | void;
}

export interface LiveMobileRootBinding {
  generation: number;
  router: LiveRouterLike;
  rootNav: RootNavigationLike | null;
  rootStateKey?: string;
}

type ExpoRouterExports = typeof ExpoRouter & {
  useRootNavigationState?: () => { key?: unknown } | null | undefined;
  useRootNavigation?: () => RootNavigationLike | null | undefined;
  useNavigationContainerRef?: () => RootNavigationLike | null | undefined;
  useRouter?: () => LiveRouterLike;
};

const routerExports = ExpoRouter as ExpoRouterExports;
const hasRootNavigationStateHook = typeof routerExports.useRootNavigationState === "function";
const hasRootNavigationHook = typeof routerExports.useRootNavigation === "function";
const hasNavigationContainerRefHook = typeof routerExports.useNavigationContainerRef === "function";
const hasUseRouterHook = typeof routerExports.useRouter === "function";
const useIsomorphicLayoutEffect = typeof useLayoutEffect === "function" ? useLayoutEffect : useEffect;

const IMPERATIVE_UNAVAILABLE_RE =
  /imperative router is unavailable|before the first render|attempted to navigate before mounting/i;

/** Returns true when an error indicates Expo Router's imperative router is not mounted yet. */
export function isImperativeRouterUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return IMPERATIVE_UNAVAILABLE_RE.test(msg);
}

/**
 * Pure readiness predicate: navigation is ready only after the first React commit completes,
 * the root navigation state has a valid `key`, and the active root navigation reports ready.
 */
export function isExpoRouterNavigationReady(input: {
  rootStateKey?: unknown;
  navRefReady?: boolean;
  firstRenderCommitted: boolean;
}): boolean {
  return Boolean(
    input.firstRenderCommitted &&
      typeof input.rootStateKey === "string" &&
      input.rootStateKey.length > 0 &&
      input.navRefReady !== false,
  );
}

/**
 * Runs an imperative router action safely; returns `false` (instead of crashing the Activity)
 * if Expo Router's imperative bridge is unbound during first render or Android Activity recreation.
 */
export function tryImperativeRouterCall(fn: () => void): boolean {
  try {
    fn();
    return true;
  } catch (err) {
    if (isImperativeRouterUnavailableError(err)) {
      return false;
    }
    throw err;
  }
}

/* --------------------------------------------------------------------------
 * Generation-guarded active root registry
 *
 * In Expo Router v55 (`global-state/routingQueueContext.js`), the singleton
 * `router` object is mutated in place by `ImperativeRoutingQueueBridge` whose
 * cleanup unconditionally resets `router` to `unboundRouter` even when a newer
 * Activity root has already mounted (e.g. Android display-density / dark-mode
 * Activity recreation). Likewise, the singleton `navigationRef` in `ExpoRoot`
 * gets cleared to `null` when the older `<NavigationContainer>` unmounts.
 *
 * Per-root React contexts (`useRouter()` -> `RoutingQueueApiContext` and
 * `useRootNavigation()` -> `NavigationContainerRefContext`) remain 100% live
 * for the newer Activity root. Tracking them with a monotonic generation token
 * ensures an older root's unmount NEVER unbinds a newer mounted root.
 * -------------------------------------------------------------------------- */

let nextRootGeneration = 0;
let activeRootBinding: LiveMobileRootBinding | null = null;
const rootRegistryListeners = new Set<() => void>();

function notifyRootRegistryListeners(): void {
  for (const listener of rootRegistryListeners) {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  }
}

export function allocateMobileRootGeneration(): number {
  nextRootGeneration += 1;
  return nextRootGeneration;
}

export function registerLiveMobileRoot(binding: LiveMobileRootBinding): void {
  if (activeRootBinding && binding.generation < activeRootBinding.generation) {
    return;
  }
  if (
    activeRootBinding &&
    activeRootBinding.generation === binding.generation &&
    activeRootBinding.router === binding.router &&
    activeRootBinding.rootNav === binding.rootNav &&
    activeRootBinding.rootStateKey === binding.rootStateKey
  ) {
    return;
  }
  activeRootBinding = binding;
  notifyRootRegistryListeners();
}

export function unregisterLiveMobileRoot(generation: number): void {
  if (activeRootBinding && activeRootBinding.generation === generation) {
    activeRootBinding = null;
    notifyRootRegistryListeners();
  }
}

export function getActiveMobileRoot(): LiveMobileRootBinding | null {
  return activeRootBinding;
}

export function subscribeLiveMobileRoot(listener: () => void): () => void {
  rootRegistryListeners.add(listener);
  return () => {
    rootRegistryListeners.delete(listener);
  };
}

export function resetLiveMobileRootRegistryForTest(): void {
  activeRootBinding = null;
  nextRootGeneration = 0;
  rootRegistryListeners.clear();
}

/**
 * Mount once inside the root navigator (`app/_layout.tsx` -> `RootServices`) so
 * every screen and imperative helper (`mobileRouter`) routes through the live
 * Activity's per-root `useRouter()` & `useRootNavigation()` contexts.
 */
export function useMobileRouterBridge(): void {
  const ctxRouter = hasUseRouterHook ? routerExports.useRouter!() : (ExpoRouter.router as LiveRouterLike);
  const rootNav = hasRootNavigationHook ? (routerExports.useRootNavigation!() ?? null) : null;
  const rootState = hasRootNavigationStateHook ? routerExports.useRootNavigationState!() : undefined;
  const generationRef = useRef<number | null>(null);
  if (generationRef.current === null) {
    generationRef.current = allocateMobileRootGeneration();
  }
  const generation = generationRef.current;
  const rootStateKey = typeof rootState?.key === "string" ? rootState.key : undefined;

  useIsomorphicLayoutEffect(() => {
    registerLiveMobileRoot({
      generation,
      router: ctxRouter as LiveRouterLike,
      rootNav: (rootNav as RootNavigationLike | null) ?? null,
      rootStateKey,
    });
  }, [generation, ctxRouter, rootNav, rootStateKey]);

  useIsomorphicLayoutEffect(() => {
    return () => {
      unregisterLiveMobileRoot(generation);
    };
  }, [generation]);

  useEffect(() => {
    if (!rootNav || typeof rootNav.addListener !== "function") return;
    const unsub = rootNav.addListener("state", () => {
      notifyRootRegistryListeners();
    });
    return typeof unsub === "function" ? unsub : undefined;
  }, [rootNav]);
}

function resolveDispatchRouter(): LiveRouterLike {
  return activeRootBinding?.router ?? (ExpoRouter.router as LiveRouterLike);
}

/**
 * Activity-recreation-proof imperative router facade.
 * Always delegates to the active mounted root's per-root `RoutingQueueApiContext`
 * (`useRouter()`) and `NavigationContainerRefContext` (`useRootNavigation()`),
 * completely bypassing Expo Router's global singleton `router` and `navigationRef`
 * that can be unbound by an overlapping old Activity unmount.
 */
export const mobileRouter = {
  push(href: Href, options?: unknown): boolean {
    const r = resolveDispatchRouter();
    return tryImperativeRouterCall(() => r.push(href, options));
  },
  navigate(href: Href, options?: unknown): boolean {
    const r = resolveDispatchRouter();
    return tryImperativeRouterCall(() => r.navigate(href, options));
  },
  replace(href: Href, options?: unknown): boolean {
    const r = resolveDispatchRouter();
    return tryImperativeRouterCall(() => r.replace(href, options));
  },
  back(options?: unknown): boolean {
    const r = resolveDispatchRouter();
    return tryImperativeRouterCall(() => r.back(options));
  },
  goBack(options?: unknown): boolean {
    const r = resolveDispatchRouter();
    return tryImperativeRouterCall(() => (typeof r.goBack === "function" ? r.goBack(options) : r.back(options)));
  },
  dismiss(count?: number, options?: unknown): boolean {
    const r = resolveDispatchRouter();
    if (typeof r.dismiss === "function") {
      return tryImperativeRouterCall(() => r.dismiss!(count, options));
    }
    return tryImperativeRouterCall(() => r.back(options));
  },
  dismissAll(options?: unknown): boolean {
    const r = resolveDispatchRouter();
    if (typeof r.dismissAll === "function") {
      return tryImperativeRouterCall(() => r.dismissAll!(options));
    }
    return false;
  },
  dismissTo(href: Href, options?: unknown): boolean {
    const r = resolveDispatchRouter();
    if (typeof r.dismissTo === "function") {
      return tryImperativeRouterCall(() => r.dismissTo!(href, options));
    }
    return tryImperativeRouterCall(() => r.navigate(href, options));
  },
  canGoBack(): boolean {
    const rootNav = activeRootBinding?.rootNav;
    if (rootNav && typeof rootNav.canGoBack === "function") {
      try {
        return Boolean(rootNav.canGoBack());
      } catch {
        // fall through
      }
    }
    const r = resolveDispatchRouter();
    if (typeof r.canGoBack !== "function") return false;
    try {
      return Boolean(r.canGoBack());
    } catch (err) {
      if (isImperativeRouterUnavailableError(err)) return false;
      throw err;
    }
  },
  setParams(params: Record<string, unknown>): boolean {
    const rootNav = activeRootBinding?.rootNav;
    if (rootNav && typeof rootNav.setParams === "function") {
      return tryImperativeRouterCall(() => rootNav.setParams!(params));
    }
    if (rootNav && typeof rootNav.dispatch === "function") {
      return tryImperativeRouterCall(() =>
        rootNav.dispatch!({ type: "SET_PARAMS", payload: { params } }),
      );
    }
    const r = resolveDispatchRouter();
    if (typeof r.setParams !== "function") return false;
    return tryImperativeRouterCall(() => r.setParams!(params));
  },
  prefetch(href: Href, options?: unknown): boolean {
    const r = resolveDispatchRouter();
    if (typeof r.prefetch !== "function") return false;
    return tryImperativeRouterCall(() => r.prefetch!(href, options));
  },
};

export interface MobileRouterReadiness {
  ready: boolean;
  safeNavigate: (href: Href) => boolean;
  safeReplace: (href: Href) => boolean;
  safePush: (href: Href) => boolean;
  safeBack: () => boolean;
  canGoBack: () => boolean;
}

/**
 * Readiness gate backed by per-root Expo Router contexts (`useRootNavigationState()`,
 * `useRootNavigation()`, `useRouter()`), real `"state"` listener subscriptions (zero
 * `setTimeout` polling), and our generation-guarded root registry.
 *
 * Immune to both:
 * 1. First-render / Activity-recreation `The imperative router is unavailable...` crashes.
 * 2. Overlapping old-root unmounts clearing global `navigationRef.current` to `null` or
 *    resetting global `router` to `unboundRouter`.
 */
export function useMobileRouterReady(): MobileRouterReadiness {
  const rootState = hasRootNavigationStateHook ? routerExports.useRootNavigationState!() : { key: "stub-root" };
  const perRootNav = hasRootNavigationHook ? (routerExports.useRootNavigation!() ?? null) : null;
  const legacyNavRef = hasNavigationContainerRefHook ? (routerExports.useNavigationContainerRef!() ?? null) : null;
  const contextRouter = hasUseRouterHook ? routerExports.useRouter!() : (ExpoRouter.router as LiveRouterLike);
  const [firstRenderCommitted, setFirstRenderCommitted] = useState(false);
  const [, setNavSignalTick] = useState(0);

  const navSource = perRootNav ?? legacyNavRef;
  const navRefReady = typeof navSource?.isReady === "function" ? navSource.isReady() : true;
  const latestNavReadyRef = useRef(navRefReady);
  latestNavReadyRef.current = navRefReady;

  useEffect(() => {
    setFirstRenderCommitted(true);
    const bump = () => setNavSignalTick((t) => t + 1);
    const unsubNav =
      navSource && typeof navSource.addListener === "function"
        ? navSource.addListener("state", bump)
        : undefined;
    const unsubRegistry = subscribeLiveMobileRoot(bump);
    // Catch synchronous readiness transitions between render and effect commit.
    const postCommitReady = typeof navSource?.isReady === "function" ? navSource.isReady() : true;
    if (postCommitReady !== latestNavReadyRef.current) {
      bump();
    }
    return () => {
      if (typeof unsubNav === "function") unsubNav();
      unsubRegistry();
    };
  }, [navSource]);

  const effectiveRootKey =
    (typeof rootState?.key === "string" && rootState.key.length > 0 ? rootState.key : undefined) ??
    (typeof perRootNav?.getRootState === "function" ? perRootNav.getRootState()?.key : undefined) ??
    activeRootBinding?.rootStateKey;

  const ready = isExpoRouterNavigationReady({
    rootStateKey: effectiveRootKey,
    navRefReady,
    firstRenderCommitted,
  });

  const activeRouter = contextRouter ?? activeRootBinding?.router ?? (ExpoRouter.router as LiveRouterLike);

  const safeNavigate = useCallback(
    (href: Href): boolean => {
      if (!ready) return false;
      const ok = tryImperativeRouterCall(() => activeRouter.navigate(href));
      if (!ok) setNavSignalTick((t) => t + 1);
      return ok;
    },
    [activeRouter, ready],
  );

  const safeReplace = useCallback(
    (href: Href): boolean => {
      if (!ready) return false;
      const ok = tryImperativeRouterCall(() => activeRouter.replace(href));
      if (!ok) setNavSignalTick((t) => t + 1);
      return ok;
    },
    [activeRouter, ready],
  );

  const safePush = useCallback(
    (href: Href): boolean => {
      if (!ready) return false;
      const ok = tryImperativeRouterCall(() => activeRouter.push(href));
      if (!ok) setNavSignalTick((t) => t + 1);
      return ok;
    },
    [activeRouter, ready],
  );

  const safeBack = useCallback((): boolean => {
    if (!ready) return false;
    return tryImperativeRouterCall(() => activeRouter.back());
  }, [activeRouter, ready]);

  const canGoBack = useCallback((): boolean => {
    if (perRootNav && typeof perRootNav.canGoBack === "function") {
      try {
        return Boolean(perRootNav.canGoBack());
      } catch {
        return false;
      }
    }
    return mobileRouter.canGoBack();
  }, [perRootNav]);

  return { ready, safeNavigate, safeReplace, safePush, safeBack, canGoBack };
}
