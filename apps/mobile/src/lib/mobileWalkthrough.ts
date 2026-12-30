export type MobileTourRoute = "/devices" | "/agents" | "/" | "/settings";

export const MOBILE_WALKTHROUGH_ROUTES: readonly MobileTourRoute[] = [
  "/devices",
  "/agents",
  "/",
  "/settings",
];

export const MOBILE_WALKTHROUGH_ROUTE_LABELS: Record<MobileTourRoute, string> = {
  "/devices": "设备",
  "/agents": "Agents",
  "/": "助理",
  "/settings": "设置",
};

export interface MobileWalkthroughState {
  active: boolean;
  step: number;
  pendingRoute: MobileTourRoute | null;
  pendingFromRoute: MobileTourRoute | null;
  inFlightRoutes: readonly MobileTourRoute[];
}

export interface MobileWalkthroughTransition {
  state: MobileWalkthroughState;
  navigateTo: MobileTourRoute | null;
}

export function createInitialWalkthroughState(): MobileWalkthroughState {
  return {
    active: false,
    step: 0,
    pendingRoute: null,
    pendingFromRoute: null,
    inFlightRoutes: [],
  };
}

export function normalizeWalkthroughTabRoute(pathname: string | null | undefined): MobileTourRoute | null {
  if (typeof pathname !== "string") return null;
  let clean = pathname.trim();
  if (!clean) return null;
  const cut = clean.search(/[?#]/);
  if (cut >= 0) clean = clean.slice(0, cut);
  if (clean === "/(tabs)" || clean === "/(tabs)/") {
    clean = "/";
  } else if (clean.startsWith("/(tabs)/")) {
    clean = clean.slice("/(tabs)".length);
  }
  while (clean.length > 1 && clean.endsWith("/")) {
    clean = clean.slice(0, -1);
  }
  if (clean === "" || clean === "/index") clean = "/";
  if (clean === "/" || clean === "/agents" || clean === "/devices" || clean === "/settings") {
    return clean;
  }
  return null;
}

export function stepIndexForWalkthroughRoute(route: MobileTourRoute): number {
  return MOBILE_WALKTHROUGH_ROUTES.indexOf(route);
}

export function clampWalkthroughStep(step: number): number {
  if (!Number.isFinite(step)) return 0;
  return Math.max(0, Math.min(MOBILE_WALKTHROUGH_ROUTES.length - 1, Math.trunc(step)));
}

export function activateWalkthrough(
  _prev: MobileWalkthroughState,
  pathname: string | null | undefined,
  initialStep = 0,
): MobileWalkthroughTransition {
  const step = clampWalkthroughStep(initialStep);
  const targetRoute = MOBILE_WALKTHROUGH_ROUTES[step]!;
  const norm = normalizeWalkthroughTabRoute(pathname);
  if (norm !== null && norm !== targetRoute) {
    return {
      state: {
        active: true,
        step,
        pendingRoute: targetRoute,
        pendingFromRoute: norm,
        inFlightRoutes: [targetRoute],
      },
      navigateTo: targetRoute,
    };
  }
  return {
    state: {
      active: true,
      step,
      pendingRoute: null,
      pendingFromRoute: null,
      inFlightRoutes: [],
    },
    navigateTo: null,
  };
}

export function deactivateWalkthrough(): MobileWalkthroughState {
  return createInitialWalkthroughState();
}

export function stepWalkthroughTo(
  prev: MobileWalkthroughState,
  nextStep: number,
  pathname: string | null | undefined,
): MobileWalkthroughTransition {
  if (!prev.active) {
    return { state: prev, navigateTo: null };
  }
  const clamped = clampWalkthroughStep(nextStep);
  const targetRoute = MOBILE_WALKTHROUGH_ROUTES[clamped]!;
  const norm = normalizeWalkthroughTabRoute(pathname);
  if (norm !== null && norm !== targetRoute) {
    const nextInFlight = prev.inFlightRoutes.includes(targetRoute)
      ? prev.inFlightRoutes
      : [...prev.inFlightRoutes, targetRoute];
    const pendingFromRoute = prev.pendingRoute !== null ? prev.pendingFromRoute : norm;
    return {
      state: {
        active: true,
        step: clamped,
        pendingRoute: targetRoute,
        pendingFromRoute,
        inFlightRoutes: nextInFlight,
      },
      navigateTo: targetRoute,
    };
  }
  return {
    state: {
      active: true,
      step: clamped,
      pendingRoute: null,
      pendingFromRoute: null,
      inFlightRoutes: [],
    },
    navigateTo: null,
  };
}

/**
 * Reconciles the walkthrough step with Expo Router `pathname` updates:
 * - Programmatic step transitions (opening tour, Next, Prev) wait for their target route without
 *   snapping back to the origin tab or intermediate routes.
 * - User-initiated tab switches (for example tapping an online computer on `/devices` to open
 *   `/agents?host=...`, or tapping a bottom tab directly) sync `step` to the visible tab without
 *   issuing a competing `router.navigate(...)` call that would fight the user or strip route params.
 * - Non-tab stack routes (`/pair-new`, `/scan`, `/agent/...`) preserve the current step.
 */
export function syncWalkthroughPathname(
  prev: MobileWalkthroughState,
  pathname: string | null | undefined,
): MobileWalkthroughState {
  if (!prev.active) return prev;
  const norm = normalizeWalkthroughTabRoute(pathname);
  if (norm === null) {
    if (prev.pendingRoute === null && prev.pendingFromRoute === null && prev.inFlightRoutes.length === 0) {
      return prev;
    }
    return {
      ...prev,
      pendingRoute: null,
      pendingFromRoute: null,
      inFlightRoutes: [],
    };
  }

  if (prev.pendingRoute !== null) {
    if (norm === prev.pendingRoute) {
      return {
        ...prev,
        pendingRoute: null,
        pendingFromRoute: null,
        inFlightRoutes: [],
      };
    }
    if (prev.inFlightRoutes.includes(norm)) {
      return {
        ...prev,
        inFlightRoutes: prev.inFlightRoutes.filter((r) => r !== norm),
      };
    }
    if (norm === prev.pendingFromRoute) {
      return prev;
    }
    const jumpedStep = stepIndexForWalkthroughRoute(norm);
    return {
      active: true,
      step: jumpedStep >= 0 ? jumpedStep : prev.step,
      pendingRoute: null,
      pendingFromRoute: null,
      inFlightRoutes: [],
    };
  }

  const matchedStep = stepIndexForWalkthroughRoute(norm);
  if (matchedStep >= 0 && matchedStep !== prev.step) {
    return {
      ...prev,
      step: matchedStep,
    };
  }
  return prev;
}

export function walkthroughStatesEqual(a: MobileWalkthroughState, b: MobileWalkthroughState): boolean {
  if (
    a.active !== b.active ||
    a.step !== b.step ||
    a.pendingRoute !== b.pendingRoute ||
    a.pendingFromRoute !== b.pendingFromRoute ||
    a.inFlightRoutes.length !== b.inFlightRoutes.length
  ) {
    return false;
  }
  for (let i = 0; i < a.inFlightRoutes.length; i++) {
    if (a.inFlightRoutes[i] !== b.inFlightRoutes[i]) return false;
  }
  return true;
}

/**
 * Resolves the text for the walkthrough card's single navigation hint row so it never claims
 * the user is on a different tab than the currently visible route.
 */
export function resolveWalkthroughDisplayHint(
  step: number,
  defaultActionHint: string,
  pathname: string | null | undefined,
  pendingRoute: MobileTourRoute | null,
): string {
  const clamped = clampWalkthroughStep(step);
  const expectedRoute = MOBILE_WALKTHROUGH_ROUTES[clamped]!;
  const norm = normalizeWalkthroughTabRoute(pathname);
  if (norm === expectedRoute) {
    return defaultActionHint;
  }
  const expectedLabel = MOBILE_WALKTHROUGH_ROUTE_LABELS[expectedRoute];
  if (pendingRoute === expectedRoute) {
    return `正在切到「${expectedLabel}」页…`;
  }
  if (norm !== null) {
    const actualLabel = MOBILE_WALKTHROUGH_ROUTE_LABELS[norm];
    return `当前位于「${actualLabel}」页，点下一步继续`;
  }
  return `返回「${expectedLabel}」页继续，或点下一步`;
}
