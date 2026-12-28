#!/usr/bin/env node
/**
 * Real-process / real-network live benchmark & verification suite for:
 *   1. WebRTC P2P bidirectional file transfer (`hp-get` download + `hp-put` upload) on real
 *      `apps/hostd` `WebRtcDirectServer` (`werift`) <-> real peer `werift` `RTCPeerConnection`
 *      (real UDP ICE / DTLS / SCTP handshake, zero fake DataChannels), real `PortalFileTicketStore`
 *      and `ChunkedPutManager`, transferring real 4 MiB and 16 MiB random binary files with
 *      byte-for-byte SHA-256 verification, throughput/TTFB/memory telemetry, plus concurrent
 *      bidirectional file transfer + 30fps `hp-portal` streaming + interactive control RPCs.
 *   2. Real WAN-impaired WebRTC P2P (50ms RTT + 1% deterministic UDP packet loss via real
 *      bidirectional `node:dgram` UDP proxy): 4 MiB bidirectional file transfer + concurrent
 *      portal streaming + `hp-rpc` heartbeat, UTF-8 multibyte `dc.bufferedAmount` negative-drift
 *      verification, and `hp-get` mid-transfer cancel + SCTP `streamId` reuse deadlock check.
 *   3. Throttled Relay remote desktop stress test (400 KB/s + 120ms RTT real TCP proxy) against
 *      real `apps/relay` `Relay` server under continuous 30fps portal streaming (both binary
 *      `PKV2`/`PKB2` `RelayBinaryPortalQueue` and JSON `stream_event` `portal_frame`) while
 *      concurrently issuing `portal.input`, `direct.offer`, `ping`, and `session.events`.
 *
 * Usage:
 *   node scripts/verify/bench-p2p-portal-live.mjs [--mode=all|webrtc|wan|relay] [--json] [--strict]
 */
import { createHash, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { createReadStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  WEBRTC_BIN_CHUNK_BYTES,
  WEBRTC_GET_CHANNEL,
  WEBRTC_PORTAL_CHANNEL,
  WEBRTC_PUT_CHANNEL,
  WEBRTC_RPC_CHANNEL,
  decodeBinaryPortalBatch,
  decodeBinaryPortalStreamFrame,
  decodePortalVideoFrame,
  encodeBinaryPortalStreamFrame,
  encodePortalVideoFrame,
  isPortalBatchPacket,
  isPortalVideoPacket,
} from "../../packages/protocol/src/index.ts";
import { PortalFileTicketStore } from "../../apps/hostd/src/portal/p2pFiles.ts";
import { ChunkedPutManager } from "../../apps/hostd/src/put.ts";
import {
  WEBRTC_BULK_CHANNEL,
  WEBRTC_FAST_CHANNEL,
  WebRtcDirectServer,
  patchWeriftSctpInternals,
  patchWeriftSctpTransport,
  waitBufferedAmountBelow,
} from "../../apps/hostd/src/webrtc.ts";
import { Relay } from "../../apps/relay/src/server.ts";

const requireHostd = createRequire(new URL("../../apps/hostd/package.json", import.meta.url));
const requireRelay = createRequire(new URL("../../apps/relay/package.json", import.meta.url));
const { RTCPeerConnection } = requireHostd("werift");
const { WebSocket } = requireRelay("ws");

// ---------------------------------------------------------------------------
// Semantically named benchmark & acceptance constants
// ---------------------------------------------------------------------------

export const KIB = 1024;
export const MIB = 1024 * 1024;

/** Real binary payload sizes (4 MiB and 16 MiB) for bidirectional WebRTC P2P file transfer proof. */
export const WEBRTC_BENCH_FILE_SIZES_BYTES = [4 * MIB, 16 * MIB];
/** Concurrent bidirectional file size transferred while 30fps portal streaming + control RPCs run. */
export const WEBRTC_CONCURRENT_FILE_BYTES = 8 * MIB;
/** Client-side SCTP backpressure thresholds matching `apps/hostd/src/webrtc.ts` (`DC_HIGH_WATER`/`DC_LOW_WATER`). */
export const WEBRTC_CLIENT_DC_HIGH_WATER_BYTES = 512 * KIB;
export const WEBRTC_CLIENT_DC_LOW_WATER_BYTES = 256 * KIB;
/** Upper wall-clock timeout for a single 4 MiB / 16 MiB real WebRTC file transfer. */
export const WEBRTC_TRANSFER_TIMEOUT_MS = 60_000;
/** Timeout for interactive `ping` and `portal.input` probes over WebRTC `hp-fast` / `hp-rpc`. */
export const WEBRTC_CONTROL_TIMEOUT_MS = 3_000;
/** Portal stream cadence for WebRTC concurrency and Relay weak-network stress tests. */
export const PORTAL_FPS = 30;
export const PORTAL_FRAME_INTERVAL_MS = Math.round(1000 / PORTAL_FPS);
/** Realistic 720p JPEG motion frame payload size pushed over WebRTC `hp-portal`. */
export const WEBRTC_PORTAL_FRAME_BYTES = 28 * KIB;
/** Control probe cadence during concurrent WebRTC file + portal stress. */
export const WEBRTC_CONTROL_PROBE_INTERVAL_MS = 80;
/** Minimum concurrent WebRTC portal frames expected while bidirectional 8 MiB transfers run. */
export const WEBRTC_ACCEPTANCE_MIN_CONCURRENT_PORTAL_FRAMES = 8;
/** Acceptance P95 RTT ceiling for `portal.input` over WebRTC `hp-fast` during concurrent 8 MiB + 30fps portal. */
export const WEBRTC_ACCEPTANCE_CONTROL_P95_MS = 500;

/** WAN UDP impairment profile (50ms RTT = 25ms one-way each direction + deterministic 1% packet drop). */
export const WAN_UDP_RTT_MS = 50;
export const WAN_UDP_ONE_WAY_DELAY_MS = WAN_UDP_RTT_MS / 2;
export const WAN_UDP_LOSS_PERIOD_PACKETS = 100;
/** WAN bidirectional file transfer payload size (4 MiB) + concurrent 20fps portal + `hp-rpc` heartbeat. */
export const WAN_WEBRTC_FILE_BYTES = 4 * MIB;
export const WAN_PORTAL_FPS = 20;
export const WAN_PORTAL_INTERVAL_MS = Math.round(1000 / WAN_PORTAL_FPS);
/** Timeout for verifying reused SCTP `streamId` `hp-get #2` opens and completes cleanly after `RECONFIG`. */
export const WAN_REUSE_GET_TIMEOUT_MS = 6_000;
/** Payload size for `hp-get #2` streamId-reuse verification after mid-transfer abort of `hp-get #1`. */
export const WAN_REUSE_GET_BYTES = 512 * KIB;
/** Character count of multibyte CJK UTF-8 JSON sent to detect `dc.bufferedAmount` negative drift. */
export const UTF8_DRIFT_CJK_CHARS = 12_000;

/** Simulated weak mobile link: 400 KB/s bandwidth + 120ms RTT (60ms each direction). */
export const RELAY_PROXY_BANDWIDTH_BYTES_PER_SEC = 400 * KIB;
export const RELAY_PROXY_RTT_MS = 120;
export const RELAY_PROXY_ONE_WAY_DELAY_MS = RELAY_PROXY_RTT_MS / 2;
/** Tight proxy in-flight cap (16 KiB) to minimize proxy-added delay while asserting real TCP rwnd backpressure. */
export const RELAY_PROXY_INFLIGHT_CAP_BYTES = 16 * KIB;
export const RELAY_PROXY_BURST_BYTES = 16 * KIB;
export const RELAY_PROXY_TICK_MS = 10;

/** Duration of each 30fps throttled-relay stress run (10.5s reaches >= 16 MiB HOL on unfixed JSON baseline). */
export const RELAY_STRESS_DURATION_MS = 10_500;
/** Raw JPEG size per JSON `portal_frame` (48 KiB raw -> 64 KiB base64 -> ~1.92 MiB/s at 30fps, 4.8x over 400 KB/s link). */
export const RELAY_JSON_FRAME_RAW_BYTES = 48 * KIB;
/** Binary H.264 PKV2 frame size (48 KiB/frame -> ~1.44 MiB/s at 30fps, 3.6x over 400 KB/s link). */
export const RELAY_BINARY_FRAME_BYTES = 48 * KIB;
/** GOP interval (1 keyframe every 30 frames = 1s at 30fps). */
export const RELAY_BINARY_GOP_FRAMES = 30;
/** Control RPC / ping cadences during the throttled-relay stress run. */
export const RELAY_PORTAL_INPUT_INTERVAL_MS = 150;
export const RELAY_PING_INTERVAL_MS = 300;
export const RELAY_DIRECT_OFFER_INTERVAL_MS = 600;
export const RELAY_SESSION_EVENTS_INTERVAL_MS = 600;
/** Timeout threshold beyond which a control RPC / ping is counted as timed out under 400 KB/s weak network (tighter than production 8s direct.offer / 15s RPC timeout while tolerating OS loopback TCP auto-tuning). */
export const RELAY_CONTROL_RPC_TIMEOUT_MS = 6_000;
/** Relay 16 MiB HOL threshold (`DEFAULT_CONN_BUFFER_BYTES`) that portal streaming must NEVER approach. */
export const RELAY_HOL_DANGER_BYTES = 16 * MIB;
/** Acceptance ceiling for Relay per-viewer `ws.bufferedAmount` peak (binary <= 512 KiB, JSON <= 1 MiB, both << 16 MiB). */
export const RELAY_ACCEPTANCE_BINARY_BUFFER_PEAK_BYTES = 512 * KIB;
export const RELAY_ACCEPTANCE_JSON_BUFFER_PEAK_BYTES = 1 * MIB;
/**
 * Acceptance P95 RTT ceiling for `portal.input` under sustained 10.5s blind 30fps oversubscription
 * through a 400 KB/s + 120ms RTT loopback TCP proxy (strictly below `RELAY_CONTROL_RPC_TIMEOUT_MS`
 * and 7x below unfixed 16 MiB HOL drain time ~40s, accounting for macOS/Linux loopback TCP auto-tuning).
 */
export const RELAY_ACCEPTANCE_INPUT_P95_CEILING_MS = 5_500;

// ---------------------------------------------------------------------------
// Statistics, memory, event-loop, and kernel-buffer helpers
// ---------------------------------------------------------------------------

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarizeRtts(samples, sent, timeouts) {
  return {
    sent,
    ok: samples.length,
    timeouts,
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    maxMs: samples.length ? Number(Math.max(...samples).toFixed(2)) : null,
  };
}

function startMemorySampler(intervalMs = 25) {
  const initial = process.memoryUsage();
  let peakRss = initial.rss;
  let peakHeapUsed = initial.heapUsed;
  const sample = () => {
    const m = process.memoryUsage();
    if (m.rss > peakRss) peakRss = m.rss;
    if (m.heapUsed > peakHeapUsed) peakHeapUsed = m.heapUsed;
  };
  const timer = setInterval(sample, intervalMs);
  timer.unref?.();
  return {
    stop() {
      sample();
      clearInterval(timer);
      return {
        startRssMB: Number((initial.rss / MIB).toFixed(2)),
        peakRssMB: Number((peakRss / MIB).toFixed(2)),
        deltaRssMB: Number(((peakRss - initial.rss) / MIB).toFixed(2)),
        peakHeapUsedMB: Number((peakHeapUsed / MIB).toFixed(2)),
      };
    },
  };
}

/** Measures real wall-clock main-thread event-loop stall (ms) via a 5ms interval watchdog. */
function startEventLoopStallProbe(cadenceMs = 5) {
  let maxBlockMs = 0;
  let lastAt = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const blockMs = Math.max(0, now - lastAt - cadenceMs);
    if (blockMs > maxBlockMs) maxBlockMs = blockMs;
    lastAt = now;
  }, cadenceMs);
  timer.unref?.();
  return {
    async stop() {
      await new Promise((r) => setTimeout(r, cadenceMs * 2));
      clearInterval(timer);
      return Number(maxBlockMs.toFixed(2));
    },
  };
}

/**
 * Empirically measures the host OS's loopback TCP kernel buffer absorption (`SO_SNDBUF` + `SO_RCVBUF`)
 * before `socket.write()` returns `false`, so throttled-relay latency budgets remain physics-grounded
 * across macOS and Linux runners without magic platform constants.
 */
async function measureLoopbackKernelTcpBufferBytes() {
  const accepted = new Set();
  const srv = net.createServer((sock) => {
    accepted.add(sock);
    sock.pause();
  });
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      srv.off("error", reject);
      resolve();
    });
  });
  const port = srv.address().port;
  const cli = net.createConnection({ host: "127.0.0.1", port });
  await new Promise((resolve, reject) => {
    cli.once("connect", resolve);
    cli.once("error", reject);
  });
  let absorbed = 0;
  const chunk = Buffer.alloc(16 * KIB, 0x55);
  while (cli.write(chunk)) {
    absorbed += chunk.length;
    if (absorbed >= 4 * MIB) break;
  }
  cli.destroy();
  for (const sock of accepted) sock.destroy();
  accepted.clear();
  await new Promise((resolve) => srv.close(() => resolve()));
  return absorbed;
}

async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function makeSyntheticJpegFrame(byteLength, seq) {
  const buf = Buffer.allocUnsafe(Math.max(16, byteLength));
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf.writeUInt32BE(seq >>> 0, 4);
  randomBytes(buf.length - 10).copy(buf, 8);
  buf[buf.length - 2] = 0xff;
  buf[buf.length - 1] = 0xd9;
  return buf;
}

function makeSyntheticH264Payload(byteLength, seq, keyframe) {
  const buf = Buffer.allocUnsafe(Math.max(24, byteLength));
  buf[0] = 0;
  buf[1] = 0;
  buf[2] = 0;
  buf[3] = 1;
  buf[4] = keyframe ? 0x65 : 0x41;
  buf.writeUInt32BE(seq >>> 0, 5);
  randomBytes(buf.length - 9).copy(buf, 9);
  return buf;
}

function waitDcOpen(dc, timeoutMs = 10_000) {
  if (dc.readyState === "open") return Promise.resolve();
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sub?.unSubscribe?.();
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error(`DataChannel ${dc.label} open timed out after ${timeoutMs}ms`)), timeoutMs);
    const sub = dc.stateChanged.subscribe((st) => {
      if (st === "open") finish();
      else if (st === "closed" || st === "closing") finish(new Error(`DataChannel ${dc.label} closed before opening`));
    });
  });
}

function patchClientWeriftSctp(pc) {
  const sctpTransport = pc?.sctpTransport;
  if (!sctpTransport) return;
  patchWeriftSctpInternals(sctpTransport.sctp);
  patchWeriftSctpTransport(sctpTransport);
}

// ---------------------------------------------------------------------------
// Shared WebRTC Control & File Transfer Helpers (100% real werift DataChannels)
// ---------------------------------------------------------------------------

function createRealControlMux(channels, onPortalBinary) {
  const pendingRpc = new Map();
  const pendingPings = new Map();
  const partials = new Map();
  const binChunkAssembler = new Map();
  let welcome = null;
  let welcomeResolve = null;
  const welcomePromise = new Promise((resolve) => {
    welcomeResolve = resolve;
  });

  const handleBinaryPortalPacket = (raw) => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (buf.length < 4) return;
    const magic = buf.subarray(0, 4).toString("ascii");
    if (magic === "PKB1") {
      onPortalBinary(new Uint8Array(buf.buffer, buf.byteOffset + 4, buf.byteLength - 4));
      return;
    }
    if (magic === "PKC1" && buf.length >= 12) {
      const msgSeq = buf.readUInt32BE(4);
      const idx = buf.readUInt16BE(8);
      const total = buf.readUInt16BE(10);
      let entry = binChunkAssembler.get(msgSeq);
      if (!entry) {
        entry = { total, parts: new Array(total), received: 0 };
        binChunkAssembler.set(msgSeq, entry);
        if (binChunkAssembler.size > 64) {
          const oldest = binChunkAssembler.keys().next().value;
          if (oldest !== undefined) binChunkAssembler.delete(oldest);
        }
      }
      if (entry.parts[idx] === undefined) {
        entry.parts[idx] = Buffer.from(buf.subarray(12));
        entry.received += 1;
      }
      if (entry.received === entry.total) {
        binChunkAssembler.delete(msgSeq);
        const full = Buffer.concat(entry.parts);
        onPortalBinary(new Uint8Array(full.buffer, full.byteOffset, full.byteLength));
      }
    }
  };

  const handleControlMessage = (raw) => {
    if (typeof raw !== "string") {
      handleBinaryPortalPacket(raw);
      return;
    }
    let frame;
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    if (frame.type === "__chunk") {
      const id = String(frame.id);
      const idx = Number(frame.idx);
      const total = Number(frame.total);
      let entry = partials.get(id);
      if (!entry) {
        entry = { total, parts: new Array(total), received: 0 };
        partials.set(id, entry);
      }
      if (entry.parts[idx] === undefined) {
        entry.parts[idx] = String(frame.part);
        entry.received += 1;
      }
      if (entry.received < entry.total) return;
      partials.delete(id);
      frame = JSON.parse(entry.parts.join(""));
    }
    if (frame.type === "welcome") {
      welcome = frame;
      welcomeResolve?.(frame);
      return;
    }
    if (frame.type === "pong") {
      const waiter = pendingPings.get(frame.t);
      if (waiter) {
        pendingPings.delete(frame.t);
        waiter.resolve(performance.now() - waiter.startedAt);
      }
      return;
    }
    if (frame.type === "rpc_result" || frame.type === "stream_open") {
      const waiter = pendingRpc.get(String(frame.id));
      if (waiter) {
        pendingRpc.delete(String(frame.id));
        waiter.resolve({ frame, rttMs: performance.now() - waiter.startedAt });
      }
    }
  };

  for (const dc of [channels.rpcDc, channels.fastDc, channels.bulkDc].filter(Boolean)) {
    dc.onMessage.subscribe(handleControlMessage);
  }
  channels.portalDc?.onMessage.subscribe((raw) => {
    if (typeof raw !== "string") handleBinaryPortalPacket(raw);
  });

  let rpcSeq = 0;
  let pingSeq = 0;

  return {
    waitWelcome(timeoutMs = 10_000) {
      if (welcome) return Promise.resolve(welcome);
      let timer;
      return Promise.race([
        welcomePromise.finally(() => clearTimeout(timer)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("timed out waiting for WebRTC welcome")), timeoutMs);
        }),
      ]);
    },
    callRpc(method, params, { lane = "rpc", timeoutMs = WEBRTC_CONTROL_TIMEOUT_MS } = {}) {
      const id = `r-${++rpcSeq}`;
      const dc = lane === "fast" && channels.fastDc ? channels.fastDc : channels.rpcDc;
      const startedAt = performance.now();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRpc.delete(id);
          reject(new Error(`WebRTC RPC ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pendingRpc.set(id, {
          startedAt,
          resolve: ({ frame, rttMs }) => {
            clearTimeout(timer);
            if (frame.error) reject(new Error(frame.error.message || `RPC ${method} failed`));
            else resolve({ result: frame.result, rttMs });
          },
        });
        dc.send(JSON.stringify({ type: "rpc", id, method, params }));
      });
    },
    subscribePortal(streamId, timeoutMs = WEBRTC_CONTROL_TIMEOUT_MS) {
      const startedAt = performance.now();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRpc.delete(streamId);
          reject(new Error(`WebRTC stream_subscribe ${streamId} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pendingRpc.set(streamId, {
          startedAt,
          resolve: ({ frame, rttMs }) => {
            clearTimeout(timer);
            if (frame.error) reject(new Error(frame.error.message || "stream_open error"));
            else resolve({ result: frame.result, rttMs });
          },
        });
        channels.rpcDc.send(
          JSON.stringify({
            type: "stream_subscribe",
            id: streamId,
            stream: "portal",
            params: { portalId: "live-screen", binaryFrames: true },
          }),
        );
      });
    },
    ping({ lane = "fast", timeoutMs = WEBRTC_CONTROL_TIMEOUT_MS } = {}) {
      const t = ++pingSeq;
      const startedAt = performance.now();
      const useFast = lane === "fast" && Boolean(channels.fastDc);
      const dc = useFast ? channels.fastDc : channels.rpcDc;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingPings.delete(t);
          reject(new Error(`WebRTC ping timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pendingPings.set(t, {
          startedAt,
          resolve: (rttMs) => {
            clearTimeout(timer);
            resolve(rttMs);
          },
        });
        dc.send(JSON.stringify({ type: "ping", t, ch: useFast ? WEBRTC_FAST_CHANNEL : WEBRTC_RPC_CHANNEL }));
      });
    },
  };
}

async function transferViaHpGet({ clientPc, mux, label, fileName, expectedBytes, expectedSha256, timeoutMs = WEBRTC_TRANSFER_TIMEOUT_MS }) {
  const mem = startMemorySampler();
  const startedAt = performance.now();
  const { result: ticket } = await mux.callRpc("portal.fileTicket", { path: fileName }, { lane: "rpc", timeoutMs: 10_000 });

  const getDc = clientPc.createDataChannel(WEBRTC_GET_CHANNEL, { ordered: true });
  const hash = createHash("sha256");
  let receivedBytes = 0;
  let ttfbMs = null;
  let meta = null;
  let reqSentAt = 0;

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stateSub?.unSubscribe?.();
        msgSub?.unSubscribe?.();
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(
        () => finish(new Error(`hp-get (${label}) timed out after ${timeoutMs}ms (${receivedBytes}/${expectedBytes} bytes)`)),
        timeoutMs,
      );

      const sendRequest = () => {
        reqSentAt = performance.now();
        getDc.send(JSON.stringify({ type: "get", token: ticket.token }));
      };

      const stateSub = getDc.stateChanged.subscribe((st) => {
        if (st === "open") sendRequest();
        else if (st === "closed" || st === "closing") {
          if (!settled) finish(new Error(`hp-get (${label}) closed prematurely (${receivedBytes}/${expectedBytes} bytes)`));
        }
      });
      const msgSub = getDc.onMessage.subscribe((raw) => {
        if (typeof raw === "string") {
          const msg = JSON.parse(raw);
          if (msg.type === "meta") {
            meta = msg;
          } else if (msg.type === "eof") {
            finish();
          } else if (msg.type === "error") {
            finish(new Error(msg.message || `hp-get (${label}) error`));
          }
          return;
        }
        if (ttfbMs === null) {
          ttfbMs = Number((performance.now() - reqSentAt).toFixed(2));
        }
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        hash.update(buf);
        receivedBytes += buf.byteLength;
      });
      if (getDc.readyState === "open") sendRequest();
    });
  } finally {
    try { getDc.close(); } catch { /* ignore */ }
  }

  const elapsedMs = Number((performance.now() - startedAt).toFixed(2));
  const memory = mem.stop();
  const actualSha256 = hash.digest("hex");
  const throughputMBs = Number(((receivedBytes / MIB) / Math.max(0.001, elapsedMs / 1000)).toFixed(2));
  return {
    label,
    direction: "hp-get",
    bytes: receivedBytes,
    expectedBytes,
    metaSize: meta?.size ?? null,
    expectedSha256,
    actualSha256,
    sha256Match: receivedBytes === expectedBytes && actualSha256 === expectedSha256,
    ttfbMs,
    elapsedMs,
    throughputMBs,
    ...memory,
  };
}

async function transferViaHpPut({ clientPc, mux, label, fileName, payloadBuf, expectedSha256, timeoutMs = WEBRTC_TRANSFER_TIMEOUT_MS }) {
  const mem = startMemorySampler();
  const startedAt = performance.now();
  const { result: begin } = await mux.callRpc(
    "terminal.putBegin",
    {
      agent: "host-live-webrtc/herdr:t1",
      name: fileName,
      mime: "application/octet-stream",
      totalBytes: payloadBuf.byteLength,
    },
    { lane: "rpc", timeoutMs: 10_000 },
  );

  const putDc = clientPc.createDataChannel(WEBRTC_PUT_CHANNEL, { ordered: true });
  let ttfbMs = null;
  let reqSentAt = 0;
  let doneBytes = 0;

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stateSub?.unSubscribe?.();
        msgSub?.unSubscribe?.();
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(
        () => finish(new Error(`hp-put (${label}) timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );

      const sendPutInit = () => {
        reqSentAt = performance.now();
        putDc.send(JSON.stringify({ type: "put", token: begin.directToken }));
      };

      const pumpChunks = async () => {
        try {
          for (let off = 0; off < payloadBuf.byteLength; off += WEBRTC_BIN_CHUNK_BYTES) {
            if (settled || putDc.readyState !== "open") return;
            if (putDc.bufferedAmount > WEBRTC_CLIENT_DC_HIGH_WATER_BYTES) {
              const drained = await waitBufferedAmountBelow(putDc, WEBRTC_CLIENT_DC_LOW_WATER_BYTES);
              if (!drained) {
                finish(new Error(`hp-put (${label}) client SCTP backpressure stalled`));
                return;
              }
            }
            if (settled || putDc.readyState !== "open") return;
            const slice = payloadBuf.subarray(off, Math.min(payloadBuf.byteLength, off + WEBRTC_BIN_CHUNK_BYTES));
            putDc.send(slice);
            if (ttfbMs === null) {
              ttfbMs = Number((performance.now() - reqSentAt).toFixed(2));
            }
          }
          if (!settled && putDc.readyState === "open") {
            putDc.send(JSON.stringify({ type: "eof" }));
          }
        } catch (err) {
          finish(err);
        }
      };

      const stateSub = putDc.stateChanged.subscribe((st) => {
        if (st === "open") sendPutInit();
        else if (st === "closed" || st === "closing") {
          if (!settled) finish(new Error(`hp-put (${label}) closed prematurely`));
        }
      });
      const msgSub = putDc.onMessage.subscribe((raw) => {
        const msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
        if (msg.type === "ready") {
          void pumpChunks();
        } else if (msg.type === "done") {
          doneBytes = Number(msg.receivedBytes ?? 0);
          finish();
        } else if (msg.type === "error") {
          finish(new Error(msg.message || `hp-put (${label}) error`));
        }
      });
      if (putDc.readyState === "open") sendPutInit();
    });
  } finally {
    try { putDc.close(); } catch { /* ignore */ }
  }

  const { result: fin } = await mux.callRpc("terminal.putFinish", { uploadId: begin.uploadId }, { lane: "rpc", timeoutMs: 10_000 });
  const elapsedMs = Number((performance.now() - startedAt).toFixed(2));
  const memory = mem.stop();
  const landedSha256 = await sha256File(fin.path);
  const throughputMBs = Number(((doneBytes / MIB) / Math.max(0.001, elapsedMs / 1000)).toFixed(2));
  return {
    label,
    direction: "hp-put",
    bytes: doneBytes,
    expectedBytes: payloadBuf.byteLength,
    expectedSha256,
    actualSha256: landedSha256,
    sha256Match: doneBytes === payloadBuf.byteLength && landedSha256 === expectedSha256,
    ttfbMs,
    elapsedMs,
    throughputMBs,
    ...memory,
  };
}

function createHostRpcRouter({ fixturesDir, portalTickets, chunkedPut, portalTimers, portalIntervalMs }) {
  return (peer, frame) => {
    if (frame.type === "ping") {
      peer.send({ type: "pong", t: frame.t, ...(typeof frame.ch === "string" ? { ch: frame.ch } : {}) });
      return;
    }
    if (frame.type === "stream_subscribe" && frame.stream === "portal") {
      const streamId = String(frame.id);
      peer.send({ type: "stream_open", id: streamId, result: { kind: "portal" } });
      let seq = 0;
      const timer = setInterval(() => {
        seq += 1;
        const payload = makeSyntheticJpegFrame(WEBRTC_PORTAL_FRAME_BYTES, seq);
        const pkt = encodeBinaryPortalStreamFrame(
          streamId,
          { portalId: "live-screen", seq, mime: "image/jpeg", width: 1280, height: 720, at: Date.now() },
          payload,
        );
        peer.sendBinary?.(pkt);
      }, portalIntervalMs);
      timer.unref?.();
      portalTimers.set(streamId, timer);
      return;
    }
    if (frame.type === "stream_unsubscribe") {
      const streamId = String(frame.id);
      const timer = portalTimers.get(streamId);
      if (timer) {
        clearInterval(timer);
        portalTimers.delete(streamId);
      }
      return;
    }
    if (frame.type === "rpc") {
      const id = String(frame.id);
      const method = String(frame.method);
      const params = frame.params && typeof frame.params === "object" ? frame.params : {};
      void (async () => {
        try {
          if (method === "portal.input") {
            peer.send({ type: "rpc_result", id, result: { ok: true } });
            return;
          }
          if (method === "files.read") {
            const repeatCount = Math.min(20_000, Math.max(1, Number(params.maxBytes ?? UTF8_DRIFT_CJK_CHARS)));
            peer.send({ type: "rpc_result", id, result: { text: "中".repeat(repeatCount) } });
            return;
          }
          if (method === "portal.fileTicket") {
            const ticket = await portalTickets.issueTicket({
              agentCwd: fixturesDir,
              path: String(params.path),
              filesOpts: { roots: [fixturesDir] },
              port: null,
              addrs: [],
            });
            peer.send({ type: "rpc_result", id, result: ticket });
            return;
          }
          if (method === "terminal.putBegin") {
            const begin = await chunkedPut.begin({
              agentKey: String(params.agent || "host-live-webrtc/herdr:t1"),
              source: "herdr",
              localId: "t1",
              name: String(params.name || "upload.bin"),
              mime: typeof params.mime === "string" ? params.mime : "application/octet-stream",
              totalBytes: Number(params.totalBytes),
            });
            peer.send({ type: "rpc_result", id, result: begin });
            return;
          }
          if (method === "terminal.putFinish") {
            const fin = await chunkedPut.finish(String(params.uploadId));
            peer.send({ type: "rpc_result", id, result: fin });
            return;
          }
          peer.send({ type: "rpc_result", id, error: { code: "unsupported", message: `unsupported ${method}` } });
        } catch (err) {
          peer.send({ type: "rpc_result", id, error: { code: "internal", message: err?.message || String(err) } });
        }
      })();
    }
  };
}

// ---------------------------------------------------------------------------
// Suite 1: Real Loopback/LAN WebRTC P2P (4 MiB & 16 MiB + 8 MiB Concurrent Portal)
// ---------------------------------------------------------------------------

export async function runWebRtcP2pLiveSuite(opts = {}) {
  const fileSizes = opts.fileSizes ?? WEBRTC_BENCH_FILE_SIZES_BYTES;
  const concurrentFileBytes = opts.concurrentFileBytes ?? WEBRTC_CONCURRENT_FILE_BYTES;
  const workDir = mkdtempSync(join(tmpdir(), "hp-webrtc-p2p-live-"));
  const fixturesDir = join(workDir, "fixtures");
  const uploadsDir = join(workDir, "uploads");
  await mkdir(fixturesDir, { recursive: true });
  await mkdir(uploadsDir, { recursive: true });

  const portalTickets = new PortalFileTicketStore();
  const chunkedPut = new ChunkedPutManager({
    filesDir: () => uploadsDir,
    putThroughHc: async () => {
      throw new Error("hc not used in herdr mode");
    },
  });

  let hostPeer = null;
  let hostDisconnects = 0;
  let clientDisconnects = 0;
  const hostLogs = [];
  const portalTimers = new Map();

  const server = new WebRtcDirectServer({
    hostId: () => "host-live-webrtc",
    iceServers: [],
    chunkedPut,
    portalTickets,
    onOpen: (peer) => {
      hostPeer = peer;
    },
    onClose: () => {
      hostDisconnects += 1;
      for (const timer of portalTimers.values()) clearInterval(timer);
      portalTimers.clear();
    },
    onFrame: createHostRpcRouter({
      fixturesDir,
      portalTickets,
      chunkedPut,
      portalTimers,
      portalIntervalMs: PORTAL_FRAME_INTERVAL_MS,
    }),
    log: (level, kind, msg, data) => {
      hostLogs.push({ level, kind, msg, data });
    },
  });

  const clientPc = new RTCPeerConnection({
    iceServers: [],
    iceUseIpv4: true,
    iceUseIpv6: false,
  });

  let intentionalTeardown = false;
  clientPc.connectionStateChange.subscribe((st) => {
    if (!intentionalTeardown && (st === "failed" || st === "closed" || st === "disconnected")) {
      clientDisconnects += 1;
    }
  });

  const portalReceived = [];
  const onPortalBinary = (bytes) => {
    const decoded = decodeBinaryPortalStreamFrame(bytes);
    if (decoded) {
      portalReceived.push({
        seq: Number(decoded.meta.seq ?? 0),
        bytes: decoded.bytes.byteLength,
        at: performance.now(),
      });
    }
  };

  try {
    const rpcDc = clientPc.createDataChannel(WEBRTC_RPC_CHANNEL, { ordered: true });
    const fastDc = clientPc.createDataChannel(WEBRTC_FAST_CHANNEL, { ordered: true });
    const bulkDc = clientPc.createDataChannel(WEBRTC_BULK_CHANNEL, { ordered: true });
    const portalDc = clientPc.createDataChannel(WEBRTC_PORTAL_CHANNEL, { ordered: false, maxRetransmits: 0 });
    const mux = createRealControlMux({ rpcDc, fastDc, bulkDc, portalDc }, onPortalBinary);

    const handshakeStart = performance.now();
    const offer = await clientPc.createOffer();
    await clientPc.setLocalDescription(offer);

    const stallProbe = startEventLoopStallProbe(5);
    const offerStart = performance.now();
    const answer = await server.acceptOffer("viewer-live-peer", {
      type: "offer",
      sdp: clientPc.localDescription.sdp,
    });
    const acceptOfferMs = Number((performance.now() - offerStart).toFixed(2));
    const acceptOfferEventLoopMaxMs = await stallProbe.stop();

    await clientPc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    patchClientWeriftSctp(clientPc);

    await Promise.all([waitDcOpen(rpcDc), waitDcOpen(fastDc), waitDcOpen(bulkDc), waitDcOpen(portalDc)]);
    await mux.waitWelcome();
    const handshakeMs = Number((performance.now() - handshakeStart).toFixed(2));

    // 1A. Sequential bidirectional 4 MiB and 16 MiB transfers (hp-get + hp-put)
    const transfers = [];
    for (const sizeBytes of fileSizes) {
      const mibLabel = `${Math.round(sizeBytes / MIB)}MiB`;
      const payload = randomBytes(sizeBytes);
      const expectedSha256 = createHash("sha256").update(payload).digest("hex");
      const fixtureName = `p2p-fixture-${mibLabel}.bin`;
      writeFileSync(join(fixturesDir, fixtureName), payload);

      transfers.push(
        await transferViaHpGet({ clientPc, mux, label: `get-${mibLabel}`, fileName: fixtureName, expectedBytes: sizeBytes, expectedSha256 }),
      );
      transfers.push(
        await transferViaHpPut({ clientPc, mux, label: `put-${mibLabel}`, fileName: `uploaded-${mibLabel}.bin`, payloadBuf: payload, expectedSha256 }),
      );
    }

    // 1B. Concurrent bidirectional 8 MiB get + 8 MiB put + 30fps hp-portal + hp-fast control
    const concPayloadDown = randomBytes(concurrentFileBytes);
    const concDownSha = createHash("sha256").update(concPayloadDown).digest("hex");
    const concFixtureName = "p2p-concurrent-down.bin";
    await writeFile(join(fixturesDir, concFixtureName), concPayloadDown);

    const concPayloadUp = randomBytes(concurrentFileBytes);
    const concUpSha = createHash("sha256").update(concPayloadUp).digest("hex");

    portalReceived.length = 0;
    const portalStreamId = "p2p-portal-1";
    await mux.subscribePortal(portalStreamId);

    const bootDeadline = performance.now() + 2_000;
    while (portalReceived.length === 0 && performance.now() < bootDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const portalBeforeOverlap = portalReceived.length;
    const overlapStart = performance.now();

    const pingRtts = [];
    let pingSent = 0;
    let pingTimeouts = 0;
    const inputRtts = [];
    let inputSent = 0;
    let inputTimeouts = 0;
    const inFlightProbes = new Set();
    let probing = true;

    const probeTimer = setInterval(() => {
      if (!probing) return;
      pingSent += 1;
      const pPing = mux
        .ping({ lane: "fast", timeoutMs: WEBRTC_CONTROL_TIMEOUT_MS })
        .then((ms) => pingRtts.push(ms))
        .catch(() => {
          pingTimeouts += 1;
        })
        .finally(() => inFlightProbes.delete(pPing));
      inFlightProbes.add(pPing);

      inputSent += 1;
      const pInput = mux
        .callRpc(
          "portal.input",
          { portalId: "live-screen", input: { type: "mouse", action: "move", nx: 0.5, ny: 0.5 } },
          { lane: "fast", timeoutMs: WEBRTC_CONTROL_TIMEOUT_MS },
        )
        .then(({ rttMs }) => inputRtts.push(rttMs))
        .catch(() => {
          inputTimeouts += 1;
        })
        .finally(() => inFlightProbes.delete(pInput));
      inFlightProbes.add(pInput);
    }, WEBRTC_CONTROL_PROBE_INTERVAL_MS);
    probeTimer.unref?.();

    const concMem = startMemorySampler();
    const concLabelMb = `${Math.round(concurrentFileBytes / MIB)}MiB`;
    const runSafeTransfer = async (fn, label, direction, expectedBytes) => {
      try {
        return await fn();
      } catch (err) {
        return {
          label,
          direction,
          bytes: 0,
          expectedBytes,
          expectedSha256: null,
          actualSha256: null,
          sha256Match: false,
          ttfbMs: null,
          elapsedMs: Number((performance.now() - overlapStart).toFixed(2)),
          throughputMBs: 0,
          error: err?.message || String(err),
        };
      }
    };
    const [concGet, concPut] = await Promise.all([
      runSafeTransfer(
        () =>
          transferViaHpGet({
            clientPc,
            mux,
            label: `concurrent-get-${concLabelMb}`,
            fileName: concFixtureName,
            expectedBytes: concurrentFileBytes,
            expectedSha256: concDownSha,
          }),
        `concurrent-get-${concLabelMb}`,
        "hp-get",
        concurrentFileBytes,
      ),
      runSafeTransfer(
        () =>
          transferViaHpPut({
            clientPc,
            mux,
            label: `concurrent-put-${concLabelMb}`,
            fileName: `p2p-concurrent-up-${concLabelMb}.bin`,
            payloadBuf: concPayloadUp,
            expectedSha256: concUpSha,
          }),
        `concurrent-put-${concLabelMb}`,
        "hp-put",
        concurrentFileBytes,
      ),
    ]);
    const overlapEnd = performance.now();
    probing = false;
    clearInterval(probeTimer);
    await Promise.allSettled([...inFlightProbes]);

    rpcDc.send(JSON.stringify({ type: "stream_unsubscribe", id: portalStreamId }));
    const concMemStats = concMem.stop();
    const hostQueueStats = hostPeer?.queueStats?.() ?? {};
    const portalDuringOverlap = portalReceived.filter((f) => f.at >= overlapStart && f.at <= overlapEnd);

    const concurrent = {
      elapsedMs: Number((overlapEnd - overlapStart).toFixed(2)),
      hpGet: concGet,
      hpPut: concPut,
      portalFramesBeforeOverlap: portalBeforeOverlap,
      portalFramesDuringOverlap: portalDuringOverlap.length,
      portalFramesTotalReceived: portalReceived.length,
      portalFramesSentByHost: hostQueueStats.sentPortalFrames ?? 0,
      portalFramesDroppedByBackpressure: hostQueueStats.droppedPortalFrames ?? 0,
      ping: summarizeRtts(pingRtts, pingSent, pingTimeouts),
      portalInput: summarizeRtts(inputRtts, inputSent, inputTimeouts),
      ...concMemStats,
    };

    intentionalTeardown = true;
    return {
      ok:
        transfers.every((t) => t.sha256Match) &&
        concGet.sha256Match &&
        concPut.sha256Match &&
        concurrent.portalFramesDuringOverlap >= WEBRTC_ACCEPTANCE_MIN_CONCURRENT_PORTAL_FRAMES &&
        concurrent.ping.timeouts === 0 &&
        concurrent.portalInput.timeouts === 0 &&
        (concurrent.portalInput.p95Ms ?? Infinity) <= WEBRTC_ACCEPTANCE_CONTROL_P95_MS &&
        hostDisconnects === 0 &&
        clientDisconnects === 0,
      handshakeMs,
      acceptOfferMs,
      acceptOfferEventLoopMaxMs,
      hostDisconnects,
      clientDisconnects,
      transfers,
      concurrent,
      hostLogCount: hostLogs.length,
    };
  } finally {
    intentionalTeardown = true;
    for (const timer of portalTimers.values()) clearInterval(timer);
    portalTimers.clear();
    await clientPc.close().catch(() => {});
    server.stop();
    chunkedPut.dispose();
    rmSync(workDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 2: Real WAN UDP Impairment (50ms RTT + 1% loss) & P0 WebRTC Regressions
// ---------------------------------------------------------------------------

function rewriteSdpSingleUdpCandidate(sdp, proxyPort) {
  const lines = sdp.split("\r\n");
  let firstReplaced = false;
  const out = [];
  for (const line of lines) {
    if (line.startsWith("a=candidate:")) {
      if (!firstReplaced && /\sudp\s/i.test(line)) {
        firstReplaced = true;
        out.push(line.replace(/(\d+\.\d+\.\d+\.\d+)\s+\d+(\s+typ\s+\S+)/, `127.0.0.1 ${proxyPort}$2`));
      }
      continue;
    }
    out.push(line);
  }
  return out.join("\r\n");
}

function extractFirstUdpHostCandidate(sdp) {
  const m = sdp.match(/a=candidate:\S+\s+1\s+udp\s+\d+\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+)\s+typ host/i);
  if (!m) throw new Error("No IPv4 UDP host candidate found in SDP");
  return { address: m[1], port: Number(m[2]) };
}

export async function runWebRtcWanAndEdgeLiveSuite() {
  const workDir = mkdtempSync(join(tmpdir(), "hp-webrtc-wan-live-"));
  const fixturesDir = join(workDir, "fixtures");
  const uploadsDir = join(workDir, "uploads");
  await mkdir(fixturesDir, { recursive: true });
  await mkdir(uploadsDir, { recursive: true });

  const portalTickets = new PortalFileTicketStore();
  const chunkedPut = new ChunkedPutManager({
    filesDir: () => uploadsDir,
    putThroughHc: async () => {
      throw new Error("hc not used in herdr mode");
    },
  });

  // Real bidirectional UDP WAN proxy (25ms each way = 50ms RTT + deterministic 1% loss once enabled)
  const sockHostSide = dgram.createSocket("udp4");
  const sockClientSide = dgram.createSocket("udp4");
  await Promise.all([
    new Promise((resolve) => sockHostSide.bind(0, "127.0.0.1", resolve)),
    new Promise((resolve) => sockClientSide.bind(0, "127.0.0.1", resolve)),
  ]);

  let hostEndpoint = null;
  let clientEndpoint = null;
  let lossEnabled = false;
  let udpPacketSeq = 0;
  let udpDroppedPackets = 0;
  let proxyClosed = false;

  sockHostSide.on("message", (msg, rinfo) => {
    hostEndpoint = { address: rinfo.address, port: rinfo.port };
    if (!clientEndpoint || proxyClosed) return;
    udpPacketSeq += 1;
    if (lossEnabled && udpPacketSeq % WAN_UDP_LOSS_PERIOD_PACKETS === 0) {
      udpDroppedPackets += 1;
      return;
    }
    const copy = Buffer.from(msg);
    setTimeout(() => {
      if (!proxyClosed) {
        try { sockClientSide.send(copy, clientEndpoint.port, clientEndpoint.address); } catch { /* ignore */ }
      }
    }, WAN_UDP_ONE_WAY_DELAY_MS).unref?.();
  });

  sockClientSide.on("message", (msg, rinfo) => {
    clientEndpoint = { address: rinfo.address, port: rinfo.port };
    if (!hostEndpoint || proxyClosed) return;
    udpPacketSeq += 1;
    if (lossEnabled && udpPacketSeq % WAN_UDP_LOSS_PERIOD_PACKETS === 0) {
      udpDroppedPackets += 1;
      return;
    }
    const copy = Buffer.from(msg);
    setTimeout(() => {
      if (!proxyClosed) {
        try { sockHostSide.send(copy, hostEndpoint.port, hostEndpoint.address); } catch { /* ignore */ }
      }
    }, WAN_UDP_ONE_WAY_DELAY_MS).unref?.();
  });

  let hostDisconnects = 0;
  let clientDisconnects = 0;
  let intentionalTeardown = false;
  const portalTimers = new Map();

  const server = new WebRtcDirectServer({
    hostId: () => "host-wan-webrtc",
    iceServers: [],
    chunkedPut,
    portalTickets,
    onClose: () => {
      hostDisconnects += 1;
      for (const timer of portalTimers.values()) clearInterval(timer);
      portalTimers.clear();
    },
    onFrame: createHostRpcRouter({
      fixturesDir,
      portalTickets,
      chunkedPut,
      portalTimers,
      portalIntervalMs: WAN_PORTAL_INTERVAL_MS,
    }),
  });

  const clientPc = new RTCPeerConnection({
    iceServers: [],
    iceUseIpv4: true,
    iceUseIpv6: false,
  });
  clientPc.connectionStateChange.subscribe((st) => {
    if (!intentionalTeardown && (st === "failed" || st === "closed" || st === "disconnected")) {
      clientDisconnects += 1;
    }
  });

  const portalReceived = [];
  const onPortalBinary = (bytes) => {
    const decoded = decodeBinaryPortalStreamFrame(bytes);
    if (decoded) {
      portalReceived.push({ seq: Number(decoded.meta.seq ?? 0), at: performance.now() });
    }
  };

  try {
    // Intentionally omit `hp-fast` to mirror Mobile/single-RPC peers where `hp-rpc` carries heartbeats!
    const rpcDc = clientPc.createDataChannel(WEBRTC_RPC_CHANNEL, { ordered: true });
    const portalDc = clientPc.createDataChannel(WEBRTC_PORTAL_CHANNEL, { ordered: false, maxRetransmits: 0 });
    const mux = createRealControlMux({ rpcDc, fastDc: null, bulkDc: null, portalDc }, onPortalBinary);

    const offer = await clientPc.createOffer();
    await clientPc.setLocalDescription(offer);
    clientEndpoint = extractFirstUdpHostCandidate(clientPc.localDescription.sdp);

    const answer = await server.acceptOffer("viewer-wan-peer", {
      type: "offer",
      sdp: rewriteSdpSingleUdpCandidate(clientPc.localDescription.sdp, sockHostSide.address().port),
    });
    hostEndpoint = extractFirstUdpHostCandidate(answer.sdp);

    await clientPc.setRemoteDescription({
      type: "answer",
      sdp: rewriteSdpSingleUdpCandidate(answer.sdp, sockClientSide.address().port),
    });
    patchClientWeriftSctp(clientPc);

    await Promise.all([waitDcOpen(rpcDc), waitDcOpen(portalDc)]);
    await mux.waitWelcome();

    const baselinePingRttMs = Number((await mux.ping({ lane: "rpc" })).toFixed(2));
    const hostActive = [...server.peers.values()][0];
    const hostRpcDc = hostActive?.rpcDc;
    const hostSctpTransport = hostActive?.pc?.sctpTransport;

    // 2A. UTF-8 multibyte Chinese JSON `dc.bufferedAmount` negative-drift probe
    await mux.callRpc("files.read", { maxBytes: UTF8_DRIFT_CJK_CHARS }, { lane: "rpc", timeoutMs: 10_000 });
    await new Promise((r) => setTimeout(r, 120));
    const hostRpcBufferedAfterUtf8 = hostRpcDc ? Number(hostRpcDc.bufferedAmount) : null;
    const utf8DriftOk = hostRpcBufferedAfterUtf8 !== null && hostRpcBufferedAfterUtf8 >= 0;

    // 2B. Real WAN 50ms RTT + 1% loss: 4 MiB hp-get + 4 MiB hp-put + 20fps hp-portal + hp-rpc heartbeat
    lossEnabled = true;
    const wanDownPayload = randomBytes(WAN_WEBRTC_FILE_BYTES);
    const wanDownSha = createHash("sha256").update(wanDownPayload).digest("hex");
    await writeFile(join(fixturesDir, "wan-4mib.bin"), wanDownPayload);
    const wanUpPayload = randomBytes(WAN_WEBRTC_FILE_BYTES);
    const wanUpSha = createHash("sha256").update(wanUpPayload).digest("hex");

    portalReceived.length = 0;
    const portalStreamId = "wan-portal-1";
    await mux.subscribePortal(portalStreamId);

    const rpcPingRtts = [];
    let rpcPingSent = 0;
    let rpcPingTimeouts = 0;
    const inFlightPings = new Set();
    let pingRunning = true;
    const pingTimer = setInterval(() => {
      if (!pingRunning) return;
      rpcPingSent += 1;
      const p = mux
        .ping({ lane: "rpc", timeoutMs: WEBRTC_CONTROL_TIMEOUT_MS })
        .then((ms) => rpcPingRtts.push(ms))
        .catch(() => {
          rpcPingTimeouts += 1;
        })
        .finally(() => inFlightPings.delete(p));
      inFlightPings.add(p);
    }, 200);
    pingTimer.unref?.();

    const wanRunSafe = async (fn, label, direction, expectedBytes) => {
      const started = performance.now();
      try {
        return await fn();
      } catch (err) {
        return {
          label,
          direction,
          bytes: 0,
          expectedBytes,
          expectedSha256: null,
          actualSha256: null,
          sha256Match: false,
          ttfbMs: null,
          elapsedMs: Number((performance.now() - started).toFixed(2)),
          throughputMBs: 0,
          error: err?.message || String(err),
        };
      }
    };

    const wanGet = await wanRunSafe(
      () =>
        transferViaHpGet({
          clientPc,
          mux,
          label: "wan-get-4MiB",
          fileName: "wan-4mib.bin",
          expectedBytes: WAN_WEBRTC_FILE_BYTES,
          expectedSha256: wanDownSha,
          timeoutMs: 25_000,
        }),
      "wan-get-4MiB",
      "hp-get",
      WAN_WEBRTC_FILE_BYTES,
    );
    const wanPut = await wanRunSafe(
      () =>
        transferViaHpPut({
          clientPc,
          mux,
          label: "wan-put-4MiB",
          fileName: "wan-up-4mib.bin",
          payloadBuf: wanUpPayload,
          expectedSha256: wanUpSha,
          timeoutMs: 25_000,
        }),
      "wan-put-4MiB",
      "hp-put",
      WAN_WEBRTC_FILE_BYTES,
    );

    pingRunning = false;
    clearInterval(pingTimer);
    await Promise.allSettled([...inFlightPings]);
    rpcDc.send(JSON.stringify({ type: "stream_unsubscribe", id: portalStreamId }));
    const wanPortalFramesReceived = portalReceived.length;
    const wanRpcPing = summarizeRtts(rpcPingRtts, rpcPingSent, rpcPingTimeouts);

    // 2C. Real `hp-get` mid-transfer cancel + immediate SCTP `streamId` reuse deadlock check
    const reuseTargetBytes = randomBytes(WAN_REUSE_GET_BYTES);
    const reuseTargetSha = createHash("sha256").update(reuseTargetBytes).digest("hex");
    await writeFile(join(fixturesDir, "wan-reuse-512k.bin"), reuseTargetBytes);

    const { result: ticketLarge } = await mux.callRpc("portal.fileTicket", { path: "wan-4mib.bin" }, { lane: "rpc", timeoutMs: 10_000 });
    const { result: ticketSmall } = await mux.callRpc("portal.fileTicket", { path: "wan-reuse-512k.bin" }, { lane: "rpc", timeoutMs: 10_000 });

    const get1 = clientPc.createDataChannel(WEBRTC_GET_CHANNEL, { ordered: true });
    await waitDcOpen(get1);
    const reusedStreamId = get1.id;

    await new Promise((resolve, reject) => {
      let rx = 0;
      const t = setTimeout(() => reject(new Error("hp-get #1 failed to receive first 64 KiB before cancel")), 8_000);
      get1.onMessage.subscribe((raw) => {
        if (typeof raw !== "string") {
          rx += Buffer.isBuffer(raw) ? raw.byteLength : raw.length;
          if (rx >= 64 * KIB) {
            clearTimeout(t);
            try { get1.close(); } catch { /* ignore */ }
            resolve();
          }
        }
      });
      get1.send(JSON.stringify({ type: "get", token: ticketLarge.token }));
    });

    // Allow 4 RTTs (200ms) for SCTP RECONFIG OutgoingSSNReset to complete on both peers
    await new Promise((r) => setTimeout(r, 200));
    const hostLeftoverDcQueue = Array.isArray(hostSctpTransport?.dataChannelQueue)
      ? hostSctpTransport.dataChannelQueue.filter((entry) => entry[0]?.id === reusedStreamId).length
      : 0;
    const hostLeftoverOutboundQueue = Array.isArray(hostSctpTransport?.sctp?.outboundQueue)
      ? hostSctpTransport.sctp.outboundQueue.filter((chunk) => chunk.streamId === reusedStreamId).length
      : 0;

    // Simulate Chromium/libwebrtc reusing the lowest freed SCTP streamId for the next `hp-get`
    if (clientPc.sctpTransport && typeof reusedStreamId === "number") {
      clientPc.sctpTransport.dataChannelId = reusedStreamId;
    }
    const get2 = clientPc.createDataChannel(WEBRTC_GET_CHANNEL, { ordered: true });
    const reuseStartedAt = performance.now();
    const reuseResult = await new Promise((resolve) => {
      const hash = createHash("sha256");
      let rx = 0;
      let settled = false;
      const done = (ok, reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stateSub?.unSubscribe?.();
        msgSub?.unSubscribe?.();
        const sha = hash.digest("hex");
        resolve({
          ok: ok && rx === WAN_REUSE_GET_BYTES && sha === reuseTargetSha,
          reusedStreamId,
          get2Id: get2.id,
          get2State: get2.readyState,
          receivedBytes: rx,
          expectedBytes: WAN_REUSE_GET_BYTES,
          sha256Match: rx === WAN_REUSE_GET_BYTES && sha === reuseTargetSha,
          elapsedMs: Number((performance.now() - reuseStartedAt).toFixed(2)),
          hostLeftoverDcQueue,
          hostLeftoverOutboundQueue,
          ...(reason ? { reason } : {}),
        });
      };
      const timer = setTimeout(() => done(false, `deadlocked/timed out after ${WAN_REUSE_GET_TIMEOUT_MS}ms`), WAN_REUSE_GET_TIMEOUT_MS);
      const sendReq = () => {
        try { get2.send(JSON.stringify({ type: "get", token: ticketSmall.token })); } catch (e) { done(false, e?.message); }
      };
      const stateSub = get2.stateChanged.subscribe((st) => {
        if (st === "open") sendReq();
        else if (st === "closed" || st === "closing") done(false, "get2 closed prematurely");
      });
      const msgSub = get2.onMessage.subscribe((raw) => {
        if (typeof raw === "string") {
          const msg = JSON.parse(raw);
          if (msg.type === "eof") done(true);
          else if (msg.type === "error") done(false, msg.message || "error");
        } else {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          hash.update(buf);
          rx += buf.byteLength;
        }
      });
      if (get2.readyState === "open") sendReq();
    });
    try { get2.close(); } catch { /* ignore */ }

    intentionalTeardown = true;
    const wanTransferOk =
      wanGet.sha256Match &&
      wanPut.sha256Match &&
      wanPortalFramesReceived > 0 &&
      wanRpcPing.timeouts === 0 &&
      hostDisconnects === 0 &&
      clientDisconnects === 0;

    return {
      ok: wanTransferOk && utf8DriftOk && reuseResult.ok,
      wanTransferOk,
      utf8DriftOk,
      reuseOk: reuseResult.ok,
      simulatedRttMs: WAN_UDP_RTT_MS,
      measuredBaselinePingRttMs: baselinePingRttMs,
      udpPacketsProxied: udpPacketSeq,
      udpPacketsDropped: udpDroppedPackets,
      hostRpcBufferedAfterUtf8,
      wanGet,
      wanPut,
      wanPortalFramesReceived,
      wanRpcPing,
      streamReuse: reuseResult,
      hostDisconnects,
      clientDisconnects,
    };
  } finally {
    intentionalTeardown = true;
    proxyClosed = true;
    for (const timer of portalTimers.values()) clearInterval(timer);
    portalTimers.clear();
    try { sockHostSide.close(); } catch { /* ignore */ }
    try { sockClientSide.close(); } catch { /* ignore */ }
    await clientPc.close().catch(() => {});
    server.stop();
    chunkedPut.dispose();
    rmSync(workDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 3: Real Throttled TCP Proxy + Real `apps/relay` Remote Desktop Stress
// ---------------------------------------------------------------------------

/**
 * Real loopback TCP proxy applying token-bucket bandwidth throttling + fixed one-way latency
 * AND bounded in-flight queueing with `src.pause()` / `src.resume()` so OS TCP flow control
 * pushes back onto the upstream Relay socket (`conn.ws.bufferedAmount`) exactly like a slow WAN link.
 */
class ThrottledTcpProxy {
  constructor(opts) {
    this.targetHost = opts.targetHost;
    this.targetPort = opts.targetPort;
    this.bytesPerSec = opts.bytesPerSec;
    this.oneWayDelayMs = opts.oneWayDelayMs;
    this.inflightCapBytes = opts.inflightCapBytes ?? RELAY_PROXY_INFLIGHT_CAP_BYTES;
    this.burstBytes = opts.burstBytes ?? RELAY_PROXY_BURST_BYTES;
    this.tickMs = opts.tickMs ?? RELAY_PROXY_TICK_MS;
    this.sockets = new Set();
    this.timers = new Set();
    this.stats = {
      downlinkBytes: 0,
      uplinkBytes: 0,
      downlinkPauseCount: 0,
      uplinkPauseCount: 0,
    };
    this.server = net.createServer((clientSock) => this.handleConnection(clientSock));
  }

  async listen() {
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    return this.server.address().port;
  }

  handleConnection(clientSock) {
    clientSock.setNoDelay(true);
    const upstreamSock = net.createConnection({ host: this.targetHost, port: this.targetPort });
    upstreamSock.setNoDelay(true);
    this.sockets.add(clientSock);
    this.sockets.add(upstreamSock);

    const pipeThrottled = (src, dst, dir) => {
      const queue = [];
      let queuedBytes = 0;
      let paused = false;
      let dstBackpressured = false;
      let tokens = this.burstBytes;
      let lastRefill = performance.now();
      let closed = false;

      const drain = () => {
        if (closed || dst.destroyed || dstBackpressured) return;
        const now = performance.now();
        const dtSec = Math.max(0, (now - lastRefill) / 1000);
        lastRefill = now;
        tokens = Math.min(this.burstBytes, tokens + dtSec * this.bytesPerSec);

        while (queue.length > 0 && tokens >= 1 && !dstBackpressured) {
          const head = queue[0];
          if (head.releaseAt > now) break;
          const take = Math.min(head.buf.length, Math.floor(tokens));
          if (take <= 0) break;
          let chunk;
          if (take === head.buf.length) {
            chunk = head.buf;
            queue.shift();
          } else {
            chunk = head.buf.subarray(0, take);
            head.buf = head.buf.subarray(take);
          }
          tokens -= chunk.length;
          queuedBytes -= chunk.length;
          if (dir === "down") this.stats.downlinkBytes += chunk.length;
          else this.stats.uplinkBytes += chunk.length;

          const ok = dst.write(chunk);
          if (!ok) {
            dstBackpressured = true;
            dst.once("drain", () => {
              dstBackpressured = false;
              drain();
            });
          }
        }

        if (paused && queuedBytes <= Math.floor(this.inflightCapBytes / 2) && !src.destroyed) {
          paused = false;
          src.resume();
        }
      };

      const timer = setInterval(drain, this.tickMs);
      timer.unref?.();
      this.timers.add(timer);

      src.on("data", (buf) => {
        if (closed) return;
        queue.push({ buf, releaseAt: performance.now() + this.oneWayDelayMs });
        queuedBytes += buf.length;
        if (!paused && queuedBytes >= this.inflightCapBytes) {
          paused = true;
          if (dir === "down") this.stats.downlinkPauseCount += 1;
          else this.stats.uplinkPauseCount += 1;
          src.pause();
        }
        drain();
      });

      const stopPipe = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        this.timers.delete(timer);
        queue.length = 0;
        if (!dst.destroyed) dst.end();
      };

      src.on("end", () => {
        const waitFlush = setInterval(() => {
          drain();
          if (queue.length === 0 || dst.destroyed) {
            clearInterval(waitFlush);
            stopPipe();
          }
        }, this.tickMs);
        waitFlush.unref?.();
      });
      src.on("error", () => {
        stopPipe();
        dst.destroy();
      });
      src.on("close", stopPipe);
    };

    pipeThrottled(upstreamSock, clientSock, "down");
    pipeThrottled(clientSock, upstreamSock, "up");

    const cleanupPair = () => {
      this.sockets.delete(clientSock);
      this.sockets.delete(upstreamSock);
    };
    clientSock.on("close", cleanupPair);
    upstreamSock.on("close", cleanupPair);
  }

  async close() {
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await new Promise((resolve) => this.server.close(() => resolve()));
  }
}

export async function runSingleRelayStressScenario({ mode, durationMs = RELAY_STRESS_DURATION_MS, kernelLoopbackBufferBytes }) {
  const kernelBufBytes = kernelLoopbackBufferBytes ?? (await measureLoopbackKernelTcpBufferBytes());
  const kernelDrainMs = Math.round((kernelBufBytes / RELAY_PROXY_BANDWIDTH_BYTES_PER_SEC) * 1000);
  const portalInputP95BudgetMs = RELAY_ACCEPTANCE_INPUT_P95_CEILING_MS;
  const bufferPeakBudgetBytes =
    mode === "binary" ? RELAY_ACCEPTANCE_BINARY_BUFFER_PEAK_BYTES : RELAY_ACCEPTANCE_JSON_BUFFER_PEAK_BYTES;

  const relayLogs = [];
  let hit16MbLogCount = 0;
  let relayCloseLogCount = 0;
  let backpressureLogCount = 0;

  const relay = new Relay({
    dbPath: ":memory:",
    releasePollIntervalMs: 0,
    autoSyncUiBundles: false,
    pluginModelSyncIntervalMs: 0,
    log: (line) => {
      const text = String(line);
      relayLogs.push(text);
      if (/\b(?:1[56]|[2-9]\d)\s*MB behind; dropping stream events/i.test(text)) hit16MbLogCount += 1;
      if (/behind; (?:dropping stream events|applying latest-frame)/i.test(text)) backpressureLogCount += 1;
      if (/closing its socket to free/i.test(text)) relayCloseLogCount += 1;
    },
  });

  const relayPort = await relay.listen(0, "127.0.0.1");
  const proxy = new ThrottledTcpProxy({
    targetHost: "127.0.0.1",
    targetPort: relayPort,
    bytesPerSec: RELAY_PROXY_BANDWIDTH_BYTES_PER_SEC,
    oneWayDelayMs: RELAY_PROXY_ONE_WAY_DELAY_MS,
  });
  const proxyPort = await proxy.listen();

  const hostDev = relay.store.createDevice({ kind: "host", name: "bench-host" });
  const viewerDev = relay.store.createDevice({ kind: "viewer", name: "bench-mobile-viewer" });

  let hostWs = null;
  let viewerWs = null;
  let hostDisconnects = 0;
  let viewerDisconnects = 0;
  let intentionalClose = false;
  let frameTimer = null;
  let samplerTimer = null;
  const controlTimers = [];

  try {
    hostWs = new WebSocket(`ws://127.0.0.1:${relayPort}/v1/ws`, {
      headers: { Authorization: `Bearer ${hostDev.token}` },
    });
    viewerWs = new WebSocket(`ws://127.0.0.1:${proxyPort}/v1/ws`, {
      headers: { Authorization: `Bearer ${viewerDev.token}` },
    });

    hostWs.on("close", () => {
      if (!intentionalClose) hostDisconnects += 1;
    });
    viewerWs.on("close", () => {
      if (!intentionalClose) viewerDisconnects += 1;
    });

    await Promise.all([
      new Promise((resolve, reject) => {
        hostWs.once("open", resolve);
        hostWs.once("error", reject);
      }),
      new Promise((resolve, reject) => {
        viewerWs.once("open", resolve);
        viewerWs.once("error", reject);
      }),
    ]);

    let hostPortalRelayId = null;
    let portalOpenResolve = null;
    const portalOpenPromise = new Promise((resolve) => {
      portalOpenResolve = resolve;
    });
    let hostInputCount = 0;

    hostWs.on("message", (raw, isBinary) => {
      if (isBinary) return;
      const frame = JSON.parse(raw.toString("utf8"));
      if (frame.type === "stream_subscribe" && frame.stream === "portal") {
        hostPortalRelayId = String(frame.id);
        hostWs.send(JSON.stringify({ type: "stream_open", id: hostPortalRelayId, result: { kind: "portal" } }));
        return;
      }
      if (frame.type === "rpc") {
        const id = String(frame.id);
        const method = String(frame.method);
        if (method === "portal.input") {
          hostInputCount += 1;
          hostWs.send(JSON.stringify({ type: "rpc_result", id, result: { ok: true, seq: hostInputCount } }));
        } else if (method === "direct.offer") {
          hostWs.send(
            JSON.stringify({
              type: "rpc_result",
              id,
              result: { addrs: ["127.0.0.1"], port: 0, token: "bench-offer-token", expiresAt: Date.now() + 30_000 },
            }),
          );
        } else if (method === "session.events") {
          hostWs.send(
            JSON.stringify({
              type: "rpc_result",
              id,
              result: { events: [{ seq: 1, kind: "assistant_text", text: "ok" }], nextSeq: 2 },
            }),
          );
        }
      }
    });

    const pendingRpc = new Map();
    const pendingPings = new Map();
    let viewerPortalFramesReceived = 0;
    let viewerPortalBytesReceived = 0;
    let viewerLastSeq = 0;
    let orphanDeltaAfterGap = 0;

    viewerWs.on("message", (raw, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : new Uint8Array(raw);
        const packets = isPortalBatchPacket(buf) ? (decodeBinaryPortalBatch(buf) ?? []) : [buf];
        for (const pkt of packets) {
          if (isPortalVideoPacket(pkt)) {
            const dec = decodePortalVideoFrame(pkt);
            if (!dec) continue;
            viewerPortalFramesReceived += 1;
            viewerPortalBytesReceived += dec.payload.byteLength;
            if (viewerLastSeq > 0 && dec.seq > viewerLastSeq + 1 && !dec.keyframe) {
              orphanDeltaAfterGap += 1;
            }
            viewerLastSeq = dec.seq;
          }
        }
        return;
      }
      const frame = JSON.parse(raw.toString("utf8"));
      if (frame.type === "stream_open" && frame.id === "portal-live-1") {
        portalOpenResolve?.();
        return;
      }
      if (frame.type === "stream_event" && frame.event?.kind === "portal_frame") {
        viewerPortalFramesReceived += 1;
        viewerPortalBytesReceived += typeof frame.event.data === "string" ? frame.event.data.length : 0;
        viewerLastSeq = Number(frame.event.seq ?? viewerLastSeq);
        return;
      }
      if (frame.type === "rpc_result") {
        const entry = pendingRpc.get(String(frame.id));
        if (entry) {
          pendingRpc.delete(String(frame.id));
          entry.resolve(performance.now() - entry.startedAt);
        }
        return;
      }
      if (frame.type === "pong") {
        const entry = pendingPings.get(frame.t);
        if (entry) {
          pendingPings.delete(frame.t);
          entry.resolve(performance.now() - entry.startedAt);
        }
      }
    });

    viewerWs.send(
      JSON.stringify({
        type: "stream_subscribe",
        id: "portal-live-1",
        to: hostDev.device.id,
        stream: "portal",
        params:
          mode === "binary"
            ? { portalId: "desktop-1", binaryFrames: true, relayBinary: true, videoCodecs: ["h264"] }
            : { portalId: "desktop-1", binaryFrames: false },
      }),
    );

    let portalOpenTimer;
    await Promise.race([
      portalOpenPromise.finally(() => clearTimeout(portalOpenTimer)),
      new Promise((_, reject) => {
        portalOpenTimer = setTimeout(() => reject(new Error("portal stream_open timed out")), 5_000);
      }),
    ]);

    const poolCount = 12;
    const jsonFramePool =
      mode === "json"
        ? Array.from({ length: poolCount }, (_, i) => makeSyntheticJpegFrame(RELAY_JSON_FRAME_RAW_BYTES, i + 1).toString("base64"))
        : [];
    const binaryIdrPool =
      mode === "binary"
        ? Array.from({ length: 4 }, (_, i) => makeSyntheticH264Payload(RELAY_BINARY_FRAME_BYTES, i + 1, true))
        : [];
    const binaryDeltaPool =
      mode === "binary"
        ? Array.from({ length: poolCount }, (_, i) => makeSyntheticH264Payload(RELAY_BINARY_FRAME_BYTES, i + 1, false))
        : [];

    const relayBufferSamples = [];
    let relayBufferPeakBytes = 0;
    const readRelayViewerBuffered = () => {
      const set = relay.viewerConns?.get(viewerDev.device.id);
      if (!set) return 0;
      let maxBuf = 0;
      for (const c of set) {
        if (c.ws?.bufferedAmount > maxBuf) maxBuf = c.ws.bufferedAmount;
      }
      return maxBuf;
    };

    samplerTimer = setInterval(() => {
      const b = readRelayViewerBuffered();
      relayBufferSamples.push(b);
      if (b > relayBufferPeakBytes) relayBufferPeakBytes = b;
    }, 25);
    samplerTimer.unref?.();

    const mem = startMemorySampler();

    const metrics = {
      portalInput: { rtts: [], sent: 0, timeouts: 0 },
      directOffer: { rtts: [], sent: 0, timeouts: 0 },
      ping: { rtts: [], sent: 0, timeouts: 0 },
      sessionEvents: { rtts: [], sent: 0, timeouts: 0 },
    };
    const inFlight = new Set();
    let rpcSeq = 0;
    let pingSeq = 0;
    let running = true;

    const sendControlRpc = (bucketKey, method, params) => {
      if (!running || viewerWs.readyState !== WebSocket.OPEN) return;
      const bucket = metrics[bucketKey];
      bucket.sent += 1;
      const id = `ctl-${++rpcSeq}`;
      const startedAt = performance.now();
      const p = new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingRpc.delete(id);
          bucket.timeouts += 1;
          resolve();
        }, RELAY_CONTROL_RPC_TIMEOUT_MS);
        pendingRpc.set(id, {
          startedAt,
          resolve: (rttMs) => {
            clearTimeout(timer);
            bucket.rtts.push(rttMs);
            resolve();
          },
        });
        try {
          viewerWs.send(JSON.stringify({ type: "rpc", id, to: hostDev.device.id, method, params }));
        } catch {
          clearTimeout(timer);
          pendingRpc.delete(id);
          bucket.timeouts += 1;
          resolve();
        }
      }).finally(() => inFlight.delete(p));
      inFlight.add(p);
    };

    const sendControlPing = () => {
      if (!running || viewerWs.readyState !== WebSocket.OPEN) return;
      metrics.ping.sent += 1;
      const t = ++pingSeq;
      const startedAt = performance.now();
      const p = new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingPings.delete(t);
          metrics.ping.timeouts += 1;
          resolve();
        }, RELAY_CONTROL_RPC_TIMEOUT_MS);
        pendingPings.set(t, {
          startedAt,
          resolve: (rttMs) => {
            clearTimeout(timer);
            metrics.ping.rtts.push(rttMs);
            resolve();
          },
        });
        try {
          viewerWs.send(JSON.stringify({ type: "ping", t }));
        } catch {
          clearTimeout(timer);
          pendingPings.delete(t);
          metrics.ping.timeouts += 1;
          resolve();
        }
      }).finally(() => inFlight.delete(p));
      inFlight.add(p);
    };

    let hostPortalFramesSent = 0;
    const stressStartedAt = performance.now();
    frameTimer = setInterval(() => {
      if (!running || hostWs.readyState !== WebSocket.OPEN || !hostPortalRelayId) return;
      hostPortalFramesSent += 1;
      const seq = hostPortalFramesSent;
      if (mode === "binary") {
        const keyframe = seq === 1 || seq % RELAY_BINARY_GOP_FRAMES === 0;
        const payload = keyframe
          ? binaryIdrPool[seq % binaryIdrPool.length]
          : binaryDeltaPool[seq % binaryDeltaPool.length];
        const pkt = encodePortalVideoFrame({
          streamId: hostPortalRelayId,
          portalId: "desktop-1",
          codec: "h264",
          keyframe,
          lengthPrefixed: false,
          srgb: true,
          refinement: false,
          qpHint: 26,
          seq,
          width: 1280,
          height: 720,
          logicalWidth: 1280,
          logicalHeight: 720,
          timestampUs: seq * PORTAL_FRAME_INTERVAL_MS * 1000,
          payload,
        });
        hostWs.send(pkt, { binary: true, compress: false });
      } else {
        const b64 = jsonFramePool[seq % jsonFramePool.length];
        hostWs.send(
          JSON.stringify({
            type: "stream_event",
            id: hostPortalRelayId,
            event: {
              kind: "portal_frame",
              portalId: "desktop-1",
              seq,
              mime: "image/jpeg",
              width: 1280,
              height: 720,
              at: Date.now(),
              data: b64,
            },
          }),
          { compress: false },
        );
      }
    }, PORTAL_FRAME_INTERVAL_MS);
    frameTimer.unref?.();

    controlTimers.push(
      setInterval(() => sendControlRpc("portalInput", "portal.input", { portalId: "desktop-1", input: { type: "mouse", action: "move", nx: 0.42, ny: 0.58 } }), RELAY_PORTAL_INPUT_INTERVAL_MS),
      setInterval(() => sendControlPing(), RELAY_PING_INTERVAL_MS),
      setInterval(() => sendControlRpc("directOffer", "direct.offer", {}), RELAY_DIRECT_OFFER_INTERVAL_MS),
      setInterval(() => sendControlRpc("sessionEvents", "session.events", { agent: "bench-host/herdr:t1", limit: 20 }), RELAY_SESSION_EVENTS_INTERVAL_MS),
    );
    for (const ct of controlTimers) ct.unref?.();

    await new Promise((resolve) => setTimeout(resolve, durationMs));
    running = false;
    clearInterval(frameTimer);
    frameTimer = null;
    for (const ct of controlTimers) clearInterval(ct);
    controlTimers.length = 0;

    await Promise.allSettled([...inFlight]);
    clearInterval(samplerTimer);
    samplerTimer = null;
    const elapsedMs = Number((performance.now() - stressStartedAt).toFixed(2));
    const memStats = mem.stop();

    const portalInputSummary = summarizeRtts(metrics.portalInput.rtts, metrics.portalInput.sent, metrics.portalInput.timeouts);
    const directOfferSummary = summarizeRtts(metrics.directOffer.rtts, metrics.directOffer.sent, metrics.directOffer.timeouts);
    const pingSummary = summarizeRtts(metrics.ping.rtts, metrics.ping.sent, metrics.ping.timeouts);
    const sessionEventsSummary = summarizeRtts(metrics.sessionEvents.rtts, metrics.sessionEvents.sent, metrics.sessionEvents.timeouts);
    const totalTimeouts =
      portalInputSummary.timeouts +
      directOfferSummary.timeouts +
      pingSummary.timeouts +
      sessionEventsSummary.timeouts;
    const totalDisconnects = hostDisconnects + viewerDisconnects;

    const ok =
      relayBufferPeakBytes <= bufferPeakBudgetBytes &&
      relayBufferPeakBytes < RELAY_HOL_DANGER_BYTES &&
      hit16MbLogCount === 0 &&
      relayCloseLogCount === 0 &&
      totalTimeouts === 0 &&
      totalDisconnects === 0 &&
      portalInputSummary.ok > 0 &&
      (portalInputSummary.p95Ms ?? Infinity) <= portalInputP95BudgetMs &&
      (mode !== "binary" || orphanDeltaAfterGap === 0);

    return {
      mode,
      ok,
      elapsedMs,
      throttledBandwidthKBps: Math.round(RELAY_PROXY_BANDWIDTH_BYTES_PER_SEC / KIB),
      simulatedRttMs: RELAY_PROXY_RTT_MS,
      kernelLoopbackBufferKiB: Math.round(kernelBufBytes / KIB),
      kernelDrainMs,
      portalInputP95BudgetMs,
      bufferPeakBudgetKiB: Math.round(bufferPeakBudgetBytes / KIB),
      hostPortalFramesSent,
      viewerPortalFramesReceived,
      viewerPortalBytesMB: Number((viewerPortalBytesReceived / MIB).toFixed(2)),
      orphanDeltaAfterGap,
      relayBufferPeakBytes,
      relayBufferPeakMB: Number((relayBufferPeakBytes / MIB).toFixed(3)),
      relayBufferP95Bytes: percentile(relayBufferSamples, 95) ?? 0,
      hit16MbLogCount,
      backpressureLogCount,
      relayCloseLogCount,
      hostDisconnects,
      viewerDisconnects,
      totalDisconnects,
      totalTimeouts,
      proxyDownlinkMB: Number((proxy.stats.downlinkBytes / MIB).toFixed(2)),
      proxyDownlinkPauseCount: proxy.stats.downlinkPauseCount,
      controls: {
        portalInput: portalInputSummary,
        directOffer: directOfferSummary,
        ping: pingSummary,
        sessionEvents: sessionEventsSummary,
      },
      ...memStats,
    };
  } finally {
    intentionalClose = true;
    if (frameTimer) clearInterval(frameTimer);
    if (samplerTimer) clearInterval(samplerTimer);
    for (const ct of controlTimers) clearInterval(ct);
    try { hostWs?.terminate(); } catch { /* ignore */ }
    try { viewerWs?.terminate(); } catch { /* ignore */ }
    await proxy.close();
    await relay.close();
  }
}

export async function runThrottledRelayLiveSuite(opts = {}) {
  const durationMs = opts.durationMs ?? RELAY_STRESS_DURATION_MS;
  const kernelLoopbackBufferBytes = await measureLoopbackKernelTcpBufferBytes();
  const binary = await runSingleRelayStressScenario({ mode: "binary", durationMs, kernelLoopbackBufferBytes });
  const json = await runSingleRelayStressScenario({ mode: "json", durationMs, kernelLoopbackBufferBytes });
  return {
    ok: binary.ok && json.ok,
    kernelLoopbackBufferKiB: Math.round(kernelLoopbackBufferBytes / KIB),
    binary,
    json,
  };
}

// ---------------------------------------------------------------------------
// CLI Report Formatter
// ---------------------------------------------------------------------------

function formatMarkdownReport(report) {
  const lines = [];
  lines.push("# Live Real-Process WebRTC P2P & Throttled Relay Benchmark Report");
  lines.push("");

  if (report.webrtc) {
    const w = report.webrtc;
    lines.push("## 1. Real WebRTC P2P (`werift` <-> `WebRtcDirectServer`, UDP ICE/DTLS/SCTP)");
    lines.push(`- Handshake: **${w.handshakeMs} ms** | \`acceptOffer\`: **${w.acceptOfferMs} ms** | Event-loop max block during \`acceptOffer\`: **${w.acceptOfferEventLoopMaxMs} ms** | Disconnects: host=${w.hostDisconnects}, client=${w.clientDisconnects}`);
    lines.push("");
    lines.push("| Transfer | Dir | Size (MiB) | SHA-256 | TTFB (ms) | Elapsed (ms) | Throughput (MB/s) | Peak RSS (MB) | Delta RSS (MB) |");
    lines.push("|---|---|---:|---|---:|---:|---:|---:|---:|");
    for (const t of w.transfers) {
      lines.push(
        `| ${t.label} | ${t.direction} | ${(t.bytes / MIB).toFixed(2)} | ${t.sha256Match ? "MATCH" : "FAIL"} | ${t.ttfbMs ?? "-"} | ${t.elapsedMs} | ${t.throughputMBs} | ${t.peakRssMB} | ${t.deltaRssMB} |`,
      );
    }
    const c = w.concurrent;
    lines.push("");
    lines.push("### 1B. Concurrent File Transfer (8 MiB Down + 8 MiB Up) + 30fps `hp-portal` + `hp-fast` Control");
    lines.push(
      `- \`hp-get\` 8 MiB: **${c.hpGet.sha256Match ? "MATCH" : "FAIL"}** (${c.hpGet.throughputMBs} MB/s, ${c.hpGet.elapsedMs} ms${c.hpGet.error ? `, error=${c.hpGet.error}` : ""})`,
    );
    lines.push(
      `- \`hp-put\` 8 MiB: **${c.hpPut.sha256Match ? "MATCH" : "FAIL"}** (${c.hpPut.throughputMBs} MB/s, ${c.hpPut.elapsedMs} ms${c.hpPut.error ? `, error=${c.hpPut.error}` : ""})`,
    );
    lines.push(`- Portal frames during overlap: **${c.portalFramesDuringOverlap}** (total rx=${c.portalFramesTotalReceived}, host sent=${c.portalFramesSentByHost}, backpressure dropped=${c.portalFramesDroppedByBackpressure})`);
    lines.push(`- \`hp-fast\` ping: ok=${c.ping.ok}/${c.ping.sent}, timeouts=${c.ping.timeouts}, P50=${c.ping.p50Ms}ms, P95=${c.ping.p95Ms}ms`);
    lines.push(`- \`hp-fast\` \`portal.input\`: ok=${c.portalInput.ok}/${c.portalInput.sent}, timeouts=${c.portalInput.timeouts}, P50=${c.portalInput.p50Ms}ms, P95=${c.portalInput.p95Ms}ms`);
    lines.push(`- Peak RSS: **${c.peakRssMB} MB** | Suite Verdict: **${w.ok ? "PASS" : "FAIL"}**`);
    lines.push("");
  }

  if (report.wan) {
    const u = report.wan;
    lines.push("## 2. Real WAN WebRTC P2P (50ms RTT + 1% UDP Loss) & P0 Edge Regressions");
    lines.push(`- Measured WAN baseline ping RTT: **${u.measuredBaselinePingRttMs} ms** (proxied=${u.udpPacketsProxied} pkts, dropped=${u.udpPacketsDropped})`);
    lines.push(
      `- WAN 4 MiB \`hp-get\`: **${u.wanGet.sha256Match ? "MATCH" : "FAIL"}** (${u.wanGet.throughputMBs} MB/s, TTFB=${u.wanGet.ttfbMs ?? "-"}ms, elapsed=${u.wanGet.elapsedMs}ms${u.wanGet.error ? `, error=${u.wanGet.error}` : ""})`,
    );
    lines.push(
      `- WAN 4 MiB \`hp-put\`: **${u.wanPut.sha256Match ? "MATCH" : "FAIL"}** (${u.wanPut.throughputMBs} MB/s, TTFB=${u.wanPut.ttfbMs ?? "-"}ms, elapsed=${u.wanPut.elapsedMs}ms${u.wanPut.error ? `, error=${u.wanPut.error}` : ""})`,
    );
    lines.push(`- Concurrent 20fps \`hp-portal\` rx: **${u.wanPortalFramesReceived}** | \`hp-rpc\` heartbeat (no \`hp-fast\`): ok=${u.wanRpcPing.ok}/${u.wanRpcPing.sent}, timeouts=${u.wanRpcPing.timeouts}, P50=${u.wanRpcPing.p50Ms}ms, P95=${u.wanRpcPing.p95Ms}ms`);
    lines.push(`- UTF-8 CJK \`hostRpcDc.bufferedAmount\` after drain: **${u.hostRpcBufferedAfterUtf8}** (${u.utf8DriftOk ? "PASS >= 0" : "FAIL NEGATIVE DRIFT"})`);
    lines.push(`- \`hp-get\` cancel + SCTP \`streamId=${u.streamReuse.reusedStreamId}\` reuse: **${u.streamReuse.ok ? "PASS" : "FAIL DEADLOCK"}** (host leftover dcQ=${u.streamReuse.hostLeftoverDcQueue}, outQ=${u.streamReuse.hostLeftoverOutboundQueue}, state=${u.streamReuse.get2State}, rx=${u.streamReuse.receivedBytes}/${u.streamReuse.expectedBytes}, ${u.streamReuse.elapsedMs}ms)`);
    lines.push("");
  }

  if (report.relay) {
    lines.push(`## 3. Real Throttled Relay Remote Desktop Stress (400 KB/s + 120ms RTT, 30fps Portal, OS loopback kernel TCP buf=${report.relay.kernelLoopbackBufferKiB} KiB)`);
    lines.push("");
    lines.push("| Mode | Verdict | Relay Buf Peak | 16MB Log | Frames Sent/Rx | `portal.input` P50/P95 (ms) | `direct.offer` P95 (ms) | `ping` P95 (ms) | `session.events` P95 (ms) | Timeouts | Disconnects |");
    lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const s of [report.relay.binary, report.relay.json]) {
      const c = s.controls;
      lines.push(
        `| ${s.mode} | ${s.ok ? "PASS" : "FAIL"} | ${s.relayBufferPeakMB} MiB (${Math.round(s.relayBufferPeakBytes / KIB)} KiB) | ${s.hit16MbLogCount} | ${s.hostPortalFramesSent}/${s.viewerPortalFramesReceived} | ${c.portalInput.p50Ms ?? "-"} / ${c.portalInput.p95Ms ?? "-"} | ${c.directOffer.p95Ms ?? "-"} | ${c.ping.p95Ms ?? "-"} | ${c.sessionEvents.p95Ms ?? "-"} | ${s.totalTimeouts} | ${s.totalDisconnects} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: {
      mode: { type: "string", default: "all" },
      json: { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
    },
  });

  const mode = values.mode;
  const report = {
    startedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    mode,
    webrtc: null,
    wan: null,
    relay: null,
    ok: true,
  };

  if (mode === "all" || mode === "webrtc") {
    report.webrtc = await runWebRtcP2pLiveSuite();
    report.ok = report.ok && report.webrtc.ok;
  }
  if (mode === "all" || mode === "wan") {
    report.wan = await runWebRtcWanAndEdgeLiveSuite();
    report.ok = report.ok && report.wan.ok;
  }
  if (mode === "all" || mode === "relay") {
    report.relay = await runThrottledRelayLiveSuite();
    report.ok = report.ok && report.relay.ok;
  }

  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatMarkdownReport(report)}\n`);
  }

  if (values.strict && !report.ok) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolvePath(process.argv[1])) {
  main().catch((err) => {
    process.stderr.write(`bench-p2p-portal-live failed: ${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
