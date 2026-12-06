import assert from "node:assert/strict";
import test from "node:test";
import {
  DirectError,
  DirectLink,
  WEBRTC_FAST_CHANNEL,
  WEBRTC_INTERACTIVE_FAILOVER_MS,
  isSafeToRetryOnRelay,
  resolveDirectCallTimeoutMs,
} from "../src/lib/direct.ts";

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
  onSend?: (payload: string | ArrayBuffer) => void;

  constructor(label: string) {
    this.label = label;
  }

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== "open") throw new Error("channel not open");
    this.sent.push(data);
    this.onSend?.(data);
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
  }
}

class MockRTCPeerConnection {
  connectionState: RTCPeerConnectionState = "connected";
  iceConnectionState: RTCIceConnectionState = "connected";
  iceGatheringState: RTCIceGatheringState = "complete";
  localDescription: RTCSessionDescriptionInit | null = { type: "offer", sdp: "v=0\r\na=candidate:1 1 udp 1 198.51.100.1 5000 typ srflx\r\n" };
  onicecandidate: ((ev: { candidate: null }) => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  channels = new Map<string, MockRTCDataChannel>();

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
          device: "host-remote",
          channels: ["hp-rpc", WEBRTC_FAST_CHANNEL, "hp-bulk"],
        }),
      });
    });
  }

  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    return new Map();
  }

  close(): void {
    this.connectionState = "closed";
    this.iceConnectionState = "closed";
    for (const ch of this.channels.values()) {
      ch.readyState = "closed";
    }
  }
}

test("isSafeToRetryOnRelay allows terminal.input with inputId and blocks without inputId", () => {
  assert.equal(isSafeToRetryOnRelay("terminal.input", { agent: "h/hc:t1", data: "a", inputId: "k-1" }), true);
  assert.equal(isSafeToRetryOnRelay("terminal.input", { agent: "h/hc:t1", data: "a", inputId: "" }), false);
  assert.equal(isSafeToRetryOnRelay("terminal.input", { agent: "h/hc:t1", data: "a" }), false);
  assert.equal(isSafeToRetryOnRelay("terminal.send", { agent: "h/hc:t1", text: "ls" }), false);
  assert.equal(isSafeToRetryOnRelay("session.events", { agent: "h/hc:t1" }), true);
});

test("resolveDirectCallTimeoutMs enforces tight WebRTC interactive deadline only when Relay is ready", () => {
  const params = { agent: "h/hc:t1", data: "x", inputId: "id-1" };
  assert.equal(
    resolveDirectCallTimeoutMs("webrtc", "terminal.input", params, 6_000, true),
    WEBRTC_INTERACTIVE_FAILOVER_MS,
  );
  assert.equal(resolveDirectCallTimeoutMs("webrtc", "terminal.input", params, 900, true), 900);
  // Relay offline: keep full deadline since failover isn't possible.
  assert.equal(resolveDirectCallTimeoutMs("webrtc", "terminal.input", params, 6_000, false), 6_000);
  // Direct WS (local/LAN/VPN): keep requested timeout.
  assert.equal(resolveDirectCallTimeoutMs("ws", "terminal.input", params, 6_000, true), 6_000);
  // Non-deduped terminal.input: keep requested timeout.
  assert.equal(resolveDirectCallTimeoutMs("webrtc", "terminal.input", { agent: "h/hc:t1", data: "x" }, 6_000, true), 6_000);
});

test("WebRTC P2P silent stall (buf=0B) immediately evicts on FIRST terminal.input timeout and probes on seq-gap/ICE disconnect", async () => {
  const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
  let lastPc: MockRTCPeerConnection | null = null;
  class TrackingPC extends MockRTCPeerConnection {
    constructor() {
      super();
      lastPc = this;
    }
  }
  (globalThis as Record<string, unknown>).RTCPeerConnection = TrackingPC;

  try {
    let closedCount = 0;
    const link = await DirectLink.open(
      "host-remote",
      null,
      {
        onStream: () => {},
        onClose: () => {
          closedCount += 1;
        },
      },
      {
        signalWebRtc: async () => ({
          sdp: "v=0\r\na=answer\r\n",
          peerId: "rtc-test-1",
        }),
      },
    );

    assert.equal(link.transportKind, "webrtc");
    assert.equal(link.open, true);
    assert.ok(lastPc);

    // Confirm fast channel via pong so interactive traffic routes on hp-fast.
    const fastDc = lastPc!.channels.get(WEBRTC_FAST_CHANNEL)!;
    fastDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: Date.now() }) });
    const pingsBeforeProbe = fastDc.sent.length;

    // Trigger proactive liveness probe (as invoked on terminal_data seq gap or ICE disconnected).
    link.probeStallNow("terminal-seq-gap");
    assert.ok(fastDc.sent.length > pingsBeforeProbe, "probeStallNow must immediately send a ping on hp-fast");

    const pingsBeforeIce = fastDc.sent.length;
    lastPc!.iceConnectionState = "disconnected";
    lastPc!.oniceconnectionstatechange?.();
    assert.ok(fastDc.sent.length > pingsBeforeIce, "ICE disconnected must trigger an immediate liveness probe");

    // Now simulate silent NAT rebinding / asymmetric UDP blackhole: buf=0B, zero replies.
    // Even on the FIRST terminal.input timeout (40ms), the stalled WebRTC link MUST evict immediately!
    const t0 = Date.now();
    await assert.rejects(
      () => link.call("terminal.input", { agent: "host-remote/hc:t1", data: "a", inputId: "inp-1" }, 40),
      (err: unknown) => {
        assert.ok(err instanceof DirectError);
        assert.equal(err.code, "timeout");
        return true;
      },
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 400, `expected bounded direct timeout, got ${elapsed}ms`);
    assert.equal(link.open, false, "stalled WebRTC link must be marked closed immediately on first interactive timeout");
    assert.equal(link.wasEvictedForStall, true, "evictedForStall flag must be set");

    // Wait briefly for stats-race close to invoke onClose.
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(closedCount, 1);
  } finally {
    if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
    else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
  }
});

test("Burst of 100 rapid keystrokes during mid-stream WebRTC P2P stall: 0 dropped inputs, 0 6s timeouts via instant Relay failover", async () => {
  const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
  let lastPc: MockRTCPeerConnection | null = null;
  class TrackingPC extends MockRTCPeerConnection {
    constructor() {
      super();
      lastPc = this;
    }
  }
  (globalThis as Record<string, unknown>).RTCPeerConnection = TrackingPC;

  try {
    let directLink: DirectLink | null = await DirectLink.open(
      "host-remote",
      null,
      {
        onStream: () => {},
        onClose: () => {
          directLink = null;
        },
      },
      {
        signalWebRtc: async () => ({ sdp: "v=0\r\n", peerId: "rtc-burst" }),
      },
    );

    const deliveredOrder: string[] = [];
    const seenInputIds = new Set<string>();
    let stalled = false;

    const handleHostInput = (params: { data: string; inputId: string }) => {
      if (seenInputIds.has(params.inputId)) return { ok: true };
      seenInputIds.add(params.inputId);
      deliveredOrder.push(params.data);
      return { ok: true };
    };

    // Wire mock host WebRTC response handler that stalls at keystroke #20.
    const rpcDc = lastPc!.channels.get("hp-rpc")!;
    const fastDc = lastPc!.channels.get(WEBRTC_FAST_CHANNEL)!;
    const attachMockHost = (ch: MockRTCDataChannel) => {
      ch.onSend = (raw) => {
        if (typeof raw !== "string") return;
        const f = JSON.parse(raw) as { type?: string; id?: string; method?: string; params?: { data: string; inputId: string } };
        if (f.type === "ping") {
          if (!stalled) ch.onmessage?.({ data: JSON.stringify({ type: "pong", t: Date.now() }) });
          return;
        }
        if (f.type === "rpc" && f.method === "terminal.input" && f.id && f.params) {
          if (stalled) {
            // Silent blackhole: drop packet without replying (buf stays 0B).
            return;
          }
          const res = handleHostInput(f.params);
          queueMicrotask(() => {
            ch.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: res }) });
          });
        }
      };
    };
    attachMockHost(rpcDc);
    attachMockHost(fastDc);
    fastDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: Date.now() }) });

    // Mirror SocketClient.call's exact failover routing for terminal.input.
    const relayCall = async (params: { data: string; inputId: string }) => {
      await new Promise((r) => setTimeout(r, 1));
      return handleHostInput(params);
    };
    const sendKeystroke = async (ch: string, idx: number) => {
      const params = { agent: "host-remote/hc:t1", data: ch, inputId: `burst-${idx}` };
      const link = directLink;
      if (!link?.open) {
        return relayCall(params);
      }
      const directBudget = Math.min(30, resolveDirectCallTimeoutMs(link.transportKind, "terminal.input", params, 6_000, true));
      try {
        return await link.call("terminal.input", params, directBudget);
      } catch (err) {
        if (err instanceof DirectError && (err.code === "timeout" || err.code === "offline") && isSafeToRetryOnRelay("terminal.input", params)) {
          return relayCall(params);
        }
        throw err;
      }
    };

    const t0 = Date.now();
    for (let i = 0; i < 100; i += 1) {
      if (i === 20) stalled = true;
      await sendKeystroke(`k${i}`, i);
    }
    const totalMs = Date.now() - t0;

    assert.equal(deliveredOrder.length, 100, "all 100 keystrokes must be delivered with 0 drops");
    for (let i = 0; i < 100; i += 1) {
      assert.equal(deliveredOrder[i], `k${i}`, `keystroke ${i} must arrive in exact order without duplication`);
    }
    assert.ok(totalMs < 2_000, `100-keystroke burst across mid-stream P2P stall must complete fast (got ${totalMs}ms)`);
  } finally {
    if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
    else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
  }
});
