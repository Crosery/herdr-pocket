/**
 * Permanent P0 Mobile NetBird P2P Engine & Happy-Eyeballs Direct Suite (`b32`):
 * - Concurrent Happy-Eyeballs race: 10 silent LANs + fast NetBird endpoint wins in milliseconds
 *   and preserves `link.meshProvider === "netbird"`
 * - Provider-aware labels (`NetBird P2P 直连 · Xms`) without breaking legacy 2-arg `classifyDirectAddr`
 * - Make-before-break silent Relay/WebRTC -> NetBird P2P upgrade (`MobileSilentDirectUpgradeController`)
 * - Multi-host priority dial ordering, 50ms overflow stagger, 12s/6s VPN keepalive, and rapid jitter backoff
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { DirectEndpoint, DirectMeshProvider, DirectOffer, DirectTransportRouteKind } from "@herdr-pocket/protocol";
import type { MobileSilentUpgradeLinkLike } from "../src/lib/mobileNetbirdP2p.ts";

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const nodeModuleSpec = "node:module";
const { registerHooks } = (await import(nodeModuleSpec)) as {
  registerHooks: (h: { resolve: (s: string, ctx: unknown, next: (s: string, ctx: unknown) => unknown) => unknown }) => void;
};
registerHooks({
  resolve(specifier: string, ctx: unknown, next: (s: string, ctx: unknown) => unknown) {
    if (specifier === "@herdr-pocket/protocol") return { shortCircuit: true, url: protoUrl };
    return next(specifier, ctx);
  },
});

const {
  DIRECT_FROM_HOST,
  DIRECT_OVERFLOW_DIAL_STAGGER_MS,
  DIRECT_VPN_KEEPALIVE_MS,
  DIRECT_VPN_PONG_WAIT_MS,
  DirectCipher,
} = await import("@herdr-pocket/protocol");
const { DirectLink, classifyDirectAddr, createDirectAead } = await import("../src/lib/direct.ts");
const { buildMobileDirectDialQueue, detectMobileNetworkTopology, mobileRouteMemory } = await import("../src/lib/routeMemory.ts");
const {
  MobileSilentDirectUpgradeController,
  buildMobileDirectTransportInfo,
  computeMobileSmartDirectRetryMs,
  mobileOfferHasNetBirdEndpoint,
  prioritizeMobileMultiHostDialOrder,
  resolveMobileDirectKeepaliveConfig,
} = await import("../src/lib/mobileNetbirdP2p.ts");

const testAead = createDirectAead(null);
const B64_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!, b = bytes[i + 1] ?? 0, c = bytes[i + 2] ?? 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64_ALPHA[(n >> 18) & 63]! + B64_ALPHA[(n >> 12) & 63]! +
      (i + 1 < bytes.length ? B64_ALPHA[(n >> 6) & 63]! : "=") +
      (i + 2 < bytes.length ? B64_ALPHA[n & 63]! : "=");
  }
  return out;
}

function makeFakeLink(opts: {
  kind: DirectTransportRouteKind;
  meshProvider?: DirectMeshProvider;
  rttMs: number | null;
  onClose?: () => void;
}): MobileSilentUpgradeLinkLike & { closed: boolean } {
  let isOpen = true;
  return {
    get open() { return isOpen; },
    closed: false,
    kind: opts.kind,
    meshProvider: opts.meshProvider,
    getRttMs: () => opts.rttMs,
    measureRtt: async () => opts.rttMs,
    close() {
      isOpen = false;
      this.closed = true;
      opts.onClose?.();
    },
  };
}

describe("b32 Mobile: NetBird P2P Racing, Silent Make-Before-Break Upgrade & Multi-Host Pool", () => {
  test("Happy-Eyeballs race preserves meshProvider=netbird, beats 10 silent LANs in milliseconds, and uses 50ms overflow stagger", async () => {
    const origWs = globalThis.WebSocket;
    const prevPref = mobileRouteMemory.getRoutePreference();
    const key = new Uint8Array(32).fill(11);
    const lanEps: DirectEndpoint[] = Array.from({ length: 10 }, (_, i) => ({
      host: `192.168.77.${10 + i}`,
      port: 7421,
      kind: "lan",
    }));
    const offer: DirectOffer = {
      port: 7421,
      addrs: [...lanEps.map((e) => e.host), "10.8.0.2", "100.64.88.21"],
      endpoints: [
        ...lanEps,
        { host: "10.8.0.2", port: 7421, kind: "vpn", meshProvider: "vpn", priority: 5 },
        { host: "100.64.88.21", port: 7421, kind: "vpn", meshProvider: "netbird", priority: 2 },
      ],
      ticket: "mob-nb-ticket",
      key: toBase64(key),
      expiresAt: Date.now() + 60_000,
    };

    assert.equal(mobileOfferHasNetBirdEndpoint(offer), true);
    assert.equal(detectMobileNetworkTopology({ interfaceNames: ["en0", "nb0"] }).isVpnOverWifi, true);
    const { queue } = buildMobileDirectDialQueue(offer.endpoints!, "auto");
    const overflow = queue.filter((q) => !q.inFirst);
    assert.equal(overflow[0]?.delayMs, DIRECT_OVERFLOW_DIAL_STAGGER_MS);

    class FakeNetBirdWs {
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = 1;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      private readonly timers: Array<ReturnType<typeof setTimeout>> = [];
      constructor(url: string) {
        if (url.includes("100.64.88.21")) {
          this.timers.push(setTimeout(() => {
            if (this.readyState !== 1) return;
            const cipher = new DirectCipher(testAead, key, DIRECT_FROM_HOST);
            const sealed = cipher.seal(JSON.stringify({ type: "welcome", device: "host-mob-nb" }));
            this.onmessage?.({ data: sealed.buffer.slice(sealed.byteOffset, sealed.byteOffset + sealed.byteLength) as ArrayBuffer });
          }, 6));
        }
      }
      send() {}
      close() {
        this.readyState = 3;
        for (const t of this.timers) clearTimeout(t);
      }
    }

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeNetBirdWs;
    try {
      mobileRouteMemory.setRoutePreference("auto");
      const t0 = Date.now();
      const link = await DirectLink.open("host-mob-nb", offer, { onStream: () => {}, onClose: () => {} });
      const elapsedMs = Date.now() - t0;
      try {
        assert.equal(link.kind, "vpn-p2p");
        assert.equal(link.meshProvider, "netbird");
        assert.equal(link.addr, "100.64.88.21");
        assert.ok(elapsedMs < 180, `NetBird P2P race must beat dead LANs fast (got ${elapsedMs}ms)`);
      } finally {
        link.close();
      }
    } finally {
      mobileRouteMemory.setRoutePreference(prevPref);
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    }
  });

  test("MobileSilentDirectUpgradeController upgrades Relay & WebRTC to NetBird P2P make-before-break", async () => {
    let nowMs = 10_000;
    const ctrl = new MobileSilentDirectUpgradeController<MobileSilentUpgradeLinkLike & { closed: boolean }>({
      cooldownMs: 15_000,
      now: () => nowMs,
    });
    const order: string[] = [];

    // 1. Relay (130ms) -> NetBird P2P (9ms)
    let activeA: (MobileSilentUpgradeLinkLike & { closed: boolean }) | undefined;
    const candA = makeFakeLink({ kind: "vpn-p2p", meshProvider: "netbird", rttMs: 9 });
    const rA = await ctrl.probeAndUpgradeHost({
      hostId: "h-mob-a",
      getCurrentLink: () => activeA,
      getRelayRttMs: () => 130,
      dialTcpCandidate: async () => candA,
      onPromote: (next, _prev, reason) => { order.push(`promote:${reason}`); activeA = next; },
    });
    assert.equal(rA.promoted, true);
    assert.equal(rA.reason, "relay-to-netbird-p2p");
    assert.equal(activeA, candA);

    // 2. WebRTC (90ms) -> NetBird P2P (11ms): installs NetBird BEFORE closing WebRTC.
    nowMs += 20_000;
    const oldRtc = makeFakeLink({ kind: "webrtc-p2p", rttMs: 90, onClose: () => order.push("close-old-rtc") });
    let activeB: (MobileSilentUpgradeLinkLike & { closed: boolean }) | undefined = oldRtc;
    const candB = makeFakeLink({ kind: "vpn-p2p", meshProvider: "netbird", rttMs: 11 });
    const rB = await ctrl.probeAndUpgradeHost({
      hostId: "h-mob-b",
      getCurrentLink: () => activeB,
      getRelayRttMs: () => 130,
      dialTcpCandidate: async () => candB,
      onPromote: (next, prev, reason) => {
        order.push(`promote:${reason}`);
        assert.equal(prev?.open, true);
        activeB = next;
        prev?.close();
      },
    });
    assert.equal(rB.promoted, true);
    assert.equal(rB.reason, "webrtc-to-netbird-p2p");
    assert.equal(oldRtc.closed, true);
    assert.deepEqual(order.slice(-2), ["promote:webrtc-to-netbird-p2p", "close-old-rtc"]);
  });

  test("Mobile route labels, keepalive tuning, multi-host priority, and NetBird rapid retry ladder", () => {
    assert.deepEqual(classifyDirectAddr("100.64.88.21", "vpn", "netbird"), { kind: "vpn-p2p", label: "NetBird P2P 直连" });
    assert.deepEqual(classifyDirectAddr("100.64.88.21"), { kind: "vpn-p2p", label: "Tailscale 直连" });

    const info = buildMobileDirectTransportInfo({
      link: { open: true, kind: "vpn-p2p", meshProvider: "netbird", addr: "100.64.88.21", getRttMs: () => 9, isDegradedForInteractive: () => false },
      traffic: { relayBytes: 0, offRelayBytes: 1024 },
      relayOnline: true,
      relayRttMs: 80,
    });
    assert.equal(info.isDirect, true);
    assert.equal(info.label, "NetBird P2P 直连");
    assert.equal(info.meshProvider, "netbird");
    assert.equal(info.statusText, "NetBird P2P 直连 · 9ms");

    assert.deepEqual(resolveMobileDirectKeepaliveConfig("vpn-p2p", false), {
      pingIntervalMs: DIRECT_VPN_KEEPALIVE_MS,
      pongWaitMs: DIRECT_VPN_PONG_WAIT_MS,
    });
    assert.equal(computeMobileSmartDirectRetryMs({ fails: 0, hasNetBirdCandidate: true, fallbackMs: 9_000 }), 2_000);
    assert.equal(computeMobileSmartDirectRetryMs({ fails: 10, hasNetBirdCandidate: true, fallbackMs: 9_000 }), 60_000);

    const prioritized = prioritizeMobileMultiHostDialOrder(["h-cold", "h-nb", "h-sub"], {
      subscribedHostIds: new Set(["h-sub"]),
      netbirdKnownHostIds: new Set(["h-nb"]),
    });
    assert.deepEqual(prioritized.map((p) => p.hostId), ["h-sub", "h-nb", "h-cold"]);
    assert.equal(prioritized[0]?.priority, "high");
  });
});
