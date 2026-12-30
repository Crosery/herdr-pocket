/**
 * Permanent P0 Protocol Property & Counterexample Suite (`t092-direct-p2p-vpn-race`):
 * - NetBird (`wt*`, `netbird*`) + WireGuard/overlay (`utun*`, `wg*`, `zt*`, `tailscale*`) recognition
 * - CGNAT `100.64.0.0/10` mislabeled as `"lan"` ALWAYS normalizes to `"vpn"`
 * - Seeded property tests: `sanitizeDirectEndpoints` NEVER lets 8..20 LAN adapters starve VPN or mapped endpoints
 * - Seeded property tests: `planFirstBatchDirectRace` always places both LAN and VPN in `firstBatch` (`delayMs = 0`)
 *   under `auto`, puts VPN strictly first under `tailnet_only`, excludes VPN under `no_tailnet`, and returns empty under `relay_only`
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DIRECT_ENDPOINT_MIN_MAPPED_QUOTA,
  DIRECT_ENDPOINT_MIN_VPN_QUOTA,
  DIRECT_FIRST_BATCH_MAX_CONCURRENT,
  DIRECT_LAN_PREFERENCE_GRACE_MS,
  classifyDirectEndpointKind,
  classifyDirectRouteKind,
  formatDirectRouteLabel,
  isMeshVpnInterfaceName,
  isVpnDirectInterfaceName,
  planFirstBatchDirectRace,
  sanitizeDirectEndpoints,
  type DirectEndpoint,
} from "../src/index.ts";

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
}

describe("t092 Protocol NetBird/VPN-P2P quota & first-batch race invariants", () => {
  test("recognizes NetBird and overlay VPN interface names while rejecting physical LAN interfaces", () => {
    for (const vpnIface of ["wt0", "wt1", "netbird0", "netbird-mesh", "utun4", "tailscale0", "wg0", "zt0"]) {
      assert.equal(isVpnDirectInterfaceName(vpnIface), true, `expected VPN iface: ${vpnIface}`);
    }
    for (const meshIface of ["wt0", "netbird0", "tailscale0", "wg0", "zt0"]) {
      assert.equal(isMeshVpnInterfaceName(meshIface), true, `expected mesh VPN iface: ${meshIface}`);
    }
    for (const physIface of ["en0", "en7", "eth0", "wlan0", "lo0", "bridge0"]) {
      assert.equal(isVpnDirectInterfaceName(physIface), false, `unexpected VPN iface: ${physIface}`);
      assert.equal(isMeshVpnInterfaceName(physIface), false, `unexpected mesh iface: ${physIface}`);
    }
    assert.equal(formatDirectRouteLabel("vpn-p2p").label, "VPN 直连");
    assert.equal(DIRECT_LAN_PREFERENCE_GRACE_MS, 25);
  });

  test("CGNAT 100.64.0.0/10 ALWAYS classifies as vpn even if peer mislabels it as lan", () => {
    for (const ip of ["100.64.0.1", "100.88.12.34", "100.127.255.254"]) {
      assert.equal(classifyDirectEndpointKind(ip, "lan"), "vpn");
      assert.equal(classifyDirectEndpointKind(ip, undefined), "vpn");
      assert.equal(classifyDirectRouteKind(ip, { transportKind: "ws", endpointKind: "lan" }), "vpn-p2p");
    }
    // Non-CGNAT custom RFC1918 mesh VPN explicitly tagged "vpn" stays "vpn".
    assert.equal(classifyDirectEndpointKind("10.220.0.5", "vpn"), "vpn");
    assert.equal(classifyDirectEndpointKind("192.168.1.5", "lan"), "lan");
  });

  test("seeded property: sanitizeDirectEndpoints preserves VPN and mapped quotas across 0..20 LAN addresses", () => {
    const rand = lcg(0x57a1c0de);
    for (let trial = 0; trial < 40; trial += 1) {
      const lanCount = rand() % 21;
      const vpnCount = 1 + (rand() % 3);
      const hasMapped = (rand() & 1) === 1;
      const port = 9000 + (rand() % 1000);
      const lanEps: DirectEndpoint[] = Array.from({ length: lanCount }, (_, i) => ({
        host: `192.168.${1 + Math.floor(i / 200)}.${10 + (i % 200)}`,
        port,
        kind: "lan",
      }));
      const vpnAddrs = Array.from({ length: vpnCount }, (_, i) => `100.${64 + (i % 60)}.${1 + (trial % 200)}.${10 + i}`);
      const mappedEps: DirectEndpoint[] = hasMapped ? [{ host: "203.0.113.55", port: port + 1, kind: "mapped_public" }] : [];

      // Mixed-version scenario: modern `endpoints` only holds LAN (+optional mapped), legacy `addrs` carries VPN.
      const out = sanitizeDirectEndpoints([...lanEps, ...mappedEps], vpnAddrs, port);
      assert.ok(out.length <= 8, `trial=${trial}: must respect max 8 endpoints`);

      const outVpns = out.filter((e) => e.kind === "vpn");
      const expectedVpn = Math.min(vpnCount, DIRECT_ENDPOINT_MIN_VPN_QUOTA);
      assert.ok(
        outVpns.length >= expectedVpn,
        `trial=${trial} lanCount=${lanCount} vpnCount=${vpnCount}: got ${outVpns.length} VPNs, expected >= ${expectedVpn}`,
      );
      if (hasMapped) {
        const outMapped = out.filter((e) => e.kind === "mapped_public");
        assert.ok(
          outMapped.length >= DIRECT_ENDPOINT_MIN_MAPPED_QUOTA,
          `trial=${trial} lanCount=${lanCount}: mapped endpoint dropped`,
        );
      }
    }
  });

  test("seeded property: planFirstBatchDirectRace places LAN + VPN concurrently in firstBatch and strictly honors preferences", () => {
    const rand = lcg(0x92f1a2b3);
    for (let trial = 0; trial < 30; trial += 1) {
      const lanCount = 1 + (rand() % 6);
      const vpnCount = 1 + (rand() % 3);
      const endpoints: DirectEndpoint[] = [
        ...Array.from({ length: lanCount }, (_, i): DirectEndpoint => ({
          host: `192.168.40.${10 + i}`,
          port: 9443,
          kind: "lan",
        })),
        ...Array.from({ length: vpnCount }, (_, i): DirectEndpoint => ({
          host: `100.70.${trial}.${10 + i}`,
          port: 9443,
          kind: "vpn",
        })),
      ];

      const autoPlan = planFirstBatchDirectRace(endpoints, { preference: "auto" });
      assert.ok(autoPlan.firstBatch.length <= DIRECT_FIRST_BATCH_MAX_CONCURRENT);
      assert.ok(autoPlan.firstBatch.some((e) => e.kind === "lan"), `trial=${trial}: auto firstBatch missing LAN`);
      assert.ok(autoPlan.firstBatch.some((e) => e.kind === "vpn"), `trial=${trial}: auto firstBatch missing VPN`);
      assert.equal(autoPlan.firstBatch.length + autoPlan.overflow.length, endpoints.length);

      const vpnPrefPlan = planFirstBatchDirectRace(endpoints, { preference: "tailnet_only" });
      assert.equal(vpnPrefPlan.firstBatch[0]?.kind, "vpn", `trial=${trial}: tailnet_only must lead with VPN`);

      const noVpnPlan = planFirstBatchDirectRace(endpoints, { preference: "no_tailnet" });
      assert.ok([...noVpnPlan.firstBatch, ...noVpnPlan.overflow].every((e) => e.kind !== "vpn"), `trial=${trial}: no_tailnet leaked VPN`);

      const relayOnlyPlan = planFirstBatchDirectRace(endpoints, { preference: "relay_only" });
      assert.deepEqual(relayOnlyPlan, { firstBatch: [], overflow: [], hasLanInFirstBatch: false, hasVpnInFirstBatch: false });
    }
  });
});
