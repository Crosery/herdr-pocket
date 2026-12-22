/**
 * Permanent Regression & High-Concurrency Chaos Suite (`v0.3.46-beta.9` Track 1 / `TICK-B9-XFER`):
 * Cross-Host P2P Fast File Preview/Transfer + Cross-Host HTML Instant Preview (up to 32 MiB) +
 * Healthy WebRTC Zero-False-Kill + `PortalViewerModal` Modal HTML Compatibility.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import {
  WEBRTC_GET_CHANNEL,
  type PortalFileTicket,
  type RpcMethod,
} from "@herdr-pocket/protocol";
import {
  DirectError,
  DirectLink,
  MAX_WEBRTC_PARTIALS_BYTES,
  RPC_MAX_PARTIAL_BYTES,
  WEBRTC_ACTIVE_RX_PONG_EXTRA_PROBES,
  WEBRTC_BIDIRECTIONAL_STALE_MS,
  WEBRTC_FAST_CHANNEL,
  WEBRTC_FILE_TRANSFER_METHODS,
  WEBRTC_GET_FILE_IDLE_TIMEOUT_MS,
  WEBRTC_GET_FILE_OPEN_TIMEOUT_MS,
  WEBRTC_LONG_SERVER_METHODS,
  WEBRTC_LOSS_DEGRADE_THRESHOLD,
  WEBRTC_PING_MS,
  WEBRTC_PONG_WAIT_MS,
  splitWebRtcRpcPayload,
} from "../src/lib/direct.ts";
import {
  DIRECT_STALL_BACKOFF_MAX_MS,
  RELAY_FAILOVER_LONG_RPC_MIN_TIMEOUT_MS,
  RELAY_FAILOVER_MIN_TIMEOUT_MS,
  WEBRTC_STALL_BACKOFF_STEPS_MS,
  computeRelayFailoverTimeoutMs,
  getDirectLink,
  rpcCall,
  startRelayLink,
  stopRelayLink,
} from "../src/lib/relay.ts";
import {
  RELAY_DOWNLOAD_CONCURRENCY,
  receiveRelayFile,
} from "../src/lib/fileFullLoad.ts";
import {
  DIRECT_BINARY_UPLOAD_THRESHOLD_BYTES,
  UPLOAD_CHUNK_MAX_RETRIES,
  UPLOAD_RELAY_CONCURRENCY,
  uploadChunksConcurrent,
} from "../src/lib/uploadLargeFile.ts";
import {
  isIsolatedNativeHtmlPreviewUrl,
  resolveHtmlPreview,
  sanitizeHtmlPreviewTitle,
} from "../src/lib/htmlPreview.ts";
import {
  REMOTE_BUNDLE_HTML_MAX_BYTES,
  REMOTE_MEM_HTML_MAX_BYTES,
  WEBRTC_MEDIA_DIRECT_PREFETCH_MAX_BYTES,
  fetchRemoteHtmlBundleWithFallback,
  loadRemoteTextFileConcurrent,
  resolveRemoteP2pFilePreview,
  shouldRunRemotePreviewResolver,
} from "../src/lib/remoteFileFetch.ts";
import { resolveIsolatedHtmlVisibility } from "../src/lib/isolatedHtmlSurfaceId.ts";
import { liveStore } from "../src/lib/store.ts";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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

interface MockPcHooks {
  deviceId?: string;
  onCreated?: (pc: MockRTCPeerConnection) => void;
  onDataChannelCreated?: (ch: MockRTCDataChannel, pc: MockRTCPeerConnection) => void;
  statsMap?: () => Map<string, Record<string, unknown>>;
}

class MockRTCPeerConnection {
  static hooks: MockPcHooks = {};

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
  allChannels: MockRTCDataChannel[] = [];
  readonly hooks: MockPcHooks;

  constructor() {
    this.hooks = { ...MockRTCPeerConnection.hooks };
    this.hooks.onCreated?.(this);
  }

  createDataChannel(label: string): MockRTCDataChannel {
    const ch = new MockRTCDataChannel(label);
    this.channels.set(label, ch);
    this.allChannels.push(ch);
    this.hooks.onDataChannelCreated?.(ch, this);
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
          device: this.hooks.deviceId ?? "host-remote",
          channels: ["hp-rpc", WEBRTC_FAST_CHANNEL, "hp-bulk"],
        }),
      });
    });
  }

  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    return this.hooks.statsMap ? this.hooks.statsMap() : new Map();
  }

  close(): void {
    this.connectionState = "closed";
    this.iceConnectionState = "closed";
    for (const ch of this.allChannels) {
      ch.readyState = "closed";
    }
  }
}

async function openMockWebRtcLink(opts?: {
  deviceId?: string;
  onDegraded?: (reason: string) => void;
  onClose?: () => void;
  onDataChannelCreated?: (ch: MockRTCDataChannel, pc: MockRTCPeerConnection) => void;
  statsMap?: () => Map<string, Record<string, unknown>>;
}): Promise<{ link: DirectLink; pc: MockRTCPeerConnection; restore: () => void }> {
  const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
  let capturedPc: MockRTCPeerConnection | null = null;
  MockRTCPeerConnection.hooks = {
    deviceId: opts?.deviceId ?? "host-remote",
    onCreated: (pc) => {
      capturedPc = pc;
    },
    onDataChannelCreated: opts?.onDataChannelCreated,
    statsMap: opts?.statsMap,
  };
  (globalThis as Record<string, unknown>).RTCPeerConnection = MockRTCPeerConnection;
  const link = await DirectLink.open(
    opts?.deviceId ?? "host-remote",
    null,
    {
      onStream: () => {},
      onClose: () => opts?.onClose?.(),
      onDegraded: (_l, reason) => opts?.onDegraded?.(reason),
    },
    { signalWebRtc: async () => ({ sdp: "v=0\r\n", peerId: "rtc-test" }) },
  );
  assert.ok(capturedPc);
  const restore = () => {
    link.close();
    if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
    else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
  };
  return { link, pc: capturedPc!, restore };
}

function sendChunkedRpcResultInterleaved(
  dc: MockRTCDataChannel,
  frames: Array<{ chunkId: string; payload: Record<string, unknown> }>,
): void {
  const splitSets = frames.map((f) => ({
    chunkId: f.chunkId,
    parts: splitWebRtcRpcPayload(JSON.stringify(f.payload)),
  }));
  const maxParts = Math.max(...splitSets.map((s) => s.parts.length));
  for (let idx = 0; idx < maxParts; idx += 1) {
    for (const s of splitSets) {
      if (idx < s.parts.length) {
        dc.onmessage?.({
          data: JSON.stringify({
            type: "__chunk",
            id: s.chunkId,
            idx,
            total: s.parts.length,
            part: s.parts[idx],
          }),
        });
      }
    }
  }
}

describe("TICK-B9-XFER: Cross-Host P2P File/HTML Preview, Healthy WebRTC & Modal Compatibility", () => {
  test("Regression 1 [P0-1]: WebRTC __chunk 48 MiB budget handles 4x1 MiB + 2x2 MiB concurrent chunks + 10 MiB HTML with 0 eviction, and rejects >32 MiB bomb immediately without silent hang", async () => {
    assert.equal(MAX_WEBRTC_PARTIALS_BYTES, 48 * 1024 * 1024);
    assert.equal(RPC_MAX_PARTIAL_BYTES, 32 * 1024 * 1024);

    const { link, pc, restore } = await openMockWebRtcLink({ deviceId: "host-chunk-test" });
    try {
      const rpcDc = pc.channels.get("hp-rpc")!;
      const capturedIds: string[] = [];
      rpcDc.onSend = (raw) => {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as { type?: string; id?: string; t?: number };
        if (msg.type === "ping") {
          rpcDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: msg.t ?? Date.now() }) });
        } else if (msg.type === "rpc" && msg.id) {
          capturedIds.push(msg.id);
        }
      };

      // (a) Interleave 4 x 1 MiB base64 `files.readChunk` (~10.67 MiB UTF-16 total) simultaneously
      const fourPayloads = Array.from({ length: 4 }, (_, i) =>
        Buffer.alloc(1024 * 1024, 0x41 + i).toString("base64"),
      );
      const fourPromises = fourPayloads.map((_, i) =>
        link.call("files.readChunk", { path: "big.bin", offset: i * 1024 * 1024, length: 1024 * 1024 }, 10_000),
      );
      assert.equal(capturedIds.length, 4);
      sendChunkedRpcResultInterleaved(
        rpcDc,
        fourPayloads.map((base64, i) => ({
          chunkId: `c4x1-${i}`,
          payload: { type: "rpc_result", id: capturedIds[i], result: { base64, offset: i * 1024 * 1024 } },
        })),
      );
      const fourResults = (await Promise.all(fourPromises)) as Array<{ base64: string; offset: number }>;
      for (let i = 0; i < 4; i += 1) {
        assert.equal(fourResults[i]!.base64, fourPayloads[i]);
      }

      // (b) Interleave 2 x 2 MiB base64 `files.readChunk` (~10.67 MiB UTF-16 total) simultaneously
      capturedIds.length = 0;
      const twoPayloads = Array.from({ length: 2 }, (_, i) =>
        Buffer.alloc(2 * 1024 * 1024, 0x61 + i).toString("base64"),
      );
      const twoPromises = twoPayloads.map((_, i) =>
        link.call("files.readChunk", { path: "big2.bin", offset: i * 2 * 1024 * 1024, length: 2 * 1024 * 1024 }, 10_000),
      );
      assert.equal(capturedIds.length, 2);
      sendChunkedRpcResultInterleaved(
        rpcDc,
        twoPayloads.map((base64, i) => ({
          chunkId: `c2x2-${i}`,
          payload: { type: "rpc_result", id: capturedIds[i], result: { base64, offset: i * 2 * 1024 * 1024 } },
        })),
      );
      const twoResults = (await Promise.all(twoPromises)) as Array<{ base64: string }>;
      assert.equal(twoResults[0]!.base64, twoPayloads[0]);
      assert.equal(twoResults[1]!.base64, twoPayloads[1]);

      // (c) Single 10 MiB HTML `portal.bundleHtml` (~20 MiB UTF-16) reassembles cleanly
      capturedIds.length = 0;
      const tenMbHtml = `<!doctype html><html><head><title>10MB Report</title></head><body>${"H".repeat(10 * 1024 * 1024)}</body></html>`;
      const htmlPromise = link.call("portal.bundleHtml", { path: "report.html" }, 10_000);
      assert.equal(capturedIds.length, 1);
      sendChunkedRpcResultInterleaved(rpcDc, [
        {
          chunkId: "html-10mb",
          payload: { type: "rpc_result", id: capturedIds[0], result: { html: tenMbHtml, title: "10MB Report" } },
        },
      ]);
      const htmlRes = (await htmlPromise) as { html: string; title: string };
      assert.equal(htmlRes.html.length, tenMbHtml.length);
      assert.equal(htmlRes.html, tenMbHtml);
      assert.equal(link.getLastDroppedChunkError(), null, "healthy transfers must produce 0 dropped chunks");

      // (d) Adversarial >32 MiB UTF-16 single-entry memory bomb MUST be bounded & reject pending RPC immediately (never hang!)
      capturedIds.length = 0;
      const bombRpc = link.call("portal.bundleHtml", { path: "bomb.html" }, 15_000);
      assert.equal(capturedIds.length, 1);
      const bombRpcId = capturedIds[0]!;
      const chunkPayload = "B".repeat(1024 * 1024); // 2 MiB UTF-16 per chunk
      const t0 = Date.now();
      // Chunk 0 carries rpc_result header with id, followed by 17 x 2 MiB UTF-16 chunks (>32 MiB cap)
      rpcDc.onmessage?.({
        data: JSON.stringify({
          type: "__chunk",
          id: "bomb-id",
          idx: 0,
          total: 20,
          part: `{"type":"rpc_result","id":"${bombRpcId}","result":{"html":"${chunkPayload}`,
        }),
      });
      for (let idx = 1; idx <= 17; idx += 1) {
        rpcDc.onmessage?.({
          data: JSON.stringify({
            type: "__chunk",
            id: "bomb-id",
            idx,
            total: 20,
            part: chunkPayload,
          }),
        });
      }
      await assert.rejects(
        () => bombRpc,
        (err: unknown) => err instanceof DirectError && err.code === "offline",
        "oversized __chunk bomb must reject pending RPC immediately instead of hanging 15s",
      );
      assert.ok(Date.now() - t0 < 1_000, "bomb rejection must happen immediately without waiting for RPC timeout");
      const dropInfo = link.getLastDroppedChunkError();
      assert.ok(dropInfo);
      assert.equal(dropInfo.id, "bomb-id");
      assert.equal(dropInfo.rpcId, bombRpcId);
      assert.equal(dropInfo.reason, "entry-cap-exceeded");

      // (e) [QA P1-3] Adversarial `total > MAX_WEBRTC_CHUNK_PARTS` (2049) MUST extract rpcId from idx=0 and reject pending RPC immediately (0 silent hang!)
      capturedIds.length = 0;
      const tooManyPartsRpc = link.call("portal.bundleHtml", { path: "many-parts.html" }, 15_000);
      assert.equal(capturedIds.length, 1);
      const tooManyRpcId = capturedIds[0]!;
      const tMany = Date.now();
      rpcDc.onmessage?.({
        data: JSON.stringify({
          type: "__chunk",
          id: "many-parts-id",
          idx: 0,
          total: 2049,
          part: `{"type":"rpc_result","id":"${tooManyRpcId}","result":{"html":"<html>`,
        }),
      });
      await assert.rejects(
        () => tooManyPartsRpc,
        (err: unknown) => err instanceof DirectError && err.code === "offline",
        "total > MAX_WEBRTC_CHUNK_PARTS MUST reject pending RPC immediately instead of hanging 15s",
      );
      assert.ok(Date.now() - tMany < 1_000, "too-many-parts rejection must happen immediately without waiting 15s");
      const manyDropInfo = link.getLastDroppedChunkError();
      assert.ok(manyDropInfo);
      assert.equal(manyDropInfo.id, "many-parts-id");
      assert.equal(manyDropInfo.rpcId, tooManyRpcId);
      assert.equal(manyDropInfo.reason, "too-many-parts");
    } finally {
      restore();
    }
  });

  test("Regression 2 [P0-1]: Relay failover timeout never starves to 3s (enforces 12s standard / 20s long RPC floor)", () => {
    assert.equal(RELAY_FAILOVER_MIN_TIMEOUT_MS, 12_000);
    assert.equal(RELAY_FAILOVER_LONG_RPC_MIN_TIMEOUT_MS, 20_000);

    // Standard RPC after 15s direct timeout -> strictly >= 12s (never 3s!)
    const stdTimeout = computeRelayFailoverTimeoutMs({
      method: "files.list",
      requestedTimeoutMs: 15_000,
      directElapsedMs: 15_020,
      timerThrottled: false,
    });
    assert.equal(stdTimeout, 12_000);

    // Long server RPCs (`portal.bundleHtml`, `files.readChunk`, `portal.fileTicket`, `terminal.putChunk`, `files.write`) -> strictly >= 20s!
    for (const method of [
      "portal.bundleHtml",
      "portal.fileTicket",
      "files.read",
      "files.readChunk",
      "terminal.put",
      "terminal.putBegin",
      "terminal.putChunk",
      "terminal.putFinish",
      "files.write",
    ] as RpcMethod[]) {
      const longTimeout = computeRelayFailoverTimeoutMs({
        method,
        requestedTimeoutMs: 15_000,
        directElapsedMs: 14_900,
        timerThrottled: false,
      });
      assert.equal(longTimeout, 20_000, `${method} must get at least 20s on Relay failover`);

      const throttledLong = computeRelayFailoverTimeoutMs({
        method,
        requestedTimeoutMs: 15_000,
        directElapsedMs: 30_000,
        timerThrottled: true,
      });
      assert.equal(throttledLong, 20_000, `${method} under timer throttling must still get >= 20s`);
    }

    // Larger requested timeout with plenty of remaining budget preserves remaining budget
    const generous = computeRelayFailoverTimeoutMs({
      method: "portal.bundleHtml",
      requestedTimeoutMs: 45_000,
      directElapsedMs: 5_000,
      timerThrottled: false,
    });
    assert.equal(generous, 40_000);
  });

  test("Regression 3 [P0-2]: File/transfer RPCs + bulk queue >1 MiB never degrade healthy WebRTC; active zero-loss rx avoids false pong-timeout while true blackhole still evicts", async (t) => {
    // 1. Guardrail check on protected constants & method sets
    assert.equal(WEBRTC_PONG_WAIT_MS, 2_500);
    assert.equal(WEBRTC_BIDIRECTIONAL_STALE_MS, WEBRTC_PING_MS + WEBRTC_PONG_WAIT_MS);
    assert.equal(WEBRTC_ACTIVE_RX_PONG_EXTRA_PROBES, 1);
    assert.equal(DIRECT_STALL_BACKOFF_MAX_MS, 5 * 60_000);
    assert.deepEqual([...WEBRTC_STALL_BACKOFF_STEPS_MS], [60_000, 300_000, 900_000, 1_800_000]);

    for (const m of [
      "portal.bundleHtml",
      "portal.fileTicket",
      "terminal.put",
      "terminal.putBegin",
      "terminal.putChunk",
      "terminal.putFinish",
      "files.write",
    ] as RpcMethod[]) {
      assert.equal(WEBRTC_LONG_SERVER_METHODS.has(m), true, `${m} must be in WEBRTC_LONG_SERVER_METHODS`);
    }
    assert.equal(WEBRTC_LONG_SERVER_METHODS.has("terminal.input"), false, "terminal.input must NEVER be in WEBRTC_LONG_SERVER_METHODS");
    assert.equal(WEBRTC_LONG_SERVER_METHODS.has("portal.list"), false, "portal.list must NEVER be in WEBRTC_LONG_SERVER_METHODS");
    for (const m of ["portal.fileTicket", "portal.bundleHtml", "files.read", "files.readChunk"] as RpcMethod[]) {
      assert.equal(WEBRTC_FILE_TRANSFER_METHODS.has(m), true);
    }

    // 2. 2,000ms slow responses on file/put RPCs + >1 MiB bulkQueueBytes in pong -> 0 slowRpcCount, 0 degradation!
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 6, 1) });
    const degradedReasons: string[] = [];
    const { link, pc, restore } = await openMockWebRtcLink({
      deviceId: "host-healthy-bulk",
      onDegraded: (reason) => degradedReasons.push(reason),
    });
    try {
      const rpcDc = pc.channels.get("hp-rpc")!;
      const fastDc = pc.channels.get(WEBRTC_FAST_CHANNEL)!;
      const pendingRpcIds: string[] = [];
      rpcDc.onSend = (raw) => {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as { type?: string; id?: string; t?: number };
        if (msg.type === "ping") {
          // Host reports 0 interactive queueBytes and 2 MiB separate bulkQueueBytes
          rpcDc.onmessage?.({
            data: JSON.stringify({
              type: "pong",
              t: msg.t ?? Date.now(),
              queueBytes: 0,
              bulkQueueBytes: 2 * 1024 * 1024,
            }),
          });
        } else if (msg.type === "rpc" && msg.id) {
          pendingRpcIds.push(msg.id);
        }
      };

      // Trigger pong with >1 MiB bulk queue and 0 interactive queue
      rpcDc.onmessage?.({
        data: JSON.stringify({
          type: "pong",
          t: Date.now() - 25,
          queueBytes: 0,
          bulkQueueBytes: 2 * 1024 * 1024,
        }),
      });
      assert.equal(link.isDegradedForInteractive(15), false, "bulkQueueBytes > 1 MiB must not degrade interactive");
      assert.equal(link.isDegradedForFileTransfer(), false);
      assert.equal(degradedReasons.length, 0);

      // Slow 2,000ms file/upload RPCs must NOT trigger slowRpcCount or degrade WebRTC
      for (const method of ["portal.bundleHtml", "portal.fileTicket", "terminal.putChunk", "files.write"] as RpcMethod[]) {
        pendingRpcIds.length = 0;
        const callPromise = link.call(method, { path: "demo.html" }, 10_000);
        assert.equal(pendingRpcIds.length, 1);
        clock.tick(2_000);
        rpcDc.onmessage?.({
          data: JSON.stringify({ type: "rpc_result", id: pendingRpcIds[0], result: { ok: true } }),
        });
        await callPromise;
      }
      assert.equal(link.getQualitySnapshot(15).slowRpcCount, 0, "file/upload RPCs must never increment slowRpcCount");
      assert.equal(link.isDegradedForInteractive(15), false);
      assert.deepEqual(degradedReasons, []);

      // 3. Active zero-loss downstream data flow protects against false [pong-timeout] (1 bounded staggered re-probe),
      //    while a true blackhole (no pong even after the 1 bounded re-probe) STILL evicts cleanly!
      let dropPongs = true;
      rpcDc.onSend = (raw) => {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as { type?: string; t?: number };
        if (msg.type === "ping" && !dropPongs) {
          rpcDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: msg.t ?? Date.now(), queueBytes: 0 }) });
        }
      };
      fastDc.onSend = (raw) => {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as { type?: string; t?: number };
        if (msg.type === "ping" && !dropPongs) {
          fastDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: msg.t ?? Date.now(), queueBytes: 0 }) });
        }
      };

      // Advance fake clock past previous pong timestamp before starting a fresh ping cycle
      clock.tick(50);

      // Trigger first ping manually and stream active downstream frames every 1000ms while pongs are delayed
      link.pingNow();
      // Miss #1 (2500 + 250 = 2750ms) -> retries
      clock.tick(1_200);
      rpcDc.onmessage?.({ data: JSON.stringify({ type: "stream_event", id: "s1", event: { kind: "tick" } }) });
      clock.tick(1_600);
      assert.equal(link.open, true, "1st missed pong must retry");

      // Miss #2 during active zero-loss downstream rx -> triggers strictly 1 bounded staggered re-probe (NOT evicted!)
      clock.tick(1_200);
      rpcDc.onmessage?.({ data: JSON.stringify({ type: "stream_event", id: "s1", event: { kind: "tick" } }) });
      clock.tick(1_600);
      assert.equal(link.open, true, "active zero-loss downstream data must defer false pong-timeout by 1 bounded re-probe");

      // If pong arrives during that bounded re-probe -> link recovers completely!
      dropPongs = false;
      rpcDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: Date.now() - 20, queueBytes: 0 }) });
      assert.equal(link.open, true);

      // Now simulate a TRUE one-way blackhole (uplink dead, pongs NEVER return even with downstream frames):
      // Must STILL evict deterministically within bounded rounds (2 misses + 1 bounded re-probe = 8.25s, never infinite)!
      clock.tick(50);
      dropPongs = true;
      const blackholeStart = Date.now();
      link.pingNow();
      for (let step = 0; step < 40 && link.open; step += 1) {
        clock.tick(250);
        if (link.open && step % 4 === 3) {
          rpcDc.onmessage?.({ data: JSON.stringify({ type: "stream_event", id: "s1", event: { kind: "tick" } }) });
        }
      }
      const evictElapsedMs = Date.now() - blackholeStart;
      assert.equal(link.open, false, "true blackhole MUST still evict within bounded cycles (zero infinite grace)");
      assert.equal(link.wasEvictedForStall, true);
      assert.ok(evictElapsedMs <= 9_000, `expected bounded eviction <= 9s, took ${evictElapsedMs}ms`);
    } finally {
      restore();
      clock.reset();
    }
  });

  test("Regression 3b [P0-2]: SocketClient keeps file-transfer RPCs on healthy WebRTC even when interactive quality gate is degraded, and degrades to Relay on >=2% UDP loss", async () => {
    const savedWs = globalThis.WebSocket;
    const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
    const savedWindow = (globalThis as Record<string, unknown>).window;
    const savedDocument = (globalThis as Record<string, unknown>).document;

    let relayWs: FakeRelayWs | null = null;
    const relayMethods: string[] = [];
    const webrtcMethods: string[] = [];
    let simulatedStats = new Map<string, Record<string, unknown>>();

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
        const f = JSON.parse(raw) as { type?: string; id?: string; method?: string; t?: number };
        if (f.type === "ping") {
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t }) }));
          return;
        }
        if (f.type === "rpc" && f.id && f.method) {
          relayMethods.push(f.method);
          if (f.method === "direct.offer") {
            queueMicrotask(() =>
              this.onmessage?.({
                data: JSON.stringify({
                  type: "rpc_result",
                  id: f.id,
                  result: { port: 0, addrs: [], ticket: "", key: "", expiresAt: Date.now() + 60_000 },
                }),
              }),
            );
            return;
          }
          if (f.method === "webrtc.offer") {
            queueMicrotask(() =>
              this.onmessage?.({
                data: JSON.stringify({
                  type: "rpc_result",
                  id: f.id,
                  result: { sdp: "v=0\r\n", peerId: "peer-route" },
                }),
              }),
            );
            return;
          }
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                type: "rpc_result",
                id: f.id,
                result: { via: "relay", method: f.method, spaces: [] },
              }),
            }),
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

    let lastPc: MockRTCPeerConnection | null = null;
    MockRTCPeerConnection.hooks = {
      deviceId: "host-route",
      statsMap: () => simulatedStats,
      onCreated: (pc) => {
        lastPc = pc;
        queueMicrotask(() => {
          const rpcDc = pc.channels.get("hp-rpc");
          if (rpcDc) {
            rpcDc.onSend = (raw) => {
              if (typeof raw !== "string") return;
              const f = JSON.parse(raw) as { type?: string; id?: string; method?: string; t?: number };
              if (f.type === "ping") {
                queueMicrotask(() =>
                  rpcDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t ?? Date.now(), queueBytes: 0 }) }),
                );
              } else if (f.type === "rpc" && f.id && f.method) {
                webrtcMethods.push(f.method);
                queueMicrotask(() =>
                  rpcDc.onmessage?.({
                    data: JSON.stringify({
                      type: "rpc_result",
                      id: f.id,
                      result: { via: "webrtc", method: f.method, spaces: [] },
                    }),
                  }),
                );
              }
            };
          }
        });
      },
    };

    (globalThis as unknown as { WebSocket: typeof FakeRelayWs }).WebSocket = FakeRelayWs;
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
      startRelayLink("https://pocket.example.com", "tok-route");
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(relayWs);
      liveStore.set({ rttMs: 13 });
      relayWs!.push({
        type: "snapshot",
        devices: [{ id: "host-route", name: "RemoteMac", kind: "host", platform: "darwin", online: true }],
        agents: [],
      });
      await new Promise((r) => setTimeout(r, 120));

      const link = getDirectLink("host-route");
      assert.ok(link?.open);
      assert.ok(lastPc);

      // Simulate interactive congestion on host (>32 KiB interactive queueBytes) while UDP loss is 0%:
      // Interactive RPC (`files.list`) degrades to Relay, while file transfers (`portal.fileTicket`, `files.readChunk`, `portal.bundleHtml`) STAY on WebRTC!
      const rpcDc = lastPc!.channels.get("hp-rpc")!;
      rpcDc.onmessage?.({
        data: JSON.stringify({ type: "pong", t: Date.now() - 52, queueBytes: 48 * 1024 }),
      });
      assert.equal(link.isDegradedForInteractive(13), true);
      assert.equal(link.isDegradedForFileTransfer(), false);

      relayMethods.length = 0;
      webrtcMethods.length = 0;

      const listRes = (await rpcCall("host-route", "files.list", { path: "/" } as never, 2_000)) as { via?: string };
      assert.equal(listRes.via, "relay", "interactive files.list must protect latency over Relay when interactive is congested");

      for (const m of ["portal.fileTicket", "files.read", "files.readChunk", "portal.bundleHtml"] as RpcMethod[]) {
        const res = (await rpcCall("host-route", m, { path: "/demo.html" } as never, 2_000)) as { via?: string };
        assert.equal(res.via, "webrtc", `${m} must stay on open zero-loss WebRTC P2P`);
      }
      assert.deepEqual(webrtcMethods, ["portal.fileTicket", "files.read", "files.readChunk", "portal.bundleHtml"]);

      // Now inject real high UDP loss (>= WEBRTC_LOSS_DEGRADE_THRESHOLD = 2%) -> file transfers degrade cleanly to Relay!
      simulatedStats = new Map([
        [
          "pair-loss",
          {
            type: "candidate-pair",
            nominated: true,
            state: "succeeded",
            currentRoundTripTime: 0.05,
            requestsSent: 20,
            responsesReceived: 18, // 10% loss >= 2%
          },
        ],
      ]);
      await (link as unknown as { sampleWebRtcStats: () => Promise<void> }).sampleWebRtcStats();
      assert.ok(link.getQualitySnapshot(13).udpLossRate >= WEBRTC_LOSS_DEGRADE_THRESHOLD);
      assert.equal(link.isDegradedForFileTransfer(), true);

      webrtcMethods.length = 0;
      const lossRes = (await rpcCall("host-route", "portal.fileTicket", { path: "/demo.html" } as never, 2_000)) as { via?: string };
      assert.equal(lossRes.via, "relay", "high-loss WebRTC (>=2%) must fall back file RPCs to Relay");
      assert.deepEqual(webrtcMethods, []);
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

  test("Regression 4 [P0-3]: DirectLink.getFile() handles normal transfer, idle blackhole timeout release, and AbortSignal cancellation", async () => {
    assert.equal(WEBRTC_GET_FILE_OPEN_TIMEOUT_MS, 6_000);
    assert.equal(WEBRTC_GET_FILE_IDLE_TIMEOUT_MS, 15_000);

    let mode: "normal" | "idle-stall" | "abort-stall" = "normal";
    const createdGetChannels: MockRTCDataChannel[] = [];
    const { link, restore } = await openMockWebRtcLink({
      deviceId: "host-getfile",
      onDataChannelCreated: (ch) => {
        if (ch.label !== WEBRTC_GET_CHANNEL) return;
        createdGetChannels.push(ch);
        queueMicrotask(() => {
          ch.onopen?.();
        });
        ch.onSend = () => {
          if (mode === "normal") {
            queueMicrotask(() => {
              ch.onmessage?.({ data: JSON.stringify({ type: "meta", mime: "text/html", size: 11 }) });
              ch.onmessage?.({ data: new TextEncoder().encode("hello ").buffer });
              ch.onmessage?.({ data: new TextEncoder().encode("world").buffer });
              ch.onmessage?.({ data: JSON.stringify({ type: "eof" }) });
            });
          } else if (mode === "idle-stall") {
            queueMicrotask(() => {
              ch.onmessage?.({ data: JSON.stringify({ type: "meta", mime: "video/mp4", size: 1024 * 1024 }) });
              ch.onmessage?.({ data: new Uint8Array([1, 2, 3, 4]).buffer });
              // Stalls forever without eof!
            });
          } else if (mode === "abort-stall") {
            // Never answers at all
          }
        };
      },
    });

    try {
      // (a) Normal multi-chunk transfer with progress
      const progressLog: Array<[number, number]> = [];
      const normalRes = await link.getFile({ token: "tok-1" }, (loaded, total) => progressLog.push([loaded, total]));
      assert.ok(normalRes);
      assert.equal(normalRes.mime, "text/html");
      assert.equal(normalRes.size, 11);
      assert.equal(await normalRes.blob.text(), "hello world");
      assert.deepEqual(progressLog, [
        [6, 11],
        [11, 11],
      ]);

      // (b) Idle blackhole releases cleanly on timeout and closes dc
      mode = "idle-stall";
      const t0 = Date.now();
      const stalledRes = await link.getFile({ token: "tok-stall" }, undefined, {
        openTimeoutMs: 80,
        idleTimeoutMs: 60,
      });
      const elapsed = Date.now() - t0;
      assert.equal(stalledRes, null, "stalled hp-get must resolve null instead of hanging forever");
      assert.ok(elapsed < 400, `expected fast idle timeout cleanup, took ${elapsed}ms`);
      assert.equal(createdGetChannels.at(-1)?.readyState, "closed", "timed-out hp-get channel must be closed");

      // (c) AbortSignal immediately cancels & closes dc
      mode = "abort-stall";
      const ac = new AbortController();
      const abortT0 = Date.now();
      const pendingAbort = link.getFile({ token: "tok-abort" }, undefined, {
        signal: ac.signal,
        openTimeoutMs: 5_000,
        idleTimeoutMs: 5_000,
      });
      setTimeout(() => ac.abort(), 15);
      const abortedRes = await pendingAbort;
      assert.equal(abortedRes, null);
      assert.ok(Date.now() - abortT0 < 300);
      assert.equal(createdGetChannels.at(-1)?.readyState, "closed", "aborted hp-get channel must be closed");
    } finally {
      restore();
    }
  });

  test("Regression 5 [P0-3/P0-4/P1-1/P1-2]: 19.9 MB HTML WebRTC hp-get priority, pure-Relay 4-concurrent chunk fallback, multiline title sanitize, missing live agent, and Web/H5 CSP blob wrap", async () => {
    assert.equal(WEBRTC_MEDIA_DIRECT_PREFETCH_MAX_BYTES, 64 * 1024 * 1024);
    assert.equal(REMOTE_BUNDLE_HTML_MAX_BYTES, 12 * 1024 * 1024);
    assert.equal(REMOTE_MEM_HTML_MAX_BYTES, 32 * 1024 * 1024);

    // Build a realistic 19.9 MB HTML document with a multiline <title>
    const htmlHeader = "<!doctype html><html><head><title>\n\tHerdr Pocket\r\n  v0.3.46 Delivery Report  \n</title></head><body>";
    const htmlFooter = "</body></html>";
    const targetBytes = Math.floor(19.9 * 1024 * 1024);
    const padLen = targetBytes - Buffer.byteLength(htmlHeader + htmlFooter, "utf8");
    const bigHtml = `${htmlHeader}${"R".repeat(padLen)}${htmlFooter}`;
    const bigHtmlBytes = Buffer.from(bigHtml, "utf8");
    assert.equal(bigHtmlBytes.byteLength, targetBytes);

    const htmlTicket: PortalFileTicket = {
      token: "tkt-19mb",
      entryPath: "docs/reports/v0.3.46-beta.8-delivery-report.html",
      port: 7421,
      addrs: ["192.0.2.10"],
      expiresAt: Date.now() + 60_000,
      mime: "text/html; charset=utf-8",
      size: bigHtmlBytes.byteLength,
      isDir: false,
    };

    // (a) WebRTC P2P priority: 19.9 MB HTML goes directly via WebRTC hp-get (never Relay stream)
    let relayStreamCalls = 0;
    let webrtcGetCalls = 0;
    const p2pHtmlRes = await resolveRemoteP2pFilePreview({
      ticket: htmlTicket,
      fallbackTitle: "v0.3.46-beta.8-delivery-report.html",
      isDirectStreamMedia: false,
      isDirectFetchBinary: false,
      isHtml: true,
      nativeAvailable: true,
      hasHealthyWebRtc: true,
      buildLanHttpUrl: () => null,
      fetchWebRtcFile: async () => {
        webrtcGetCalls += 1;
        return { blob: new Blob([bigHtmlBytes], { type: "text/html" }), mime: "text/html", size: bigHtmlBytes.byteLength };
      },
      requestRelayStreamUrl: async () => {
        relayStreamCalls += 1;
        return "https://pocket.example.com/v1/portal-fs/stream/tok/x";
      },
    });
    assert.equal(p2pHtmlRes.kind, "p2p-html");
    assert.equal(webrtcGetCalls, 1);
    assert.equal(relayStreamCalls, 0);
    assert.equal(p2pHtmlRes.html.length, bigHtml.length);
    assert.equal(p2pHtmlRes.title, "Herdr Pocket v0.3.46 Delivery Report");

    // (a2) Media <= 64 MiB prioritizes WebRTC hp-get BEFORE Relay HTTP stream; > 64 MiB video uses Relay HTTP Range stream!
    let mediaRelayCalls = 0;
    let mediaWebRtcCalls = 0;
    const smallVideoRes = await resolveRemoteP2pFilePreview({
      ticket: { ...htmlTicket, mime: "video/mp4", entryPath: "clip.mp4", size: 20 * 1024 * 1024 },
      fallbackTitle: "clip.mp4",
      isDirectStreamMedia: true,
      isDirectFetchBinary: false,
      isHtml: false,
      nativeAvailable: true,
      hasHealthyWebRtc: true,
      buildLanHttpUrl: () => null,
      fetchWebRtcFile: async () => {
        mediaWebRtcCalls += 1;
        return { blob: new Blob([new Uint8Array(16)], { type: "video/mp4" }), mime: "video/mp4", size: 20 * 1024 * 1024 };
      },
      requestRelayStreamUrl: async () => {
        mediaRelayCalls += 1;
        return "https://pocket.example.com/v1/portal-fs/stream/tok/clip.mp4";
      },
    });
    assert.equal(smallVideoRes.kind, "media-blob");
    assert.equal(mediaWebRtcCalls, 1);
    assert.equal(mediaRelayCalls, 0, "media <= 64 MiB MUST prefer WebRTC hp-get over Relay HTTP stream");

    const hugeVideoRes = await resolveRemoteP2pFilePreview({
      ticket: { ...htmlTicket, mime: "video/mp4", entryPath: "movie.mp4", size: 120 * 1024 * 1024 },
      fallbackTitle: "movie.mp4",
      isDirectStreamMedia: true,
      isDirectFetchBinary: false,
      isHtml: false,
      nativeAvailable: true,
      hasHealthyWebRtc: true,
      buildLanHttpUrl: () => null,
      fetchWebRtcFile: async () => {
        mediaWebRtcCalls += 1;
        return null;
      },
      requestRelayStreamUrl: async () => {
        mediaRelayCalls += 1;
        return "https://pocket.example.com/v1/portal-fs/stream/tok/movie.mp4";
      },
    });
    assert.equal(hugeVideoRes.kind, "stream-url");
    assert.equal(hugeVideoRes.via, "relay-stream");
    assert.equal(mediaWebRtcCalls, 1, "video > 64 MiB must skip full prefetch and stream over HTTP Range");
    assert.equal(mediaRelayCalls, 1);

    // (a3) [P1-2] Web/H5 cross-origin LAN HTTP HTML converts to web-blob-html (zero CSP blank-screen)
    const webLanRes = await resolveRemoteP2pFilePreview({
      ticket: { ...htmlTicket, size: 1024 },
      fallbackTitle: "lan.html",
      isDirectStreamMedia: false,
      isDirectFetchBinary: false,
      isHtml: true,
      nativeAvailable: false,
      currentOrigin: "http://relay.example.com",
      hasHealthyWebRtc: false,
      buildLanHttpUrl: () => "http://198.51.100.20:7421/v1/portal-fs/tkt/lan.html",
      fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "HEAD") return new Response(null, { status: 200 });
        return new Response("<html><head><title>LAN\nDoc</title></head><body>ok</body></html>", { status: 200 });
      }) as typeof fetch,
      fetchWebRtcFile: async () => null,
      requestRelayStreamUrl: async () => null,
    });
    assert.equal(webLanRes.kind, "web-blob-html");
    assert.equal(webLanRes.title, "LAN Doc");
    assert.ok(webLanRes.html.includes("<body>ok</body>"));

    // (a4) [QA P1-4(a)] 12-32 MiB HTML when WebRTC hp-get fails in P2P stage -> sets `webrtcHtmlAttemptedFailed: true`,
    //      and `fetchRemoteHtmlBundleWithFallback` with `prefetchedTicket` + `skipWebRtcHpGet: true` issues
    //      ZERO extra `portal.bundleHtml`, ZERO extra `portal.fileTicket`, and ZERO duplicate `hp-get` calls, jumping straight to 4-concurrent `files.readChunk`!
    let p2pHpGetFailCalls = 0;
    const p2pFailedHtmlRes = await resolveRemoteP2pFilePreview({
      ticket: htmlTicket,
      fallbackTitle: "v0.3.46-beta.8-delivery-report.html",
      isDirectStreamMedia: false,
      isDirectFetchBinary: false,
      isHtml: true,
      nativeAvailable: true,
      hasHealthyWebRtc: true,
      buildLanHttpUrl: () => null,
      fetchWebRtcFile: async () => {
        p2pHpGetFailCalls += 1;
        return null;
      },
      requestRelayStreamUrl: async () => null,
    });
    assert.equal(p2pFailedHtmlRes.kind, "none");
    assert.equal(p2pFailedHtmlRes.webrtcHtmlAttemptedFailed, true);
    assert.equal(p2pHpGetFailCalls, 1);

    let dupBundleCalls = 0;
    let dupTicketCalls = 0;
    let dupHpGetCalls = 0;
    let dedupPeakChunks = 0;
    let dedupInFlight = 0;
    const dedupFallbackRes = await fetchRemoteHtmlBundleWithFallback({
      fallbackTitle: "v0.3.46-beta.8-delivery-report.html",
      knownSize: htmlTicket.size,
      prefetchedTicket: htmlTicket,
      skipWebRtcHpGet: Boolean(p2pFailedHtmlRes.webrtcHtmlAttemptedFailed),
      hasHealthyWebRtc: true,
      callBundleHtml: async () => {
        dupBundleCalls += 1;
        throw new Error("should not call bundleHtml for >12 MiB HTML");
      },
      callFileTicket: async () => {
        dupTicketCalls += 1;
        return htmlTicket;
      },
      fetchWebRtcFile: async () => {
        dupHpGetCalls += 1;
        return null;
      },
      readChunk: async (offset, length) => {
        dedupInFlight += 1;
        if (dedupInFlight > dedupPeakChunks) dedupPeakChunks = dedupInFlight;
        await new Promise((r) => setTimeout(r, 3));
        dedupInFlight -= 1;
        const slice = bigHtmlBytes.subarray(offset, Math.min(bigHtmlBytes.byteLength, offset + length));
        return {
          offset,
          bytes: slice.byteLength,
          size: bigHtmlBytes.byteLength,
          mtime: 1_750_000_000_000,
          mime: "text/html; charset=utf-8",
          base64: slice.toString("base64"),
          eof: offset + slice.byteLength >= bigHtmlBytes.byteLength,
        };
      },
    });
    assert.equal(dupBundleCalls, 0, "knownSize >12 MiB must skip portal.bundleHtml");
    assert.equal(dupTicketCalls, 0, "prefetchedTicket must avoid duplicate portal.fileTicket RPC");
    assert.equal(dupHpGetCalls, 0, "skipWebRtcHpGet must avoid 2nd wasted 6-15s hp-get attempt");
    assert.ok(dedupPeakChunks >= 3, `expected >= 3 concurrent files.readChunk lanes on immediate fallback, got ${dedupPeakChunks}`);
    assert.equal(dedupFallbackRes.via, "relay-chunks");
    assert.equal(dedupFallbackRes.html.length, bigHtml.length);

    // (a5) [QA P1-4(b)] Pure Relay (hasDirectRoute=false) STILL routes remote media (>32 MiB video/audio) to Relay HTTP Range stream!
    assert.equal(
      shouldRunRemotePreviewResolver({
        checkingOwner: false,
        isLocalOwner: false,
        streamError: false,
        effectiveRemoteDeviceId: "host-relay-only",
        hasDirectRoute: false,
        hasRelayStreamAuth: true,
        isDirectStreamMedia: true,
        isDirectFetchBinary: false,
        isHtml: false,
      }),
      true,
      "pure Relay media MUST enter remote preview resolver for Relay HTTP Range streaming",
    );
    assert.equal(
      shouldRunRemotePreviewResolver({
        checkingOwner: false,
        isLocalOwner: false,
        streamError: false,
        effectiveRemoteDeviceId: "host-relay-only",
        hasDirectRoute: false,
        hasRelayStreamAuth: false,
        isDirectStreamMedia: true,
        isDirectFetchBinary: false,
        isHtml: false,
      }),
      false,
      "pure Relay media without Relay auth must not run resolver",
    );
    assert.equal(
      shouldRunRemotePreviewResolver({
        checkingOwner: false,
        isLocalOwner: false,
        streamError: false,
        effectiveRemoteDeviceId: "host-relay-only",
        hasDirectRoute: false,
        hasRelayStreamAuth: true,
        isDirectStreamMedia: false,
        isDirectFetchBinary: false,
        isHtml: true,
      }),
      false,
      "pure Relay HTML without direct route goes directly to htmlKey bundle/chunk path",
    );
    let pureRelayMediaStreamCalls = 0;
    const pureRelayMediaRes = await resolveRemoteP2pFilePreview({
      ticket: null,
      fallbackTitle: "concert-180mb.mp4",
      isDirectStreamMedia: true,
      isDirectFetchBinary: false,
      isHtml: false,
      nativeAvailable: true,
      hasHealthyWebRtc: false,
      buildLanHttpUrl: () => null,
      fetchWebRtcFile: async () => null,
      requestRelayStreamUrl: async () => {
        pureRelayMediaStreamCalls += 1;
        return "https://pocket.example.com/v1/portal-fs/stream/tok-relay/concert-180mb.mp4";
      },
    });
    assert.equal(pureRelayMediaStreamCalls, 1);
    assert.equal(pureRelayMediaRes.kind, "stream-url");
    assert.equal(pureRelayMediaRes.via, "relay-stream");
    assert.equal(pureRelayMediaRes.url, "https://pocket.example.com/v1/portal-fs/stream/tok-relay/concert-180mb.mp4");

    // (b) Pure Relay 19.9 MB HTML: `portal.bundleHtml` rejects with limit -> auto falls back to 4-concurrent `files.readChunk` + `registerMemHtmlPreview`
    let bundleAttempts = 0;
    let inFlightChunks = 0;
    let peakChunks = 0;
    const progressPoints: number[] = [];
    const registeredUrls: string[] = [];

    const relayPreview = await resolveHtmlPreview({
      bundle: () =>
        fetchRemoteHtmlBundleWithFallback({
          fallbackTitle: "v0.3.46-beta.8-delivery-report.html",
          hasHealthyWebRtc: false,
          onProgress: (loaded) => progressPoints.push(loaded),
          callBundleHtml: async () => {
            bundleAttempts += 1;
            throw new Error("超过 HTML 中继预览上限，请用直连或下载查看");
          },
          callFileTicket: async () => htmlTicket,
          readChunk: async (offset, length) => {
            inFlightChunks += 1;
            if (inFlightChunks > peakChunks) peakChunks = inFlightChunks;
            await new Promise((r) => setTimeout(r, 4));
            inFlightChunks -= 1;
            const slice = bigHtmlBytes.subarray(offset, Math.min(bigHtmlBytes.byteLength, offset + length));
            return {
              offset,
              bytes: slice.byteLength,
              size: bigHtmlBytes.byteLength,
              mtime: 1_750_000_000_000,
              mime: "text/html; charset=utf-8",
              base64: slice.toString("base64"),
              eof: offset + slice.byteLength >= bigHtmlBytes.byteLength,
            };
          },
        }),
      register: async (title, html) => {
        assert.equal(html.length, bigHtml.length);
        assert.equal(html.startsWith(htmlHeader), true);
        assert.equal(html.endsWith(htmlFooter), true);
        const capUrl = `pocket-local://localhost/cap/mem-deadbeef/${encodeURIComponent(title)}`;
        registeredUrls.push(capUrl);
        return capUrl;
      },
    });

    assert.equal(bundleAttempts, 1);
    assert.ok(peakChunks >= 3, `expected >= 3 concurrent files.readChunk lanes on 19.9 MB HTML, got ${peakChunks}`);
    assert.ok(progressPoints.length >= 10);
    assert.ok(relayPreview.url, `expected registered preview URL, got ${JSON.stringify(relayPreview)}`);
    assert.equal(registeredUrls.length, 1);
    assert.equal(
      isIsolatedNativeHtmlPreviewUrl(relayPreview.url),
      true,
      `sanitized multiline title URL must pass isIsolatedNativeHtmlPreviewUrl: ${relayPreview.url}`,
    );

    // (c) Multiline + control-char title sanitization passes `isIsolatedNativeHtmlPreviewUrl`
    const dirtyTitle = " \r\n\tTitle\x00With\x1fControls/And\\Slashes.html \n ";
    const safeTitle = sanitizeHtmlPreviewTitle(dirtyTitle, "fallback.html");
    assert.equal(/[\u0000-\u001f\u007f/\\]/.test(safeTitle), false);
    assert.equal(
      isIsolatedNativeHtmlPreviewUrl(`pocket-local://localhost/cap/mem-1234abcd/${encodeURIComponent(safeTitle)}`),
      true,
    );

    // (d) [P1-1] Missing live agent (only deviceId + absPath) does NOT report "Agent已离线"
    const noLiveAgentPreview = await resolveHtmlPreview({
      bundle: () =>
        fetchRemoteHtmlBundleWithFallback({
          fallbackTitle: "orphan.html",
          callBundleHtml: async () => ({ html: "<html><title>Orphan</title><body>Alive</body></html>", title: "Orphan" }),
          callFileTicket: async () => {
            throw new Error("should not be needed");
          },
          readChunk: async () => {
            throw new Error("should not be needed");
          },
        }),
      register: async (title) => `pocket-local://localhost/cap/mem-orphan/${encodeURIComponent(title)}`,
    });
    assert.ok(noLiveAgentPreview.url);
    assert.equal(noLiveAgentPreview.message, undefined);
  });

  test("Regression 6 [P0-5] (Real Vite + Headless Chrome CDP): PocketModal PortalViewerModal mounts IsolatedHtmlPreviewStage without pause deadlock, hides on nested modal, restores on close, and keeps main workspace strict", async (t) => {
    // Pure visibility predicate unit checks first
    assert.equal(resolveIsolatedHtmlVisibility({ active: true, hidden: false, overlaysOpen: 0 }), true);
    assert.equal(resolveIsolatedHtmlVisibility({ active: true, hidden: false, overlaysOpen: 1 }), false);
    assert.equal(resolveIsolatedHtmlVisibility({ active: true, hidden: false, overlaysOpen: 1, baseOverlayDepth: 1 }), true);
    assert.equal(resolveIsolatedHtmlVisibility({ active: true, hidden: false, overlaysOpen: 2, baseOverlayDepth: 1 }), false);
    assert.equal(resolveIsolatedHtmlVisibility({ active: true, hidden: false, overlaysOpen: 2, baseOverlayDepth: 2 }), true);

    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const harnessEntry = `
      import React, { useContext, useEffect, useMemo, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/file-editor.css";
      import { IsolatedHtmlPreviewStage } from "./src/components/IsolatedHtmlPreviewStage";
      import { ModalOverlayDepthContext, PocketModal, ToastProvider, overlayStore } from "./src/components/PocketUI";

      const calls: Array<{ op: string; id: string; detail?: unknown }> = [];
      const w = window as unknown as Record<string, unknown>;
      w.__MODAL_IPC_CALLS__ = calls;
      w.__OVERLAY_STORE__ = overlayStore;

      function OuterNonModalOverlay({ children }: { children: React.ReactNode }) {
        const parentDepth = useContext(ModalOverlayDepthContext);
        useEffect(() => {
          overlayStore.set((s) => ({ open: s.open + 1 }));
          return () => {
            overlayStore.set((s) => ({ open: Math.max(0, s.open - 1) }));
          };
        }, []);
        return (
          <ModalOverlayDepthContext.Provider value={parentDepth + 1}>
            <div data-testid="outer-peek-overlay" style={{ position: "fixed", inset: 0 }}>
              {children}
            </div>
          </ModalOverlayDepthContext.Provider>
        );
      }

      function Harness() {
        const [scenario, setScenario] = useState<"portal-modal" | "workspace" | "peek-nested-modal">("portal-modal");
        const [portalOpen, setPortalOpen] = useState(true);
        const [confirmOpen, setConfirmOpen] = useState(false);
        const [workspaceModalOpen, setWorkspaceModalOpen] = useState(false);
        const [thirdLayerOpen, setThirdLayerOpen] = useState(false);

        w.__SET_SCENARIO__ = setScenario;
        w.__SET_PORTAL_OPEN__ = setPortalOpen;
        w.__SET_CONFIRM_OPEN__ = setConfirmOpen;
        w.__SET_WORKSPACE_MODAL_OPEN__ = setWorkspaceModalOpen;
        w.__SET_THIRD_LAYER_OPEN__ = setThirdLayerOpen;

        const adapter = useMemo(
          () => ({
            browserOpen: async (id: string, url: string, bounds: unknown) => {
              calls.push({ op: "open", id, detail: { url, bounds } });
            },
            browserNavigate: async (id: string, opts: { url: string }) => {
              calls.push({ op: "navigate", id, detail: opts });
            },
            browserSetBounds: async (id: string, bounds: unknown) => {
              calls.push({ op: "bounds", id, detail: bounds });
            },
            browserSetVisible: async (id: string, visible: boolean) => {
              calls.push({ op: "visible", id, detail: visible });
            },
            browserClose: async (id: string) => {
              calls.push({ op: "close", id });
            },
          }),
          [],
        );

        return (
          <ToastProvider>
            {scenario === "portal-modal" ? (
              <PocketModal open={portalOpen} onOpenChange={setPortalOpen} title="Portal HTML Preview" width={920}>
                <div style={{ width: 820, height: 480, display: "flex", flexDirection: "column" }}>
                  <IsolatedHtmlPreviewStage
                    surfaceId="hp-modal-preview-01"
                    url="pocket-local://localhost/cap/mem-a1b2c3d4/report.html"
                    title="report.html"
                    byteSize={20_866_662}
                    active={true}
                    hidden={false}
                    onViewSource={() => {}}
                    nativeAdapter={adapter}
                  />
                </div>
                <PocketModal open={confirmOpen} onOpenChange={setConfirmOpen} title="Nested Confirm" width={420}>
                  <div data-testid="nested-confirm-body">Confirm action?</div>
                </PocketModal>
              </PocketModal>
            ) : scenario === "peek-nested-modal" ? (
              <OuterNonModalOverlay>
                <PocketModal open={true} onOpenChange={() => {}} title="Peek -> PortalViewerModal" width={920}>
                  <div style={{ width: 820, height: 480, display: "flex", flexDirection: "column" }}>
                    <IsolatedHtmlPreviewStage
                      surfaceId="hp-peek-modal-preview-01"
                      url="pocket-local://localhost/cap/mem-a1b2c3d4/peek-report.html"
                      title="peek-report.html"
                      byteSize={20_866_662}
                      active={true}
                      hidden={false}
                      onViewSource={() => {}}
                      nativeAdapter={adapter}
                    />
                  </div>
                  <PocketModal open={thirdLayerOpen} onOpenChange={setThirdLayerOpen} title="Third Layer Dialog" width={420}>
                    <div data-testid="third-layer-body">Third layer overlay</div>
                  </PocketModal>
                </PocketModal>
              </OuterNonModalOverlay>
            ) : (
              <div style={{ width: 820, height: 480, display: "flex", flexDirection: "column" }}>
                <IsolatedHtmlPreviewStage
                  surfaceId="hp-work-preview-01"
                  url="pocket-local://localhost/cap/mem-a1b2c3d4/workspace.html"
                  title="workspace.html"
                  byteSize={4_194_304}
                  active={true}
                  hidden={false}
                  onViewSource={() => {}}
                  nativeAdapter={adapter}
                />
                <PocketModal open={workspaceModalOpen} onOpenChange={setWorkspaceModalOpen} title="Workspace Dialog" width={420}>
                  <div data-testid="workspace-modal-body">Blocking dialog</div>
                </PocketModal>
              </div>
            )}
          </ToastProvider>
        );
      }

      createRoot(document.getElementById("root")!).render(<Harness />);
      w.__MODAL_HARNESS_READY__ = true;
    `;

    const virtualFile = path.join(DESKTOP_ROOT, "__p0_modal_isolated_html_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-modal-isolated-html-harness",
      resolveId(id) {
        if (id === "/__p0_modal_isolated_html_harness.tsx" || id === virtualFile) return virtualFile;
        return null;
      },
      load(id) {
        if (id === virtualFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__p0_modal_isolated_html_harness.html") {
            const rawHtml =
              '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__p0_modal_isolated_html_harness.tsx"></script></body></html>';
            void server
              .transformIndexHtml("/__p0_modal_isolated_html_harness.html", rawHtml)
              .then((html) => {
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(html);
              })
              .catch((err) => {
                res.statusCode = 500;
                res.end(String(err));
              });
            return;
          }
          next();
        });
      },
    };

    const port = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-modal-html-"));
    let vite: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;

    t.after(async () => {
      if (cdp) {
        cdp.proc?.stdout?.removeAllListeners();
        cdp.proc?.stdout?.destroy();
        cdp.proc?.stderr?.removeAllListeners();
        cdp.proc?.stderr?.destroy();
        await cdp.close();
        cdp.proc?.unref?.();
        cdp = null;
      }
      if (vite) {
        await vite.close();
        vite = null;
      }
      fs.rmSync(viteCacheDir, { recursive: true, force: true });
    });

    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      configFile: false,
      plugins: [react(), virtualPlugin],
      resolve: {
        dedupe: ["react", "react-dom"],
        alias: {
          "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts"),
        },
      },
      server: { host: "127.0.0.1", port, strictPort: true },
      logLevel: "silent",
    });
    await vite.listen();

    cdp = await HeadlessCdpSession.launch(chromeBin);
    await cdp.setViewport(1280, 800);
    await cdp.goto(`http://127.0.0.1:${port}/__p0_modal_isolated_html_harness.html`);
    await cdp.waitFor(
      "window.__MODAL_HARNESS_READY__ === true && window.__MODAL_IPC_CALLS__.some(c => c.op === 'open' && c.id === 'hp-modal-preview-01')",
    );

    // 1) Inside PortalViewerModal (`overlaysOpen === 1`): mounts and displays with ZERO pause deadlock!
    const step1 = await cdp.evalJson<{
      overlaysOpen: number;
      visibleAttr: string | null;
      text: string;
      openCount: number;
      lastVisible: unknown;
    }>(`(() => {
      const root = document.querySelector('[data-surface-id="hp-modal-preview-01"]');
      const vis = window.__MODAL_IPC_CALLS__.filter(c => c.id === 'hp-modal-preview-01' && c.op === 'visible');
      return {
        overlaysOpen: window.__OVERLAY_STORE__.get().open,
        visibleAttr: root?.getAttribute('data-visible') ?? null,
        text: root?.textContent ?? '',
        openCount: window.__MODAL_IPC_CALLS__.filter(c => c.id === 'hp-modal-preview-01' && c.op === 'open').length,
        lastVisible: vis.length ? vis[vis.length - 1].detail : null,
      };
    })()`);
    assert.equal(step1.overlaysOpen, 1);
    assert.equal(step1.visibleAttr, "1", "IsolatedHtmlPreviewStage inside top-level PocketModal MUST be visible");
    assert.equal(step1.openCount, 1, "browserOpen MUST be called inside PocketModal");
    assert.equal(step1.lastVisible, true, "browserSetVisible(true) MUST be active inside PocketModal");
    assert.equal(step1.text.includes("预览已暂停"), false, "MUST NOT deadlock on pause placeholder inside PocketModal");

    // 2) Open nested confirm modal (`overlaysOpen === 2`) -> MUST hide child WebView immediately!
    await cdp.evalJson(`window.__SET_CONFIRM_OPEN__(true)`);
    await cdp.waitFor(
      "window.__OVERLAY_STORE__.get().open === 2 && document.querySelector('[data-surface-id=\"hp-modal-preview-01\"]')?.getAttribute('data-visible') === '0'",
    );
    const step2LastVis = await cdp.evalJson<unknown>(`(() => {
      const vis = window.__MODAL_IPC_CALLS__.filter(c => c.id === 'hp-modal-preview-01' && c.op === 'visible');
      return vis.length ? vis[vis.length - 1].detail : null;
    })()`);
    assert.equal(step2LastVis, false, "nested modal (overlaysOpen=2) MUST hide child WebView via browserSetVisible(false)");

    // 3) Close nested confirm modal (`overlaysOpen === 1`) -> MUST auto-restore immediately!
    await cdp.evalJson(`window.__SET_CONFIRM_OPEN__(false)`);
    await cdp.waitFor(
      "window.__OVERLAY_STORE__.get().open === 1 && document.querySelector('[data-surface-id=\"hp-modal-preview-01\"]')?.getAttribute('data-visible') === '1'",
    );
    const step3LastVis = await cdp.evalJson<unknown>(`(() => {
      const vis = window.__MODAL_IPC_CALLS__.filter(c => c.id === 'hp-modal-preview-01' && c.op === 'visible');
      return vis.length ? vis[vis.length - 1].detail : null;
    })()`);
    assert.equal(step3LastVis, true, "closing nested modal MUST restore browserSetVisible(true)");

    // 4) Switch to main workspace (`baseOverlayDepth = 0`) -> opening a 1st-level modal MUST still hide child WebView!
    await cdp.evalJson(`window.__SET_SCENARIO__('workspace')`);
    await cdp.waitFor(
      "window.__MODAL_IPC_CALLS__.some(c => c.op === 'open' && c.id === 'hp-work-preview-01') && document.querySelector('[data-surface-id=\"hp-work-preview-01\"]')?.getAttribute('data-visible') === '1'",
    );
    await cdp.evalJson(`window.__SET_WORKSPACE_MODAL_OPEN__(true)`);
    await cdp.waitFor(
      "window.__OVERLAY_STORE__.get().open === 1 && document.querySelector('[data-surface-id=\"hp-work-preview-01\"]')?.getAttribute('data-visible') === '0'",
    );
    const step4LastVis = await cdp.evalJson<unknown>(`(() => {
      const vis = window.__MODAL_IPC_CALLS__.filter(c => c.id === 'hp-work-preview-01' && c.op === 'visible');
      return vis.length ? vis[vis.length - 1].detail : null;
    })()`);
    assert.equal(step4LastVis, false, "main workspace (baseOverlayDepth=0) MUST still hide on any modal (overlaysOpen=1)");

    // 5) [QA P1-2] Outer non-PocketModal overlay (PeekOverlay / PureAssistantStage drawer: increments overlayStore + provides parentDepth+1)
    //    wrapping PocketModal + IsolatedHtmlPreviewStage -> overlaysOpen=2, baseDepth=2 renders normally (0 pause deadlock),
    //    3rd-layer dialog (overlaysOpen=3) immediately hides, closing 3rd layer restores immediately!
    await cdp.evalJson(`window.__SET_WORKSPACE_MODAL_OPEN__(false); window.__SET_SCENARIO__('peek-nested-modal')`);
    await cdp.waitFor(
      "window.__OVERLAY_STORE__.get().open === 2 && window.__MODAL_IPC_CALLS__.some(c => c.op === 'open' && c.id === 'hp-peek-modal-preview-01') && document.querySelector('[data-surface-id=\"hp-peek-modal-preview-01\"]')?.getAttribute('data-visible') === '1'",
    );
    const step5 = await cdp.evalJson<{
      overlaysOpen: number;
      visibleAttr: string | null;
      text: string;
      lastVisible: unknown;
    }>(`(() => {
      const root = document.querySelector('[data-surface-id="hp-peek-modal-preview-01"]');
      const vis = window.__MODAL_IPC_CALLS__.filter(c => c.id === 'hp-peek-modal-preview-01' && c.op === 'visible');
      return {
        overlaysOpen: window.__OVERLAY_STORE__.get().open,
        visibleAttr: root?.getAttribute('data-visible') ?? null,
        text: root?.textContent ?? '',
        lastVisible: vis.length ? vis[vis.length - 1].detail : null,
      };
    })()`);
    assert.equal(step5.overlaysOpen, 2);
    assert.equal(step5.visibleAttr, "1", "PeekOverlay/drawer -> PocketModal -> IsolatedHtmlPreviewStage MUST stay visible at overlaysOpen=2, baseDepth=2");
    assert.equal(step5.lastVisible, true);
    assert.equal(step5.text.includes("预览已暂停"), false, "MUST NOT deadlock on pause placeholder inside PeekOverlay -> PortalViewerModal");

    // Open 3rd-layer dialog (`overlaysOpen === 3`) -> MUST hide immediately!
    await cdp.evalJson(`window.__SET_THIRD_LAYER_OPEN__(true)`);
    await cdp.waitFor(
      "window.__OVERLAY_STORE__.get().open === 3 && document.querySelector('[data-surface-id=\"hp-peek-modal-preview-01\"]')?.getAttribute('data-visible') === '0'",
    );
    const step5bLastVis = await cdp.evalJson<unknown>(`(() => {
      const vis = window.__MODAL_IPC_CALLS__.filter(c => c.id === 'hp-peek-modal-preview-01' && c.op === 'visible');
      return vis.length ? vis[vis.length - 1].detail : null;
    })()`);
    assert.equal(step5bLastVis, false, "3rd-layer dialog (overlaysOpen=3 > baseDepth=2) MUST hide child WebView");

    // Close 3rd-layer dialog (`overlaysOpen === 2`) -> MUST restore immediately!
    await cdp.evalJson(`window.__SET_THIRD_LAYER_OPEN__(false)`);
    await cdp.waitFor(
      "window.__OVERLAY_STORE__.get().open === 2 && document.querySelector('[data-surface-id=\"hp-peek-modal-preview-01\"]')?.getAttribute('data-visible') === '1'",
    );
    const step5cLastVis = await cdp.evalJson<unknown>(`(() => {
      const vis = window.__MODAL_IPC_CALLS__.filter(c => c.id === 'hp-peek-modal-preview-01' && c.op === 'visible');
      return vis.length ? vis[vis.length - 1].detail : null;
    })()`);
    assert.equal(step5cLastVis, true, "closing 3rd-layer dialog MUST restore browserSetVisible(true)");

    assert.deepEqual(cdp.pageErrors, [], `unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
    assert.deepEqual(cdp.consoleErrors, [], `unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
  });

  test("Regression 7 [P0-6] (Chaos & Concurrency Stress): 4-lane concurrent upload (16 chunks + out-of-order + retry + abort), 4-lane receiveRelayFile + mtime tamper, and 4-lane truncated text load", async () => {
    assert.equal(UPLOAD_RELAY_CONCURRENCY, 4);
    assert.equal(UPLOAD_CHUNK_MAX_RETRIES, 3);
    assert.equal(DIRECT_BINARY_UPLOAD_THRESHOLD_BYTES, 256 * 1024);
    assert.equal(RELAY_DOWNLOAD_CONCURRENCY, 4);

    // (a) Concurrent 4-lane chunk upload of 16 chunks with out-of-order completion + injected transient failures
    const rng = mulberry32(20261223);
    const chunkBytes = 64 * 1024;
    const totalUploadBytes = 16 * chunkBytes + 1234;
    const sourceBytes = Buffer.alloc(totalUploadBytes);
    for (let i = 0; i < totalUploadBytes; i += 1) {
      sourceBytes[i] = (i * 31 + 17) & 0xff;
    }
    const received = new Map<number, Buffer>();
    const failedOnce = new Set<number>([2, 7, 13]);
    const progressPcts: number[] = [];

    const stats = await uploadChunksConcurrent({
      file: new Blob([sourceBytes]),
      chunkBytes,
      concurrency: UPLOAD_RELAY_CONCURRENCY,
      maxRetries: UPLOAD_CHUNK_MAX_RETRIES,
      baseRetryDelayMs: 5,
      maxRetryDelayMs: 20,
      putChunk: async (index, dataB64) => {
        const delayMs = 4 + Math.floor(rng() * 18);
        await new Promise((r) => setTimeout(r, delayMs));
        if (failedOnce.has(index)) {
          failedOnce.delete(index);
          throw Object.assign(new Error("transient network blip"), { code: "timeout" });
        }
        received.set(index, Buffer.from(dataB64, "base64"));
      },
      onProgress: (_done, _tot, pct) => progressPcts.push(pct),
    });

    assert.ok(stats.peakInFlight >= 3, `expected >= 3 concurrent upload lanes, got ${stats.peakInFlight}`);
    assert.equal(stats.retries, 3, "expected exactly 3 transient chunk retries");
    assert.equal(stats.chunksUploaded, 17);
    for (let i = 1; i < progressPcts.length; i += 1) {
      assert.ok(progressPcts[i]! >= progressPcts[i - 1]!, "aggregate upload progress must stay strictly monotonic");
    }
    const reassembledUpload = Buffer.concat(Array.from({ length: 17 }, (_, i) => received.get(i)!));
    assert.equal(
      createHash("sha256").update(reassembledUpload).digest("hex"),
      createHash("sha256").update(sourceBytes).digest("hex"),
      "concurrent out-of-order upload must match source SHA-256 bit-for-bit",
    );

    // (a2) AbortSignal stops remaining upload workers immediately
    const abortCtrl = new AbortController();
    let abortedCalls = 0;
    await assert.rejects(
      () =>
        uploadChunksConcurrent({
          file: new Blob([sourceBytes]),
          chunkBytes,
          concurrency: UPLOAD_RELAY_CONCURRENCY,
          signal: abortCtrl.signal,
          putChunk: async () => {
            abortedCalls += 1;
            if (abortedCalls === 2) abortCtrl.abort();
            await new Promise((r) => setTimeout(r, 15));
          },
        }),
      (err: unknown) => Boolean(err && (err as { name?: string }).name === "AbortError"),
    );
    assert.ok(abortedCalls <= 6, `abort should halt remaining chunk queue promptly, saw ${abortedCalls}`);

    // (b) 4-lane concurrent `receiveRelayFile` over 16 MiB (8 x 2 MiB chunks) with out-of-order returns + mtime tamper guard
    const dlSize = 8 * 2 * 1024 * 1024;
    let dlInFlight = 0;
    let dlPeak = 0;
    const dlBlob = await receiveRelayFile({ size: dlSize, mime: "application/octet-stream" }, async (offset, length) => {
      dlInFlight += 1;
      if (dlInFlight > dlPeak) dlPeak = dlInFlight;
      // Deliberately reverse latency so later chunks resolve before earlier chunks
      const chunkIdx = Math.floor(offset / (2 * 1024 * 1024));
      await new Promise((r) => setTimeout(r, (8 - chunkIdx) * 3));
      dlInFlight -= 1;
      return {
        path: "archive.bin",
        size: dlSize,
        mtime: 999_001,
        offset,
        bytes: length,
        eof: offset + length === dlSize,
        mime: "application/octet-stream",
        base64: Buffer.alloc(length, chunkIdx + 1).toString("base64"),
      };
    });
    assert.ok(dlPeak >= 3, `expected >= 3 concurrent download lanes in receiveRelayFile, got ${dlPeak}`);
    const dlBytes = new Uint8Array(await dlBlob.arrayBuffer());
    assert.equal(dlBytes.byteLength, dlSize);
    for (let idx = 0; idx < 8; idx += 1) {
      assert.equal(dlBytes[idx * 2 * 1024 * 1024], idx + 1, `chunk ${idx} start byte mismatch`);
      assert.equal(dlBytes[(idx + 1) * 2 * 1024 * 1024 - 1], idx + 1, `chunk ${idx} end byte mismatch`);
    }

    // Tampered mtime mid-transfer must reject cleanly
    await assert.rejects(
      () =>
        receiveRelayFile({ size: dlSize, mime: "application/octet-stream" }, async (offset, length) => ({
          path: "archive.bin",
          size: dlSize,
          mtime: offset === 4 * 1024 * 1024 ? 999_999 : 999_001,
          offset,
          bytes: length,
          eof: offset + length === dlSize,
          mime: "application/octet-stream",
          base64: Buffer.alloc(length, 1).toString("base64"),
        })),
      /变化/,
    );

    // (c) 4-lane concurrent remote truncated text/code fetch preserves multi-byte UTF-8 across 1 MiB chunk boundaries
    const cjkLine = "跨机大文本并发预览-验证多字节边界-0123456789abcdef\n";
    const bigText = cjkLine.repeat(48_000); // ~3.2 MiB UTF-8 (> 3 chunks of 1 MiB)
    const bigTextBytes = Buffer.from(bigText, "utf8");
    let txtInFlight = 0;
    let txtPeak = 0;
    const loadedText = await loadRemoteTextFileConcurrent({
      totalSize: bigTextBytes.byteLength,
      encoding: "utf-8",
      hasDirectLink: false,
      readChunk: async (offset, length) => {
        txtInFlight += 1;
        if (txtInFlight > txtPeak) txtPeak = txtInFlight;
        await new Promise((r) => setTimeout(r, 8));
        txtInFlight -= 1;
        const slice = bigTextBytes.subarray(offset, Math.min(bigTextBytes.byteLength, offset + length));
        return {
          offset,
          bytes: slice.byteLength,
          size: bigTextBytes.byteLength,
          mtime: 1_750_000_000_001,
          mime: "text/plain; charset=utf-8",
          base64: slice.toString("base64"),
          eof: offset + slice.byteLength >= bigTextBytes.byteLength,
        };
      },
    });
    assert.ok(txtPeak >= 3, `expected >= 3 concurrent text readChunk lanes, got ${txtPeak}`);
    assert.equal(loadedText.complete, true);
    assert.equal(loadedText.via, "relay-chunks");
    assert.equal(loadedText.text.includes("\ufffd"), false, "multi-byte UTF-8 across chunk boundary must have 0 U+FFFD");
    assert.equal(loadedText.text, bigText);
  });
});
