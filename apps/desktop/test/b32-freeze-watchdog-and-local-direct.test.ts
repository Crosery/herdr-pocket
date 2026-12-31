import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { JS_LAG_FREEZE_THRESHOLD_MS } from "@herdr-pocket/protocol";
import {
  UNFOCUSED_TIMER_THROTTLE_FLOOR_MS,
  makeLagTracker,
  resetWatchdogClientForTest,
} from "../src/lib/freezeWatchdogClient.ts";
import {
  DIAL_LOCAL_BOOTSTRAP_MS,
  shouldFallbackToRelayOfferOnLocalDialFail,
} from "../src/lib/localDirectSync.ts";

describe("b32 Desktop freeze watchdog 1Hz throttle immunity & local loopback hardening", () => {
  test("unfocused WKWebView 1Hz timer clamping (~1000ms ticks) produces 0 false perf.freeze logs while still catching real stalls", () => {
    resetWatchdogClientForTest();
    assert.equal(UNFOCUSED_TIMER_THROTTLE_FLOOR_MS, 1_000);

    let mono = 10_000;
    let wall = 1_700_000_000_000;
    let focused = false;
    const freezes: number[] = [];

    const tracker = makeLagTracker({
      intervalMs: 250,
      thresholdMs: JS_LAG_FREEZE_THRESHOLD_MS,
      monotonicNowMs: () => mono,
      wallNowMs: () => wall,
      isHidden: () => false,
      isFocused: () => focused,
      onFreeze: (blockMs) => freezes.push(blockMs),
    });
    try {
      // Reproduces the 24,289x diagnostic storm: unfocused macOS WKWebView clamps setInterval(250) to ~1000ms.
      for (let i = 0; i < 60; i += 1) {
        mono += 1_000;
        wall += 1_000;
        assert.equal(tracker.tickNow(), 0);
      }
      assert.equal(freezes.length, 0, "unfocused 1Hz timer throttling must never emit false perf.freeze warnings");

      // A genuine multi-second main-thread stall while unfocused still triggers freeze reporting.
      mono += 2_600;
      wall += 2_600;
      assert.equal(tracker.tickNow(), 1_600);
      assert.deepEqual(freezes, [1_600]);

      // Refocusing restores tight 250ms sensitivity for genuine foreground stalls.
      focused = true;
      tracker.resume();
      mono += 720;
      wall += 720;
      assert.equal(tracker.tickNow(), 470);
      assert.deepEqual(freezes, [1_600, 470]);
    } finally {
      tracker.stop();
    }
  });

  test("sustained occluded/App-Nap 1Hz clamping while hasFocus() stays true suppresses endless ~750ms spam", () => {
    resetWatchdogClientForTest();
    let mono = 50_000;
    let wall = 1_700_000_000_000;
    const freezes: number[] = [];

    const tracker = makeLagTracker({
      intervalMs: 250,
      thresholdMs: JS_LAG_FREEZE_THRESHOLD_MS,
      monotonicNowMs: () => mono,
      wallNowMs: () => wall,
      isHidden: () => false,
      isFocused: () => true,
      onFreeze: (blockMs) => freezes.push(blockMs),
    });
    try {
      for (let i = 0; i < 50; i += 1) {
        mono += 1_002;
        wall += 1_002;
        tracker.tickNow();
      }
      // At most the first 2 ticks before the 1Hz throttle cadence detector suppresses the remaining 48 ticks.
      assert.ok(freezes.length <= 2, `expected <= 2 samples before 1Hz suppression, got ${freezes.length}`);
    } finally {
      tracker.stop();
    }
  });

  test("local 127.0.0.1 loopback bootstrap timeout never falls back to Cloud Relay direct.offer", () => {
    assert.ok(DIAL_LOCAL_BOOTSTRAP_MS >= 9_000);
    // Valid local bootstrap dial timed out under load -> stay on 127.0.0.1 retry, never bounce through cloud direct.offer.
    assert.equal(
      shouldFallbackToRelayOfferOnLocalDialFail({
        preferLoopback: true,
        relayUp: true,
        relayHostOnline: true,
        localBootstrapDialFailed: true,
      }),
      false,
    );
    // Relay disconnected or host offline on Relay -> never call direct.offer.
    assert.equal(
      shouldFallbackToRelayOfferOnLocalDialFail({
        preferLoopback: true,
        relayUp: false,
        relayHostOnline: false,
        localBootstrapDialFailed: false,
      }),
      false,
    );
    // Missing bootstrap file while Relay is online -> may still query Relay direct.offer.
    assert.equal(
      shouldFallbackToRelayOfferOnLocalDialFail({
        preferLoopback: true,
        relayUp: true,
        relayHostOnline: true,
        localBootstrapDialFailed: false,
      }),
      true,
    );
    // Remote host -> normal Relay direct.offer path when Relay is open.
    assert.equal(
      shouldFallbackToRelayOfferOnLocalDialFail({
        preferLoopback: false,
        relayUp: true,
        relayHostOnline: true,
        localBootstrapDialFailed: true,
      }),
      true,
    );
  });
});
