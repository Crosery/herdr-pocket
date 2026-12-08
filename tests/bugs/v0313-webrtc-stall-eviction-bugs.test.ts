/**
 * Regression & adversarial simulation suite for v0.3.13 Online P1:
 * WebRTC P2P Stall Eviction Storm (Desktop client side — `direct.ts` & `relay.ts`):
 *   1. `dialWebRtcOnce` never blindly confirms `hp-fast`/`hp-bulk` from `welcome.channels`;
 *      only real `ping -> pong` traffic on the aux channel confirms it, and timeout/error demotes it back to `hp-rpc`.
 *   2. `runBurstHealthProbe` uses centralized named constants and cleanly separates transport failures
 *      (timeout / packet loss -> sets `burstProbeTimedOut = true`, `transportFailed: true`) from
 *      healthy-but-slower-than-LAN-relay paths (0% loss -> `transportFailed: false`, zero false degraded alerts).
 *   3. `SocketClient` honors `webrtcStallBackoffMs` on routine online `device` frames (`wasOffline`),
 *      immediately evicts broken links when `verifyWebRtcBeforeRehome` sees `probe.transportFailed`,
 *      and routes ALL RPCs (interactive + bulk) over Relay whenever `webRtcDegraded && relayReady`.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const HOOK_KEY = "__hpV0313WebRtcStallEvictionHooks";

function ensureResolveHooks(): void {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;
  const protoUrl = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (specifier === "react") {
        return { url: "herdr-v0313-stub:react", shortCircuit: true };
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "herdr-v0313-stub:react") {
        return {
          format: "module",
          shortCircuit: true,
          source: [
            "export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }",
            "export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; }",
            "export function useEffect() {}",
            "export function useRef(init) { return { current: init }; }",
            "export function useCallback(fn) { return fn; }",
            "export function useMemo(fn) { return fn(); }",
            "export default { useSyncExternalStore, useState, useEffect, useRef, useCallback, useMemo };",
          ].join("\n"),
        };
      }
      return nextLoad(url, context);
    },
  });
}

ensureResolveHooks();

const directMod = await import("../../apps/desktop/src/lib/direct.ts");
const relayMod = await import("../../apps/desktop/src/lib/relay.ts");
const storeMod = await import("../../apps/desktop/src/lib/store.ts");

const {
  DirectError,
  DirectLink,
  WEBRTC_BULK_CHANNEL,
  WEBRTC_BURST_PROBE_DEFAULT_BUDGET_MS,
  WEBRTC_BURST_PROBE_DEFAULT_COUNT,
  WEBRTC_BURST_PROBE_MAX_LOSS,
  WEBRTC_BURST_PROBE_MIN_BUDGET_MS,
  WEBRTC_BURST_PROBE_PERCENTILE,
  WEBRTC_BURST_PROBE_RELAY_MULTIPLIER,
  WEBRTC_FAST_CHANNEL,
} = directMod;

const {
  WEBRTC_STALL_BACKOFF_STEPS_MS,
  getDirectLink,
  isDirectConnected,
  rpcCall,
  startRelayLink,
  stopRelayLink,
  webrtcStallBackoffMs,
} = relayMod;

const { liveStore } = storeMod;

class MockRTCDataChannel {
  label: string;
  readyState: RTCDataChannelState = "open";
  bufferedAmount = 0;
  binaryType: BinaryType = "arraybuffer";
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<string | ArrayBuffer> = [];
  throwOnSend = false;
  onSend?: (payload: string | ArrayBuffer) => void;

  constructor(label: string) {
    this.label = label;
  }

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== "open") throw new Error("channel not open");
    if (this.throwOnSend) throw new Error("simulated sctp send error");
    this.sent.push(data);
    this.onSend?.(data);
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
  }
}

interface MockPcConfig {
  deviceId: string;
  welcomeChannels?: string[];
  statsMap?: () => Map<string, Record<string, unknown>>;
  onCreated?: (pc: MockRTCPeerConnection) => void;
}

class MockRTCPeerConnection {
  static activeConfig: MockPcConfig = { deviceId: "host-remote" };

  connectionState: RTCPeerConnectionState = "connected";
  iceConnectionState: RTCIceConnectionState = "connected";
  iceGatheringState: RTCIceGatheringState = "complete";
  localDescription: RTCSessionDescriptionInit | null = {
    type: "offer",
    sdp: "v=0\r\na=candidate:1 1 udp 1 198.51.100.1 5000 typ srflx\r\n",
  };
  onicecandidate: ((ev: { candidate: null }) => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  channels = new Map<string, MockRTCDataChannel>();
  readonly cfg: MockPcConfig;

  constructor() {
    this.cfg = { ...MockRTCPeerConnection.activeConfig };
    this.cfg.onCreated?.(this);
  }

  createDataChannel(label: string): MockRTCDataChannel {
    const ch = new MockRTCDataChannel(label);
    this.channels.set(label, ch);
    return ch;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return this.localDescription!;
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
    queueMicrotask(() => {
      this.onicecandidate?.({ candidate: null });
    });
  }

  async setRemoteDescription(_desc: RTCSessionDescriptionInit): Promise<void> {
    queueMicrotask(() => {
      for (const ch of this.channels.values()) {
        ch.readyState = "open";
        ch.onopen?.();
      }
      const rpc = this.channels.get("hp-rpc");
      rpc?.onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          device: this.cfg.deviceId,
          channels: this.cfg.welcomeChannels ?? ["hp-rpc", WEBRTC_FAST_CHANNEL, WEBRTC_BULK_CHANNEL],
        }),
      });
    });
  }

  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    return this.cfg.statsMap ? this.cfg.statsMap() : new Map();
  }

  close(): void {
    this.connectionState = "closed";
    this.iceConnectionState = "closed";
    for (const ch of this.channels.values()) {
      ch.readyState = "closed";
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("v0.3.13 P1: WebRTC P2P aux-channel probing, burst probe classification & stall eviction backoff", () => {
  test("exports named burst-probe & stall-backoff constants with realistic LAN-relay budget", () => {
    assert.equal(WEBRTC_BURST_PROBE_DEFAULT_COUNT, 3);
    assert.equal(WEBRTC_BURST_PROBE_MIN_BUDGET_MS, 45);
    assert.equal(WEBRTC_BURST_PROBE_RELAY_MULTIPLIER, 1.15);
    assert.equal(WEBRTC_BURST_PROBE_DEFAULT_BUDGET_MS, 250);
    assert.equal(WEBRTC_BURST_PROBE_MAX_LOSS, 0.01);
    assert.equal(WEBRTC_BURST_PROBE_PERCENTILE, 0.95);
    assert.deepEqual([...WEBRTC_STALL_BACKOFF_STEPS_MS], [60_000, 300_000, 900_000, 1_800_000]);
    assert.equal(webrtcStallBackoffMs(1), 60_000);
    assert.equal(webrtcStallBackoffMs(2), 300_000);
    assert.equal(webrtcStallBackoffMs(3), 900_000);
    assert.equal(webrtcStallBackoffMs(4), 1_800_000);
    assert.equal(webrtcStallBackoffMs(10), 1_800_000);
  });

  test("dialWebRtcOnce never blindly trusts welcome.channels; hp-rpc carries traffic until real pong confirms aux channels, and timeout/error demotes back to hp-rpc", async () => {
    const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
    let pc: MockRTCPeerConnection | null = null;
    MockRTCPeerConnection.activeConfig = {
      deviceId: "host-aux",
      welcomeChannels: ["hp-rpc", WEBRTC_FAST_CHANNEL, WEBRTC_BULK_CHANNEL],
      onCreated: (inst) => {
        pc = inst;
      },
    };
    (globalThis as Record<string, unknown>).RTCPeerConnection = MockRTCPeerConnection;

    let link: InstanceType<typeof DirectLink> | null = null;
    try {
      link = await DirectLink.open(
        "host-aux",
        null,
        { onStream: () => {}, onClose: () => {} },
        { signalWebRtc: async () => ({ sdp: "v=0\r\n", peerId: "peer-aux" }) },
      );
      assert.ok(pc);
      const rpcDc = pc!.channels.get("hp-rpc")!;
      const fastDc = pc!.channels.get(WEBRTC_FAST_CHANNEL)!;
      const bulkDc = pc!.channels.get(WEBRTC_BULK_CHANNEL)!;

      // 1) attachAuxChannel must probe hp-fast and hp-bulk with ping, NOT blindly route RPCs there before pong!
      assert.ok(
        fastDc.sent.some((m) => typeof m === "string" && JSON.parse(m).type === "ping"),
        "attachAuxChannel must send a real ping probe on hp-fast",
      );
      assert.ok(
        bulkDc.sent.some((m) => typeof m === "string" && JSON.parse(m).type === "ping"),
        "attachAuxChannel must send a real ping probe on hp-bulk",
      );

      const rpcMethodsSeen: string[] = [];
      const fastMethodsSeen: string[] = [];
      const bulkMethodsSeen: string[] = [];
      let dropBulkReplies = false;

      rpcDc.onSend = (raw) => {
        if (typeof raw !== "string") return;
        const f = JSON.parse(raw) as { type?: string; id?: string; method?: string; t?: number };
        if (f.type === "ping") {
          rpcDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t ?? Date.now() }) });
          return;
        }
        if (f.type === "rpc" && f.id && f.method) {
          rpcMethodsSeen.push(f.method);
          queueMicrotask(() => {
            rpcDc.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { via: "hp-rpc" } }) });
          });
        }
      };
      fastDc.onSend = (raw) => {
        if (typeof raw !== "string") return;
        const f = JSON.parse(raw) as { type?: string; id?: string; method?: string; t?: number };
        if (f.type === "rpc" && f.id && f.method) {
          fastMethodsSeen.push(f.method);
          queueMicrotask(() => {
            fastDc.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { via: "hp-fast" } }) });
          });
        }
      };
      bulkDc.onSend = (raw) => {
        if (typeof raw !== "string") return;
        const f = JSON.parse(raw) as { type?: string; id?: string; method?: string; t?: number };
        if (f.type === "rpc" && f.id && f.method) {
          bulkMethodsSeen.push(f.method);
          if (!dropBulkReplies) {
            queueMicrotask(() => {
              bulkDc.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { via: "hp-bulk" } }) });
            });
          }
        }
      };

      // Before aux pongs arrive, BOTH interactive and bulk RPCs MUST route over verified hp-rpc!
      const r1 = (await link.call("terminal.input", { agent: "a", data: "x", inputId: "i1" }, 500)) as { via: string };
      const r2 = (await link.call("files.read", { path: "/sample.png" }, 500)) as { via: string };
      assert.equal(r1.via, "hp-rpc", "unconfirmed hp-fast must fall back to hp-rpc");
      assert.equal(r2.via, "hp-rpc", "unconfirmed hp-bulk must fall back to hp-rpc");
      assert.deepEqual(fastMethodsSeen, []);
      assert.deepEqual(bulkMethodsSeen, []);

      // 2) Once real pongs arrive on hp-fast & hp-bulk, traffic upgrades cleanly to dual channels
      fastDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: Date.now() }) });
      bulkDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: Date.now() }) });

      const r3 = (await link.call("terminal.input", { agent: "a", data: "y", inputId: "i2" }, 500)) as { via: string };
      const r3b = (await link.call("files.list", { path: "/" }, 500)) as { via: string };
      const r4 = (await link.call("files.read", { path: "/sample.png" }, 500)) as { via: string };
      assert.equal(r3.via, "hp-fast", "confirmed hp-fast must carry interactive RPCs");
      assert.equal(r3b.via, "hp-fast", "confirmed hp-fast must carry folder listing RPCs without bulk starvation");
      assert.equal(r4.via, "hp-bulk", "confirmed hp-bulk must carry heavy media/file bulk RPCs");

      // 3) Timeout on hp-bulk demotes bulkDcConfirmed back to false -> next bulk RPC succeeds over hp-rpc!
      dropBulkReplies = true;
      await assert.rejects(
        () => link!.call("files.read", { path: "/slow.png" }, 35),
        (err: unknown) => err instanceof DirectError && err.code === "timeout",
      );
      const r5 = (await link.call("files.read", { path: "/recovered.png" }, 500)) as { via: string };
      assert.equal(r5.via, "hp-rpc", "timed-out hp-bulk must demote back to hp-rpc");

      // 4) Error on hp-fast demotes fastDcConfirmed back to false -> next interactive RPC succeeds over hp-rpc!
      fastDc.onerror?.();
      const r6 = (await link.call("terminal.input", { agent: "a", data: "z", inputId: "i3" }, 500)) as { via: string };
      assert.equal(r6.via, "hp-rpc", "errored hp-fast must demote back to hp-rpc");
    } finally {
      link?.close();
      if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
      else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
    }
  });

  test("runBurstHealthProbe separates transport failure (timeout/loss) from healthy-but-slower-than-LAN-relay without false degraded alerts", async () => {
    const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
    let pc: MockRTCPeerConnection | null = null;
    let simulatedStats = new Map<string, Record<string, unknown>>();
    MockRTCPeerConnection.activeConfig = {
      deviceId: "host-probe",
      statsMap: () => simulatedStats,
      onCreated: (inst) => {
        pc = inst;
      },
    };
    (globalThis as Record<string, unknown>).RTCPeerConnection = MockRTCPeerConnection;

    const openLinkWithDelay = async (replyDelayMs: number | null) => {
      const degradedReasons: string[] = [];
      const link = await DirectLink.open(
        "host-probe",
        null,
        {
          onStream: () => {},
          onClose: () => {},
          onDegraded: (_l, reason) => degradedReasons.push(reason),
        },
        { signalWebRtc: async () => ({ sdp: "v=0\r\n", peerId: "peer-probe" }) },
      );
      const rpcDc = pc!.channels.get("hp-rpc")!;
      rpcDc.onSend = (raw) => {
        if (typeof raw !== "string") return;
        const f = JSON.parse(raw) as { type?: string; t?: number };
        if (f.type === "ping" && replyDelayMs !== null) {
          setTimeout(() => {
            rpcDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t ?? Date.now() }) });
          }, replyDelayMs);
        }
      };
      return { link, degradedReasons };
    };

    try {
      // Scenario A: Fast LAN relay (15ms) + healthy WebRTC (15ms, 0% loss) -> within realistic 45ms min budget -> ok=true
      {
        simulatedStats = new Map();
        const { link, degradedReasons } = await openLinkWithDelay(12);
        const probe = await link.runBurstHealthProbe(15, 3);
        assert.equal(probe.ok, true, `expected ok=true for ~12ms WebRTC vs 15ms LAN relay, got ${JSON.stringify(probe)}`);
        assert.equal(probe.transportFailed, false);
        assert.equal(probe.lossRate, 0);
        assert.equal(link.isStreamProbePassed(), true);
        assert.equal(link.isDegradedForInteractive(15), false);
        assert.deepEqual(degradedReasons, []);
        link.close();
      }

      // Scenario B: Fast LAN relay (15ms) + healthy-but-slower WebRTC (~65ms, 0% loss) -> ok=false, transportFailed=false, ZERO degraded alerts!
      {
        simulatedStats = new Map();
        const { link, degradedReasons } = await openLinkWithDelay(65);
        const probe = await link.runBurstHealthProbe(15, 3);
        assert.equal(probe.ok, false, "65ms P2P exceeds 45ms LAN-relay stream rehome budget");
        assert.equal(probe.transportFailed, false, "0% loss healthy link must NOT be classified as transportFailed");
        assert.equal(probe.lossRate, 0);
        assert.ok(probe.p95Ms !== null && probe.p95Ms >= 50);
        assert.equal(link.isDegradedForInteractive(15), false, "healthy-but-slower link must NOT mark interactive degraded");
        assert.deepEqual(degradedReasons, [], "healthy-but-slower link must NOT fire false onDegraded alert");
        link.close();
      }

      // Scenario C: Transport failure (ping blackhole / timeout) -> transportFailed=true, burstProbeTimedOut makes isDegradedForInteractive=true immediately!
      {
        simulatedStats = new Map();
        const { link, degradedReasons } = await openLinkWithDelay(null);
        const probe = await link.runBurstHealthProbe(20, 2);
        assert.equal(probe.ok, false);
        assert.equal(probe.transportFailed, true, "ping timeout MUST set transportFailed=true");
        assert.equal(probe.p95Ms, null);
        assert.equal(link.isDegradedForInteractive(20), true, "burstProbeTimedOut MUST mark link degraded immediately");
        assert.equal(degradedReasons.length, 1);
        link.close();
      }

      // Scenario D: Transport failure via UDP packet loss >= WEBRTC_BURST_PROBE_MAX_LOSS (1%)
      {
        simulatedStats = new Map([
          [
            "pair-1",
            {
              type: "candidate-pair",
              nominated: true,
              state: "succeeded",
              currentRoundTripTime: 0.015,
              requestsSent: 20,
              responsesReceived: 16, // 20% loss
            },
          ],
        ]);
        const { link, degradedReasons } = await openLinkWithDelay(8);
        const probe = await link.runBurstHealthProbe(20, 2);
        assert.equal(probe.ok, false);
        assert.equal(probe.transportFailed, true, "high UDP loss must set transportFailed=true");
        assert.ok(probe.lossRate >= WEBRTC_BURST_PROBE_MAX_LOSS);
        assert.equal(degradedReasons.length, 1);
        link.close();
      }
    } finally {
      if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
      else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
    }
  });

  test("SocketClient evicts broken WebRTC probe link with backoff, ignores routine online device frames, recovers on offline->online, and routes ALL RPCs over Relay when degraded", async () => {
    const savedWs = globalThis.WebSocket;
    const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
    const savedWindow = (globalThis as Record<string, unknown>).window;
    const savedDocument = (globalThis as Record<string, unknown>).document;

    let relayWs: FakeRelayWebSocket | null = null;
    const relayRpcs: Array<{ method: string; id: string }> = [];
    let webrtcOfferCount = 0;
    let lastPc: MockRTCPeerConnection | null = null;
    let webrtcPingReplyMs: number | null = null;

    class FakeRelayWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = FakeRelayWebSocket.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
      onerror: (() => void) | null = null;

      constructor(url: string) {
        if (url.includes("/v1/ws")) {
          relayWs = this;
          queueMicrotask(() => {
            this.onopen?.();
            this.onmessage?.({
              data: JSON.stringify({ type: "welcome", serverVersion: "0.3.13" }),
            });
          });
        }
      }

      send(raw: string): void {
        const f = JSON.parse(raw) as { type?: string; id?: string; method?: string; to?: string; t?: number };
        if (f.type === "ping") {
          queueMicrotask(() => {
            this.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t }) });
          });
          return;
        }
        if (f.type === "rpc" && f.id && f.method) {
          relayRpcs.push({ method: f.method, id: f.id });
          if (f.method === "direct.offer") {
            // Force WebRTC path (no LAN TCP candidates)
            queueMicrotask(() => {
              this.onmessage?.({
                data: JSON.stringify({
                  type: "rpc_result",
                  id: f.id,
                  result: { port: 0, addrs: [], ticket: "", key: "", expiresAt: Date.now() + 60_000 },
                }),
              });
            });
            return;
          }
          if (f.method === "webrtc.offer") {
            webrtcOfferCount += 1;
            queueMicrotask(() => {
              this.onmessage?.({
                data: JSON.stringify({
                  type: "rpc_result",
                  id: f.id,
                  result: { sdp: "v=0\r\na=answer\r\n", peerId: `peer-${webrtcOfferCount}` },
                }),
              });
            });
            return;
          }
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: "rpc_result",
                id: f.id,
                result: { ok: true, via: "relay", method: f.method, spaces: [] },
              }),
            });
          });
        }
      }

      close(): void {
        this.readyState = FakeRelayWebSocket.CLOSED;
      }

      push(frame: Record<string, unknown>): void {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }
    }

    MockRTCPeerConnection.activeConfig = {
      deviceId: "host-storm",
      onCreated: (inst) => {
        lastPc = inst;
        queueMicrotask(() => {
          const rpcDc = inst.channels.get("hp-rpc");
          if (rpcDc) {
            rpcDc.onSend = (raw) => {
              if (typeof raw !== "string") return;
              const f = JSON.parse(raw) as { type?: string; id?: string; method?: string; t?: number };
              if (f.type === "ping" && webrtcPingReplyMs !== null) {
                setTimeout(() => {
                  rpcDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t ?? Date.now() }) });
                }, webrtcPingReplyMs);
              }
            };
          }
        });
      },
    };

    (globalThis as unknown as { WebSocket: typeof FakeRelayWebSocket }).WebSocket = FakeRelayWebSocket;
    (globalThis as Record<string, unknown>).RTCPeerConnection = MockRTCPeerConnection;
    (globalThis as Record<string, unknown>).window = {
      location: { protocol: "https:" },
      addEventListener() {},
      removeEventListener() {},
    };
    (globalThis as Record<string, unknown>).document = {
      visibilityState: "visible",
      hasFocus: () => true,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
    };

    try {
      startRelayLink("https://pocket.example.com", "tok-storm");
      await sleep(30);
      assert.ok(relayWs);
      liveStore.set({ rttMs: 20 });

      // 1) Snapshot brings online host-storm; WebRTC dials, welcome arrives, then burst probe pings time out!
      webrtcPingReplyMs = null; // total UDP blackhole during burst probe
      relayWs!.push({
        type: "snapshot",
        devices: [{ id: "host-storm", name: "RemoteMac", kind: "host", platform: "darwin", online: true }],
        agents: [],
      });

      // Wait past probe timeout (max(250, 20*2)=250ms) + eviction stats window
      await sleep(450);
      assert.equal(webrtcOfferCount, 1, "initial WebRTC dial should happen once");
      assert.equal(
        isDirectConnected("host-storm"),
        false,
        "verifyWebRtcBeforeRehome MUST immediately evict a transportFailed WebRTC link",
      );

      // 2) Bombard with 50 routine online `device` frames (wasOffline === false): MUST honor 60s stall backoff!
      for (let i = 0; i < 50; i += 1) {
        relayWs!.push({
          type: "device",
          device: { id: "host-storm", name: "RemoteMac", kind: "host", platform: "darwin", online: true },
        });
      }
      await sleep(50);
      assert.equal(
        webrtcOfferCount,
        1,
        "routine online device frames MUST honor webrtcStallBackoffMs (0 storm redials allowed)",
      );

      // 3) Genuine offline -> online transition (wasOffline === true) recovers immediately!
      webrtcPingReplyMs = 5; // healthy now!
      relayWs!.push({
        type: "device",
        device: { id: "host-storm", name: "RemoteMac", kind: "host", platform: "darwin", online: false },
      });
      relayWs!.push({
        type: "device",
        device: { id: "host-storm", name: "RemoteMac", kind: "host", platform: "darwin", online: true },
      });
      await sleep(120);
      assert.equal(webrtcOfferCount, 2, "offline -> online transition must redial immediately");
      assert.equal(isDirectConnected("host-storm"), true, "recovered healthy WebRTC link must stay open");

      // 4) Simulate degraded WebRTC with udpLossRate === 0 (via burstProbeTimedOut = true by blackholing a probe)
      const activeLink = getDirectLink("host-storm");
      assert.ok(activeLink);
      webrtcPingReplyMs = null;
      const failedProbe = await activeLink!.runBurstHealthProbe(20, 1);
      assert.equal(failedProbe.transportFailed, true);
      assert.equal(activeLink!.isDegradedForInteractive(20), true);
      assert.equal(activeLink!.getQualitySnapshot(20).udpLossRate, 0, "udpLossRate is still 0%");

      // Now issue BOTH non-interactive bulk RPCs AND interactive RPCs while Relay is open:
      // ALL of them MUST route over Relay (not just INTERACTIVE_TERMINAL_METHODS or udpLossRate > 0.02)!
      const rpcSentOnWebRtc: string[] = [];
      const rpcDc = lastPc!.channels.get("hp-rpc")!;
      rpcDc.onSend = (raw) => {
        if (typeof raw === "string") {
          const parsed = JSON.parse(raw) as { type?: string; method?: string };
          if (parsed.type === "rpc" && parsed.method) rpcSentOnWebRtc.push(parsed.method);
        }
      };

      const methods = [
        ["files.list", { path: "/" }],
        ["git.status", { agent: "host-storm/hc:1" }],
        ["session.events", { agent: "host-storm/hc:1" }],
        ["agent.models", { agent: "host-storm/hc:1" }],
        ["terminal.input", { agent: "host-storm/hc:1", data: "ls", inputId: "k-1" }],
      ] as const;

      for (const [method, params] of methods) {
        const res = (await rpcCall("host-storm", method, params as never, 2_000)) as { via?: string; method?: string };
        assert.equal(res.via, "relay", `${method} must route over Relay when WebRTC is degraded`);
      }
      assert.deepEqual(
        rpcSentOnWebRtc,
        [],
        `zero RPCs may touch degraded WebRTC link when Relay is ready, saw: ${JSON.stringify(rpcSentOnWebRtc)}`,
      );
      assert.ok(relayRpcs.some((r) => r.method === "files.list"));
      assert.ok(relayRpcs.some((r) => r.method === "git.status"));
      assert.ok(relayRpcs.some((r) => r.method === "session.events"));
    } finally {
      stopRelayLink();
      globalThis.WebSocket = savedWs;
      if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
      else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
      if (savedWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = savedWindow;
      if (savedDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = savedDocument;
    }
  });
});
