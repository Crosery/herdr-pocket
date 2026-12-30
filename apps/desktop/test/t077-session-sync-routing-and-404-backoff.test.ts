import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DIRECT_SESSION_RPC_FAST_TIMEOUT_MS,
  DirectRelayPreferenceTracker,
  FAST_SESSION_BIND_RETRY_DELAYS_MS,
  MAX_SESSION_CURSOR_TRACKERS,
  SessionStreamCursorTracker,
  computeFastSessionBindRetryDelayMs,
  isDirectRttWorseThanRelay,
  planClientSessionCatchup,
  resolveSessionControlDirectTimeoutMs,
  shouldTriggerInstantSessionFailoverOnTimeout,
} from "../src/lib/directRouting.ts";
import { executeSessionStreamCatchup } from "../src/lib/sessionSyncRouting.ts";
import {
  SOCIAL_PHONE_UNSUPPORTED_BACKOFF_MS,
  clearSocialPhoneUnsupported,
  dispatchSocialPhoneWsFrame,
  isSocialPhoneNotFoundError,
  isSocialPhoneUnsupportedForServer,
  markSocialPhoneUnsupported,
} from "../src/lib/assistantPhoneClient.ts";
import { RelayError } from "../src/lib/relay.ts";
import { settingsStore } from "../src/lib/store.ts";

describe("Desktop P0 weak P2P -> Relay zero-tolerance failover & cursor catch-up", () => {
  test("fast bind retry ladder follows 1s -> 2s -> 4s -> 8s", () => {
    assert.deepEqual([...FAST_SESSION_BIND_RETRY_DELAYS_MS], [1_000, 2_000, 4_000, 8_000]);
    assert.equal(computeFastSessionBindRetryDelayMs(0), 1_000);
    assert.equal(computeFastSessionBindRetryDelayMs(1), 2_000);
    assert.equal(computeFastSessionBindRetryDelayMs(2), 4_000);
    assert.equal(computeFastSessionBindRetryDelayMs(3), 8_000);
    assert.equal(computeFastSessionBindRetryDelayMs(9), 8_000);
  });

  test("WAN P2P fails over on first session.events / herdr.doc.get timeout or RTT > max(45ms, relay*3); local loopback unaffected", () => {
    // 106ms P2P vs 7ms Relay -> immediately fails over to Relay!
    assert.equal(isDirectRttWorseThanRelay(106, 7), true);
    // 25ms P2P vs 7ms Relay -> below 45ms floor, no flap!
    assert.equal(isDirectRttWorseThanRelay(25, 7), false);
    // 120ms P2P vs 35ms Relay -> 120 > 105 (3x) -> failover!
    assert.equal(isDirectRttWorseThanRelay(120, 35), true);

    // Tight WAN P2P deadline caps 3000ms down to 1800ms when Relay is online.
    assert.equal(
      resolveSessionControlDirectTimeoutMs({
        linkKind: "native-udp-p2p",
        transportKind: "ws",
        method: "session.events",
        baseTimeoutMs: 3_000,
        relayReady: true,
      }),
      DIRECT_SESSION_RPC_FAST_TIMEOUT_MS,
    );
    // Local loopback keeps full deadline.
    assert.equal(
      resolveSessionControlDirectTimeoutMs({
        linkKind: "local",
        transportKind: "ws",
        method: "session.events",
        baseTimeoutMs: 15_000,
        relayReady: true,
      }),
      15_000,
    );

    // First non-throttled timeout triggers instant Relay preference on native-udp-p2p / webrtc.
    assert.equal(
      shouldTriggerInstantSessionFailoverOnTimeout({
        linkKind: "native-udp-p2p",
        transportKind: "ws",
        method: "session.events",
        relayReady: true,
        timerThrottled: false,
      }),
      true,
    );
    assert.equal(
      shouldTriggerInstantSessionFailoverOnTimeout({
        linkKind: "local",
        transportKind: "ws",
        method: "session.events",
        relayReady: true,
        timerThrottled: false,
      }),
      false,
    );
    assert.equal(
      shouldTriggerInstantSessionFailoverOnTimeout({
        linkKind: "native-udp-p2p",
        transportKind: "ws",
        method: "herdr.doc.get",
        relayReady: true,
        timerThrottled: true,
      }),
      false,
    );

    let now = 100_000;
    const pref = new DirectRelayPreferenceTracker(() => now);
    pref.markPreferRelay("host-1", 42, "session.events:timeout", 45_000);
    assert.equal(pref.shouldPreferRelay("host-1", 42), true);
    // New linkId resets preference automatically.
    assert.equal(pref.shouldPreferRelay("host-1", 43), false);
    pref.markPreferRelay("host-1", 43, "rtt>3x-relay", 45_000);
    now += 45_001;
    assert.equal(pref.shouldPreferRelay("host-1", 43), false);
  });

  test("SessionStreamCursorTracker blocks A/B cross-session late frames, preserves cursor across rehome, and bounds memory", async () => {
    const tracker = new SessionStreamCursorTracker();
    tracker.setSession("s1", "antigravity:sess-A");
    tracker.observe("s1", { kind: "session", event: { id: "a1", pos: "10", ts: 1000, session: "antigravity:sess-A" } });

    // Switch to session B -> late frame carrying session A MUST be dropped!
    tracker.setSession("s1", "antigravity:sess-B");
    assert.equal(
      tracker.isLateCrossSessionEvent("s1", { kind: "session", event: { id: "a2", pos: "11", ts: 1001, session: "antigravity:sess-A" } }),
      true,
    );
    assert.equal(
      tracker.isLateCrossSessionEvent("s1", { kind: "session", event: { id: "b1", pos: "1", ts: 1002, session: "antigravity:sess-B" } }),
      false,
    );

    // Observe B1, rehome s1 -> s2, verify subscribe params carry resync + afterPos + afterId.
    tracker.observe("s1", { kind: "session", event: { id: "b1", pos: "1", ts: 1002, session: "antigravity:sess-B" } });
    tracker.rename("s1", "s2");
    assert.deepEqual(tracker.buildSubscribeParams("s2", { agent: "dev/hc:t1" }, true), {
      agent: "dev/hc:t1",
      resync: true,
      afterPos: "1",
      afterId: "b1",
    });

    // Delta catch-up within window delivers ONLY b2, b3.
    const delivered: unknown[] = [];
    await executeSessionStreamCatchup({
      subId: "s2",
      isStillActive: () => true,
      fetchPage: async () => ({
        sessionKey: "antigravity:sess-B",
        events: [
          { id: "b1", pos: "1", ts: 1002, session: "antigravity:sess-B" },
          { id: "b2", pos: "2", ts: 1003, session: "antigravity:sess-B" },
          { id: "b3", pos: "3", ts: 1004, session: "antigravity:sess-B" },
        ],
        more: true,
        nextBefore: "1",
      }),
      cursors: tracker,
      onEvent: (ev) => delivered.push(ev),
    });
    assert.equal(delivered.length, 2);
    assert.equal((delivered[0] as { event: { id: string } }).event.id, "b2");
    assert.equal((delivered[1] as { event: { id: string } }).event.id, "b3");

    // Gap exceeding window (`more: true`, cursor b3 missing and page starts at pos 50) upgrades to `session_replace`.
    const gapPlan = planClientSessionCatchup(tracker.get("s2"), {
      sessionKey: "antigravity:sess-B",
      events: [{ id: "b50", pos: "50", ts: 2000, session: "antigravity:sess-B" }],
      more: true,
      nextBefore: "50",
    });
    assert.equal(gapPlan.mode, "replace");

    // Bounded capacity cap prevents unbounded memory growth across 60+ tabs.
    for (let i = 0; i < MAX_SESSION_CURSOR_TRACKERS + 20; i += 1) {
      tracker.setSession(`tab-${i}`, `antigravity:s-${i}`);
    }
    assert.equal(tracker.get("tab-0"), undefined);
    assert.ok(tracker.get(`tab-${MAX_SESSION_CURSOR_TRACKERS + 19}`));
  });

  test("same-key session_replace (clear/rewind) bumps epoch so pre-clear in-flight catch-up RPC cannot re-inject cleared events", async () => {
    const tracker = new SessionStreamCursorTracker();
    tracker.setSession("s1", "codex:rootA");
    tracker.observe("s1", { kind: "session", event: { id: "codex:rootA#1", pos: "1", ts: 1000, session: "codex:rootA" } });
    const epochBeforeClear = tracker.getEpoch("s1");

    let resolveSlowRpc!: (page: { sessionKey: string; events: Array<{ id: string; pos: string; ts: number; session: string }>; more: boolean; nextBefore: null }) => void;
    const slowRpc = new Promise<{ sessionKey: string; events: Array<{ id: string; pos: string; ts: number; session: string }>; more: boolean; nextBefore: null }>((resolve) => {
      resolveSlowRpc = resolve;
    });
    const delivered: unknown[] = [];
    const inflight = executeSessionStreamCatchup({
      subId: "s1",
      isStillActive: () => true,
      fetchPage: () => slowRpc,
      cursors: tracker,
      onEvent: (ev) => delivered.push(ev),
    });

    // In-place clear arrives on the SAME sessionKey while RPC is in flight -> MUST bump epoch!
    tracker.observe("s1", { kind: "session_replace", sessionKey: "codex:rootA", events: [], more: false, nextBefore: null });
    assert.ok(tracker.getEpoch("s1") > epochBeforeClear, "same-key session_replace must advance epoch");

    resolveSlowRpc({
      sessionKey: "codex:rootA",
      events: [
        { id: "codex:rootA#1", pos: "1", ts: 1000, session: "codex:rootA" },
        { id: "codex:rootA#2", pos: "2", ts: 1001, session: "codex:rootA" },
      ],
      more: false,
      nextBefore: null,
    });
    await inflight;
    assert.deepEqual(delivered, [], "pre-clear RPC response must be fenced and never re-inject cleared events");
  });
});

describe("Desktop P0 social-phone 404 old-server silent backoff & new-server recovery", () => {
  test("404 marks old server unsupported silently, leaves new server unaffected, and recovers on WS social_phone_event", () => {
    clearSocialPhoneUnsupported();
    const oldServer = "https://old-relay.example.com";
    const newServer = "https://new-relay.example.com";

    assert.equal(isSocialPhoneNotFoundError(new RelayError("not_found", "not found", undefined, undefined, 404)), true);
    assert.equal(isSocialPhoneNotFoundError(new RelayError("offline", "offline")), false);

    const t0 = 500_000;
    markSocialPhoneUnsupported(oldServer, t0);
    assert.equal(isSocialPhoneUnsupportedForServer(oldServer, t0 + 1_000), true);
    assert.equal(isSocialPhoneUnsupportedForServer(newServer, t0 + 1_000), false, "new server must not inherit old server 404 backoff");
    assert.equal(isSocialPhoneUnsupportedForServer(oldServer, t0 + SOCIAL_PHONE_UNSUPPORTED_BACKOFF_MS + 1), false, "backoff expires cleanly");

    // Upgraded server emitting live `social_phone_event` WS frame clears its 404 backoff immediately.
    const prevSettings = settingsStore.get();
    try {
      settingsStore.set({ ...prevSettings, server: oldServer });
      markSocialPhoneUnsupported(oldServer, Date.now());
      assert.equal(isSocialPhoneUnsupportedForServer(oldServer), true);
      dispatchSocialPhoneWsFrame({
        type: "social_phone_event",
        event: {
          opId: "op-1",
          seq: 1,
          assistantId: "main",
          threadId: "th-1",
          targetLabel: "Demo",
          channel: "feishu",
          phase: "thinking",
          ts: Date.now(),
        },
      } as never);
      assert.equal(isSocialPhoneUnsupportedForServer(oldServer), false, "WS social_phone_event must clear unsupported flag on upgraded relay");
    } finally {
      settingsStore.set(prevSettings);
      clearSocialPhoneUnsupported();
    }
  });
});
