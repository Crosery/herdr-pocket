/**
 * Permanent P0 Regression & End-to-End Suite (Track 1 `TICK-B13-ANTI-TUN-P2P`):
 * - Host interface classification matrix: physical NICs (`en0`/`en7`/`eth0`/`wlan0`),
 *   mesh VPN (`100.64.0.0/10`), proxy Fake-IP TUN (`198.18.0.0/15` + tunnel-only `utun*`),
 *   virtual bridges (`bridge100`/`docker0`/`veth*`/`vmnet*`), and link-local (`169.254.0.0/16`)
 * - Automatic failover from dead primary STUN to live backup STUN + TTL caching
 * - Live local UDP STUN reflector verifying explicit physical-NIC bind bypasses Fake-IP TUN
 * - Clean `0.0.0.0` fallback when all physical NICs are offline/unreachable or when global pool is requested
 * - End-to-end `WebRtcDirectServer` gathering with `setRelayStunUrls` + 100% backward compatibility
 */
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { networkInterfaces, tmpdir } from "node:os";
import { describe, test } from "node:test";
import { RTCPeerConnection } from "werift";
import { WEBRTC_RPC_CHANNEL } from "@herdr-pocket/protocol";
import { directAddrs, isPhysicalLanInterface } from "../src/direct.ts";
import { PortalFileTicketStore } from "../src/portal/p2pFiles.ts";
import { ChunkedPutManager } from "../src/put.ts";
import {
  WebRtcDirectServer,
  hasTunOrVpnInterface,
  selectSinglePhysicalIceInterfaceAddresses,
  selectWebRtcIceInterfaceAddresses,
} from "../src/webrtc.ts";
import {
  ANTI_TUN_PROBE_CACHE_TTL_MS,
  classifyHostNetworkInterfaces,
  clearAntiTunProbeCache,
  probePhysicalNicStunReflexive,
  resolveAntiTunIceInterfaceAddresses,
  type HostInterfaceMap,
} from "../src/webrtcAntiTun.ts";

/** Local RFC 5389 UDP Binding responder (returns RFC 5737 TEST-NET address, never touches public network). */
async function startLocalStunFixture(bindHost: string, opts: { respond: boolean; mappedIp?: string; mappedPort?: number }) {
  const socket = createSocket("udp4");
  const receivedFrom: Array<{ address: string; port: number }> = [];
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, bindHost, () => resolve());
  });
  const mappedParts = (opts.mappedIp ?? "203.0.113.42").split(".").map(Number);
  const mappedInt = (((mappedParts[0]! << 24) | (mappedParts[1]! << 16) | (mappedParts[2]! << 8) | mappedParts[3]!) >>> 0);
  socket.on("message", (pkt, rinfo) => {
    receivedFrom.push({ address: rinfo.address, port: rinfo.port });
    if (!opts.respond || pkt.length < 20 || pkt.readUInt16BE(0) !== 0x0001 || pkt.readUInt32BE(4) !== 0x2112a442) return;
    const reply = Buffer.alloc(32);
    reply.writeUInt16BE(0x0101, 0);
    reply.writeUInt16BE(12, 2);
    pkt.copy(reply, 4, 4, 20);
    reply.writeUInt16BE(0x0020, 20);
    reply.writeUInt16BE(8, 22);
    reply[25] = 1;
    reply.writeUInt16BE(((opts.mappedPort ?? rinfo.port) ^ 0x2112) & 0xffff, 26);
    reply.writeUInt32BE((mappedInt ^ 0x2112a442) >>> 0, 28);
    socket.send(reply, rinfo.port, rinfo.address);
  });
  const port = socket.address().port;
  return {
    port,
    url: `stun:${bindHost}:${port}`,
    receivedFrom,
    close: () => new Promise<void>((resolve) => { try { socket.close(() => resolve()); } catch { resolve(); } }),
  };
}

function findRealPhysicalIpv4(): { name: string; address: string } | null {
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (!entries || !isPhysicalLanInterface(name)) continue;
    for (const e of entries) {
      if (!e || e.internal || !(e.family === "IPv4" || (e.family as unknown) === 4)) continue;
      const ip = e.address.trim();
      if (ip && !ip.startsWith("127.") && !ip.startsWith("169.254.") && !/^198\.(?:18|19)\./.test(ip)) {
        return { name, address: ip };
      }
    }
  }
  return null;
}

describe("P0 Track 1: Anti-TUN Physical-NIC STUN/ICE Gathering", () => {
  test("classifies physical NICs, mesh VPN (100.64.0.0/10), proxy Fake-IP TUN (198.18.0.0/15), and virtual bridges accurately", () => {
    const matrix: HostInterfaceMap = {
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      en0: [
        { address: "169.254.10.2", family: "IPv4", internal: false },
        { address: "198.51.100.10", family: "IPv4", internal: false },
      ],
      en7: [{ address: "203.0.113.10", family: "IPv4", internal: false }],
      eth0: [{ address: "192.0.2.20", family: "IPv4", internal: false }],
      wlan0: [{ address: "198.51.100.25", family: "IPv4", internal: false }],
      utun9: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
      utun3: [{ address: "fe80::1", family: "IPv6", internal: false }],
      utun5: [{ address: "100.77.12.34", family: "IPv4", internal: false }],
      tailscale0: [{ address: "100.64.0.9", family: "IPv4", internal: false }],
      bridge100: [{ address: "198.51.100.99", family: "IPv4", internal: false }],
      docker0: [{ address: "203.0.113.99", family: "IPv4", internal: false }],
      veth42: [{ address: "192.0.2.99", family: "IPv4", internal: false }],
      vmnet8: [{ address: "198.51.100.88", family: "IPv4", internal: false }],
    };

    const cls = classifyHostNetworkInterfaces(matrix);
    assert.deepEqual(
      cls.physicalLan.map((n) => `${n.name}:${n.address}`),
      ["en0:198.51.100.10", "en7:203.0.113.10", "eth0:192.0.2.20", "wlan0:198.51.100.25"],
    );
    assert.deepEqual(
      cls.meshVpn.map((n) => `${n.name}:${n.address}`),
      ["utun5:100.77.12.34", "tailscale0:100.64.0.9"],
    );
    assert.deepEqual(cls.proxyTun, [
      { name: "utun9", address: "198.18.0.1", reason: "fake_ip" },
      { name: "utun3", reason: "tunnel_only" },
    ]);
    assert.deepEqual(
      cls.virtualBridge.map((n) => n.name),
      ["bridge100", "docker0", "veth42", "vmnet8"],
    );
    assert.equal(cls.hasProxyTun, true);
    assert.equal(cls.hasMeshVpn, true);

    // Existing exported helpers remain 100% backward compatible and mesh VPN stays routable in directAddrs.
    assert.equal(hasTunOrVpnInterface(matrix), true);
    assert.equal(selectSinglePhysicalIceInterfaceAddresses(matrix), undefined);
    const directList = directAddrs(matrix as ReturnType<typeof networkInterfaces>);
    assert.ok(directList.includes("100.77.12.34"), "mesh VPN 100.64.0.0/10 address must stay intact for direct vpn-p2p");
    assert.ok(!directList.includes("198.18.0.1"), "Fake-IP TUN must never enter directAddrs");
    assert.ok(!directList.includes("198.51.100.99"), "virtual bridge100 must never enter directAddrs");
  });

  test("probes physical NIC explicitly to bypass Fake-IP TUN, fails over past dead primary STUN, caches with TTL, and falls back to 0.0.0.0 when unreachable", async () => {
    clearAntiTunProbeCache();
    const realNic = findRealPhysicalIpv4();
    const bindHost = realNic?.address ?? selectWebRtcIceInterfaceAddresses()?.udp4 ?? "127.0.0.1";

    // Build synthetic host interfaces pairing the real physical NIC with Fake-IP utun9, mesh VPN utun5, and virtual bridge100.
    if (realNic) {
      const deadPrimary = await startLocalStunFixture(bindHost, { respond: false });
      const liveBackup = await startLocalStunFixture(bindHost, { respond: true, mappedIp: "203.0.113.55", mappedPort: 44100 });
      try {
        const fakeTunMatrix: HostInterfaceMap = {
          lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
          [realNic.name]: [{ address: realNic.address, family: "IPv4", internal: false }],
          utun9: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
          utun5: [{ address: "100.77.12.34", family: "IPv4", internal: false }],
          bridge100: [{ address: "198.51.100.99", family: "IPv4", internal: false }],
        };

        let clockMs = 5_000_000;
        const winner = await probePhysicalNicStunReflexive({
          stunUrls: [deadPrimary.url, liveBackup.url],
          ifaces: fakeTunMatrix,
          timeoutMs: 800,
          retryMs: 120,
          now: () => clockMs,
        });
        assert.ok(winner, "expected backup STUN to succeed via explicit physical-NIC bind");
        assert.equal(winner.localAddress, realNic.address);
        assert.equal(winner.interfaceName, realNic.name);
        assert.equal(winner.stunUrl, liveBackup.url);
        assert.equal(winner.reflexiveAddress, "203.0.113.55");
        assert.equal(winner.reflexivePort, 44100);
        assert.ok(deadPrimary.receivedFrom.length >= 1, "primary STUN must have been tried");
        assert.equal(liveBackup.receivedFrom[0]?.address, realNic.address, "UDP packet must originate from bound physical NIC");

        // Anti-TUN resolution picks verified physical NIC for CN pool, but preserves 0.0.0.0 for global pool.
        const cnRes = await resolveAntiTunIceInterfaceAddresses({
          ifaces: fakeTunMatrix,
          stunPool: "cn",
          stunUrls: [deadPrimary.url, liveBackup.url],
          hasTunOrVpn: true,
          singlePhysicalFallback: undefined,
          now: () => clockMs,
        });
        assert.equal(cnRes.source, "anti_tun_physical");
        assert.deepEqual(cnRes.iceInterfaceAddresses, { udp4: realNic.address });

        const globalRes = await resolveAntiTunIceInterfaceAddresses({
          ifaces: fakeTunMatrix,
          stunPool: "global",
          stunUrls: [deadPrimary.url, liveBackup.url],
          hasTunOrVpn: true,
          singlePhysicalFallback: undefined,
          now: () => clockMs,
        });
        assert.equal(globalRes.source, "fallback_any");
        assert.equal(globalRes.iceInterfaceAddresses, undefined);

        // TTL cache hit still serves cached result even after stopping the backup STUN server.
        await liveBackup.close();
        const cached = await probePhysicalNicStunReflexive({
          stunUrls: [deadPrimary.url, liveBackup.url],
          ifaces: fakeTunMatrix,
          timeoutMs: 200,
          now: () => clockMs + 1_000,
        });
        assert.equal(cached?.localAddress, realNic.address);
        assert.equal(cached?.reflexiveAddress, "203.0.113.55");

        // Backward clock jump invalidates cache cleanly; past TTL also expires and re-probes -> null.
        const clockJump = await probePhysicalNicStunReflexive({
          stunUrls: [deadPrimary.url, liveBackup.url],
          ifaces: fakeTunMatrix,
          timeoutMs: 120,
          retryMs: 50,
          now: () => clockMs - 1_000,
        });
        assert.equal(clockJump, null);

        // Re-populate with fresh clock, then expire past ANTI_TUN_PROBE_CACHE_TTL_MS.
        clockMs += ANTI_TUN_PROBE_CACHE_TTL_MS + 1_000;
        const expired = await probePhysicalNicStunReflexive({
          stunUrls: [deadPrimary.url, liveBackup.url],
          ifaces: fakeTunMatrix,
          timeoutMs: 150,
          retryMs: 60,
          now: () => clockMs,
        });
        assert.equal(expired, null);

        const fallbackRes = await resolveAntiTunIceInterfaceAddresses({
          ifaces: fakeTunMatrix,
          stunPool: "cn",
          stunUrls: [deadPrimary.url],
          hasTunOrVpn: true,
          singlePhysicalFallback: undefined,
          timeoutMs: 160,
          bypassCache: true,
        });
        assert.equal(fallbackRes.source, "fallback_any");
        assert.equal(fallbackRes.iceInterfaceAddresses, undefined);
      } finally {
        await deadPrimary.close();
        await liveBackup.close();
      }
    }

    // Synthetic unbindable physical NIC matrix (always runs even on loopback-only CI) cleanly falls back to 0.0.0.0.
    const offlineMatrix: HostInterfaceMap = {
      en0: [{ address: "203.0.113.10", family: "IPv4", internal: false }],
      utun9: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
    };
    const offlineFallback = await resolveAntiTunIceInterfaceAddresses({
      ifaces: offlineMatrix,
      stunPool: "cn",
      stunUrls: ["stun:198.51.100.1:3478"],
      hasTunOrVpn: true,
      singlePhysicalFallback: undefined,
      timeoutMs: 150,
      bypassCache: true,
    });
    assert.equal(offlineFallback.source, "fallback_any");
    assert.equal(offlineFallback.iceInterfaceAddresses, undefined);

    // Clean host without TUN/VPN preserves exact single_physical fast path without probing.
    let probeCalled = false;
    const cleanRes = await resolveAntiTunIceInterfaceAddresses({
      ifaces: { en0: [{ address: "203.0.113.10", family: "IPv4", internal: false }] },
      stunPool: "cn",
      stunUrls: ["stun:198.51.100.1:3478"],
      hasTunOrVpn: false,
      singlePhysicalFallback: { udp4: "203.0.113.10" },
      probe: async () => { probeCalled = true; return null; },
    });
    assert.equal(probeCalled, false);
    assert.equal(cleanRes.source, "single_physical");
    assert.deepEqual(cleanRes.iceInterfaceAddresses, { udp4: "203.0.113.10" });
  });

  test("WebRtcDirectServer prepends relay-advertised STUN URLs and gathers srflx cleanly without Fake-IP TUN leakage", async () => {
    clearAntiTunProbeCache();
    const bindHost = selectWebRtcIceInterfaceAddresses()?.udp4 ?? "127.0.0.1";
    const deadPrimary = await startLocalStunFixture(bindHost, { respond: false });
    const liveBackup = await startLocalStunFixture(bindHost, { respond: true, mappedIp: "198.51.100.77" });

    // 1. Verify setRelayStunUrls prepends custom relay STUN ahead of the CN pool deterministically (0 network).
    const relayAwareServer = new WebRtcDirectServer({
      hostId: () => "host-relay-stun",
      onFrame: () => {},
      onClose: () => {},
      chunkedPut: new ChunkedPutManager({ filesDir: () => tmpdir(), putThroughHc: async () => "" }),
      portalTickets: new PortalFileTicketStore(),
    });
    relayAwareServer.setRelayStunUrls(["stun:relay.example.com:3478", "http://ignored.example.com"]);
    const resolvedCn = relayAwareServer.resolveIceServers("cn").map((s) => s.urls);
    assert.equal(resolvedCn[0], "stun:relay.example.com:3478");
    assert.equal(resolvedCn[1], "stun:stun.douyucdn.cn:18000");
    relayAwareServer.stop();

    // 2. End-to-end hermetic werift acceptOffer with dead primary + live local STUN reflector (0 public STUN traffic).
    const server = new WebRtcDirectServer({
      hostId: () => "host-anti-tun",
      iceServers: [{ urls: deadPrimary.url }, { urls: liveBackup.url }],
      onFrame: () => {},
      onClose: () => {},
      chunkedPut: new ChunkedPutManager({ filesDir: () => tmpdir(), putThroughHc: async () => "" }),
      portalTickets: new PortalFileTicketStore(),
    });

    const client = new RTCPeerConnection({ iceServers: [], iceUseIpv4: true, iceUseIpv6: false });
    try {
      client.createDataChannel(WEBRTC_RPC_CHANNEL);
      const offer = await client.createOffer();
      const answer = await server.acceptOffer("viewer-anti-tun", {
        type: "offer",
        sdp: offer.sdp!,
        stunPool: "cn",
      });
      assert.match(answer.sdp, /198\.51\.100\.77 \d+ typ srflx/, "expected srflx gathered from live local backup STUN");
      assert.equal(/198\.(?:18|19)\.\d+\.\d+/.test(answer.sdp), false, "Fake-IP TUN address must never leak into answer SDP");
      assert.equal(/169\.254\.\d+\.\d+/.test(answer.sdp), false, "link-local address must never leak into answer SDP");
    } finally {
      server.stop();
      await client.close().catch(() => {});
      await deadPrimary.close();
      await liveBackup.close();
    }
  });
});
