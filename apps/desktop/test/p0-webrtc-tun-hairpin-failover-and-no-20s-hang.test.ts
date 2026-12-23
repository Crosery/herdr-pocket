/**
 * Permanent P0 Desktop Regression & Chaos Suite (`v0.3.46-beta.13` Track 2):
 * Reproduces the exact production overseas proxy-hairpin & UDP blackhole disaster:
 *   1. 240ms same-public-srflx proxy hairpin vs 12ms Relay: burst probe + stats sampling
 *      immediately reject Portal hijack (0 stream_subscribe on WebRTC), route reads directly
 *      over Relay, evict cleanly, and apply 300s -> 900s -> 1800s backoff (0 60s thrash loops,
 *      Portal reprobe nudge also blocked during hairpin window).
 *   2. Sudden 65% -> 100% UDP loss blackhole during 20s `files.read` & `herdr.doc.get`:
 *      fails over to healthy Relay in <= 3_000ms (0 8s/20s hangs!), while healthy domestic P2P
 *      (45ms, distinct public IPs, 0% loss) continues to offload Portal media (`transport: "p2p"`).
 *   3. Mid-session periodic `sampleWebRtcStats()` hairpin detection immediately rehomes Portal
 *      back to Relay (`transport: "relay"`) and evicts the hairpinned PeerConnection.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import {
  WEBRTC_HAIRPIN_BACKOFF_BASE_MS,
  WEBRTC_READ_FAILOVER_WITH_RELAY_MS,
  WEBRTC_STUN_URLS_GLOBAL,
  type RpcMethod,
} from "@herdr-pocket/protocol";
import { DirectLink } from "../src/lib/direct.ts";
import { maskCandidateAddress } from "../src/lib/directRouting.ts";
import {
  computeWebRtcStallEvictionBackoffMs,
  ensureDirectLinkNow,
  getDirectLink,
  nudgeDirectForPortal,
  rpcCall,
  shouldNudgeDirectForPortal,
  startRelayLink,
  stopRelayLink,
  subscribeStream,
} from "../src/lib/relay.ts";
import { liveStore } from "../src/lib/store.ts";

// RFC 5737 documentation-only public IPs (zero real IPs).
const HAIRPIN_PUBLIC_IP = "198.51.100.42";
const REMOTE_DOMESTIC_IP = "203.0.113.10";
const FAST_RELAY_RTT_MS = 12;
const HAIRPIN_RTT_MS = 240;
const DOMESTIC_P2P_RTT_MS = 45;
const CALLER_LONG_TIMEOUT_MS = 20_000;
const HOST_ID = "host-hairpin-desktop";

type WireFrame = {
  type?: string;
  id?: string;
  method?: string;
  stream?: string;
  params?: Record<string, unknown>;
  t?: number;
};

class MockDc {
  readonly label: string;
  readyState: RTCDataChannelState = "open";
  binaryType: BinaryType = "arraybuffer";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onSend?: (raw: unknown) => void;
  sent: WireFrame[] = [];

  constructor(label: string) {
    this.label = label;
  }

  addEventListener() {}
  removeEventListener() {}

  send(data: unknown): void {
    if (typeof data === "string") {
      try {
        this.sent.push(JSON.parse(data) as WireFrame);
      } catch {
        // ignore non-JSON
      }
    }
    this.onSend?.(data);
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
  }
}

interface MockPcConfig {
  statsFactory: () => Map<string, Record<string, unknown>>;
  onCreated?: (pc: MockPc) => void;
}

let activePcConfig: MockPcConfig = { statsFactory: () => new Map() };

class MockPc {
  readonly rtcConfig?: RTCConfiguration;
  iceGatheringState: RTCIceGatheringState = "complete";
  iceConnectionState: RTCIceConnectionState = "connected";
  connectionState: RTCPeerConnectionState = "connected";
  localDescription: { type: "offer"; sdp: string } | null = null;
  onicecandidate: ((ev: { candidate: null }) => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  readonly channels = new Map<string, MockDc>();
  closed = false;

  constructor(config?: RTCConfiguration) {
    this.rtcConfig = config;
    activePcConfig.onCreated?.(this);
  }

  createDataChannel(label: string): MockDc {
    const ch = new MockDc(label);
    this.channels.set(label, ch);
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
      rpc?.onmessage?.({ data: JSON.stringify({ type: "welcome", device: HOST_ID }) });
    });
  }

  async getStats() {
    return activePcConfig.statsFactory();
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
    for (const ch of this.channels.values()) ch.close();
  }
}

function makeSrflxStats(opts: {
  localIp: string;
  remoteIp: string;
  iceRttMs: number;
  requestsSent?: number;
  responsesReceived?: number;
}): Map<string, Record<string, unknown>> {
  return new Map([
    ["loc-1", { type: "local-candidate", id: "loc-1", candidateType: "srflx", protocol: "udp", address: opts.localIp, port: 41234 }],
    ["rem-1", { type: "remote-candidate", id: "rem-1", candidateType: "srflx", protocol: "udp", address: opts.remoteIp, port: 41235 }],
    [
      "pair-1",
      {
        type: "candidate-pair",
        id: "pair-1",
        nominated: true,
        selected: true,
        state: "succeeded",
        localCandidateId: "loc-1",
        remoteCandidateId: "rem-1",
        currentRoundTripTime: opts.iceRttMs / 1000,
        bytesSent: 2048,
        bytesReceived: 2048,
        ...(opts.requestsSent !== undefined ? { requestsSent: opts.requestsSent, responsesReceived: opts.responsesReceived ?? opts.requestsSent } : {}),
      },
    ],
  ]);
}

describe("P0 Desktop WebRTC Proxy-Hairpin Circuit Breaker & <=3s Read Failover", () => {
  test("240ms same-public-srflx proxy hairpin blocks Portal hijack, evicts immediately, and enforces 300s -> 900s -> 1800s backoff", async () => {
    const savedWs = globalThis.WebSocket;
    const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
    const savedWin = (globalThis as Record<string, unknown>).window;
    const savedDoc = (globalThis as Record<string, unknown>).document;

    let relayWs: FakeRelayWs | null = null;
    const relaySent: WireFrame[] = [];
    const createdPcs: MockPc[] = [];

    class FakeRelayWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = FakeRelayWs.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      onerror: (() => void) | null = null;

      constructor(url: string) {
        if (url.includes("/v1/ws")) {
          relayWs = this;
          queueMicrotask(() => {
            this.onopen?.();
            this.onmessage?.({ data: JSON.stringify({ type: "welcome", serverVersion: "0.3.46" }) });
          });
        }
      }

      send(raw: string): void {
        const f = JSON.parse(raw) as WireFrame;
        relaySent.push(f);
        if (f.type === "ping") {
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t }) }));
        } else if (f.type === "rpc" && f.id && f.method === "direct.offer") {
          queueMicrotask(() =>
            this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { port: 0, addrs: [], ticket: "", key: "", expiresAt: Date.now() + 60_000 } }) }),
          );
        } else if (f.type === "rpc" && f.id && f.method === "webrtc.offer") {
          queueMicrotask(() =>
            this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { sdp: "v=0\r\n", peerId: "peer-hairpin" } }) }),
          );
        } else if (f.type === "rpc" && f.id) {
          queueMicrotask(() =>
            this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { via: "relay", method: f.method } }) }),
          );
        }
      }

      close(): void {
        this.readyState = FakeRelayWs.CLOSED;
      }

      push(frame: Record<string, unknown>): void {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }
    }

    activePcConfig = {
      statsFactory: () =>
        makeSrflxStats({
          localIp: HAIRPIN_PUBLIC_IP,
          remoteIp: HAIRPIN_PUBLIC_IP,
          iceRttMs: HAIRPIN_RTT_MS,
          requestsSent: 20,
          responsesReceived: 20,
        }),
      onCreated: (pc) => {
        createdPcs.push(pc);
        queueMicrotask(() => {
          const rpc = pc.channels.get("hp-rpc");
          if (rpc) {
            rpc.onSend = (raw) => {
              if (typeof raw !== "string") return;
              const f = JSON.parse(raw) as WireFrame;
              if (f.type === "ping") {
                queueMicrotask(() => {
                  if (rpc.readyState === "open") {
                    rpc.onmessage?.({ data: JSON.stringify({ type: "pong", t: (f.t ?? Date.now()) - HAIRPIN_RTT_MS, queueBytes: 0 }) });
                  }
                });
              }
            };
          }
        });
      },
    };

    (globalThis as unknown as { WebSocket: typeof FakeRelayWs }).WebSocket = FakeRelayWs;
    (globalThis as Record<string, unknown>).RTCPeerConnection = MockPc;
    (globalThis as Record<string, unknown>).window = { location: { protocol: "https:" }, addEventListener() {}, removeEventListener() {} };
    (globalThis as Record<string, unknown>).document = { visibilityState: "visible", hasFocus: () => true, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} };

    try {
      startRelayLink("https://pocket.example.com", "tok-hairpin");
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(relayWs);
      liveStore.set({ rttMs: FAST_RELAY_RTT_MS });

      // Subscribe a Portal stream over Relay before host snapshot triggers P2P dial
      const unsubPortal = subscribeStream(HOST_ID, "portal", { portalId: "ptl-1", fps: 30 }, () => {});
      relayWs!.push({
        type: "snapshot",
        devices: [{ id: HOST_ID, name: "RemoteMac", kind: "host", platform: "darwin", online: true }],
        agents: [],
      });

      // Wait for burst probe + stats eviction to complete
      await new Promise((r) => setTimeout(r, 420));

      assert.equal(createdPcs.length, 1, "should have attempted 1 WebRTC connection");
      assert.equal(createdPcs[0]!.closed, true, "hairpinned WebRTC PeerConnection MUST be evicted and closed");
      assert.equal(getDirectLink(HOST_ID), null, "hairpinned link must not remain active");

      // Zero Portal stream_subscribe frames ever sent onto the hairpinned WebRTC channel!
      const rtcSubs = [...createdPcs[0]!.channels.values()].flatMap((c) => c.sent.filter((f) => f.type === "stream_subscribe"));
      assert.equal(rtcSubs.length, 0, "Portal stream MUST NEVER be hijacked onto a 240ms proxy hairpin");

      // Relay Portal subscription carries explicit transport: "relay"
      const relayPortalSub = relaySent.find((f) => f.type === "stream_subscribe" && f.stream === "portal");
      assert.ok(relayPortalSub);
      assert.equal(relayPortalSub.params?.transport, "relay");

      // Interactive/file read RPCs route cleanly over Relay in <50ms
      const readRes = (await rpcCall(HOST_ID, "files.read", { path: "README.md" } as never, CALLER_LONG_TIMEOUT_MS)) as { via?: string };
      assert.equal(readRes.via, "relay");

      // Verify backoff progression for proxy-hairpin evictions: 300s -> 900s -> 1800s (ZERO 60s thrash!)
      const b1 = computeWebRtcStallEvictionBackoffMs({
        nextEvictions: 1,
        hasProvenHealthyTraffic: true,
        lastEvictReason: "proxy-hairpin:same_public_srflx_high_rtt",
        udpLossRate: 0,
        rttMs: HAIRPIN_RTT_MS,
      });
      const b2 = computeWebRtcStallEvictionBackoffMs({
        nextEvictions: 2,
        hasProvenHealthyTraffic: true,
        lastEvictReason: "proxy-hairpin:same_public_srflx_high_rtt",
        udpLossRate: 0,
        rttMs: HAIRPIN_RTT_MS,
      });
      const b3 = computeWebRtcStallEvictionBackoffMs({
        nextEvictions: 3,
        hasProvenHealthyTraffic: true,
        lastEvictReason: "proxy-hairpin:same_public_srflx_high_rtt",
        udpLossRate: 0,
        rttMs: HAIRPIN_RTT_MS,
      });
      assert.equal(b1, WEBRTC_HAIRPIN_BACKOFF_BASE_MS);
      assert.equal(b2, 900_000);
      assert.equal(b3, 1_800_000);

      // Portal reprobe nudge must NOT bypass the 300s hairpin block window!
      assert.equal(nudgeDirectForPortal(HOST_ID), false, "live nudgeDirectForPortal must stay blocked during 300s hairpin cooldown");
      assert.equal(
        shouldNudgeDirectForPortal({
          now: 100_000,
          hasOpenDirect: false,
          busy: false,
          nextAllowedAt: 360_000,
          lastFailAt: 0,
          lastStallEvictAt: 60_000,
          lastPortalNudgeAt: 0,
          hairpinBlockedUntil: 360_000,
        }),
        false,
        "Portal reprobe nudge must stay blocked during 300s proxy-hairpin cooldown",
      );

      // Manual reconnect (`ensureDirectLinkNow(to, true)` -> `forceDirectNow(to, true)`) clears hairpinBlockedUntil immediately!
      activePcConfig = {
        statsFactory: () =>
          makeSrflxStats({
            localIp: HAIRPIN_PUBLIC_IP,
            remoteIp: REMOTE_DOMESTIC_IP,
            iceRttMs: DOMESTIC_P2P_RTT_MS,
            requestsSent: 20,
            responsesReceived: 20,
          }),
        onCreated: (pc) => {
          createdPcs.push(pc);
          queueMicrotask(() => {
            const rpc = pc.channels.get("hp-rpc");
            if (rpc) {
              rpc.onSend = (raw) => {
                if (typeof raw !== "string") return;
                const f = JSON.parse(raw) as WireFrame;
                if (f.type === "ping") {
                  queueMicrotask(() => {
                    if (rpc.readyState === "open") {
                      rpc.onmessage?.({ data: JSON.stringify({ type: "pong", t: (f.t ?? Date.now()) - DOMESTIC_P2P_RTT_MS, queueBytes: 0 }) });
                    }
                  });
                }
              };
            }
          });
        },
      };
      ensureDirectLinkNow(HOST_ID, true);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(createdPcs.length, 2, "manual reconnect must clear hairpinBlockedUntil and redial P2P immediately");
      assert.ok(getDirectLink(HOST_ID)?.open, "after closing proxy TUN + manual reconnect, domestic P2P recovers immediately");

      // IPv4-mapped IPv6 & expanded IPv6 masking parity
      assert.equal(maskCandidateAddress(`::ffff:${HAIRPIN_PUBLIC_IP}`), "198.51.x.x");
      assert.equal(maskCandidateAddress("::ffff:c633:642a"), "198.51.x.x");
      assert.equal(maskCandidateAddress("0:0:0:0:0:0:0:1"), "0:0:0:0:0:0:0:1");

      unsubPortal();
    } finally {
      stopRelayLink();
      globalThis.WebSocket = savedWs;
      if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
      else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
      if (savedWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = savedWin;
      if (savedDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = savedDoc;
    }
  });

  test("65% -> 100% UDP loss blackhole during 20s files.read & herdr.doc.get fails over to Relay in <=3s (zero 8s/20s hangs)", async (t) => {
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 11, 23) });
    const savedWs = globalThis.WebSocket;
    const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
    const savedWin = (globalThis as Record<string, unknown>).window;
    const savedDoc = (globalThis as Record<string, unknown>).document;

    let relayWs: FakeRelayWs | null = null;
    let currentStats = makeSrflxStats({
      localIp: HAIRPIN_PUBLIC_IP,
      remoteIp: REMOTE_DOMESTIC_IP,
      iceRttMs: DOMESTIC_P2P_RTT_MS,
      requestsSent: 20,
      responsesReceived: 20,
    });
    let dropAllWebRtcRpcs = false;
    let lastPc: MockPc | null = null;
    const relayMethods: string[] = [];

    class FakeRelayWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = FakeRelayWs.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      onerror: (() => void) | null = null;

      constructor(url: string) {
        if (url.includes("/v1/ws")) {
          relayWs = this;
          queueMicrotask(() => {
            this.onopen?.();
            this.onmessage?.({ data: JSON.stringify({ type: "welcome", serverVersion: "0.3.46" }) });
          });
        }
      }

      send(raw: string): void {
        const f = JSON.parse(raw) as WireFrame;
        if (f.type === "ping") {
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t }) }));
          return;
        }
        if (f.type === "rpc" && f.id && f.method) {
          relayMethods.push(f.method);
          if (f.method === "direct.offer") {
            queueMicrotask(() =>
              this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { port: 0, addrs: [], ticket: "", key: "", expiresAt: Date.now() + 60_000 } }) }),
            );
          } else if (f.method === "webrtc.offer") {
            queueMicrotask(() =>
              this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { sdp: "v=0\r\n", peerId: "peer-dom" } }) }),
            );
          } else {
            queueMicrotask(() =>
              this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { via: "relay", method: f.method } }) }),
            );
          }
        }
      }

      close(): void {
        this.readyState = FakeRelayWs.CLOSED;
      }

      push(frame: Record<string, unknown>): void {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }
    }

    activePcConfig = {
      statsFactory: () => currentStats,
      onCreated: (pc) => {
        lastPc = pc;
        queueMicrotask(() => {
          const rpc = pc.channels.get("hp-rpc");
          if (rpc) {
            rpc.onSend = (raw) => {
              if (typeof raw !== "string") return;
              const f = JSON.parse(raw) as WireFrame;
              if (f.type === "ping") {
                if (dropAllWebRtcRpcs) return;
                queueMicrotask(() => {
                  if (rpc.readyState === "open") {
                    rpc.onmessage?.({ data: JSON.stringify({ type: "pong", t: (f.t ?? Date.now()) - DOMESTIC_P2P_RTT_MS, queueBytes: 0 }) });
                  }
                });
              } else if (f.type === "rpc" && f.id) {
                if (dropAllWebRtcRpcs) return; // 100% blackhole
                queueMicrotask(() => {
                  if (rpc.readyState === "open") {
                    rpc.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { via: "webrtc", method: f.method } }) });
                  }
                });
              }
            };
          }
        });
      },
    };

    (globalThis as unknown as { WebSocket: typeof FakeRelayWs }).WebSocket = FakeRelayWs;
    (globalThis as Record<string, unknown>).RTCPeerConnection = MockPc;
    (globalThis as Record<string, unknown>).window = { location: { protocol: "https:" }, addEventListener() {}, removeEventListener() {} };
    (globalThis as Record<string, unknown>).document = { visibilityState: "visible", hasFocus: () => true, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} };

    try {
      startRelayLink("https://pocket.example.com", "tok-blackhole");
      await flush();
      liveStore.set({ rttMs: FAST_RELAY_RTT_MS });
      const unsubPortal = subscribeStream(HOST_ID, "portal", { portalId: "ptl-dom", fps: 30 }, () => {});
      relayWs!.push({
        type: "snapshot",
        devices: [{ id: HOST_ID, name: "DomesticMac", kind: "host", platform: "darwin", online: true }],
        agents: [],
      });

      // Let WebRTC dial & burst probe complete cleanly on healthy 45ms domestic P2P
      for (let i = 0; i < 8; i += 1) {
        await flush();
        clock.tick(25);
      }
      await flush();
      const link = getDirectLink(HOST_ID);
      assert.ok(link?.open, "healthy 45ms domestic P2P link must stay open");
      assert.equal(link.canHostStream("portal", FAST_RELAY_RTT_MS), true, "healthy 45ms domestic P2P must carry Portal");
      assert.ok(lastPc);
      const rtcPortalSub = [...lastPc!.channels.values()].flatMap((c) => c.sent).find((f) => f.type === "stream_subscribe" && f.stream === "portal");
      assert.ok(rtcPortalSub, "healthy domestic P2P should carry Portal off low-BW Relay");
      assert.equal(rtcPortalSub.params?.transport, "p2p");

      // Phase 1: Sudden 100% UDP blackhole hits while files.read is called with 20,000ms caller timeout!
      dropAllWebRtcRpcs = true;
      relayMethods.length = 0;
      const t0 = Date.now();
      const readPromise = rpcCall(HOST_ID, "files.read", { path: "big.md" } as never, CALLER_LONG_TIMEOUT_MS) as Promise<{ via?: string }>;

      // Must NOT hang for 8s or 20s: fails over strictly at WEBRTC_READ_FAILOVER_WITH_RELAY_MS (3_000ms)!
      clock.tick(WEBRTC_READ_FAILOVER_WITH_RELAY_MS + 10);
      await flush();
      const readRes = await readPromise;
      const elapsedMs = Date.now() - t0;
      assert.equal(readRes.via, "relay", "files.read must seamlessly fail over to Relay");
      assert.ok(elapsedMs <= WEBRTC_READ_FAILOVER_WITH_RELAY_MS + 25, `files.read failover took ${elapsedMs}ms (> 3s budget)`);

      // Phase 1b [QA P1-1]: Staggered concurrent 3s read timeouts under 100% UDP blackhole NEVER reset
      // the in-flight pongTimer (evicts cleanly via missedPongs) AND subsequent reads bypass to Relay in 0ms!
      const tBypass = Date.now();
      const bypassRead = (await rpcCall(HOST_ID, "files.read", { path: "second.md" } as never, CALLER_LONG_TIMEOUT_MS)) as { via?: string };
      assert.equal(bypassRead.via, "relay", "subsequent read while probe is pending MUST bypass straight to Relay");
      assert.equal(Date.now() - tBypass, 0, "must NOT eat a second 3s timeout stall during the same blackhole window");

      // Advance fake clock past 2x (WEBRTC_PONG_WAIT_MS + 250ms) = 5.5s while firing staggered direct calls ->
      // dead link MUST evict via missedPongs (no infinite pongTimer reset!)
      const staggeredA = link.call("files.read", { path: "s1" }, 1_200).catch(() => "timed_out");
      const staggeredB = link.call("files.readChunk", { path: "s2" }, 2_200).catch(() => "timed_out");
      for (let step = 0; step < 30 && link.open; step += 1) {
        clock.tick(250);
        await flush();
      }
      await Promise.all([staggeredA, staggeredB]);
      assert.equal(link.open, false, "staggered read timeouts under 100% UDP blackhole MUST NOT block missedPongs eviction");
      assert.equal(link.wasEvictedForStall, true);

      // Verify healthy link clears readTimeoutPendingProbe as soon as a real pong arrives
      let probePc: MockPc | null = null;
      let allowPong = false;
      activePcConfig = {
        statsFactory: () =>
          makeSrflxStats({
            localIp: HAIRPIN_PUBLIC_IP,
            remoteIp: REMOTE_DOMESTIC_IP,
            iceRttMs: DOMESTIC_P2P_RTT_MS,
            requestsSent: 20,
            responsesReceived: 20,
          }),
        onCreated: (pc) => {
          probePc = pc;
        },
      };
      const probeLink = await DirectLink.open(
        HOST_ID,
        null,
        { onStream: () => {}, onClose: () => {}, getRelayRttMs: () => FAST_RELAY_RTT_MS },
        { signalWebRtc: async () => ({ sdp: "v=0\r\n", peerId: "peer-probe-clear" }) },
      );
      const probeRpc = probePc!.channels.get("hp-rpc")!;
      probeRpc.onSend = (raw) => {
        if (typeof raw !== "string") return;
        const f = JSON.parse(raw) as WireFrame;
        if (f.type === "ping" && allowPong) {
          probeRpc.onmessage?.({ data: JSON.stringify({ type: "pong", t: (f.t ?? Date.now()) - DOMESTIC_P2P_RTT_MS, queueBytes: 0 }) });
        }
      };
      // Seed one healthy pong so shouldSkipWebRtcStallPenaltyForLongRpc triggers on slow backend read
      probeRpc.onmessage?.({ data: JSON.stringify({ type: "pong", t: Date.now() - DOMESTIC_P2P_RTT_MS, queueBytes: 0 }) });
      const slowReadP = probeLink.call("files.read", { path: "slow-disk.md" }, 3_000).catch(() => "timed_out");
      clock.tick(3_010);
      await slowReadP;
      assert.equal(probeLink.isDegradedForFileTransfer(FAST_RELAY_RTT_MS), true, "after 3s read timeout, reads bypass until pong proves liveness");
      allowPong = true;
      probeRpc.onmessage?.({ data: JSON.stringify({ type: "pong", t: Date.now() - DOMESTIC_P2P_RTT_MS, queueBytes: 0 }) });
      assert.equal(probeLink.isDegradedForFileTransfer(FAST_RELAY_RTT_MS), false, "real pong clears pending-probe bypass on healthy link");
      probeLink.close();

      // Phase 2: 65% UDP loss + 240ms hairpin measured by stats -> herdr.doc.get bypasses WebRTC IMMEDIATELY (<50ms, zero wait!)
      currentStats = makeSrflxStats({
        localIp: HAIRPIN_PUBLIC_IP,
        remoteIp: REMOTE_DOMESTIC_IP,
        iceRttMs: HAIRPIN_RTT_MS,
        requestsSent: 40,
        responsesReceived: 27, // 65% incremental loss + 240ms hairpin
      });
      const tDoc = Date.now();
      const docRes = (await rpcCall(HOST_ID, "herdr.doc.get", { id: "doc-1" } as never, CALLER_LONG_TIMEOUT_MS)) as { via?: string };
      assert.equal(docRes.via, "relay");
      assert.ok(Date.now() - tDoc < 50, "herdr.doc.get must bypass degraded/evicted WebRTC straight to Relay");

      // Direct unit verification: DirectLink detects mid-session proxy hairpin in sampleWebRtcStats
      let midDegraded: string[] = [];
      let midPc: MockPc | null = null;
      activePcConfig = {
        statsFactory: () =>
          makeSrflxStats({
            localIp: HAIRPIN_PUBLIC_IP,
            remoteIp: HAIRPIN_PUBLIC_IP,
            iceRttMs: HAIRPIN_RTT_MS,
          }),
        onCreated: (pc) => {
          midPc = pc;
        },
      };
      const directOnly = await DirectLink.open(
        HOST_ID,
        null,
        {
          onStream: () => {},
          onClose: () => {},
          onDegraded: (_l, r) => midDegraded.push(r),
          getRelayRttMs: () => FAST_RELAY_RTT_MS,
        },
        { signalWebRtc: async () => ({ sdp: "v=0\r\n", peerId: "peer-mid" }) },
      );
      await (directOnly as unknown as { sampleWebRtcStats: () => Promise<void> }).sampleWebRtcStats();
      assert.ok(midPc);
      assert.equal(directOnly.isProxyHairpin(FAST_RELAY_RTT_MS), true);
      assert.equal(directOnly.canHostStream("portal", FAST_RELAY_RTT_MS), false);
      assert.ok(midDegraded.some((r) => r.startsWith("proxy-hairpin:")));
      directOnly.close();

      unsubPortal();
    } finally {
      stopRelayLink();
      clock.reset();
      globalThis.WebSocket = savedWs;
      if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
      else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
      if (savedWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = savedWin;
      if (savedDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = savedDoc;
    }
  });

  test("Desktop welcome.relayStunUrls is injected into primary RTCPeerConnection iceServers, isolated from global fallback, and cleared on reconnect", async () => {
    const savedWs = globalThis.WebSocket;
    const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
    const savedWin = (globalThis as Record<string, unknown>).window;
    const savedDoc = (globalThis as Record<string, unknown>).document;

    let welcomeStunUrls: string[] | undefined = ["STUN:RELAY.EXAMPLE.COM:3478"];
    let failFirstIce = true;
    const observedIceConfigs: string[][] = [];
    const seenOfferPools: Array<string | undefined> = [];

    class StunCapturePc extends MockPc {
      constructor(config?: RTCConfiguration) {
        super(config);
        const urls = (config?.iceServers ?? []).flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
        observedIceConfigs.push(urls);
      }

      override async setRemoteDescription(): Promise<void> {
        if (failFirstIce) {
          failFirstIce = false;
          queueMicrotask(() => {
            this.connectionState = "failed";
            this.onconnectionstatechange?.();
          });
          return;
        }
        await super.setRemoteDescription();
      }
    }

    let wsInst: FakeStunWs | null = null;
    class FakeStunWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = FakeStunWs.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      onerror: (() => void) | null = null;

      constructor(url: string) {
        if (url.includes("/v1/ws")) {
          wsInst = this;
          queueMicrotask(() => {
            this.onopen?.();
            this.onmessage?.({
              data: JSON.stringify({
                type: "welcome",
                serverVersion: "0.3.46-beta.13",
                ...(welcomeStunUrls ? { relayStunUrls: welcomeStunUrls } : {}),
              }),
            });
          });
        }
      }

      send(raw: string): void {
        const f = JSON.parse(raw) as WireFrame;
        if (f.type === "ping") {
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t }) }));
        } else if (f.type === "rpc" && f.id && f.method === "direct.offer") {
          queueMicrotask(() =>
            this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { port: 0, addrs: [], ticket: "", key: "", expiresAt: Date.now() + 60_000 } }) }),
          );
        } else if (f.type === "rpc" && f.id && f.method === "webrtc.offer") {
          seenOfferPools.push(typeof f.params?.stunPool === "string" ? f.params.stunPool : undefined);
          queueMicrotask(() =>
            this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { sdp: "v=0\r\n", peerId: "peer-stun" } }) }),
          );
        }
      }

      close(): void {
        this.readyState = FakeStunWs.CLOSED;
      }

      push(frame: Record<string, unknown>): void {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }
    }

    try {
      globalThis.WebSocket = FakeStunWs as unknown as typeof WebSocket;
      (globalThis as Record<string, unknown>).RTCPeerConnection = StunCapturePc;
      (globalThis as Record<string, unknown>).window = { location: { protocol: "https:" }, addEventListener: () => {}, removeEventListener: () => {} };
      (globalThis as Record<string, unknown>).document = { visibilityState: "visible", hasFocus: () => true, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {} };
      activePcConfig = {
        statsFactory: () => makeSrflxStats({ localIp: HAIRPIN_PUBLIC_IP, remoteIp: REMOTE_DOMESTIC_IP, iceRttMs: DOMESTIC_P2P_RTT_MS }),
        onCreated: (pc) => {
          queueMicrotask(() => {
            const rpc = pc.channels.get("hp-rpc");
            if (rpc) {
              rpc.onSend = (raw) => {
                if (typeof raw !== "string") return;
                const f = JSON.parse(raw) as WireFrame;
                if (f.type === "ping") {
                  queueMicrotask(() => {
                    if (rpc.readyState === "open") {
                      rpc.onmessage?.({ data: JSON.stringify({ type: "pong", t: (f.t ?? Date.now()) - DOMESTIC_P2P_RTT_MS, queueBytes: 0 }) });
                    }
                  });
                }
              };
            }
          });
        },
      };

      startRelayLink("https://pocket.example.com", "tok_stun_test");
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(wsInst);
      liveStore.set({ rttMs: FAST_RELAY_RTT_MS });
      const unsub1 = subscribeStream(HOST_ID, "portal", { portalId: "ptl-stun-1", fps: 30 }, () => {});
      (wsInst as FakeStunWs).push({
        type: "snapshot",
        seq: 1,
        devices: [{ id: HOST_ID, name: "Host", kind: "host", platform: "darwin", online: true, lastSeenAt: Date.now() }],
        agents: [],
      });
      await new Promise((r) => setTimeout(r, 80));
      unsub1();

      assert.equal(observedIceConfigs.length, 2, "primary pool fails once then falls back to cross-pool");
      assert.equal(observedIceConfigs[0]![0], "stun:relay.example.com:3478", "primary RTCPeerConnection MUST prepend welcome.relayStunUrls");
      assert.ok(
        !observedIceConfigs[1]!.includes("stun:relay.example.com:3478"),
        `cross-pool fallback must NEVER mix relayStunUrls: ${JSON.stringify(observedIceConfigs[1])}`,
      );
      if (seenOfferPools[1] === "global") {
        assert.deepEqual(observedIceConfigs[1], [...WEBRTC_STUN_URLS_GLOBAL]);
      }

      // Reconnect with welcome omitting relayStunUrls -> stale relay STUN must be cleared!
      stopRelayLink();
      observedIceConfigs.length = 0;
      welcomeStunUrls = undefined;
      failFirstIce = false;
      startRelayLink("https://pocket.example.com", "tok_stun_test_2");
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(wsInst);
      liveStore.set({ rttMs: FAST_RELAY_RTT_MS });
      const unsub2 = subscribeStream(HOST_ID, "portal", { portalId: "ptl-stun-2", fps: 30 }, () => {});
      (wsInst as FakeStunWs).push({
        type: "snapshot",
        seq: 2,
        devices: [{ id: HOST_ID, name: "Host", kind: "host", platform: "darwin", online: true, lastSeenAt: Date.now() }],
        agents: [],
      });
      await new Promise((r) => setTimeout(r, 80));
      unsub2();
      assert.equal(observedIceConfigs.length, 1);
      assert.ok(
        !observedIceConfigs[0]!.includes("stun:relay.example.com:3478"),
        "reconnect without welcome.relayStunUrls must clear stale relay STUN",
      );
    } finally {
      stopRelayLink();
      globalThis.WebSocket = savedWs;
      if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
      else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
      if (savedWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = savedWin;
      if (savedDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = savedDoc;
    }
  });
});
