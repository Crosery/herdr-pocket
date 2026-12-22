/**
 * Permanent P0 Regression & Chaos Suite for Track D (`TICK-B8-MOBILE-LAG`):
 * 1. WebRTC 3-packet burst probe rejects 50% packet loss & degraded p95 RTT before rehome,
 *    applies exponential stall backoff (60s -> 300s -> 1800s), and resets failure counters ONLY
 *    after `MOBILE_DIRECT_HEALTHY_RESET_MS` (30s) sustained healthy duration.
 * 2. Runtime quality gate routes interactive RPCs/streams over healthy Relay when degraded,
 *    enforces `MOBILE_DIRECT_READ_FAILOVER_MS` (2.5s) fast failover on SAFE_AGAIN read RPCs,
 *    evicts after >=2 consecutive timeouts with stall backoff, and eliminates doomed ~100ms retries
 *    when remaining budget < `MOBILE_RPC_MIN_RETRY_BUDGET_MS` (1.5s).
 * 3. Deferred post-hydration baseline ping + sliding 3-sample median RTT (`RTT_MEDIAN_WINDOW = 3`)
 *    + 4s local JS freeze spike exemption (zero network ms pollution, clean follow-up ping, zero
 *    false `probeFast` liveness kill on healthy socket) + immediate Relay RTT fallback on P2P degrade/evict.
 * 4. Assistant warm cache bounds: 401-item (877 KB) snapshot capped strictly to <= 40 items and
 *    <= 128 KiB UTF-8 bytes, with 50 rapid streaming updates coalesced into strictly 1 `AsyncStorage.setItem`.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantItem, AssistantState } from "@herdr-pocket/protocol";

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

const HOST_ID = "host-lag-01";
const SERVER_URL = "https://pocket.example.com";

type WirePacket = {
  type: string;
  method?: string;
  id?: string;
  to?: string;
  t?: number;
  stream?: string;
  params?: Record<string, unknown>;
};

interface AsyncStorageAudit {
  store: Map<string, string>;
  setCalls: Array<{ key: string; value: string }>;
  removeCalls: string[];
  reset: () => void;
}

const storageAudit: AsyncStorageAudit = {
  store: new Map<string, string>(),
  setCalls: [],
  removeCalls: [],
  reset() {
    this.store.clear();
    this.setCalls.length = 0;
    this.removeCalls.length = 0;
  },
};

const appStateHarness = {
  currentState: "active",
  listeners: new Set<(s: string) => void>(),
  emit(next: string) {
    this.currentState = next;
    for (const cb of [...this.listeners]) cb(next);
  },
};

let rtcPingBehavior:
  | { mode: "healthy"; rttMs: number }
  | { mode: "loss_50" }
  | { mode: "high_rtt"; rttMs: number }
  | { mode: "hang_rpc"; rttMs: number } = { mode: "healthy", rttMs: 12 };

class MockRtcChannel {
  readyState = "open";
  bufferedAmount = 0;
  writes: WirePacket[] = [];
  pingCount = 0;
  onclose?: () => void;
  onmessage?: (ev: { data: unknown }) => void;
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
      this.pingCount += 1;
      const mode = rtcPingBehavior;
      if (mode.mode === "loss_50") {
        // Drop every second packet (50% loss) so burst probe observes real packet loss.
        if (this.pingCount % 2 === 1) {
          this.receive({ type: "pong", t: pkt.t });
        }
        return;
      }
      if (mode.mode === "high_rtt") {
        // Report high RTT by shifting echoed timestamp backwards to reflect slow UDP transit.
        this.receive({ type: "pong", t: (pkt.t ?? Date.now()) - mode.rttMs });
        return;
      }
      const lag = mode.rttMs;
      this.receive({ type: "pong", t: (pkt.t ?? Date.now()) - lag });
      return;
    }
    if (pkt.type === "rpc") {
      if (rtcPingBehavior.mode === "hang_rpc") {
        // Simulate silent WebRTC blackhole on read RPCs.
        return;
      }
      this.receive({ type: "rpc_result", id: pkt.id, result: { source: "direct" } });
    }
  }
}

const rtcPeers: MockRtcPeer[] = [];
class MockRtcPeer {
  iceGatheringState = "complete";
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
    return { type: "offer", sdp: "v=0\r\n" };
  }
  async setLocalDescription() {}
  async setRemoteDescription(answer: { sdp: string }) {
    this.rpc.receive({ type: "welcome", device: answer.sdp });
  }
  close() {
    this.closed = true;
  }
}

const nativeRtcListeners = new Set<(ev: { id: string; kind: string; data: string }) => void>();
const nativeRtcSessions = new Map<string, MockRtcPeer>();
function emitNativeRtc(id: string, kind: string, data = "") {
  for (const fn of nativeRtcListeners) fn({ id, kind, data });
}

const mockNativeRtc = {
  addListener(name: string, fn: (ev: { id: string; kind: string; data: string }) => void) {
    assert.equal(name, "onRtc");
    nativeRtcListeners.add(fn);
    return { remove: () => nativeRtcListeners.delete(fn) };
  },
  rtcOpen(id: string) {
    const pc = new MockRtcPeer();
    nativeRtcSessions.set(id, pc);
    pc.rpc.onmessage = (ev) => emitNativeRtc(id, "text", String(ev.data));
    pc.rpc.onclose = () => emitNativeRtc(id, "closed");
    emitNativeRtc(id, "complete");
    emitNativeRtc(id, "local", "v=0\r\n");
  },
  rtcAnswer(id: string, sdp: string) {
    void nativeRtcSessions.get(id)!.setRemoteDescription({ sdp });
  },
  rtcSend(id: string, data: string) {
    nativeRtcSessions.get(id)!.rpc.send(data);
    emitNativeRtc(id, "sent", String(new TextEncoder().encode(data).byteLength));
  },
  rtcClose(id: string) {
    nativeRtcSessions.get(id)?.close();
    nativeRtcSessions.delete(id);
  },
};

let activeWs!: MockRelaySocket;
let relayRpcMode: "ok" | "hang" = "ok";

class MockRelaySocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = MockRelaySocket.OPEN;
  writes: WirePacket[] = [];
  onmessage?: (ev: { data: string }) => void;
  onopen?: () => void;
  onclose?: (ev: { code: number; reason?: string }) => void;
  onerror?: () => void;
  constructor(url: string) {
    if (!url.endsWith("/v1/ws")) throw new Error("LAN unavailable in WebRTC test");
    activeWs = this;
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  sendWelcome() {
    this.receive({
      type: "welcome",
      version: 1,
      seq: 1,
      device: { id: "phone-1", name: "Phone", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 1 },
    });
  }
  sendSnapshot(ids = [HOST_ID]) {
    this.receive({
      type: "snapshot",
      seq: 2,
      agents: [],
      devices: ids.map((id) => ({ id, name: id, kind: "host", online: true, createdAt: 1, lastSeenAt: 1 })),
    });
  }
  send(text: string) {
    const p = JSON.parse(text) as WirePacket;
    this.writes.push(p);
    if (p.method === "direct.offer") {
      this.receive({
        type: "rpc_result",
        id: p.id,
        error: { code: "unsupported", message: "no LAN direct" },
      });
      return;
    }
    if (p.method === "webrtc.offer") {
      this.receive({
        type: "rpc_result",
        id: p.id,
        result: { type: "answer", sdp: p.to, peerId: "peer-1" },
      });
      return;
    }
    if (p.type === "rpc") {
      if (relayRpcMode === "hang") return;
      this.receive({ type: "rpc_result", id: p.id, result: { source: "relay" } });
    }
  }
  close() {
    this.readyState = MockRelaySocket.CLOSED;
  }
}

const g = globalThis as Record<string, unknown>;
g.__p0LagAppState = appStateHarness;
g.__p0LagNative = mockNativeRtc;
g.__p0LagStorage = storageAudit;
Object.assign(globalThis, { WebSocket: MockRelaySocket });

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const virtualModules = new Map<string, string>([
  [
    "react-native",
    `
      const h = globalThis.__p0LagAppState;
      export const Platform = { OS: "ios", Version: "18.0", constants: {}, select: (m) => m.ios ?? m.default };
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
      export const AppState = {
        get currentState() { return h.currentState; },
        addEventListener(_e, cb) { h.listeners.add(cb); return { remove() { h.listeners.delete(cb); } }; },
      };
      export const InteractionManager = {
        runAfterInteractions(cb) { cb(); return { cancel() {} }; },
      };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
    `,
  ],
  [
    "@react-native-async-storage/async-storage",
    `
      const audit = globalThis.__p0LagStorage;
      export default {
        getItem: async (k) => audit.store.get(k) ?? null,
        setItem: async (k, v) => { audit.setCalls.push({ key: k, value: v }); audit.store.set(k, v); },
        removeItem: async (k) => { audit.removeCalls.push(k); audit.store.delete(k); },
      };
    `,
  ],
  [
    "expo-secure-store",
    `
      export async function getItemAsync() { return "tok_test"; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
  ],
  ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
  ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t }; export function makeMutable(v) { return { value: v }; } export function withTiming(v) { return v; }`],
  ["expo-constants", `export default { expoConfig: { version: "0.3.46" } };`],
  [
    "expo-crypto",
    `
      export async function getRandomBytesAsync(n) { return new Uint8Array(n); }
      export async function digestStringAsync() { return "0".repeat(64); }
      export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };
    `,
  ],
  [
    "expo",
    `
      export function requireOptionalNativeModule() { return null; }
      export function requireNativeViewManager() { return null; }
    `,
  ],
  [
    "zustand",
    `
      function createImpl(initializer) {
        let state;
        const listeners = new Set();
        const getState = () => state;
        const setState = (partial, replace) => {
          const prev = state;
          const next = typeof partial === "function" ? partial(state) : partial;
          if (next === state) return;
          state = replace ? next : Object.assign({}, state, next);
          for (const l of listeners) l(state, prev);
        };
        const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
        const api = { getState, setState, subscribe };
        state = initializer(setState, getState, api);
        const useStore = (selector) => (typeof selector === "function" ? selector(state) : state);
        Object.assign(useStore, api);
        return useStore;
      }
      export function create(initializer) {
        return typeof initializer === "function" ? createImpl(initializer) : createImpl;
      }
    `,
  ],
  [
    "zustand/middleware",
    `
      export function createJSONStorage(getStorage) {
        return {
          getItem: async (n) => { const r = await getStorage().getItem(n); return r ? JSON.parse(r) : null; },
          setItem: async (n, v) => { await getStorage().setItem(n, JSON.stringify(v)); },
          removeItem: async (n) => { await getStorage().removeItem(n); },
        };
      }
      export function persist(initializer) { return (set, get, api) => initializer(set, get, api); }
    `,
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: protoUrl, shortCircuit: true };
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-p0-lag:pocket-native", shortCircuit: true };
    }
    if (virtualModules.has(specifier)) {
      return { url: `virtual-p0-lag:${specifier}`, shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL?.includes("/apps/mobile/src/")
    ) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual-p0-lag:pocket-native") {
      return {
        format: "module",
        source: `export const PocketNative = globalThis.__p0LagNative; export const PocketAnimatedImageView = null;`,
        shortCircuit: true,
      };
    }
    if (url.startsWith("virtual-p0-lag:")) {
      return {
        format: "module",
        source: virtualModules.get(url.slice("virtual-p0-lag:".length))!,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const directMod = await import("../src/lib/direct.ts");
const netResilienceMod = await import("../src/lib/netResilience.ts");
const storeMod = await import("../src/lib/store.ts");
const relayMod = await import("../src/lib/relay.ts");
const assistantMod = await import("../src/lib/assistant.ts");

function makeAssistantState(items: AssistantItem[]): AssistantState {
  return {
    items,
    busy: false,
    ready: true,
    voice: false,
    model: "test-model",
    reminders: [],
    settings: { confirm: "never" },
  };
}

describe("P0 Mobile WebRTC Quality Gate, Fast Relay Failover, RTT Stability & Warm Cache Bounds", () => {
  test("exports all centralized semantic thresholds without magic numbers", () => {
    assert.equal(directMod.MOBILE_WEBRTC_BURST_PROBE_COUNT, 3);
    assert.equal(directMod.MOBILE_WEBRTC_LOSS_DEGRADE_THRESHOLD, 0.02);
    assert.equal(directMod.MOBILE_WEBRTC_INTERACTIVE_RTT_MIN_MS, 250);
    assert.equal(directMod.MOBILE_WEBRTC_INTERACTIVE_RTT_RELAY_MULT, 2);
    assert.equal(directMod.MOBILE_WEBRTC_SLOW_RPC_MS, 600);
    assert.equal(directMod.MOBILE_DIRECT_READ_FAILOVER_MS, 2_500);
    assert.deepEqual(directMod.MOBILE_DIRECT_STALL_BACKOFF_MS, [60_000, 300_000, 1_800_000]);
    assert.equal(directMod.MOBILE_DIRECT_HEALTHY_RESET_MS, 30_000);
    assert.equal(directMod.MOBILE_RPC_MIN_RETRY_BUDGET_MS, 1_500);
    assert.equal(netResilienceMod.RTT_MEDIAN_WINDOW, 3);
    assert.equal(assistantMod.WARM_SNAPSHOT_MAX_ITEMS, 40);
    assert.equal(assistantMod.WARM_SNAPSHOT_MAX_BYTES, 128 * 1024);
    assert.equal(assistantMod.WARM_SNAPSHOT_SAVE_DEBOUNCE_MS, 1_500);
    assert.equal(directMod.computeMobileDirectStallBackoffMs(1), 60_000);
    assert.equal(directMod.computeMobileDirectStallBackoffMs(2), 300_000);
    assert.equal(directMod.computeMobileDirectStallBackoffMs(3), 1_800_000);
    assert.equal(directMod.computeMobileDirectStallBackoffMs(9), 1_800_000);
  });

  test("3-packet burst probe rejects 50% packet loss before rehome and enforces 60s -> 300s -> 1800s exponential backoff", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 10_000 });
    rtcPeers.length = 0;
    relayRpcMode = "ok";
    rtcPingBehavior = { mode: "loss_50" };
    appStateHarness.currentState = "active";
    try {
      relayMod.startLink(SERVER_URL, "tok_burst");
      activeWs.onopen?.();
      // Baseline Relay RTT is healthy 38ms.
      storeMod.useLive.setState({ rttMs: 38 });

      // Subscribe active stream so WebRTC attempt must pass 3-packet burst probe BEFORE rehoming.
      const stop = relayMod.subscribe(HOST_ID, "terminal", { agent: "a1" }, () => {});
      activeWs.sendSnapshot([HOST_ID]);
      await flush();

      // Burst probe ping #1 replies, ping #2 drops -> tick past probe timeout (250ms floor).
      mock.timers.tick(directMod.MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_DEFAULT_MS + 50);
      await flush();

      assert.equal(rtcPeers.length, 1, "first WebRTC peer attempted burst probe");
      assert.equal(rtcPeers[0]!.closed, true, "50% loss peer must be rejected and closed");
      assert.equal(
        rtcPeers[0]!.rpc.writes.filter((p) => p.type === "stream_subscribe").length,
        0,
        "stream must NEVER rehome onto a 50%-loss WebRTC peer",
      );
      const info1 = relayMod.getDirectTransportInfo(HOST_ID);
      assert.equal(info1.kind, "relay", "transport stays on healthy Relay");
      assert.equal(info1.rttMs, 38, "transport info reports healthy Relay RTT (never stale high P2P ms)");

      // Backoff step #1 = 60s: at 59s still zero redial (breaks 20s reconnect death spiral!).
      mock.timers.tick(59_000);
      await flush();
      assert.equal(rtcPeers.length, 1, "must NOT redial during 60s stall backoff");

      // At 60s+ second attempt runs and fails burst probe -> backoff step #2 = 300s!
      mock.timers.tick(2_000);
      await flush();
      mock.timers.tick(directMod.MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_DEFAULT_MS + 50);
      await flush();
      assert.equal(rtcPeers.length, 2);
      assert.equal(rtcPeers[1]!.closed, true);

      mock.timers.tick(298_000);
      await flush();
      assert.equal(rtcPeers.length, 2, "must NOT redial during 300s stall backoff");

      // At 300s+ third attempt runs and fails burst probe -> backoff step #3 = 1800s!
      mock.timers.tick(3_000);
      await flush();
      mock.timers.tick(directMod.MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_DEFAULT_MS + 50);
      await flush();
      assert.equal(rtcPeers.length, 3);
      assert.equal(rtcPeers[2]!.closed, true);

      mock.timers.tick(1_795_000);
      await flush();
      assert.equal(rtcPeers.length, 3, "must NOT redial during 1800s stall backoff");

      // Also verify high p95 RTT (320ms vs 38ms Relay) fails burst probe and rejects rehome.
      rtcPingBehavior = { mode: "high_rtt", rttMs: 320 };
      mock.timers.tick(6_000);
      await flush();
      assert.equal(rtcPeers.length, 4);
      assert.equal(rtcPeers[3]!.closed, true, "high p95 RTT WebRTC peer must be rejected before rehome");
      assert.equal(relayMod.getDirectTransportInfo(HOST_ID).kind, "relay");

      stop();
    } finally {
      relayMod.stopLink();
      mock.timers.reset();
    }
  });

  test("degraded WebRTC hits 2.5s fast Relay failover on SAFE_AGAIN reads, evicts at >=2 timeouts, and skips doomed <1.5s retries", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 50_000 });
    rtcPeers.length = 0;
    relayRpcMode = "ok";
    rtcPingBehavior = { mode: "healthy", rttMs: 18 };
    appStateHarness.currentState = "active";
    try {
      relayMod.startLink(SERVER_URL, "tok_failover");
      activeWs.onopen?.();
      storeMod.useLive.setState({ rttMs: 36 });
      activeWs.sendSnapshot([HOST_ID]);
      await flush();

      // Let post-open burst probe succeed cleanly.
      mock.timers.tick(directMod.MOBILE_DIRECT_INIT_PING_DELAY_MS + 20);
      await flush();
      assert.equal(relayMod.getDirectTransportInfo(HOST_ID).kind, "webrtc-p2p");

      // Now WebRTC RPC path silently blackholes while Relay remains healthy.
      rtcPingBehavior = { mode: "hang_rpc", rttMs: 18 };

      // 1. SAFE_AGAIN read RPC (`session.events`) requested with 15,000ms timeout MUST fail over at 2,500ms!
      const readPromise = relayMod.call(HOST_ID, "session.events", { agent: "a1", limit: 40 }, 15_000);
      mock.timers.tick(directMod.MOBILE_DIRECT_READ_FAILOVER_MS - 1);
      await flush();
      assert.equal(
        activeWs.writes.filter((p) => p.method === "session.events").length,
        0,
        "should still be waiting on direct before 2500ms failover cap",
      );
      mock.timers.tick(5);
      await flush();
      const res = (await readPromise) as unknown as { source: string };
      assert.equal(res.source, "relay", "SAFE_AGAIN read must seamlessly fail over to healthy Relay at 2.5s");
      assert.equal(
        activeWs.writes.filter((p) => p.method === "session.events").length,
        1,
        "exactly 1 failover replay over Relay",
      );

      // Because direct link experienced timeout #1, runtime quality gate is degraded:
      // transport info immediately falls back to healthy Relay RTT (36ms) and next interactive read bypasses degraded P2P!
      const degradedInfo = relayMod.getDirectTransportInfo(HOST_ID);
      assert.equal(degradedInfo.kind, "relay", "degraded WebRTC must immediately report Relay transport");
      assert.equal(degradedInfo.rttMs, 36, "degraded WebRTC must display healthy Relay rttMs");

      const directReadsBefore = rtcPeers[0]!.rpc.writes.filter((p) => p.method === "agents.list").length;
      const bypassedRes = (await relayMod.call(HOST_ID, "agents.list", {}, 10_000)) as unknown as { source: string };
      assert.equal(bypassedRes.source, "relay");
      assert.equal(
        rtcPeers[0]!.rpc.writes.filter((p) => p.method === "agents.list").length,
        directReadsBefore,
        "degraded WebRTC must be bypassed for subsequent interactive reads",
      );

      // 2. Verify < 1,500ms remaining retry budget NEVER fires a doomed ~100ms second attempt!
      relayRpcMode = "hang";
      const wsBefore = activeWs.writes.filter((p) => p.method === "host.info").length;
      const doomedBudgetCall = relayMod.call(HOST_ID, "host.info", {}, 2_000);
      mock.timers.tick(2_005);
      await assert.rejects(doomedBudgetCall, (err: unknown) => (err as { code?: string })?.code === "timeout");
      await flush();
      const wsAfter = activeWs.writes.filter((p) => p.method === "host.info").length;
      assert.equal(
        wsAfter - wsBefore,
        1,
        "when remaining budget < MOBILE_RPC_MIN_RETRY_BUDGET_MS (1500ms), must NEVER issue a doomed 100ms retry",
      );
    } finally {
      relayRpcMode = "ok";
      relayMod.stopLink();
      mock.timers.reset();
    }
  });

  test("DirectLink evicts WebRTC at >=2 consecutive timeouts with stall backoff, and resets backoff ONLY after 30s sustained healthy duration", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 70_000 });
    rtcPeers.length = 0;
    relayRpcMode = "ok";
    appStateHarness.currentState = "active";
    try {
      // 1. Direct unit check: 2 consecutive non-throttled RPC timeouts evict DirectLink with wasEvictedForStall === true.
      const fakeChannel = {
        readyState: "open",
        bufferedAmount: 0,
        binaryType: "arraybuffer",
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        onclose: null as (() => void) | null,
        onerror: null as (() => void) | null,
        send(_t: string) {},
        close() {
          this.readyState = "closed";
          this.onclose?.();
        },
      };
      const fakePc = {
        connectionState: "connected",
        iceGatheringState: "complete",
        localDescription: null,
        onicecandidate: null,
        onicegatheringstatechange: null,
        onconnectionstatechange: null,
        createDataChannel: () => fakeChannel,
        createOffer: async () => ({ type: "offer" as const, sdp: "" }),
        setLocalDescription: async () => {},
        setRemoteDescription: async () => {},
        close() {},
      };
      const { MobileRtc } = await import("../src/lib/mobileRtc.ts");
      const rtc = new MobileRtc(fakePc);
      let closedCount = 0;
      let degradedReasons: string[] = [];
      const link = directMod.DirectLink.fromRtc(HOST_ID, rtc, {
        onStream: () => {},
        onClose: () => {
          closedCount += 1;
        },
        onDegraded: (_l, reason) => {
          degradedReasons.push(reason);
        },
        getRelayRttMs: () => 35,
      });

      const p1 = link.call("host.info", {}, 2_500);
      mock.timers.tick(2_505);
      await assert.rejects(p1, (err: unknown) => err instanceof directMod.DirectError && err.code === "timeout");
      assert.equal(closedCount, 0, "1st timeout degrades without immediate eviction");
      assert.equal(link.isDegradedForInteractive(35), true);
      assert.ok(degradedReasons.length === 1);

      const p2 = link.call("host.info", {}, 2_500);
      mock.timers.tick(2_505);
      await assert.rejects(p2, (err: unknown) => err instanceof directMod.DirectError && err.code === "timeout");
      assert.equal(closedCount, 1, "2nd consecutive timeout must evict WebRTC link");
      assert.equal(link.wasEvictedForStall, true, "eviction must set wasEvictedForStall so SocketLink applies 60s backoff");

      // 2. Healthy duration reset: after 1 stall eviction (60s backoff), a subsequent healthy peer that stays
      //    open for >= 30s (`MOBILE_DIRECT_HEALTHY_RESET_MS`) resets stallEvictions so a later stall starts at 60s again (not 300s).
      rtcPingBehavior = { mode: "loss_50" };
      relayMod.startLink(SERVER_URL, "tok_healthy_reset");
      activeWs.onopen?.();
      storeMod.useLive.setState({ rttMs: 35 });
      const stop = relayMod.subscribe(HOST_ID, "terminal", { agent: "a1" }, () => {});
      activeWs.sendSnapshot([HOST_ID]);
      await flush();
      // Attempt #1 fails burst probe -> stallEvictions=1 -> 60s backoff
      mock.timers.tick(directMod.MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_DEFAULT_MS + 50);
      await flush();
      assert.equal(rtcPeers.length, 1);
      assert.equal(rtcPeers[0]!.closed, true);

      // Switch to healthy WebRTC for attempt #2 after 60s backoff
      rtcPingBehavior = { mode: "healthy", rttMs: 15 };
      mock.timers.tick(60_500);
      await flush();
      assert.equal(rtcPeers.length, 2);
      assert.equal(relayMod.getDirectTransportInfo(HOST_ID).kind, "webrtc-p2p");

      // Stay healthy for full MOBILE_DIRECT_HEALTHY_RESET_MS (30s) -> resets stallEvictions to 0!
      mock.timers.tick(directMod.MOBILE_DIRECT_HEALTHY_RESET_MS + 100);
      await flush();

      // Now close peer #2 cleanly and fail attempt #3 with 50% loss -> backoff must be step #1 (60s), NOT step #2 (300s)!
      rtcPingBehavior = { mode: "loss_50" };
      rtcPeers[1]!.rpc.close();
      await flush();
      mock.timers.tick(5_000);
      await flush();
      mock.timers.tick(directMod.MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_DEFAULT_MS + 50);
      await flush();
      assert.equal(rtcPeers.length, 3);
      assert.equal(rtcPeers[2]!.closed, true);

      // If stallEvictions had NOT reset after 30s, backoff would be 300s; since it DID reset, retry fires at 60s!
      rtcPingBehavior = { mode: "healthy", rttMs: 15 };
      mock.timers.tick(60_500);
      await flush();
      assert.equal(rtcPeers.length, 4, "after 30s healthy reset, next stall backoff must restart at 60s (not 300s)");
      assert.equal(relayMod.getDirectTransportInfo(HOST_ID).kind, "webrtc-p2p");
      stop();
    } finally {
      relayMod.stopLink();
      mock.timers.reset();
    }
  });

  test("deferred baseline ping, 3-sample median RTT, and 4s JS freeze spike exemption without false liveness kill", async () => {
    // Part A: Pure deterministic virtual-clock proof of 3-sample median RTT + 4s JS freeze exemption + probeFast survival.
    let nowMs = 100_000;
    const timers: Array<{ id: number; at: number; fn: () => void; cleared: boolean }> = [];
    let timerSeq = 1;
    const setTimeoutFn = (fn: () => void, ms: number) => {
      const entry = { id: timerSeq++, at: nowMs + Math.max(0, ms), fn, cleared: false };
      timers.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimeoutFn = (id: ReturnType<typeof setTimeout>) => {
      const found = timers.find((t) => t.id === (id as unknown as number));
      if (found) found.cleared = true;
    };
    const fireDueTimers = () => {
      let fired = 0;
      while (true) {
        let nextIdx = -1;
        let earliest = Infinity;
        for (let i = 0; i < timers.length; i += 1) {
          const t = timers[i]!;
          if (!t.cleared && t.at <= nowMs && t.at < earliest) {
            earliest = t.at;
            nextIdx = i;
          }
        }
        if (nextIdx < 0) break;
        const item = timers[nextIdx]!;
        item.cleared = true;
        item.fn();
        fired += 1;
      }
      return fired;
    };

    const tracker = netResilienceMod.createMobileRttTracker({
      windowSize: netResilienceMod.RTT_MEDIAN_WINDOW,
      now: () => nowMs,
      setTimeoutFn,
      clearTimeoutFn,
    });

    // Feed 3 clean samples: 34ms, 46ms, 38ms -> median = 38ms.
    for (const rtt of [34, 46, 38]) {
      const t0 = nowMs;
      tracker.onPingSent(t0);
      nowMs += rtt;
      const out = tracker.onPongReceived(t0);
      assert.equal(out.accepted, true);
      assert.equal(out.stalled, false);
    }
    assert.equal(tracker.getMedianRttMs(), 38);

    // Simulate 4,000ms JS main-thread freeze while a ping is in flight!
    const freezePingAt = nowMs;
    tracker.onPingSent(freezePingAt);
    // Main thread blocks completely for 4,000ms without firing the 100ms drift timer.
    nowMs += 4_000;
    const stallOutcome = tracker.onPongReceived(freezePingAt);
    assert.equal(stallOutcome.accepted, false, "4s JS freeze pong must NOT be accepted as network RTT");
    assert.equal(stallOutcome.stalled, true, "must flag local JS stall");
    assert.equal(stallOutcome.needsFollowupPing, true, "must request 1 clean follow-up ping");
    assert.equal(stallOutcome.medianRttMs, 38, "median RTT must remain clean 38ms (unpolluted by 4s freeze)");
    assert.equal(tracker.hasRecentJsStall(), true);

    // Clean follow-up ping arrives in 40ms -> sliding window [46, 38, 40] -> median = 40ms!
    const cleanFollowupAt = nowMs;
    tracker.onPingSent(cleanFollowupAt);
    nowMs += 40;
    const recovered = tracker.onPongReceived(cleanFollowupAt);
    assert.equal(recovered.accepted, true);
    assert.equal(recovered.medianRttMs, 40);

    // Verify hb.probeFast does NOT falsely kill a healthy socket right after a 4,000ms JS freeze!
    let pingsSent = 0;
    let deadKills = 0;
    const hb = netResilienceMod.createMobileHeartbeatPolicy({
      pongWaitMs: 9_000,
      maxMissedPongs: 2,
      now: () => nowMs,
      hasRecentJsStall: () => tracker.hasRecentJsStall(),
      sendPing: () => {
        pingsSent += 1;
        return true;
      },
      onDead: () => {
        deadKills += 1;
      },
      setTimeoutFn,
      clearTimeoutFn,
    });

    hb.probeFast(1_500);
    assert.equal(pingsSent, 1);
    // Local JS thread freezes for 4,000ms -> probeFast timer fires 2,500ms late!
    nowMs += 4_000;
    fireDueTimers();
    assert.equal(deadKills, 0, "probeFast must NOT kill healthy WebSocket immediately after a 4s JS freeze");
    assert.equal(pingsSent, 2, "probeFast must send 1 real short confirmation probe");

    // Healthy socket responds in 45ms -> saved with 0 disconnects!
    nowMs += 45;
    hb.onInboundActivity();
    nowMs += 5_000;
    fireDueTimers();
    assert.equal(deadKills, 0, "healthy socket answering confirmation probe must stay connected");

    // Truly dead socket (no answer to confirmation probe) MUST still be killed cleanly!
    hb.probeFast(1_500);
    nowMs += 4_000; // stall fires 1st confirm probe
    fireDueTimers();
    assert.equal(deadKills, 0);
    nowMs += 1_500; // confirmation probe also goes unanswered -> dead!
    fireDueTimers();
    assert.equal(deadKills, 1, "genuinely dead socket must still be evicted after failed confirmation probe");

    // Part B: Verify SocketLink defers initial baseline ping out of ws.onopen until after snapshot hydration.
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 200_000 });
    try {
      relayMod.startLink(SERVER_URL, "tok_defer_ping");
      activeWs.onopen?.();
      assert.equal(
        activeWs.writes.filter((p) => p.type === "ping").length,
        0,
        "ws.onopen must NOT fire baseline ping competing with cold-start hydration",
      );
      activeWs.sendWelcome();
      activeWs.sendSnapshot([]);
      mock.timers.tick(netResilienceMod.BASELINE_PING_POST_HYDRATION_DELAY_MS + 10);
      assert.equal(
        activeWs.writes.filter((p) => p.type === "ping").length,
        1,
        "baseline ping must fire cleanly right after snapshot hydration completes",
      );
    } finally {
      relayMod.stopLink();
      mock.timers.reset();
    }
  });

  test("401-item (877 KB) warm snapshot is capped <= 40 items & <= 128 KiB and 50 rapid updates debounce to 1 AsyncStorage.setItem", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 300_000 });
    storageAudit.reset();
    const server = "https://warm-bounds.example.com";
    storeMod.useSettings.getState().set({ server, deviceId: "phone-1" });
    assistantMod.resetAssistantThreadFences("reset-clear");
    storageAudit.reset();

    try {
      // Build 401 canonical items totaling ~877 KB JSON (mirroring real production iPhone freeze log).
      const detailChunk = "日志详文记录数据payload-".repeat(80); // ~1.7 KB per trace step
      const bigItems: AssistantItem[] = Array.from({ length: 401 }, (_, i) => ({
        id: `srv_item_${i}`,
        ts: 1_700_000_000_000 + i * 1_000,
        role: i % 2 === 0 ? "user" : "assistant",
        text: `第 ${i} 条历史消息正文：${"测试内容".repeat(45)}`,
        ...(i % 2 === 1
          ? {
              thinking: `推演过程 ${i}：${"思考链".repeat(120)}`,
              traceSteps: Array.from({ length: 6 }, (_, s) => ({
                id: `st_${i}_${s}`,
                title: `步骤 ${s}`,
                status: "done" as const,
                detail: detailChunk,
              })),
            }
          : {}),
      }));

      const rawBytes = new TextEncoder().encode(JSON.stringify(bigItems)).byteLength;
      assert.ok(rawBytes > 800 * 1024, `fixture should exceed 800 KB (got ${rawBytes} bytes)`);

      // Simulate 50 rapid streaming updates within the 1,500ms debounce window.
      assistantMod.applyAssistantState(makeAssistantState(bigItems));
      for (let tick = 1; tick <= 49; tick += 1) {
        assistantMod.upsertItem({
          id: "srv_stream_tail",
          ts: 1_700_000_500_000 + tick,
          role: "assistant",
          text: `流式输出更新 #${tick}：${"增量文本".repeat(tick)}`,
          streaming: tick < 49,
        });
        mock.timers.tick(20); // 49 * 20ms = 980ms, always resetting the 1500ms trailing debounce
      }

      assert.equal(
        storageAudit.setCalls.length,
        0,
        "50 rapid streaming updates inside debounce window must trigger 0 AsyncStorage writes",
      );

      // Advance past WARM_SNAPSHOT_SAVE_DEBOUNCE_MS (1,500ms) -> strictly 1 coalesced write!
      mock.timers.tick(assistantMod.WARM_SNAPSHOT_SAVE_DEBOUNCE_MS + 50);
      await flush();

      assert.equal(
        storageAudit.setCalls.length,
        1,
        "50 rapid updates must coalesce into strictly 1 AsyncStorage.setItem call",
      );

      const persistedJson = storageAudit.setCalls[0]!.value;
      const persistedBytes = new TextEncoder().encode(persistedJson).byteLength;
      const persistedItems = JSON.parse(persistedJson) as AssistantItem[];
      assert.ok(
        persistedItems.length > 0 && persistedItems.length <= assistantMod.WARM_SNAPSHOT_MAX_ITEMS,
        `persisted item count must be in 1..${assistantMod.WARM_SNAPSHOT_MAX_ITEMS} (got ${persistedItems.length})`,
      );
      assert.ok(
        persistedBytes <= assistantMod.WARM_SNAPSHOT_MAX_BYTES,
        `persisted warm snapshot must be <= ${assistantMod.WARM_SNAPSHOT_MAX_BYTES} bytes (got ${persistedBytes})`,
      );
      assert.equal(
        persistedItems[persistedItems.length - 1]?.id,
        "srv_stream_tail",
        "warm snapshot must preserve the newest assistant items",
      );

      // Even a single pathological oversized item is still strictly bounded <= 128 KiB.
      const hugeSingle = assistantMod.buildBoundedWarmSnapshot([
        {
          id: "giant_1",
          ts: 1,
          role: "assistant",
          text: "巨型回复".repeat(40_000),
          thinking: "巨型思考".repeat(40_000),
        },
      ]);
      assert.ok(
        hugeSingle.bytes <= assistantMod.WARM_SNAPSHOT_MAX_BYTES,
        `single huge item must be bounded <= 128 KiB (got ${hugeSingle.bytes})`,
      );
    } finally {
      assistantMod.resetAssistantThreadFences("reset-clear");
      mock.timers.reset();
    }
  });

  test("P1-1: cancelPendingPing stops 100ms driftTimer on suspend/non-pong with 0 leaked timers, false-stall=false, and ceiling auto-stop", () => {
    let nowMs = 500_000;
    const activeTimers = new Map<number, { at: number; fn: () => void }>();
    let seq = 1;
    const setTimeoutFn = (fn: () => void, ms: number) => {
      const id = seq++;
      activeTimers.set(id, { at: nowMs + Math.max(0, ms), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimeoutFn = (id: ReturnType<typeof setTimeout>) => {
      activeTimers.delete(id as unknown as number);
    };
    const advanceBy = (deltaMs: number) => {
      const target = nowMs + deltaMs;
      while (true) {
        let bestId: number | null = null;
        let bestAt = Infinity;
        for (const [id, entry] of activeTimers) {
          if (entry.at <= target && entry.at < bestAt) {
            bestAt = entry.at;
            bestId = id;
          }
        }
        if (bestId === null) break;
        const entry = activeTimers.get(bestId)!;
        activeTimers.delete(bestId);
        nowMs = entry.at;
        entry.fn();
      }
      nowMs = target;
    };

    const tracker = netResilienceMod.createMobileRttTracker({
      windowSize: netResilienceMod.RTT_MEDIAN_WINDOW,
      maxProbeDurationMs: 1_000,
      now: () => nowMs,
      setTimeoutFn,
      clearTimeoutFn,
    });

    // Seed clean median RTT samples [35, 41, 38] -> median 38ms.
    for (const rtt of [35, 41, 38]) {
      const t0 = nowMs;
      tracker.onPingSent(t0);
      nowMs += rtt;
      tracker.onPongReceived(t0);
    }
    assert.equal(tracker.getMedianRttMs(), 38);
    assert.equal(activeTimers.size, 0);

    // 1. Start a ping, then suspend/cancel via cancelPendingPing() -> 0 leaked timers, preserved median, hasRecentJsStall === false even after 60s screen lock!
    tracker.onPingSent(nowMs);
    assert.equal(activeTimers.size, 1, "in-flight ping arms 1 driftTimer");
    tracker.cancelPendingPing();
    assert.equal(activeTimers.size, 0, "cancelPendingPing must leave 0 leaked timers");
    nowMs += 60_000;
    assert.equal(tracker.hasRecentJsStall(), false, "cancelPendingPing must NOT set lastJsStallAt across screen lock");
    assert.equal(tracker.getMedianRttMs(), 38, "cancelPendingPing must preserve valid median samples");

    // 2. Orphaned ping without pong or cancel MUST auto-stop once maxProbeDurationMs ceiling is reached (0 indefinite timer leak!).
    tracker.onPingSent(nowMs);
    assert.equal(activeTimers.size, 1);
    advanceBy(1_500);
    assert.equal(activeTimers.size, 0, "driftTimer must auto-stop after maxProbeDurationMs ceiling");
  });

  test("P1-2: single degraded WebRTC timeout inside SocketLink immediately evicts PeerConnection (0 zombie) and enters 60s -> 300s backoff", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 600_000 });
    rtcPeers.length = 0;
    relayRpcMode = "ok";
    rtcPingBehavior = { mode: "healthy", rttMs: 15 };
    appStateHarness.currentState = "active";
    try {
      relayMod.startLink(SERVER_URL, "tok_p1_2");
      activeWs.onopen?.();
      storeMod.useLive.setState({ rttMs: 36 });

      // Active terminal stream (no portal stream pinned on direct link).
      const stopTerm = relayMod.subscribe(HOST_ID, "terminal", { agent: "a1" }, () => {});
      activeWs.sendSnapshot([HOST_ID]);
      await flush();

      assert.equal(rtcPeers.length, 1);
      assert.equal(rtcPeers[0]!.closed, false);
      assert.equal(relayMod.getDirectTransportInfo(HOST_ID).kind, "webrtc-p2p");

      // Now WebRTC RPC path hangs silently while Relay remains healthy.
      rtcPingBehavior = { mode: "hang_rpc", rttMs: 15 };
      const req = relayMod.call(HOST_ID, "session.events", { agent: "a1", limit: 20 }, 15_000);
      mock.timers.tick(directMod.MOBILE_DIRECT_READ_FAILOVER_MS + 10);
      await flush();
      const res = (await req) as unknown as { source: string };
      assert.equal(res.source, "relay", "single timeout fails over seamlessly to Relay at 2.5s");

      // Single degraded timeout MUST immediately evict PeerConnection (0 permanent zombie PeerConnection!)
      assert.equal(rtcPeers[0]!.closed, true, "degraded WebRTC PeerConnection must be closed/evicted immediately");
      const info = relayMod.getDirectTransportInfo(HOST_ID);
      assert.equal(info.kind, "relay");
      assert.equal(info.rttMs, 36);

      // Exponential stall backoff #1 = 60s: at 59s still 0 redial; at 61s retries peer #2!
      mock.timers.tick(59_000);
      await flush();
      assert.equal(rtcPeers.length, 1, "must stay in 60s stall backoff after single-timeout eviction");

      rtcPingBehavior = { mode: "healthy", rttMs: 15 };
      mock.timers.tick(2_000);
      await flush();
      assert.equal(rtcPeers.length, 2, "must redial cleanly after 60s stall backoff elapses");
      assert.equal(rtcPeers[1]!.closed, false);

      // Fail peer #2 too -> backoff #2 = 300s!
      rtcPingBehavior = { mode: "hang_rpc", rttMs: 15 };
      const req2 = relayMod.call(HOST_ID, "agents.list", {}, 15_000);
      mock.timers.tick(directMod.MOBILE_DIRECT_READ_FAILOVER_MS + 10);
      await flush();
      await req2;
      assert.equal(rtcPeers[1]!.closed, true, "second degraded WebRTC PeerConnection must also evict immediately");

      mock.timers.tick(295_000);
      await flush();
      assert.equal(rtcPeers.length, 2, "second eviction must enforce 300s stall backoff");

      stopTerm();
    } finally {
      relayMod.stopLink();
      mock.timers.reset();
    }
  });

  test("P1-3: pending debounced warm-snapshot write produces strictly 0 AsyncStorage.setItem calls after logout and after server switch", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 900_000 });
    storageAudit.reset();
    try {
      // Scenario A: Logout (`serverA` -> `null`) cancels pending debounced write with strictly 0 setItem calls!
      storeMod.useSettings.getState().set({ server: "https://server-a.example.com", deviceId: "phone-1" });
      assistantMod.resetAssistantThreadFences("reset-clear");
      storageAudit.reset();

      assistantMod.applyAssistantState(
        makeAssistantState([
          { id: "logout_u1", ts: 1000, role: "user", text: "登出前待落盘消息", via: "text" },
        ]),
      );
      assert.equal(storageAudit.setCalls.length, 0);

      // User logs out before the 1,500ms debounce fires.
      storeMod.useSettings.getState().set({ server: null });
      mock.timers.tick(10_000);
      await flush();
      assert.equal(
        storageAudit.setCalls.length,
        0,
        "logout must produce strictly 0 AsyncStorage.setItem calls for stale warm snapshot",
      );

      // Scenario B: Server switch (`serverA` -> `serverB`) cancels pending debounced write with strictly 0 setItem calls!
      storeMod.useSettings.getState().set({ server: "https://server-a.example.com", deviceId: "phone-1" });
      assistantMod.resetAssistantThreadFences("reset-clear");
      storageAudit.reset();

      assistantMod.applyAssistantState(
        makeAssistantState([
          { id: "switch_u1", ts: 2000, role: "user", text: "切服前待落盘消息", via: "text" },
        ]),
      );
      assert.equal(storageAudit.setCalls.length, 0);

      // User switches to serverB before the 1,500ms debounce fires.
      storeMod.useSettings.getState().set({ server: "https://server-b.example.com" });
      mock.timers.tick(10_000);
      await flush();
      assert.equal(
        storageAudit.setCalls.length,
        0,
        "server switch must produce strictly 0 AsyncStorage.setItem calls for stale serverA warm snapshot",
      );
    } finally {
      storeMod.useSettings.getState().set({ server: null });
      assistantMod.resetAssistantThreadFences("reset-clear");
      mock.timers.reset();
    }
  });
});
