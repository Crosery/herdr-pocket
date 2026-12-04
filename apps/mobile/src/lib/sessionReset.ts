/**
 * Shared leaf module for:
 * 1. Bounded LRU cache of latest session events per agent (`latestEventsByAgent`, fixing `CLI-P1-14`).
 * 2. Clean session-reset coordination bus across `Composer`, `SessionChatView`, `outbox`, and `chatQueue`
 *    without introducing circular imports.
 */
import type { ConvEvent } from "@herdr-pocket/protocol";

export const MAX_MOBILE_SESSION_EVENTS_AGENTS = 24;
const MAX_RESET_NOTICES = 64;

const latestEventsByAgent = new Map<string, readonly ConvEvent[]>();
const eventListenersByAgent = new Map<string, Set<() => void>>();

function notifySessionEventListeners(agentKey: string): void {
  const listeners = eventListenersByAgent.get(agentKey);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

export function recordMobileSessionEvents(agentKey: string, events: readonly ConvEvent[]): void {
  const prev = latestEventsByAgent.get(agentKey);
  if (!events.length) {
    if (!prev) return;
    latestEventsByAgent.delete(agentKey);
  } else {
    if (prev === events) {
      // Refresh LRU recency without notifying listeners when reference is unchanged.
      latestEventsByAgent.delete(agentKey);
      latestEventsByAgent.set(agentKey, events);
      return;
    }
    latestEventsByAgent.delete(agentKey);
    latestEventsByAgent.set(agentKey, events);
    while (latestEventsByAgent.size > MAX_MOBILE_SESSION_EVENTS_AGENTS) {
      const oldestKey = latestEventsByAgent.keys().next().value as string | undefined;
      if (!oldestKey) break;
      latestEventsByAgent.delete(oldestKey);
    }
  }
  notifySessionEventListeners(agentKey);
}

export function getMobileSessionEvents(agentKey: string): readonly ConvEvent[] | undefined {
  return latestEventsByAgent.get(agentKey);
}

export function clearAllMobileSessionEvents(): void {
  if (latestEventsByAgent.size === 0) return;
  const keys = [...latestEventsByAgent.keys()];
  latestEventsByAgent.clear();
  for (const k of keys) notifySessionEventListeners(k);
}

export function subscribeMobileSessionEvents(agentKey: string, listener: () => void): () => void {
  let set = eventListenersByAgent.get(agentKey);
  if (!set) {
    set = new Set();
    eventListenersByAgent.set(agentKey, set);
  }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) eventListenersByAgent.delete(agentKey);
  };
}

export interface MobileSessionResetNotice {
  seq: number;
  command: string;
  boundaryTs: number;
  notice: string;
  nextSessionKey?: string | null;
}

let resetSeq = 0;
const resetsByAgent = new Map<string, MobileSessionResetNotice>();
const resetListenersByAgent = new Map<string, Set<(notice: MobileSessionResetNotice) => void>>();
const resetCleanups = new Set<(agentKey: string, notice: MobileSessionResetNotice) => void>();

export function registerMobileSessionResetCleanup(
  fn: (agentKey: string, notice: MobileSessionResetNotice) => void,
): () => void {
  resetCleanups.add(fn);
  return () => resetCleanups.delete(fn);
}

export function getMobileSessionReset(agentKey: string): MobileSessionResetNotice | undefined {
  return resetsByAgent.get(agentKey);
}

export function clearMobileSessionResetNotice(agentKey: string): void {
  resetsByAgent.delete(agentKey);
}

export function subscribeMobileSessionReset(
  agentKey: string,
  listener: (notice: MobileSessionResetNotice) => void,
): () => void {
  let set = resetListenersByAgent.get(agentKey);
  if (!set) {
    set = new Set();
    resetListenersByAgent.set(agentKey, set);
  }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) resetListenersByAgent.delete(agentKey);
  };
}

/**
 * Triggers a clean session reset across all registered mobile stores (`usePending`,
 * `useCapturedCommands`, `useMobileQueue`, `latestEventsByAgent`, `Composer` BTW cards,
 * and `SessionChatView` timeline buffers).
 */
export function triggerMobileSessionReset(
  agentKey: string,
  opts?: {
    command?: string;
    boundaryTs?: number;
    notice?: string;
    nextSessionKey?: string | null;
    skipStoreCleanup?: boolean;
  },
): MobileSessionResetNotice {
  const notice: MobileSessionResetNotice = {
    seq: ++resetSeq,
    command: opts?.command?.trim() || "/clear",
    boundaryTs:
      typeof opts?.boundaryTs === "number" && Number.isFinite(opts.boundaryTs) && opts.boundaryTs > 0
        ? opts.boundaryTs
        : Date.now(),
    notice: opts?.notice?.trim() || "已开启新对话",
    ...(opts?.nextSessionKey !== undefined ? { nextSessionKey: opts.nextSessionKey } : {}),
  };
  resetsByAgent.delete(agentKey);
  resetsByAgent.set(agentKey, notice);
  while (resetsByAgent.size > MAX_RESET_NOTICES) {
    const oldestKey = resetsByAgent.keys().next().value as string | undefined;
    if (!oldestKey) break;
    resetsByAgent.delete(oldestKey);
  }
  recordMobileSessionEvents(agentKey, []);
  if (!opts?.skipStoreCleanup) {
    for (const cleanup of resetCleanups) {
      try {
        cleanup(agentKey, notice);
      } catch {
        /* isolate cleanup errors */
      }
    }
  }
  const listeners = resetListenersByAgent.get(agentKey);
  if (listeners) {
    for (const fn of listeners) {
      try {
        fn(notice);
      } catch {
        /* isolate listener errors */
      }
    }
  }
  return notice;
}
