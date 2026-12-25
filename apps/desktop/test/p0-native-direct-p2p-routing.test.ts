/**
 * Permanent P0 Desktop Native Anti-TUN Direct P2P Routing Regression Suite (`TICK-B17-NATIVE-P2P-FAST-DIRECT`):
 * - Priority ladder (`local` -> `lan-p2p` -> `vpn-p2p` -> `mapped-tcp-p2p` -> `native-udp-p2p` -> `webrtc-p2p` -> `relay`)
 * - Verifies `mapped-tcp-p2p` & `native-udp-p2p` cleanly beat proxy-hairpinned WebRTC
 * - Verifies live `DirectLink.open` routing for `mapped-tcp-p2p`, `native-udp-p2p`, and clean Relay fallback
 * - Verifies Chinese human-readable route labels in `describeHostTransport` (`直连(路由器映射)` / `直连(UDP穿透)`)
 */
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import {
  DIRECT_FROM_HOST,
  DIRECT_UDP_CIPHER_AES256GCM,
  DirectCipher,
  type DirectAead,
  type DirectOffer,
} from "@herdr-pocket/protocol";
import { DirectError, DirectLink, classifyDirectLinkKind } from "../src/lib/direct.ts";
import {
  WEBRTC_FALLBACK_AFTER_NATIVE_UDP_MS,
  WEBRTC_STAGGER_AFTER_TCP_MS,
  WEBRTC_STAGGER_AFTER_UDP_MS,
  buildDirectTransportLadder,
  canRunNativeUdpPunch,
  computeWebRtcStaggerMs,
  formatDirectRouteLabel,
  openNativeUdpP2pTunnel,
  prepareOfferTcpEndpoints,
  resolveDirectHttpEndpoint,
  selectBestDirectTransportRoute,
  shouldSuppressWebRtcForHairpin,
} from "../src/lib/directNativeP2p.ts";
import { describeHostTransport, summarizeDirectError } from "../src/lib/networkMeta.ts";
import { native } from "../src/lib/native.ts";

const nodeAead: DirectAead = {
  seal(key, nonce, plain) {
    const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  },
  open(key, nonce, sealed) {
    if (sealed.length < 16) return null;
    try {
      const d = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
      d.setAuthTag(sealed.subarray(sealed.length - 16));
      return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
    } catch { return null; }
  },
};

function installFakeDirectWebSocket(key: Buffer, deviceId: string, urlsDialed: string[]) {
  const savedWs = globalThis.WebSocket;
  class FakeSocket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    readyState = FakeSocket.OPEN; binaryType = "arraybuffer";
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    onerror: (() => void) | null = null;
    private hostCipher = new DirectCipher(nodeAead, key, DIRECT_FROM_HOST);
    constructor(url: string) {
      urlsDialed.push(url);
      queueMicrotask(() => {
        const welcome = this.hostCipher.seal(JSON.stringify({ type: "welcome", device: deviceId }));
        this.onmessage?.({ data: Uint8Array.from(welcome).buffer });
      });
    }
    send(data: Uint8Array) {
      const text = this.hostCipher.open(data);
      assert.ok(text !== null, "host must decrypt DirectCipher frame");
      const msg = JSON.parse(text) as { type: string; id: string; method?: string };
      if (msg.type === "rpc") {
        const res = this.hostCipher.seal(JSON.stringify({ type: "rpc_result", id: msg.id, result: { ok: true, method: msg.method } }));
        this.onmessage?.({ data: Uint8Array.from(res).buffer });
      }
    }
    close() { this.readyState = FakeSocket.CLOSED; this.onclose?.({ code: 1000 }); }
  }
  (globalThis as unknown as { WebSocket: typeof FakeSocket }).WebSocket = FakeSocket;
  return () => { globalThis.WebSocket = savedWs; };
}

describe("P0 Track 1: Desktop Native Anti-TUN Direct P2P Routing & Telemetry", () => {
  test("priority ladder ranks mapped-tcp-p2p & native-udp-p2p ahead of hairpinned WebRTC and filters Fake-IP/link-local", () => {
    const offer: DirectOffer = {
      port: 7421,
      addrs: ["198.18.0.1", "169.254.102.212", "10.0.50.40"],
      endpoints: [
        { host: "203.0.113.42", port: 47421, kind: "mapped_public" },
        { host: "198.18.0.55", port: 7421, kind: "lan" },
      ],
      udpPunch: { port: 47422, sessionToken: "tok-udp-1", publicEndpoints: [{ host: "203.0.113.42", port: 47422 }] },
      ticket: "tkt-1",
      key: randomBytes(32).toString("base64"),
      expiresAt: Date.now() + 60_000,
    };
    assert.deepEqual(prepareOfferTcpEndpoints(offer), [
      { host: "10.0.50.40", port: 7421, kind: "lan" },
      { host: "203.0.113.42", port: 47421, kind: "mapped_public" },
    ]);
    assert.deepEqual(
      buildDirectTransportLadder(offer, { hasNativeUdp: true, hasWebRtc: true }),
      ["lan-p2p", "mapped-tcp-p2p", "native-udp-p2p", "webrtc-p2p", "relay"],
    );
    assert.equal(selectBestDirectTransportRoute(["webrtc-p2p", "native-udp-p2p"], { webrtcHairpin: true }), "native-udp-p2p");
    assert.equal(selectBestDirectTransportRoute(["webrtc-p2p", "mapped-tcp-p2p"], { webrtcHairpin: true }), "mapped-tcp-p2p");
    assert.equal(selectBestDirectTransportRoute(["webrtc-p2p"], { webrtcHairpin: true }), "relay");
    assert.equal(computeWebRtcStaggerMs(true, false), WEBRTC_STAGGER_AFTER_TCP_MS);
    assert.equal(computeWebRtcStaggerMs(true, true), WEBRTC_STAGGER_AFTER_UDP_MS);
    assert.equal(canRunNativeUdpPunch(offer, { hasNative: true, hasSignalUdpPunch: true, preferLoopback: false, httpsBrowser: false }), true);
    assert.equal(canRunNativeUdpPunch(offer, { hasNative: true, hasSignalUdpPunch: true, preferLoopback: true, httpsBrowser: false }), false);
  });

  test("classifies mapped-tcp-p2p and native-udp-p2p route labels accurately in device link diagnostics", () => {
    assert.equal(classifyDirectLinkKind("203.0.113.42", "ws", "mapped_public"), "mapped-tcp-p2p");
    assert.equal(classifyDirectLinkKind("203.0.113.42", "ws", "native-udp-p2p"), "native-udp-p2p");
    assert.equal(classifyDirectLinkKind("10.0.50.40", "ws", "lan"), "lan-p2p");
    assert.equal(classifyDirectLinkKind("100.77.12.34", "ws", "vpn"), "vpn-p2p");

    const mappedBadge = describeHostTransport("203.0.113.42", { addr: "203.0.113.42", linkKind: "mapped-tcp-p2p", rttMs: 18 });
    assert.deepEqual({ via: mappedBadge.via, label: mappedBadge.label, shortLabel: mappedBadge.shortLabel }, {
      via: "direct", label: "直连(路由器映射)", shortLabel: "映射直连",
    });
    const udpBadge = describeHostTransport("203.0.113.42", { addr: "203.0.113.42", linkKind: "native-udp-p2p", rttMs: 24 });
    assert.deepEqual({ via: udpBadge.via, label: udpBadge.label, shortLabel: udpBadge.shortLabel }, {
      via: "direct", label: "直连(UDP穿透)", shortLabel: "UDP直连",
    });
    const relayBadge = describeHostTransport(undefined, undefined);
    assert.equal(relayBadge.via, "relay");
    assert.equal(relayBadge.label, "中继转发");
  });

  test("DirectLink.open connects via router-mapped TCP and native UDP P2P tunnels and falls back cleanly when all paths fail", async () => {
    const key = randomBytes(32);
    const offer: DirectOffer = {
      port: 7421,
      addrs: ["10.0.50.40"],
      endpoints: [
        { host: "10.0.50.40", port: 7421, kind: "lan" },
        { host: "203.0.113.42", port: 47421, kind: "mapped_public" },
      ],
      udpPunch: { port: 47422, sessionToken: "tok-live-udp", publicEndpoints: [{ host: "203.0.113.42", port: 47422 }] },
      ticket: "tkt-live",
      key: key.toString("base64"),
      expiresAt: Date.now() + 60_000,
    };

    const origAvail = native.available;
    const origOpenTcp = native.openDirectTunnel;
    const origProbeStun = native.probePhysicalStun;
    const origOpenUdp = native.openP2pUdpTunnel;
    const urlsDialed: string[] = [];
    const restoreWs = installFakeDirectWebSocket(key, "host-remote-mac", urlsDialed);

    try {
      // 1. Router-mapped TCP wins -> linkKind === "mapped-tcp-p2p".
      native.available = () => true;
      native.openDirectTunnel = async (_addrs, _port, _id, eps) => {
        assert.ok(eps?.some((e) => e.kind === "mapped_public" && e.port === 47421));
        return { localPort: 51001, remoteAddr: "203.0.113.42", remotePort: 47421, endpointKind: "mapped_public" };
      };
      const mappedLink = await DirectLink.open("host-remote-mac", offer, { onStream: () => {}, onClose: () => {} }, {});
      assert.equal(mappedLink.linkKind, "mapped-tcp-p2p");
      assert.equal(mappedLink.displayAddr, "203.0.113.42");
      assert.deepEqual(await mappedLink.call("host.info", {}), { ok: true, method: "host.info" });
      mappedLink.close();

      // 2. TCP tunnel fails -> native UDP P2P hole punch wins -> linkKind === "native-udp-p2p".
      native.openDirectTunnel = async () => { throw new Error("connection timed out"); };
      native.probePhysicalStun = async () => ({
        probeId: "p2p-99", localPort: 52000, interfaceName: "en7",
        publicEndpoints: [{ host: "198.51.100.12", port: 52000 }],
      });
      native.openP2pUdpTunnel = async (req) => {
        assert.equal(req.probeId, "p2p-99");
        assert.equal(req.sessionToken, "tok-live-udp");
        assert.equal(req.hostEndpoints[0]?.host, "203.0.113.42");
        return { localPort: 51002, remoteAddr: "203.0.113.42", remotePort: 47422, endpointKind: "native-udp-p2p" };
      };
      let punchRpcCalled = false;
      const udpLink = await DirectLink.open(
        "host-remote-mac",
        offer,
        { onStream: () => {}, onClose: () => {} },
        {
          signalUdpPunch: async (p) => {
            punchRpcCalled = true;
            assert.equal(p.viewerEndpoints[0]?.host, "198.51.100.12");
            return { accepted: true, hostPort: 47422, hostEndpoints: [{ host: "203.0.113.42", port: 47422 }], sessionToken: p.sessionToken, nonce: p.nonce };
          },
        },
      );
      assert.equal(punchRpcCalled, true);
      assert.equal(udpLink.linkKind, "native-udp-p2p");
      assert.deepEqual(await udpLink.call("agents.list", {}), { ok: true, method: "agents.list" });
      udpLink.close();

      // 3. Direct helper returns null cleanly if punch RPC is rejected -> fallback to Relay.
      const rejected = await openNativeUdpP2pTunnel(
        "host-remote-mac",
        offer,
        async (p) => ({ accepted: false, hostPort: 0, hostEndpoints: [], sessionToken: p.sessionToken, nonce: p.nonce }),
        undefined,
        { probePhysicalStun: native.probePhysicalStun, openP2pUdpTunnel: native.openP2pUdpTunnel },
      );
      assert.equal(rejected, null);

      // 4. All direct paths fail -> throws clean DirectError("offline") so caller falls back to Relay.
      native.openP2pUdpTunnel = async () => { throw new Error("UDP hole punch timed out"); };
      await assert.rejects(
        () => DirectLink.open("host-remote-mac", offer, { onStream: () => {}, onClose: () => {} }, {
          signalUdpPunch: async (p) => ({ accepted: true, hostPort: 47422, hostEndpoints: [{ host: "203.0.113.42", port: 47422 }], sessionToken: p.sessionToken, nonce: p.nonce }),
        }),
        (err: unknown) => err instanceof DirectError && err.code === "offline",
      );
    } finally {
      native.available = origAvail;
      native.openDirectTunnel = origOpenTcp;
      native.probePhysicalStun = origProbeStun;
      native.openP2pUdpTunnel = origOpenUdp;
      restoreWs();
    }
  });

  test("Round-2 P0-3/P0-4/P0-2/P1-1: directEndpoint blocks native-udp-p2p, hairpin suppresses ONLY WebRTC, TCP win cancels UDP via AbortSignal, AES-256-GCM negotiated, zero P2P in new copy", async () => {
    // 1. resolveDirectHttpEndpoint MUST return null for single-connection native-udp-p2p, webrtc, closed, or port<=0.
    assert.equal(resolveDirectHttpEndpoint({ open: true, transportKind: "ws", linkKind: "native-udp-p2p", addr: "127.0.0.1", port: 51002 }), null);
    assert.equal(resolveDirectHttpEndpoint({ open: true, transportKind: "webrtc", linkKind: "webrtc-p2p", addr: "webrtc", port: 0 }), null);
    assert.equal(resolveDirectHttpEndpoint({ open: true, transportKind: "ws", linkKind: "lan-p2p", addr: "10.0.50.40", port: 0 }), null);
    assert.equal(resolveDirectHttpEndpoint({ open: false, transportKind: "ws", linkKind: "mapped-tcp-p2p", addr: "203.0.113.42", port: 47421 }), null);
    assert.deepEqual(
      resolveDirectHttpEndpoint({ open: true, transportKind: "ws", linkKind: "mapped-tcp-p2p", addr: "127.0.0.1", port: 51001 }),
      { addr: "127.0.0.1", port: 51001 },
    );

    // 2. Hairpin cooldown suppresses ONLY WebRTC; WebRTC fallback stagger after native UDP is 2200ms.
    assert.equal(WEBRTC_FALLBACK_AFTER_NATIVE_UDP_MS, 2_200);
    assert.equal(computeWebRtcStaggerMs(true, true), 2_200);
    assert.equal(shouldSuppressWebRtcForHairpin(Date.now() + 60_000), true);
    assert.equal(shouldSuppressWebRtcForHairpin(Date.now() - 1), false);
    assert.equal(shouldSuppressWebRtcForHairpin(undefined), false);

    // 3. summarizeDirectError Chinese translation & 0 "P2P" across all formatDirectRouteLabel outputs.
    assert.equal(summarizeDirectError("native udp unavailable (timeout)"), "原生 UDP 穿透未通，已自动走中继转发");
    assert.equal(summarizeDirectError("UDP hole punch timed out"), "原生 UDP 穿透未通，已自动走中继转发");
    for (const kind of ["local", "lan-p2p", "vpn-p2p", "mapped-tcp-p2p", "native-udp-p2p", "webrtc-p2p", "relay"] as const) {
      const lbl = formatDirectRouteLabel(kind);
      assert.equal(/P2P/i.test(lbl.label), false, `route label for ${kind} must not contain P2P`);
      assert.equal(/P2P/i.test(lbl.shortLabel), false, `route shortLabel for ${kind} must not contain P2P`);
    }

    // 4. openNativeUdpP2pTunnel negotiates cipherSuite=2 (AES-256-GCM) and honors AbortSignal cancellation.
    const key = randomBytes(32);
    const offer: DirectOffer = {
      port: 7421,
      addrs: ["10.0.50.40"],
      endpoints: [{ host: "203.0.113.42", port: 47421, kind: "mapped_public" }],
      udpPunch: { port: 47422, sessionToken: "tok-r2-abort", publicEndpoints: [{ host: "203.0.113.42", port: 47422 }] },
      ticket: "tkt-r2",
      key: key.toString("base64"),
      expiresAt: Date.now() + 60_000,
    };
    let negotiatedSuite: number | undefined;
    await openNativeUdpP2pTunnel(
      "host-r2",
      offer,
      async (p) => {
        negotiatedSuite = p.cipherSuite;
        return { accepted: true, hostPort: 47422, hostEndpoints: [{ host: "203.0.113.42", port: 47422 }], sessionToken: p.sessionToken, nonce: p.nonce };
      },
      undefined,
      {
        probePhysicalStun: async () => ({ probeId: "p-r2", localPort: 53000, publicEndpoints: [{ host: "198.51.100.12", port: 53000 }] }),
        openP2pUdpTunnel: async () => ({ localPort: 53001, remoteAddr: "203.0.113.42", remotePort: 47422, endpointKind: "native-udp-p2p" }),
      },
    );
    assert.equal(negotiatedSuite, DIRECT_UDP_CIPHER_AES256GCM);

    // 5. TCP win in DirectLink.open cancels in-flight native UDP punch cleanly via AbortSignal!
    const origAvail = native.available;
    const origOpenTcp = native.openDirectTunnel;
    const origProbeStun = native.probePhysicalStun;
    const origOpenUdp = native.openP2pUdpTunnel;
    const restoreWs = installFakeDirectWebSocket(key, "host-r2", []);
    let signalUdpCalled = false;
    let openUdpCalled = false;
    try {
      native.available = () => true;
      native.openDirectTunnel = async () => ({ localPort: 53010, remoteAddr: "203.0.113.42", remotePort: 47421, endpointKind: "mapped_public" });
      native.probePhysicalStun = () => new Promise(() => {}); // intentionally hangs if not aborted
      native.openP2pUdpTunnel = async () => { openUdpCalled = true; throw new Error("should never run"); };
      const won = await DirectLink.open("host-r2", offer, { onStream: () => {}, onClose: () => {} }, {
        signalUdpPunch: async (p) => { signalUdpCalled = true; return { accepted: true, hostPort: 47422, hostEndpoints: [], sessionToken: p.sessionToken, nonce: p.nonce }; },
      });
      assert.equal(won.linkKind, "mapped-tcp-p2p");
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(signalUdpCalled, false, "TCP win must cancel in-flight native UDP before signalUdpPunch runs");
      assert.equal(openUdpCalled, false, "TCP win must prevent openP2pUdpTunnel from running");
      won.close();
    } finally {
      native.available = origAvail;
      native.openDirectTunnel = origOpenTcp;
      native.probePhysicalStun = origProbeStun;
      native.openP2pUdpTunnel = origOpenUdp;
      restoreWs();
    }
  });
});
