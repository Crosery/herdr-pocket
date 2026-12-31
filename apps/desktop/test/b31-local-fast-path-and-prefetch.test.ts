/**
 * Permanent deterministic regression tests for v0.3.46-beta.31 local session loading performance:
 * - Tauri Rust `local_session_events_page` fast path contract & normalization
 * - 0-cost seamless fallback to `rpcCall("session.events", { ..., clientTimeoutMs, minVisibleTurns })`
 *   on Web/H5, remote hosts, subagent/delta queries, or Rust fallback/error
 * - Local direct retry disables `300 -> 120 -> 60` step-down splitting (preserving single-flight cache)
 * - Adjacent older-page 0ms LRU cache & single-flight low-priority prefetch
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import {
  LOCAL_FAST_PATH_COMMAND,
  LOCAL_FAST_PATH_DEFAULT_MAX_TEXT,
  LOCAL_FAST_PATH_DEFAULT_MIN_VISIBLE_TURNS,
  fetchSessionEventsFastPath,
  isLocalSessionFastPathEligible,
  normalizeLocalFastPathEvents,
} from "../src/lib/localSessionFastPath.ts";
import {
  OLDER_HISTORY_AUTOFILL_LIMITS,
  OLDER_HISTORY_LOCAL_DIRECT_LIMITS,
  OLDER_HISTORY_LOCAL_DIRECT_TIMEOUT_MS,
  fetchOlderHistoryPageWithRetry,
} from "../src/lib/olderHistoryResilience.ts";
import {
  clearSessionEventsCache,
  consumeOrAwaitPrefetchedOlderPage,
  getCachedOlderSessionPage,
  invalidateCachedSession,
  prefetchAdjacentOlderPage,
} from "../src/lib/sessionEventsCache.ts";

function makeMsg(id: string, pos: string, text: string): ConvEvent {
  return { id, pos, ts: 1_700_000_000_000, kind: "assistant_message", text };
}

test("localSessionFastPath: calls Rust IPC on Tauri local host, normalizes events, and skips RPC fallback", async () => {
  const invoked: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let rpcCalls = 0;

  assert.equal(
    isLocalSessionFastPathEligible({
      deviceId: "dev-local",
      sessionKey: "antigravity:sess-1",
      isTauriEnv: true,
      localHostId: "dev-local",
    }),
    true,
  );
  assert.equal(
    isLocalSessionFastPathEligible({
      deviceId: "dev-remote",
      sessionKey: "antigravity:sess-1",
      isTauriEnv: true,
      localHostId: "dev-local",
    }),
    false,
  );
  assert.equal(
    isLocalSessionFastPathEligible({
      deviceId: "dev-local",
      sessionKey: "antigravity:sess-1",
      isTauriEnv: false,
      localHostId: "dev-local",
    }),
    false,
  );

  const res = await fetchSessionEventsFastPath({
    deviceId: "dev-local",
    agentKey: "dev-local/hc:a1",
    sessionKey: "antigravity:sess-1",
    before: "802081",
    limit: 200,
    isTauriEnv: true,
    localHostId: "dev-local",
    invokeFastPath: async (cmd, args) => {
      invoked.push({ cmd, args });
      return {
        ok: true,
        source: "rust_lru_cache",
        elapsedMs: 1,
        events: [
          { id: "u1", pos: 801000, ts: 1000, kind: "usage", inputTokens: 100 },
          { id: "m1", pos: 801001, ts: 1001, kind: "user_message", text: "你好" },
          { id: "tr1", pos: 801002, ts: 1002, kind: "tool_result", callId: "c1", output: "x".repeat(5000) },
          { id: "m2", pos: 801003, ts: 1003, kind: "assistant_message", text: "已完成" },
        ],
        hasMore: true,
        nextBefore: "800500",
        nextAfter: null,
      };
    },
    rpcFallback: async () => {
      rpcCalls += 1;
      return { sessionKey: "antigravity:sess-1", events: [], more: false };
    },
  });

  assert.equal(rpcCalls, 0, "RPC fallback must not run when Rust fast path succeeds");
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0]?.cmd, LOCAL_FAST_PATH_COMMAND);
  assert.equal(invoked[0]?.args.sessionKey, "antigravity:sess-1");
  assert.equal(invoked[0]?.args.before, "802081");
  assert.equal(invoked[0]?.args.minVisibleTurns, LOCAL_FAST_PATH_DEFAULT_MIN_VISIBLE_TURNS);
  assert.equal(invoked[0]?.args.maxText, LOCAL_FAST_PATH_DEFAULT_MAX_TEXT);

  assert.equal(res.fastPathSource, "rust_lru_cache");
  assert.equal(res.more, true);
  assert.equal(res.nextBefore, "800500");
  assert.equal(res.events.length, 3, "usage ticks must be stripped");
  assert.equal(res.events[0]?.pos, "801001", "numeric pos normalized to string");
  assert.equal((res.events[1] as { output?: string; truncated?: boolean }).output?.length, 4000);
  assert.equal((res.events[1] as { truncated?: boolean }).truncated, true);

  // Direct unit check on synthetic user messages becoming system notes.
  const norm = normalizeLocalFastPathEvents([
    { id: "s1", pos: 10, ts: 100, kind: "user_message", synthetic: true, text: "auto note" },
  ]);
  assert.equal(norm[0]?.kind, "system");
});

test("localSessionFastPath: falls back cleanly to RPC with clientTimeoutMs + minVisibleTurns on non-Tauri, remote, or Rust failure", async () => {
  const rpcLog: Array<{ deviceId: string; params: Record<string, unknown>; timeoutMs?: number }> = [];
  const rpcFallback = async (deviceId: string, params: Record<string, unknown>, timeoutMs?: number) => {
    rpcLog.push({ deviceId, params, timeoutMs });
    return {
      sessionKey: "antigravity:sess-1",
      events: [makeMsg("e1", "100", "from rpc")],
      more: true,
      nextBefore: "50",
    };
  };

  // Case 1: Rust returns `{ ok: false, source: "fallback" }` -> seamless RPC fallback
  const r1 = await fetchSessionEventsFastPath({
    deviceId: "dev-local",
    agentKey: "dev-local/hc:a1",
    sessionKey: "antigravity:sess-1",
    before: "200",
    rpcTimeoutMs: 5_500,
    isTauriEnv: true,
    localHostId: "dev-local",
    invokeFastPath: async () => ({
      ok: false,
      source: "fallback",
      elapsedMs: 2,
      events: [],
      hasMore: false,
      error: "uniflo offline",
    }),
    rpcFallback: rpcFallback as never,
  });
  assert.equal(r1.fastPathSource, "rpc");
  assert.equal(r1.events.length, 1);
  assert.equal(rpcLog[0]?.params.clientTimeoutMs, 5_500);
  assert.equal(rpcLog[0]?.params.minVisibleTurns, LOCAL_FAST_PATH_DEFAULT_MIN_VISIBLE_TURNS);

  // Case 2: Rust invoke throws (e.g. older build without command) -> seamless RPC fallback
  const r2 = await fetchSessionEventsFastPath({
    deviceId: "dev-local",
    agentKey: "dev-local/hc:a1",
    sessionKey: "antigravity:sess-1",
    isTauriEnv: true,
    localHostId: "dev-local",
    invokeFastPath: async () => {
      throw new Error("command local_session_events_page not found");
    },
    rpcFallback: rpcFallback as never,
  });
  assert.equal(r2.fastPathSource, "rpc");

  // Case 3: Remote host or Web/H5 skips invoke completely
  let invokeCalled = false;
  const r3 = await fetchSessionEventsFastPath({
    deviceId: "dev-remote",
    agentKey: "dev-remote/hc:a1",
    sessionKey: "antigravity:sess-1",
    isTauriEnv: true,
    localHostId: "dev-local",
    invokeFastPath: async () => {
      invokeCalled = true;
      throw new Error("should not be called");
    },
    rpcFallback: rpcFallback as never,
  });
  assert.equal(invokeCalled, false);
  assert.equal(r3.fastPathSource, "rpc");
  assert.equal(rpcLog.length, 3);
});

test("olderHistoryResilience: local direct disables 300->120->60 step-down splitting and forwards clientTimeoutMs", async () => {
  const localAttempts: Array<{ limit: number; timeoutMs?: number }> = [];
  const localRes = await fetchOlderHistoryPageWithRetry({
    isAutoFill: true,
    isLocalDirect: true,
    isStale: () => false,
    backoffMs: [0],
    sleep: async () => {},
    fetchPage: async (limit, attempt, clientTimeoutMs) => {
      localAttempts.push({ limit, timeoutMs: clientTimeoutMs });
      if (attempt === 0) throw new Error("request timed out");
      return { ok: true };
    },
  });
  assert.equal(localRes.stale, false);
  assert.deepEqual(
    localAttempts.map((a) => a.limit),
    [...OLDER_HISTORY_LOCAL_DIRECT_LIMITS],
    "local direct must keep fixed page size instead of 300->120->60 step-down",
  );
  assert.equal(localAttempts[0]?.timeoutMs, OLDER_HISTORY_LOCAL_DIRECT_TIMEOUT_MS);

  // Remote keeps the existing 300->120->60 ladder unchanged.
  const remoteLimits: number[] = [];
  const remoteRes = await fetchOlderHistoryPageWithRetry({
    isAutoFill: true,
    isLocalDirect: false,
    isStale: () => false,
    backoffMs: [0, 0],
    sleep: async () => {},
    fetchPage: async (limit, attempt) => {
      remoteLimits.push(limit);
      if (attempt < 2) throw new Error("request timed out");
      return { ok: true };
    },
  });
  assert.equal(remoteRes.stale, false);
  assert.deepEqual(remoteLimits, [...OLDER_HISTORY_AUTOFILL_LIMITS]);
});

test("sessionEventsCache: adjacent older-page single-flight prefetch yields 0ms hit and respects invalidation", async () => {
  clearSessionEventsCache();
  let fetchCount = 0;
  let releaseFetch!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });

  const fetcher = async () => {
    fetchCount += 1;
    await gate;
    return {
      sessionKey: "antigravity:sess-pf",
      events: [makeMsg("old-1", "400", "较早对话 1"), makeMsg("old-2", "450", "较早对话 2")],
      more: true,
      nextBefore: "350",
    };
  };

  // Fire 5 concurrent adjacent prefetches for the exact same cursor -> single-flight dedupes to 1 fetch!
  const p1 = prefetchAdjacentOlderPage("antigravity:sess-pf", "500", fetcher);
  const p2 = prefetchAdjacentOlderPage("antigravity:sess-pf", "500", fetcher);
  const p3 = prefetchAdjacentOlderPage("antigravity:sess-pf", "500", fetcher);
  const p4 = prefetchAdjacentOlderPage("antigravity:sess-pf", "500", fetcher);
  const p5 = prefetchAdjacentOlderPage("antigravity:sess-pf", "500", fetcher);

  // Foreground scroll arriving while prefetch is in-flight shares the exact same promise (0 duplicate RPCs!).
  const foregroundWait = consumeOrAwaitPrefetchedOlderPage("antigravity:sess-pf", "500");
  releaseFetch();
  const [r1, r2, r3, r4, r5, fg] = await Promise.all([p1, p2, p3, p4, p5, foregroundWait]);
  assert.equal(fetchCount, 1);
  assert.equal(r1?.events.length, 2);
  assert.equal(r5?.nextBefore, "350");
  assert.equal(fg?.events[0]?.id, "old-1");
  assert.equal(r2?.beforeCursor, "500");
  assert.equal(r3?.beforeCursor, "500");
  assert.equal(r4?.beforeCursor, "500");

  // Subsequent read hits synchronously from memory in 0ms!
  const syncHit = getCachedOlderSessionPage("antigravity:sess-pf", "500");
  assert.ok(syncHit);
  assert.equal(syncHit.nextBefore, "350");

  // Invalidation clears older pages for that session.
  invalidateCachedSession("dev-local/hc:a1", "antigravity:sess-pf");
  assert.equal(getCachedOlderSessionPage("antigravity:sess-pf", "500"), null);
  clearSessionEventsCache();
});
