import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, AssistantMemoryNode, HostUsageResult, UnifiedMemoryItem } from "@herdr-pocket/protocol";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

installMobileTsxHooks({
  namespace: "hp-mobile-b33-ios-fixes",
  stubs: {},
});

const {
  markMobileAgentSeenOptimistic,
  reconcileAgentWithInFlightSeen,
  resetInFlightMobileSeenForTest,
  revertOptimisticMobileAgentSeen,
} = await import("../src/lib/agentSeenOptimistic.ts");
const { resolveMobileAgentStatusKey } = await import("../src/lib/mobileUiHelpers.ts");
const {
  buildClassicAgentStatusSections,
  isAgentCompleted,
  partitionSessionsTriageCore,
} = await import("../src/lib/mobileProjectLocator.ts");
const { agentTitle } = await import("../src/lib/format.ts");
const { DirectLink, MOBILE_WEBRTC_LONG_SERVER_METHODS } = await import("../src/lib/direct.ts");
const {
  shouldDeferMobileLongRpcEviction,
  startMobilePortalFastHydration,
} = await import("../src/lib/mobilePortalFastStart.ts");
const {
  MOBILE_COALESCED_READ_METHODS,
  createMobileReadCoalescer,
} = await import("../src/lib/netResilience.ts");
const { augmentMobilePortalStreamParams } = await import("../src/lib/mobileRelayBinaryPortal.ts");
const {
  MOBILE_RECONNECT_INVALIDATE_QUERY_KEYS,
  createMobileReconnectSyncController,
  runMobileSocketFullSync,
} = await import("../src/lib/mobileReconnectSync.ts");
const { createMobileUnifiedMemoryClient } = await import("../src/lib/mobileUnifiedMemories.ts");
const {
  aggregateMobileMultiHostUsageCache,
  formatMobileCacheUsd,
  formatMobileCompactTokens,
  resolveMobileProviderHeaderBadges,
} = await import("../src/lib/mobileQuotaCacheBreakdown.ts");
const {
  MOBILE_SERVER_PROFILES_STORAGE_KEY,
  createMobileServerProfilesManager,
} = await import("../src/lib/mobileServerProfiles.ts");

function makeAgent(overrides: Partial<Agent> & { lastTurnDone?: boolean } = {}): Agent & { lastTurnDone?: boolean } {
  return {
    key: "host-a/hc:1",
    deviceId: "host-a",
    localId: "1",
    source: "hc",
    harness: "codex",
    isShell: false,
    status: "done",
    turn: 5,
    title: "修复 iOS 实机问题",
    where: "demo / 1",
    cwd: "/workspace/demo",
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("B33 iOS Live-Log Fixes: Done-to-Idle Optimistic Seen & Status Alignment", () => {
  test("1. viewed idle+lastTurnDone never maps back to done; opening done agent flips to idle in 0ms with turn-guarded rollback", async () => {
    resetInFlightMobileSeenForTest();
    const unreadDone = makeAgent({ key: "host-a/hc:1", status: "done", turn: 5 });
    const viewedIdleWithLastTurnDone = makeAgent({
      key: "host-a/hc:2",
      status: "idle",
      lastTurnDone: true,
      turn: 5,
      preview: "上次结果",
    });

    // Status helpers align 100% with Desktop ShellSidebar: only unread `status === "done"` is "done".
    assert.equal(resolveMobileAgentStatusKey(unreadDone, true), "done");
    assert.equal(resolveMobileAgentStatusKey(viewedIdleWithLastTurnDone, true), "idle");
    assert.equal(isAgentCompleted(unreadDone, true), true);
    assert.equal(isAgentCompleted(viewedIdleWithLastTurnDone, true), false);

    const triaged = partitionSessionsTriageCore([unreadDone, viewedIdleWithLastTurnDone], () => true);
    assert.deepEqual(triaged.done.map((a) => a.key), ["host-a/hc:1"]);
    assert.deepEqual(triaged.rest.map((a) => a.key), ["host-a/hc:2"]);

    const classic = buildClassicAgentStatusSections({
      agents: [unreadDone, viewedIdleWithLastTurnDone],
      totalInScope: 2,
      activeCount: 0,
      canFold: false,
      isOnline: () => true,
      isFolded: () => false,
    });
    assert.deepEqual(classic.find((s) => s.key === "done")?.data.map((a) => a.key), ["host-a/hc:1"]);
    assert.deepEqual(classic.find((s) => s.key === "idle")?.data.map((a) => a.key), ["host-a/hc:2"]);
    assert.equal(agentTitle(viewedIdleWithLastTurnDone), "修复 iOS 实机问题");

    // Optimistic store flip on open + mid-flight heartbeat guard + success commit
    let state: { agents: Record<string, Agent[]> } = { agents: { "host-a": [unreadDone] } };
    const store = {
      getState: () => state,
      setState: (u: typeof state | ((p: typeof state) => typeof state | Record<string, never>)) => {
        const next = typeof u === "function" ? u(state) : u;
        if ("agents" in next && next.agents) state = { agents: next.agents };
      },
    };
    const seenSent = new Set<string>();
    let resolveRpc!: () => void;
    const rpcPromise = markMobileAgentSeenOptimistic({
      store,
      deviceId: "host-a",
      agentKey: unreadDone.key,
      turn: 5,
      seenSent,
      sendSeen: () => new Promise<void>((r) => { resolveRpc = r; }),
    });

    // 0ms optimistic flip!
    assert.equal(state.agents["host-a"]![0]!.status, "idle");
    // Stale mid-flight heartbeat for same turn must stay "idle", whereas newer turn 6 surfaces "done".
    assert.equal(reconcileAgentWithInFlightSeen(makeAgent({ key: "host-a/hc:1", status: "done", turn: 5 })).status, "idle");
    assert.equal(reconcileAgentWithInFlightSeen(makeAgent({ key: "host-a/hc:1", status: "done", turn: 6 })).status, "done");

    resolveRpc();
    assert.equal(await rpcPromise, true);
    assert.equal(state.agents["host-a"]![0]!.status, "idle");

    // Failure rollback restores "done" and clears dedupe so retry works.
    state = { agents: { "host-a": [makeAgent({ key: "host-a/hc:fail", status: "done", turn: 2 })] } };
    const failedOk = await markMobileAgentSeenOptimistic({
      store,
      deviceId: "host-a",
      agentKey: "host-a/hc:fail",
      turn: 2,
      seenSent,
      sendSeen: () => Promise.reject(new Error("timeout")),
    });
    assert.equal(failedOk, false);
    assert.equal(state.agents["host-a"]![0]!.status, "done");
    assert.equal(seenSent.has("host-a/hc:fail:2"), false);

    // Turn guard: if turn advanced or agent became "working" before RPC rejected, rollback MUST NOT clobber it.
    state = { agents: { "host-a": [makeAgent({ key: "host-a/hc:guard", status: "done", turn: 3 })] } };
    let rejectRpc!: (e: Error) => void;
    const guardedPromise = markMobileAgentSeenOptimistic({
      store,
      deviceId: "host-a",
      agentKey: "host-a/hc:guard",
      turn: 3,
      seenSent,
      sendSeen: () => new Promise<void>((_r, rej) => { rejectRpc = rej; }),
    });
    assert.equal(state.agents["host-a"]![0]!.status, "idle");
    state = { agents: { "host-a": [makeAgent({ key: "host-a/hc:guard", status: "working", turn: 4 })] } };
    rejectRpc(new Error("offline"));
    await guardedPromise;
    assert.equal(state.agents["host-a"]![0]!.status, "working");
    assert.equal(revertOptimisticMobileAgentSeen(store, "host-a", "host-a/hc:guard", 3), false);
    resetInFlightMobileSeenForTest();
  });
});

describe("B33 iOS Live-Log Fixes: WebRTC Resilience for Slow accounts.list & Portal First-Frame Recovery", () => {
  test("2. slow accounts.list never degrades or evicts healthy WebRTC P2P and is single-flight coalesced", async () => {
    assert.equal(MOBILE_WEBRTC_LONG_SERVER_METHODS.has("accounts.list"), true);
    assert.equal(MOBILE_COALESCED_READ_METHODS.has("accounts.list"), true);

    // Single-flight dedup prevents double-hitting hostd on concurrent accounts.list calls
    const coalescer = createMobileReadCoalescer();
    let executions = 0;
    let releaseExec!: (v: { accounts: string[] }) => void;
    const sharedExec = () => {
      executions += 1;
      return new Promise<{ accounts: string[] }>((resolve) => {
        releaseExec = resolve;
      });
    };
    const p1 = coalescer.run("host-a", "accounts.list", {}, sharedExec);
    const p2 = coalescer.run("host-a", "accounts.list", {}, sharedExec);
    const p3 = coalescer.run("host-a", "accounts.list", {}, sharedExec);
    assert.equal(executions, 1);
    releaseExec({ accounts: ["a1"] });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.deepEqual(r1, { accounts: ["a1"] });
    assert.equal(r1, r2);
    assert.equal(r2, r3);

    // Pure guard behavior
    assert.equal(
      shouldDeferMobileLongRpcEviction({
        kind: "webrtc-p2p",
        method: "accounts.list",
        wsOpen: true,
        missedPongs: 0,
        missedPongLimit: 2,
        staleBidirectional: false,
        isLongServerMethod: true,
        burstProbeFailed: false,
        udpLossRate: 0,
      }),
      true,
    );
    assert.equal(
      shouldDeferMobileLongRpcEviction({
        kind: "webrtc-p2p",
        method: "accounts.list",
        wsOpen: true,
        missedPongs: 0,
        missedPongLimit: 2,
        staleBidirectional: false,
        isLongServerMethod: true,
        burstProbeFailed: false,
        udpLossRate: 0.08,
      }),
      false,
    );

    // Real DirectLink.fromRtc: slow accounts.list timeout must NOT call onDegraded or evict healthy WebRTC P2P!
    /** Simulated loopback ping RTT (ms) so measureRtt observes a positive >= 1ms round-trip. */
    const SIMULATED_LOOPBACK_RTT_MS = 5;
    const sentFrames: string[] = [];
    let rtcOpen = true;
    const fakeRtc = {
      get open() { return rtcOpen; },
      onFrame: undefined as ((f: unknown) => void) | undefined,
      onClose: undefined as (() => void) | undefined,
      send(json: string) {
        sentFrames.push(json);
        const parsed = JSON.parse(json) as { type?: string; t?: number };
        if (parsed.type === "ping") {
          setTimeout(() => fakeRtc.onFrame?.({ type: "pong", t: parsed.t }), SIMULATED_LOOPBACK_RTT_MS);
        }
        return "sent" as const;
      },
      close() {
        rtcOpen = false;
        fakeRtc.onClose?.();
      },
      sampleIceStats: async () => null,
    };

    const degradedReasons: string[] = [];
    let closedCount = 0;
    const link = DirectLink.fromRtc("host-a", fakeRtc as never, {
      onStream: () => {},
      onClose: () => { closedCount += 1; },
      onDegraded: (_l, reason) => { degradedReasons.push(reason); },
      getRelayRttMs: () => 40,
    });

    try {
      // Establish clean 40ms-class bidirectional ping before slow accounts.list
      const rtt = await link.measureRtt(300);
      assert.ok(rtt !== null && rtt >= 1);

      // Simulate slow accounts.list timing out twice on healthy WebRTC -> zero degradation, zero eviction!
      await assert.rejects(() => link.call("accounts.list", {}, 25), /没有及时回应/);
      await assert.rejects(() => link.call("accounts.list", {}, 25), /没有及时回应/);
      assert.deepEqual(degradedReasons, []);
      assert.equal(link.open, true);
      assert.equal(link.wasEvictedForStall, false);
      assert.equal(link.isDegradedForInteractive(40), false);
      assert.equal(closedCount, 0);

      // Contrast: a real non-long control RPC timeout (`host.info`) still reports degradation cleanly.
      await assert.rejects(() => link.call("host.info", {}, 25), /没有及时回应/);
      assert.deepEqual(degradedReasons, ["rpc-timeout-host.info"]);
    } finally {
      link.close();
    }
  });

  test("3. portal fast hydration forces keyframe & Relay fallback before 4s freeze and strips invalid relayBinary flags", async () => {
    // Augment params: clear stale binary flags on legacy Relay, preserve on binary Relay, inject keyframe on rehome
    assert.deepEqual(
      augmentMobilePortalStreamParams({ portalId: "p1", binaryFrames: true, relayBinary: true }, undefined, false, true),
      { portalId: "p1", binaryFrames: false, relayBinary: false, keyframe: true, transport: "relay" },
    );
    assert.deepEqual(
      augmentMobilePortalStreamParams({ portalId: "p1", binaryFrames: true, relayBinary: true }, undefined, true, true),
      { portalId: "p1", binaryFrames: true, relayBinary: true, keyframe: true, transport: "relay" },
    );
    assert.deepEqual(
      augmentMobilePortalStreamParams({ portalId: "p1", binaryFrames: true, relayBinary: true }, { kind: "webrtc-p2p" }, true, false),
      { portalId: "p1", binaryFrames: true, relayBinary: false, transport: "p2p" },
    );

    // 2-stage forced capture + keyframe + stall fallback
    /** Guard timeout (ms) waiting for deterministic stall fallback callback. */
    const PORTAL_STALL_GUARD_TIMEOUT_MS = 2_000;
    const captures: Array<{ fast: boolean; force?: boolean }> = [];
    let keyframes = 0;
    let stalledFallback = 0;
    let unsubbed = false;
    let resolveStalled!: () => void;
    const stalledPromise = new Promise<void>((resolve) => { resolveStalled = resolve; });
    const stop = startMobilePortalFastHydration({
      hasFrame: () => false,
      capture: (fast, opts) => { captures.push({ fast, force: opts?.force }); },
      subscribeStream: () => () => { unsubbed = true; },
      onRequestKeyframe: () => { keyframes += 1; },
      onFirstFrameStalled: () => {
        stalledFallback += 1;
        resolveStalled();
      },
      retryDelayMs: 15,
      secondRetryDelayMs: 35,
    });
    assert.equal(captures.length, 1);
    let guardTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        stalledPromise,
        new Promise<never>((_resolve, reject) => {
          guardTimer = setTimeout(() => reject(new Error("timed out waiting for portal stall fallback")), PORTAL_STALL_GUARD_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (guardTimer) clearTimeout(guardTimer);
      stop();
    }
    assert.equal(unsubbed, true);
    assert.equal(captures.length, 3);
    assert.equal(captures[1]?.force, true);
    assert.equal(captures[2]?.force, true);
    assert.equal(keyframes, 2);
    assert.equal(stalledFallback, 1);
  });
});

describe("B33 iOS Live-Log Fixes: Reconnect 1006 / Foreground Full State Sync", () => {
  test("4. welcome_reconnect and foreground_resume clear stale watermarks and dispatch full sync across all domains", () => {
    const ctrl = createMobileReconnectSyncController(() => 1_700_000_000_000);
    const events: Array<{ reason: string; epoch: number; clearStaleCaches: boolean }> = [];
    const off = ctrl.onFullSync((ev) => events.push({ reason: ev.reason, epoch: ev.epoch, clearStaleCaches: ev.clearStaleCaches }));

    const e1 = ctrl.triggerFullSync("welcome_reconnect");
    const e2 = ctrl.triggerFullSync("foreground_resume");
    off();
    assert.equal(e1.epoch, 1);
    assert.equal(e2.epoch, 2);
    assert.deepEqual(events, [
      { reason: "welcome_reconnect", epoch: 1, clearStaleCaches: true },
      { reason: "foreground_resume", epoch: 2, clearStaleCaches: true },
    ]);
    assert.ok(MOBILE_RECONNECT_INVALIDATE_QUERY_KEYS.some((k) => k[0] === "spaces.list"));
    assert.ok(MOBILE_RECONNECT_INVALIDATE_QUERY_KEYS.some((k) => k[0] === "session.events"));
    assert.ok(MOBILE_RECONNECT_INVALIDATE_QUERY_KEYS.some((k) => k[0] === "accounts.list"));

    // Verify runMobileSocketFullSync orchestrates foreground_resume end-to-end
    const calls: string[] = [];
    runMobileSocketFullSync({
      reason: "foreground_resume",
      isClosed: () => false,
      clearWatermarks: () => calls.push("clearWatermarks"),
      refreshAssistantAndConfig: () => calls.push("refreshAssistantAndConfig"),
      refreshDevices: () => calls.push("refreshDevices"),
      resyncSessionStreams: () => calls.push("resyncSessionStreams"),
      refreshOnlineHostAgents: () => calls.push("refreshOnlineHostAgents"),
    });
    assert.deepEqual(calls, [
      "clearWatermarks",
      "refreshAssistantAndConfig",
      "refreshDevices",
      "resyncSessionStreams",
      "refreshOnlineHostAgents",
    ]);
  });
});

describe("B33 iOS Feature Parity: Unified Dual-Tier Memory, 4-Segment Quota Cache, Exhausted Dedup & Lossless Multi-Server", () => {
  test("5. unified memory client speaks /v1/assistant/memories/unified* and degrades gracefully on 404 legacy Relay", async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const baseItem: UnifiedMemoryItem = {
      id: "mem-u1",
      sourceType: "memory",
      assistantId: "main",
      tier: "core",
      category: "preference",
      rawCategory: "偏好",
      title: "回复用中文",
      content: "回复用中文，代码注释用英文",
      excerpt: "回复用中文，代码注释用英文",
      pinned: true,
      origin: "manual",
      authority: "owner",
      aiReferenceEnabled: true,
      tags: ["偏好"],
      tokenEstimate: 18,
      version: 1,
      recallCount: 1,
      usefulCount: 1,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
    let storeItems = [baseItem];

    const liveClient = createMobileUnifiedMemoryClient({
      getAuth: async () => ({ server: "https://pocket.example.com", token: "tok-test", isMock: false }),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? "GET";
        requests.push({ url: u, method, body: typeof init?.body === "string" ? init.body : undefined });
        if (u.endsWith("/v1/assistant/memories/unified?assistantId=main") && method === "GET") {
          return new Response(
            JSON.stringify({
              items: storeItems,
              coreBudget: { usedTokens: 18, budgetTokens: 1500, coreCount: storeItems.length, overflowCount: 0, usagePct: 1 },
              revision: 2,
            }),
            { status: 200 },
          );
        }
        if (u.endsWith("/v1/assistant/memories/unified/search") && method === "POST") {
          return new Response(
            JSON.stringify({
              hits: [{ ...baseItem, matchScore: 0.91, matchedTerms: ["中文"] }],
              queryMs: 1.4,
              coreBudget: { usedTokens: 18, budgetTokens: 1500, coreCount: 1, overflowCount: 0, usagePct: 1 },
            }),
            { status: 200 },
          );
        }
        if (u.includes("/v1/assistant/memories/unified/mem-u1") && method === "PATCH") {
          const updated = { ...baseItem, pinned: false, tier: "recall" as const };
          storeItems = [updated];
          return new Response(
            JSON.stringify({
              item: updated,
              coreBudget: { usedTokens: 0, budgetTokens: 1500, coreCount: 0, overflowCount: 0, usagePct: 0 },
              revision: 3,
            }),
            { status: 200 },
          );
        }
        if (u.includes("/v1/assistant/memories/unified/mem-u1") && method === "DELETE") {
          storeItems = [];
          return new Response(
            JSON.stringify({
              ok: true,
              coreBudget: { usedTokens: 0, budgetTokens: 1500, coreCount: 0, overflowCount: 0, usagePct: 0 },
              revision: 4,
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
      legacy: { getLegacyNodes: () => [] },
    });

    await liveClient.load("main");
    assert.equal(liveClient.useStore.getState().serverBacked, true);
    assert.equal(liveClient.useStore.getState().items.length, 1);

    const hits = await liveClient.search("main", "中文", "preference");
    assert.equal(hits.length, 1);
    assert.equal(liveClient.useStore.getState().searchQueryMs, 1.4);

    const updated = await liveClient.updateItem("main", baseItem, { pinned: false });
    assert.equal(updated?.pinned, false);

    const deleted = await liveClient.deleteItem("main", baseItem);
    assert.equal(deleted, true);
    assert.equal(liveClient.useStore.getState().items.length, 0);
    assert.ok(requests.some((r) => r.url.includes("/v1/assistant/memories/unified/search")));

    // Legacy Relay (404) gracefully projects legacy AssistantMemoryNode[] and searches locally
    const legacyNodes: AssistantMemoryNode[] = [
      {
        id: "legacy-1",
        fact: "首选 pnpm 作为包管理器",
        summary: "包管理器偏好",
        category: "偏好",
        tags: ["pnpm"],
        temporalKind: "stable_preference",
        authority: "owner",
        validity: "current",
        confidence: 0.95,
        sourceCount: 1,
        attention: 0.9,
        tier: "hot",
        pinned: true,
        version: 1,
        recallCount: 2,
        usefulCount: 2,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ];
    const fallbackClient = createMobileUnifiedMemoryClient({
      getAuth: async () => ({ server: "https://legacy.example.com", token: "tok-old", isMock: false }),
      fetchImpl: (async () => new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404 })) as typeof fetch,
      legacy: { getLegacyNodes: () => legacyNodes },
    });
    await fallbackClient.load("main");
    assert.equal(fallbackClient.useStore.getState().serverBacked, false);
    assert.equal(fallbackClient.useStore.getState().fallbackMode, "legacy");
    assert.equal(fallbackClient.useStore.getState().items.length, 1);
    const localHits = await fallbackClient.search("main", "pnpm");
    assert.equal(localHits.length, 1);
    assert.equal(localHits[0]?.id, "legacy-1");
  });

  test("6. quota header deduplicates duplicate 已用完 badges and aggregates 4-segment cache breakdown with savings", () => {
    // Exhausted severity + 0% remain must produce ONLY ONE "已用完" badge!
    const exhaustedBadges = resolveMobileProviderHeaderBadges({
      alertSeverity: "exhausted",
      minRemainPct: 0,
      tone: "bad",
      overallRemainLabel: "已用完",
    });
    assert.equal(exhaustedBadges.length, 1);
    assert.equal(exhaustedBadges[0]?.label, "已用完");

    // Distinct severity + remain still shows both badges cleanly
    const warnBadges = resolveMobileProviderHeaderBadges({
      alertSeverity: "warn",
      minRemainPct: 18,
      tone: "warn",
      overallRemainLabel: "剩 18%",
    });
    assert.deepEqual(warnBadges.map((b) => b.label), ["低额度", "剩 18%"]);

    // 4-segment cache breakdown across 2 hosts
    const h1: HostUsageResult = {
      available: true,
      window: "24h",
      fetchedAt: 1_700_000_000_000,
      total: { key: "total", label: "总计", sessions: 4, steps: 20, prompts: 8, input: 100_000, output: 50_000, cacheRead: 800_000, cacheWrite: 50_000, costUsd: 1.5 },
      byModel: [{ key: "claude-sonnet-4-5", label: "claude-sonnet-4-5", sessions: 4, steps: 20, prompts: 8, input: 100_000, output: 50_000, cacheRead: 800_000, cacheWrite: 50_000, costUsd: 1.5 }],
      byProject: [],
      byHarness: [],
      byDay: [],
    };
    const h2: HostUsageResult = {
      available: true,
      window: "24h",
      fetchedAt: 1_700_000_000_000,
      total: { key: "total", label: "总计", sessions: 2, steps: 10, prompts: 4, input: 50_000, output: 25_000, cacheRead: 200_000, cacheWrite: 25_000, costUsd: 0.7 },
      byModel: [{ key: "claude-sonnet-4-5", label: "claude-sonnet-4-5", sessions: 2, steps: 10, prompts: 4, input: 50_000, output: 25_000, cacheRead: 200_000, cacheWrite: 25_000, costUsd: 0.7 }],
      byProject: [],
      byHarness: [],
      byDay: [],
    };
    const agg = aggregateMobileMultiHostUsageCache([h1, h2]);
    assert.equal(agg.available, true);
    assert.equal(agg.hasAnyTokens, true);
    assert.equal(agg.sessions, 6);
    assert.equal(agg.breakdown.input, 150_000);
    assert.equal(agg.breakdown.output, 75_000);
    assert.equal(agg.breakdown.cacheRead, 1_000_000);
    assert.equal(agg.breakdown.cacheWrite, 75_000);
    assert.ok((agg.breakdown.cacheHitRatePct ?? 0) > 80);
    assert.ok((agg.breakdown.netCacheSavingsUsd ?? 0) > 2);
    assert.equal(formatMobileCompactTokens(1_300_000), "1.3M");
    assert.equal(formatMobileCacheUsd(agg.breakdown.netCacheSavingsUsd), `$${agg.breakdown.netCacheSavingsUsd!.toFixed(2)}`);
  });

  test("7. multi-server profile manager switches self-hosted <-> official without losing old server config or leaking tokens", async () => {
    const asyncStore = new Map<string, string>();
    const secureVault = new Map<string, string>();
    let activeToken = "tok-self-hosted-alpha";
    let settings = { server: "https://self.example.com", deviceId: "dev-self-1", deviceName: "我的 iPhone", lastServer: "https://self.example.com" };
    const startedLinks: Array<{ server: string; token: string }> = [];

    const mgr = createMobileServerProfilesManager({
      storage: {
        getItem: async (k) => asyncStore.get(k) ?? null,
        setItem: async (k, v) => { asyncStore.set(k, v); },
      },
      vault: {
        getToken: async (k) => secureVault.get(k) ?? null,
        setToken: async (k, v) => { secureVault.set(k, v); },
        deleteToken: async (k) => { secureVault.delete(k); },
      },
      runtime: {
        getCurrent: () => settings,
        loadActiveToken: async () => activeToken,
        saveActiveToken: async (tok) => { activeToken = tok; },
        stopLink: () => {},
        startLink: (server, token) => { startedLinks.push({ server, token }); },
        applySettings: (patch) => { settings = { ...patch }; },
        getOfficialRelayUrl: () => "https://official.example.com",
      },
    });

    // Archive current self-hosted server, then archive & switch to official server
    await mgr.archiveActiveProfile();
    await mgr.archiveProfile({
      server: "https://official.example.com",
      deviceId: "dev-official-2",
      deviceName: "我的 iPhone",
      token: "tok-official-beta",
    });

    // Verify zero plaintext tokens inside AsyncStorage metadata
    const rawStored = asyncStore.get(MOBILE_SERVER_PROFILES_STORAGE_KEY) ?? "";
    assert.equal(rawStored.includes("tok-self-hosted-alpha"), false);
    assert.equal(rawStored.includes("tok-official-beta"), false);

    // Switch self-hosted -> official -> back to self-hosted losslessly!
    const toOfficial = await mgr.switchToServer("https://official.example.com");
    assert.equal(toOfficial.ok, true);
    assert.equal(settings.server, "https://official.example.com");
    assert.equal(settings.deviceId, "dev-official-2");
    assert.equal(activeToken, "tok-official-beta");

    const backToSelf = await mgr.switchToServer("https://self.example.com");
    assert.equal(backToSelf.ok, true);
    assert.equal(settings.server, "https://self.example.com");
    assert.equal(settings.deviceId, "dev-self-1");
    assert.equal(activeToken, "tok-self-hosted-alpha");
    assert.equal(startedLinks.length, 2);
  });
});
