/**
 * Permanent P0 Desktop Multi-Device NetBird P2P Engine & Real Loopback Integration Suite (`b32`):
 * - Real loopback Happy-Eyeballs race: dead/slow LAN + fast NetBird P2P wins in milliseconds
 * - Make-before-break silent background upgrade: Relay -> NetBird P2P & WebRTC -> NetBird P2P
 * - Multi-host parallel isolation & priority dialing (dead host never blocks N-1 healthy NetBird hosts)
 * - NetBird rapid transient jitter recovery (`2s..60s` instead of 30m blacklisting) + 12s/6s NAT keepalive
 * - Clean zero-emoji UI status badges (`NetBird P2P 直连 · Xms`) across Desktop & H5 diagnostics
 */
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as Tooltip from "@radix-ui/react-tooltip";
import ts from "typescript";
import { WebSocketServer } from "ws";
import {
  DIRECT_FROM_HOST,
  DIRECT_PATH,
  DIRECT_VPN_KEEPALIVE_MS,
  DIRECT_VPN_PONG_WAIT_MS,
  DirectCipher,
  type DirectAead,
  type DirectEndpoint,
  type DirectMeshProvider,
  type DirectOffer,
  type DirectTransportRouteKind,
} from "@herdr-pocket/protocol";
import { DirectLink } from "../src/lib/direct.ts";
import {
  SilentDirectUpgradeController,
  computeSmartDirectRetryBackoffMs,
  offerHasNetBirdEndpoint,
  prioritizeMultiHostDialOrder,
  probeMultiHostParallel,
  resolveDirectKeepaliveConfig,
  resolveMeshProviderFromOffer,
  shouldUpgradeActiveDirectLink,
  sortVpnEndpointsNetBirdFirst,
  type SilentUpgradeLinkLike,
} from "../src/lib/netbirdP2pEngine.ts";
import { describeHostTransport } from "../src/lib/networkMeta.ts";
import { buildHostConnectionDiagnosis } from "../src/lib/connectionDiagnosticsModel.ts";
import { buildWebHostConnectionDiagnosis } from "../src/mobile/mobileHostConnectionModel.ts";
import { liveStore } from "../src/lib/store.ts";
import { native } from "../src/lib/native.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default '';", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { ConnectionQuickPopover } = await import("../src/components/ConnectionQuickPopover.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");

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

function makeFakeUpgradeLink(opts: {
  linkKind: DirectTransportRouteKind;
  meshProvider?: DirectMeshProvider;
  rttMs: number | null;
  open?: boolean;
  onClose?: () => void;
}): SilentUpgradeLinkLike & { closed: boolean } {
  const link = {
    open: opts.open ?? true,
    closed: false,
    linkKind: opts.linkKind,
    meshProvider: opts.meshProvider,
    getRttMs: () => opts.rttMs,
    measureRtt: async () => opts.rttMs,
    close() {
      this.open = false;
      this.closed = true;
      opts.onClose?.();
    },
  };
  return link;
}

describe("b32 Desktop: NetBird P2P Engine, Silent Upgrade, Multi-Host Pool & UI Labels", () => {
  test("Happy-Eyeballs real loopback race: slow dead LAN + fast NetBird P2P wins in milliseconds with meshProvider=netbird", async () => {
    const key = randomBytes(32);
    const ticket = "nb-real-ticket";
    const httpSrv = createServer();
    const wss = new WebSocketServer({ noServer: true });
    httpSrv.on("upgrade", (req, sock, head) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname !== DIRECT_PATH || u.searchParams.get("ticket") !== ticket) {
        sock.destroy();
        return;
      }
      wss.handleUpgrade(req, sock, head, (ws) => {
        const cipher = new DirectCipher(nodeAead, key, DIRECT_FROM_HOST);
        ws.on("message", (buf) => {
          const bytes = Buffer.isBuffer(buf) ? new Uint8Array(buf) : new Uint8Array(buf as ArrayBuffer);
          const text = cipher.open(bytes);
          if (!text) return;
          const f = JSON.parse(text) as { type: string; id?: string; t?: number };
          if (f.type === "ping") ws.send(cipher.seal(JSON.stringify({ type: "pong", t: f.t })), { binary: true });
          if (f.type === "rpc") ws.send(cipher.seal(JSON.stringify({ type: "rpc_result", id: f.id, result: { ok: true } })), { binary: true });
        });
        ws.send(cipher.seal(JSON.stringify({ type: "welcome", device: "host-nb-fast" })), { binary: true });
      });
    });
    await new Promise<void>((r) => httpSrv.listen(0, "127.0.0.1", r));
    const localWsPort = (httpSrv.address() as { port: number }).port;

    const origAvail = native.available;
    const origOpenTunnel = native.openDirectTunnel;
    try {
      native.available = () => true;
      // Simulate concurrent native LAN lane stalling (1200ms) while NetBird VPN lane succeeds in 8ms via real loopback WS.
      native.openDirectTunnel = async (_addrs, _port, _hostId, eps) => {
        const isVpnLane = Boolean(eps?.some((e) => e.kind === "vpn"));
        if (!isVpnLane) {
          await new Promise((r) => setTimeout(r, 1_200));
          throw new Error("lan timed out");
        }
        await new Promise((r) => setTimeout(r, 8));
        return { localPort: localWsPort, remoteAddr: "100.64.55.9", remotePort: 7421, endpointKind: "vpn" };
      };

      const offer: DirectOffer = {
        port: 7421,
        addrs: ["192.168.99.10", "192.168.99.11", "100.64.55.9"],
        endpoints: [
          { host: "192.168.99.10", port: 7421, kind: "lan" },
          { host: "192.168.99.11", port: 7421, kind: "lan" },
          { host: "100.64.55.9", port: 7421, kind: "vpn", meshProvider: "netbird", priority: 2 },
        ],
        ticket,
        key: key.toString("base64"),
        expiresAt: Date.now() + 60_000,
      };
      assert.equal(offerHasNetBirdEndpoint(offer), true);
      assert.equal(resolveMeshProviderFromOffer(offer, "100.64.55.9", "vpn"), "netbird");

      const t0 = Date.now();
      const link = await DirectLink.open("host-nb-fast", offer, { onStream: () => {}, onClose: () => {} }, { tcpOnly: true });
      const elapsedMs = Date.now() - t0;
      try {
        assert.equal(link.linkKind, "vpn-p2p");
        assert.equal(link.meshProvider, "netbird");
        assert.equal(link.displayAddr, "100.64.55.9");
        assert.ok(elapsedMs < 300, `NetBird P2P race must beat 1200ms dead LAN (got ${elapsedMs}ms)`);
        const rtt = await link.measureRtt(1_000);
        assert.ok(typeof rtt === "number" && rtt > 0 && rtt < 200);
        assert.deepEqual(await link.call("host.info", {}), { ok: true });
      } finally {
        link.close();
      }
    } finally {
      native.available = origAvail;
      native.openDirectTunnel = origOpenTunnel;
      wss.close();
      httpSrv.close();
    }
  });

  test("SilentDirectUpgradeController performs make-before-break upgrades from Relay & WebRTC to NetBird P2P without dropping streams", async () => {
    let nowMs = 50_000;
    const ctrl = new SilentDirectUpgradeController<SilentUpgradeLinkLike & { closed: boolean }>({
      cooldownMs: 15_000,
      now: () => nowMs,
    });
    const events: string[] = [];

    // 1. Relay (120ms) -> NetBird P2P (10ms): promotes immediately.
    let active: (SilentUpgradeLinkLike & { closed: boolean }) | undefined = undefined;
    const nbCandidate1 = makeFakeUpgradeLink({ linkKind: "vpn-p2p", meshProvider: "netbird", rttMs: 10 });
    const res1 = await ctrl.probeAndUpgradeHost({
      hostId: "host-a",
      getCurrentLink: () => active,
      getRelayRttMs: () => 120,
      dialTcpCandidate: async () => nbCandidate1,
      onPromote: (newLink, prevLink, reason) => {
        events.push(`promote:${reason}`);
        active = newLink;
        assert.equal(prevLink, undefined);
      },
    });
    assert.equal(res1.promoted, true);
    assert.equal(res1.reason, "relay-to-netbird-p2p");
    assert.equal(active, nbCandidate1);

    // 2. Active WebRTC (85ms) -> NetBird P2P (12ms): make-before-break installs NetBird FIRST, then closes WebRTC!
    nowMs += 20_000;
    const oldRtc = makeFakeUpgradeLink({
      linkKind: "webrtc-p2p",
      rttMs: 85,
      onClose: () => events.push("close-old-webrtc"),
    });
    let activeB: (SilentUpgradeLinkLike & { closed: boolean }) | undefined = oldRtc;
    const nbCandidate2 = makeFakeUpgradeLink({ linkKind: "vpn-p2p", meshProvider: "netbird", rttMs: 12 });
    const res2 = await ctrl.probeAndUpgradeHost({
      hostId: "host-b",
      getCurrentLink: () => activeB,
      getRelayRttMs: () => 120,
      dialTcpCandidate: async () => nbCandidate2,
      onPromote: (newLink, prevLink, reason) => {
        events.push(`promote:${reason}`);
        assert.equal(prevLink?.open, true, "previous WebRTC link MUST still be open until new NetBird link is installed");
        activeB = newLink;
        prevLink?.close();
      },
    });
    assert.equal(res2.promoted, true);
    assert.equal(res2.reason, "udp-to-netbird-p2p");
    assert.equal(activeB, nbCandidate2);
    assert.equal(oldRtc.closed, true);
    assert.deepEqual(events.slice(-2), ["promote:udp-to-netbird-p2p", "close-old-webrtc"]);

    // 3. Never downgrades local loopback, respects 1.3x RTT hysteresis on same-tier switches.
    assert.equal(
      shouldUpgradeActiveDirectLink({ currentKind: "local", currentRttMs: 2, candidateKind: "vpn-p2p", candidateRttMs: 1 }).upgrade,
      false,
    );
    assert.equal(
      shouldUpgradeActiveDirectLink({ currentKind: "vpn-p2p", currentRttMs: 12, candidateKind: "lan-p2p", candidateRttMs: 10 }).upgrade,
      false,
    );
    assert.equal(
      shouldUpgradeActiveDirectLink({ currentKind: "vpn-p2p", currentRttMs: 20, candidateKind: "lan-p2p", candidateRttMs: 5 }).upgrade,
      true,
    );
  });

  test("Multi-host parallel probing isolates dead hosts, prioritizes active/NetBird devices, and applies NetBird jitter backoff & 12s/6s keepalive", async () => {
    const ordered = prioritizeMultiHostDialOrder(["h-cold", "h-nb", "h-active", "h-nb-2"], {
      subscribedHostIds: new Set(["h-active"]),
      netbirdKnownHostIds: new Set(["h-nb", "h-nb-2"]),
    });
    assert.deepEqual(
      ordered.map((x) => [x.hostId, x.priority, x.tier]),
      [
        ["h-active", "high", "subscribed"],
        ["h-nb", "normal", "netbird_warm"],
        ["h-nb-2", "normal", "netbird_warm"],
        ["h-cold", "normal", "standard"],
      ],
    );

    const hosts = ["h-dead", "h-1", "h-2", "h-3", "h-4", "h-5", "h-6"];
    const t0 = Date.now();
    const outcomes = await probeMultiHostParallel(hosts, async (id) => {
      if (id === "h-dead") {
        await new Promise((r) => setTimeout(r, 40));
        throw new Error("timeout");
      }
      await new Promise((r) => setTimeout(r, 5));
      return { rttMs: 8 };
    }, 8);
    assert.ok(Date.now() - t0 < 200);
    assert.equal(outcomes.filter((o) => o.ok).length, 6);
    assert.equal(outcomes.find((o) => o.hostId === "h-dead")?.ok, false);

    // NetBird soft jitter retry ladder stays capped at 60s instead of 30m bans.
    assert.equal(computeSmartDirectRetryBackoffMs({ fails: 1, isLocal: false, hasNetBirdCandidate: true }), 2_000);
    assert.equal(computeSmartDirectRetryBackoffMs({ fails: 2, isLocal: false, hasNetBirdCandidate: true }), 4_000);
    assert.equal(computeSmartDirectRetryBackoffMs({ fails: 10, isLocal: false, hasNetBirdCandidate: true }), 60_000);
    assert.equal(computeSmartDirectRetryBackoffMs({ fails: 10, isLocal: false, hasNetBirdCandidate: false }), 30 * 60_000);

    // VPN keepalive uses 12s / 6s to keep WireGuard NAT mappings warm.
    assert.deepEqual(resolveDirectKeepaliveConfig("vpn-p2p", "ws"), {
      pingIntervalMs: DIRECT_VPN_KEEPALIVE_MS,
      pongWaitMs: DIRECT_VPN_PONG_WAIT_MS,
    });

    // NetBird VPN endpoints sort strictly ahead of generic OpenVPN endpoints.
    const sortedVpn = sortVpnEndpointsNetBirdFirst([
      { host: "10.8.1.6", port: 7421, kind: "vpn", meshProvider: "vpn", priority: 5 },
      { host: "100.64.77.21", port: 7421, kind: "vpn", meshProvider: "netbird", priority: 2 },
    ] satisfies DirectEndpoint[]);
    assert.equal(sortedVpn[0]?.host, "100.64.77.21");
  });

  test("UI badges render zero-emoji NetBird P2P 直连 · Xms across Desktop, Popover SSR, and H5 diagnostics", () => {
    const nbBadge = describeHostTransport("100.64.77.21", {
      addr: "100.64.77.21",
      linkKind: "vpn-p2p",
      meshProvider: "netbird",
      rttMs: 11,
    });
    assert.deepEqual(
      { via: nbBadge.via, label: nbBadge.label, shortLabel: nbBadge.shortLabel },
      { via: "direct", label: "NetBird P2P 直连", shortLabel: "NetBird" },
    );

    const genericVpnBadge = describeHostTransport("100.64.77.22", {
      addr: "100.64.77.22",
      linkKind: "vpn-p2p",
      rttMs: 14,
    });
    assert.equal(genericVpnBadge.label, "VPN 直连");

    const diag = buildHostConnectionDiagnosis({
      device: { id: "h-nb-ui", name: "Studio Mac", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: 1 },
      relayLink: "online",
      relayRttMs: 68,
      directAddr: "100.64.77.21",
      directMeta: { addr: "100.64.77.21", linkKind: "vpn-p2p", meshProvider: "netbird", rttMs: 11 },
    });
    assert.equal(diag.activeRouteLabel, "NetBird P2P 直连");
    assert.equal(diag.hops.find((x) => x.id === "direct_link")?.detail, "NetBird P2P 直连 · 11ms");

    const webDiag = buildWebHostConnectionDiagnosis({
      device: { id: "h-nb-ui", name: "Studio Mac", online: true, platform: "darwin" },
      relayLink: "online",
      relayRttMs: 68,
      directKind: "vpn-p2p",
      meshProvider: "netbird",
      directRttMs: 11,
    });
    assert.equal(webDiag.activeRouteLabel, "NetBird P2P 直连");
    assert.equal(webDiag.hops.find((x) => x.id === "direct")?.detail, "NetBird P2P 直连 · 11 ms");

    liveStore.set({
      link: "online",
      rttMs: 68,
      devices: {
        "h-nb-ui": { id: "h-nb-ui", name: "Studio Mac", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: 1 },
      },
      direct: { "h-nb-ui": "100.64.77.21" },
      directMeta: { "h-nb-ui": { addr: "100.64.77.21", linkKind: "vpn-p2p", meshProvider: "netbird", rttMs: 11 } },
      hostProbeRttMs: { "h-nb-ui": 11 },
    });
    const html = renderToStaticMarkup(
      h(Tooltip.Provider, null, h(ToastProvider, null, h(ConnectionQuickPopover, { open: true, anchorEl: null, onClose: () => {} }))),
    );
    assert.match(html, /NetBird P2P 直连 · 11ms/);
    // Zero emoji guardrail.
    assert.equal(/\p{Extended_Pictographic}/u.test(html), false);
  });
});
