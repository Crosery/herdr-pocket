/**
 * Shared resilient subagent session stream controller & React hook.
 *
 * Guarantees:
 * - Tracks `hadOpen` / `live` transitions (`wasStale = hadOpen && !live`) so even sub-3s
 *   disconnect-and-reconnect flaps immediately backfill missed events via `session.events`.
 * - Handles `session_replace` and `session_cleared` stream control frames atomically with
 *   epoch fencing so stale pre-clear / pre-replace RPC pages can never resurrect old messages.
 * - Keeps SWR `sessionEventsCache` coherent across incremental merges, replacements, and clears.
 * - Reusable by both `ShellWork.tsx` (`SubagentAsidePanel`) and `AgentsView.tsx`.
 */
import { useEffect, useRef, useState } from "react";
import type { ConvEvent, SubSession } from "@herdr-pocket/protocol";
import { areConvEventListsEquivalent, createBufferedEventMerger, mergeConvEvents } from "./chatFold";
import { rpcCall, subscribeStream } from "./relay";
import {
  getCachedSessionEvents,
  invalidateCachedSession,
  setCachedSessionEvents,
} from "./sessionEventsCache";

export interface SubagentStreamFrame {
  kind?: string;
  event?: ConvEvent;
  events?: ConvEvent[];
  sessionKey?: string | null;
  nextSessionKey?: string | null;
  ts?: number;
}

export interface SubagentStreamState {
  kind?: string;
  stale?: boolean;
  result?: { resumed?: boolean; sessionKey?: string | null };
}

export interface SubagentSessionStreamControllerOptions {
  deviceId: string;
  agentKey: string;
  subKey: string;
  initialEvents?: ConvEvent[];
  pollIntervalMs?: number;
  initialLimit?: number;
  backfillLimit?: number;
  fetchEvents: (limit: number) => Promise<{ events: ConvEvent[] }>;
  fetchChildren?: () => Promise<{ sessions: SubSession[] }>;
  subscribe: (
    onEvent: (ev: SubagentStreamFrame | null | undefined) => void,
    onState: (st: SubagentStreamState | null | undefined) => void,
  ) => () => void;
  onEventsChange: (updater: (prev: ConvEvent[]) => ConvEvent[]) => void;
  onChildrenChange?: (sessions: SubSession[]) => void;
  onCacheWrite?: (events: ConvEvent[]) => void;
  onCacheInvalidate?: () => void;
  onError?: (err: unknown) => void;
  onEventAccepted?: () => void;
  onLiveChange?: (live: boolean) => void;
  isDocumentVisible?: () => boolean;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
}

export interface SubagentSessionStreamController {
  dispose: () => void;
  isLive: () => boolean;
}

const DEFAULT_SUB_POLL_INTERVAL_MS = 3_000;
const DEFAULT_SUB_INITIAL_LIMIT = 200;
const DEFAULT_SUB_BACKFILL_LIMIT = 120;

export function createSubagentSessionStreamController(
  opts: SubagentSessionStreamControllerOptions,
): SubagentSessionStreamController {
  const {
    pollIntervalMs = DEFAULT_SUB_POLL_INTERVAL_MS,
    initialLimit = DEFAULT_SUB_INITIAL_LIMIT,
    backfillLimit = DEFAULT_SUB_BACKFILL_LIMIT,
    fetchEvents,
    fetchChildren,
    subscribe,
    onEventsChange,
    onChildrenChange,
    onCacheWrite,
    onCacheInvalidate,
    onError,
    onEventAccepted,
    onLiveChange,
    isDocumentVisible = () => typeof document === "undefined" || document.visibilityState === "visible",
    setIntervalFn = (fn, ms) => setInterval(fn, ms),
    clearIntervalFn = (id) => clearInterval(id),
  } = opts;

  let alive = true;
  let hadOpen = false;
  let live = false;
  let epoch = 0;

  const commitEvents = (next: ConvEvent[], replace = false) => {
    if (!alive) return;
    onEventsChange((prev) => {
      const resolved = replace ? next : mergeConvEvents(prev, next);
      if (resolved === prev || areConvEventListsEquivalent(prev, resolved)) {
        if (replace && next.length === 0) onCacheInvalidate?.();
        return prev;
      }
      if (resolved.length > 0) onCacheWrite?.(resolved);
      else onCacheInvalidate?.();
      return resolved;
    });
  };

  const merger = createBufferedEventMerger((batch, mergeOpts) => {
    if (!alive) return;
    commitEvents(batch, Boolean(mergeOpts?.replace));
  });

  const backfill = (limit: number, isInitial: boolean) => {
    const reqEpoch = epoch;
    void fetchEvents(limit)
      .then((res) => {
        if (!alive || reqEpoch !== epoch) return;
        const list = Array.isArray(res?.events) ? res.events : [];
        if (isInitial) {
          if (list.length > 0) onCacheWrite?.(list);
          merger.onInitialPage(list);
        } else {
          commitEvents(list, false);
        }
      })
      .catch((err) => {
        if (!alive || reqEpoch !== epoch) return;
        if (isInitial) merger.onInitialReady();
        onError?.(err);
      });
  };

  backfill(initialLimit, true);

  if (fetchChildren && onChildrenChange) {
    void fetchChildren()
      .then((res) => {
        if (alive && Array.isArray(res?.sessions)) onChildrenChange(res.sessions);
      })
      .catch(() => {});
  }

  const unsub = subscribe(
    (ev) => {
      if (!alive || !ev) return;
      if (ev.kind === "session_cleared") {
        epoch += 1;
        onCacheInvalidate?.();
        merger.onInitialPage([], { replace: true });
        onEventAccepted?.();
        return;
      }
      if (ev.kind === "session_replace") {
        epoch += 1;
        const replaced = Array.isArray(ev.events) ? ev.events : [];
        if (replaced.length > 0) onCacheWrite?.(replaced);
        else onCacheInvalidate?.();
        merger.onInitialPage(replaced, {
          replace: true,
          sessionKey: ev.sessionKey ?? opts.subKey,
        });
        onEventAccepted?.();
        return;
      }
      if ((ev.kind === "session" || ev.kind === "session_event") && ev.event) {
        onEventAccepted?.();
        merger.onStreamEvent(ev.event);
      }
    },
    (st) => {
      if (!alive) return;
      if (st?.kind === "live") {
        const wasStale = (hadOpen && !live) || Boolean(st.stale) || st.result?.resumed === false;
        hadOpen = true;
        live = true;
        onLiveChange?.(true);
        if (wasStale) {
          backfill(backfillLimit, false);
        }
      } else {
        live = false;
        onLiveChange?.(false);
      }
    },
  );

  const timer =
    pollIntervalMs > 0
      ? setIntervalFn(() => {
          if (!alive || live) return;
          if (!isDocumentVisible()) return;
          backfill(backfillLimit, false);
        }, pollIntervalMs)
      : null;

  return {
    isLive: () => live,
    dispose: () => {
      alive = false;
      live = false;
      onLiveChange?.(false);
      merger.dispose();
      if (timer !== null) clearIntervalFn(timer);
      unsub();
    },
  };
}

export interface UseSubagentSessionStreamOptions {
  deviceId?: string | null;
  agentKey?: string | null;
  subKey?: string | null;
  pollIntervalMs?: number;
  enableCache?: boolean;
  onError?: (err: unknown) => void;
}

export interface UseSubagentSessionStreamResult {
  events: ConvEvent[];
  childSubs: SubSession[];
  live: boolean;
}

export function useSubagentSessionStream(
  opts: UseSubagentSessionStreamOptions,
): UseSubagentSessionStreamResult {
  const { deviceId, agentKey, subKey, pollIntervalMs, enableCache = true, onError } = opts;
  const [events, setEvents] = useState<ConvEvent[]>([]);
  const [childSubs, setChildSubs] = useState<SubSession[]>([]);
  const [live, setLive] = useState(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    if (!deviceId || !agentKey || !subKey) {
      setEvents([]);
      setChildSubs([]);
      setLive(false);
      return;
    }
    const subCacheAgentKey = `${agentKey}::sub`;
    const cached = enableCache ? getCachedSessionEvents(subCacheAgentKey, subKey) : null;
    setEvents(cached?.events ?? []);
    setChildSubs([]);
    setLive(false);

    const ctrl = createSubagentSessionStreamController({
      deviceId,
      agentKey,
      subKey,
      ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
      fetchEvents: (limit) => rpcCall(deviceId, "session.events", { agent: agentKey, sub: subKey, limit }),
      fetchChildren: () => rpcCall(deviceId, "session.children", { agent: agentKey, sub: subKey }),
      subscribe: (onEvent, onState) =>
        subscribeStream(
          deviceId,
          "session",
          { agent: agentKey, sub: subKey },
          (ev) => onEvent(ev as SubagentStreamFrame | null | undefined),
          (st) => onState(st as SubagentStreamState | null | undefined),
        ),
      onEventsChange: setEvents,
      onChildrenChange: setChildSubs,
      onCacheWrite: enableCache
        ? (next) => setCachedSessionEvents(subCacheAgentKey, subKey, next)
        : undefined,
      onCacheInvalidate: enableCache
        ? () => invalidateCachedSession(subCacheAgentKey, subKey)
        : undefined,
      onError: (err) => onErrorRef.current?.(err),
      onLiveChange: setLive,
    });

    return () => ctrl.dispose();
  }, [agentKey, deviceId, enableCache, pollIntervalMs, subKey]);

  return { events, childSubs, live };
}
