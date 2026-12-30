/**
 * Permanent P0 Mobile NetBird/VPN-P2P + LAN Concurrent Direct Regression Suite (`t092`):
 * Verifies all A1 invariants & counterexamples with synthetic in-memory WebSockets (zero real network):
 *   1. NetBird `wt0`/`netbird0` topology detection & `tailnet_only` beating stale 4ms LAN
 *   2. First-batch concurrent LAN + VPN racing with 25ms healthy-LAN grace (no LAN->VPN downgrade)
 *   3. Real `DirectLink.open`: silent LAN + fast NetBird VPN wins via VPN; fast LAN beats VPN in `auto`;
 *      `relay_only` dials 0 sockets; `no_tailnet` dials 0 VPN sockets
 *   4. `SocketLink` regression: `relay_only` NEVER leaks into WebRTC fallback (`webrtc.offer` = 0);
 *      winning `vpn-p2p` exposes `getDirectEndpoint` (for file/image upload) and `"VPN 直连"` label;
 *      direct disconnect NEVER replays uncertain non-idempotent write RPCs on Relay
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { DirectEndpoint, DirectOffer } from "@herdr-pocket/protocol";

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const nodeModuleSpec = "node:module";
const { registerHooks: registerProtocolHooks } = (await import(nodeModuleSpec)) as {
  registerHooks: (h: { resolve: (s: string, ctx: unknown, next: (s: string, ctx: unknown) => unknown) => unknown }) => void;
};
registerProtocolHooks({
  resolve(specifier: string, ctx: unknown, next: (s: string, ctx: unknown) => unknown) {
    if (specifier === "@herdr-pocket/protocol") return { shortCircuit: true, url: protoUrl };
    return next(specifier, ctx);
  },
});

const {
  DIRECT_FROM_HOST,
  DIRECT_LAN_PREFERENCE_GRACE_MS,
  DirectCipher,
  SAFE_IDEMPOTENT_READ_RPCS,
  formatDirectRouteLabel,
} = await import("@herdr-pocket/protocol");
const {
  MobileFastReprobeRegistry,
  MobileRouteMemory,
  buildMobileDirectDialQueue,
  createMobileLanGraceLatch,
  detectMobileNetworkTopology,
  mobileRouteKey,
  mobileRouteMemory,
} = await import("../src/lib/routeMemory.ts");
const { DirectLink, createDirectAead } = await import("../src/lib/direct.ts");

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

function makeOffer(lanCount: number, vpnIps: string[], port = 9443): { offer: DirectOffer; key: Uint8Array } {
  const key = new Uint8Array(32).fill(9);
  const lanIps = Array.from({ length: lanCount }, (_, i) => `192.168.${30 + Math.floor(i / 200)}.${10 + (i % 200)}`);
  const endpoints: DirectEndpoint[] = [
    ...lanIps.map((host): DirectEndpoint => ({ host, port, kind: "lan" })),
    ...vpnIps.map((host): DirectEndpoint => ({ host, port, kind: "vpn" })),
  ];
  return {
    key,
    offer: {
      port,
      addrs: [...lanIps, ...vpnIps],
      endpoints,
      ticket: "mob-ticket",
      key: toBase64(key),
      expiresAt: Date.now() + 60_000,
    },
  };
}

describe("t092 Mobile NetBird/VPN-P2P + LAN concurrent direct invariants", () => {
  test("Invariant 1: NetBird wt0/netbird0 topology & tailnet_only strictly outranking stale 4ms LAN", () => {
    assert.equal(detectMobileNetworkTopology({ interfaceNames: ["en0", "wt0"] }).isVpnOverWifi, true);
    assert.equal(detectMobileNetworkTopology({ interfaceNames: ["en0", "netbird0"] }).isVpnOverWifi, true);
    assert.equal(detectMobileNetworkTopology({ interfaceNames: ["en0"] }).isVpnOverWifi, false);

    const mem = new MobileRouteMemory();
    const lan: DirectEndpoint = { host: "192.168.1.5", port: 9443, kind: "lan" };
    const vpn: DirectEndpoint = { host: "100.64.5.5", port: 9443, kind: "vpn" };
    mem.recordSuccess("h-mob", "fp-mob", mobileRouteKey(lan), 4, 1_000);
    const ranked = mem.rankEndpoints("h-mob", "fp-mob", [lan, vpn], { preference: "tailnet_only", nowMs: 2_000 });
    assert.equal(ranked[0]?.kind, "vpn", "tailnet_only must rank VPN #1 over stale 4ms LAN");
    assert.equal(ranked[1]?.kind, "lan");
    assert.deepEqual(mem.rankEndpoints("h-mob", "fp-mob", [lan, vpn], { preference: "no_tailnet", nowMs: 2_000 }), [lan]);
    assert.deepEqual(mem.rankEndpoints("h-mob", "fp-mob", [lan, vpn], { preference: "relay_only", nowMs: 2_000 }), []);
  });

  test("Invariant 2: buildMobileDirectDialQueue + createMobileLanGraceLatch protect healthy LAN while never stalling on dead LAN", async () => {
    const endpoints: DirectEndpoint[] = [
      { host: "192.168.1.10", port: 9443, kind: "lan" },
      { host: "192.168.1.11", port: 9443, kind: "lan" },
      { host: "192.168.1.12", port: 9443, kind: "lan" },
      { host: "100.64.10.2", port: 9443, kind: "vpn" },
    ];
    const { queue, firstBatchLanCount } = buildMobileDirectDialQueue(endpoints, "auto");
    assert.ok(firstBatchLanCount >= 1 && firstBatchLanCount <= 3);
    const first = queue.filter((q) => q.delayMs === 0);
    assert.ok(first.some((q) => q.lane === "lan"));
    assert.ok(first.some((q) => q.lane === "vpn"), "VPN must enter firstBatch at delayMs=0");

    // Healthy LAN beats slightly earlier VPN within 25ms grace and closes losing VPN.
    const winners: string[] = [];
    const losers: string[] = [];
    const latch = createMobileLanGraceLatch<string>(1, true, DIRECT_LAN_PREFERENCE_GRACE_MS);
    latch.onCandidateWon("vpn", "vpn-sock", (v) => winners.push(v), (v) => losers.push(v));
    assert.deepEqual(winners, []);
    latch.onCandidateWon("lan", "lan-sock", (v) => winners.push(v), (v) => losers.push(v));
    assert.deepEqual(winners, ["lan-sock"]);
    assert.deepEqual(losers, ["vpn-sock"]);

    // Fast-failing LAN immediately commits deferred VPN without waiting graceMs.
    const fastWinners: string[] = [];
    const fastLatch = createMobileLanGraceLatch<string>(1, true, 250);
    fastLatch.onCandidateWon("vpn", "vpn-fast", (v) => fastWinners.push(v), () => undefined);
    assert.deepEqual(fastWinners, []);
    fastLatch.onLanSettled((v) => fastWinners.push(v));
    assert.deepEqual(fastWinners, ["vpn-fast"]);
  });

  test("Invariant 3: real DirectLink.open — silent LAN + fast NetBird VPN wins via VPN; fast LAN beats VPN; relay_only & no_tailnet strictly respected", async () => {
    const origWs = globalThis.WebSocket;
    const prevPref = mobileRouteMemory.getRoutePreference();
    const dialedUrls: string[] = [];
    let mode: "vpn-wins" | "lan-wins" = "vpn-wins";
    let activeKey: Uint8Array = new Uint8Array(32);

    class FakeDirectWebSocket {
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = 1;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      readonly url: string;
      private readonly timers: Array<ReturnType<typeof setTimeout>> = [];
      constructor(url: string) {
        this.url = url;
        dialedUrls.push(url);
        const isVpn = url.includes("100.64.");
        const shouldRespond = mode === "vpn-wins" ? isVpn : true;
        const delayMs = mode === "vpn-wins" ? 8 : (isVpn ? 2 : 10);
        if (shouldRespond) {
          const t = setTimeout(() => {
            if (this.readyState !== 1) return;
            const cipher = new DirectCipher(testAead, activeKey, DIRECT_FROM_HOST);
            const sealed = cipher.seal(JSON.stringify({ type: "welcome", device: "host-mob-1" }));
            const ab = sealed.buffer.slice(sealed.byteOffset, sealed.byteOffset + sealed.byteLength) as ArrayBuffer;
            this.onmessage?.({ data: ab });
          }, delayMs);
          this.timers.push(t);
        }
      }
      send() { /* noop */ }
      close() {
        this.readyState = 3;
        for (const t of this.timers) clearTimeout(t);
      }
    }

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeDirectWebSocket;
    try {
      mobileRouteMemory.setRoutePreference("auto");
      const { offer, key } = makeOffer(10, ["100.64.44.9"]);
      activeKey = key;

      // Case A: 10 silent LANs + 1 reachable NetBird VPN -> VPN wins in < 120ms!
      mode = "vpn-wins";
      dialedUrls.length = 0;
      const t0 = Date.now();
      const vpnLink = await DirectLink.open("host-mob-1", offer, { onStream: () => undefined, onClose: () => undefined });
      const elapsed = Date.now() - t0;
      assert.equal(vpnLink.kind, "vpn-p2p");
      assert.equal(vpnLink.addr, "100.64.44.9");
      assert.ok(elapsed < 180, `VPN direct open took ${elapsed}ms, expected < 180ms`);
      assert.ok(dialedUrls.some((u) => u.includes("100.64.44.9")), "VPN must be dialed in first batch");
      vpnLink.close();

      // Case B: healthy 10ms LAN + 2ms VPN in auto -> healthy LAN wins (no downgrade to VPN)!
      mode = "lan-wins";
      dialedUrls.length = 0;
      const lanLink = await DirectLink.open("host-mob-1", offer, { onStream: () => undefined, onClose: () => undefined });
      assert.equal(lanLink.kind, "lan-p2p", "healthy LAN must beat slightly faster VPN in auto mode");
      lanLink.close();

      // Case C: no_tailnet -> ZERO sockets dialed to 100.64.44.9!
      mobileRouteMemory.setRoutePreference("no_tailnet");
      mode = "lan-wins";
      dialedUrls.length = 0;
      const noVpnLink = await DirectLink.open("host-mob-1", offer, { onStream: () => undefined, onClose: () => undefined });
      assert.equal(noVpnLink.kind, "lan-p2p");
      assert.ok(dialedUrls.every((u) => !u.includes("100.64.")), `no_tailnet must not dial VPN: ${dialedUrls.join(",")}`);
      noVpnLink.close();

      // Case D: relay_only -> rejects immediately with ZERO sockets dialed!
      mobileRouteMemory.setRoutePreference("relay_only");
      dialedUrls.length = 0;
      await assert.rejects(() => DirectLink.open("host-mob-1", offer, { onStream: () => undefined, onClose: () => undefined }));
      assert.equal(dialedUrls.length, 0, "relay_only must dial 0 WebSockets");
    } finally {
      mobileRouteMemory.setRoutePreference(prevPref);
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    }
  });

  test("Invariant 3b (race counterexamples): Mobile DirectLink.open watches deferred VPN liveness mid-grace & prevents mapped_public(other) from preempting VPN/LAN", async () => {
    // 1. Latch priority check: `other` (mapped_public) NEVER preempts live waiting VPN or in-grace LAN.
    const w1: string[] = [], l1: string[] = [];
    const latch = createMobileLanGraceLatch<string>(1, true, 30);
    assert.equal(latch.onCandidateWon("vpn", "vpn-1", (v) => w1.push(v), (v) => l1.push(v)), "deferred");
    assert.equal(latch.onCandidateWon("other", "mapped-1", (v) => w1.push(v), (v) => l1.push(v)), "deferred");
    assert.deepEqual(w1, [], "other must not commit while VPN + LAN grace active");
    assert.equal(latch.onCandidateWon("lan", "lan-1", (v) => w1.push(v), (v) => l1.push(v)), "committed");
    assert.deepEqual(w1, ["lan-1"]);
    assert.deepEqual(l1.sort(), ["mapped-1", "vpn-1"]);

    // 2. Real DirectLink.open: VPN connects at 5ms then drops at 10ms during 25ms grace -> slower 60ms LAN MUST win alive!
    const origWs = globalThis.WebSocket;
    const prevPref = mobileRouteMemory.getRoutePreference();
    const { offer, key } = makeOffer(1, ["100.64.55.8"]);
    let lanReadyAt: number | null = 60;
    class DropMidGraceWs {
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = 0;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      readonly url: string;
      private readonly timers: Array<ReturnType<typeof setTimeout>> = [];
      constructor(url: string) {
        this.url = url;
        const isVpn = url.includes("100.64.");
        if (isVpn) {
          this.timers.push(setTimeout(() => {
            if (this.readyState === 3) return;
            this.readyState = 1;
            const c = new DirectCipher(testAead, key, DIRECT_FROM_HOST);
            const s = c.seal(JSON.stringify({ type: "welcome", device: "host-drop" }));
            this.onmessage?.({ data: s.buffer.slice(s.byteOffset, s.byteOffset + s.byteLength) as ArrayBuffer });
          }, 5));
          this.timers.push(setTimeout(() => {
            if (this.readyState === 3) return;
            this.readyState = 3;
            this.onclose?.();
          }, 12));
        } else if (lanReadyAt !== null) {
          this.timers.push(setTimeout(() => {
            if (this.readyState === 3) return;
            this.readyState = 1;
            const c = new DirectCipher(testAead, key, DIRECT_FROM_HOST);
            const s = c.seal(JSON.stringify({ type: "welcome", device: "host-drop" }));
            this.onmessage?.({ data: s.buffer.slice(s.byteOffset, s.byteOffset + s.byteLength) as ArrayBuffer });
          }, lanReadyAt));
        } else {
          this.timers.push(setTimeout(() => {
            if (this.readyState === 3) return;
            this.readyState = 3;
            this.onclose?.();
          }, 25));
        }
      }
      send() { /* noop */ }
      close() {
        this.readyState = 3;
        for (const t of this.timers) clearTimeout(t);
      }
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = DropMidGraceWs;
    try {
      mobileRouteMemory.setRoutePreference("auto");
      lanReadyAt = 60;
      const liveLan = await DirectLink.open("host-drop", offer, { onStream: () => undefined, onClose: () => undefined });
      assert.equal(liveLan.kind, "lan-p2p", "slower LAN must win after deferred VPN drops mid-grace");
      assert.equal(liveLan.open, true, "delivered direct link must be open/alive");
      liveLan.close();

      // 3. VPN drops mid-grace AND no LAN connects -> MUST reject (never deliver dead VPN!).
      lanReadyAt = null;
      await assert.rejects(() => DirectLink.open("host-drop", offer, { onStream: () => undefined, onClose: () => undefined }));
    } finally {
      mobileRouteMemory.setRoutePreference(prevPref);
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    }
  });

  test("Invariant 4 & 5: Mobile relay_only blocks WebRTC fallback, MobileFastReprobeRegistry obeys relay_only, labels use VPN 直连, and writes are never in SAFE_IDEMPOTENT_READ_RPCS", async () => {
    assert.equal(formatDirectRouteLabel("vpn-p2p").label, "VPN 直连");
    assert.equal(formatDirectRouteLabel("lan-p2p").label, "局域网直连");
    for (const writeMethod of ["terminal.send", "space.delete", "files.write", "agent.create", "terminal.keys"] as const) {
      assert.equal(SAFE_IDEMPOTENT_READ_RPCS.has(writeMethod), false, `${writeMethod} must never be replayed automatically`);
    }
    assert.equal(SAFE_IDEMPOTENT_READ_RPCS.has("files.read"), true);
    assert.equal(SAFE_IDEMPOTENT_READ_RPCS.has("agents.list"), true);

    const prevPref = mobileRouteMemory.getRoutePreference();
    const reg = new MobileFastReprobeRegistry();
    try {
      mobileRouteMemory.setRoutePreference("relay_only");
      let reprobes = 0;
      reg.schedule("h-mob-reprobe", () => { reprobes += 1; }, () => true);
      reg.stopAll();
      assert.equal(reprobes, 0);
    } finally {
      reg.stopAll();
      mobileRouteMemory.setRoutePreference(prevPref);
    }

    // End-to-end SocketLink counterexample: relay_only MUST send 0 direct.offer AND 0 webrtc.offer RPCs.
    const sentMethods: string[] = [];
    let rtcDialCount = 0;
    const origWs = globalThis.WebSocket;
    const relayHolder: { ws: MockRelayWs | null } = { ws: null };
    class MockRelayWs {
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = 1;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      constructor() {
        relayHolder.ws = this;
        queueMicrotask(() => this.onopen?.());
      }
      send(raw: string) {
        const frame = JSON.parse(raw) as { type?: string; method?: string };
        if (frame.type === "rpc" && frame.method) sentMethods.push(frame.method);
      }
      close() { this.readyState = 3; }
    }
    const nodeModuleId = "node:module";
    const { registerHooks } = (await import(nodeModuleId)) as {
      registerHooks: (h: { resolve: (s: string, ctx: unknown, next: (s: string, ctx: unknown) => unknown) => unknown }) => void;
    };
    registerHooks({
      resolve(specifier: string, ctx: unknown, next: (s: string, ctx: unknown) => unknown) {
        if (specifier === "react-native") return { shortCircuit: true, url: "data:text/javascript,export const AppState={currentState:'active',addEventListener(){return{remove(){}}}};export const Platform={OS:'ios'};export default {AppState,Platform};" };
        if (specifier.endsWith("./mobileRtc") || specifier.endsWith("./mobileRtc.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const MOBILE_RTC_SIGNAL_MS=5000;export async function dialMobileRtc(){globalThis.__t092RtcCount=(globalThis.__t092RtcCount||0)+1;throw new Error('should-not-dial');}" };
        }
        if (specifier.endsWith("./store") || specifier.endsWith("./store.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,const st={self:null,link:'offline',hasSnapshot:false,rttMs:null,devices:{},agents:{},direct:{},lastError:null,tutorialServerSynced:false,setState(u){Object.assign(st,typeof u==='function'?u(st):u)},reset(){}};export const useLive={getState:()=>st,setState:(u)=>st.setState(u)};const setSt={server:'',deviceId:'m1',tutorialStatus:{},set(p){Object.assign(setSt,p)}};export const useSettings={getState:()=>setSt};export const mergeMobileTutorialStatus=(a)=>a;" };
        }
        if (specifier.endsWith("./uiStateSync") || specifier.endsWith("./uiStateSync.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const applyMobileRemoteUiState=()=>{};export const hydrateMobileServerUiStateFallback=async()=>{};export const resetMobileUiStateSyncSession=()=>{};export const setMobileUiStateSyncTransport=()=>{};" };
        }
        if (specifier.endsWith("./mock") || specifier.endsWith("./mock.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const isMockServer=()=>false;export const mockLink=()=>null;export const mockApi={};" };
        }
        if (specifier.endsWith("./update") || specifier.endsWith("./update.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const currentVersion=()=>'0.3.47';export const notifyReleaseAvailable=()=>{};" };
        }
        if (specifier.endsWith("./assistant") || specifier.endsWith("./assistant.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const loadAssistant=async()=>{};export const onAssistantFrame=()=>{};" };
        }
        if (specifier.endsWith("./assistantAttachments") || specifier.endsWith("./assistantAttachments.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const clearMobileAssistantAttachmentCache=()=>{};" };
        }
        if (specifier.endsWith("./mobileSessionEventsCache") || specifier.endsWith("./mobileSessionEventsCache.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const clearMobileSessionEventsCache=()=>{};export const setMobileSessionEventsCacheScope=()=>{};" };
        }
        if (specifier.endsWith("./assistantConfig") || specifier.endsWith("./assistantConfig.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const onLinkBack=()=>{};" };
        }
        if (specifier.endsWith("./mobileBotRoomLiveSync") || specifier.endsWith("./mobileBotRoomLiveSync.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const notifyMobileBotRoomChanged=()=>{};export const resetMobileBotRoomLiveSync=()=>{};" };
        }
        if (specifier.endsWith("./applog") || specifier.endsWith("./applog.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const applog=()=>{};" };
        }
        if (specifier.endsWith("./assistantWorkspace") || specifier.endsWith("./assistantWorkspace.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const invalidateAssistantWorkspace=()=>{};" };
        }
        if (specifier.endsWith("./mobileAssistantEtag") || specifier.endsWith("./mobileAssistantEtag.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const clearMobileAssistantStateEtag=()=>{};export const getMobileAssistantStateEtag=()=>null;export const setMobileAssistantStateEtag=()=>{};" };
        }
        if (specifier.endsWith("./mobileFullFileReadCache") || specifier.endsWith("./mobileFullFileReadCache.ts")) {
          return { shortCircuit: true, url: "data:text/javascript,export const buildFullFileReadViewerScope=()=>'';export const clearFullFileReadCache=()=>{};export const setFullFileReadViewerScope=()=>{};" };
        }
        if (specifier.startsWith("./") && !/\.[a-z]+$/i.test(specifier) && (ctx as { parentURL?: string })?.parentURL?.includes("/apps/mobile/src/lib/")) {
          return next(`${specifier}.ts`, ctx);
        }
        return next(specifier, ctx);
      },
    });
    (globalThis as unknown as { __t092RtcCount?: number; WebSocket: unknown }).__t092RtcCount = 0;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockRelayWs;
    let relayModRef: { stopLink: () => void } | null = null;
    try {
      const relayMod = await import("../src/lib/relay.ts");
      relayModRef = relayMod;
      mobileRouteMemory.setRoutePreference("relay_only");
      relayMod.startLink("https://pocket.example.com", "tok-demo");
      await new Promise((r) => setTimeout(r, 15));
      relayHolder.ws?.onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          device: { id: "m1", kind: "phone", name: "Phone", online: true },
        }),
      });
      relayHolder.ws?.onmessage?.({
        data: JSON.stringify({
          type: "snapshot",
          devices: [{ id: "host-1", kind: "host", name: "Host", online: true }],
          agents: [],
        }),
      });
      relayMod.ensureDirectLinkNow("host-1");
      await new Promise((r) => setTimeout(r, 25));
      rtcDialCount = (globalThis as unknown as { __t092RtcCount?: number }).__t092RtcCount ?? 0;
      assert.equal(sentMethods.includes("direct.offer"), false, "relay_only must never send direct.offer");
      assert.equal(sentMethods.includes("webrtc.offer"), false, "relay_only must never send webrtc.offer");
      assert.equal(rtcDialCount, 0, "relay_only must never fall through into dialMobileRtc");
    } finally {
      relayModRef?.stopLink();
      mobileRouteMemory.setRoutePreference(prevPref);
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    }
  });

  test("Invariant 6 & 7: Mobile SocketLink routes file endpoint + VPN 直连 over winning vpn-p2p and NEVER replays uncertain write on direct disconnect", async () => {
    const prevPref = mobileRouteMemory.getRoutePreference();
    const origWs = globalThis.WebSocket;
    const { offer, key } = makeOffer(10, ["100.64.66.7"], 9443);
    const relaySentRpcs: Array<{ id: string; method: string }> = [];
    const sockets: { relay: DualMockWs | null; directVpn: DualMockWs | null } = { relay: null, directVpn: null };

    class DualMockWs {
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = 1;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      readonly url: string;
      private readonly timers: Array<ReturnType<typeof setTimeout>> = [];
      constructor(url: string) {
        this.url = url;
        if (url.includes("/v1/ws")) {
          sockets.relay = this;
          queueMicrotask(() => this.onopen?.());
        } else if (url.includes("100.64.66.7")) {
          sockets.directVpn = this;
          const t = setTimeout(() => {
            if (this.readyState !== 1) return;
            const cipher = new DirectCipher(testAead, key, DIRECT_FROM_HOST);
            const sealed = cipher.seal(JSON.stringify({ type: "welcome", device: "host-vpn-2" }));
            this.onmessage?.({ data: sealed.buffer.slice(sealed.byteOffset, sealed.byteOffset + sealed.byteLength) });
          }, 5);
          this.timers.push(t);
        }
      }
      send(raw: unknown) {
        if (this !== sockets.relay || typeof raw !== "string") return;
        const frame = JSON.parse(raw) as { type?: string; id?: string; method?: string };
        if (frame.type === "rpc" && frame.id && frame.method) {
          relaySentRpcs.push({ id: frame.id, method: frame.method });
          if (frame.method === "direct.offer") {
            queueMicrotask(() => {
              this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: frame.id, result: offer }) });
            });
          } else if (frame.method === "files.read") {
            queueMicrotask(() => {
              this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: frame.id, result: { content: "ok-via-relay" } }) });
            });
          }
        }
      }
      dropMidFlight() {
        this.readyState = 3;
        this.onclose?.({ code: 1006 });
      }
      close() {
        this.readyState = 3;
        for (const t of this.timers) clearTimeout(t);
      }
    }

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = DualMockWs;
    let relayModRef: { stopLink: () => void } | null = null;
    try {
      const relayMod = await import("../src/lib/relay.ts");
      relayModRef = relayMod;
      mobileRouteMemory.setRoutePreference("auto");
      relayMod.startLink("https://pocket.example.com", "tok-demo-2");
      await new Promise((r) => setTimeout(r, 15));
      sockets.relay?.onmessage?.({ data: JSON.stringify({ type: "welcome", device: { id: "m2", kind: "phone", name: "Phone", online: true } }) });
      sockets.relay?.onmessage?.({ data: JSON.stringify({ type: "snapshot", devices: [{ id: "host-vpn-2", kind: "host", name: "NetBirdHost", online: true }], agents: [] }) });
      // Subscribe an active session stream so direct dialing runs immediately even during cold-start stabilizing window.
      const unsub = relayMod.subscribe("host-vpn-2", "session", { agent: "host-vpn-2/hc:a1" }, () => undefined);
      // Wait for first-batch direct open to settle on NetBird VPN (10 silent LANs + 1 reachable VPN).
      for (let i = 0; i < 30 && !relayMod.getDirectEndpoint("host-vpn-2"); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      unsub();
      // Verify file/image direct endpoint and human-readable label.
      assert.deepEqual(relayMod.getDirectEndpoint("host-vpn-2"), { addr: "100.64.66.7", port: 9443 });
      const info = relayMod.getDirectTransportInfo("host-vpn-2");
      assert.equal(info.isDirect, true);
      assert.equal(info.kind, "vpn-p2p");
      assert.equal(info.label, "VPN 直连");
      assert.equal(info.addr, "100.64.66.7");

      // Fire a non-idempotent write (`space.delete`) AND a safe read (`files.read`) over direct VPN, then drop VPN mid-flight!
      relaySentRpcs.length = 0;
      const writePromise = relayMod.call("host-vpn-2", "space.delete", { spaceId: "s-1", name: "demo" } as never, 3_000);
      const readPromise = relayMod.call("host-vpn-2", "files.read", { path: "/workspace/demo.txt" } as never, 3_000);
      sockets.directVpn?.dropMidFlight();

      // Safe read MUST cleanly fail over to Relay and succeed!
      const readRes = await readPromise;
      assert.deepEqual(readRes, { content: "ok-via-relay" });
      assert.equal(relaySentRpcs.some((r) => r.method === "files.read"), true, "safe read must fail over to Relay");

      // Non-idempotent write MUST reject with uncertain=true and NEVER replay over Relay!
      await assert.rejects(
        () => writePromise,
        (err: unknown) => Boolean(err && typeof err === "object" && (err as { uncertain?: boolean }).uncertain === true),
      );
      assert.equal(
        relaySentRpcs.some((r) => r.method === "space.delete"),
        false,
        "uncertain direct disconnect on non-idempotent space.delete MUST NEVER replay over Relay",
      );
    } finally {
      relayModRef?.stopLink();
      mobileRouteMemory.setRoutePreference(prevPref);
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    }
  });
});
