import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  WEBRTC_BURST_PROBE_MIN_FAILURES_TO_REJECT,
  WEBRTC_FILE_TRANSFER_MAX_BUFFERED_BYTES,
  WEBRTC_HAIRPIN_BACKOFF_STEPS_MS,
  WEBRTC_PROXY_HAIRPIN_MIN_RTT_MS,
  WEBRTC_TRANSIENT_BACKOFF_STEPS_MS,
  computeTransientWebRtcBackoffMs,
  createPortalSimRng,
  detectWebRtcProxyHairpin,
  evaluateWebRtcBurstProbe,
  evaluateWebRtcFileTransferEligibility,
} from "../src/index.ts";

describe("v0.3.46-beta.23 WebRTC routing policy: jitter-tolerant probe & transient backoff", () => {
  test("detectWebRtcProxyHairpin prefers iceRttMs when < 100ms so transient JS appRttMs spikes never trigger hairpin ban", () => {
    // Low ICE RTT (12ms direct LAN/P2P) + transient JS stall (145ms appRttMs) vs 20ms Relay -> MUST NOT ban!
    const directWithJsHiccup = detectWebRtcProxyHairpin({
      localCandidateType: "srflx",
      remoteCandidateType: "srflx",
      localIp: "198.51.100.10",
      remoteIp: "203.0.113.20",
      iceRttMs: 12,
      appRttMs: 145,
      relayRttMs: 20,
    });
    assert.equal(directWithJsHiccup.isHairpin, false);
    assert.equal(directWithJsHiccup.effectiveRttMs, 12);

    // Genuine high ICE RTT hairpin (240ms ICE vs 25ms Relay) -> MUST still trigger hairpin ban.
    const trueHairpin = detectWebRtcProxyHairpin({
      localCandidateType: "srflx",
      remoteCandidateType: "srflx",
      localIp: "198.51.100.10",
      remoteIp: "203.0.113.20",
      iceRttMs: 240,
      appRttMs: 245,
      relayRttMs: 25,
    });
    assert.equal(trueHairpin.isHairpin, true);
    assert.equal(trueHairpin.reason, "far_slower_than_relay");

    // When iceRttMs is unavailable (null), high appRttMs still acts as fallback detector.
    const noIceFallback = detectWebRtcProxyHairpin({
      localCandidateType: "srflx",
      remoteCandidateType: "srflx",
      localIp: "198.51.100.10",
      remoteIp: "203.0.113.20",
      iceRttMs: null,
      appRttMs: 240,
      relayRttMs: 25,
    });
    assert.equal(noIceFallback.isHairpin, true);
    assert.equal(noIceFallback.reason, "far_slower_than_relay");

    // Same public srflx proxy IP with high RTT remains strictly blocked.
    const sameSrflx = detectWebRtcProxyHairpin({
      localCandidateType: "srflx",
      remoteCandidateType: "srflx",
      localIp: "203.0.113.99",
      remoteIp: "203.0.113.99",
      iceRttMs: 140,
      appRttMs: 145,
      relayRttMs: 40,
    });
    assert.equal(sameSrflx.isHairpin, true);
    assert.equal(sameSrflx.reason, "same_public_srflx_high_rtt");

    // 200-seed PBT: whenever iceRttMs < WEBRTC_PROXY_HAIRPIN_MIN_RTT_MS and srflx IPs differ,
    // arbitrary appRttMs event-loop spikes never falsely trigger far_slower_than_relay.
    for (let seed = 1; seed <= 200; seed += 1) {
      const rng = createPortalSimRng(0xb231_9000 ^ seed);
      const iceRttMs = Math.max(1, Math.floor(rng() * (WEBRTC_PROXY_HAIRPIN_MIN_RTT_MS - 1)));
      const appRttMs = 120 + Math.floor(rng() * 1500);
      const relayRttMs = 5 + Math.floor(rng() * 80);
      const verdict = detectWebRtcProxyHairpin({
        localCandidateType: "srflx",
        remoteCandidateType: "srflx",
        localIp: "198.51.100.1",
        remoteIp: "203.0.113.2",
        iceRttMs,
        appRttMs,
        relayRttMs,
      });
      assert.equal(
        verdict.isHairpin,
        false,
        `seed=${seed} ice=${iceRttMs} app=${appRttMs} relay=${relayRttMs} must not falsely ban direct P2P`,
      );
    }
  });

  test("evaluateWebRtcBurstProbe tolerates a single isolated ping timeout and rejects real burst/consecutive loss", () => {
    assert.equal(WEBRTC_BURST_PROBE_MIN_FAILURES_TO_REJECT, 2);

    // 1 isolated timeout out of 3 pings with 2 healthy replies -> stays healthy, transientJitter = true!
    const singleDrop = evaluateWebRtcBurstProbe({
      samples: [24, null, 28],
      relayRttMs: 22,
    });
    assert.equal(singleDrop.healthy, true);
    assert.equal(singleDrop.transientJitter, true);
    assert.equal(singleDrop.effectiveLossRate, 0);
    assert.equal(singleDrop.timeoutCount, 1);
    assert.equal(singleDrop.maxConsecutiveTimeouts, 1);
    assert.equal(singleDrop.reason, undefined);

    // 2 consecutive timeouts -> real loss -> reject with gentle transient backoff!
    const twoConsec = evaluateWebRtcBurstProbe({
      samples: [24, null, null],
      relayRttMs: 22,
    });
    assert.equal(twoConsec.healthy, false);
    assert.equal(twoConsec.reason, "burst_loss");
    assert.equal(twoConsec.maxConsecutiveTimeouts, 2);
    assert.equal(twoConsec.backoffMs, WEBRTC_TRANSIENT_BACKOFF_STEPS_MS[0]);

    // 2 non-consecutive timeouts out of 3 -> burst loss -> reject!
    const twoScattered = evaluateWebRtcBurstProbe({
      samples: [null, 24, null],
      relayRttMs: 22,
    });
    assert.equal(twoScattered.healthy, false);
    assert.equal(twoScattered.reason, "burst_loss");
    assert.equal(twoScattered.timeoutCount, 2);

    // High RTT hairpin vs fast Relay -> proxy_hairpin reject with hairpin backoff!
    const hairpinP2p = evaluateWebRtcBurstProbe({
      samples: [210, 220, 230],
      relayRttMs: 30,
    });
    assert.equal(hairpinP2p.healthy, false);
    assert.equal(hairpinP2p.reason, "proxy_hairpin");
    assert.equal(hairpinP2p.backoffMs, WEBRTC_HAIRPIN_BACKOFF_STEPS_MS[0]);
  });

  test("computeTransientWebRtcBackoffMs uses gentle 15s->30s->60s->180s steps and preserves 300s->1800s for confirmed hairpin", () => {
    assert.deepEqual([...WEBRTC_TRANSIENT_BACKOFF_STEPS_MS], [15_000, 30_000, 60_000, 180_000]);
    assert.equal(computeTransientWebRtcBackoffMs(1), 15_000);
    assert.equal(computeTransientWebRtcBackoffMs(2), 30_000);
    assert.equal(computeTransientWebRtcBackoffMs(3), 60_000);
    assert.equal(computeTransientWebRtcBackoffMs(4), 180_000);
    assert.equal(computeTransientWebRtcBackoffMs(9), 180_000);
    assert.equal(computeTransientWebRtcBackoffMs(1, { isHairpin: true }), WEBRTC_HAIRPIN_BACKOFF_STEPS_MS[0]);
    assert.equal(computeTransientWebRtcBackoffMs(2, { reason: "proxy-hairpin:far_slower_than_relay" }), WEBRTC_HAIRPIN_BACKOFF_STEPS_MS[1]);
    assert.ok(
      computeTransientWebRtcBackoffMs(1) < WEBRTC_HAIRPIN_BACKOFF_STEPS_MS[0]!,
      "transient first backoff (15s) must stay far shorter than hairpin ban (300s)",
    );
  });

  test("evaluateWebRtcFileTransferEligibility keeps healthy P2P eligible and gates hairpin/closed/stalled/congested paths", () => {
    const okRes = evaluateWebRtcFileTransferEligibility({
      open: true,
      consecutiveTimeouts: 1,
      bufferedAmount: 256 * 1024,
      hairpin: { isHairpin: false, effectiveRttMs: 25 },
    });
    assert.equal(okRes.eligible, true);
    assert.equal(okRes.reason, undefined);

    assert.equal(
      evaluateWebRtcFileTransferEligibility({ open: false }).reason,
      "closed",
    );
    assert.equal(
      evaluateWebRtcFileTransferEligibility({
        open: true,
        hairpin: { isHairpin: true, reason: "far_slower_than_relay", effectiveRttMs: 240 },
      }).reason,
      "proxy_hairpin",
    );
    assert.equal(
      evaluateWebRtcFileTransferEligibility({
        open: true,
        consecutiveTimeouts: 2,
      }).reason,
      "consecutive_timeouts",
    );
    assert.equal(
      evaluateWebRtcFileTransferEligibility({
        open: true,
        bufferedAmount: WEBRTC_FILE_TRANSFER_MAX_BUFFERED_BYTES + 1,
      }).reason,
      "buffered_congested",
    );
  });
});
