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
  decodeStunBindingIpv4Response,
  isPublicGlobalIpv4,
  probePhysicalNicStunReflexive,
  resolveAntiTunIceInterfaceAddresses,
  type HostInterfaceMap,
} from "../src/webrtcAntiTun.ts";

/** Local RFC 5389 UDP Binding responder (returns RFC 5737 TEST-NET address, never touches public network). */
async function startLocalStunFixture(bindHost: string, opts: { respond: boolean; mappedIp?: string; mappedPort?: number; delayMs?: number }) {
  const socket = createSocket("udp4");
  const receivedFrom: Array<{ address: string; port: number }> = [];
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, bindHost, () => resolve());
  });
  const mappedParts = (opts.mappedIp ?? "203.0.113.42").split(".").map(Number);
  const mappedInt = (((mappedParts[0]! << 24) | (mappedParts[1]! << 16) | (mappedParts[2]! << 8) | mappedParts[3]!) >>> 0);
  const timers: NodeJS.Timeout[] = [];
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
    const sendNow = () => { try { socket.send(reply, rinfo.port, rinfo.address); } catch { /* ignore */ } };
    if (opts.delayMs && opts.delayMs > 0) { const t = setTimeout(sendNow, opts.delayMs); t.unref?.(); timers.push(t); }
    else sendNow();
  });
  const port = socket.address().port;
  return {
    port,
    url: `stun:${bindHost}:${port}`,
    receivedFrom,
    close: () => new Promise<void>((resolve) => {
      for (const t of timers) clearTimeout(t);
      try { socket.close(() => resolve()); } catch { resolve(); }
    }),
  };
}

function buildMockBindingSuccessPacket(txId: Uint8Array, mappedIp: string, mappedPort: number): Buffer {
  const parts = mappedIp.split(".").map(Number);
  const ipInt = (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0);
  const pkt = Buffer.alloc(32);
  pkt.writeUInt16BE(0x0101, 0);
  pkt.writeUInt16BE(12, 2);
  pkt.writeUInt32BE(0x2112a442, 4);
  Buffer.from(txId).copy(pkt, 8);
  pkt.writeUInt16BE(0x0020, 20);
  pkt.writeUInt16BE(8, 22);
  pkt[25] = 1;
  pkt.writeUInt16BE((mappedPort ^ 0x2112) & 0xffff, 26);
  pkt.writeUInt32BE((ipInt ^ 0x2112a442) >>> 0, 28);
  return pkt;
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

    // 1. Verify setRelayStunUrls normalizes uppercase STUN: URIs and rejects invalid RFC 7064 inputs deterministically (0 network).
    const relayAwareServer = new WebRtcDirectServer({
      hostId: () => "host-relay-stun",
      onFrame: () => {},
      onClose: () => {},
      chunkedPut: new ChunkedPutManager({ filesDir: () => tmpdir(), putThroughHc: async () => "" }),
      portalTickets: new PortalFileTicketStore(),
    });
    relayAwareServer.setRelayStunUrls(["STUN:RELAY.EXAMPLE.COM:3478", "http://ignored.example.com", "stun:bad/path", "stun:user@bad:3478"]);
    const resolvedCn = relayAwareServer.resolveIceServers("cn").map((s) => s.urls);
    assert.equal(resolvedCn[0], "stun:relay.example.com:3478");
    assert.equal(resolvedCn[1], "stun:stun.douyucdn.cn:18000");
    relayAwareServer.stop();

    // 2. End-to-end hermetic werift acceptOffer with uppercase STUN: URLs + dead primary + live local backup (0 public STUN traffic).
    const server = new WebRtcDirectServer({
      hostId: () => "host-anti-tun",
      iceServers: [{ urls: deadPrimary.url.toUpperCase() }, { urls: liveBackup.url.toUpperCase() }],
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

  test("pure mesh VPN host without proxy TUN skips physical-NIC pinning to preserve 100.64.0.0/10 WebRTC ICE candidates", async () => {
    const pureMeshMatrix: HostInterfaceMap = {
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      eth0: [{ address: "198.51.100.10", family: "IPv4", internal: false }],
      tailscale0: [{ address: "100.77.12.34", family: "IPv4", internal: false }],
      utun5: [{ address: "100.64.0.9", family: "IPv4", internal: false }],
    };
    const cls = classifyHostNetworkInterfaces(pureMeshMatrix);
    assert.equal(cls.hasMeshVpn, true);
    assert.equal(cls.hasProxyTun, false);
    assert.equal(hasTunOrVpnInterface(pureMeshMatrix), true);

    let probeCalled = false;
    const res = await resolveAntiTunIceInterfaceAddresses({
      ifaces: pureMeshMatrix,
      stunPool: "cn",
      stunUrls: ["stun:203.0.113.1:3478"],
      hasTunOrVpn: true,
      singlePhysicalFallback: undefined,
      probe: async () => { probeCalled = true; return null; },
    });
    assert.equal(probeCalled, false, "pure mesh VPN without proxy TUN must NOT trigger physical-NIC pinning probe");
    assert.equal(res.source, "fallback_any");
    assert.equal(res.iceInterfaceAddresses, undefined);
  });

  test("filters Fake-IP DNS/literals and rejects non-public reflexive IPs returned by public STUN servers", async () => {
    const txId = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.equal(isPublicGlobalIpv4("198.51.100.42"), true);
    assert.equal(isPublicGlobalIpv4("127.0.0.1"), false);
    assert.equal(isPublicGlobalIpv4("198.18.0.1"), false);
    assert.equal(isPublicGlobalIpv4("100.64.0.9"), false);

    // Public STUN server (203.0.113.1) reflecting loopback/private/CGNAT/Fake-IP/link-local/multicast/0.0.0.0 MUST be rejected.
    const badPublicMappings = [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.50",
      "100.64.0.9",
      "198.18.0.1",
      "169.254.1.1",
      "224.0.0.1",
      "0.0.0.0",
    ];
    for (const badIp of badPublicMappings) {
      const pkt = buildMockBindingSuccessPacket(txId, badIp, 41234);
      assert.equal(
        decodeStunBindingIpv4Response(pkt, txId, "203.0.113.1"),
        null,
        `public STUN must reject non-public mapped IP ${badIp}`,
      );
    }
    assert.deepEqual(
      decodeStunBindingIpv4Response(buildMockBindingSuccessPacket(txId, "198.51.100.42", 41234), txId, "203.0.113.1"),
      { address: "198.51.100.42", port: 41234 },
    );
    // Local loopback self-hosted STUN retains loopback compatibility while still rejecting Fake-IP/link-local.
    assert.deepEqual(
      decodeStunBindingIpv4Response(buildMockBindingSuccessPacket(txId, "127.0.0.1", 41234), txId, "127.0.0.1"),
      { address: "127.0.0.1", port: 41234 },
    );
    assert.equal(decodeStunBindingIpv4Response(buildMockBindingSuccessPacket(txId, "198.18.0.1", 41234), txId, "127.0.0.1"), null);

    // Fake-IP literal or DNS returning Fake-IP (198.18.0.42) is filtered out immediately.
    const fakeMatrix: HostInterfaceMap = {
      en0: [{ address: "203.0.113.10", family: "IPv4", internal: false }],
      utun9: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
    };
    const fakeDnsRes = await probePhysicalNicStunReflexive({
      stunUrls: ["stun:198.18.0.1:3478", "stun:fake-dns.example.test:3478"],
      ifaces: fakeMatrix,
      timeoutMs: 300,
      bypassCache: true,
      resolveHost: async () => "198.18.0.42",
    });
    assert.equal(fakeDnsRes, null);
  });

  test("single shared deadline streams fast IP STUN past a hung DNS query and coalesces 8 concurrent cold-cache probes", async () => {
    clearAntiTunProbeCache();
    const realNic = findRealPhysicalIpv4();
    if (!realNic) return; // loopback-only container without physical NIC IPv4

    const fakeTunMatrix: HostInterfaceMap = {
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      [realNic.name]: [{ address: realNic.address, family: "IPv4", internal: false }],
      utun9: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
    };

    // 1. Hung DNS query (never resolves) + 1ms live local IP STUN finishes well under timeoutMs / 3.
    const fastStun = await startLocalStunFixture(realNic.address, { respond: true, mappedIp: "203.0.113.66", mappedPort: 45100 });
    try {
      const timeoutMs = 900;
      const t0 = performance.now();
      const winner = await probePhysicalNicStunReflexive({
        stunUrls: ["stun:hung-dns.example.test:3478", fastStun.url],
        ifaces: fakeTunMatrix,
        timeoutMs,
        bypassCache: true,
        resolveHost: () => new Promise<string | null>(() => {}), // intentionally never resolves
      });
      const elapsedMs = performance.now() - t0;
      assert.ok(winner, "live IP STUN must succeed despite hung DNS on peer endpoint");
      assert.equal(winner.stunUrl, fastStun.url);
      assert.equal(winner.reflexiveAddress, "203.0.113.66");
      assert.ok(elapsedMs < timeoutMs / 3, `expected < ${timeoutMs / 3}ms with streaming deadline, took ${Math.round(elapsedMs)}ms`);
    } finally {
      await fastStun.close();
    }

    // 2. 8 concurrent cold-cache callers trigger strictly 1 real UDP probe round (single-flight dedup).
    clearAntiTunProbeCache();
    const delayedStun = await startLocalStunFixture(realNic.address, {
      respond: true,
      mappedIp: "203.0.113.88",
      mappedPort: 46200,
      delayMs: 35,
    });
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          probePhysicalNicStunReflexive({
            stunUrls: [delayedStun.url],
            ifaces: fakeTunMatrix,
            timeoutMs: 900,
            retryMs: 300,
          }),
        ),
      );
      for (const r of results) {
        assert.ok(r);
        assert.equal(r.localAddress, realNic.address);
        assert.equal(r.reflexiveAddress, "203.0.113.88");
        assert.equal(r.reflexivePort, 46200);
      }
      assert.equal(delayedStun.receivedFrom.length, 1, `expected 1 coalesced UDP probe for 8 concurrent callers, got ${delayedStun.receivedFrom.length}`);
    } finally {
      await delayedStun.close();
    }
  });

  test("WebRtcDirectServer.resolveIceServers injects relayStunUrls into CN pool and keeps explicit global fallback isolated", () => {
    const server = new WebRtcDirectServer({
      hostId: () => "host-test-stun",
      onFrame: () => {},
      onClose: () => {},
      chunkedPut: new ChunkedPutManager({ filesDir: () => tmpdir(), putThroughHc: async () => "" }),
      portalTickets: new PortalFileTicketStore(),
      relayStunUrls: ["stun:relay.example.com:3478"],
    });
    try {
      const cnUrls = server.resolveIceServers("cn").map((s) => s.urls);
      assert.equal(cnUrls[0], "stun:relay.example.com:3478");
      const globalUrls = server.resolveIceServers("global").map((s) => s.urls);
      assert.ok(
        !globalUrls.includes("stun:relay.example.com:3478"),
        `explicit global fallback must never mix domestic relayStunUrls: ${JSON.stringify(globalUrls)}`,
      );
      assert.ok(globalUrls.some((u) => u.includes("cloudflare") || u.includes("google")));
    } finally {
      server.stop();
    }
  });
});
