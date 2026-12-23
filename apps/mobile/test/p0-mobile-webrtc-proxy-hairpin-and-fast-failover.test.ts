/**
 * Permanent P0 Mobile Regression Suite (`v0.3.46-beta.13` Track 2):
 * Verifies Mobile parity with shared `@herdr-pocket/protocol` WebRTC proxy-hairpin circuit
 * breaking, Portal hijack prevention, <=3s safe read RPC fast failover (`files.read`,
 * `herdr.doc.get`), and `300s -> 900s -> 1800s` hairpin backoff (killing 60s thrash loops).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";

const nodeModule = "node:module";
const nodeTest = "node:test";
const timersModule = "node:timers/promises";

const { registerHooks } = (await import(nodeModule)) as {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (s: string, c: { parentURL?: string }) => { url: string; shortCircuit?: boolean },
    ) => { url: string; shortCircuit?: boolean };
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, c: Record<string, unknown>) => { format: string; source: string; shortCircuit?: boolean },
    ) => { format: string; source: string; shortCircuit?: boolean };
  }) => { deregister: () => void };
};
const { mock } = (await import(nodeTest)) as {
  mock: {
    timers: {
      enable: (opts?: { apis?: string[]; now?: number }) => void;
      tick: (ms: number) => void;
      reset: () => void;
    };
  };
};
const { setImmediate: flush } = (await import(timersModule)) as { setImmediate: () => Promise<void> };

// RFC 5737 documentation-only public IPs (zero real IPs).
const HAIRPIN_PUBLIC_IP = "198.51.100.42";
const DOMESTIC_REMOTE_IP = "203.0.113.10";
const HOST_ID = "host-mobile-hairpin";
const SERVER_URL = "https://pocket.example.com";
const FAST_RELAY_RTT_MS = 12;
const HAIRPIN_RTT_MS = 240;
const DOMESTIC_RTT_MS = 45;
const LONG_CALLER_TIMEOUT_MS = 20_000;

type WirePacket = {
  type: string;
  method?: string;
  id?: string;
  to?: string;
  t?: number;
  stream?: string;
  params?: Record<string, unknown>;
};

const appStateHarness = {
  currentState: "active",
  listeners: new Set<(s: string) => void>(),
};

let rtcMode:
  | { kind: "hairpin"; rttMs: number; localIp: string; remoteIp: string }
  | { kind: "domestic"; rttMs: number }
  | { kind: "blackhole_rpc"; rttMs: number } = {
  kind: "hairpin",
  rttMs: HAIRPIN_RTT_MS,
  localIp: HAIRPIN_PUBLIC_IP,
  remoteIp: HAIRPIN_PUBLIC_IP,
};

class MockRtcChannel {
  readyState = "open";
  bufferedAmount = 0;
  binaryType = "arraybuffer";
  writes: WirePacket[] = [];
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  close() {
    this.readyState = "closed";
    this.onclose?.();
  }
  send(text: string) {
    const pkt = JSON.parse(text) as WirePacket;
    this.writes.push(pkt);
    if (pkt.type === "ping") {
      const lag = rtcMode.rttMs;
      this.receive({ type: "pong", t: (pkt.t ?? Date.now()) - lag });
      return;
    }
    if (pkt.type === "rpc") {
      if (rtcMode.kind === "blackhole_rpc") return;
      this.receive({ type: "rpc_result", id: pkt.id, result: { via: "direct", method: pkt.method } });
    }
  }
}

const rtcPeers: MockRtcPeer[] = [];
class MockRtcPeer {
  connectionState = "connected";
  iceGatheringState = "complete";
  localDescription: { sdp: string } | null = null;
  onicecandidate: ((ev: { candidate: { candidate: string } | null }) => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  rpc = new MockRtcChannel();
  portal = new MockRtcChannel();
  closed = false;

  constructor() {
    rtcPeers.push(this);
  }

  createDataChannel(label: string) {
    return label === "hp-rpc" ? this.rpc : this.portal;
  }

  async createOffer() {
    return { type: "offer" as const, sdp: "v=0\r\n" };
  }

  async setLocalDescription(offer: { sdp: string }) {
    this.localDescription = offer;
  }

  async setRemoteDescription(answer: { sdp: string }) {
    this.rpc.receive({ type: "welcome", device: answer.sdp });
  }

  async getStats() {
    const localIp = rtcMode.kind === "hairpin" ? rtcMode.localIp : HAIRPIN_PUBLIC_IP;
    const remoteIp = rtcMode.kind === "hairpin" ? rtcMode.remoteIp : DOMESTIC_REMOTE_IP;
    return new Map<string, Record<string, unknown>>([
      ["loc-1", { type: "local-candidate", id: "loc-1", candidateType: "srflx", address: localIp }],
      ["rem-1", { type: "remote-candidate", id: "rem-1", candidateType: "srflx", address: remoteIp }],
      [
        "pair-1",
        {
          type: "candidate-pair",
          nominated: true,
          selected: true,
          state: "succeeded",
          localCandidateId: "loc-1",
          remoteCandidateId: "rem-1",
          currentRoundTripTime: rtcMode.rttMs / 1000,
          requestsSent: 20,
          responsesReceived: 20,
        },
      ],
    ]);
  }

  close() {
    this.closed = true;
    this.connectionState = "closed";
  }
}

const nativeListeners = new Set<(ev: { id: string; kind: string; data: string }) => void>();
const nativeSessions = new Map<string, MockRtcPeer>();
const nativeOpenIceUrls: string[][] = [];
let nativeFailFirstOpen = false;
function emitNative(id: string, kind: string, data = "") {
  for (const fn of nativeListeners) fn({ id, kind, data });
}

const mockNative = {
  addListener(name: string, fn: (ev: { id: string; kind: string; data: string }) => void) {
    assert.equal(name, "onRtc");
    nativeListeners.add(fn);
    return { remove: () => nativeListeners.delete(fn) };
  },
  rtcOpen(id: string, iceUrls?: string[]) {
    nativeOpenIceUrls.push(Array.isArray(iceUrls) ? [...iceUrls] : []);
    const pc = new MockRtcPeer();
    nativeSessions.set(id, pc);
    pc.rpc.onmessage = (ev) => emitNative(id, "text", String(ev.data));
    pc.rpc.onclose = () => emitNative(id, "closed");
    emitNative(id, "complete");
    emitNative(id, "local", "v=0\r\n");
  },
  rtcAnswer(id: string, sdp: string) {
    if (nativeFailFirstOpen) {
      nativeFailFirstOpen = false;
      emitNative(id, "closed");
      return;
    }
    void nativeSessions.get(id)!.setRemoteDescription({ sdp });
  },
  rtcSend(id: string, data: string) {
    nativeSessions.get(id)!.rpc.send(data);
    emitNative(id, "sent", String(new TextEncoder().encode(data).byteLength));
  },
  rtcClose(id: string) {
    nativeSessions.get(id)?.close();
    nativeSessions.delete(id);
  },
};

let activeWs!: MockRelaySocket;
class MockRelaySocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = MockRelaySocket.OPEN;
  writes: WirePacket[] = [];
  onmessage?: (ev: { data: string }) => void;
  onopen?: () => void;
  onclose?: (ev: { code: number }) => void;
  onerror?: () => void;

  constructor(url: string) {
    if (!url.endsWith("/v1/ws")) throw new Error("LAN unavailable in mobile hairpin test");
    activeWs = this;
  }

  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  sendSnapshot() {
    this.receive({
      type: "snapshot",
      seq: 1,
      agents: [],
      devices: [{ id: HOST_ID, name: "RemoteMac", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 }],
    });
  }

  send(text: string) {
    const p = JSON.parse(text) as WirePacket;
    this.writes.push(p);
    if (p.method === "direct.offer") {
      this.receive({ type: "rpc_result", id: p.id, error: { code: "unsupported", message: "no LAN direct" } });
    } else if (p.method === "webrtc.offer") {
      this.receive({ type: "rpc_result", id: p.id, result: { type: "answer", sdp: p.to, peerId: "peer-m1" } });
    } else if (p.type === "rpc") {
      this.receive({ type: "rpc_result", id: p.id, result: { via: "relay", method: p.method } });
    }
  }

  close() {
    this.readyState = MockRelaySocket.CLOSED;
  }
}

const g = globalThis as Record<string, unknown>;
g.__p0MobHairpinApp = appStateHarness;
g.__p0MobHairpinNative = mockNative;
Object.assign(globalThis, { WebSocket: MockRelaySocket });

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const mockModules: Record<string, string> = {
  "react-native": `
    const h = globalThis.__p0MobHairpinApp;
    export const AppState = {
      get currentState() { return h.currentState; },
      addEventListener(_e, cb) { h.listeners.add(cb); return { remove() { h.listeners.delete(cb); } }; },
    };
  `,
  "../../modules/pocket-native": "export const PocketNative = globalThis.__p0MobHairpinNative;",
  "./store": `
    let live = { devices: {}, agents: {}, direct: {}, rttMs: 12, reset() {} };
    export const useLive = {
      getState: () => live,
      setState: (p) => { live = { ...live, ...(typeof p === "function" ? p(live) : p) }; },
    };
    export const useSettings = { getState: () => ({}) };
    export const mergeMobileTutorialStatus = () => null;
  `,
  "./mock": "export const isMockServer = () => false, mockLink = () => {}, mockApi = {};",
  "./assistant": "export const loadAssistant = () => {}, onAssistantFrame = () => {};",
  "./assistantConfig": "export const onLinkBack = () => {};",
  "./assistantWorkspace": "export const invalidateAssistantWorkspace = () => {};",
  "./applog": "export const applog = () => {};",
  "./update": "export const currentVersion = () => '', notifyReleaseAvailable = () => {};",
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: protoUrl, shortCircuit: true };
    if (context.parentURL?.includes("/apps/mobile/src/lib/")) {
      if (mockModules[specifier]) return { url: `virtual-mob-hairpin:${specifier}`, shortCircuit: true };
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z0-9]+$/i.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
    }
    if (specifier === "react-native") return { url: "virtual-mob-hairpin:react-native", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-mob-hairpin:")) {
      return { format: "module", source: mockModules[url.slice("virtual-mob-hairpin:".length)]!, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { WEBRTC_HAIRPIN_BACKOFF_BASE_MS, WEBRTC_READ_FAILOVER_WITH_RELAY_MS } = await import("@herdr-pocket/protocol");
const directMod = await import("../src/lib/direct.ts");
const mobileRtcMod = await import("../src/lib/mobileRtc.ts");
const storeMod = await import("../src/lib/store.ts");
const relayMod = await import("../src/lib/relay.ts");

describe("P0 Mobile WebRTC Proxy-Hairpin Circuit Breaker, Backoff & <=3s Failover", () => {
  test("240ms proxy hairpin vs 12ms Relay rejects Portal hijack and enforces 300s -> 900s -> 1800s backoff (0 60s thrash)", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 100_000 });
    rtcPeers.length = 0;
    rtcMode = { kind: "hairpin", rttMs: HAIRPIN_RTT_MS, localIp: HAIRPIN_PUBLIC_IP, remoteIp: HAIRPIN_PUBLIC_IP };
    try {
      relayMod.startLink(SERVER_URL, "tok_mob_hairpin");
      activeWs.onopen?.();
      storeMod.useLive.setState({ rttMs: FAST_RELAY_RTT_MS });

      const stopPortal = relayMod.subscribe(HOST_ID, "portal", { portalId: "ptl-m1", fps: 30 }, () => {});
      activeWs.sendSnapshot();
      await flush();

      assert.equal(rtcPeers.length, 1, "initial WebRTC peer attempted burst probe");
      assert.equal(rtcPeers[0]!.closed, true, "240ms hairpin peer must be rejected and closed");
      assert.equal(
        rtcPeers[0]!.rpc.writes.filter((p) => p.type === "stream_subscribe").length,
        0,
        "Portal stream MUST NEVER hijack onto hairpinned WebRTC",
      );
      assert.equal(relayMod.getDirectTransportInfo(HOST_ID).kind, "relay");

      // Relay portal subscription propagates transport: "relay"
      const relayPortalSub = activeWs.writes.find((p) => p.type === "stream_subscribe" && p.stream === "portal");
      assert.ok(relayPortalSub);
      assert.equal(relayPortalSub.params?.transport, "relay");

      // Step #1 hairpin backoff MUST be 300s (ZERO redials at 60s, 120s, 295s!)
      mock.timers.tick(60_500);
      await flush();
      assert.equal(rtcPeers.length, 1, "must NOT redial at 60s (old thrash bug)");
      mock.timers.tick(235_000);
      await flush();
      assert.equal(rtcPeers.length, 1, "must NOT redial before 300s hairpin backoff elapses");

      // After 300s -> attempt #2 fails hairpin -> Step #2 backoff MUST be 900s!
      mock.timers.tick(5_500);
      await flush();
      assert.equal(rtcPeers.length, 2);
      assert.equal(rtcPeers[1]!.closed, true);

      mock.timers.tick(895_000);
      await flush();
      assert.equal(rtcPeers.length, 2, "must NOT redial before 900s hairpin backoff elapses");

      // After 900s -> attempt #3 fails hairpin -> Step #3 backoff MUST be 1800s!
      mock.timers.tick(6_000);
      await flush();
      assert.equal(rtcPeers.length, 3);
      assert.equal(rtcPeers[2]!.closed, true);

      mock.timers.tick(1_795_000);
      await flush();
      assert.equal(rtcPeers.length, 3, "must NOT redial before 1800s hairpin backoff elapses");

      stopPortal();
    } finally {
      relayMod.stopLink();
      mock.timers.reset();
    }
  });

  test("DirectLink candidate-pair stats detect same_public_srflx_high_rtt; healthy 45ms domestic P2P carries Portal and blackhole reads fail over <=3s", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 500_000 });
    rtcPeers.length = 0;
    try {
      // 1. Direct unit proof with Peer.getStats() exposing same public srflx IP at 240ms
      rtcMode = { kind: "hairpin", rttMs: HAIRPIN_RTT_MS, localIp: HAIRPIN_PUBLIC_IP, remoteIp: HAIRPIN_PUBLIC_IP };
      const hairpinPc = new MockRtcPeer();
      const hairpinRtc = new mobileRtcMod.MobileRtc(hairpinPc);
      const degradedReasons: string[] = [];
      const hairpinLink = directMod.DirectLink.fromRtc(HOST_ID, hairpinRtc, {
        onStream: () => {},
        onClose: () => {},
        onDegraded: (_l, r) => degradedReasons.push(r),
        getRelayRttMs: () => FAST_RELAY_RTT_MS,
      });
      const probe = await hairpinLink.runBurstHealthProbe(FAST_RELAY_RTT_MS);
      assert.equal(probe.ok, false);
      assert.equal(probe.proxyHairpin, true);
      assert.equal(probe.hairpinReason, "same_public_srflx_high_rtt");
      assert.equal(hairpinLink.canHostStream("portal", FAST_RELAY_RTT_MS), false);
      assert.ok(degradedReasons.some((r) => r.startsWith("proxy-hairpin:")));
      hairpinLink.close();

      // 2. Healthy 45ms domestic P2P carries Portal (transport: "p2p") and handles sudden UDP blackhole <= 3s
      rtcPeers.length = 0;
      rtcMode = { kind: "domestic", rttMs: DOMESTIC_RTT_MS };
      relayMod.startLink(SERVER_URL, "tok_mob_domestic");
      activeWs.onopen?.();
      storeMod.useLive.setState({ rttMs: FAST_RELAY_RTT_MS });

      const stopPortal = relayMod.subscribe(HOST_ID, "portal", { portalId: "ptl-dom", fps: 30 }, () => {});
      activeWs.sendSnapshot();
      await flush();

      assert.equal(rtcPeers.length, 1);
      assert.equal(relayMod.getDirectTransportInfo(HOST_ID).kind, "webrtc-p2p", "healthy 45ms domestic P2P stays promoted");
      const rtcPortalSub = rtcPeers[0]!.rpc.writes.find((p) => p.type === "stream_subscribe" && p.stream === "portal");
      assert.ok(rtcPortalSub);
      assert.equal(rtcPortalSub.params?.transport, "p2p");

      // Sudden 100% UDP blackhole hits during 20s files.read & herdr.doc.get -> MUST fail over in <= 3s!
      rtcMode = { kind: "blackhole_rpc", rttMs: DOMESTIC_RTT_MS };
      const tReadStart = Date.now();
      const readPromise = relayMod.call(HOST_ID, "files.read", { path: "index.html" }, LONG_CALLER_TIMEOUT_MS);
      mock.timers.tick(WEBRTC_READ_FAILOVER_WITH_RELAY_MS);
      await flush();
      const readRes = (await readPromise) as unknown as { via: string };
      const readElapsedMs = Date.now() - tReadStart;
      assert.equal(readRes.via, "relay");
      assert.ok(readElapsedMs <= WEBRTC_READ_FAILOVER_WITH_RELAY_MS, `mobile files.read failover took ${readElapsedMs}ms`);
      assert.ok(WEBRTC_HAIRPIN_BACKOFF_BASE_MS === 300_000);

      // Next safe read (`herdr.doc.get`) bypasses degraded WebRTC immediately onto Relay
      const tDocStart = Date.now();
      const docRes = (await relayMod.call(HOST_ID, "herdr.doc.get", {}, LONG_CALLER_TIMEOUT_MS)) as unknown as { via: string };
      assert.equal(docRes.via, "relay");
      assert.equal(Date.now() - tDocStart, 0, "degraded WebRTC must bypass straight to Relay");

      stopPortal();
    } finally {
      relayMod.stopLink();
      mock.timers.reset();
    }
  });

  test("MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_MIN_MS=350 catches 280ms hairpin directly (300s backoff) and keeps 105ms 0%-loss domestic P2P open for Portal offload", async () => {
    assert.equal(directMod.MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_MIN_MS, 350);
    assert.equal(directMod.computeMobileBurstProbeTimeoutMs(FAST_RELAY_RTT_MS), 350);

    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 900_000 });
    rtcPeers.length = 0;
    try {
      // 1. 105ms (91-119ms band) 0%-loss distinct-IP domestic P2P vs 12ms Relay:
      //    stays open to offload Portal (transport: "p2p") while interactive/terminal stays on fast 12ms Relay!
      rtcMode = { kind: "domestic", rttMs: 105 };
      relayMod.startLink(SERVER_URL, "tok_mob_105ms");
      activeWs.onopen?.();
      storeMod.useLive.setState({ rttMs: FAST_RELAY_RTT_MS });

      const stopTerm = relayMod.subscribe(HOST_ID, "terminal", { agent: "a1" }, () => {});
      const stopPortal = relayMod.subscribe(HOST_ID, "portal", { portalId: "ptl-105", fps: 30 }, () => {});
      activeWs.sendSnapshot();
      await flush();

      assert.equal(rtcPeers.length, 1);
      assert.equal(rtcPeers[0]!.closed, false, "105ms 0%-loss non-hairpin domestic P2P MUST stay open for Portal offload");
      const rtcPortalSubs = rtcPeers[0]!.rpc.writes.filter((p) => p.type === "stream_subscribe" && p.stream === "portal");
      const rtcTermSubs = rtcPeers[0]!.rpc.writes.filter((p) => p.type === "stream_subscribe" && p.stream === "terminal");
      assert.equal(rtcPortalSubs.length, 1, "Portal stream MUST offload onto 105ms healthy domestic P2P");
      assert.equal(rtcPortalSubs[0]!.params?.transport, "p2p");
      assert.equal(rtcTermSubs.length, 0, "terminal stream must stay on fast 12ms Relay when P2P is 105ms (>90ms interactive threshold)");

      const interactiveRead = (await relayMod.call(HOST_ID, "files.list", { path: "/" }, 5_000)) as unknown as { via: string };
      assert.equal(interactiveRead.via, "relay", "interactive RPC must use fast 12ms Relay when P2P is 105ms");

      stopPortal();
      stopTerm();
      relayMod.stopLink();

      // 2. 280ms overseas hairpin (inside 260-340ms band) finishes ping inside 350ms floor -> enters 300s hairpin backoff (not 60s!)
      rtcPeers.length = 0;
      rtcMode = { kind: "hairpin", rttMs: 280, localIp: HAIRPIN_PUBLIC_IP, remoteIp: HAIRPIN_PUBLIC_IP };
      relayMod.startLink(SERVER_URL, "tok_mob_280ms");
      activeWs.onopen?.();
      storeMod.useLive.setState({ rttMs: FAST_RELAY_RTT_MS });
      const stopPortal2 = relayMod.subscribe(HOST_ID, "portal", { portalId: "ptl-280", fps: 30 }, () => {});
      activeWs.sendSnapshot();
      await flush();
      assert.equal(rtcPeers.length, 1);
      assert.equal(rtcPeers[0]!.closed, true);
      mock.timers.tick(295_000);
      await flush();
      assert.equal(rtcPeers.length, 1, "280ms hairpin must enter 300s hairpin backoff (zero 60s redial)");
      stopPortal2();
    } finally {
      relayMod.stopLink();
      mock.timers.reset();
    }
  });

  test("Mobile welcome.relayStunUrls injects into primary rtcOpen iceServers, isolates global fallback, clears on reconnect, and tryDirect(to, true) resets stallEvictions", async () => {
    rtcPeers.length = 0;
    nativeOpenIceUrls.length = 0;
    nativeFailFirstOpen = true;
    rtcMode = { kind: "domestic", rttMs: DOMESTIC_RTT_MS };
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 3_000_000 });
    try {
      relayMod.startLink(SERVER_URL, "tok_mob_stun");
      activeWs.onopen?.();
      activeWs.receive({
        type: "welcome",
        device: { id: "mob-1", name: "Phone", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 1 },
        serverVersion: "0.3.46-beta.13",
        relayStunUrls: ["STUN:RELAY.EXAMPLE.COM:3478"],
      });
      storeMod.useLive.setState({ rttMs: FAST_RELAY_RTT_MS });
      const stopPortal = relayMod.subscribe(HOST_ID, "portal", { portalId: "ptl-stun", fps: 30 }, () => {});
      activeWs.sendSnapshot();
      await flush();
      await flush();

      assert.equal(nativeOpenIceUrls.length, 2, "primary pool fails once then retries fallback pool");
      assert.equal(nativeOpenIceUrls[0]![0], "stun:relay.example.com:3478", "primary Mobile rtcOpen MUST prepend welcome.relayStunUrls");
      assert.ok(
        !nativeOpenIceUrls[1]!.includes("stun:relay.example.com:3478"),
        `Mobile cross-pool fallback must NEVER mix relayStunUrls: ${JSON.stringify(nativeOpenIceUrls[1])}`,
      );
      stopPortal();
      relayMod.stopLink();

      // Reconnect with welcome omitting relayStunUrls -> stale relay STUN must be cleared
      nativeOpenIceUrls.length = 0;
      nativeFailFirstOpen = false;
      relayMod.startLink(SERVER_URL, "tok_mob_stun_clear");
      activeWs.onopen?.();
      activeWs.receive({
        type: "welcome",
        device: { id: "mob-1", name: "Phone", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 1 },
        serverVersion: "0.3.46-beta.13",
      });
      storeMod.useLive.setState({ rttMs: FAST_RELAY_RTT_MS });
      const stopPortal2 = relayMod.subscribe(HOST_ID, "portal", { portalId: "ptl-stun2", fps: 30 }, () => {});
      activeWs.sendSnapshot();
      await flush();
      assert.equal(nativeOpenIceUrls.length, 1);
      assert.ok(!nativeOpenIceUrls[0]!.includes("stun:relay.example.com:3478"), "reconnect without relayStunUrls must clear stale relay STUN");
      stopPortal2();
      relayMod.stopLink();

      // P1 regression: after 2 hairpin evictions (stallEvictions=2), foreground/network resume tryDirect(to, true)
      // MUST reset fails & stallEvictions to 0 so a single subsequent jitter backs off 300s (step 1), NEVER 1800s (step 3)!
      rtcPeers.length = 0;
      rtcMode = { kind: "hairpin", rttMs: HAIRPIN_RTT_MS, localIp: HAIRPIN_PUBLIC_IP, remoteIp: HAIRPIN_PUBLIC_IP };
      relayMod.startLink(SERVER_URL, "tok_mob_reset_evict");
      activeWs.onopen?.();
      storeMod.useLive.setState({ rttMs: FAST_RELAY_RTT_MS });
      const stopPortal3 = relayMod.subscribe(HOST_ID, "portal", { portalId: "ptl-reset", fps: 30 }, () => {});
      activeWs.sendSnapshot();
      await flush();
      assert.equal(rtcPeers.length, 1); // eviction #1 -> 300s
      mock.timers.tick(301_000);
      await flush();
      assert.equal(rtcPeers.length, 2); // eviction #2 -> 900s (stallEvictions === 2)

      // Simulate user turning off TUN / switching network & returning to foreground -> triggers tryDirectAll(true)
      appStateHarness.currentState = "background";
      for (const cb of appStateHarness.listeners) cb("background");
      appStateHarness.currentState = "active";
      for (const cb of appStateHarness.listeners) cb("active");
      mock.timers.tick(2_000);
      await flush();
      assert.equal(rtcPeers.length, 3, "foreground resume must trigger immediate tryDirect(to, true) redial");
      // Because stallEvictions was reset to 0 before attempt #3, eviction on attempt #3 must back off 300s (NOT 1800s!)
      mock.timers.tick(305_000);
      await flush();
      assert.equal(rtcPeers.length, 4, "reset stallEvictions must back off 300s (step 1), NOT jump straight to 1800s (step 3)");
      stopPortal3();
    } finally {
      nativeFailFirstOpen = false;
      relayMod.stopLink();
      mock.timers.reset();
    }
  });
});
