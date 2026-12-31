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

  test("P1-2 & P1-3 regression: MobileSilentDirectUpgradeController enforces exponential backoff, permanent unsupported stop, and AbortSignal cancellation", async () => {
    let nowMs = 50_000;
    const ctrl = new MobileSilentDirectUpgradeController<MobileSilentUpgradeLinkLike & { closed: boolean }>({ now: () => nowMs });

    // Generic host backs off 30s -> 60s -> 120s -> 300s -> 900s.
    for (const stepMs of [30_000, 60_000, 120_000, 300_000, 900_000, 900_000]) {
      const r = await ctrl.probeAndUpgradeHost({
        hostId: "m-generic",
        getCurrentLink: () => undefined,
        getRelayRttMs: () => 110,
        dialTcpCandidate: async () => null,
        onPromote: () => { throw new Error("must not promote"); },
        isNetBirdKnown: () => false,
      });
      assert.equal(r.promoted, false);
      assert.equal(ctrl.getHostNextProbeAt("m-generic"), nowMs + stepMs);
      assert.equal(ctrl.canProbeHost("m-generic", "relay"), false);
      nowMs += stepMs;
      assert.equal(ctrl.canProbeHost("m-generic", "relay"), true);
    }

    // NetBird-known host caps at 30s -> 45s -> 60s.
    for (const stepMs of [30_000, 45_000, 60_000, 60_000]) {
      await ctrl.probeAndUpgradeHost({
        hostId: "m-nb",
        getCurrentLink: () => undefined,
        getRelayRttMs: () => 110,
        dialTcpCandidate: async () => null,
        onPromote: () => {},
        isNetBirdKnown: () => true,
      });
      assert.equal(ctrl.getHostNextProbeAt("m-nb"), nowMs + stepMs);
      nowMs += stepMs;
    }

    // Permanent forbidden stops probing forever and survives resetBackoff().
    let unsupCalls = 0;
    const forbRes = await ctrl.probeAndUpgradeHost({
      hostId: "m-forb",
      getCurrentLink: () => undefined,
      getRelayRttMs: () => 110,
      dialTcpCandidate: async () => { throw Object.assign(new Error("forbidden"), { code: "forbidden" }); },
      onPromote: () => { throw new Error("must not promote"); },
      onUnsupported: () => { unsupCalls += 1; },
    });
    assert.equal(forbRes.reason, "unsupported");
    assert.equal(unsupCalls, 1);
    assert.equal(ctrl.getHostNextProbeAt("m-forb"), Infinity);
    ctrl.resetBackoff();
    assert.equal(ctrl.canProbeHost("m-forb", "relay"), false);
    assert.equal(ctrl.canProbeHost("m-nb", "relay"), true);

    // AbortSignal closes late candidate without promoting.
    const ac = new AbortController();
    const late = makeFakeLink({ kind: "vpn-p2p", meshProvider: "netbird", rttMs: 9 });
    let promoted = false;
    const abortRes = await ctrl.probeAndUpgradeHost({
      hostId: "m-abort",
      getCurrentLink: () => undefined,
      getRelayRttMs: () => 110,
      signal: ac.signal,
      dialTcpCandidate: async () => {
        ac.abort();
        return late;
      },
      onPromote: () => { promoted = true; },
    });
    assert.equal(abortRes.promoted, false);
    assert.equal(abortRes.reason, "aborted");
    assert.equal(promoted, false);
    assert.equal(late.closed, true);
  });

  test("P1-1, P1-2 & P1-3 end-to-end Mobile SocketLink: zero slot leak, unsupported stop, and background suspend cancels silent upgrade", async () => {
    const appStateListeners = new Set<(s: string) => void>();
    const mockAppState = {
      currentState: "active",
      addEventListener(_ev: string, fn: (s: string) => void) {
        appStateListeners.add(fn);
        return { remove() { appStateListeners.delete(fn); } };
      },
    };
    (globalThis as unknown as { __b32MockAppState?: typeof mockAppState }).__b32MockAppState = mockAppState;
    registerHooks({
      resolve(specifier: string, ctx: unknown, next: (s: string, ctx: unknown) => unknown) {
        if (specifier === "react-native") {
          return { shortCircuit: true, url: "data:text/javascript,export const AppState=globalThis.__b32MockAppState;export const Platform={OS:'ios'};export default {AppState,Platform};" };
        }
        if (specifier.endsWith("./mobileRtc") || specifier.endsWith("./mobileRtc.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const MOBILE_RTC_SIGNAL_MS=5000;export async function dialMobileRtc(){throw Object.assign(new Error('rtc-disabled'),{code:'unsupported'});}" };
        }
        if (specifier.endsWith("./store") || specifier.endsWith("./store.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,const st={self:null,link:'offline',hasSnapshot:false,rttMs:95,devices:{},agents:{},direct:{},lastError:null,tutorialServerSynced:false,setState(u){Object.assign(st,typeof u==='function'?u(st):u)},reset(){}};export const useLive={getState:()=>st,setState:(u)=>st.setState(u)};const setSt={server:'',deviceId:'m-b32',tutorialStatus:{},set(p){Object.assign(setSt,p)}};export const useSettings={getState:()=>setSt};export const mergeMobileTutorialStatus=(a)=>a;" };
        }
        if (specifier.endsWith("./uiStateSync") || specifier.endsWith("./uiStateSync.ts")) return { shortCircuit: true, url: "data:text/javascript,export const applyMobileRemoteUiState=()=>{};export const hydrateMobileServerUiStateFallback=async()=>{};export const resetMobileUiStateSyncSession=()=>{};export const setMobileUiStateSyncTransport=()=>{};" };
        if (specifier.endsWith("./mock") || specifier.endsWith("./mock.ts")) return { shortCircuit: true, url: "data:text/javascript,export const isMockServer=()=>false;export const mockLink=()=>null;export const mockApi={};" };
        if (specifier.endsWith("./update") || specifier.endsWith("./update.ts")) return { shortCircuit: true, url: "data:text/javascript,export const currentVersion=()=>'0.3.47';export const notifyReleaseAvailable=()=>{};" };
        if (specifier.endsWith("./assistant") || specifier.endsWith("./assistant.ts")) return { shortCircuit: true, url: "data:text/javascript,export const loadAssistant=async()=>{};export const onAssistantFrame=()=>{};" };
        if (specifier.endsWith("./assistantAttachments") || specifier.endsWith("./assistantAttachments.ts")) return { shortCircuit: true, url: "data:text/javascript,export const clearMobileAssistantAttachmentCache=()=>{};" };
        if (specifier.endsWith("./mobileSessionEventsCache") || specifier.endsWith("./mobileSessionEventsCache.ts")) return { shortCircuit: true, url: "data:text/javascript,export const clearMobileSessionEventsCache=()=>{};export const setMobileSessionEventsCacheScope=()=>{};" };
        if (specifier.endsWith("./assistantConfig") || specifier.endsWith("./assistantConfig.ts")) return { shortCircuit: true, url: "data:text/javascript,export const onLinkBack=()=>{};" };
        if (specifier.endsWith("./mobileBotRoomLiveSync") || specifier.endsWith("./mobileBotRoomLiveSync.ts")) return { shortCircuit: true, url: "data:text/javascript,export const notifyMobileBotRoomChanged=()=>{};export const resetMobileBotRoomLiveSync=()=>{};" };
        if (specifier.endsWith("./applog") || specifier.endsWith("./applog.ts")) return { shortCircuit: true, url: "data:text/javascript,export const applog=()=>{};" };
        if (specifier.endsWith("./assistantWorkspace") || specifier.endsWith("./assistantWorkspace.ts")) return { shortCircuit: true, url: "data:text/javascript,export const invalidateAssistantWorkspace=()=>{};" };
        if (specifier.endsWith("./mobileAssistantEtag") || specifier.endsWith("./mobileAssistantEtag.ts")) return { shortCircuit: true, url: "data:text/javascript,export const clearMobileAssistantStateEtag=()=>{};export const getMobileAssistantStateEtag=()=>null;export const setMobileAssistantStateEtag=()=>{};" };
        if (specifier.endsWith("./mobileFullFileReadCache") || specifier.endsWith("./mobileFullFileReadCache.ts")) return { shortCircuit: true, url: "data:text/javascript,export const buildFullFileReadViewerScope=()=>'';export const clearFullFileReadCache=()=>{};export const setFullFileReadViewerScope=()=>{};" };
        if (specifier.startsWith("./") && !/\.[a-z]+$/i.test(specifier) && (ctx as { parentURL?: string })?.parentURL?.includes("/apps/mobile/src/lib/")) {
          return next(`${specifier}.ts`, ctx);
        }
        return next(specifier, ctx);
      },
    });

    const origWs = globalThis.WebSocket;
    const origSetInterval = globalThis.setInterval;
    const sweepTicks: Array<() => void> = [];
    const offersByHost = new Map<string, number>();
    let directWsCreated = 0;
    let directWsClosed = 0;
    const relayHolder: { ws: MockMobileWs | null } = { ws: null };
    const key = new Uint8Array(32).fill(9);
    const ticket = "mob-bg-ticket";

    class MockMobileWs {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readyState = 1;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
      readonly isDirect: boolean;
      constructor(url: string) {
        this.isDirect = !url.includes("/v1/ws");
        if (!this.isDirect) {
          relayHolder.ws = this;
          queueMicrotask(() => this.onopen?.());
        } else {
          directWsCreated += 1;
          // Hold direct socket open slightly so background suspend aborts it mid-flight!
          setTimeout(() => {
            if (this.readyState === 3) return;
            this.onopen?.();
            const c = new DirectCipher(testAead, key, DIRECT_FROM_HOST);
            this.onmessage?.({ data: c.seal(JSON.stringify({ type: "welcome", device: "h-bg" })) });
          }, 40);
        }
      }
      send(raw: unknown) {
        if (this.isDirect || typeof raw !== "string") return;
        const f = JSON.parse(raw) as { type?: string; id?: string; to?: string; method?: string };
        if (f.type === "rpc" && f.method === "direct.offer" && f.to && f.id) {
          offersByHost.set(f.to, (offersByHost.get(f.to) ?? 0) + 1);
          if (f.to === "h-unsup") {
            queueMicrotask(() => {
              this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, error: { code: "unsupported", message: "no direct" } }) });
            });
            return;
          }
          if (f.to === "h-bg") {
            queueMicrotask(() => {
              this.onmessage?.({
                data: JSON.stringify({
                  type: "rpc_result",
                  id: f.id,
                  result: {
                    port: 7421,
                    addrs: ["100.64.88.21"],
                    endpoints: [{ host: "100.64.88.21", port: 7421, kind: "vpn", meshProvider: "netbird" }],
                    ticket,
                    key: toBase64(key),
                  },
                }),
              });
            });
            return;
          }
          queueMicrotask(() => {
            this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, error: { code: "offline", message: "offline" } }) });
          });
        }
      }
      close() {
        if (this.readyState !== 3) {
          this.readyState = 3;
          if (this.isDirect) directWsClosed += 1;
        }
      }
    }

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockMobileWs;
    (globalThis as unknown as { setInterval: unknown }).setInterval = (fn: () => void, ms?: number) => {
      if (ms === 20_000) sweepTicks.push(fn);
      return origSetInterval(() => {}, 60_000);
    };
    const prevPref = mobileRouteMemory.getRoutePreference();
    mobileRouteMemory.setRoutePreference("auto");
    let relayMod: { startLink: (s: string, t: string) => void; stopLink: () => void; getDirectTransportInfo: (id: string) => { isDirect: boolean } } | null = null;
    try {
      relayMod = await import("../src/lib/relay.ts");
      relayMod.startLink("https://pocket.example.com", "tok-mob-p1");
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(relayHolder.ws && sweepTicks.length >= 1);
      relayHolder.ws.onmessage?.({ data: JSON.stringify({ type: "welcome", device: { id: "m-b32", kind: "phone", name: "Phone", online: true } }) });
      relayHolder.ws.onmessage?.({
        data: JSON.stringify({
          type: "snapshot",
          devices: [
            { id: "h-unsup", kind: "host", name: "Unsupported", online: true },
            { id: "h-bg", kind: "host", name: "BgHost", online: true },
          ],
          agents: [],
        }),
      });
      await new Promise((r) => setTimeout(r, 20));

      // Trigger sweep while active, then IMMEDIATELY transition AppState -> background mid-flight!
      sweepTicks[0]!();
      await new Promise((r) => setTimeout(r, 10));
      mockAppState.currentState = "background";
      for (const l of appStateListeners) l("background");
      await new Promise((r) => setTimeout(r, 70));

      // Background suspend MUST have aborted the in-flight silent upgrade and never installed an unsuspended direct socket!
      assert.equal(relayMod.getDirectTransportInfo("h-bg").isDirect, false, "backgrounded app must NEVER install an unsuspended direct link");
      if (directWsCreated > 0) {
        assert.equal(directWsClosed, directWsCreated, "aborted in-flight direct socket must be closed cleanly");
      }

      // Return to foreground and run multiple sweeps: unsupported host receives at most 1 offer and stops permanently.
      const unsupAfterFirstSweep = offersByHost.get("h-unsup") ?? 0;
      assert.ok(unsupAfterFirstSweep >= 1, "h-unsup must have received its unsupported response");
      mockAppState.currentState = "active";
      for (let i = 0; i < 4; i++) {
        sweepTicks[0]!();
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(offersByHost.get("h-unsup"), unsupAfterFirstSweep, "unsupported host must never re-probe across foreground sweeps");
    } finally {
      relayMod?.stopLink();
      mobileRouteMemory.setRoutePreference(prevPref);
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
      (globalThis as unknown as { setInterval: unknown }).setInterval = origSetInterval;
      delete (globalThis as unknown as { __b32MockAppState?: unknown }).__b32MockAppState;
    }
  });
});
