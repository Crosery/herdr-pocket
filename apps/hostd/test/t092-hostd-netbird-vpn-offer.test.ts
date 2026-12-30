/**
 * Permanent P0 Regression & Property Suite (`t092-hostd-netbird-vpn-offer`):
 * - NetBird / WireGuard / overlay VPN interfaces (`wt*`, `netbird*`, `utun*`) recognized across
 *   `directAddrs`, `directTypedEndpoints`, `webrtcAntiTun`, and `directIpv6`
 * - Quota preservation: 8..16 LAN adapters NEVER starve reachable VPN addresses out of `directAddrs`
 *   or `directTypedEndpoints` (covers `offer-8`, `offer-12`, and custom RFC1918 mesh subnets)
 * - `DirectServer.offer()` emits typed `endpoints` preserving `kind: "vpn"` for NetBird interfaces
 */
import assert from "node:assert/strict";
import type { NetworkInterfaceInfo } from "node:os";
import { describe, test } from "node:test";
import { DIRECT_ENDPOINT_MIN_VPN_QUOTA } from "@herdr-pocket/protocol";
import { DirectServer, directAddrs, directTypedEndpoints, isPhysicalLanInterface } from "../src/direct.ts";
import { isExcludedIpv6Interface } from "../src/directIpv6.ts";
import { classifyHostNetworkInterfaces } from "../src/webrtcAntiTun.ts";

function ipv4(address: string): NetworkInterfaceInfo {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal: false,
    cidr: `${address}/24`,
  };
}

function buildLanMap(count: number, extra: Record<string, NetworkInterfaceInfo[]> = {}): Record<string, NetworkInterfaceInfo[]> {
  const nets: Record<string, NetworkInterfaceInfo[]> = {};
  for (let i = 0; i < count; i += 1) {
    nets[`en${i}`] = [ipv4(`192.168.${10 + Math.floor(i / 200)}.${10 + (i % 200)}`)];
  }
  return { ...nets, ...extra };
}

describe("t092 hostd NetBird / VPN-P2P offer & interface classification", () => {
  test("recognizes NetBird wt0/netbird0 across directAddrs, directTypedEndpoints, webrtcAntiTun, and directIpv6", () => {
    const nets = {
      en0: [ipv4("192.168.50.12")],
      wt0: [ipv4("100.64.22.9")],
      netbird0: [ipv4("10.220.4.8")],
    };

    assert.equal(isPhysicalLanInterface("en0"), true);
    assert.equal(isPhysicalLanInterface("wt0"), false);
    assert.equal(isPhysicalLanInterface("netbird0"), false);

    assert.equal(isExcludedIpv6Interface("wt0"), true);
    assert.equal(isExcludedIpv6Interface("netbird0"), true);
    assert.equal(isExcludedIpv6Interface("en0"), false);

    const classified = classifyHostNetworkInterfaces(nets);
    assert.deepEqual(classified.physicalLan.map((c) => c.address), ["192.168.50.12"]);
    assert.ok(classified.meshVpn.some((c) => c.address === "100.64.22.9"));
    assert.ok(classified.meshVpn.some((c) => c.address === "10.220.4.8"));
    assert.equal(classified.hasMeshVpn, true);
    assert.deepEqual(classified.proxyTun, []);

    const typed = directTypedEndpoints(9443, nets);
    const byHost = new Map(typed.map((e) => [e.host, e.kind]));
    assert.equal(byHost.get("192.168.50.12"), "lan");
    assert.equal(byHost.get("100.64.22.9"), "vpn");
    assert.equal(byHost.get("10.220.4.8"), "vpn");
  });

  test("property: 0..16 LAN interfaces NEVER starve NetBird/CGNAT VPN out of directAddrs or directTypedEndpoints", () => {
    for (const lanCount of [0, 1, 2, 4, 7, 8, 12, 16]) {
      const nets = buildLanMap(lanCount, {
        wt0: [ipv4("100.64.18.42")],
        utun7: [ipv4("100.64.18.43")],
      });
      const addrs = directAddrs(nets);
      const endpoints = directTypedEndpoints(9555, nets);
      assert.ok(addrs.length <= 8, `lanCount=${lanCount}: addrs exceeds 8`);
      assert.ok(endpoints.length <= 8, `lanCount=${lanCount}: endpoints exceeds 8`);
      assert.ok(addrs.includes("100.64.18.42"), `lanCount=${lanCount}: wt0 VPN dropped from directAddrs`);
      assert.ok(addrs.includes("100.64.18.43"), `lanCount=${lanCount}: second VPN dropped from directAddrs`);
      const vpnEps = endpoints.filter((e) => e.kind === "vpn");
      assert.equal(vpnEps.length, DIRECT_ENDPOINT_MIN_VPN_QUOTA, `lanCount=${lanCount}: expected ${DIRECT_ENDPOINT_MIN_VPN_QUOTA} VPN endpoints`);
      assert.ok(vpnEps.some((e) => e.host === "100.64.18.42"));
      assert.ok(vpnEps.some((e) => e.host === "100.64.18.43"));
    }
  });

  test("DirectServer.offer() preserves NetBird VPN typed endpoints even behind 12 LAN adapters", async () => {
    const server = new DirectServer({
      hostId: () => "host-netbird-demo",
      port: 0,
      onFrame: () => {},
      onClose: () => {},
    });
    await server.start();
    try {
      const nets = buildLanMap(12, { wt0: [ipv4("100.64.77.5")] });
      const offer = server.offer("viewer-demo", nets);
      assert.ok(offer.port > 0);
      assert.ok(offer.addrs.includes("100.64.77.5"), "offer.addrs must retain NetBird VPN IP behind 12 LANs");
      assert.ok(Array.isArray(offer.endpoints) && offer.endpoints.length > 0);
      const vpnEp = offer.endpoints!.find((e) => e.host === "100.64.77.5");
      assert.ok(vpnEp, "offer.endpoints must include NetBird VPN endpoint");
      assert.equal(vpnEp.kind, "vpn");
      assert.equal(vpnEp.port, offer.port);
    } finally {
      await server.stop();
    }
  });
});
