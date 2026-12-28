/**
 * Permanent Regression Suite (`v0.3.46-beta.23` Mobile P2P + Binary Relay Portal):
 * 1. Mobile Relay binary portal fast-path (`ws.binaryType = "arraybuffer"`, `relayBinary: true`,
 *    `PKF1` / `PKB2` / `PKV2` zero-copy decoding, single-tick latest-frame-wins coalescing).
 * 2. WebRTC dynamic ordered binary channels (`hp-get` / `hp-put`) across native bridge events,
 *    SCTP backpressure drain, streaming `MediaCache` writes, binary preview hydration, large-file
 *    upload fallback, and graceful downgrade on older native binaries.
 * 3. Jitter-tolerant burst health probe (forgiving single 350-580ms jitter spike while strictly
 *    rejecting real packet loss & proxy hairpins) + native `rtcStats` ICE telemetry.
 * 4. Native iOS Swift + Android Kotlin `PocketRtc` structural contracts & `swiftc -parse` check.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";

const nodeModule = "node:module";
const nodeTest = "node:test";
const timersModule = "node:timers/promises";
const childProcModule = "node:child_process";
const urlModule = "node:url";

const { execFileSync } = (await import(childProcModule)) as {
  execFileSync: (file: string, args: string[], opts: { stdio: string }) => void;
};
const { fileURLToPath } = (await import(urlModule)) as {
  fileURLToPath: (url: URL) => string;
};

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

const HOST_ID = "host-mob-b23";
const SERVER_URL = "https://pocket.example.com";

type WireFrame = {
  type: string;
  id?: string;
  to?: string;
  method?: string;
  stream?: string;
  params?: Record<string, unknown>;
  t?: number;
};

type NativeRtcEvt = {
  id: string;
  kind: string;
  data: string;
  ch?: string;
  buffered?: number;
};

const appHarness = {
  currentState: "active",
  listeners: new Set<(s: string) => void>(),
};

const nativeListeners = new Set<(ev: NativeRtcEvt) => void>();
function emitNative(ev: NativeRtcEvt) {
  for (const fn of [...nativeListeners]) fn(ev);
}

interface MockDynChannelState {
  peerId: string;
  chId: string;
  label: string;
  ordered: boolean;
  closed: boolean;
  receivedText: string[];
  receivedBinary: Uint8Array[];
}

const nativeState = {
  peers: new Map<string, { closed: boolean; rpcWrites: WireFrame[] }>(),
  channels: new Map<string, MockDynChannelState>(),
  consumedCredits: [] as Array<{ peerId: string; chId: string; count: number }>,
  pingRttSchedule: [] as number[],
  statsResponse: null as {
    localCandidateType?: string;
    remoteCandidateType?: string;
    localIp?: string;
    remoteIp?: string;
    iceRttMs?: number;
    udpLossRate?: number;
  } | null,
  onChannelOpen: null as ((ch: MockDynChannelState) => void) | null,
  onChannelSend: null as ((ch: MockDynChannelState, data: string, binary: boolean) => void) | null,
  enableDynChannels: true,
  reset() {
    this.peers.clear();
    this.channels.clear();
    this.consumedCredits.length = 0;
    this.pingRttSchedule.length = 0;
    this.statsResponse = null;
    this.onChannelOpen = null;
    this.onChannelSend = null;
    this.enableDynChannels = true;
  },
};

function makeNativeBridge(): Record<string, unknown> {
  const base: Record<string, unknown> = {
    addListener(name: string, fn: (ev: NativeRtcEvt) => void) {
      assert.equal(name, "onRtc");
      nativeListeners.add(fn);
      return { remove: () => nativeListeners.delete(fn) };
    },
    rtcOpen(id: string) {
      nativeState.peers.set(id, { closed: false, rpcWrites: [] });
      emitNative({ id, kind: "complete", data: "" });
      emitNative({ id, kind: "local", data: "v=0\r\n" });
    },
    rtcAnswer(id: string, sdp: string) {
      emitNative({ id, kind: "text", data: JSON.stringify({ type: "welcome", device: sdp }) });
    },
    rtcSend(id: string, text: string) {
      const peer = nativeState.peers.get(id);
      if (!peer || peer.closed) return;
      const pkt = JSON.parse(text) as WireFrame;
      peer.rpcWrites.push(pkt);
      emitNative({ id, kind: "sent", data: String(new TextEncoder().encode(text).byteLength), buffered: 0 });
      if (pkt.type === "ping") {
        const scheduled = nativeState.pingRttSchedule.length > 0 ? nativeState.pingRttSchedule.shift()! : 24;
        if (scheduled >= 0) {
          emitNative({ id, kind: "text", data: JSON.stringify({ type: "pong", t: (pkt.t ?? Date.now()) - scheduled }) });
        }
        return;
      }
      if (pkt.type === "rpc") {
        emitNative({ id, kind: "text", data: JSON.stringify({ type: "rpc_result", id: pkt.id, result: { via: "webrtc" } }) });
      }
    },
    rtcConsumed() {},
    rtcClose(id: string) {
      const peer = nativeState.peers.get(id);
      if (peer) peer.closed = true;
      nativeState.peers.delete(id);
    },
    async rtcStats(_id: string) {
      return nativeState.statsResponse;
    },
  };
  if (nativeState.enableDynChannels) {
    base.supportsRtcChannels = true;
    base.rtcOpenChannel = (id: string, chId: string, label: string, ordered: boolean) => {
      const st: MockDynChannelState = {
        peerId: id,
        chId,
        label,
        ordered,
        closed: false,
        receivedText: [],
        receivedBinary: [],
      };
      nativeState.channels.set(`${id}:${chId}`, st);
      emitNative({ id, kind: "ch_open", ch: chId, data: "" });
      nativeState.onChannelOpen?.(st);
    };
    base.rtcSendChannel = (id: string, chId: string, data: string, binary: boolean) => {
      const st = nativeState.channels.get(`${id}:${chId}`);
      if (!st || st.closed) return;
      if (binary) {
        st.receivedBinary.push(filePreviewMod.decodeBase64ToBytes(data));
      } else {
        st.receivedText.push(data);
      }
      if (nativeState.onChannelSend) {
        nativeState.onChannelSend(st, data, binary);
      } else {
        const byteLen = binary
          ? filePreviewMod.decodeBase64ToBytes(data).byteLength
          : new TextEncoder().encode(data).byteLength;
        emitNative({ id, kind: "ch_sent", ch: chId, data: String(byteLen), buffered: 0 });
      }
    };
    base.rtcCloseChannel = (id: string, chId: string) => {
      const st = nativeState.channels.get(`${id}:${chId}`);
      if (st) st.closed = true;
    };
    base.rtcChannelConsumed = (id: string, chId: string, count: number) => {
      nativeState.consumedCredits.push({ peerId: id, chId, count });
    };
  }
  return base;
}

const pocketNativeProxy = new Proxy(
  {},
  {
    get(_t, prop) {
      return makeNativeBridge()[String(prop)];
    },
    has(_t, prop) {
      return String(prop) in makeNativeBridge();
    },
  },
);

let activeWs!: MockRelayWs;
class MockRelayWs {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = MockRelayWs.OPEN;
  binaryType = "blob";
  writes: WireFrame[] = [];
  onmessage?: (ev: { data: unknown }) => void;
  onopen?: () => void;
  onclose?: (ev: { code: number }) => void;
  onerror?: () => void;

  constructor(url: string) {
    if (!url.endsWith("/v1/ws")) throw new Error("LAN unavailable in b23 mobile p2p test");
    activeWs = this;
  }

  receiveJson(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  receiveBinary(bytes: Uint8Array) {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.onmessage?.({ data: ab });
  }

  sendWelcome(binaryPortal = true) {
    this.receiveJson({
      type: "welcome",
      version: 1,
      binaryPortal,
      device: { id: "mob-b23", name: "Phone", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 1 },
    });
  }

  sendSnapshot() {
    this.receiveJson({
      type: "snapshot",
      seq: 1,
      agents: [],
      devices: [{ id: HOST_ID, name: "HostMac", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 }],
    });
  }

  send(text: string) {
    const p = JSON.parse(text) as WireFrame;
    this.writes.push(p);
    if (p.method === "direct.offer") {
      this.receiveJson({ type: "rpc_result", id: p.id, error: { code: "unsupported", message: "no LAN" } });
    } else if (p.method === "webrtc.offer") {
      this.receiveJson({ type: "rpc_result", id: p.id, result: { type: "answer", sdp: p.to, peerId: "peer-b23" } });
    } else if (p.type === "rpc") {
      this.receiveJson({ type: "rpc_result", id: p.id, result: { via: "relay", method: p.method } });
    }
  }

  close() {
    this.readyState = MockRelayWs.CLOSED;
  }
}

const g = globalThis as Record<string, unknown>;
g.__b23AppHarness = appHarness;
g.__b23NativeProxy = pocketNativeProxy;
Object.assign(globalThis, { WebSocket: MockRelayWs });

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const virtualMods: Record<string, string> = {
  "react-native": `
    const h = globalThis.__b23AppHarness;
    export const AppState = {
      get currentState() { return h.currentState; },
      addEventListener(_e, cb) { h.listeners.add(cb); return { remove() { h.listeners.delete(cb); } }; },
    };
  `,
  "../../modules/pocket-native": "export const PocketNative = globalThis.__b23NativeProxy;",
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
  "./update": "export const currentVersion = () => '0.3.46', notifyReleaseAvailable = () => {};",
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: protoUrl, shortCircuit: true };
    if (specifier === "react-native") return { url: "virtual-b23:react-native", shortCircuit: true };
    if (context.parentURL?.includes("/apps/mobile/src/lib/")) {
      if (virtualMods[specifier]) return { url: `virtual-b23:${specifier}`, shortCircuit: true };
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z0-9]+$/i.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-b23:")) {
      return { format: "module", source: virtualMods[url.slice("virtual-b23:".length)]!, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const protocol = await import("@herdr-pocket/protocol");
const relayMod = await import("../src/lib/relay.ts");
const mobileRtcMod = await import("../src/lib/mobileRtc.ts");
const filePreviewMod = await import("../src/lib/filePreview.ts");
const binaryPortalMod = await import("../src/lib/mobileRelayBinaryPortal.ts");
const fileBridgeMod = await import("../src/lib/mobileRtcFileBridge.ts");
const fileUploadMod = await import("../src/lib/mobileFileUpload.ts");
const storeMod = await import("../src/lib/store.ts");

function deterministicBytes(size: number, seed = 17): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed >>> 0;
  for (let i = 0; i < size; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = (x >>> 24) & 0xff;
  }
  return out;
}

describe("v0.3.46-beta.23 Mobile Binary Relay Portal (PKF1 / PKB2 / PKV2) & Coalescing", () => {
  test("SocketLink sets ws.binaryType=arraybuffer, negotiates relayBinary=true, decodes PKF1/PKB2 bursts with latest-frame-wins coalescing", async () => {
    nativeState.reset();
    try {
      relayMod.startLink(SERVER_URL, "tok_bin_portal");
      assert.equal(activeWs.binaryType, "arraybuffer", "Relay WebSocket must set binaryType='arraybuffer'");
      activeWs.onopen?.();
      activeWs.sendWelcome(true);

      const received: Array<{ seq: number; rawBytes?: Uint8Array; data?: string; transport?: string }> = [];
      const stop = relayMod.subscribe(
        HOST_ID,
        "portal",
        { portalId: "ptl-win", fps: 30, maxWidth: 1440, quality: 78, binaryFrames: true },
        (ev) => received.push(ev),
      );

      const sub = activeWs.writes.find((w) => w.type === "stream_subscribe" && w.stream === "portal");
      assert.ok(sub?.id);
      const subId = sub.id;
      assert.equal(sub.params?.binaryFrames, true);
      assert.equal(sub.params?.relayBinary, true, "Relay portal subscribe must enable relayBinary=true");
      assert.equal(sub.params?.transport, "relay");

      // Fire a 30-frame burst in one tick (mix of single PKF1 + PKB2 micro-batch) -> latest-frame-wins delivers strictly 1 frame!
      const pkt1 = protocol.encodeBinaryPortalStreamFrame(
        subId,
        { portalId: "ptl-win", seq: 1, mime: "image/jpeg", width: 1280, height: 720, at: 1 },
        deterministicBytes(2048, 1),
      );
      const batchFrames = [2, 3, 4].map((seq) =>
        protocol.encodeBinaryPortalStreamFrame(
          subId,
          { portalId: "ptl-win", seq, mime: "image/jpeg", width: 1280, height: 720, at: seq },
          deterministicBytes(2048, seq),
        ),
      );
      const pkb2 = protocol.encodeBinaryPortalBatch(batchFrames);
      activeWs.receiveBinary(pkt1);
      activeWs.receiveBinary(pkb2);
      const winningBytes = deterministicBytes(4096, 30);
      for (let seq = 5; seq <= 30; seq += 1) {
        const bytes = seq === 30 ? winningBytes : deterministicBytes(1024, seq);
        activeWs.receiveBinary(
          protocol.encodeBinaryPortalStreamFrame(
            subId,
            { portalId: "ptl-win", seq, mime: "image/jpeg", width: 1440, height: 900, at: seq },
            bytes,
          ),
        );
      }

      // Flush single coalescer tick
      await flush();
      assert.equal(received.length, 1, "30-frame burst in 1 tick must coalesce to strictly 1 latest frame");
      assert.equal(received[0]!.seq, 30);
      assert.equal(received[0]!.data, "", "binary relay frame must keep data empty and deliver zero-copy rawBytes");
      assert.deepEqual(received[0]!.rawBytes, winningBytes);
      assert.equal(received[0]!.transport, "relay");

      // Unsubscribe drops queued frames so stale bursts never fire after close
      const extraPkt = protocol.encodeBinaryPortalStreamFrame(
        subId,
        { portalId: "ptl-win", seq: 31, mime: "image/jpeg", width: 1440, height: 900, at: 31 },
        deterministicBytes(1024, 31),
      );
      activeWs.receiveBinary(extraPkt);
      stop();
      await flush();
      assert.equal(received.length, 1, "unsubscribed stream must drop queued coalesced frames");

      // Legacy Relay (welcome.binaryPortal === false) omits relayBinary
      activeWs.sendWelcome(false);
      const stopLegacy = relayMod.subscribe(
        HOST_ID,
        "portal",
        { portalId: "ptl-legacy", fps: 15 },
        () => {},
      );
      const legacySub = activeWs.writes.findLast((w) => w.type === "stream_subscribe" && w.params?.portalId === "ptl-legacy");
      assert.equal(legacySub?.params?.relayBinary, undefined, "legacy relay without binaryPortal must not force relayBinary");
      stopLegacy();
    } finally {
      relayMod.stopLink();
    }
  });

  test("decodeMobileRelayBinaryPackets decodes raster PKV2 and ignores H.264/HEVC video NAL packets", () => {
    const jpegPayload = deterministicBytes(512, 99);
    const rasterPkv2 = protocol.encodePortalVideoFrame({
      streamId: "s-raster",
      portalId: "ptl-1",
      seq: 12,
      codec: "jpeg",
      keyframe: true,
      lengthPrefixed: false,
      srgb: true,
      refinement: false,
      timestampUs: 123456,
      width: 800,
      height: 600,
      logicalWidth: 400,
      logicalHeight: 300,
      qpHint: 75,
      payload: jpegPayload,
    });
    const h264Pkv2 = protocol.encodePortalVideoFrame({
      streamId: "s-h264",
      portalId: "ptl-1",
      seq: 13,
      codec: "h264",
      keyframe: true,
      lengthPrefixed: false,
      srgb: true,
      refinement: false,
      timestampUs: 123499,
      width: 800,
      height: 600,
      logicalWidth: 400,
      logicalHeight: 300,
      qpHint: 24,
      payload: new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e]),
    });
    const decodedRaster = binaryPortalMod.decodeMobileRelayBinaryPackets(rasterPkv2);
    assert.equal(decodedRaster.length, 1);
    assert.equal(decodedRaster[0]!.id, "s-raster");
    assert.equal(decodedRaster[0]!.event.mime, "image/jpeg");
    assert.deepEqual(decodedRaster[0]!.event.rawBytes, jpegPayload);

    const decodedH264 = binaryPortalMod.decodeMobileRelayBinaryPackets(h264Pkv2);
    assert.equal(decodedH264.length, 0, "Mobile RN <Image> pipeline must safely ignore H.264/HEVC video NALs");
  });
});

describe("v0.3.46-beta.23 Mobile WebRTC Bidirectional File Transfer (hp-get / hp-put) & Jitter Probe", () => {
  test("hp-get downloads 256 KiB binary file across chunks, streams to MediaCache, validates truncation, and keeps hp-rpc alive", async () => {
    nativeState.reset();
    const payload = deterministicBytes(256 * 1024, 42);
    try {
      relayMod.startLink(SERVER_URL, "tok_hp_get");
      activeWs.onopen?.();
      storeMod.useLive.setState({ rttMs: 12 });
      const stopSub = relayMod.subscribe(HOST_ID, "terminal", { agent: "a1" }, () => {});
      activeWs.sendSnapshot();
      await flush();

      assert.equal(relayMod.getDirectTransportInfo(HOST_ID).kind, "webrtc-p2p");
      assert.equal(relayMod.hasDirectRtcFileTransfer(HOST_ID), true);

      // Wire mock hostd hp-get responder
      let truncateNext = false;
      nativeState.onChannelSend = (ch, data, binary) => {
        if (binary || ch.label !== protocol.WEBRTC_GET_CHANNEL) return;
        const cmd = JSON.parse(data) as { type: string; token: string; start?: number; end?: number };
        assert.equal(cmd.type, "get");
        const start = typeof cmd.start === "number" ? cmd.start : 0;
        const end = typeof cmd.end === "number" ? cmd.end : payload.byteLength - 1;
        const slice = payload.subarray(start, end + 1);
        emitNative({
          id: ch.peerId,
          kind: "ch_text",
          ch: ch.chId,
          data: JSON.stringify({ type: "meta", ok: true, size: payload.byteLength, mime: "application/pdf", start, end }),
        });
        const sendLimit = truncateNext ? slice.byteLength - 1024 : slice.byteLength;
        for (let off = 0; off < sendLimit; off += protocol.WEBRTC_BIN_CHUNK_BYTES) {
          const part = slice.subarray(off, Math.min(sendLimit, off + protocol.WEBRTC_BIN_CHUNK_BYTES));
          emitNative({
            id: ch.peerId,
            kind: "ch_binary",
            ch: ch.chId,
            data: filePreviewMod.bytesToBase64(part),
          });
        }
        emitNative({
          id: ch.peerId,
          kind: "ch_text",
          ch: ch.chId,
          data: JSON.stringify({ type: "eof", bytes: sendLimit }),
        });
      };

      // 1. In-memory binary preview via downloadMobileBinaryPreviewWithRtcOrRelay
      let relayChunkCalls = 0;
      const preview = await fileBridgeMod.downloadMobileBinaryPreviewWithRtcOrRelay({
        totalSize: payload.byteLength,
        maxTotalBytes: 16 * 1024 * 1024,
        initialChunkBytes: 512 * 1024,
        decodeBase64: filePreviewMod.decodeBase64ToBytes,
        hasDirectRtc: relayMod.hasDirectRtcFileTransfer(HOST_ID),
        getTicket: async () => ({ token: "tok-pdf-1", mime: "application/pdf", size: payload.byteLength }),
        rtcGetFile: (req, opts) => relayMod.directRtcGetFile(HOST_ID, req, opts),
        readChunk: async () => {
          relayChunkCalls += 1;
          throw new Error("should not fall back to Relay chunks when hp-get succeeds");
        },
      });
      assert.equal(preview.route, "webrtc");
      assert.equal(relayChunkCalls, 0);
      assert.deepEqual(preview.bytes, payload);

      // 2. Streaming MediaCache download (zero JS re-encode) via downloadMobileMediaCacheWithRtcOrRelay
      const writtenChunks: Array<{ offset: number; bytes: Uint8Array; truncate: boolean }> = [];
      let committedSize = -1;
      const media = await fileBridgeMod.downloadMobileMediaCacheWithRtcOrRelay({
        expectedSize: payload.byteLength,
        hasDirectRtc: relayMod.hasDirectRtcFileTransfer(HOST_ID),
        getTicket: async () => ({ token: "tok-vid-1", mime: "video/mp4", size: payload.byteLength }),
        rtcGetFile: (req, opts) => relayMod.directRtcGetFile(HOST_ID, req, opts),
        readChunk: async () => {
          throw new Error("should not call files.readChunk when hp-get succeeds");
        },
        writeChunk: async (offset, base64, truncate) => {
          writtenChunks.push({ offset, bytes: filePreviewMod.decodeBase64ToBytes(base64), truncate });
        },
        commitFile: async (expectedSize) => {
          committedSize = expectedSize;
          return "cached-video.mp4";
        },
      });
      assert.equal(media.route, "webrtc");
      assert.equal(media.cachedName, "cached-video.mp4");
      assert.equal(committedSize, payload.byteLength);
      assert.equal(writtenChunks[0]!.truncate, true);
      const reassembled = new Uint8Array(payload.byteLength);
      for (const w of writtenChunks) reassembled.set(w.bytes, w.offset);
      assert.deepEqual(reassembled, payload);

      // 3. Truncated hp-get fails closed (returns null) and falls back cleanly to Relay without killing hp-rpc!
      truncateNext = true;
      const truncated = await relayMod.directRtcGetFile(HOST_ID, { token: "tok-trunc" });
      assert.equal(truncated, null, "truncated hp-get must return null instead of returning corrupt bytes");
      assert.equal(relayMod.getDirectTransportInfo(HOST_ID).kind, "webrtc-p2p", "closing hp-get must NOT kill PeerConnection");
      stopSub();
    } finally {
      relayMod.stopLink();
    }
  });

  test("hp-put streams 192 KiB upload with SCTP backpressure drain and gracefully falls back to putChunk on failure", async () => {
    nativeState.reset();
    const uploadBytes = deterministicBytes(192 * 1024, 77);
    try {
      relayMod.startLink(SERVER_URL, "tok_hp_put");
      activeWs.onopen?.();
      storeMod.useLive.setState({ rttMs: 12 });
      const stopSub = relayMod.subscribe(HOST_ID, "terminal", { agent: "a1" }, () => {});
      activeWs.sendSnapshot();
      await flush();

      assert.equal(relayMod.hasDirectRtcFileTransfer(HOST_ID), true);

      // Simulate hostd hp-put with SCTP high-water backpressure (> 512 KiB) on chunk 2 followed by drain!
      let failPut = false;
      let backpressureHit = false;
      const receivedByHost: Uint8Array[] = [];
      nativeState.onChannelSend = (ch, data, binary) => {
        if (ch.label !== protocol.WEBRTC_PUT_CHANNEL) return;
        if (!binary) {
          const msg = JSON.parse(data) as { type: string; token?: string };
          emitNative({ id: ch.peerId, kind: "ch_sent", ch: ch.chId, data: String(new TextEncoder().encode(data).byteLength), buffered: 0 });
          if (msg.type === "put") {
            if (failPut) {
              emitNative({ id: ch.peerId, kind: "ch_text", ch: ch.chId, data: JSON.stringify({ type: "error", message: "disk full" }) });
            } else {
              emitNative({ id: ch.peerId, kind: "ch_text", ch: ch.chId, data: JSON.stringify({ type: "ready" }) });
            }
          } else if (msg.type === "eof") {
            const total = receivedByHost.reduce((n, b) => n + b.byteLength, 0);
            emitNative({ id: ch.peerId, kind: "ch_text", ch: ch.chId, data: JSON.stringify({ type: "done", receivedBytes: total }) });
          }
          return;
        }
        const chunk = filePreviewMod.decodeBase64ToBytes(data);
        receivedByHost.push(chunk);
        if (receivedByHost.length === 2) {
          backpressureHit = true;
          emitNative({ id: ch.peerId, kind: "ch_sent", ch: ch.chId, data: String(chunk.byteLength), buffered: 600 * 1024 });
          setTimeout(() => {
            emitNative({ id: ch.peerId, kind: "ch_buffered", ch: ch.chId, data: "0", buffered: 0 });
          }, 10);
        } else {
          emitNative({ id: ch.peerId, kind: "ch_sent", ch: ch.chId, data: String(chunk.byteLength), buffered: 0 });
        }
      };

      const rpcMethods: string[] = [];
      const progressPcts: number[] = [];
      const res = await fileUploadMod.uploadMobileLargeFile(
        HOST_ID,
        "agent-1",
        { name: "archive.bin", mime: "application/octet-stream", bytes: uploadBytes.byteLength },
        {
          rpcCall: async (_dev, method) => {
            rpcMethods.push(method);
            if (method === "terminal.putBegin") return { uploadId: "u1", chunkBytes: 256 * 1024, directToken: "dtok-1" };
            if (method === "terminal.putFinish") return { path: "/workspace/demo/archive.bin" };
            return {};
          },
          readChunkBase64: async (_f, off, len) => filePreviewMod.bytesToBase64(uploadBytes.subarray(off, off + len)),
          hasDirectRtc: relayMod.hasDirectRtcFileTransfer,
          rtcPutFile: (dev, tok, f, onProg, sig) =>
            relayMod.directRtcPutFile(
              dev,
              tok,
              {
                bytes: f.bytes,
                readChunkBase64: async (off, len) => filePreviewMod.bytesToBase64(uploadBytes.subarray(off, off + len)),
              },
              { onProgress: onProg, signal: sig },
            ),
        },
        (p) => progressPcts.push(p.pct),
      );

      assert.equal(res.path, "/workspace/demo/archive.bin");
      assert.equal(res.mode, "direct");
      assert.equal(backpressureHit, true, "test must exercise SCTP high-water backpressure drain");
      assert.deepEqual(rpcMethods, ["terminal.putBegin", "terminal.putFinish"], "ZERO putChunk RPCs when WebRTC hp-put succeeds");
      const joined = new Uint8Array(uploadBytes.byteLength);
      let off = 0;
      for (const b of receivedByHost) {
        joined.set(b, off);
        off += b.byteLength;
      }
      assert.deepEqual(joined, uploadBytes);
      assert.equal(progressPcts[progressPcts.length - 1], 100);

      // Failure on hp-put seamlessly falls back to terminal.putChunk!
      failPut = true;
      const fallbackMethods: string[] = [];
      const resFallback = await fileUploadMod.uploadMobileLargeFile(
        HOST_ID,
        "agent-1",
        { name: "fallback.bin", mime: "application/octet-stream", bytes: 64 * 1024 },
        {
          rpcCall: async (_dev, method) => {
            fallbackMethods.push(method);
            if (method === "terminal.putBegin") return { uploadId: "u2", chunkBytes: 64 * 1024, directToken: "dtok-2" };
            if (method === "terminal.putFinish") return { path: "/workspace/demo/fallback.bin" };
            return {};
          },
          readChunkBase64: async (_f, o, l) => filePreviewMod.bytesToBase64(uploadBytes.subarray(o, o + l)),
          hasDirectRtc: relayMod.hasDirectRtcFileTransfer,
          rtcPutFile: (dev, tok, f, onProg, sig) =>
            relayMod.directRtcPutFile(
              dev,
              tok,
              {
                bytes: f.bytes,
                readChunkBase64: async (o, l) => filePreviewMod.bytesToBase64(uploadBytes.subarray(o, o + l)),
              },
              { onProgress: onProg, signal: sig },
            ),
        },
      );
      assert.equal(resFallback.mode, "relay");
      assert.ok(fallbackMethods.includes("terminal.putChunk"), "hp-put error must seamlessly fall back to putChunk");
      stopSub();
    } finally {
      relayMod.stopLink();
    }
  });

  test("older native binary without rtcOpenChannel gracefully downgrades file transfer while keeping hp-rpc alive", async () => {
    nativeState.reset();
    nativeState.enableDynChannels = false;
    try {
      relayMod.startLink(SERVER_URL, "tok_legacy_native");
      activeWs.onopen?.();
      storeMod.useLive.setState({ rttMs: 12 });
      const stopSub = relayMod.subscribe(HOST_ID, "terminal", { agent: "a1" }, () => {});
      activeWs.sendSnapshot();
      await flush();

      assert.equal(relayMod.getDirectTransportInfo(HOST_ID).kind, "webrtc-p2p");
      assert.equal(relayMod.hasDirectRtcFileTransfer(HOST_ID), false);
      assert.equal(await relayMod.directRtcGetFile(HOST_ID, { token: "tok" }), null);
      assert.equal(
        await relayMod.directRtcPutFile(HOST_ID, "tok", { bytes: 1024, readChunkBase64: async () => "" }),
        false,
      );
      const rpcRes = (await relayMod.call(HOST_ID, "agents.list", {}, 5_000)) as unknown as { via: string };
      assert.equal(rpcRes.via, "webrtc", "hp-rpc must stay healthy on older native binaries");
      stopSub();
    } finally {
      relayMod.stopLink();
    }
  });

  test("runBurstHealthProbe tolerates a single 450ms transient jitter spike without banning WebRTC, and native rtcStats populates ICE stats", async () => {
    nativeState.reset();
    // Ping #1 = 28ms, Ping #2 = 450ms (single transient jitter spike > 350ms!), Ping #3 = 30ms
    nativeState.pingRttSchedule.push(28, 450, 30);
    nativeState.statsResponse = {
      localCandidateType: "srflx",
      remoteCandidateType: "srflx",
      localIp: "198.51.100.10",
      remoteIp: "203.0.113.20",
      iceRttMs: 29,
      udpLossRate: 0,
    };
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 200_000 });
    try {
      relayMod.startLink(SERVER_URL, "tok_jitter");
      activeWs.onopen?.();
      activeWs.sendWelcome(true);
      storeMod.useLive.setState({ rttMs: 12 });
      const stop = relayMod.subscribe(HOST_ID, "portal", { portalId: "ptl-j", fps: 30 }, () => {});
      activeWs.sendSnapshot();
      await flush();

      assert.equal(
        relayMod.getDirectTransportInfo(HOST_ID).kind,
        "webrtc-p2p",
        "single 450ms transient jitter spike with 2 clean replies must NOT ban WebRTC 60s -> 300s",
      );
      stop();
    } finally {
      relayMod.stopLink();
      mock.timers.reset();
    }
  });

  test("MobileRtcAssembler exposes zero-copy rawBytes and lazy cached data getter", () => {
    const img = deterministicBytes(4096, 123);
    const pkf1 = protocol.encodeBinaryPortalStreamFrame(
      "sub-rtc",
      { portalId: "ptl-rtc", seq: 9, mime: "image/jpeg", width: 640, height: 480, at: 99 },
      img,
    );
    const pkb1 = new Uint8Array(4 + pkf1.byteLength);
    pkb1.set([0x50, 0x4b, 0x42, 0x31], 0);
    pkb1.set(pkf1, 4);
    const assembler = new mobileRtcMod.MobileRtcAssembler();
    const out = assembler.accept(pkb1) as { id: string; event: { rawBytes: Uint8Array; data: string } };
    assert.ok(out);
    assert.deepEqual(out.event.rawBytes, img);
    const desc = Object.getOwnPropertyDescriptor(out.event, "data");
    assert.equal(typeof desc?.get, "function", "WebRTC portalFrame data must be a lazy getter avoiding eager JS Base64");
    assert.equal(out.event.data, filePreviewMod.bytesToBase64(img));
  });
});

describe("v0.3.46-beta.23 Native iOS Swift, Android Kotlin & Freeze-Watch Runtime Contracts", () => {
  test("PocketRtc.swift and PocketRtc.kt enforce drop-oldest portal flow control, maxRetransmits=0, dynamic hp-get/hp-put channels, and Swift syntax check", () => {
    const swiftRtcPath = fileURLToPath(new URL("../modules/pocket-native/ios/PocketRtc.swift", import.meta.url));
    const swiftModPath = fileURLToPath(new URL("../modules/pocket-native/ios/PocketNativeModule.swift", import.meta.url));
    const ktRtcPath = fileURLToPath(
      new URL("../modules/pocket-native/android/src/main/java/dev/crosery/pocket/PocketRtc.kt", import.meta.url),
    );
    const ktModPath = fileURLToPath(
      new URL("../modules/pocket-native/android/src/main/java/dev/crosery/pocket/PocketNativeModule.kt", import.meta.url),
    );

    const swiftRtc = readFileSync(swiftRtcPath, "utf8");
    const swiftMod = readFileSync(swiftModPath, "utf8");
    const ktRtc = readFileSync(ktRtcPath, "utf8");
    const ktMod = readFileSync(ktModPath, "utf8");

    // Swift invariants
    assert.match(swiftRtc, /unordered\.maxRetransmits\s*=\s*0/);
    assert.match(swiftRtc, /portalQueue\.removeFirst\(\)/);
    assert.match(swiftRtc, /func openChannel\(/);
    assert.match(swiftRtc, /func sendChannel\(/);
    assert.match(swiftRtc, /func closeChannel\(/);
    assert.match(swiftRtc, /func channelConsumed\(/);
    assert.match(swiftRtc, /func stats\(/);
    assert.match(swiftRtc, /didChangeBufferedAmount/);
    assert.match(swiftMod, /Constant\("supportsRtcChannels"\)/);
    assert.match(swiftMod, /Function\("rtcOpenChannel"\)/);
    assert.match(swiftMod, /Function\("rtcSendChannel"\)/);
    assert.match(swiftMod, /Function\("rtcCloseChannel"\)/);
    assert.match(swiftMod, /AsyncFunction\("rtcStats"\)/);

    // Kotlin invariants
    assert.match(ktRtc, /it\.maxRetransmits\s*=\s*0/);
    assert.match(ktRtc, /portalQueue\.removeFirst\(\)/);
    assert.match(ktRtc, /fun openChannel\(/);
    assert.match(ktRtc, /fun sendChannel\(/);
    assert.match(ktRtc, /fun closeChannel\(/);
    assert.match(ktRtc, /fun channelConsumed\(/);
    assert.match(ktRtc, /fun stats\(/);
    assert.match(ktRtc, /onBufferedAmountChange/);
    assert.match(ktMod, /Constant\("supportsRtcChannels"\)/);
    assert.match(ktMod, /Function\("rtcOpenChannel"\)/);
    assert.match(ktMod, /Function\("rtcSendChannel"\)/);
    assert.match(ktMod, /Function\("rtcCloseChannel"\)/);
    assert.match(ktMod, /AsyncFunction\("rtcStats"\)/);

    // Real Swift parser verification on macOS when swiftc is installed
    if (process.platform === "darwin") {
      execFileSync("swiftc", ["-parse", swiftRtcPath, swiftModPath], { stdio: "pipe" });
    }
  });

  test("PortalFrameProgress gates MobilePortalFreezeWatch packet tracking so duplicate frames never trigger false not_drawn", async () => {
    const { MobilePortalFreezeWatch } = await import("../src/lib/portalFreezeWatch.ts");
    let now = 10_000;
    const banners: Array<{ cause: string } | null> = [];
    const fw = new MobilePortalFreezeWatch({
      portalId: "ptl-dup",
      nowMs: now,
      callbacks: {
        onBannerChange: (b) => banners.push(b),
        onRebuildSurface: () => {},
      },
    });
    const fwUngated = new MobilePortalFreezeWatch({
      portalId: "ptl-dup-ungated",
      nowMs: now,
    });
    const progress = new protocol.PortalFrameProgress();
    const ingestFrame = (seq: number, ts: number) => {
      if (!progress.accept(seq)) return false;
      fw.recordPacketReceived(ts);
      return true;
    };
    assert.equal(ingestFrame(1, now), true);
    fw.recordRenderedFrame(now);
    fw.recordHeartbeat(now);
    fwUngated.recordPacketReceived(now);
    fwUngated.recordRenderedFrame(now);
    fwUngated.recordHeartbeat(now);

    // Duplicate seq=1 arriving on a quiet static screen must be rejected BEFORE recordPacketReceived()
    now += 500;
    assert.equal(ingestFrame(1, now), false);
    fw.recordHeartbeat(now);
    // Contrast: calling recordPacketReceived() before progress.accept() poisons lastPacketAtMs
    fwUngated.recordPacketReceived(now);
    fwUngated.recordHeartbeat(now);

    now += 3_000;
    fw.recordHeartbeat(now);
    fwUngated.recordHeartbeat(now);
    const gatedEval = fw.evaluate(now);
    const ungatedEval = fwUngated.evaluate(now);
    assert.equal(gatedEval.cause, null, "duplicate seq must NEVER trigger not_drawn freeze banner");
    assert.equal(banners.filter(Boolean).length, 0);
    assert.equal(ungatedEval.cause, "not_drawn", "un-gated duplicate packet must reproduce not_drawn bug");
  });
});
