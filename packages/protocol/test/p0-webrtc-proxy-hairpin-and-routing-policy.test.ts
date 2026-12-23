/**
 * Permanent P0 Protocol Regression & 500-Seed Property-Based Test Suite (`v0.3.46-beta.13` Track 2):
 * Validates the shared WebRTC proxy-hairpin circuit breaker, Relay-aware interactive/Portal
 * routing thresholds, safe read RPC 3s failover ceiling, and 300s -> 900s -> 1800s hairpin backoff.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  SAFE_IDEMPOTENT_READ_RPCS,
  WEBRTC_HAIRPIN_BACKOFF_BASE_MS,
  WEBRTC_HAIRPIN_BACKOFF_STEPS_MS,
  WEBRTC_INTERACTIVE_RTT_FLOOR_WITH_RELAY_MS,
  WEBRTC_INTERACTIVE_RTT_NO_RELAY_FALLBACK_MS,
  WEBRTC_INTERACTIVE_RTT_RELAY_MULTIPLIER,
  WEBRTC_PORTAL_MAX_RELAY_RATIO,
  WEBRTC_PORTAL_MAX_RTT_DEFAULT_MS,
  WEBRTC_PORTAL_MAX_RTT_WITH_RELAY_MS,
  WEBRTC_PORTAL_MAX_UDP_LOSS_RATE,
  WEBRTC_PROXY_HAIRPIN_MIN_RTT_MS,
  WEBRTC_PROXY_HAIRPIN_RELAY_FLOOR_MS,
  WEBRTC_PROXY_HAIRPIN_RELAY_RATIO,
  WEBRTC_READ_FAILOVER_WITH_RELAY_MS,
  WEBRTC_SAFE_READ_FAILOVER_RPCS,
  WEBRTC_STUN_URLS_CN,
  WEBRTC_STUN_URLS_GLOBAL,
  computeHairpinBackoffMs,
  computeInteractiveRttThresholdMs,
  createPortalSimRng,
  detectWebRtcProxyHairpin,
  evaluatePortalWebRtcEligibility,
  isPrivateOrNonPublicIp,
  isProxyHairpinEvictReason,
  resolveDefaultWebRtcStunPool,
  selectWebRtcStunUrls,
  normalizeIpLiteral,
  resolveReadRpcWebRtcTimeoutMs,
  type RpcMethod,
} from "@herdr-pocket/protocol";

// RFC 5737 / RFC 3849 documentation-only public addresses (zero real IPs).
const DOC_PUBLIC_IP_A = "198.51.100.42";
const DOC_PUBLIC_IP_B = "203.0.113.10";
const DOC_PUBLIC_IPV6_A = "2001:db8:1::42";
const DOC_PUBLIC_IPV6_B = "2001:db8:2::10";

const FAST_RELAY_RTT_MS = 12;
const HAIRPIN_RTT_MS = 240;
const DOMESTIC_P2P_RTT_MS = 45;
const LAN_P2P_RTT_MS = 6;
const DEFAULT_CALLER_TIMEOUT_MS = 20_000;
const PBT_SEED_COUNT = 500;

function makePrivateIpv4(a: number, b: number, c: number, d: number): string {
  return `${a}.${b}.${c}.${d}`;
}

describe("P0 Protocol WebRTC Proxy-Hairpin & Routing Policy SSOT", () => {
  test("exports documented semantic constants and safe idempotent read RPC set", () => {
    assert.equal(WEBRTC_PROXY_HAIRPIN_MIN_RTT_MS, 100);
    assert.equal(WEBRTC_PROXY_HAIRPIN_RELAY_RATIO, 3);
    assert.equal(WEBRTC_PROXY_HAIRPIN_RELAY_FLOOR_MS, 120);
    assert.equal(WEBRTC_INTERACTIVE_RTT_FLOOR_WITH_RELAY_MS, 90);
    assert.equal(WEBRTC_INTERACTIVE_RTT_NO_RELAY_FALLBACK_MS, 250);
    assert.equal(WEBRTC_INTERACTIVE_RTT_RELAY_MULTIPLIER, 2.2);
    assert.equal(WEBRTC_PORTAL_MAX_RTT_WITH_RELAY_MS, 150);
    assert.equal(WEBRTC_PORTAL_MAX_RTT_DEFAULT_MS, 250);
    assert.equal(WEBRTC_PORTAL_MAX_RELAY_RATIO, 3.5);
    assert.equal(WEBRTC_PORTAL_MAX_UDP_LOSS_RATE, 0.02);
    assert.equal(WEBRTC_READ_FAILOVER_WITH_RELAY_MS, 3_000);
    assert.equal(WEBRTC_HAIRPIN_BACKOFF_BASE_MS, 300_000);
    assert.deepEqual([...WEBRTC_HAIRPIN_BACKOFF_STEPS_MS], [300_000, 900_000, 1_800_000]);

    for (const m of ["files.read", "files.readChunk", "herdr.doc.get", "files.list", "session.events"] as RpcMethod[]) {
      assert.equal(SAFE_IDEMPOTENT_READ_RPCS.has(m), true, `${m} must exist in SAFE_IDEMPOTENT_READ_RPCS`);
      assert.equal(WEBRTC_SAFE_READ_FAILOVER_RPCS.has(m), true, `${m} must exist in WEBRTC_SAFE_READ_FAILOVER_RPCS`);
    }
    assert.equal(WEBRTC_SAFE_READ_FAILOVER_RPCS.has("terminal.send"), false);
    assert.equal(WEBRTC_SAFE_READ_FAILOVER_RPCS.has("files.write"), false);
  });

  test("truth table: proxy-hairpin detection, private-IP exclusion, interactive threshold, Portal eligibility, 3s read cap & backoff", () => {
    // 1. Exact production disaster #1: same public srflx IP at 240ms vs 12ms Relay
    const sameSrflxHairpin = detectWebRtcProxyHairpin({
      localCandidateType: "srflx",
      remoteCandidateType: "srflx",
      localIp: DOC_PUBLIC_IP_A,
      remoteIp: DOC_PUBLIC_IP_A,
      iceRttMs: HAIRPIN_RTT_MS,
      appRttMs: HAIRPIN_RTT_MS,
      relayRttMs: FAST_RELAY_RTT_MS,
    });
    assert.equal(sameSrflxHairpin.isHairpin, true);
    assert.equal(sameSrflxHairpin.reason, "same_public_srflx_high_rtt");

    // 2. Same public IPv6 srflx at 150ms (even without Relay RTT known)
    const sameV6Hairpin = detectWebRtcProxyHairpin({
      localCandidateType: "srflx",
      remoteCandidateType: "srflx",
      localIp: `[${DOC_PUBLIC_IPV6_A}]`,
      remoteIp: DOC_PUBLIC_IPV6_A,
      iceRttMs: 150,
      relayRttMs: null,
    });
    assert.equal(sameV6Hairpin.isHairpin, true);
    assert.equal(sameV6Hairpin.reason, "same_public_srflx_high_rtt");

    // 3. Exact production disaster #2: distinct public IPs at 240ms vs 12ms Relay (20x slower)
    const distinctSlowHairpin = detectWebRtcProxyHairpin({
      localCandidateType: "srflx",
      remoteCandidateType: "srflx",
      localIp: DOC_PUBLIC_IP_A,
      remoteIp: DOC_PUBLIC_IP_B,
      iceRttMs: HAIRPIN_RTT_MS,
      relayRttMs: FAST_RELAY_RTT_MS,
    });
    assert.equal(distinctSlowHairpin.isHairpin, true);
    assert.equal(distinctSlowHairpin.reason, "far_slower_than_relay");

    // 4. Genuine domestic P2P (45ms & 90ms vs 12ms Relay, distinct IPs, 0% loss) -> NOT hairpin, Portal ALLOWED
    for (const domesticRtt of [35, DOMESTIC_P2P_RTT_MS, 90]) {
      const verdict = detectWebRtcProxyHairpin({
        localCandidateType: "srflx",
        remoteCandidateType: "srflx",
        localIp: DOC_PUBLIC_IP_A,
        remoteIp: DOC_PUBLIC_IP_B,
        iceRttMs: domesticRtt,
        appRttMs: domesticRtt,
        relayRttMs: FAST_RELAY_RTT_MS,
      });
      assert.equal(verdict.isHairpin, false, `domestic ${domesticRtt}ms P2P must not be flagged as hairpin`);
      const portal = evaluatePortalWebRtcEligibility({
        open: true,
        burstProbeTimedOut: false,
        udpLossRate: 0,
        rttMs: domesticRtt,
        relayRttMs: FAST_RELAY_RTT_MS,
        hairpin: verdict,
      });
      assert.equal(portal.eligible, true, `domestic ${domesticRtt}ms P2P must carry Portal off low-BW Relay`);
    }

    // 5. Private/non-public IPs (RFC 1918, CGNAT 100.64/10, Fake-IP 198.18/15, loopback, link-local, ULA IPv6) never false-fire same_public_srflx_high_rtt
    const privateSamples = [
      makePrivateIpv4(10, 0, 1, 25),
      makePrivateIpv4(172, 16, 4, 8),
      makePrivateIpv4(192, 168, 1, 99),
      makePrivateIpv4(100, 77, 12, 5),
      makePrivateIpv4(127, 0, 0, 1),
      makePrivateIpv4(169, 254, 12, 34),
      makePrivateIpv4(198, 18, 0, 1),
      "::1",
      "fe80::1",
      "fd7a:115c:a1e0::1",
      "host-demo.local",
    ];
    for (const privIp of privateSamples) {
      assert.equal(isPrivateOrNonPublicIp(privIp), true, `${privIp} must be classified as non-public`);
      const verdict = detectWebRtcProxyHairpin({
        localCandidateType: "srflx",
        remoteCandidateType: "srflx",
        localIp: privIp,
        remoteIp: privIp,
        iceRttMs: 110,
        relayRttMs: null,
      });
      assert.equal(verdict.isHairpin, false, `private IP ${privIp} must never trigger same_public_srflx_high_rtt`);
    }
    assert.equal(isPrivateOrNonPublicIp(DOC_PUBLIC_IP_A), false);
    assert.equal(isPrivateOrNonPublicIp(DOC_PUBLIC_IPV6_B), false);

    // 6. Same public srflx at LAN/domestic loopback (<100ms) -> NOT hairpin
    assert.equal(
      detectWebRtcProxyHairpin({
        localCandidateType: "srflx",
        remoteCandidateType: "srflx",
        localIp: DOC_PUBLIC_IP_A,
        remoteIp: DOC_PUBLIC_IP_A,
        iceRttMs: LAN_P2P_RTT_MS,
        relayRttMs: FAST_RELAY_RTT_MS,
      }).isHairpin,
      false,
    );

    // 7. Interactive threshold formula
    assert.equal(computeInteractiveRttThresholdMs(FAST_RELAY_RTT_MS), 90);
    assert.equal(computeInteractiveRttThresholdMs(50), 110);
    assert.equal(computeInteractiveRttThresholdMs(100), 220);
    assert.equal(computeInteractiveRttThresholdMs(null), 250);
    assert.equal(computeInteractiveRttThresholdMs(0), 250);

    // 8. Portal eligibility blocks hairpin, >=2% loss, and slow-vs-relay; allows when Relay is offline
    assert.equal(
      evaluatePortalWebRtcEligibility({
        open: true,
        burstProbeTimedOut: false,
        udpLossRate: 0,
        rttMs: HAIRPIN_RTT_MS,
        relayRttMs: FAST_RELAY_RTT_MS,
        hairpin: sameSrflxHairpin,
      }).reason,
      "proxy_hairpin",
    );
    assert.equal(
      evaluatePortalWebRtcEligibility({
        open: true,
        burstProbeTimedOut: false,
        udpLossRate: 0.02,
        rttMs: DOMESTIC_P2P_RTT_MS,
        relayRttMs: FAST_RELAY_RTT_MS,
      }).reason,
      "udp_loss_too_high",
    );
    assert.equal(
      evaluatePortalWebRtcEligibility({
        open: true,
        burstProbeTimedOut: false,
        udpLossRate: 0,
        rttMs: 180,
        relayRttMs: FAST_RELAY_RTT_MS,
        relayHealthy: false,
      }).eligible,
      true,
      "when Relay is offline, open zero-loss P2P <= 250ms remains usable",
    );

    // 9. Safe read RPC WebRTC timeout cap (<= 3s when Relay ready, 0 when degraded)
    for (const m of ["files.read", "files.readChunk", "herdr.doc.get", "files.list", "session.events"] as RpcMethod[]) {
      assert.equal(resolveReadRpcWebRtcTimeoutMs(m, DEFAULT_CALLER_TIMEOUT_MS, true, false), WEBRTC_READ_FAILOVER_WITH_RELAY_MS);
      assert.equal(resolveReadRpcWebRtcTimeoutMs(m, 1_500, true, false), 1_500);
      assert.equal(resolveReadRpcWebRtcTimeoutMs(m, DEFAULT_CALLER_TIMEOUT_MS, true, true), 0);
      assert.equal(resolveReadRpcWebRtcTimeoutMs(m, DEFAULT_CALLER_TIMEOUT_MS, false, false), DEFAULT_CALLER_TIMEOUT_MS);
    }
    assert.equal(resolveReadRpcWebRtcTimeoutMs("files.write", DEFAULT_CALLER_TIMEOUT_MS, true, false), DEFAULT_CALLER_TIMEOUT_MS);

    // 10. Hairpin backoff ladder: 300s -> 900s -> 1800s (never 60s!)
    assert.equal(computeHairpinBackoffMs(0), 300_000);
    assert.equal(computeHairpinBackoffMs(1), 300_000);
    assert.equal(computeHairpinBackoffMs(2), 900_000);
    assert.equal(computeHairpinBackoffMs(3), 1_800_000);
    assert.equal(computeHairpinBackoffMs(12), 1_800_000);
    assert.equal(isProxyHairpinEvictReason("proxy-hairpin:same_public_srflx_high_rtt"), true);
    assert.equal(isProxyHairpinEvictReason("burst-probe-failed"), false);
  });

  test("IPv4-mapped IPv6 (dotted & hex) and expanded IPv6 loopback/unspecified normalize & classify accurately", () => {
    // 198.51.100.42 in hex is c633:642a (198=0xc6, 51=0x33, 100=0x64, 42=0x2a)
    for (const mapped of [
      "::ffff:198.51.100.42",
      "::FFFF:198.51.100.42",
      "[::ffff:198.51.100.42%en0]",
      "::ffff:c633:642a",
      "[::FFFF:C633:642A%utun2]",
      "0:0:0:0:0:ffff:198.51.100.42",
      "0000:0000:0000:0000:0000:ffff:c633:642a",
    ]) {
      assert.equal(normalizeIpLiteral(mapped), DOC_PUBLIC_IP_A, `${mapped} must unwrap to ${DOC_PUBLIC_IP_A}`);
      assert.equal(isPrivateOrNonPublicIp(mapped), false, `${mapped} is a public RFC 5737 address`);
      const verdict = detectWebRtcProxyHairpin({
        localCandidateType: "srflx",
        remoteCandidateType: "srflx",
        localIp: DOC_PUBLIC_IP_A,
        remoteIp: mapped,
        iceRttMs: HAIRPIN_RTT_MS,
        relayRttMs: null,
      });
      assert.equal(verdict.isHairpin, true, `${mapped} paired with ${DOC_PUBLIC_IP_A} at 240ms must trigger hairpin`);
      assert.equal(verdict.reason, "same_public_srflx_high_rtt");
    }

    // Expanded IPv6 loopback, unspecified, and IPv4-mapped private (dotted & hex) MUST be private/non-public
    const privateMappedAndExpanded = [
      `::ffff:${makePrivateIpv4(192, 168, 1, 5)}`,
      "::ffff:c0a8:0105", // 192.168.1.5 in hex
      "0:0:0:0:0:ffff:0a00:0001", // 10.0.0.1 in hex
      "0:0:0:0:0:0:0:1",
      "0000:0000:0000:0000:0000:0000:0000:0001",
      "[0:0:0:0:0:0:0:1%lo0]",
      "0:0:0:0:0:0:0:0",
      "0000:0000:0000:0000:0000:0000:0000:0000",
      "::0:0:1",
    ];
    for (const priv of privateMappedAndExpanded) {
      assert.equal(isPrivateOrNonPublicIp(priv), true, `${priv} MUST be classified as private/non-public`);
      const verdict = detectWebRtcProxyHairpin({
        localCandidateType: "srflx",
        remoteCandidateType: "srflx",
        localIp: priv,
        remoteIp: priv,
        iceRttMs: HAIRPIN_RTT_MS,
        relayRttMs: null,
      });
      assert.equal(verdict.isHairpin, false, `${priv} must NEVER false-trigger same_public_srflx_high_rtt`);
    }
  });

  test("500-seed deterministic PBT: routing, hairpin, Portal eligibility & backoff invariants never break", () => {
    const publicPool = [DOC_PUBLIC_IP_A, DOC_PUBLIC_IP_B, "192.0.2.77", DOC_PUBLIC_IPV6_A, DOC_PUBLIC_IPV6_B];
    const privatePool = [
      makePrivateIpv4(10, 20, 30, 40),
      makePrivateIpv4(192, 168, 5, 12),
      makePrivateIpv4(172, 20, 1, 9),
      makePrivateIpv4(100, 88, 2, 1),
      makePrivateIpv4(198, 18, 0, 1),
      "fd7a:115c:a1e0::9",
    ];
    const safeReads: RpcMethod[] = ["files.read", "files.readChunk", "herdr.doc.get", "files.list", "session.events"];
    const nonReads: RpcMethod[] = ["terminal.send", "files.write", "agent.create"];

    for (let seed = 1; seed <= PBT_SEED_COUNT; seed += 1) {
      const rng = createPortalSimRng(0x5a17_b130 ^ seed);
      const relayKnown = rng() > 0.15;
      const relayRttMs = relayKnown ? Math.round(5 + rng() * 145) : null;
      const p2pRttMs = Math.round(2 + rng() * 520);
      const udpLossRate = rng() < 0.65 ? rng() * 0.015 : 0.02 + rng() * 0.98;
      const useSameIp = rng() < 0.35;
      const usePublicIp = rng() < 0.7;
      const pool = usePublicIp ? publicPool : privatePool;
      const localIp = pool[Math.floor(rng() * pool.length)]!;
      const remoteIp = useSameIp ? localIp : pool[Math.floor(rng() * pool.length)]!;
      const candTypes = ["srflx", "host", "prflx", "relay"] as const;
      const localType = rng() < 0.7 ? "srflx" : candTypes[Math.floor(rng() * candTypes.length)]!;
      const remoteType = rng() < 0.7 ? "srflx" : candTypes[Math.floor(rng() * candTypes.length)]!;

      const verdict = detectWebRtcProxyHairpin({
        localCandidateType: localType,
        remoteCandidateType: remoteType,
        localIp,
        remoteIp,
        iceRttMs: p2pRttMs,
        appRttMs: p2pRttMs,
        relayRttMs,
      });

      // Invariant 1: Same public srflx with RTT >= 100ms is ALWAYS hairpin
      if (localType === "srflx" && remoteType === "srflx" && localIp === remoteIp && !isPrivateOrNonPublicIp(localIp) && p2pRttMs >= WEBRTC_PROXY_HAIRPIN_MIN_RTT_MS) {
        assert.equal(verdict.isHairpin, true, `seed=${seed}: same public srflx >=100ms must be hairpin`);
        assert.equal(verdict.reason, "same_public_srflx_high_rtt");
      }

      // Invariant 2: Private IP pair with no relay RTT NEVER triggers same_public_srflx_high_rtt
      if (isPrivateOrNonPublicIp(localIp)) {
        assert.notEqual(verdict.reason, "same_public_srflx_high_rtt", `seed=${seed}: private IP must never trigger public srflx hairpin`);
      }

      // Invariant 3: Far slower than healthy Relay (>= max(120, round(relayRtt * 3))) is ALWAYS hairpin
      if (relayRttMs !== null && p2pRttMs >= Math.max(WEBRTC_PROXY_HAIRPIN_RELAY_FLOOR_MS, Math.round(relayRttMs * WEBRTC_PROXY_HAIRPIN_RELAY_RATIO))) {
        assert.equal(verdict.isHairpin, true, `seed=${seed}: ${p2pRttMs}ms vs ${relayRttMs}ms relay must be hairpin`);
      }

      // Invariant 4: Genuine domestic P2P (distinct IPs, 35..90ms, 0% loss) vs 12ms Relay is NEVER hairpin & ALWAYS Portal-eligible
      const domesticVerdict = detectWebRtcProxyHairpin({
        localCandidateType: "srflx",
        remoteCandidateType: "srflx",
        localIp: DOC_PUBLIC_IP_A,
        remoteIp: DOC_PUBLIC_IP_B,
        iceRttMs: 35 + Math.floor(rng() * 56),
        relayRttMs: FAST_RELAY_RTT_MS,
      });
      assert.equal(domesticVerdict.isHairpin, false, `seed=${seed}: domestic P2P must remain non-hairpin`);

      // Invariant 5: Interactive RTT threshold strictly monotonic & bounded
      const threshold = computeInteractiveRttThresholdMs(relayRttMs);
      if (relayRttMs !== null) {
        assert.ok(threshold >= WEBRTC_INTERACTIVE_RTT_FLOOR_WITH_RELAY_MS);
        assert.equal(threshold, Math.max(WEBRTC_INTERACTIVE_RTT_FLOOR_WITH_RELAY_MS, Math.round(relayRttMs * WEBRTC_INTERACTIVE_RTT_RELAY_MULTIPLIER)));
      } else {
        assert.equal(threshold, WEBRTC_INTERACTIVE_RTT_NO_RELAY_FALLBACK_MS);
      }

      // Invariant 6: Portal eligibility NEVER admits hairpin or >=2% UDP loss when Relay is healthy
      const portal = evaluatePortalWebRtcEligibility({
        open: true,
        burstProbeTimedOut: false,
        udpLossRate,
        rttMs: p2pRttMs,
        relayRttMs,
        relayHealthy: true,
        hairpin: verdict,
      });
      if (verdict.isHairpin || udpLossRate >= WEBRTC_PORTAL_MAX_UDP_LOSS_RATE || p2pRttMs > portal.maxRttMs) {
        assert.equal(portal.eligible, false, `seed=${seed}: ineligible link must never be admitted for Portal`);
      } else {
        assert.equal(portal.eligible, true, `seed=${seed}: healthy link must be admitted for Portal`);
      }

      // Invariant 7: Safe read RPCs always bounded <= 3s when Relay ready, 0 when degraded; non-reads untouched
      const reqMs = Math.round(500 + rng() * 25_000);
      const readMethod = safeReads[seed % safeReads.length]!;
      const nonReadMethod = nonReads[seed % nonReads.length]!;
      assert.ok(resolveReadRpcWebRtcTimeoutMs(readMethod, reqMs, true, false) <= WEBRTC_READ_FAILOVER_WITH_RELAY_MS);
      assert.equal(resolveReadRpcWebRtcTimeoutMs(readMethod, reqMs, true, true), 0);
      assert.equal(resolveReadRpcWebRtcTimeoutMs(nonReadMethod, reqMs, true, true), reqMs);

      // Invariant 8: Hairpin backoff monotonically non-decreasing in [300s, 1800s]
      const b1 = computeHairpinBackoffMs(1);
      const b2 = computeHairpinBackoffMs(2);
      const b3 = computeHairpinBackoffMs(3 + (seed % 10));
      assert.ok(b1 >= WEBRTC_HAIRPIN_BACKOFF_BASE_MS && b1 < b2 && b2 < b3 && b3 === 1_800_000);
    }
  });

  test("selectWebRtcStunUrls injects relayStunUrls into CN/primary pool only and NEVER mixes them into explicit global fallback", () => {
    assert.equal(resolveDefaultWebRtcStunPool({ timeZone: "Asia/Shanghai" }), "cn");
    assert.equal(resolveDefaultWebRtcStunPool({ timeZone: "America/New_York" }), "global");
    assert.equal(resolveDefaultWebRtcStunPool({ timeZone: "Asia/Shanghai", preferGlobal: true }), "global");

    const relayStun = ["STUN:RELAY.EXAMPLE.COM:3478", "stun:relay.example.com:3478"];
    const cnWithRelay = selectWebRtcStunUrls({ pool: "cn", relayStunUrls: relayStun });
    assert.equal(cnWithRelay[0], "stun:relay.example.com:3478");
    assert.equal(cnWithRelay.filter((u) => u === "stun:relay.example.com:3478").length, 1);
    for (const g of WEBRTC_STUN_URLS_GLOBAL) {
      assert.ok(!cnWithRelay.includes(g), `CN pool must never include overseas STUN ${g}`);
    }

    const defaultPrimary = selectWebRtcStunUrls({ timeZone: "Asia/Shanghai", relayStunUrls: relayStun });
    assert.equal(defaultPrimary[0], "stun:relay.example.com:3478");

    // Explicit global fallback MUST strictly exclude domestic relayStunUrls (single-UDP-socket isolation invariant)
    const explicitGlobal = selectWebRtcStunUrls({ pool: "global", relayStunUrls: relayStun });
    assert.deepEqual(explicitGlobal, WEBRTC_STUN_URLS_GLOBAL);
    assert.ok(!explicitGlobal.includes("stun:relay.example.com:3478"));

    const preferGlobal = selectWebRtcStunUrls({ preferGlobal: true, relayStunUrls: relayStun });
    assert.deepEqual(preferGlobal, WEBRTC_STUN_URLS_GLOBAL);
    assert.ok(!preferGlobal.includes("stun:relay.example.com:3478"));

    // Without relayStunUrls, preserves exact constant pool references
    assert.equal(selectWebRtcStunUrls({ pool: "cn" }), WEBRTC_STUN_URLS_CN);
    assert.equal(selectWebRtcStunUrls({ pool: "global" }), WEBRTC_STUN_URLS_GLOBAL);
  });
});
