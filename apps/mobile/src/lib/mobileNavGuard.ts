/**
 * Pure navigation re-entrancy and duplicate-stack guards for Expo Mobile agent routes.
 *
 * Prevents rapid / delayed multi-taps on session rows from pushing multiple copies of
 * `/agent/[key]` onto the native stack (which otherwise forces users to tap Back the
 * same number of times to exit), guards Back buttons against accidental double-pops,
 * and collapses any contiguous trailing duplicate `/agent/[key]` entries on exit.
 *
 * Zero React Native / Expo runtime imports so both Hermes and Node tests execute it directly.
 */

import type { AgentSearchTarget } from "@herdr-pocket/protocol";
import { discardSearchTicket, storeSearchTicket } from "./mobileAgentSearch.ts";

export type AgentNavTab = "chat" | "terminal" | "files" | "subs" | "info";

export const AGENT_OPEN_LOCK_MS = 220;
export const AGENT_SAME_TARGET_LOCK_MS = 350;
export const GO_BACK_LOCK_MS = 220;

export interface AgentRouteTarget {
  key: string;
  tab?: AgentNavTab;
  fresh?: string;
  sub?: string;
  trail?: string;
  search?: AgentSearchTarget;
}

const IMPERATIVE_ROUTER_UNAVAILABLE_RE =
  /imperative router is unavailable|before the first render|attempted to navigate before mounting/i;

function isUnboundRouterError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return IMPERATIVE_ROUTER_UNAVAILABLE_RE.test(msg);
}

export interface AgentOpenRouter {
  push: (href: {
    pathname: "/agent/[key]";
    params: {
      key: string;
      tab?: AgentNavTab;
      fresh?: string;
      sub?: string;
      trail?: string;
      jump?: string;
    };
  }) => unknown;
}

export interface AgentBackRouter {
  back: () => unknown;
  canGoBack: () => boolean;
  replace: (href: "/agents" | "/") => unknown;
  dismiss?: (count?: number) => unknown;
}

export interface NavRouteLike {
  name?: string;
  params?: Record<string, unknown>;
}

export interface NavStateLike {
  index?: number;
  routes?: readonly NavRouteLike[];
}

export interface HeaderNavLike {
  goBack: () => void;
  getState?: () => unknown;
  pop?: (count?: number) => void;
}

export interface KeyboardLike {
  isVisible?: () => boolean;
  dismiss?: () => void;
}

function safeDecodeKey(raw: unknown): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeNavState(raw: unknown): NavStateLike | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as { index?: unknown; routes?: unknown };
  if (!Array.isArray(candidate.routes)) return undefined;
  return {
    index: typeof candidate.index === "number" ? candidate.index : undefined,
    routes: candidate.routes as readonly NavRouteLike[],
  };
}

function isMainAgentRoute(route: NavRouteLike | undefined): string | null {
  if (!route || typeof route !== "object") return null;
  if (route.name !== "agent/[key]") return null;
  const params = route.params;
  if (!params || typeof params !== "object") return null;
  if (typeof params.sub === "string" && params.sub.length > 0) return null;
  const decoded = safeDecodeKey(params.key);
  return decoded || null;
}

/**
 * Counts how many contiguous trailing `/agent/[key]` entries on the active stack point
 * to the exact same main (non-subagent) session key.
 * Always capped at `activeStackLength - 1` so popping never empties the root navigator.
 */
export function countTrailingDuplicateAgentRoutes(rawState: unknown): number {
  const state = normalizeNavState(rawState);
  const routes = state?.routes;
  if (!routes || routes.length <= 1) return 1;
  const topIndex =
    typeof state.index === "number" && Number.isInteger(state.index)
      ? Math.min(Math.max(0, state.index), routes.length - 1)
      : routes.length - 1;
  if (topIndex <= 0) return 1;

  const topKey = isMainAgentRoute(routes[topIndex]);
  if (!topKey) return 1;

  let count = 1;
  for (let i = topIndex - 1; i >= 0; i -= 1) {
    if (isMainAgentRoute(routes[i]) !== topKey) break;
    count += 1;
  }
  return Math.min(count, topIndex);
}

/**
 * Avoids calling `Keyboard.dismiss()` unconditionally on Android when no IME is visible,
 * preventing unnecessary native IPC and focus churn immediately before route transitions.
 */
export function dismissKeyboardIfVisible(keyboard?: KeyboardLike): void {
  if (!keyboard || typeof keyboard.dismiss !== "function") return;
  if (typeof keyboard.isVisible === "function" && keyboard.isVisible()) {
    keyboard.dismiss();
  }
}

export interface MobileNavGuard {
  openAgent: (
    router: AgentOpenRouter,
    target: AgentRouteTarget,
    opts?: { keyboard?: KeyboardLike },
  ) => boolean;
  releaseAgentOpen: () => void;
  goBackFromAgent: (
    router: AgentBackRouter,
    fallbackHref: "/agents" | "/",
    nav?: { getState?: () => unknown; pop?: (count?: number) => void },
  ) => boolean;
  goBackFromHeader: (navigation: HeaderNavLike) => boolean;
  reset: () => void;
}

export function createMobileNavGuard(nowMs: () => number = () => Date.now()): MobileNavGuard {
  let lastOpen: { sig: string; at: number } | null = null;
  let lastBackAt: number | null = null;

  const openAgent: MobileNavGuard["openAgent"] = (router, target, opts) => {
    const cleanKey = target.key.trim();
    if (!cleanKey) return false;
    const now = nowMs();
    const search = target.search;
    if (search && (target.sub || !search.eventId || (search.agentKey && search.agentKey !== cleanKey))) return false;
    const tab = search ? "chat" : target.tab;
    const sig = JSON.stringify([safeDecodeKey(cleanKey), tab, target.sub, search?.sessionKey, search?.eventId,
      search?.normalizedStart, search?.query, search?.context]);

    if (lastOpen !== null) {
      const elapsed = now - lastOpen.at;
      if (elapsed >= 0) {
        if (lastOpen.sig === sig && elapsed < AGENT_SAME_TARGET_LOCK_MS) return false;
        if (elapsed < AGENT_OPEN_LOCK_MS) return false;
      }
    }

    lastOpen = { sig, at: now };
    dismissKeyboardIfVisible(opts?.keyboard);

    const params: {
      key: string;
      tab?: AgentNavTab;
      fresh?: string;
      sub?: string;
      trail?: string;
      jump?: string;
    } = { key: target.key };
    if (tab) params.tab = tab;
    if (search) params.jump = storeSearchTicket(target.key, search, now);
    if (target.fresh) params.fresh = target.fresh;
    if (target.sub) params.sub = target.sub;
    if (target.trail) params.trail = target.trail;

    try {
      const dispatched = router.push({ pathname: "/agent/[key]", params });
      if (dispatched === false) {
        discardSearchTicket(params.jump);
        lastOpen = null;
        return false;
      }
      return true;
    } catch (err) {
      discardSearchTicket(params.jump);
      lastOpen = null;
      if (isUnboundRouterError(err)) return false;
      throw err;
    }
  };

  const releaseAgentOpen = () => {
    lastOpen = null;
  };

  const acquireBackLock = (): boolean => {
    const now = nowMs();
    if (lastBackAt !== null) {
      const elapsed = now - lastBackAt;
      if (elapsed >= 0 && elapsed < GO_BACK_LOCK_MS) return false;
    }
    lastBackAt = now;
    lastOpen = null;
    return true;
  };

  const goBackFromAgent: MobileNavGuard["goBackFromAgent"] = (router, fallbackHref, nav) => {
    if (!acquireBackLock()) return false;
    const dupCount = countTrailingDuplicateAgentRoutes(nav?.getState?.());
    try {
      if (dupCount > 1) {
        if (typeof router.dismiss === "function") {
          const ok = router.dismiss(dupCount);
          if (ok !== false) return true;
        }
        if (typeof nav?.pop === "function") {
          nav.pop(dupCount);
          return true;
        }
      }
      if (router.canGoBack()) {
        const ok = router.back();
        if (ok !== false) return true;
      }
      const fallbackOk = router.replace(fallbackHref);
      if (fallbackOk === false) {
        lastBackAt = null;
        return false;
      }
      return true;
    } catch (err) {
      lastBackAt = null;
      if (isUnboundRouterError(err)) return false;
      throw err;
    }
  };

  const goBackFromHeader: MobileNavGuard["goBackFromHeader"] = (navigation) => {
    if (!acquireBackLock()) return false;
    const dupCount = countTrailingDuplicateAgentRoutes(navigation.getState?.());
    if (dupCount > 1 && typeof navigation.pop === "function") {
      navigation.pop(dupCount);
      return true;
    }
    navigation.goBack();
    return true;
  };

  const reset = () => {
    lastOpen = null;
    lastBackAt = null;
  };

  return { openAgent, releaseAgentOpen, goBackFromAgent, goBackFromHeader, reset };
}

const defaultNavGuard = createMobileNavGuard();

export const openAgentGuarded = defaultNavGuard.openAgent;
export const releaseAgentOpenGuard = defaultNavGuard.releaseAgentOpen;
export const goBackFromAgentDetail = defaultNavGuard.goBackFromAgent;
export const goBackFromStackHeader = defaultNavGuard.goBackFromHeader;
export const resetMobileNavGuard = defaultNavGuard.reset;
