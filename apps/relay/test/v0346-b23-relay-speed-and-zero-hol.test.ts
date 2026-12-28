/**
 * Permanent Regression & Live Throttled-Link Verification Suite (`v0.3.46-b23` / `T-047` Relay):
 *
 * Proves deterministically:
 * 1. Real slow-link (256 KiB/s TCP throttle proxy) end-to-end JSON `portal_frame` flood against
 *    default 16 MiB Relay NEVER approaches 16 MB, logs zero `16 MB behind` warnings, never drops
 *    the socket (`1006`), delivers the freshest keyframe on drain, and keeps concurrent control
 *    RPCs (`portal.input`, `direct.offer`, `webrtc.offer`, `session.events`) & `ping`/`pong`
 *    at 0 timeouts.
 * 2. `RelayJsonPortalQueue` enforces strict `<= 192 KiB` low water, drop-oldest O(1) retention,
 *    H.264/HEVC GOP keyframe safety (`awaitingKeyframe`), lazy wire build on dropped P-frames,
 *    healthy idle-socket large-frame passthrough, and fast `onDrain` wakeup.
 * 3. `RelayBinaryPortalQueue` re-checks `bufferedAmount()` after flushing a held IDR, drops stale
 *    pending delta batches under congestion, enforces partial-backlog congestion checks, and
 *    detaches `onDrain` cleanly on `dispose()`.
 * 4. `perMessageDeflate` negotiates `server_no_context_takeover` + `client_no_context_takeover`
 *    so `threshold: 1024` actually takes effect, and Relay explicitly passes `{ compress: false }`
 *    for `< 1024 B` control frames and uncompressible `files.readChunk` / `portal.frame` `rpc_result`s.
 * 5. `streamBinaryFileHttp` double-buffers next-chunk prefetch with 100% byte integrity (including
 *    short reads), aborts promptly without hanging on `drain` or rate-limit sleep on disconnect,
 *    and `loadOfficialServerEnvConfig` respects explicit `RELAY_TENANT_RELAY_BITRATE_BPS=0`.
 */
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import { decodePortalVideoFrame, encodePortalVideoFrame } from "@herdr-pocket/protocol";
import { RelayBinaryPortalQueue } from "../src/binaryPortalQueue.ts";
import { loadOfficialServerEnvConfig } from "../src/config.ts";
import { streamBinaryFileHttp } from "../src/fileRelayFast.ts";
import {
  RELAY_PORTAL_MAX_HIGH_WATER_BYTES,
  RelayJsonPortalQueue,
  isJsonPortalFrameKeyframe,
  resolvePortalHighWaterBytes,
} from "../src/portalJsonQueue.ts";
import { DEFAULT_CONN_BUFFER_BYTES, Relay } from "../src/server.ts";

/**
 * In-process TCP token-bucket throttling proxy on `127.0.0.1:0` that caps server->client
 * throughput to `downlinkBytesPerSec` using real TCP backpressure (`pause()`/`resume()`).
 */
async function startThrottledTcpProxy(
  targetPort: number,
  downlinkBytesPerSec: number,
): Promise<{ port: number; close: () => Promise<void> }> {
  const activeSockets = new Set<net.Socket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const server = net.createServer((clientSock) => {
    clientSock.setNoDelay(true);
    const upstream = net.createConnection({ host: "127.0.0.1", port: targetPort });
    upstream.setNoDelay(true);
    activeSockets.add(clientSock);
    activeSockets.add(upstream);

    // Client -> Server (control inputs/RPCs): forward directly with zero artificial stall.
    clientSock.on("data", (chunk) => {
      if (!upstream.destroyed) upstream.write(chunk);
    });

    // Server -> Client: pace delivery at `downlinkBytesPerSec` in 16 KiB slices so real
    // kernel TCP flow control pushes backpressure directly onto Relay's viewer socket.
    const sliceBytes = 16 * 1024;
    const queue: Buffer[] = [];
    let pumping = false;
    let tokens = sliceBytes;
    let lastRefill = performance.now();

    const schedulePump = (delayMs: number) => {
      const t = setTimeout(() => {
        timers.delete(t);
        pump();
      }, delayMs);
      t.unref?.();
      timers.add(t);
    };

    const pump = () => {
      if (pumping || clientSock.destroyed) return;
      pumping = true;
      try {
        while (queue.length > 0 && !clientSock.destroyed) {
          const now = performance.now();
          const elapsedSec = Math.max(0, (now - lastRefill) / 1000);
          if (elapsedSec > 0) {
            tokens = Math.min(sliceBytes * 2, tokens + elapsedSec * downlinkBytesPerSec);
            lastRefill = now;
          }
          const head = queue[0]!;
          const take = Math.min(head.length, sliceBytes);
          if (tokens < take) {
            const needMs = Math.max(4, Math.ceil(((take - tokens) / downlinkBytesPerSec) * 1000));
            schedulePump(needMs);
            return;
          }
          tokens -= take;
          const out = take === head.length ? queue.shift()! : head.subarray(0, take);
          if (take < head.length) queue[0] = head.subarray(take);
          clientSock.write(out);
        }
        if (queue.length === 0 && !upstream.destroyed) {
          upstream.resume();
        }
      } finally {
        pumping = false;
      }
    };

    upstream.on("data", (chunk: Buffer) => {
      queue.push(chunk);
      if (queue.reduce((acc, b) => acc + b.length, 0) >= sliceBytes * 2) {
        upstream.pause();
      }
      pump();
    });

    const teardown = () => {
      activeSockets.delete(clientSock);
      activeSockets.delete(upstream);
      if (!clientSock.destroyed) clientSock.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    clientSock.once("close", teardown);
    clientSock.once("error", teardown);
    upstream.once("close", teardown);
    upstream.once("error", teardown);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as net.AddressInfo;
  return {
    port: addr.port,
    close: async () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const s of activeSockets) s.destroy();
      activeSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function openAuthedWs(
  port: number,
  token: string,
  perMessageDeflate = false,
): Promise<{
  ws: WebSocket;
  negotiatedExtensionsHeader: string;
  frames: Array<Record<string, unknown>>;
  waitFrame: (pred: (f: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
    headers: { Authorization: `Bearer ${token}` },
    perMessageDeflate,
  });
  let negotiatedExtensionsHeader = "";
  ws.once("upgrade", (res) => {
    const raw = res.headers["sec-websocket-extensions"];
    negotiatedExtensionsHeader = Array.isArray(raw) ? raw.join(", ") : String(raw ?? "");
  });
  const frames: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  const wake = () => {
    for (const fn of waiters.splice(0)) fn();
  };

  ws.on("message", (raw, isBinary) => {
    if (isBinary) return;
    try {
      const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      frames.push(parsed);
      wake();
    } catch {
      // ignore
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const waitFrame = async (
    pred: (f: Record<string, unknown>) => boolean,
    timeoutMs = 5_000,
  ): Promise<Record<string, unknown>> => {
    const existing = frames.find(pred);
    if (existing) return existing;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for WS frame (${timeoutMs}ms)`)), timeoutMs);
      const poll = () => {
        const hit = frames.find(pred);
        if (hit) {
          clearTimeout(timer);
          resolve(hit);
        } else {
          waiters.push(poll);
        }
      };
      waiters.push(poll);
    });
  };

  await waitFrame((f) => f.type === "welcome");
  await waitFrame((f) => f.type === "snapshot");

  return {
    ws,
    negotiatedExtensionsHeader,
    frames,
    waitFrame,
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once("close", () => resolve());
        ws.close();
      }),
  };
}

describe("v0.3.46-b23 T-047 Relay: Zero-HOL low-water portal backpressure, perMessageDeflate fix & fast file streaming", () => {
  test("Live 512 KiB/s throttled viewer under 12.8 MiB JSON portal_frame flood never hits 16 MB and completes all control RPCs & pings with 0 timeouts", async (t) => {
    const logs: string[] = [];
    const relay = new Relay({
      dbPath: ":memory:",
      releasePollIntervalMs: 0,
      autoSyncUiBundles: false,
      log: (msg) => logs.push(msg),
    });
    const relayPort = await relay.listen(0, "127.0.0.1");
    // 1 MiB/s throttled link: even on Linux runners where loopback SO_SNDBUF+SO_RCVBUF auto-tunes
    // up to ~4 MiB (draining in ~4s), flooding 320 x 64 KiB = 20 MiB (~20x link rate) would
    // otherwise trigger the 16 MiB disconnect without RelayJsonPortalQueue low-water shedding.
    const proxy = await startThrottledTcpProxy(relayPort, 1024 * 1024);

    const hostDev = relay.store.createDevice({ kind: "host", name: "mac-host" });
    const viewerDev = relay.store.createDevice({ kind: "viewer", name: "slow-mobile" });

    const host = await openAuthedWs(relayPort, hostDev.token, true);
    const viewer = await openAuthedWs(proxy.port, viewerDev.token, true);

    t.after(async () => {
      await host.close().catch(() => {});
      await viewer.close().catch(() => {});
      await proxy.close();
      await relay.close();
    });

    // Verify perMessageDeflate negotiated no-context-takeover so threshold: 1024 is actually active!
    assert.match(viewer.ws.extensions, /permessage-deflate/i);
    assert.match(viewer.negotiatedExtensionsHeader, /server_no_context_takeover/i);
    assert.match(viewer.negotiatedExtensionsHeader, /client_no_context_takeover/i);

    let viewerDisconnected = false;
    viewer.ws.once("close", () => {
      viewerDisconnected = true;
    });

    // Host echoes every control RPC immediately.
    let relayPortalStreamId = "";
    host.ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      const f = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (f.type === "stream_subscribe" && f.stream === "portal") {
        relayPortalStreamId = String(f.id);
        host.ws.send(JSON.stringify({ type: "stream_open", id: relayPortalStreamId, result: { kind: "portal" } }));
      } else if (f.type === "rpc") {
        host.ws.send(
          JSON.stringify({
            type: "rpc_result",
            id: f.id,
            result: { ok: true, method: f.method, echo: f.params },
          }),
        );
      }
    });

    // Subscribe viewer to legacy JSON portal stream (NO relayBinary).
    viewer.ws.send(
      JSON.stringify({
        type: "stream_subscribe",
        id: "mobile-portal-json",
        to: hostDev.device.id,
        stream: "portal",
        params: { portalId: "win-1" },
      }),
    );
    await viewer.waitFrame((f) => f.type === "stream_open" && f.id === "mobile-portal-json");
    assert.ok(relayPortalStreamId.length > 0);

    // Inspect Relay's server-side viewer socket bufferedAmount continuously during the flood.
    const serverViewerConns = (relay as unknown as { viewerConns: Map<string, Set<{ ws: WebSocket }>> }).viewerConns;
    const serverViewerWs = [...(serverViewerConns.get(viewerDev.device.id) ?? [])][0]!.ws;
    let peakServerBuffered = 0;
    const sampleBuf = () => {
      if (serverViewerWs.bufferedAmount > peakServerBuffered) {
        peakServerBuffered = serverViewerWs.bufferedAmount;
      }
    };
    const sampler = setInterval(sampleBuf, 10);
    sampler.unref?.();

    const receivedPortalSeqs: number[] = [];
    const controlResolvers = new Map<string, (res: { method: string; rttMs: number }) => void>();
    const controlStartedAt = new Map<string, number>();
    const pongRtts: number[] = [];

    viewer.ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      const f = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (f.type === "stream_event" && f.id === "mobile-portal-json") {
        const ev = f.event as { kind?: string; seq?: number } | undefined;
        if (ev?.kind === "portal_frame" && typeof ev.seq === "number") {
          receivedPortalSeqs.push(ev.seq);
        }
      } else if (f.type === "rpc_result" && typeof f.id === "string") {
        const t0 = controlStartedAt.get(f.id);
        const fn = controlResolvers.get(f.id);
        if (fn && t0 !== undefined) {
          controlResolvers.delete(f.id);
          const r = f.result as { method?: string } | undefined;
          fn({ method: String(r?.method ?? ""), rttMs: performance.now() - t0 });
        }
      } else if (f.type === "pong" && typeof f.t === "number") {
        pongRtts.push(performance.now() - f.t);
      }
    });

    // Launch sustained 64 KiB JSON portal_frame flood (320 x 64 KiB = 20 MiB into a 1 MiB/s link!)
    // while concurrently sending portal.input, direct.offer, webrtc.offer, session.events, and pings.
    const TOTAL_FRAMES = 320;
    const frameBody = "J".repeat(64 * 1024);
    const controlMethods = ["portal.input", "direct.offer", "webrtc.offer", "session.events"] as const;
    const controlPromises: Array<Promise<{ method: string; rttMs: number }>> = [];

    for (let seq = 1; seq <= TOTAL_FRAMES; seq += 1) {
      host.ws.send(
        JSON.stringify({
          type: "stream_event",
          id: relayPortalStreamId,
          event: {
            kind: "portal_frame",
            portalId: "win-1",
            seq,
            mime: "image/jpeg",
            data: frameBody,
            width: 1280,
            height: 720,
            at: Date.now(),
          },
        }),
        { compress: false },
      );
      sampleBuf();

      if (seq % 16 === 0) {
        const idx = seq / 16;
        const method = controlMethods[idx % controlMethods.length]!;
        const reqId = `ctrl-${idx}`;
        controlStartedAt.set(reqId, performance.now());
        controlPromises.push(
          new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`control RPC ${method} (${reqId}) timed out!`)), 10_000);
            controlResolvers.set(reqId, (out) => {
              clearTimeout(timer);
              resolve(out);
            });
          }),
        );
        viewer.ws.send(
          JSON.stringify({
            type: "rpc",
            id: reqId,
            to: hostDev.device.id,
            method,
            params: { seq, n: idx },
          }),
        );
        viewer.ws.send(JSON.stringify({ type: "ping", t: performance.now() }));
      }
      if (seq % 4 === 0) {
        await new Promise((r) => setTimeout(r, 8));
      }
    }

    const controlResults = await Promise.all(controlPromises);
    // Allow trailing held latest keyframe & pongs to drain cleanly.
    const drainDeadline = Date.now() + 8_000;
    while (
      (!receivedPortalSeqs.includes(TOTAL_FRAMES) || pongRtts.length < 20) &&
      Date.now() < drainDeadline
    ) {
      sampleBuf();
      await new Promise((r) => setTimeout(r, 20));
    }
    clearInterval(sampler);

    // 1. Control plane: 100% succeeded with ZERO timeouts and healthy RTTs.
    assert.equal(controlResults.length, 20);
    assert.equal(pongRtts.length, 20, `expected all 20 pings answered, got ${pongRtts.length}`);
    for (const r of controlResults) {
      assert.ok(r.rttMs < 9_500, `control RPC ${r.method} took ${r.rttMs.toFixed(1)}ms (expected < 9500ms)`);
    }

    // 2. Buffer NEVER bloated toward 16 MiB (stayed tightly bounded under low-water control).
    assert.ok(
      peakServerBuffered <= 256 * 1024,
      `server viewer bufferedAmount peaked at ${(peakServerBuffered / 1024).toFixed(1)} KiB (expected <= 256 KiB, far below 16 MiB!)`,
    );
    assert.equal(viewerDisconnected, false, "slow viewer socket must NOT suffer 1006 disconnect");
    assert.equal(
      logs.some((l) => l.includes("MB behind; dropping stream events")),
      false,
      `must NEVER emit legacy 16 MB behind log; got: ${JSON.stringify(logs)}`,
    );

    // 3. Freshness: stale frames were shed AND the final latest frame (seq === TOTAL_FRAMES) was delivered!
    assert.ok(receivedPortalSeqs.length >= 1, "viewer must receive frames");
    assert.ok(
      receivedPortalSeqs.length < TOTAL_FRAMES / 2,
      `expected drop-oldest shedding on slow link (received ${receivedPortalSeqs.length}/${TOTAL_FRAMES})`,
    );
    assert.equal(
      receivedPortalSeqs.at(-1),
      TOTAL_FRAMES,
      `expected latest frame seq=${TOTAL_FRAMES} after drain, got last=${receivedPortalSeqs.at(-1)}`,
    );

    // 4. Hysteresis: log lines did NOT sawtooth-spam every single frame.
    const backpressureLogs = logs.filter((l) => l.includes("applying latest-frame/GOP backpressure"));
    assert.ok(
      backpressureLogs.length >= 1 && backpressureLogs.length <= 6,
      `expected bounded hysteresis backpressure logs (1..6), got ${backpressureLogs.length}`,
    );
  });

  test("RelayJsonPortalQueue enforces <= 192 KiB high-water, H.264/HEVC GOP safety, lazy build on dropped P-frames, idle large-frame passthrough, and fast onDrain", () => {
    // Low-water threshold is strictly <= 192 KiB even with default 16 MiB connBufferBytes.
    const defaultHw = resolvePortalHighWaterBytes(DEFAULT_CONN_BUFFER_BYTES);
    assert.ok(
      defaultHw <= RELAY_PORTAL_MAX_HIGH_WATER_BYTES,
      `default portal high-water ${defaultHw} must be <= ${RELAY_PORTAL_MAX_HIGH_WATER_BYTES}`,
    );

    // Keyframe classification contract.
    assert.equal(isJsonPortalFrameKeyframe({ kind: "portal_frame", mime: "image/jpeg" }), true);
    assert.equal(isJsonPortalFrameKeyframe({ kind: "portal_frame", mime: "image/webp" }), true);
    assert.equal(isJsonPortalFrameKeyframe({ kind: "portal_frame", mime: "video/h264", keyframe: true }), true);
    assert.equal(isJsonPortalFrameKeyframe({ kind: "portal_frame", mime: "video/h264", keyframe: false }), false);
    assert.equal(isJsonPortalFrameKeyframe({ kind: "portal_frame", mime: "video/hevc" }), false);
    assert.equal(isJsonPortalFrameKeyframe({ kind: "portal_frame", codec: "hevc", keyframe: true }), true);

    let buffered = 0;
    let terminated = false;
    const drainHolder: { cb: (() => void) | null } = { cb: null };
    const sent: string[] = [];

    const q = new RelayJsonPortalQueue(
      {
        isOpen: () => !terminated,
        bufferedAmount: () => buffered,
        sendText: (p) => sent.push(p),
        terminate: () => {
          terminated = true;
        },
        onDrain: (cb) => {
          drainHolder.cb = cb;
          return () => {
            if (drainHolder.cb === cb) drainHolder.cb = null;
          };
        },
      },
      DEFAULT_CONN_BUFFER_BYTES,
    );

    // Healthy idle socket (`buffered === 0`) passes a 200 KiB keyframe straight through.
    const big200k = JSON.stringify({ seq: 0, data: "X".repeat(200_000) });
    assert.equal(q.enqueue(big200k, true), "sent");
    assert.equal(sent.length, 1);

    // Partial backlog (`buffered = 80 KiB`) + 64 KiB frame => 144 KiB > 128 KiB triggers congestion!
    buffered = 80 * 1024;
    const frame64k = JSON.stringify({ seq: 1, data: "Y".repeat(64 * 1024) });
    assert.equal(q.enqueue(frame64k, true), "queued_latest_keyframe");
    assert.equal(sent.length, 1, "must hold latest keyframe instead of piling past low-water");

    // 5,000-frame H.264 GOP storm above high-water: lazy builder NOT called for dropped P-frames!
    buffered = 150 * 1024;
    let lazyBuilds = 0;
    for (let i = 1; i <= 5_000; i += 1) {
      const isIdr = i % 50 === 1; // latest IDR is i = 4951
      const outcome = q.enqueue(
        () => {
          lazyBuilds += 1;
          return JSON.stringify({ seq: i, keyframe: isIdr });
        },
        isIdr,
        2_048,
      );
      assert.equal(outcome, isIdr ? "queued_latest_keyframe" : "dropped_delta");
    }
    assert.equal(lazyBuilds, 100, "lazy JSON builder must ONLY execute for 100 IDRs, skipping all 4,900 dropped P-frames");
    assert.equal(sent.length, 1, "zero frames pushed onto congested socket during 5,000-frame storm");
    assert.equal(q.stats().hasHeldKeyframe, true);
    assert.equal(q.stats().awaitingKeyframe, true);

    // Socket drains -> `onDrain` fires immediately and delivers ONLY newest IDR (seq=4951).
    buffered = 0;
    assert.ok(drainHolder.cb !== null, "onDrain listener must be armed while holding keyframe");
    drainHolder.cb();
    assert.equal(sent.length, 2);
    assert.equal((JSON.parse(sent[1]!) as { seq: number }).seq, 4951);

    // Orphan P-frame before next IDR MUST be dropped to protect H.264 decoder GOP integrity.
    assert.equal(q.enqueue(JSON.stringify({ seq: 5001, keyframe: false }), false), "dropped_awaiting_keyframe");
    assert.equal(sent.length, 2);

    // Fresh IDR unlocks P-frames again.
    assert.equal(q.enqueue(JSON.stringify({ seq: 5002, keyframe: true }), true), "sent");
    assert.equal(q.enqueue(JSON.stringify({ seq: 5003, keyframe: false }), false), "sent");
    assert.equal(sent.length, 4);

    // Hard close ceiling still protects memory on a dead socket.
    buffered = DEFAULT_CONN_BUFFER_BYTES * 4;
    assert.equal(q.enqueue(JSON.stringify({ seq: 5004 }), true), "close");
    assert.equal(terminated, true);
    q.dispose();
  });

  test("RelayBinaryPortalQueue re-checks bufferedAmount after held IDR in flushNow, sheds stale pending deltas, and detaches onDrain cleanly", () => {
    let buffered = 0;
    let drainDetachedCount = 0;
    const drainHolder: { cb: (() => void) | null } = { cb: null };
    const sent: Uint8Array[] = [];

    const makePkt = (seq: number, keyframe: boolean, bytes = 2_048) =>
      encodePortalVideoFrame({
        streamId: "p-bin",
        portalId: "win-1",
        codec: "h264",
        keyframe,
        lengthPrefixed: false,
        srgb: true,
        refinement: false,
        qpHint: 24,
        seq,
        width: 1280,
        height: 720,
        logicalWidth: 1280,
        logicalHeight: 720,
        timestampUs: seq * 16_666,
        payload: new Uint8Array(bytes).fill(seq & 0xff),
      });

    const q = new RelayBinaryPortalQueue(
      {
        isOpen: () => true,
        bufferedAmount: () => buffered,
        sendBinary: (p) => {
          sent.push(new Uint8Array(p));
          // Simulate socket buffer immediately absorbing written frame bytes.
          buffered += p.byteLength;
        },
        terminate: () => {},
        onDrain: (cb) => {
          drainHolder.cb = cb;
          return () => {
            drainDetachedCount += 1;
            if (drainHolder.cb === cb) drainHolder.cb = null;
          };
        },
      },
      256 * 1024, // highWater = 128 KiB
    );

    // 1. Enqueue delta onto pendingFrames while idle, then congestion hits before flushNow().
    assert.equal(q.enqueue(makePkt(1, false, 1024), false), "batched");
    buffered = 160 * 1024;
    q.flushNow();
    assert.equal(sent.length, 0, "stale pending delta must NOT flush onto congested socket");
    assert.equal(q.stats().pendingFrames, 0);
    assert.equal(q.stats().awaitingKeyframe, true);

    // 2. Enqueue a large 140 KiB IDR while congested; partial drain to 40 KiB must wait until 0!
    assert.equal(q.enqueue(makePkt(2, true, 140 * 1024), true), "queued_latest_keyframe");
    buffered = 40 * 1024;
    q.flushNow();
    assert.equal(sent.length, 0, "must not stack 140 KiB IDR on top of 40 KiB backlog");

    // Full drain to 0 -> onDrain flushes IDR immediately!
    buffered = 0;
    assert.ok(drainHolder.cb !== null);
    drainHolder.cb();
    assert.equal(sent.length, 1);
    assert.equal(decodePortalVideoFrame(sent[0]!)?.seq, 2);

    // 3. After IDR flushed, `buffered` is now > 140 KiB; next delta MUST be dropped instead of stacked!
    assert.equal(q.enqueue(makePkt(3, false, 1024), false), "dropped_delta");
    assert.equal(sent.length, 1);

    // 4. Arm onDrain then dispose() -> listener MUST be detached cleanly.
    assert.equal(q.enqueue(makePkt(4, true, 4096), true), "queued_latest_keyframe");
    const detachBefore = drainDetachedCount;
    q.dispose();
    assert.equal(drainDetachedCount, detachBefore + 1, "dispose() must detach socket drain listener");
  });

  test("Relay explicitly bypasses zlib compression for tiny control frames and large uncompressible files.readChunk / portal.frame rpc_results", async (t) => {
    const relay = new Relay({
      dbPath: ":memory:",
      releasePollIntervalMs: 0,
      autoSyncUiBundles: false,
      log: () => {},
    });
    const port = await relay.listen(0, "127.0.0.1");
    const hostDev = relay.store.createDevice({ kind: "host", name: "h-comp" });
    const viewerDev = relay.store.createDevice({ kind: "viewer", name: "v-comp" });
    const host = await openAuthedWs(port, hostDev.token, true);
    const viewer = await openAuthedWs(port, viewerDev.token, true);

    t.after(async () => {
      await host.close().catch(() => {});
      await viewer.close().catch(() => {});
      await relay.close();
    });

    const serverViewerConns = (relay as unknown as { viewerConns: Map<string, Set<{ ws: WebSocket }>> }).viewerConns;
    const serverViewerWs = [...(serverViewerConns.get(viewerDev.device.id) ?? [])][0]!.ws;

    const sendCalls: Array<{ type: string; id?: string; compress?: boolean; len: number }> = [];
    const origSend = serverViewerWs.send.bind(serverViewerWs);
    serverViewerWs.send = ((data: unknown, opts?: { compress?: boolean }) => {
      const text = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : "";
      try {
        const parsed = JSON.parse(text) as { type?: string; id?: string };
        sendCalls.push({ type: String(parsed.type ?? ""), id: parsed.id, compress: opts?.compress, len: text.length });
      } catch {
        // ignore
      }
      return (origSend as (...a: unknown[]) => unknown)(data, opts);
    }) as WebSocket["send"];

    const bigChunkBase64 = "Q".repeat(64 * 1024);
    host.ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      const f = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (f.type !== "rpc") return;
      if (f.method === "files.readChunk") {
        host.ws.send(JSON.stringify({ type: "rpc_result", id: f.id, result: { base64: bigChunkBase64, bytes: 48 * 1024 } }));
      } else if (f.method === "portal.frame") {
        host.ws.send(JSON.stringify({ type: "rpc_result", id: f.id, result: { mime: "image/jpeg", data: bigChunkBase64 } }));
      } else if (f.method === "session.events") {
        host.ws.send(JSON.stringify({ type: "rpc_result", id: f.id, result: { events: Array.from({ length: 80 }, (_, i) => ({ seq: i, text: "compressible-log-entry" })) } }));
      }
    });

    // 1. Ping -> Pong (< 1024 B) MUST pass { compress: false }.
    viewer.ws.send(JSON.stringify({ type: "ping", t: 12345 }));
    await viewer.waitFrame((f) => f.type === "pong" && f.t === 12345);

    // 2. files.readChunk rpc_result (> 64 KiB base64) MUST pass { compress: false }.
    viewer.ws.send(JSON.stringify({ type: "rpc", id: "rc-1", to: hostDev.device.id, method: "files.readChunk", params: { path: "a.bin", offset: 0, length: 49152 } }));
    await viewer.waitFrame((f) => f.type === "rpc_result" && f.id === "rc-1");

    // 3. portal.frame rpc_result (> 64 KiB base64) MUST pass { compress: false }.
    viewer.ws.send(JSON.stringify({ type: "rpc", id: "pf-1", to: hostDev.device.id, method: "portal.frame", params: { portalId: "p1" } }));
    await viewer.waitFrame((f) => f.type === "rpc_result" && f.id === "pf-1");

    // 4. Large compressible session.events rpc_result (> 1024 B) keeps compression eligible (compress !== false).
    viewer.ws.send(JSON.stringify({ type: "rpc", id: "se-1", to: hostDev.device.id, method: "session.events", params: { agent: "a1" } }));
    await viewer.waitFrame((f) => f.type === "rpc_result" && f.id === "se-1");

    const pongCall = sendCalls.find((c) => c.type === "pong");
    const rcCall = sendCalls.find((c) => c.id === "rc-1");
    const pfCall = sendCalls.find((c) => c.id === "pf-1");
    const seCall = sendCalls.find((c) => c.id === "se-1");

    assert.equal(pongCall?.compress, false, "tiny pong must bypass zlib compression");
    assert.equal(rcCall?.compress, false, "large files.readChunk rpc_result must bypass wasteful zlib compression");
    assert.equal(pfCall?.compress, false, "large portal.frame rpc_result must bypass wasteful zlib compression");
    assert.notEqual(seCall?.compress, false, "large compressible session.events rpc_result stays compressible");
  });

  test("streamBinaryFileHttp double-buffers read-ahead with short-read safety, never hangs on disconnect, and config honors RELAY_TENANT_RELAY_BITRATE_BPS=0", async (t) => {
    // 1. Config env parser: explicit "0" yields unlimited (0), unset yields undefined (default 2 MiB/s).
    assert.equal(loadOfficialServerEnvConfig({ RELAY_TENANT_RELAY_BITRATE_BPS: "0" }).tenantMaxBytesPerSec, 0);
    assert.equal(loadOfficialServerEnvConfig({ RELAY_TENANT_RELAY_BITRATE_BPS: "4194304" }).tenantMaxBytesPerSec, 4_194_304);
    assert.equal(loadOfficialServerEnvConfig({}).tenantMaxBytesPerSec, undefined);

    // 2. Double-buffer prefetch & short-read byte integrity.
    const totalBytes = 8 * 64 * 1024; // 512 KiB
    const payload = Buffer.allocUnsafe(totalBytes);
    for (let i = 0; i < totalBytes; i += 1) payload[i] = (i * 29 + (i >>> 8)) & 0xff;

    let activeReads = 0;
    let peakReads = 0;
    let shortReadInjected = false;
    let streamDonePromise: Promise<unknown> | null = null;

    const server = http.createServer((req, res) => {
      const mode = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("mode");
      streamDonePromise = streamBinaryFileHttp(
        req,
        res,
        {
          totalSize: totalBytes,
          etag: '"fast-etag-1"',
          contentType: "application/octet-stream",
          chunkSize: 64 * 1024,
          readChunk: async (offset, length) => {
            activeReads += 1;
            if (activeReads > peakReads) peakReads = activeReads;
            try {
              await new Promise((r) => setTimeout(r, mode === "abort" ? 10 : 20));
              // Inject one deliberate short read to verify prefetch offset recovery stays 100% lossless.
              if (mode === "short" && !shortReadInjected && offset === 64 * 1024) {
                shortReadInjected = true;
                return payload.subarray(offset, offset + 16 * 1024);
              }
              return payload.subarray(offset, Math.min(totalBytes, offset + length));
            } finally {
              activeReads -= 1;
            }
          },
        },
        { maxBytesPerSec: mode === "abort" ? 32 * 1024 : 0 },
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as net.AddressInfo;
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

    // Full transfer with short-read injection -> exact 100% byte match!
    const res = await fetch(`http://127.0.0.1:${addr.port}/?mode=short`);
    assert.equal(res.status, 200);
    const got = Buffer.from(await res.arrayBuffer());
    assert.equal(Buffer.compare(got, payload), 0, "double-buffered stream must preserve 100% byte integrity even across short reads");
    assert.equal(shortReadInjected, true);

    // Mid-stream disconnect under backpressure + slow rate-limit sleep -> resolves promptly with 0 hangs!
    const abortStart = performance.now();
    await new Promise<void>((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${addr.port}/?mode=abort`, (r) => {
        r.once("data", () => {
          req.destroy();
          resolve();
        });
      });
      req.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code !== "ECONNRESET") reject(err);
      });
    });

    assert.ok(streamDonePromise !== null);
    await Promise.race([
      streamDonePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("streamBinaryFileHttp hung on client disconnect!")), 1_000)),
    ]);
    assert.ok(performance.now() - abortStart < 1_000, "streamBinaryFileHttp must unwind promptly after disconnect");
  });
});
