import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  MOBILE_FAST_BIND_RETRY_DELAYS_MS,
  MobileDirectRelayPreferenceTracker,
  MobileSessionCatchupTracker,
  computeMobileFastBindRetryDelayMs,
  resolveMobileSessionControlTimeoutMs,
  shouldMobileFailoverDirectSessionToRelay,
  shouldMobilePreferRelayOverDirect,
  shouldScheduleMobileFastBindRetry,
} from "../src/lib/sessionSyncHelpers.ts";

describe("Mobile P0 session sync resilience (fast bind retry, P2P failover, cursor catch-up)", () => {
  test("fast bind retry ladder follows 1s -> 2s -> 4s -> 8s and gates by live unbound agent", () => {
    assert.deepEqual([...MOBILE_FAST_BIND_RETRY_DELAYS_MS], [1_000, 2_000, 4_000, 8_000]);
    assert.equal(computeMobileFastBindRetryDelayMs(0), 1_000);
    assert.equal(computeMobileFastBindRetryDelayMs(1), 2_000);
    assert.equal(computeMobileFastBindRetryDelayMs(2), 4_000);
    assert.equal(computeMobileFastBindRetryDelayMs(3), 8_000);
    assert.equal(computeMobileFastBindRetryDelayMs(10), 8_000);
    assert.equal(shouldScheduleMobileFastBindRetry({ isShell: false, exitedToShell: false, dormant: false }, 0), true);
    assert.equal(shouldScheduleMobileFastBindRetry({ isShell: true }, 0), false);
    assert.equal(shouldScheduleMobileFastBindRetry({ isShell: false, dormant: true }, 0), false);
    assert.equal(shouldScheduleMobileFastBindRetry({ isShell: false }, 6), false);
  });

  test("fails over WAN P2P immediately on timeout or RTT > max(45ms, relay*3) while preserving local & portal", () => {
    assert.equal(shouldMobileFailoverDirectSessionToRelay({ relayReady: true, isWanP2p: true, timedOut: true }), true);
    assert.equal(shouldMobileFailoverDirectSessionToRelay({ relayReady: true, isWanP2p: true, directRttMs: 70, relayRttMs: 7 }), true);
    assert.equal(shouldMobileFailoverDirectSessionToRelay({ relayReady: true, isWanP2p: true, directRttMs: 106, relayRttMs: 7 }), true);
    assert.equal(shouldMobileFailoverDirectSessionToRelay({ relayReady: true, isWanP2p: true, directRttMs: 25, relayRttMs: 7 }), false);
    assert.equal(shouldMobileFailoverDirectSessionToRelay({ relayReady: false, isWanP2p: true, timedOut: true }), false);
    assert.equal(shouldMobileFailoverDirectSessionToRelay({ relayReady: true, isWanP2p: false, timedOut: true }), false);

    // Production routing helper honors both RTT comparison and timeout preference tracker, exempting portal media.
    let now = 10_000;
    const pref = new MobileDirectRelayPreferenceTracker(() => now);
    const wanLink = { kind: "webrtc-p2p", getRttMs: () => 20 };
    assert.equal(shouldMobilePreferRelayOverDirect({ relayOpen: true, hostId: "h1", link: wanLink, relayRttMs: 7, stream: "session", relayPref: pref }), false);
    pref.markPreferRelay("h1", wanLink, "session.events:timeout", 30_000);
    assert.equal(shouldMobilePreferRelayOverDirect({ relayOpen: true, hostId: "h1", link: wanLink, relayRttMs: 7, stream: "session", relayPref: pref }), true);
    assert.equal(shouldMobilePreferRelayOverDirect({ relayOpen: true, hostId: "h1", link: wanLink, relayRttMs: 7, stream: "portal", relayPref: pref }), false);
    assert.equal(resolveMobileSessionControlTimeoutMs({ kind: "webrtc-p2p", method: "session.events", baseTimeoutMs: 3_000, relayReady: true }), 1_800);
    assert.equal(resolveMobileSessionControlTimeoutMs({ kind: "local", method: "session.events", baseTimeoutMs: 15_000, relayReady: true }), 15_000);
    now += 30_001;
    assert.equal(shouldMobilePreferRelayOverDirect({ relayOpen: true, hostId: "h1", link: wanLink, relayRttMs: 7, stream: "session", relayPref: pref }), false);
  });

  test("MobileSessionCatchupTracker blocks A/B late frames, preserves cursor across rename, bumps epoch on same-key replace, and plans delta vs replace", () => {
    const tracker = new MobileSessionCatchupTracker();
    tracker.setSession("s1", "codex:A");
    tracker.observeRawEvent("s1", { kind: "session", event: { id: "a51", pos: "51", ts: 100, session: "codex:A" } });
    tracker.rename("s1", "s2");
    assert.deepEqual(tracker.buildSubscribeParams("s2", { agent: "dev/hc:work" }, true), {
      agent: "dev/hc:work",
      resync: true,
      afterPos: "51",
      afterId: "a51",
    });

    // Switch to session B via session_replace -> late event from A is rejected!
    tracker.observeRawEvent("s2", { kind: "session_replace", sessionKey: "codex:B", events: [{ id: "b1", pos: "1", ts: 200, session: "codex:B" }] });
    assert.equal(tracker.isLateRawEvent("s2", { kind: "session", event: { id: "a52", pos: "52", ts: 201, session: "codex:A" } }), true);
    assert.equal(tracker.isLateRawEvent("s2", { kind: "session", event: { id: "b2", pos: "2", ts: 202, session: "codex:B" } }), false);

    // Same-key clear replace MUST bump epoch too.
    const epBefore = tracker.getEpoch("s2");
    tracker.observeRawEvent("s2", { kind: "session_replace", sessionKey: "codex:B", events: [] });
    assert.ok(tracker.getEpoch("s2") > epBefore);

    // Restore b1 and verify within-window delta vs exceeded-window replace.
    tracker.observeEvent("s2", { id: "b1", pos: "1", ts: 200, session: "codex:B" });
    const delta = tracker.planCatchup("s2", {
      sessionKey: "codex:B",
      events: [
        { id: "b1", pos: "1", ts: 200, session: "codex:B" },
        { id: "b2", pos: "2", ts: 201, session: "codex:B" },
      ],
      more: true,
      nextBefore: "1",
    });
    assert.equal(delta.mode, "delta");
    if (delta.mode === "delta") assert.deepEqual(delta.events.map((e) => e.id), ["b2"]);

    const gap = tracker.planCatchup("s2", {
      sessionKey: "codex:B",
      events: [{ id: "b90", pos: "90", ts: 500, session: "codex:B" }],
      more: true,
      nextBefore: "90",
    });
    assert.equal(gap.mode, "replace");
  });
});
