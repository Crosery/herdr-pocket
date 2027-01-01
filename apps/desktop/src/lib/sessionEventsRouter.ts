/**
 * Unified `session.events` transport router invoked below `rpcCall()`.
 *
 * Centralizes:
 * 1. 0ms immutable older-page cache / single-flight adjacent prefetch hit (`consumeOrAwaitPrefetchedOlderPage`)
 * 2. Local Tauri Rust `local_session_events_page` fast path with transparent 0-cost fallback to base RPC
 * 3. Bounded transient retry (`300->120->60` / `200->120->60` remote, fixed `[200, 200]` local direct)
 * 4. Background single-flight adjacent older-page prefetch (`prefetchAdjacentOlderPage`)
 * 5. Automatic cache invalidation on 404/410/not_found/gone responses
 *
 * Keeping all routing below `rpcCall()` ensures view-layer pagination (`loadOlderEvents`) calls
 * ONLY injectable `rpcCall(device, "session.events", ...)` with zero `typeof` guards or dead fallbacks.
 */

import type { RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { localHostIdStore } from "./fonts";
import {
  fetchSessionEventsWithFallback as fetchSessionEventsFastPath,
  isLocalSessionFastPathEligible,
  type LocalFastPathInvoker,
} from "./sessionEventsTransport";
import {
  OLDER_HISTORY_LOCAL_DIRECT_TIMEOUT_MS,
  fetchOlderHistoryPageWithRetry,
} from "./olderHistoryResilience";
import {
  consumeOrAwaitPrefetchedOlderPage,
  getKnownAgentSessionKey,
  invalidateCachedSession,
  prefetchAdjacentOlderPage,
  recordAgentSessionKey,
  setCachedOlderSessionPage,
} from "./sessionEventsCache";
import { liveStore } from "./store";

const GONE_ERROR_RE =
  /(?:\bHTTP\s+(?:404|410)\b|:\s*(?:404|410)(?:\s|$)|\b(?:404\s+not\s+found|410\s+gone|not_found|session_not_found)\b)/i;

function isGoneSessionError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "string") return GONE_ERROR_RE.test(err);
  if (typeof err !== "object") return false;
  const r = err as { code?: unknown; status?: unknown; httpStatus?: unknown; message?: unknown; error?: unknown };
  const st = typeof r.httpStatus === "number" ? r.httpStatus : typeof r.status === "number" ? r.status : 0;
  if (st === 404 || st === 410) return true;
  const code = typeof r.code === "string" ? r.code.trim().toLowerCase() : "";
  return (
    code === "not_found" ||
    code === "session_not_found" ||
    code === "gone" ||
    GONE_ERROR_RE.test(typeof r.message === "string" ? r.message : typeof r.error === "string" ? r.error : "")
  );
}

function defaultResolveSessionKey(
  deviceId: string,
  agentKey: string,
  params: RpcParams<"session.events">,
): string | null {
  const known = getKnownAgentSessionKey(agentKey);
  if (known) return known;
  if (typeof params.afterSessionKey === "string" && params.afterSessionKey.trim()) {
    return params.afterSessionKey.trim();
  }
  const list = liveStore.get().agents?.[deviceId];
  const fromLive = Array.isArray(list) ? list.find((a) => a.key === agentKey)?.sessionKey : undefined;
  return typeof fromLive === "string" && fromLive.trim() ? fromLive.trim() : null;
}

function hasDeltaParams(params: RpcParams<"session.events">): boolean {
  return Boolean(
    params.afterId ||
      params.afterSessionKey ||
      params.afterTailSig ||
      params.afterFirstId ||
      params.afterPrefixCount !== undefined ||
      params.afterPrefixSig ||
      params.afterSlideCheckpoints,
  );
}

export interface RouteSessionEventsRpcOptions {
  deviceId: string;
  params: RpcParams<"session.events">;
  timeoutMs: number;
  callBaseRpc: (
    params: RpcParams<"session.events">,
    timeoutMs: number,
  ) => Promise<RpcResult<"session.events">>;
  resolveSessionKey?: (agentKey: string) => string | null;
  invokeFastPath?: LocalFastPathInvoker;
  isTauriEnv?: boolean;
  localHostId?: string | null;
  sleep?: (ms: number) => Promise<void>;
  enablePrefetch?: boolean;
}

/**
 * Routes a `session.events` RPC through immutable older-page cache, local Tauri Rust fast path,
 * bounded transient retry, and single-flight adjacent prefetch, falling back transparently to `callBaseRpc`.
 */
export async function routeSessionEventsRpc(
  opts: RouteSessionEventsRpcOptions,
): Promise<RpcResult<"session.events">> {
  const { deviceId, params, timeoutMs, callBaseRpc } = opts;
  const agentKey = typeof params.agent === "string" ? params.agent : "";
  const beforeCursor = typeof params.before === "string" && params.before.trim() ? params.before.trim() : null;
  const hasSub = Boolean(params.sub);
  const isDelta = hasDeltaParams(params);
  const sessionKey = opts.resolveSessionKey
    ? opts.resolveSessionKey(agentKey)
    : defaultResolveSessionKey(deviceId, agentKey, params);
  const resolvedLocalHostId = opts.localHostId !== undefined ? opts.localHostId : localHostIdStore.get();
  const isLocalDirect = Boolean(resolvedLocalHostId && resolvedLocalHostId === deviceId);

  const fetchOnce = async (
    pageParams: RpcParams<"session.events">,
    pageSessionKey: string | null,
    pageTimeoutMs: number,
  ): Promise<RpcResult<"session.events">> => {
    const pageHasDelta = hasDeltaParams(pageParams);
    const eligible = isLocalSessionFastPathEligible({
      deviceId,
      sessionKey: pageSessionKey,
      sub: pageParams.sub,
      hasDelta: pageHasDelta,
      isTauriEnv: opts.isTauriEnv,
      localHostId: resolvedLocalHostId,
    });
    if (eligible) {
      return fetchSessionEventsFastPath({
        deviceId,
        agentKey,
        sessionKey: pageSessionKey,
        sub: pageParams.sub,
        before: pageParams.before,
        limit: pageParams.limit,
        rpcTimeoutMs: pageTimeoutMs,
        invokeFastPath: opts.invokeFastPath,
        isTauriEnv: opts.isTauriEnv,
        localHostId: resolvedLocalHostId,
        rpcFallback: (_dev, extParams, fallbackTimeoutMs) =>
          callBaseRpc(
            pageParams.before ? (extParams as RpcParams<"session.events">) : pageParams,
            fallbackTimeoutMs ?? pageTimeoutMs,
          ),
      });
    }
    return callBaseRpc(pageParams, pageTimeoutMs);
  };

  const scheduleAdjacentPrefetch = (res: RpcResult<"session.events"> | null | undefined) => {
    if (opts.enablePrefetch === false || hasSub || isDelta || !res) return;
    const nextSk = typeof res.sessionKey === "string" && res.sessionKey.trim() ? res.sessionKey.trim() : sessionKey;
    const nextBefore = typeof res.nextBefore === "string" && res.nextBefore.trim() ? res.nextBefore.trim() : null;
    if (!res.more || !nextBefore || !nextSk || nextBefore === beforeCursor) return;
    void prefetchAdjacentOlderPage(nextSk, nextBefore, () =>
      fetchOnce(
        { agent: agentKey, before: nextBefore, limit: 200 },
        nextSk,
        isLocalDirect ? OLDER_HISTORY_LOCAL_DIRECT_TIMEOUT_MS : timeoutMs,
      ),
    );
  };

  // 1. 0ms immutable older-page cache / in-flight adjacent prefetch hit
  if (beforeCursor && !hasSub && sessionKey) {
    const hit = await consumeOrAwaitPrefetchedOlderPage(sessionKey, beforeCursor);
    if (hit) {
      const res: RpcResult<"session.events"> = {
        sessionKey: hit.sessionKey,
        events: hit.events,
        more: hit.more,
        nextBefore: hit.nextBefore,
      };
      scheduleAdjacentPrefetch(res);
      return res;
    }
  }

  // 2. Fetch page (older pages get bounded transient retry; initial/delta/sub calls preserve caller semantics)
  let res: RpcResult<"session.events">;
  try {
    if (beforeCursor && !hasSub) {
      const isAutoFill = (params.limit ?? 200) >= 300;
      const retried = await fetchOlderHistoryPageWithRetry({
        isAutoFill,
        isLocalDirect,
        isStale: () => false,
        sleep: opts.sleep,
        fetchPage: (limit, _attempt, clientTimeoutMs) =>
          fetchOnce({ ...params, before: beforeCursor, limit }, sessionKey, clientTimeoutMs ?? timeoutMs),
      });
      if (retried.stale) throw new Error("stale");
      res = retried.result;
    } else {
      res = await fetchOnce(params, sessionKey, timeoutMs);
    }
  } catch (err) {
    if (isGoneSessionError(err) && agentKey) {
      invalidateCachedSession(agentKey, sessionKey);
    }
    throw err;
  }

  // 3. Record resolved session key, populate immutable older-page cache, and prefetch next adjacent page
  if (res && typeof res === "object") {
    const resolvedSk = typeof res.sessionKey === "string" && res.sessionKey.trim() ? res.sessionKey.trim() : sessionKey;
    if (agentKey && resolvedSk) {
      recordAgentSessionKey(agentKey, resolvedSk);
    }
    if (beforeCursor && !hasSub && resolvedSk && Array.isArray(res.events)) {
      setCachedOlderSessionPage(resolvedSk, beforeCursor, {
        events: res.events,
        more: Boolean(res.more),
        nextBefore: res.nextBefore ?? null,
      });
    }
    scheduleAdjacentPrefetch(res);
  }
  return res;
}
