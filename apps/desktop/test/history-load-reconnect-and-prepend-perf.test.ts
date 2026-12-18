import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import {
  foldConvEvents,
  foldConvEventsIncremental,
  mergeConvEvents,
  type IncrementalFoldCache,
} from "../src/lib/chatFold.ts";
import {
  shouldDeferLocalLongRpcEvictionToPing,
  shouldSkipWsStallPenaltyForLongRpc,
  WS_BIDIRECTIONAL_STALE_MS,
  WS_LONG_RPC_HEALTHY_BUFFER_BYTES,
} from "../src/lib/direct.ts";
import { createReadCoalescer } from "../src/lib/rpcCoalesce.ts";

/**
 * Permanent regression, PBT & stress suite for Bug #12 (Desktop scroll-up reconnects & freezes):
 * - Root cause C (`02ba0bdb`): `shouldSkipWsStallPenaltyForLongRpc` still allowed `session.events`
 *   timeouts to evict healthy `127.0.0.1` loopback when a single ping was in-flight (`missedPongs >= 1`)
 *   or `lastBidirectionalRxAt` crossed `WS_BIDIRECTIONAL_STALE_MS`, plus uncoalesced duplicate
 *   `session.events({ before })` requests.
 * - Root cause D: `mergeConvEvents` ran O(N log N) Map+sort on every 200-event upward page prepend,
 *   and `foldConvEventsIncremental` busted at `k = 0` on every prepend, re-folding all N events and
 *   destroying React.memo row references across thousands of loaded messages.
 */

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

function makeTurnEvents(turn: number, session = "s-big", opts?: { reuseCallId?: boolean; withTools?: boolean }): ConvEvent[] {
  const baseTs = 1_700_000_000_000 + turn * 10_000;
  const basePos = turn * 10;
  const out: ConvEvent[] = [
    {
      id: `u-${turn}`,
      session,
      kind: "user_message",
      text: `user message turn ${turn}`,
      ts: baseTs,
      pos: String(basePos),
    },
  ];
  if (opts?.withTools) {
    const callId = opts.reuseCallId ? "call_0" : `call-${turn}`;
    out.push(
      {
        id: `tc-${turn}`,
        session,
        kind: "tool_call",
        call_id: callId,
        name: "Read",
        input: { path: `src/file-${turn}.ts` },
        ts: baseTs + 100,
        pos: String(basePos + 1),
      },
      {
        id: `tr-${turn}`,
        session,
        kind: "tool_result",
        call_id: callId,
        name: "Read",
        output: `ok ${turn}`,
        is_error: false,
        ts: baseTs + 200,
        pos: String(basePos + 2),
      },
    );
  }
  out.push(
    {
      id: `a-${turn}`,
      session,
      kind: "assistant_message",
      text: `assistant reply turn ${turn}`,
      ts: baseTs + 300,
      pos: String(basePos + 3),
    },
    {
      id: `te-${turn}`,
      session,
      kind: "turn_end",
      reason: "stop",
      ts: baseTs + 400,
      pos: String(basePos + 4),
    },
  );
  return out;
}

function referenceMerge(prev: ConvEvent[], add: ConvEvent[]): ConvEvent[] {
  const byId = new Map<string, ConvEvent>();
  for (const e of prev) byId.set(e.id, e);
  for (const e of add) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => {
    const pa = Number(a.pos ?? 0);
    const pb = Number(b.pos ?? 0);
    if (pa !== pb) return pa - pb;
    if (a.ts !== b.ts) return a.ts - b.ts;
    return a.id.localeCompare(b.id);
  });
}

test("Bug #12c: local 127.0.0.1 loopback defers slow long-RPC eviction to the ping/pong watchdog", () => {
  const now = 100_000;
  // Preserve existing contract: shouldSkipWsStallPenaltyForLongRpc stays strict on missedPongs/staleness.
  assert.equal(
    shouldSkipWsStallPenaltyForLongRpc({
      transportKind: "ws",
      linkKind: "local",
      method: "session.events",
      wsOpen: true,
      missedPongs: 1,
      bufferedBytes: 0,
      startedAt: now - 15_000,
      firedAt: now,
      lastBidirectionalRxAt: now - (WS_BIDIRECTIONAL_STALE_MS + 5_000),
      lastRealBidirectionalRxAt: now - (WS_BIDIRECTIONAL_STALE_MS + 5_000),
      lastPongAt: now - (WS_BIDIRECTIONAL_STALE_MS + 5_000),
    }),
    false,
  );

  // Local loopback with open socket + low buffer defers slow long-RPC eviction to the ping/pong watchdog.
  assert.equal(
    shouldDeferLocalLongRpcEvictionToPing({
      transportKind: "ws",
      linkKind: "local",
      method: "session.events",
      wsOpen: true,
      missedPongs: 1,
      bufferedBytes: 0,
    }),
    true,
    "open 127.0.0.1 loopback must defer dead-socket teardown to the ping/pong watchdog",
  );

  // Once the ping/pong watchdog hits MISSED_PONG_LIMIT (2), stop deferring.
  assert.equal(
    shouldDeferLocalLongRpcEvictionToPing({
      transportKind: "ws",
      linkKind: "local",
      method: "session.events",
      wsOpen: true,
      missedPongs: 2,
      bufferedBytes: 0,
    }),
    false,
  );

  // Interactive fast input on local loopback, congested sockets, closed sockets, and non-local links still evict.
  assert.equal(
    shouldDeferLocalLongRpcEvictionToPing({
      transportKind: "ws",
      linkKind: "local",
      method: "terminal.input",
      wsOpen: true,
      missedPongs: 0,
      bufferedBytes: 0,
    }),
    false,
  );
  assert.equal(
    shouldDeferLocalLongRpcEvictionToPing({
      transportKind: "ws",
      linkKind: "local",
      method: "session.events",
      wsOpen: true,
      missedPongs: 0,
      bufferedBytes: WS_LONG_RPC_HEALTHY_BUFFER_BYTES + 1,
    }),
    false,
  );
  assert.equal(
    shouldDeferLocalLongRpcEvictionToPing({
      transportKind: "ws",
      linkKind: "lan",
      method: "session.events",
      wsOpen: true,
      missedPongs: 1,
      bufferedBytes: 0,
    }),
    false,
  );
});

test("Bug #12c: readCoalescer deduplicates immutable `before` history pages but never live tail reads", async () => {
  let now = 1_000;
  const coalescer = createReadCoalescer(() => now);
  let beforeCalls = 0;
  let liveCalls = 0;
  let releaseBefore!: () => void;
  const beforeGate = new Promise<void>((r) => {
    releaseBefore = r;
  });

  const p1 = coalescer.run("host-1", "session.events", { agent: "a1", before: "500", limit: 200 }, async () => {
    beforeCalls += 1;
    await beforeGate;
    return { ok: 1 };
  });
  const p2 = coalescer.run("host-1", "session.events", { agent: "a1", limit: 200, before: "500" }, async () => {
    beforeCalls += 1;
    return { ok: 2 };
  });
  releaseBefore();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(beforeCalls, 1, "identical paginated `before` requests must share one wire call");
  assert.deepEqual(r1, r2);

  // Live tail reads (`!before`) must NEVER coalesce.
  await Promise.all([
    coalescer.run("host-1", "session.events", { agent: "a1", limit: 80 }, async () => {
      liveCalls += 1;
      await Promise.resolve();
      return { tail: 1 };
    }),
    coalescer.run("host-1", "session.events", { agent: "a1", limit: 80 }, async () => {
      liveCalls += 1;
      return { tail: 2 };
    }),
  ]);
  assert.equal(liveCalls, 2, "live tail session.events without `before` must never coalesce");
});

test("Bug #12d PBT: mergeConvEvents prepend fast-path & foldConvEventsIncremental reuse suffix rows identically", () => {
  const rng = makeRng(0x12b06f12);
  const modes = ["standard", "compact", "expanded"] as const;

  for (let trial = 0; trial < 120; trial += 1) {
    const mode = modes[trial % modes.length]!;
    const reuseCallId = rng() > 0.5;
    const totalTurns = 20 + Math.floor(rng() * 40);
    const allTurns: ConvEvent[][] = [];
    for (let t = 0; t < totalTurns; t += 1) {
      allTurns.push(makeTurnEvents(t + 1, `s-${trial}`, { reuseCallId, withTools: rng() > 0.35 }));
    }
    const splitTurn = 5 + Math.floor(rng() * (totalTurns - 10));
    const tail = allTurns.slice(splitTurn).flat();
    const head = allTurns.slice(0, splitTurn).flat();

    // Seed incremental fold cache with tail.
    let events = tail;
    const seed = foldConvEventsIncremental(null, events, mode);
    let cache: IncrementalFoldCache | null = seed.cache;
    const oldRowsById = new Map(seed.rows.map((r) => [r.id, r]));

    // Prepend older head page (exact same path used by upward scrolling).
    const merged = mergeConvEvents(events, head, { maxEvents: Math.max(4000, events.length + head.length) });
    assert.deepEqual(merged, referenceMerge(events, head), `trial=${trial}: mergeConvEvents prepend mismatch`);
    for (let i = 0; i < tail.length; i += 1) {
      assert.equal(merged[head.length + i], tail[i], `trial=${trial}: tail element reference must stay ===`);
    }

    events = merged;
    const res = foldConvEventsIncremental(cache, events, mode);
    cache = res.cache;
    const full = foldConvEvents(events, mode);
    assert.deepEqual(res.rows, full, `trial=${trial} (${mode}): incremental prepend fold diverged from full fold`);

    let reusedExact = 0;
    for (const r of res.rows) {
      if (oldRowsById.get(r.id) === r) reusedExact += 1;
    }
    assert.ok(reusedExact > 0, `trial=${trial} (${mode}): expected suffix row reference reuse after prepend`);
  }
});

test("Bug #12d stress: 50 consecutive upward page prepends (10,000 events) stay fast with high row reuse", () => {
  const PAGE_TURNS = 40;
  const PAGES = 50;
  const totalTurns = PAGE_TURNS * PAGES;

  let curTurnEnd = totalTurns;
  let events: ConvEvent[] = [];
  for (let t = curTurnEnd - PAGE_TURNS + 1; t <= curTurnEnd; t += 1) {
    events.push(...makeTurnEvents(t, "s-stress", { reuseCallId: true, withTools: true }));
  }
  curTurnEnd -= PAGE_TURNS;

  let foldRes = foldConvEventsIncremental(null, events, "standard");
  const t0 = performance.now();
  let reusedPages = 0;
  for (let p = 1; p < PAGES; p += 1) {
    const older: ConvEvent[] = [];
    for (let t = curTurnEnd - PAGE_TURNS + 1; t <= curTurnEnd; t += 1) {
      older.push(...makeTurnEvents(t, "s-stress", { reuseCallId: true, withTools: true }));
    }
    curTurnEnd -= PAGE_TURNS;
    const prevRowsTailId = foldRes.rows[foldRes.rows.length - 1]!.id;
    const prevRowsTailRef = foldRes.rows[foldRes.rows.length - 1]!;
    events = mergeConvEvents(events, older, { maxEvents: Math.max(4000, events.length + older.length) });
    foldRes = foldConvEventsIncremental(foldRes.cache, events, "standard");
    if (foldRes.rows[foldRes.rows.length - 1]!.id === prevRowsTailId && foldRes.rows[foldRes.rows.length - 1] === prevRowsTailRef) {
      reusedPages += 1;
    }
  }
  const elapsedMs = performance.now() - t0;
  assert.equal(events.length, totalTurns * 5);
  assert.equal(reusedPages, PAGES - 1, `expected all ${PAGES - 1} prepends to preserve existing tail row refs`);
  assert.ok(elapsedMs < 2_500, `50 prepends up to 10,000 events took too long: ${elapsedMs.toFixed(1)}ms`);
});
