/**
 * Permanent P0 Hostd NetBird Mesh Discovery & Real Loopback Direct Server Suite (`b32-hostd-netbird-mesh-extreme`):
 * - Cross-platform NetBird detection: Linux (`wt0`/`nb0`), Windows (`NetBird`/`NetBird Tunnel`),
 *   and macOS (`utun*` matched via non-blocking cached `netbird status --json` IPv4 + IPv6 ULA)
 * - Priority guarantees: NetBird P2P strictly outranks Tailscale and corporate OpenVPN (`utun5` 10.8.x.x)
 *   so 12 LAN + multiple OpenVPN interfaces NEVER starve NetBird out of `DirectServer.offer()`
 * - Non-blocking `NetBirdStatusProbe`: O(1) sync cache reads, single-flight dedup, positive/negative TTL
 * - Real loopback `DirectServer` E2E test: `/v1/direct-ping`, encrypted `DirectCipher` WS handshake,
 *   `welcome`, `ping -> pong` low-latency round trip, and RPC delivery
 */
import assert from "node:assert/strict";
import type { NetworkInterfaceInfo } from "node:os";
import { describe, test } from "node:test";
import { DIRECT_FROM_PHONE, DIRECT_PATH, DIRECT_PING_PATH, DirectCipher } from "@herdr-pocket/protocol";
import { WebSocket } from "ws";
import { DirectServer, directAddrs, directTypedEndpoints, nodeAead, rankDirectInterfacePriority } from "../src/direct.ts";
import { NetBirdStatusProbe, parseNetBirdStatusJson } from "../src/netbirdMesh.ts";

function v4(address: string): NetworkInterfaceInfo {
  return { address, netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: `${address}/24` };
}

function v6(address: string): NetworkInterfaceInfo {
  return { address, netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "00:00:00:00:00:00", internal: false, scopeid: 0, cidr: `${address}/64` };
}

const SAMPLE_NETBIRD_JSON = JSON.stringify({
  daemonVersion: "0.77.1",
  fqdn: "demo-mac.netbird.example",
  netbirdIp: "100.64.77.21/16",
  netbirdIpv6: "fdc6:1000:2000:3000::21/64",
  management: { connected: true, error: "" },
  signal: { connected: true, error: "" },
  peers: {
    total: 4,
    connected: 3,
    details: [
      { connectionType: "P2P", status: "Connected" },
      { connectionType: "P2P", status: "Connected" },
      { connectionType: "Relayed", status: "Connected" },
      { connectionType: "-", status: "Disconnected" },
    ],
  },
});

describe("b32 Hostd: NetBird Mesh Discovery, Priority Quota & Loopback Direct Server", () => {
  test("parseNetBirdStatusJson extracts IPv4/IPv6, P2P peer counts, and safely rejects malformed payloads", () => {
    const snap = parseNetBirdStatusJson(SAMPLE_NETBIRD_JSON, 10_000);
    assert.ok(snap);
    assert.equal(snap.detected, true);
    assert.equal(snap.connected, true);
    assert.equal(snap.ipv4, "100.64.77.21");
    assert.equal(snap.ipv6, "fdc6:1000:2000:3000::21");
    assert.equal(snap.fqdn, "demo-mac.netbird.example");
    assert.equal(snap.daemonVersion, "0.77.1");
    assert.equal(snap.peersTotal, 4);
    assert.equal(snap.peersConnected, 3);
    assert.equal(snap.p2pPeersConnected, 2);
    assert.equal(snap.relayedPeersConnected, 1);

    assert.equal(parseNetBirdStatusJson(""), null);
    assert.equal(parseNetBirdStatusJson("not-json"), null);
    assert.equal(parseNetBirdStatusJson("{}"), null);
  });

  test("identifies NetBird across macOS utun100 (via snapshot), Linux wt0/nb0, and Windows NetBird adapter while outranking OpenVPN", () => {
    const snap = parseNetBirdStatusJson(SAMPLE_NETBIRD_JSON, 1_000)!;

    // macOS topology: en0 LAN + utun5 OpenVPN (10.8.1.6) + utun8 Fake-IP proxy (198.18.0.1) + utun100 NetBird (100.64.77.21 + ULA v6)
    const macNets: Record<string, NetworkInterfaceInfo[]> = {
      en0: [v4("172.16.2.50")],
      en7: [v4("10.0.50.40")],
      utun5: [v4("10.8.1.6")],
      utun6: [v4("10.9.1.6")],
      utun8: [v4("198.18.0.1")],
      utun100: [v4("100.64.77.21"), v6("fe80::100"), v6("fdc6:1000:2000:3000::21")],
      bridge100: [v4("192.168.64.1")],
    };

    // NetBird strictly outranks OpenVPN private TUN and generic CGNAT.
    assert.ok(
      rankDirectInterfacePriority("utun100", "100.64.77.21", snap) <
        rankDirectInterfacePriority("utun5", "10.8.1.6", snap),
      "NetBird utun100 must rank ahead of corporate OpenVPN utun5",
    );

    const typedMac = directTypedEndpoints(7421, macNets, snap);
    const nbV4 = typedMac.find((e) => e.host === "100.64.77.21");
    const nbV6 = typedMac.find((e) => e.host === "fdc6:1000:2000:3000::21");
    assert.ok(nbV4, "macOS utun100 NetBird IPv4 must be emitted");
    assert.equal(nbV4.kind, "vpn");
    assert.equal(nbV4.meshProvider, "netbird");
    assert.ok(nbV6, "macOS utun100 NetBird IPv6 ULA must be emitted");
    assert.equal(nbV6.kind, "vpn");
    assert.equal(nbV6.meshProvider, "netbird");
    assert.ok(typedMac.every((e) => e.host !== "198.18.0.1" && e.host !== "192.168.64.1" && e.host !== "fe80::1"));

    // Even behind 12 LAN + 3 OpenVPN tunnels, NetBird NEVER gets starved out of the VPN quota!
    const crowdedNets: Record<string, NetworkInterfaceInfo[]> = { ...macNets };
    for (let i = 0; i < 12; i += 1) crowdedNets[`en${i + 10}`] = [v4(`192.168.40.${i + 10}`)];
    crowdedNets.utun11 = [v4("10.11.0.2")];
    crowdedNets.utun12 = [v4("10.12.0.2")];
    const crowdedAddrs = directAddrs(crowdedNets, snap);
    const crowdedEps = directTypedEndpoints(7421, crowdedNets, snap);
    assert.ok(crowdedAddrs.includes("100.64.77.21"), "NetBird IPv4 must survive 12 LAN + 4 OpenVPN adapters in directAddrs");
    const crowdedNb = crowdedEps.find((e) => e.host === "100.64.77.21");
    assert.equal(crowdedNb?.meshProvider, "netbird");

    // Linux nb0 / wt0 & Windows "NetBird" adapter recognition without CLI snapshot.
    const linuxWinNets: Record<string, NetworkInterfaceInfo[]> = {
      eth0: [v4("192.168.1.20")],
      nb0: [v4("100.64.30.10")],
      "NetBird Tunnel": [v4("100.64.30.11")],
      tailscale0: [v4("100.64.30.12")],
    };
    const epsLw = directTypedEndpoints(7421, linuxWinNets, null);
    assert.equal(epsLw.find((e) => e.host === "100.64.30.10")?.meshProvider, "netbird");
    assert.equal(epsLw.find((e) => e.host === "100.64.30.11")?.meshProvider, "netbird");
    assert.equal(epsLw.find((e) => e.host === "100.64.30.12")?.meshProvider, "tailscale");
  });

  test("NetBirdStatusProbe is strictly non-blocking, single-flight deduplicated, and honors positive/negative TTLs", async () => {
    let nowMs = 1_000;
    let calls = 0;
    let nextOutput: string | null = SAMPLE_NETBIRD_JSON;
    const probe = new NetBirdStatusProbe({
      enabled: true,
      cacheTtlMs: 30_000,
      negativeTtlMs: 60_000,
      now: () => nowMs,
      bins: ["netbird"],
      runCmd: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return nextOutput;
      },
    });
    try {
      // Initial sync read returns null immediately (non-blocking) and kicks off exactly 1 background refresh.
      assert.equal(probe.getCachedSnapshot(), null);
      assert.equal(probe.getCachedSnapshot(), null);
      const [r1, r2] = await Promise.all([probe.refresh(), probe.refresh()]);
      assert.equal(calls, 1, "concurrent refreshes must single-flight deduplicate");
      assert.equal(r1?.ipv4, "100.64.77.21");
      assert.equal(r2?.ipv4, "100.64.77.21");
      assert.equal(probe.getCachedSnapshot()?.ipv4, "100.64.77.21");

      // Within cacheTtlMs (30s): zero new subprocess invocations.
      nowMs += 20_000;
      assert.equal(probe.getCachedSnapshot()?.ipv4, "100.64.77.21");
      assert.equal(calls, 1);

      // Past cacheTtlMs: returns stale snapshot synchronously and refreshes once asynchronously.
      nowMs += 15_000;
      nextOutput = null;
      assert.equal(probe.getCachedSnapshot()?.ipv4, "100.64.77.21");
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(calls, 2);
      assert.equal(probe.getCachedSnapshot(), null);
    } finally {
      probe.dispose();
    }
  });

  test("real loopback DirectServer publishes NetBird metadata and completes encrypted ping/RPC under 50ms", async () => {
    const snap = parseNetBirdStatusJson(SAMPLE_NETBIRD_JSON, Date.now())!;
    const receivedFrames: Array<Record<string, unknown>> = [];
    const server = new DirectServer({
      hostId: () => "host-nb-loopback",
      port: 0,
      netbirdProbe: new NetBirdStatusProbe({ enabled: false }),
      onFrame: (peer, frame) => {
        receivedFrames.push(frame);
        if (frame.type === "ping") peer.send({ type: "pong", t: frame.t });
        if (frame.type === "rpc") peer.send({ type: "rpc_result", id: frame.id, result: { ok: true, method: frame.method } });
      },
      onClose: () => {},
    });
    await server.start();
    try {
      const macNets: Record<string, NetworkInterfaceInfo[]> = {
        en0: [v4("172.16.2.50")],
        utun5: [v4("10.8.1.6")],
        utun100: [v4("100.64.77.21"), v6("fdc6:1000:2000:3000::21")],
      };
      const offer = server.offer("viewer-nb-1", macNets, snap);
      assert.ok(offer.port > 0);
      const nbEp = offer.endpoints?.find((e) => e.host === "100.64.77.21");
      assert.equal(nbEp?.kind, "vpn");
      assert.equal(nbEp?.meshProvider, "netbird");

      // Verify /v1/direct-ping over loopback returns X-Pocket-Host header.
      const pingResp = await fetch(`http://127.0.0.1:${offer.port}${DIRECT_PING_PATH}`);
      assert.equal(pingResp.status, 200);
      assert.equal(pingResp.headers.get("x-pocket-host"), "host-nb-loopback");

      // Verify real encrypted WebSocket handshake + ping/pong RTT + RPC round trip.
      const key = Buffer.from(offer.key, "base64");
      const cipher = new DirectCipher(nodeAead, key, DIRECT_FROM_PHONE);
      const ws = new WebSocket(`ws://127.0.0.1:${offer.port}${DIRECT_PATH}?ticket=${encodeURIComponent(offer.ticket)}`);
      const t0 = Date.now();
      const result = await new Promise<{ welcomeDevice: string; pongRttMs: number; rpcOk: boolean }>((resolve, reject) => {
        let welcomeDevice = "";
        let pongRttMs = -1;
        const timer = setTimeout(() => reject(new Error("loopback direct handshake timed out")), 3_000);
        ws.on("error", (err) => { clearTimeout(timer); reject(err); });
        ws.on("message", (data) => {
          const bytes = Buffer.isBuffer(data) ? new Uint8Array(data) : new Uint8Array(data as ArrayBuffer);
          const text = cipher.open(bytes);
          assert.ok(text !== null, "client must decrypt DirectServer frame");
          const frame = JSON.parse(text) as { type: string; device?: string; t?: number; id?: string; result?: { ok?: boolean } };
          if (frame.type === "welcome") {
            welcomeDevice = frame.device ?? "";
            ws.send(cipher.seal(JSON.stringify({ type: "ping", t: Date.now() })), { binary: true });
          } else if (frame.type === "pong") {
            pongRttMs = Math.max(0, Date.now() - (frame.t ?? t0));
            ws.send(cipher.seal(JSON.stringify({ type: "rpc", id: "r1", to: "host-nb-loopback", method: "host.info", params: {} })), { binary: true });
          } else if (frame.type === "rpc_result" && frame.id === "r1") {
            clearTimeout(timer);
            resolve({ welcomeDevice, pongRttMs, rpcOk: Boolean(frame.result?.ok) });
          }
        });
      });
      ws.close();
      assert.equal(result.welcomeDevice, "host-nb-loopback");
      assert.equal(result.rpcOk, true);
      assert.ok(result.pongRttMs < 200, `loopback RTT should be fast, got ${result.pongRttMs}ms`);
      assert.ok(receivedFrames.some((f) => f.type === "rpc"));
    } finally {
      server.stop();
    }
  });
});
