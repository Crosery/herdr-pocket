/**
 * Local Tauri Rust fast path for `session.events` pagination & initial viewport fills.
 *
 * When running inside the Tauri desktop app against the local machine (`deviceId === localHostId`),
 * calls the Rust IPC command `local_session_events_page` directly (bypassing Node `hostd` event-loop
 * jitter and its 6-slot HTTP semaphore, hitting Rust LRU / prefetch cache in <1ms and direct Uniflo
 * keep-alive HTTP in <35ms). On Web/H5, remote devices, delta queries, subagent queries, or any
 * Rust fallback/error, transparently falls back at 0 cost to `rpcCall("session.events", ...)`.
 */

import { sanitizeAntigravityUserMessageText, type ConvEvent, type RpcParams, type RpcResult } from "@herdr-pocket/protocol";
import { isTauri } from "./bridge";
import { localHostIdStore } from "./fonts";
import { fetchOlderHistoryPageWithRetry } from "./olderHistoryResilience";
import { rpcCall } from "./relay";
import { consumeOrAwaitPrefetchedOlderPage } from "./sessionEventsCache";

export const LOCAL_FAST_PATH_COMMAND = "local_session_events_page";
export const LOCAL_FAST_PATH_DEFAULT_LIMIT = 200;
export const LOCAL_FAST_PATH_DEFAULT_MIN_VISIBLE_TURNS = 6;
export const LOCAL_FAST_PATH_DEFAULT_MAX_TEXT = 24_000;
export const LOCAL_FAST_PATH_DEFAULT_TIMEOUT_MS = 4_000;
export const LOCAL_FAST_PATH_RPC_TIMEOUT_MS = 6_000;

const TOOL_OUTPUT_MAX_CHARS = 4_000;

export type LocalSessionEventsSource =
  | "rust_lru_cache"
  | "rust_prefetch_hit"
  | "rust_jsonl_direct"
  | "rust_uniflo_http"
  | "fallback";

export interface LocalSessionEventsPageArgs {
  sessionKey: string;
  limit?: number;
  before?: string;
  after?: string;
  minVisibleTurns?: number;
  maxText?: number;
  timeoutMs?: number;
  unifloBaseUrl?: string;
}

export interface LocalSessionEventsPageResult {
  ok: boolean;
  source: LocalSessionEventsSource | string;
  elapsedMs: number;
  events: unknown[];
  hasMore: boolean;
  nextBefore?: string | null;
  nextAfter?: string | null;
  total?: number | null;
  error?: string | null;
}

export type ExtendedSessionEventsRpcParams = RpcParams<"session.events"> & {
  clientTimeoutMs?: number;
  minVisibleTurns?: number;
};

export type SessionEventsFastPathResponse = RpcResult<"session.events"> & {
  fastPathSource?: LocalSessionEventsSource | "rpc";
  elapsedMs?: number;
};

export type LocalFastPathInvoker = (
  cmd: string,
  args: Record<string, unknown>,
) => Promise<LocalSessionEventsPageResult>;

export type SessionEventsRpcFallback = (
  deviceId: string,
  params: ExtendedSessionEventsRpcParams,
  timeoutMs?: number,
) => Promise<RpcResult<"session.events">>;

async function defaultInvokeFastPath(
  cmd: string,
  args: Record<string, unknown>,
): Promise<LocalSessionEventsPageResult> {
  const mod = await import("@tauri-apps/api/core");
  return mod.invoke<LocalSessionEventsPageResult>(cmd, args);
}

function defaultRpcFallback(
  deviceId: string,
  params: ExtendedSessionEventsRpcParams,
  timeoutMs?: number,
): Promise<RpcResult<"session.events">> {
  return rpcCall(deviceId, "session.events", params as RpcParams<"session.events">, timeoutMs);
}

/** Pure eligibility check: Tauri desktop + local host device + explicit sessionKey + no sub/delta override. */
export function isLocalSessionFastPathEligible(opts: {
  deviceId: string;
  sessionKey: string | null | undefined;
  sub?: string;
  hasDelta?: boolean;
  isTauriEnv?: boolean;
  localHostId?: string | null;
}): boolean {
  const inTauri = opts.isTauriEnv ?? isTauri();
  if (!inTauri) return false;
  const localId = (opts.localHostId !== undefined ? opts.localHostId : localHostIdStore.get())?.trim() || "";
  if (!localId || !opts.deviceId || opts.deviceId !== localId) return false;
  if (!opts.sessionKey || !opts.sessionKey.trim()) return false;
  if (opts.sub || opts.hasDelta) return false;
  return true;
}

/**
 * Normalizes raw Uniflo `/v1/sessions/:key/events` payloads returned by `local_session_events_page`
 * into desktop `ConvEvent[]` parity: drops `usage` ticks, normalizes `pos` to string, strips
 * Antigravity metadata wrappers, and clips overly long `tool_result` outputs.
 */
export function normalizeLocalFastPathEvents(rawEvents: readonly unknown[]): ConvEvent[] {
  const out: ConvEvent[] = [];
  for (let i = 0; i < rawEvents.length; i += 1) {
    const raw = rawEvents[i];
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const kind = typeof rec.kind === "string" ? rec.kind : "";
    const id = typeof rec.id === "string" ? rec.id : "";
    if (!kind || !id || kind === "usage") continue;
    const pos = rec.pos === undefined || rec.pos === null ? undefined : String(rec.pos);
    const ts = typeof rec.ts === "number" && Number.isFinite(rec.ts) ? rec.ts : 0;
    const base = { ...rec, id, kind, ts, ...(pos !== undefined ? { pos } : { pos: undefined }) } as Record<string, unknown>;

    if (kind === "user_message" && typeof rec.text === "string") {
      if (rec.synthetic === true) {
        out.push({ ...base, kind: "system", subtype: "自动插入", text: rec.text.trim() } as unknown as ConvEvent);
        continue;
      }
      const sanitized = sanitizeAntigravityUserMessageText(rec.text);
      if (sanitized.stripped) {
        base.text = sanitized.text;
        if (sanitized.strippedTruncatedMetaTail) base.truncated = true;
      }
    } else if (kind === "tool_result" && typeof rec.output === "string" && rec.output.length > TOOL_OUTPUT_MAX_CHARS) {
      base.output = rec.output.slice(0, TOOL_OUTPUT_MAX_CHARS);
      base.truncated = true;
    }

    out.push(base as unknown as ConvEvent);
  }
  return out;
}

export interface FetchSessionEventsFastPathOptions {
  deviceId: string;
  agentKey: string;
  sessionKey?: string | null;
  sub?: string;
  limit?: number;
  before?: string;
  after?: string;
  minVisibleTurns?: number;
  maxText?: number;
  timeoutMs?: number;
  rpcTimeoutMs?: number;
  deltaParams?: Partial<RpcParams<"session.events">>;
  invokeFastPath?: LocalFastPathInvoker;
  rpcFallback?: SessionEventsRpcFallback;
  isTauriEnv?: boolean;
  localHostId?: string | null;
}

/**
 * Fetches a `session.events` page via the local Tauri Rust fast path when eligible,
 * seamlessly falling back at 0 cost to `rpcCall("session.events", ...)` on Web/H5,
 * remote devices, delta/subagent queries, or any Rust fallback/error.
 */
export async function fetchSessionEventsFastPath(
  opts: FetchSessionEventsFastPathOptions,
): Promise<SessionEventsFastPathResponse> {
  const limit = opts.limit ?? LOCAL_FAST_PATH_DEFAULT_LIMIT;
  const minVisibleTurns = opts.minVisibleTurns ?? (opts.deltaParams ? undefined : LOCAL_FAST_PATH_DEFAULT_MIN_VISIBLE_TURNS);
  const timeoutMs = opts.timeoutMs ?? LOCAL_FAST_PATH_DEFAULT_TIMEOUT_MS;
  const rpcTimeoutMs = opts.rpcTimeoutMs ?? LOCAL_FAST_PATH_RPC_TIMEOUT_MS;
  const hasDelta = Boolean(opts.deltaParams && Object.keys(opts.deltaParams).length > 0);

  if (
    isLocalSessionFastPathEligible({
      deviceId: opts.deviceId,
      sessionKey: opts.sessionKey,
      sub: opts.sub,
      hasDelta,
      isTauriEnv: opts.isTauriEnv,
      localHostId: opts.localHostId,
    })
  ) {
    const invoker = opts.invokeFastPath ?? defaultInvokeFastPath;
    const args: LocalSessionEventsPageArgs = {
      sessionKey: opts.sessionKey!.trim(),
      limit,
      ...(opts.before ? { before: opts.before } : {}),
      ...(opts.after ? { after: opts.after } : {}),
      ...(typeof minVisibleTurns === "number" && minVisibleTurns > 0 ? { minVisibleTurns } : {}),
      maxText: opts.maxText ?? LOCAL_FAST_PATH_DEFAULT_MAX_TEXT,
      timeoutMs,
    };
    try {
      const fast = await invoker(LOCAL_FAST_PATH_COMMAND, args as unknown as Record<string, unknown>);
      if (fast && fast.ok === true && Array.isArray(fast.events)) {
        const events = normalizeLocalFastPathEvents(fast.events);
        const nextBefore =
          typeof fast.nextBefore === "string" && fast.nextBefore.trim()
            ? fast.nextBefore.trim()
            : null;
        return {
          sessionKey: opts.sessionKey!.trim(),
          events,
          more: Boolean(fast.hasMore && nextBefore),
          nextBefore,
          fastPathSource: (fast.source as LocalSessionEventsSource) || "rust_uniflo_http",
          elapsedMs: typeof fast.elapsedMs === "number" ? fast.elapsedMs : undefined,
        };
      }
    } catch {
      // Seamless 0-cost fallback to standard hostd RPC when Rust fast path is unavailable or fails.
    }
  }

  const rpcParams: ExtendedSessionEventsRpcParams = {
    agent: opts.agentKey,
    ...(opts.sub ? { sub: opts.sub } : {}),
    ...(opts.deltaParams ?? {}),
    ...(opts.before ? { before: opts.before } : {}),
    limit,
    clientTimeoutMs: rpcTimeoutMs,
    ...(typeof minVisibleTurns === "number" && minVisibleTurns > 0 && !hasDelta ? { minVisibleTurns } : {}),
  };
  const fallback = opts.rpcFallback ?? defaultRpcFallback;
  const res = await fallback(opts.deviceId, rpcParams, rpcTimeoutMs);
  return { ...res, fastPathSource: "rpc" };
}

/**
 * Fetches an older history page with 0ms adjacent-prefetch reuse, local-direct retry
 * policy (avoiding 300->120->60 step-down), and transparent Tauri Rust fast-path fallback.
 */
export async function fetchOlderSessionPageWithPrefetchAndRetry(opts: {
  deviceId: string;
  agentKey: string;
  sessionKey: string | null;
  before: string;
  isAutoFill: boolean;
  isStale: () => boolean;
}): Promise<{ stale: true } | { stale: false; result: RpcResult<"session.events"> }> {
  const prefetched = opts.sessionKey
    ? await consumeOrAwaitPrefetchedOlderPage(opts.sessionKey, opts.before)
    : null;
  if (opts.isStale()) return { stale: true };
  if (prefetched) {
    return {
      stale: false,
      result: {
        sessionKey: prefetched.sessionKey,
        events: prefetched.events,
        more: prefetched.more,
        nextBefore: prefetched.nextBefore,
      },
    };
  }
  const localId = localHostIdStore.get();
  const isLocalDirect = Boolean(localId && localId === opts.deviceId);
  return fetchOlderHistoryPageWithRetry({
    isAutoFill: opts.isAutoFill,
    isLocalDirect,
    isStale: opts.isStale,
    fetchPage: (limit, _attempt, rpcTimeoutMs) =>
      fetchSessionEventsFastPath({
        deviceId: opts.deviceId,
        agentKey: opts.agentKey,
        sessionKey: opts.sessionKey,
        before: opts.before,
        limit,
        rpcTimeoutMs,
      }),
  });
}
