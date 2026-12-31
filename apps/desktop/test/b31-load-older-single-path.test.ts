/**
 * Permanent deterministic regression tests for v0.3.46-beta.31 unified `session.events` routing:
 * - `routeSessionEventsRpc` (below `rpcCall`) uses Tauri Rust fast path when local + Tauri is eligible
 * - Transparently falls back to base RPC when non-Tauri, remote host, sub/delta query, or Rust returns `ok:false` / throws
 * - Reuses immutable older-page cache and in-flight adjacent prefetch in 0ms without duplicate RPCs
 * - Applies local-direct fixed `[200, 200]` vs remote `300 -> 120 -> 60` transient retry on older pages
 * - Invalidates cached older pages on 404/410/`not_found` errors
 * - Preserves non-older-page remote RPC params, timeout, and extra response metadata verbatim
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConvEvent, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { routeSessionEventsRpc } from "../src/lib/sessionEventsRouter.ts";
import {
  clearSessionEventsCache,
  getCachedOlderSessionPage,
  getKnownAgentSessionKey,
  prefetchAdjacentOlderPage,
} from "../src/lib/sessionEventsCache.ts";

function makeMsg(id: string, pos: string, text: string): ConvEvent {
  return { id, pos, ts: 1_770_000_000_000, kind: "assistant_message", text };
}

test("sessionEventsRouter: local Tauri eligible request uses Rust fast path, skips base RPC, and prefetches next page", async () => {
  clearSessionEventsCache();
  const invoked: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let baseRpcCalls = 0;

  const res = await routeSessionEventsRpc({
    deviceId: "dev-local",
    params: { agent: "dev-local/hc:a1", before: "500", limit: 200 },
    timeoutMs: 15_000,
    isTauriEnv: true,
    localHostId: "dev-local",
    resolveSessionKey: () => "antigravity:sess-fast",
    invokeFastPath: async (cmd, args) => {
      invoked.push({ cmd, args });
      if (args.before === "500") {
        return {
          ok: true,
          source: "rust_lru_cache",
          elapsedMs: 1,
          events: [{ id: "m1", pos: 450, ts: 1001, kind: "assistant_message", text: "page 1" }],
          hasMore: true,
          nextBefore: "400",
        };
      }
      return {
        ok: true,
        source: "rust_prefetch_hit",
        elapsedMs: 1,
        events: [{ id: "m0", pos: 350, ts: 1000, kind: "assistant_message", text: "prefetched page 2" }],
        hasMore: false,
        nextBefore: null,
      };
    },
    callBaseRpc: async () => {
      baseRpcCalls += 1;
      return { sessionKey: "antigravity:sess-fast", events: [], more: false };
    },
  });

  assert.equal(baseRpcCalls, 0, "base RPC must not run when Rust fast path succeeds");
  assert.equal(res.sessionKey, "antigravity:sess-fast");
  assert.equal(res.events.length, 1);
  assert.equal(res.events[0]?.id, "m1");
  assert.equal(res.nextBefore, "400");
  assert.equal(getKnownAgentSessionKey("dev-local/hc:a1"), "antigravity:sess-fast");

  // Wait for background single-flight prefetch of cursor "400" to settle, then request "400":
  // must return from memory cache with 0 additional Rust invokes and 0 base RPC calls!
  const beforeCount = invoked.length;
  const page2 = await routeSessionEventsRpc({
    deviceId: "dev-local",
    params: { agent: "dev-local/hc:a1", before: "400", limit: 200 },
    timeoutMs: 15_000,
    isTauriEnv: true,
    localHostId: "dev-local",
    invokeFastPath: async () => {
      throw new Error("cached/prefetched page must NOT invoke fast path again");
    },
    callBaseRpc: async () => {
      baseRpcCalls += 1;
      throw new Error("cached/prefetched page must NOT invoke base RPC");
    },
  });
  assert.equal(page2.events[0]?.id, "m0");
  assert.equal(baseRpcCalls, 0);
  assert.ok(beforeCount >= 1);
  clearSessionEventsCache();
});

test("sessionEventsRouter: falls back transparently to base RPC when non-Tauri, remote, or Rust returns ok:false / throws", async () => {
  clearSessionEventsCache();
  const baseCalls: Array<{ params: RpcParams<"session.events">; timeoutMs: number }> = [];
  const callBaseRpc = async (params: RpcParams<"session.events">, timeoutMs: number): Promise<RpcResult<"session.events">> => {
    baseCalls.push({ params, timeoutMs });
    return {
      sessionKey: "antigravity:sess-fb",
      events: [makeMsg("fb-1", "100", "from rpc")],
      more: false,
      nextBefore: null,
    };
  };

  // Case 1: Rust returns { ok: false } -> seamless fallback
  const r1 = await routeSessionEventsRpc({
    deviceId: "dev-local",
    params: { agent: "dev-local/hc:a1", before: "200", limit: 200 },
    timeoutMs: 15_000,
    isTauriEnv: true,
    localHostId: "dev-local",
    resolveSessionKey: () => "antigravity:sess-fb",
    enablePrefetch: false,
    invokeFastPath: async () => ({ ok: false, source: "fallback", elapsedMs: 1, events: [], hasMore: false }),
    callBaseRpc,
  });
  assert.equal(r1.events[0]?.id, "fb-1");

  // Case 2: Rust throws -> seamless fallback
  clearSessionEventsCache();
  const r2 = await routeSessionEventsRpc({
    deviceId: "dev-local",
    params: { agent: "dev-local/hc:a1", before: "210", limit: 200 },
    timeoutMs: 15_000,
    isTauriEnv: true,
    localHostId: "dev-local",
    resolveSessionKey: () => "antigravity:sess-fb",
    enablePrefetch: false,
    invokeFastPath: async () => {
      throw new Error("ipc unavailable");
    },
    callBaseRpc,
  });
  assert.equal(r2.events[0]?.id, "fb-1");

  // Case 3: Remote host / non-Tauri skips Rust invoke completely and preserves exact params + timeoutMs + extra fields
  let invokeRan = false;
  const r3 = (await routeSessionEventsRpc({
    deviceId: "dev-remote",
    params: { agent: "dev-remote/hc:a1" },
    timeoutMs: 20_000,
    isTauriEnv: false,
    localHostId: "dev-local",
    enablePrefetch: false,
    invokeFastPath: async () => {
      invokeRan = true;
      throw new Error("must not invoke Rust on non-Tauri / remote");
    },
    callBaseRpc: async (p, t) => {
      baseCalls.push({ params: p, timeoutMs: t });
      return { sessionKey: null, events: [], more: false, via: "relay" } as unknown as RpcResult<"session.events">;
    },
  })) as RpcResult<"session.events"> & { via?: string };
  assert.equal(invokeRan, false);
  assert.equal(r3.via, "relay");
  assert.equal(baseCalls.at(-1)?.timeoutMs, 20_000);
  assert.deepEqual(baseCalls.at(-1)?.params, { agent: "dev-remote/hc:a1" });
  clearSessionEventsCache();
});

test("sessionEventsRouter: coalesces in-flight prefetch, retries transient remote older-page timeouts, and invalidates on 404", async () => {
  clearSessionEventsCache();
  let fetchCount = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });

  // Seed in-flight prefetch for cursor "900"
  const pf = prefetchAdjacentOlderPage("sess-pf", "900", async () => {
    fetchCount += 1;
    await gate;
    return {
      sessionKey: "sess-pf",
      events: [makeMsg("pf-1", "850", "coalesced")],
      more: false,
      nextBefore: null,
    };
  });

  let rpcCalls = 0;
  const routedP = routeSessionEventsRpc({
    deviceId: "dev-remote",
    params: { agent: "dev-remote/hc:a1", before: "900", limit: 200 },
    timeoutMs: 15_000,
    isTauriEnv: false,
    localHostId: "dev-local",
    resolveSessionKey: () => "sess-pf",
    enablePrefetch: false,
    callBaseRpc: async () => {
      rpcCalls += 1;
      return { sessionKey: "sess-pf", events: [], more: false };
    },
  });
  release();
  await pf;
  const routed = await routedP;
  assert.equal(fetchCount, 1);
  assert.equal(rpcCalls, 0, "in-flight prefetch hit must prevent duplicate base RPC");
  assert.equal(routed.events[0]?.id, "pf-1");
  assert.ok(getCachedOlderSessionPage("sess-pf", "900"));

  // Transient remote auto-fill retry steps down 300 -> 120 -> 60
  const retryLimits: Array<number | undefined> = [];
  const recovered = await routeSessionEventsRpc({
    deviceId: "dev-remote",
    params: { agent: "dev-remote/hc:a1", before: "700", limit: 300 },
    timeoutMs: 15_000,
    isTauriEnv: false,
    localHostId: "dev-local",
    resolveSessionKey: () => "sess-pf",
    enablePrefetch: false,
    sleep: async () => {},
    callBaseRpc: async (p) => {
      retryLimits.push(p.limit);
      if (retryLimits.length < 3) throw new Error("request timed out");
      return { sessionKey: "sess-pf", events: [makeMsg("rec-1", "650", "recovered")], more: false };
    },
  });
  assert.deepEqual(retryLimits, [300, 120, 60]);
  assert.equal(recovered.events[0]?.id, "rec-1");

  // 404 gone error invalidates cached older pages for that session
  await assert.rejects(
    routeSessionEventsRpc({
      deviceId: "dev-remote",
      params: { agent: "dev-remote/hc:a1", before: "600", limit: 200 },
      timeoutMs: 15_000,
      isTauriEnv: false,
      localHostId: "dev-local",
      resolveSessionKey: () => "sess-pf",
      enablePrefetch: false,
      sleep: async () => {},
      callBaseRpc: async () => {
        const err = new Error("HTTP 404 Not Found") as Error & { code?: string };
        err.code = "not_found";
        throw err;
      },
    }),
    /404/,
  );
  assert.equal(getCachedOlderSessionPage("sess-pf", "900"), null, "404 must invalidate cached older pages");
  clearSessionEventsCache();
});
