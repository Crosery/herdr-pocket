/**
 * Permanent Regression & Chaos Suite (`v0.3.46-beta.9` Track 1 / `TICK-B9-XFER` Relay):
 * Verifies `PortalStreamManager` 4-block parallel lookahead prefetch (`PORTAL_STREAM_PREFETCH_LOOKAHEAD_BLOCKS === 4`),
 * 8 MiB global LRU hard ceiling, immediate disconnect cancellation, and high-concurrency Range storm with 0 leaks.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { describe, test } from "node:test";
import {
  PORTAL_STREAM_CACHE_MAX_BYTES,
  PORTAL_STREAM_PREFETCH_LOOKAHEAD_BLOCKS,
  PortalStreamManager,
  RELAY_PORTAL_STREAM_SESSION_PATH,
} from "../src/portalStream.ts";
import type { Device } from "@herdr-pocket/protocol";

function makeDeterministicByte(seed: number, offset: number): number {
  return ((offset * 17 + seed * 31) ^ (offset >>> 8)) & 0xff;
}

function makeExpectedSlice(seed: number, start: number, end: number): Buffer {
  const len = end - start + 1;
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = makeDeterministicByte(seed, start + i);
  }
  return out;
}

async function startStreamFixture(opts?: {
  fileSize?: number;
  blockBytes?: number;
  maxCacheBytes?: number;
  chunkDelayMs?: number;
  seed?: number;
}) {
  const fileSize = opts?.fileSize ?? 4 * 1024 * 1024; // 4 MiB
  const blockBytes = opts?.blockBytes ?? 64 * 1024; // 64 KiB -> 64 blocks
  const seed = opts?.seed ?? 7;
  const chunkDelayMs = opts?.chunkDelayMs ?? 24;

  let activeHostReads = 0;
  let peakHostReads = 0;
  let totalHostReads = 0;
  let abortedHostReads = 0;

  const viewer: Device = {
    id: "viewer-prefetch",
    name: "Viewer",
    kind: "viewer",
    platform: "darwin",
    online: true,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  };

  const manager = new PortalStreamManager({
    blockBytes,
    maxCacheBytes: opts?.maxCacheBytes ?? PORTAL_STREAM_CACHE_MAX_BYTES,
    isHostDevice: (id) => id === "host-prefetch",
    isHostOnline: (id) => id === "host-prefetch",
    isViewerValid: (id) => id === viewer.id,
    callHost: async (_to, method, params, _timeoutMs, signal) => {
      if (method === "portal.fileTicket") {
        return {
          token: "host-ticket-prefetch",
          entryPath: "videos/sample.mp4",
          port: 7421,
          addrs: ["198.51.100.10"],
          expiresAt: Date.now() + 600_000,
          mime: "video/mp4",
          size: fileSize,
          isDir: false,
        } as never;
      }
      if (method === "files.readChunk") {
        const p = params as { offset: number; length: number };
        totalHostReads += 1;
        activeHostReads += 1;
        if (activeHostReads > peakHostReads) peakHostReads = activeHostReads;
        try {
          await new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
              abortedHostReads += 1;
              const err = new Error("Stream aborted");
              err.name = "AbortError";
              reject(err);
              return;
            }
            const timer = setTimeout(() => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            }, chunkDelayMs);
            const onAbort = () => {
              clearTimeout(timer);
              abortedHostReads += 1;
              const err = new Error("Stream aborted");
              err.name = "AbortError";
              reject(err);
            };
            signal?.addEventListener("abort", onAbort, { once: true });
          });
          const end = Math.min(fileSize - 1, p.offset + p.length - 1);
          const buf = makeExpectedSlice(seed, p.offset, end);
          return {
            path: "videos/sample.mp4",
            size: fileSize,
            mtime: 1_750_000_000_000,
            offset: p.offset,
            bytes: buf.byteLength,
            eof: end >= fileSize - 1,
            mime: "video/mp4",
            base64: buf.toString("base64"),
          } as never;
        } finally {
          activeHostReads -= 1;
        }
      }
      throw new Error(`unexpected method ${method}`);
    },
  });

  const srv = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === RELAY_PORTAL_STREAM_SESSION_PATH) {
      void manager.handleCreateSession(req, res, viewer);
      return;
    }
    void manager.handleStreamRequest(req, res, url.pathname);
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;

  const mintRes = await fetch(`${base}${RELAY_PORTAL_STREAM_SESSION_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceId: "host-prefetch", path: "videos/sample.mp4" }),
  });
  assert.equal(mintRes.status, 200);
  const minted = (await mintRes.json()) as { streamUrl: string };

  return {
    base,
    streamUrl: `${base}${minted.streamUrl}`,
    manager,
    fileSize,
    seed,
    metrics: () => ({ activeHostReads, peakHostReads, totalHostReads, abortedHostReads }),
    close: async () => {
      manager.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    },
  };
}

describe("TICK-B9-XFER Relay: PortalStreamManager 4-block parallel lookahead prefetch & chaos bounds", () => {
  test("PORTAL_STREAM_PREFETCH_LOOKAHEAD_BLOCKS === 4 pipelines 4 concurrent lookahead host reads with 100% byte integrity", async (t) => {
    assert.equal(PORTAL_STREAM_PREFETCH_LOOKAHEAD_BLOCKS, 4);
    assert.equal(PORTAL_STREAM_CACHE_MAX_BYTES, 8 * 1024 * 1024);

    const fx = await startStreamFixture({
      fileSize: 2 * 1024 * 1024, // 32 blocks of 64 KiB
      blockBytes: 64 * 1024,
      chunkDelayMs: 25,
    });
    t.after(() => fx.close());

    // Stream 16 blocks (1 MiB) sequentially -> lookahead ramps to 4 concurrent blocks in flight!
    const end = 1024 * 1024 - 1;
    const res = await fetch(fx.streamUrl, { headers: { Range: `bytes=0-${end}` } });
    assert.equal(res.status, 206);
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.byteLength, end + 1);
    assert.deepEqual(body, makeExpectedSlice(fx.seed, 0, end));

    const m = fx.metrics();
    assert.ok(
      m.peakHostReads >= 4,
      `expected >= 4 concurrent lookahead host reads with lookahead=4, observed peak=${m.peakHostReads}`,
    );
    assert.equal(fx.manager.stats().activeRequests, 0);
    assert.equal(fx.manager.stats().inFlightBlocks, 0);
    assert.ok(fx.manager.stats().cacheBytes <= PORTAL_STREAM_CACHE_MAX_BYTES);
  });

  test("Mid-stream disconnect immediately cancels all in-flight lookahead prefetches with 0 leaks", async (t) => {
    const fx = await startStreamFixture({
      fileSize: 8 * 1024 * 1024,
      blockBytes: 64 * 1024,
      chunkDelayMs: 60,
    });
    t.after(() => fx.close());

    // Consume 2 blocks so full 4-block lookahead is active, then abruptly destroy socket!
    await new Promise<void>((resolve, reject) => {
      let receivedBytes = 0;
      const req = http.get(
        fx.streamUrl,
        { headers: { Range: `bytes=0-${4 * 1024 * 1024 - 1}` } },
        (res) => {
          assert.equal(res.statusCode, 206);
          res.on("data", (chunk: Buffer) => {
            receivedBytes += chunk.byteLength;
            if (receivedBytes >= 128 * 1024) {
              req.destroy();
              resolve();
            }
          });
        },
      );
      req.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code !== "ECONNRESET") reject(err);
      });
    });

    await new Promise((r) => setTimeout(r, 120));
    const readsSnapshot = fx.metrics().totalHostReads;
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(fx.metrics().totalHostReads, readsSnapshot, "no host reads may continue after disconnect");
    assert.ok(fx.metrics().abortedHostReads >= 1, "in-flight lookahead prefetches must be aborted on disconnect");
    assert.equal(fx.manager.stats().activeRequests, 0);
    assert.equal(fx.manager.stats().inFlightBlocks, 0);
  });

  test("High-concurrency 32-request Range storm enforces tight LRU RAM cap with 0 memory/slot leaks", async (t) => {
    const tightCapBytes = 512 * 1024; // 8 x 64 KiB blocks
    const fx = await startStreamFixture({
      fileSize: 4 * 1024 * 1024,
      blockBytes: 64 * 1024,
      maxCacheBytes: tightCapBytes,
      chunkDelayMs: 8,
    });
    t.after(() => fx.close());

    let maxObservedCacheBytes = 0;
    const ranges = Array.from({ length: 32 }, (_, idx) => {
      const start = ((idx * 196_608) % (fx.fileSize - 196_608));
      return { start, end: start + 196_607 }; // 3 blocks each
    });

    await Promise.all(
      ranges.map(async ({ start, end }, idx) => {
        if (idx % 7 === 0) {
          // Interleave mid-flight client aborts alongside healthy Range streams
          const ac = new AbortController();
          setTimeout(() => ac.abort(), 12);
          await fetch(fx.streamUrl, {
            headers: { Range: `bytes=${start}-${end}` },
            signal: ac.signal,
          }).catch(() => {});
          return;
        }
        const res = await fetch(fx.streamUrl, { headers: { Range: `bytes=${start}-${end}` } });
        assert.equal(res.status, 206);
        const buf = Buffer.from(await res.arrayBuffer());
        assert.deepEqual(buf, makeExpectedSlice(fx.seed, start, end));
        const curCache = fx.manager.stats().cacheBytes;
        if (curCache > maxObservedCacheBytes) maxObservedCacheBytes = curCache;
      }),
    );

    await new Promise((r) => setTimeout(r, 40));
    const stats = fx.manager.stats();
    assert.ok(
      maxObservedCacheBytes <= tightCapBytes && stats.cacheBytes <= tightCapBytes,
      `LRU cache must stay strictly <= ${tightCapBytes}, max=${maxObservedCacheBytes}, end=${stats.cacheBytes}`,
    );
    assert.equal(stats.activeRequests, 0, "0 leaked activeRequests after chaos storm");
    assert.equal(stats.inFlightBlocks, 0, "0 leaked inFlightBlocks after chaos storm");
  });
});
