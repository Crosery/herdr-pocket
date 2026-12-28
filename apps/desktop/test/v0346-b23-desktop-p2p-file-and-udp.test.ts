/**
 * Permanent Deterministic Regression Suite (`v0.3.46-beta.23` T-047 Desktop P2P & File Transfer):
 * 1. `native-udp-p2p` WAN failover: <=3s read RPC failover (`session.events`, `files.read`, `agent.usage`),
 *    0ms bypass while liveness probe pending, stall eviction suppresses ONLY `native-udp-p2p` so WebRTC P2P takes over.
 * 2. Progress-aware `waitDcBufferedBelow` & `DirectLink.putFile`: never resolves early while SCTP buffer saturated,
 *    drains before `eof`, handles already-open DataChannel race, `AbortSignal`, and active transfer hairpin immunity.
 * 3. `DirectLink.getFile`: strict FIFO `Blob` + `ArrayBuffer` decoding (Safari/WKWebView), byte-integrity check on `eof`
 *    (full & byte-range), already-open DataChannel race, and `onFirstByte` on `meta`.
 * 4. `runBurstHealthProbe` single transient cold-start ping jitter recovery (tie-breaker prevents false 60s-300s ban)
 *    while preserving fast-fail on real blackholes & structural `same_public_srflx_high_rtt` hairpin eviction.
 * 5. `remoteFileFetch.ts`: `fetchRelayHttpStreamBytes` `firstByteTimeoutMs` enforcement and `loadRemoteTextFileConcurrent`
 *    seamless WebRTC -> Relay HTTP stream -> `files.readChunk` fallback telemetry.
 */
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import {
  DIRECT_FROM_HOST,
  DirectCipher,
  WEBRTC_GET_CHANNEL,
  WEBRTC_PUT_CHANNEL,
  WEBRTC_READ_FAILOVER_WITH_RELAY_MS,
  type DirectAead,
  type PortalFileTicket,
} from "@herdr-pocket/protocol";
import {
  DirectLink,
  WEBRTC_INTERACTIVE_FAILOVER_MS,
  resolveDirectCallTimeoutMs,
  shouldSkipWsStallPenaltyForLongRpc,
} from "../src/lib/direct.ts";
import {
  NATIVE_UDP_STALL_BACKOFF_STEPS_MS,
  computeNativeUdpStallBackoffMs,
  isWanUdpDirectLinkKind,
  shouldSuppressNativeUdpForStall,
} from "../src/lib/directNativeP2p.ts";
import {
  evaluateWebRtcHairpinEscalation,
  isValidWebRtcGetFileTransfer,
  waitDcBufferedBelow,
} from "../src/lib/directRouting.ts";
import { native } from "../src/lib/native.ts";
import {
  ensureDirectLinkNow,
  getDirectLink,
  rpcCall,
  startRelayLink,
  stopRelayLink,
} from "../src/lib/relay.ts";
import {
  fetchRelayHttpStreamBytes,
  loadRemoteTextFileConcurrent,
} from "../src/lib/remoteFileFetch.ts";
import { liveStore } from "../src/lib/store.ts";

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
    } catch {
      return null;
    }
  },
};

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

class MockDataChannel {
  readonly label: string;
  readyState: RTCDataChannelState;
  binaryType: BinaryType = "arraybuffer";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onSend?: (raw: unknown) => void;
  readonly sent: unknown[] = [];
  private listeners = new Map<string, Set<() => void>>();

  constructor(label: string, initialState: RTCDataChannelState = "connecting") {
    this.label = label;
    this.readyState = initialState;
  }

  addEventListener(type: string, fn: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  emit(type: string): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }

  send(data: unknown): void {
    if (this.readyState !== "open") throw new Error("DataChannel not open");
    this.sent.push(data);
    this.onSend?.(data);
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
    this.emit("close");
  }
}

class MockPeerConnection {
  static hooks: {
    deviceId: string;
    initialChildState?: RTCDataChannelState;
    statsMap?: () => Map<string, Record<string, unknown>>;
    onCreated?: (pc: MockPeerConnection) => void;
    onDataChannelCreated?: (ch: MockDataChannel) => void;
  } = { deviceId: "host-test" };

  iceGatheringState: RTCIceGatheringState = "complete";
  iceConnectionState: RTCIceConnectionState = "connected";
  connectionState: RTCPeerConnectionState = "connected";
  localDescription: { type: "offer"; sdp: string } | null = null;
  onicecandidate: ((ev: { candidate: null }) => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  readonly channels = new Map<string, MockDataChannel>();
  readonly createdChannels: MockDataChannel[] = [];
  closed = false;

  constructor() {
    MockPeerConnection.hooks.onCreated?.(this);
  }

  createDataChannel(label: string): MockDataChannel {
    const isDynamic = label === WEBRTC_GET_CHANNEL || label === WEBRTC_PUT_CHANNEL;
    const ch = new MockDataChannel(label, isDynamic ? (MockPeerConnection.hooks.initialChildState ?? "connecting") : "open");
    this.channels.set(label, ch);
    this.createdChannels.push(ch);
    MockPeerConnection.hooks.onDataChannelCreated?.(ch);
    return ch;
  }

  async createOffer() {
    return { type: "offer" as const, sdp: "v=0\r\n" };
  }

  async setLocalDescription(desc: { type: "offer"; sdp: string }) {
    this.localDescription = desc;
  }

  async setRemoteDescription() {
    const rpc = this.channels.get("hp-rpc");
    queueMicrotask(() => {
      rpc?.onopen?.();
      rpc?.onmessage?.({ data: JSON.stringify({ type: "welcome", device: MockPeerConnection.hooks.deviceId }) });
    });
  }

  async getStats() {
    return MockPeerConnection.hooks.statsMap?.() ?? new Map();
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
    for (const ch of this.createdChannels) ch.close();
  }
}

async function openMockRtc(opts: {
  deviceId?: string;
  initialChildState?: RTCDataChannelState;
  statsMap?: () => Map<string, Record<string, unknown>>;
  onDegraded?: (reason: string) => void;
  getRelayRttMs?: () => number | null;
  onDataChannelCreated?: (ch: MockDataChannel) => void;
}) {
  const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
  let pc: MockPeerConnection | null = null;
  const deviceId = opts.deviceId ?? "host-rtc";
  MockPeerConnection.hooks = {
    deviceId,
    initialChildState: opts.initialChildState,
    statsMap: opts.statsMap,
    onCreated: (inst) => {
      pc = inst;
    },
    onDataChannelCreated: opts.onDataChannelCreated,
  };
  (globalThis as Record<string, unknown>).RTCPeerConnection = MockPeerConnection;
  const link = await DirectLink.open(
    deviceId,
    null,
    {
      onStream: () => {},
      onClose: () => {},
      onDegraded: (_l, r) => opts.onDegraded?.(r),
      getRelayRttMs: opts.getRelayRttMs,
    },
    { signalWebRtc: async () => ({ sdp: "v=0\r\n", peerId: "peer-1" }) },
  );
  return {
    link,
    pc: pc!,
    restore: () => {
      link.close();
      if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
      else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
    },
  };
}

describe("v0.3.46-beta.23 T-047 Desktop P2P & WebRTC File Transfer Hardening", () => {
  test("T-047.1: native-udp-p2p fails over stalled reads in <=3s (no 6.4s-8.1s hang), bypasses at 0ms while probing, and hands off to WebRTC after stall eviction", async (t) => {
    assert.equal(isWanUdpDirectLinkKind("native-udp-p2p", "ws"), true);
    assert.equal(isWanUdpDirectLinkKind("local", "ws"), false);
    assert.equal(isWanUdpDirectLinkKind("lan-p2p", "ws"), false);
    assert.equal(
      resolveDirectCallTimeoutMs("ws", "terminal.input", { inputId: "in-1" }, 15_000, true, "native-udp-p2p"),
      WEBRTC_INTERACTIVE_FAILOVER_MS,
    );
    assert.equal(
      shouldSkipWsStallPenaltyForLongRpc({
        transportKind: "ws",
        linkKind: "native-udp-p2p",
        method: "session.events",
        wsOpen: true,
        missedPongs: 0,
        bufferedBytes: 0,
        startedAt: 1_000,
        firedAt: 4_000,
        lastBidirectionalRxAt: 3_500,
        lastRealBidirectionalRxAt: 3_500,
        lastPongAt: 3_500,
      }),
      false,
      "native-udp-p2p must NEVER receive local-WS stall immunity on slow reads",
    );
    assert.deepEqual([...NATIVE_UDP_STALL_BACKOFF_STEPS_MS], [60_000, 300_000, 600_000]);
    assert.equal(computeNativeUdpStallBackoffMs(1), 60_000);
    assert.equal(computeNativeUdpStallBackoffMs(2), 300_000);
    assert.equal(computeNativeUdpStallBackoffMs(9), 600_000);
    assert.equal(shouldSuppressNativeUdpForStall(Date.now() + 30_000), true);
    assert.equal(shouldSuppressNativeUdpForStall(Date.now() - 1), false);

    // Full SocketClient deterministic reproduction of 00:17:55 Beijing incident (stalled native-udp-p2p)
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 11, 29) });
    const savedWs = globalThis.WebSocket;
    const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
    const savedWin = (globalThis as Record<string, unknown>).window;
    const savedDoc = (globalThis as Record<string, unknown>).document;
    const origAvail = native.available;
    const origOpenTcp = native.openDirectTunnel;
    const origProbeStun = native.probePhysicalStun;
    const origOpenUdp = native.openP2pUdpTunnel;

    const hostId = "host-udp-stall";
    const key = randomBytes(32);
    let relayWs: FakeSocket | null = null;
    let udpWsDropped = false;
    let udpPunchRpcCount = 0;
    let webrtcOfferRpcCount = 0;

    class FakeSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = FakeSocket.OPEN;
      binaryType = "arraybuffer";
      bufferedAmount = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      onerror: (() => void) | null = null;
      private isRelay: boolean;
      private hostCipher?: DirectCipher;

      constructor(url: string) {
        this.isRelay = url.includes("/v1/ws");
        if (this.isRelay) {
          relayWs = this;
          queueMicrotask(() => {
            this.onopen?.();
            this.onmessage?.({ data: JSON.stringify({ type: "welcome", serverVersion: "0.3.46" }) });
          });
        } else if (url.includes("/v1/direct")) {
          this.hostCipher = new DirectCipher(nodeAead, key, DIRECT_FROM_HOST);
          queueMicrotask(() => {
            const w = this.hostCipher!.seal(JSON.stringify({ type: "welcome", device: hostId }));
            this.onmessage?.({ data: Uint8Array.from(w).buffer });
          });
        }
      }

      send(data: unknown): void {
        if (this.isRelay && typeof data === "string") {
          const f = JSON.parse(data) as { type?: string; id?: string; method?: string; t?: number; params?: { sessionToken?: string; nonce?: string } };
          if (f.type === "ping") {
            queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t }) }));
          } else if (f.type === "rpc" && f.id) {
            if (f.method === "direct.offer") {
              queueMicrotask(() =>
                this.onmessage?.({
                  data: JSON.stringify({
                    type: "rpc_result",
                    id: f.id,
                    result: {
                      port: 7421,
                      addrs: [],
                      endpoints: [],
                      udpPunch: { port: 47422, sessionToken: "tok-udp-stall", publicEndpoints: [{ host: "198.51.100.77", port: 47422 }] },
                      ticket: "tkt-udp",
                      key: key.toString("base64"),
                      expiresAt: Date.now() + 60_000,
                    },
                  }),
                }),
              );
            } else if (f.method === "direct.udp_punch") {
              udpPunchRpcCount += 1;
              queueMicrotask(() =>
                this.onmessage?.({
                  data: JSON.stringify({
                    type: "rpc_result",
                    id: f.id,
                    result: {
                      accepted: true,
                      hostPort: 47422,
                      hostEndpoints: [{ host: "198.51.100.77", port: 47422 }],
                      sessionToken: f.params?.sessionToken ?? "tok-udp-stall",
                      nonce: f.params?.nonce ?? "0123456789abcdef",
                    },
                  }),
                }),
              );
            } else if (f.method === "webrtc.offer") {
              webrtcOfferRpcCount += 1;
              queueMicrotask(() =>
                this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { sdp: "v=0\r\n", peerId: "peer-fallback" } }) }),
              );
            } else {
              queueMicrotask(() =>
                this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { via: "relay", method: f.method } }) }),
              );
            }
          }
          return;
        }
        if (this.hostCipher && data instanceof Uint8Array) {
          const text = this.hostCipher.open(data);
          if (!text) return;
          const msg = JSON.parse(text) as { type?: string; id?: string; method?: string; t?: number };
          if (udpWsDropped) return; // Simulate stalled native-udp-p2p blackhole!
          if (msg.type === "ping") {
            const p = this.hostCipher.seal(JSON.stringify({ type: "pong", t: msg.t ?? Date.now() }));
            queueMicrotask(() => this.onmessage?.({ data: Uint8Array.from(p).buffer }));
          } else if (msg.type === "rpc" && msg.id) {
            const r = this.hostCipher.seal(JSON.stringify({ type: "rpc_result", id: msg.id, result: { via: "udp", method: msg.method } }));
            queueMicrotask(() => this.onmessage?.({ data: Uint8Array.from(r).buffer }));
          }
        }
      }

      close(): void {
        this.readyState = FakeSocket.CLOSED;
        this.onclose?.({ code: 1000 });
      }

      push(frame: Record<string, unknown>): void {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }
    }

    MockPeerConnection.hooks = {
      deviceId: hostId,
      statsMap: () => new Map(),
      onCreated: (pc) => {
        queueMicrotask(() => {
          const rpc = pc.channels.get("hp-rpc");
          if (rpc) {
            rpc.onSend = (raw) => {
              if (typeof raw !== "string") return;
              const f = JSON.parse(raw) as { type?: string; t?: number };
              if (f.type === "ping") {
                queueMicrotask(() => rpc.onmessage?.({ data: JSON.stringify({ type: "pong", t: (f.t ?? Date.now()) - 20, queueBytes: 0 }) }));
              }
            };
          }
        });
      },
    };

    native.available = () => true;
    native.openDirectTunnel = async () => { throw new Error("tcp unavailable"); };
    native.probePhysicalStun = async () => ({ probeId: "p-stall", localPort: 54000, publicEndpoints: [{ host: "203.0.113.11", port: 54000 }] });
    native.openP2pUdpTunnel = async () => ({ localPort: 54001, remoteAddr: "198.51.100.77", remotePort: 47422, endpointKind: "native-udp-p2p" });
    (globalThis as unknown as { WebSocket: typeof FakeSocket }).WebSocket = FakeSocket;
    (globalThis as Record<string, unknown>).RTCPeerConnection = MockPeerConnection;
    (globalThis as Record<string, unknown>).window = { location: { protocol: "http:" }, addEventListener() {}, removeEventListener() {} };
    (globalThis as Record<string, unknown>).document = { visibilityState: "visible", hasFocus: () => true, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} };

    try {
      startRelayLink("https://pocket.example.com", "tok-udp-test");
      await flush();
      liveStore.set({ rttMs: 18 });
      relayWs!.push({
        type: "snapshot",
        devices: [{ id: hostId, name: "HomeMac", kind: "host", platform: "darwin", online: true }],
        agents: [],
      });
      for (let i = 0; i < 6; i += 1) {
        await flush();
        clock.tick(20);
      }
      const udpLink = getDirectLink(hostId);
      assert.ok(udpLink?.open);
      assert.equal(udpLink.linkKind, "native-udp-p2p");
      assert.equal(udpPunchRpcCount, 1);

      // Freeze native-udp-p2p and fire 20s-budget RPCs like 00:17:55 (`session.events`, `files.read`, `agent.usage`)
      udpWsDropped = true;
      const t0 = Date.now();
      const evP = rpcCall(hostId, "session.events", { agent: "a1" } as never, 20_000) as Promise<{ via?: string }>;
      clock.tick(WEBRTC_READ_FAILOVER_WITH_RELAY_MS + 10);
      await flush();
      const evRes = await evP;
      assert.equal(evRes.via, "relay", "session.events must fail over to Relay instead of hanging 6.4s-8.1s");
      assert.ok(Date.now() - t0 <= WEBRTC_READ_FAILOVER_WITH_RELAY_MS + 30);

      // Subsequent reads bypass stalled UDP to Relay in 0ms!
      const tBypass = Date.now();
      const readRes = (await rpcCall(hostId, "files.read", { path: "a.ts" } as never, 20_000)) as { via?: string };
      const usageRes = (await rpcCall(hostId, "agent.usage", { agent: "a1" } as never, 20_000)) as { via?: string };
      assert.equal(readRes.via, "relay");
      assert.equal(usageRes.via, "relay");
      assert.equal(Date.now() - tBypass, 0, "subsequent reads while UDP probe is pending MUST bypass in 0ms");

      // Advance past fast 2.5s x 2 pong watchdog -> stalled native-udp-p2p evicts cleanly (NOT 30s!)
      for (let i = 0; i < 30 && udpLink.open; i += 1) {
        clock.tick(250);
        await flush();
      }
      assert.equal(udpLink.open, false, "stalled native-udp-p2p must evict promptly via 2.5s pong watchdog");
      assert.equal(udpLink.wasEvictedForStall, true);

      // After 3s close retry, native-udp-p2p is suppressed (60s cooldown) so WebRTC P2P cleanly takes over!
      clock.tick(3_100);
      ensureDirectLinkNow(hostId, false);
      for (let i = 0; i < 12; i += 1) {
        await flush();
        clock.tick(50);
      }
      assert.equal(udpPunchRpcCount, 1, "stalled native-udp-p2p MUST NOT be redialed during 60s stall cooldown");
      assert.equal(webrtcOfferRpcCount, 1, "WebRTC P2P must cleanly take over after native-udp-p2p stall eviction");
      assert.equal(getDirectLink(hostId)?.transportKind, "webrtc");
    } finally {
      stopRelayLink();
      clock.reset();
      native.available = origAvail;
      native.openDirectTunnel = origOpenTcp;
      native.probePhysicalStun = origProbeStun;
      native.openP2pUdpTunnel = origOpenUdp;
      globalThis.WebSocket = savedWs;
      if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
      else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
      if (savedWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = savedWin;
      if (savedDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = savedDoc;
    }
  });

  test("T-047.2: progress-aware waitDcBufferedBelow & putFile prevent SCTP overflow, handle already-open DC, drain pre-EOF, and survive active-transfer RTT jitter", async () => {
    // 1. Progress-aware waitDcBufferedBelow survives >2s steady WAN drain and rejects real stalls
    {
      const dc = new MockDataChannel(WEBRTC_PUT_CHANNEL, "open");
      dc.bufferedAmount = 600 * 1024;
      let fakeNow = 1_000;
      let drainEvents = 0;
      const timer = setInterval(() => {
        fakeNow += 500;
        dc.bufferedAmount = Math.max(0, dc.bufferedAmount - 70 * 1024);
        if (dc.bufferedAmount <= 256 * 1024) dc.emit("bufferedamountlow");
      }, 10);
      const ok = await waitDcBufferedBelow(dc as unknown as RTCDataChannel, 256 * 1024, {
        pollMs: 5,
        progressStallMs: 1_500,
        maxWaitMs: 10_000,
        now: () => fakeNow,
        onDrainProgress: () => { drainEvents += 1; },
      });
      clearInterval(timer);
      assert.equal(ok, true, "steady drain exceeding legacy 2s hard guard MUST succeed once <= threshold");
      assert.ok(dc.bufferedAmount <= 256 * 1024);
      assert.ok(drainEvents >= 3);
      assert.equal(dc.listenerCount("bufferedamountlow"), 0, "all listeners cleaned up");
    }

    {
      const dc = new MockDataChannel(WEBRTC_PUT_CHANNEL, "open");
      dc.bufferedAmount = 600 * 1024; // never drains!
      let fakeNow = 1_000;
      const ticker = setInterval(() => { fakeNow += 200; }, 5);
      const ok = await waitDcBufferedBelow(dc as unknown as RTCDataChannel, 256 * 1024, {
        pollMs: 5,
        progressStallMs: 600,
        maxWaitMs: 5_000,
        now: () => fakeNow,
      });
      clearInterval(ticker);
      assert.equal(ok, false, "zero-progress saturated buffer MUST return false instead of blind send");
      assert.equal(dc.listenerCount("bufferedamountlow"), 0);
    }

    // 2. DirectLink.putFile(): already-open DC race + pre-EOF drain + active-transfer hairpin immunity
    const degradedReasons: string[] = [];
    let activePutDc: MockDataChannel | null = null;
    const receivedChunks: Uint8Array[] = [];
    let eofSeenWhileBufferedHigh = false;
    let injectedQueuingPong = false;
    const { link, pc, restore } = await openMockRtc({
      deviceId: "host-put",
      initialChildState: "open", // Simulates synchronous open where onopen never fires!
      onDegraded: (r) => degradedReasons.push(r),
      getRelayRttMs: () => 12,
      statsMap: () =>
        new Map([
          ["loc", { type: "local-candidate", id: "loc", candidateType: "srflx", protocol: "udp", address: "198.51.100.1", port: 40001 }],
          ["rem", { type: "remote-candidate", id: "rem", candidateType: "srflx", protocol: "udp", address: "203.0.113.9", port: 40002 }],
          ["pair", { type: "candidate-pair", id: "pair", nominated: true, state: "succeeded", localCandidateId: "loc", remoteCandidateId: "rem", currentRoundTripTime: 0.025 }],
        ]),
      onDataChannelCreated: (ch) => {
        if (ch.label !== WEBRTC_PUT_CHANNEL) return;
        activePutDc = ch;
        ch.onSend = (raw) => {
          if (typeof raw === "string") {
            const msg = JSON.parse(raw) as { type?: string };
            if (msg.type === "put") {
              queueMicrotask(() => ch.onmessage?.({ data: JSON.stringify({ type: "ready" }) }));
            } else if (msg.type === "eof") {
              if (ch.bufferedAmount > 256 * 1024) eofSeenWhileBufferedHigh = true;
              const total = receivedChunks.reduce((acc, c) => acc + c.byteLength, 0);
              queueMicrotask(() => ch.onmessage?.({ data: JSON.stringify({ type: "done", receivedBytes: total }) }));
            }
          } else if (raw instanceof ArrayBuffer) {
            receivedChunks.push(new Uint8Array(raw));
            ch.bufferedAmount += raw.byteLength;
            // Deterministically inject 180ms queuing pong WHILE putFile is actively transmitting!
            if (!injectedQueuingPong) {
              injectedQueuingPong = true;
              pc.channels.get("hp-rpc")?.onmessage?.({ data: JSON.stringify({ type: "pong", t: Date.now() - 180, queueBytes: 0 }) });
            }
            setTimeout(() => {
              ch.bufferedAmount = Math.max(0, ch.bufferedAmount - raw.byteLength);
              if (ch.bufferedAmount <= 256 * 1024) ch.emit("bufferedamountlow");
            }, 8);
          }
        };
      },
    });
    try {
      const payload = randomBytes(700 * 1024); // > DC_HIGH_WATER (512 KiB) so backpressure + pre-EOF drain both exercise!
      const pcts: number[] = [];
      const ok = await link.putFile("tok-put-1", new Blob([payload]), (p) => pcts.push(p));
      assert.equal(injectedQueuingPong, true);
      assert.equal(ok, true, "already-open putFile with backpressure + queuing pong MUST succeed");
      assert.equal(eofSeenWhileBufferedHigh, false, "putFile MUST drain buffer below DC_LOW_WATER before sending eof");
      assert.equal(degradedReasons.length, 0, "active file transfer queuing delay MUST NOT fire false proxy-hairpin eviction");
      assert.equal(link.isDegradedForFileTransfer(), false, "queuing pong during putFile #1 must NOT poison baseline RTT for putFile #2");
      assert.ok(pcts.length >= 2 && pcts.at(-1) === 99);
      const assembled = Buffer.concat(receivedChunks);
      assert.equal(sha256Hex(assembled), sha256Hex(payload), "uploaded bytes must match SHA-256 bit-for-bit");
      assert.equal(activePutDc!.readyState, "closed");

      // AbortSignal cancels an in-flight upload promptly
      const ac = new AbortController();
      let abortPutDc: MockDataChannel | null = null;
      MockPeerConnection.hooks.onDataChannelCreated = (ch) => {
        if (ch.label === WEBRTC_PUT_CHANNEL) abortPutDc = ch;
      };
      const pendingPut = link.putFile("tok-abort", new Blob([new Uint8Array(64)]), undefined, {
        signal: ac.signal,
        openTimeoutMs: 5_000,
      });
      setTimeout(() => ac.abort(), 15);
      assert.equal(await pendingPut, false);
      assert.equal(abortPutDc!.readyState, "closed");
    } finally {
      restore();
    }
  });

  test("T-047.3: DirectLink.getFile decodes mixed Blob + ArrayBuffer chunks in strict FIFO order, rejects truncated EOF, verifies range bounds, and fires onFirstByte on meta", async () => {
    const partA = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]);
    const partB = new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x50, 0x60]);
    const partC = new Uint8Array([0xaa, 0xbb, 0xcc]);
    const fullExpected = Buffer.concat([partA, partB, partC]);
    let mode: "mixed-blob" | "truncated-eof" | "range-ok" = "mixed-blob";

    const { link, restore } = await openMockRtc({
      deviceId: "host-get",
      initialChildState: "open", // Also verifies already-open DataChannel race!
      onDataChannelCreated: (ch) => {
        if (ch.label !== WEBRTC_GET_CHANNEL) return;
        ch.onSend = () => {
          queueMicrotask(() => {
            if (mode === "mixed-blob") {
              ch.onmessage?.({ data: JSON.stringify({ type: "meta", mime: "application/octet-stream", size: fullExpected.byteLength }) });
              // Safari/WKWebView Blob followed synchronously by ArrayBuffer, another Blob, and immediate EOF!
              ch.onmessage?.({ data: new Blob([partA]) });
              ch.onmessage?.({ data: partB.buffer.slice(0) });
              ch.onmessage?.({ data: new Blob([partC]) });
              ch.onmessage?.({ data: JSON.stringify({ type: "eof", bytes: fullExpected.byteLength }) });
            } else if (mode === "truncated-eof") {
              ch.onmessage?.({ data: JSON.stringify({ type: "meta", mime: "application/octet-stream", size: 1024 }) });
              ch.onmessage?.({ data: partA.buffer.slice(0) });
              ch.onmessage?.({ data: JSON.stringify({ type: "eof", bytes: 1024 }) });
            } else if (mode === "range-ok") {
              ch.onmessage?.({ data: JSON.stringify({ type: "meta", mime: "video/mp4", size: 10_000, start: 100, end: 105 }) });
              ch.onmessage?.({ data: partB.buffer.slice(0) });
              ch.onmessage?.({ data: JSON.stringify({ type: "eof" }) });
            }
          });
        };
      },
    });
    try {
      let firstByteCalls = 0;
      const got = await link.getFile({ token: "t-blob" }, undefined, { onFirstByte: () => { firstByteCalls += 1; } });
      assert.ok(got, "mixed Blob + ArrayBuffer hp-get must succeed");
      assert.equal(firstByteCalls, 1, "onFirstByte must fire once");
      const gotBytes = new Uint8Array(await got.blob.arrayBuffer());
      assert.equal(sha256Hex(gotBytes), sha256Hex(fullExpected), "FIFO order across Blob + ArrayBuffer must be 100% intact");

      mode = "truncated-eof";
      const truncated = await link.getFile({ token: "t-trunc" });
      assert.equal(truncated, null, "truncated EOF (loaded !== eof.bytes) MUST be rejected cleanly so caller falls back to Relay");

      mode = "range-ok";
      const ranged = await link.getFile({ token: "t-range", start: 100, end: 105 });
      assert.ok(ranged, "valid byte-range transfer matching end-start+1 must succeed");
      assert.equal((await ranged.blob.arrayBuffer()).byteLength, partB.byteLength);

      assert.equal(isValidWebRtcGetFileTransfer({ loadedBytes: 0, eofDeclaredBytes: 0, metaTotalSize: 0, metaStart: null, metaEnd: null }), true);
      assert.equal(isValidWebRtcGetFileTransfer({ loadedBytes: 5, eofDeclaredBytes: 10, metaTotalSize: 10, metaStart: null, metaEnd: null }), false);
    } finally {
      restore();
    }
  });

  test("T-047.4: runBurstHealthProbe recovers from single transient cold-start ping jitter (0 false bans) while still evicting real blackholes & hairpins", async () => {
    const savedDoc = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
    try {
      // (a) Single transient mid-burst ping miss after initial liveness (ping #0 succeeds, ping #1 times out,
      //     ping #2 + tie-breaker reply in 18ms) MUST NOT trigger 33.3% loss / 60s-300s ban!
      {
        const degraded: string[] = [];
        const { link, pc, restore } = await openMockRtc({
          deviceId: "host-single-jitter",
          onDegraded: (r) => degraded.push(r),
          getRelayRttMs: () => 15,
        });
        try {
          const rpcDc = pc.channels.get("hp-rpc")!;
          let pingCount = 0;
          rpcDc.onSend = (raw) => {
            if (typeof raw !== "string") return;
            const f = JSON.parse(raw) as { type?: string; t?: number };
            if (f.type === "ping") {
              pingCount += 1;
              if (pingCount === 2) return; // Single isolated mid-burst timeout after initial liveness!
              setTimeout(() => {
                if (rpcDc.readyState === "open") {
                  rpcDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t ?? Date.now(), queueBytes: 0 }) });
                }
              }, 18);
            }
          };
          const probe = await link.runBurstHealthProbe(15, 3);
          assert.equal(probe.transportFailed, false, "single transient ping jitter followed by clean pongs MUST NOT evict/ban P2P");
          assert.equal(probe.ok, true);
          assert.equal(probe.lossRate, 0);
          assert.deepEqual(degraded, []);
        } finally {
          restore();
        }
      }

      // (b) True total blackhole with default count=3 still fast-fails after 2 consecutive misses
      {
        const degraded: string[] = [];
        const { link, restore } = await openMockRtc({ deviceId: "host-blackhole-3", onDegraded: (r) => degraded.push(r) });
        try {
          const probe = await link.runBurstHealthProbe(15, 3);
          assert.equal(probe.transportFailed, true);
          assert.equal(probe.p95Ms, null);
          assert.equal(degraded.length, 1);
        } finally {
          restore();
        }
      }

      // (c) Hairpin escalation guard: low ICE RTT (<100ms) or single spike on proven-healthy link never kills WebRTC
      assert.equal(
        evaluateWebRtcHairpinEscalation({
          verdict: { isHairpin: true, reason: "far_slower_than_relay", effectiveRttMs: 145 },
          provenHealthyTraffic: true,
          activeFileTransfers: 0,
          iceRttMs: 18,
          prevConsecutiveFarSlower: 0,
        }).shouldEvict,
        false,
      );
      const firstSpike = evaluateWebRtcHairpinEscalation({
        verdict: { isHairpin: true, reason: "far_slower_than_relay", effectiveRttMs: 180 },
        provenHealthyTraffic: true,
        activeFileTransfers: 0,
        iceRttMs: 150,
        prevConsecutiveFarSlower: 0,
      });
      assert.equal(firstSpike.shouldEvict, false);
      assert.equal(firstSpike.nextConsecutiveFarSlower, 1);
      const secondSpike = evaluateWebRtcHairpinEscalation({
        verdict: { isHairpin: true, reason: "far_slower_than_relay", effectiveRttMs: 180 },
        provenHealthyTraffic: true,
        activeFileTransfers: 0,
        iceRttMs: 150,
        prevConsecutiveFarSlower: firstSpike.nextConsecutiveFarSlower,
      });
      assert.equal(secondSpike.shouldEvict, true);
      // Structural same-public-srflx hairpin ALWAYS evicts immediately!
      assert.equal(
        evaluateWebRtcHairpinEscalation({
          verdict: { isHairpin: true, reason: "same_public_srflx_high_rtt", effectiveRttMs: 240 },
          provenHealthyTraffic: true,
          activeFileTransfers: 1,
          iceRttMs: 240,
          prevConsecutiveFarSlower: 0,
        }).shouldEvict,
        true,
      );
    } finally {
      if (savedDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = savedDoc;
    }
  });

  test("T-047.5: remoteFileFetch enforces firstByteTimeoutMs on Relay HTTP stream and emits clean fallback telemetry for large text", async () => {
    // 1. Hung Relay HTTP stream aborts cleanly on firstByteTimeoutMs and returns null (no unhandled AbortError)
    let fetchAborted = false;
    const hung = await fetchRelayHttpStreamBytes({
      url: "https://pocket.example.com/v1/portal-fs/stream/tok/hung.txt",
      expectedSize: 1024,
      maxBytes: 1024 * 1024,
      firstByteTimeoutMs: 50,
      fetchFn: ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            fetchAborted = true;
            rej(new DOMException("Aborted", "AbortError"));
          });
        })) as typeof fetch,
    });
    assert.equal(hung, null);
    assert.equal(fetchAborted, true);

    // 2. loadRemoteTextFileConcurrent: WebRTC fails -> falls back seamlessly to Relay HTTP stream with full stage telemetry
    const body = "L".repeat(300 * 1024);
    const bodyBytes = new TextEncoder().encode(body);
    const stages: Array<{ stage: string; route: string; reason?: string }> = [];
    const ticket: PortalFileTicket = {
      token: "tkt-text",
      entryPath: "large.log",
      mime: "text/plain",
      size: bodyBytes.byteLength,
      isDir: false,
      port: 7421,
      addrs: [],
      expiresAt: Date.now() + 60_000,
    };
    const res = await loadRemoteTextFileConcurrent({
      totalSize: bodyBytes.byteLength,
      hasDirectLink: true,
      callFileTicket: async () => ticket,
      fetchP2pFile: async () => null, // Simulates hp-get failure -> seamless Relay HTTP stream fallback
      requestRelayStreamUrl: async () => "https://pocket.example.com/v1/portal-fs/stream/tok/large.log",
      fetchFn: (async () =>
        new Response(bodyBytes, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8", "x-pocket-raw-size": String(bodyBytes.byteLength) },
        })) as typeof fetch,
      onStage: (stage, route, meta) => stages.push({ stage, route, reason: meta?.reason }),
      readChunk: async () => {
        throw new Error("should not hit readChunk when Relay HTTP stream succeeds");
      },
    });
    assert.equal(res.via, "relay-stream");
    assert.equal(res.text.length, body.length);
    assert.ok(stages.some((s) => s.stage === "fallback" && s.route === "webrtc" && s.reason === "webrtc_failed"));
    assert.ok(stages.some((s) => s.stage === "first_byte" && s.route === "relay-stream"));
  });
});
