/**
 * Permanent P0 Protocol Regression Suite (Track 1 `TICK-B17-NATIVE-P2P-FAST-DIRECT`):
 * - Named protocol constants (zero magic numbers)
 * - DirectOffer backward compatibility (legacy `addrs + port` vs modern `endpoints` + `udpPunch`)
 * - Endpoint validation & filtering (drops Fake-IP 198.18.0.0/15, link-local 169.254.0.0/16, bad ports)
 * - Route classification, Chinese labels, symmetric NAT port spray bounds, priority ladder, and traffic metering
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DIRECT_PORTMAP_LEASE_SECS,
  DIRECT_PORTMAP_RENEW_FRACTION,
  DIRECT_TRANSPORT_ROUTE_PRIORITY,
  DIRECT_UDP_CIPHER_AES256GCM,
  DIRECT_UDP_CIPHER_CHACHA20,
  DIRECT_UDP_DNS_BYPASS_RESOLVERS,
  DIRECT_UDP_DNS_PORT,
  DIRECT_UDP_IDLE_TIMEOUT_MS,
  DIRECT_UDP_KEEPALIVE_MS,
  DIRECT_UDP_MAX_ENDPOINTS,
  DIRECT_UDP_MAX_PACKET_BYTES,
  DIRECT_UDP_PUNCH_TOTAL_TIMEOUT_MS,
  DIRECT_UDP_PUNCH_WAVES,
  DIRECT_UDP_PUNCH_WAVE_INTERVAL_MS,
  DIRECT_UDP_REPLAY_WINDOW_SIZE,
  TransportTraffic,
  buildDirectTransportLadder,
  classifyDirectRouteKind,
  computeSymmetricNatSprayPorts,
  formatDirectRouteLabel,
  isFakeIpDirectHost,
  isLinkLocalDirectHost,
  isPublicRoutableIpv4,
  isRfc1918PrivateIpv4,
  sanitizeDirectEndpoints,
  sanitizeDirectUdpEndpoints,
  type DirectOffer,
} from "../src/index.ts";

describe("P0 Track 1: Direct P2P Protocol Contract & Constants", () => {
  test("exports all canonical named protocol constants with exact expected invariants", () => {
    assert.equal(DIRECT_UDP_PUNCH_WAVES, 10);
    assert.equal(DIRECT_UDP_PUNCH_WAVE_INTERVAL_MS, 120);
    assert.equal(DIRECT_UDP_PUNCH_TOTAL_TIMEOUT_MS, 3_500);
    assert.equal(DIRECT_UDP_KEEPALIVE_MS, 10_000);
    assert.equal(DIRECT_UDP_IDLE_TIMEOUT_MS, 35_000);
    assert.equal(DIRECT_PORTMAP_LEASE_SECS, 3_600);
    assert.equal(DIRECT_PORTMAP_RENEW_FRACTION, 0.5);
    assert.equal(DIRECT_UDP_MAX_PACKET_BYTES, 1_200);
    assert.equal(DIRECT_UDP_REPLAY_WINDOW_SIZE, 64);
    assert.equal(DIRECT_UDP_DNS_PORT, 53);
    assert.deepEqual([...DIRECT_UDP_DNS_BYPASS_RESOLVERS], ["223.5.5.5", "119.29.29.29"]);
    assert.ok(DIRECT_UDP_PUNCH_WAVES * DIRECT_UDP_PUNCH_WAVE_INTERVAL_MS < DIRECT_UDP_PUNCH_TOTAL_TIMEOUT_MS);
    assert.ok(DIRECT_UDP_KEEPALIVE_MS < DIRECT_UDP_IDLE_TIMEOUT_MS);
  });

  test("preserves 100% DirectOffer backward compatibility while sanitizing modern endpoints and UDP offers", () => {
    const legacyOffer: DirectOffer = {
      port: 7421,
      addrs: ["10.0.50.40", "100.77.12.34"],
      ticket: "tkt-legacy",
      key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      expiresAt: Date.now() + 60_000,
    };
    const mergedLegacy = sanitizeDirectEndpoints(legacyOffer.endpoints, legacyOffer.addrs, legacyOffer.port);
    assert.deepEqual(mergedLegacy, [
      { host: "10.0.50.40", port: 7421, kind: "lan" },
      { host: "100.77.12.34", port: 7421, kind: "vpn" },
    ]);

    const modernOffer: DirectOffer = {
      ...legacyOffer,
      endpoints: [
        { host: "198.18.0.1", port: 7421, kind: "lan" }, // Fake-IP TUN -> dropped
        { host: "169.254.102.212", port: 7421, kind: "lan" }, // link-local -> dropped
        { host: "203.0.113.42", port: 47421, kind: "mapped_public" },
        { host: "10.0.50.40", port: 0, kind: "lan" }, // invalid port -> dropped
        { host: "bad host/path", port: 7421, kind: "public" }, // unsafe chars -> dropped
        { host: "100.77.12.34", port: 7421, kind: "vpn" },
      ],
      udpPunch: {
        port: 47422,
        sessionToken: "sess-abc",
        publicEndpoints: [
          { host: "198.19.0.5", port: 47422 },
          { host: "203.0.113.42", port: 47422 },
          { host: "203.0.113.42", port: 47422 }, // duplicate
          { host: "169.254.1.2", port: 47422 },
        ],
      },
    };
    const sanitizedTcp = sanitizeDirectEndpoints(modernOffer.endpoints, modernOffer.addrs, modernOffer.port);
    assert.deepEqual(sanitizedTcp, [
      { host: "10.0.50.40", port: 7421, kind: "lan" },
      { host: "100.77.12.34", port: 7421, kind: "vpn" },
      { host: "203.0.113.42", port: 47421, kind: "mapped_public" },
    ]);
    assert.deepEqual(sanitizeDirectUdpEndpoints(modernOffer.udpPunch?.publicEndpoints), [
      { host: "203.0.113.42", port: 47422 },
    ]);

    // Capped at DIRECT_UDP_MAX_ENDPOINTS.
    const many = Array.from({ length: 20 }, (_, i) => ({ host: `10.0.1.${i + 1}`, port: 7421, kind: "lan" as const }));
    assert.equal(sanitizeDirectEndpoints(many).length, DIRECT_UDP_MAX_ENDPOINTS);
  });

  test("classifies IP ranges, route kinds, Chinese route labels, symmetric NAT spray, priority ladder, and traffic accounting", () => {
    assert.equal(isFakeIpDirectHost("198.18.0.1"), true);
    assert.equal(isFakeIpDirectHost("198.19.12.34"), true);
    assert.equal(isFakeIpDirectHost("198.51.100.1"), false);
    assert.equal(isLinkLocalDirectHost("169.254.102.212"), true);
    assert.equal(isLinkLocalDirectHost("fe80::1"), true);
    assert.equal(isRfc1918PrivateIpv4("10.0.50.40"), true);
    assert.equal(isRfc1918PrivateIpv4("172.16.0.1"), true);
    assert.equal(isRfc1918PrivateIpv4("192.168.1.20"), true);
    assert.equal(isRfc1918PrivateIpv4("203.0.113.1"), false);
    assert.equal(isPublicRoutableIpv4("203.0.113.42"), true);
    assert.equal(isPublicRoutableIpv4("100.77.12.34"), false);
    assert.equal(isPublicRoutableIpv4("198.18.0.1"), false);

    assert.equal(classifyDirectRouteKind("127.0.0.1"), "local");
    assert.equal(classifyDirectRouteKind("10.0.50.40"), "lan-p2p");
    assert.equal(classifyDirectRouteKind("100.77.12.34"), "vpn-p2p");
    // Legacy bare-IP 2-arg contract: without explicit endpointKind, non-CGNAT non-loopback IPv4 stays lan-p2p.
    assert.equal(classifyDirectRouteKind("100.63.255.255"), "lan-p2p");
    assert.equal(classifyDirectRouteKind("100.128.0.1"), "lan-p2p");
    assert.equal(classifyDirectRouteKind("192.0.2.42"), "lan-p2p");
    assert.equal(classifyDirectRouteKind("198.51.100.8"), "lan-p2p");
    assert.equal(classifyDirectRouteKind("203.0.113.42", { endpointKind: "mapped_public" }), "mapped-tcp-p2p");
    assert.equal(classifyDirectRouteKind("203.0.113.42", { endpointKind: "public" }), "mapped-tcp-p2p");
    assert.equal(classifyDirectRouteKind("203.0.113.42", { transportKind: "udp" }), "native-udp-p2p");
    assert.equal(classifyDirectRouteKind("203.0.113.42", { transportKind: "webrtc" }), "webrtc-p2p");

    assert.equal(formatDirectRouteLabel("mapped-tcp-p2p").label, "直连(路由器映射)");
    assert.equal(formatDirectRouteLabel("native-udp-p2p").label, "直连(UDP穿透)");
    assert.equal(formatDirectRouteLabel("relay").label, "中继转发");

    // Symmetric NAT spray bounds at edges (1 & 65535) and center.
    assert.deepEqual(computeSymmetricNatSprayPorts(40000, 2), [40000, 40001, 39999, 40002, 39998]);
    assert.deepEqual(computeSymmetricNatSprayPorts(1, 2), [1, 2, 3]);
    assert.deepEqual(computeSymmetricNatSprayPorts(65535, 2), [65535, 65534, 65533]);
    assert.deepEqual(computeSymmetricNatSprayPorts(0, 2), []);

    // Priority ladder strictly respects local -> lan -> vpn -> mapped-tcp -> native-udp -> webrtc -> relay.
    const ladder = buildDirectTransportLadder(
      {
        port: 7421,
        addrs: ["10.0.50.40", "100.77.12.34"],
        endpoints: [{ host: "203.0.113.42", port: 47421, kind: "mapped_public" }],
        udpPunch: { port: 47422, sessionToken: "tok-1" },
      },
      { hasNativeUdp: true, hasWebRtc: true },
    );
    assert.deepEqual(ladder, ["lan-p2p", "vpn-p2p", "mapped-tcp-p2p", "native-udp-p2p", "webrtc-p2p", "relay"]);
    for (let i = 1; i < ladder.length; i += 1) {
      assert.ok(DIRECT_TRANSPORT_ROUTE_PRIORITY[ladder[i - 1]!] < DIRECT_TRANSPORT_ROUTE_PRIORITY[ladder[i]!]);
    }
    assert.deepEqual(buildDirectTransportLadder(null, { preferLoopback: true, hasWebRtc: true }), ["local", "relay"]);
    assert.deepEqual(buildDirectTransportLadder({ port: 7421, addrs: ["10.0.0.2"] }, { httpsBrowser: true, hasWebRtc: true }), ["webrtc-p2p", "relay"]);

    // Traffic metering accounts new routes as off-relay bytes.
    const meter = new TransportTraffic();
    meter.addBytes("mapped-tcp-p2p", "rx", 1024);
    meter.addBytes("native-udp-p2p", "tx", 2048);
    meter.addBytes("relay", "rx", 512);
    const snap = meter.snapshot();
    assert.equal(snap.routes["mapped-tcp-p2p"].rx, 1024);
    assert.equal(snap.routes["native-udp-p2p"].tx, 2048);
    assert.equal(snap.offRelayBytes, 3072);
    assert.equal(snap.relayBytes, 512);
    assert.equal(DIRECT_UDP_CIPHER_CHACHA20, 1);
    assert.equal(DIRECT_UDP_CIPHER_AES256GCM, 2);
    for (const k of ["local", "lan-p2p", "vpn-p2p", "mapped-tcp-p2p", "native-udp-p2p", "webrtc-p2p", "relay"] as const) {
      assert.equal(/P2P/i.test(formatDirectRouteLabel(k).label), false);
      assert.equal(/P2P/i.test(formatDirectRouteLabel(k).shortLabel), false);
    }
  });
});
