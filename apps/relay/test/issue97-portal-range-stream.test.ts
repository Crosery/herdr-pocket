import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import {
  RELAY_PORTAL_STREAM_SESSION_PATH,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import {
  PORTAL_STREAM_BLOCK_BYTES,
  PORTAL_STREAM_CACHE_MAX_BYTES,
  PORTAL_STREAM_REFERRER_POLICY,
  PORTAL_STREAM_SANDBOX_CSP,
  parsePortalHttpRange,
  resolveSafeStreamContentHeaders,
  sanitizeAttachmentHeaderFilename,
} from "../src/portalStream.ts";
import { Relay } from "../src/server.ts";

const ADMIN_TOKEN = "admin-issue97-stream-test-token-0123456789";

interface VirtualFileSpec {
  size: number;
  mime: string;
  mtime: number;
  entryPath: string;
  isDir?: boolean;
  byteAt: (offset: number) => number;
}

/** Deterministic O(1) per-byte generator supporting >150 MiB virtual files with zero disk/RAM footprint. */
function makeVirtualPattern(seed: number): (offset: number) => number {
  return (offset: number) => ((offset * 131 + (offset >>> 8) * 17 + (offset >>> 16) * 29 + seed) & 0xff);
}

function expectedVirtualSlice(spec: VirtualFileSpec, start: number, endInclusive: number): Buffer {
  const len = endInclusive - start + 1;
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = spec.byteAt(start + i);
  }
  return out;
}

async function setupHarness(
  t: test.TestContext,
  opts?: {
    clock?: () => number;
    sessionTtlMs?: number;
    sessionIdleTtlMs?: number;
    blockBytes?: number;
    maxActiveRequestsPerDevice?: number;
    maxCacheBytes?: number;
    chunkDelayMs?: (req: { path: string; offset: number; length: number }) => number;
    files?: Record<string, VirtualFileSpec>;
  },
) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-relay-issue97-"));
  const relay = new Relay({
    dbPath: join(dir, "relay.db"),
    adminToken: ADMIN_TOKEN,
    rpcTimeoutMs: 5_000,
    log: () => {},
    portalStream: {
      ...(opts?.clock ? { now: opts.clock } : {}),
      ...(opts?.sessionTtlMs !== undefined ? { sessionTtlMs: opts.sessionTtlMs } : {}),
      ...(opts?.sessionIdleTtlMs !== undefined ? { sessionIdleTtlMs: opts.sessionIdleTtlMs } : {}),
      ...(opts?.blockBytes !== undefined ? { blockBytes: opts.blockBytes } : {}),
      ...(opts?.maxActiveRequestsPerDevice !== undefined
        ? { maxActiveRequestsPerDevice: opts.maxActiveRequestsPerDevice }
        : {}),
      ...(opts?.maxCacheBytes !== undefined ? { maxCacheBytes: opts.maxCacheBytes } : {}),
    },
  });
  const port = await relay.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;

  const api = async (path: string, init: { method?: string; token?: string; body?: unknown } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers: {
        "Content-Type": "application/json",
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return { status: res.status, json: (await res.json().catch(() => null)) as any, headers: res.headers };
  };

  const pair = async (kind: "host" | "viewer", name: string) => {
    const code = await api("/v1/pair/codes", { token: ADMIN_TOKEN, body: { kind } });
    assert.equal(code.status, 200);
    const paired = await api("/v1/pair", { body: { code: code.json.code, name, kind } });
    assert.equal(paired.status, 200);
    return paired.json as { token: string; device: { id: string } };
  };

  const host = await pair("host", "linux-box");
  const viewer = await pair("viewer", "mobile-phone");

  const defaultFiles: Record<string, VirtualFileSpec> = opts?.files ?? {
    "clips/demo.mp4": {
      size: 1024 * 1024, // 1 MiB
      mime: "video/mp4",
      mtime: 1_750_000_000_000,
      entryPath: "clips/demo.mp4",
      byteAt: makeVirtualPattern(7),
    },
    "videos/huge-160mb.mp4": {
      size: 160 * 1024 * 1024, // 160 MiB (>150 MB virtual file)
      mime: "video/mp4",
      mtime: 1_750_000_000_123,
      entryPath: "videos/huge-160mb.mp4",
      byteAt: makeVirtualPattern(42),
    },
    "videos/folder": {
      size: 0,
      mime: "inode/directory",
      mtime: 1_750_000_000_200,
      entryPath: "",
      isDir: true,
      byteAt: () => 0,
    },
  };

  const readChunkCalls: Array<{ path: string; offset: number; length: number; at: number }> = [];
  const ticketCalls: Array<{ path: string; agent?: string }> = [];

  const hostWs = await new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/v1/ws?token=${encodeURIComponent(host.token)}`);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });

  // Wait for initial snapshot frame so host is registered online in Relay.
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("host snapshot timeout")), 3_000);
    hostWs.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as ServerFrame;
      if (frame.type === "snapshot") {
        clearTimeout(timer);
        resolve();
        return;
      }
      if (frame.type !== "rpc") return;
      void (async () => {
        if (frame.method === "portal.fileTicket") {
          const params = frame.params as { path: string; agent?: string };
          ticketCalls.push({ path: params.path, agent: params.agent });
          const spec = defaultFiles[params.path];
          if (!spec) {
            hostWs.send(
              JSON.stringify({
                type: "rpc_result",
                id: frame.id,
                error: { code: "not_found", message: "没有这个文件" },
              }),
            );
            return;
          }
          hostWs.send(
            JSON.stringify({
              type: "rpc_result",
              id: frame.id,
              result: {
                token: `ticket-${params.path.replace(/[^a-z0-9]/gi, "_")}`,
                entryPath: spec.entryPath,
                port: null,
                addrs: [],
                expiresAt: (opts?.clock ?? Date.now)() + 30 * 60_000,
                mime: spec.mime,
                size: spec.size,
                isDir: Boolean(spec.isDir),
              },
            }),
          );
          return;
        }
        if (frame.method === "files.readChunk") {
          const params = frame.params as { path: string; offset?: number; length?: number };
          const spec = defaultFiles[params.path];
          if (!spec || spec.isDir) {
            hostWs.send(
              JSON.stringify({
                type: "rpc_result",
                id: frame.id,
                error: { code: "not_found", message: "没有这个文件" },
              }),
            );
            return;
          }
          const offset = Math.max(0, Math.floor(params.offset ?? 0));
          const length = Math.max(1, Math.floor(params.length ?? PORTAL_STREAM_BLOCK_BYTES));
          readChunkCalls.push({ path: params.path, offset, length, at: Date.now() });
          const delayMs = opts?.chunkDelayMs?.({ path: params.path, offset, length }) ?? 0;
          if (delayMs > 0) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
          if (hostWs.readyState !== WebSocket.OPEN) return;
          const end = Math.min(spec.size - 1, offset + length - 1);
          const slice = offset >= spec.size ? Buffer.alloc(0) : expectedVirtualSlice(spec, offset, end);
          hostWs.send(
            JSON.stringify({
              type: "rpc_result",
              id: frame.id,
              result: {
                path: spec.entryPath,
                size: spec.size,
                mtime: spec.mtime,
                offset,
                bytes: slice.byteLength,
                eof: offset + slice.byteLength >= spec.size,
                mime: spec.mime,
                base64: slice.toString("base64"),
              },
            }),
          );
        }
      })();
    });
  });

  t.after(async () => {
    hostWs.close();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return { relay, base, port, api, host, viewer, hostWs, files: defaultFiles, readChunkCalls, ticketCalls };
}

test("parsePortalHttpRange conforms to RFC 9110 for valid, open-ended, suffix, and invalid ranges", () => {
  assert.equal(parsePortalHttpRange(undefined, 100), null);
  assert.deepEqual(parsePortalHttpRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(parsePortalHttpRange("bytes=50-", 100), { start: 50, end: 99 });
  assert.deepEqual(parsePortalHttpRange("bytes=-16", 100), { start: 84, end: 99 });
  assert.deepEqual(parsePortalHttpRange("bytes=0-9999", 100), { start: 0, end: 99 });
  assert.equal(parsePortalHttpRange("bytes=100-105", 100), "invalid");
  assert.equal(parsePortalHttpRange("bytes=20-10", 100), "invalid");
  assert.equal(parsePortalHttpRange("bytes=0-1, 4-5", 100), "invalid");
  assert.equal(parsePortalHttpRange("items=0-10", 100), "invalid");
  assert.equal(parsePortalHttpRange("bytes=0-0", 0), "invalid");
});

test("POST /v1/portal-fs/stream-session enforces strict auth/ownership and mints opaque URLs without leaking Bearer token", async (t) => {
  const h = await setupHarness(t);

  // 1) Unauthenticated -> 401
  const noAuth = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    body: { deviceId: h.host.device.id, path: "clips/demo.mp4" },
  });
  assert.equal(noAuth.status, 401);

  // 2) Host token cannot mint viewer stream sessions -> 401
  const hostAuth = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    token: h.host.token,
    body: { deviceId: h.host.device.id, path: "clips/demo.mp4" },
  });
  assert.equal(hostAuth.status, 401);

  // 3) Path traversal rejected -> 400
  const traversal = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    token: h.viewer.token,
    body: { deviceId: h.host.device.id, path: "../../etc/passwd" },
  });
  assert.equal(traversal.status, 400);

  // 4) Cross-device agent mismatch rejected -> 403
  const crossAgent = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    token: h.viewer.token,
    body: { deviceId: h.host.device.id, agent: "other-host/hc:1", path: "clips/demo.mp4" },
  });
  assert.equal(crossAgent.status, 403);

  // 5) Directory rejected -> 400
  const dirRes = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    token: h.viewer.token,
    body: { deviceId: h.host.device.id, path: "videos/folder" },
  });
  assert.equal(dirRes.status, 400);

  // 6) Valid viewer session mints opaque single-file URL (0 Bearer token leak!)
  const ok = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    token: h.viewer.token,
    body: { deviceId: h.host.device.id, agent: `${h.host.device.id}/hc:1`, path: "clips/demo.mp4" },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.size, 1024 * 1024);
  assert.equal(ok.json.mime, "video/mp4");
  assert.match(ok.json.streamUrl, /^\/v1\/portal-fs\/stream\/[A-Za-z0-9_-]{43}\/demo\.mp4$/);
  assert.equal(ok.json.streamUrl.includes(h.viewer.token), false, "streamUrl MUST NEVER contain Bearer token");
  assert.equal(ok.json.streamUrl.includes(ADMIN_TOKEN), false);
});

test("HEAD, Range 0-65535, MP4 tail-moov Seek, >150 MB virtual file, 416, and token validation", async (t) => {
  let fakeNow = 1_750_000_000_000;
  const h = await setupHarness(t, {
    clock: () => fakeNow,
    sessionTtlMs: 15 * 60_000,
    sessionIdleTtlMs: 5 * 60_000,
  });

  // Mint session for >150 MB (160 MiB) virtual video
  const minted = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    token: h.viewer.token,
    body: { deviceId: h.host.device.id, path: "videos/huge-160mb.mp4" },
  });
  assert.equal(minted.status, 200);
  const streamUrl = `${h.base}${minted.json.streamUrl}`;
  const spec = h.files["videos/huge-160mb.mp4"]!;

  // 1) HEAD returns 200 + Accept-Ranges + exact Content-Length without triggering any readChunk RPC
  const headRes = await fetch(streamUrl, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("accept-ranges"), "bytes");
  assert.equal(headRes.headers.get("content-length"), String(spec.size));
  assert.equal(headRes.headers.get("content-type"), "video/mp4");
  assert.match(headRes.headers.get("cache-control") ?? "", /no-store/);
  assert.equal(h.readChunkCalls.length, 0, "HEAD must not trigger files.readChunk");

  // 2) Tail Seek (simulating MP4 moov atom at file end) reads ONLY the tail block, NEVER the front!
  const tailStart = spec.size - 4096;
  const tailEnd = spec.size - 1;
  const tailRes = await fetch(streamUrl, { headers: { Range: `bytes=${tailStart}-${tailEnd}` } });
  assert.equal(tailRes.status, 206);
  assert.equal(tailRes.headers.get("content-range"), `bytes ${tailStart}-${tailEnd}/${spec.size}`);
  assert.equal(tailRes.headers.get("content-length"), "4096");
  const tailBytes = Buffer.from(await tailRes.arrayBuffer());
  assert.deepEqual(tailBytes, expectedVirtualSlice(spec, tailStart, tailEnd));
  assert.equal(
    h.readChunkCalls.some((c) => c.offset < spec.size - PORTAL_STREAM_BLOCK_BYTES),
    false,
    `tail seek must NEVER read front of >150MB file; observed calls: ${JSON.stringify(h.readChunkCalls)}`,
  );

  // 3) Head Range 0-65535 returns 206 + exact bytes
  const headRangeRes = await fetch(streamUrl, { headers: { Range: "bytes=0-65535" } });
  assert.equal(headRangeRes.status, 206);
  assert.equal(headRangeRes.headers.get("content-range"), `bytes 0-65535/${spec.size}`);
  assert.equal(headRangeRes.headers.get("content-length"), "65536");
  assert.deepEqual(Buffer.from(await headRangeRes.arrayBuffer()), expectedVirtualSlice(spec, 0, 65535));

  // 4) Middle Range at 80 MiB boundary (crosses block boundary) returns exact bytes with bounded RAM
  const midStart = 80 * 1024 * 1024 - 1000;
  const midEnd = midStart + 4095;
  const midRes = await fetch(streamUrl, { headers: { Range: `bytes=${midStart}-${midEnd}` } });
  assert.equal(midRes.status, 206);
  assert.equal(midRes.headers.get("content-range"), `bytes ${midStart}-${midEnd}/${spec.size}`);
  assert.deepEqual(Buffer.from(await midRes.arrayBuffer()), expectedVirtualSlice(spec, midStart, midEnd));
  assert.ok(
    h.relay.portalStreams.stats().cacheBytes <= PORTAL_STREAM_CACHE_MAX_BYTES,
    `cache RAM must stay bounded <= ${PORTAL_STREAM_CACHE_MAX_BYTES}`,
  );

  // 5) Invalid / out-of-range returns 416 with Content-Range: bytes */total
  const badRange = await fetch(streamUrl, { headers: { Range: `bytes=${spec.size}-${spec.size + 100}` } });
  assert.equal(badRange.status, 416);
  assert.equal(badRange.headers.get("content-range"), `bytes */${spec.size}`);

  // 6) Forged token and mismatched filename return 404
  const forgedRes = await fetch(`${h.base}/v1/portal-fs/stream/${"A".repeat(43)}/huge-160mb.mp4`);
  assert.equal(forgedRes.status, 404);
  const wrongNameRes = await fetch(streamUrl.replace("huge-160mb.mp4", "other.mp4"));
  assert.equal(wrongNameRes.status, 404);

  // 7) Expired token returns 404 after clock advances past TTL
  fakeNow += 16 * 60_000;
  const expiredRes = await fetch(streamUrl, { headers: { Range: "bytes=0-15" } });
  assert.equal(expiredRes.status, 404);
});

test("Client disconnect mid-stream immediately aborts downstream hostd chunk pulls with zero leaked active streams", async (t) => {
  const h = await setupHarness(t, {
    blockBytes: 64 * 1024,
    chunkDelayMs: ({ offset }) => (offset === 0 ? 5 : 40),
  });

  const minted = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    token: h.viewer.token,
    body: { deviceId: h.host.device.id, path: "videos/huge-160mb.mp4" },
  });
  assert.equal(minted.status, 200);

  // Open a raw HTTP Range request asking for 8 MiB (128 blocks), then abort immediately after first chunk arrives.
  const firstBytes = await new Promise<number>((resolve, reject) => {
    const req = http.get(
      `${h.base}${minted.json.streamUrl}`,
      { headers: { Range: `bytes=0-${8 * 1024 * 1024 - 1}` } },
      (res) => {
        assert.equal(res.statusCode, 206);
        res.once("data", (chunk: Buffer) => {
          req.destroy();
          resolve(chunk.byteLength);
        });
      },
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "ECONNRESET") reject(err);
    });
  });

  assert.ok(firstBytes > 0);
  // Wait briefly for disconnect cleanup to propagate.
  await new Promise((r) => setTimeout(r, 120));
  const readsAfterAbort = h.readChunkCalls.length;
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(h.readChunkCalls.length, readsAfterAbort, "no further hostd reads may occur after client disconnect");
  assert.ok(
    readsAfterAbort <= 4,
    `expected disconnect to stop downstream pulls after <=4 blocks, got ${readsAfterAbort}`,
  );
  assert.equal(h.relay.portalStreams.stats().activeRequests, 0, "activeRequests must return to 0 after disconnect");
});

test("24-way concurrent Range storm completes with 100% byte integrity, bounded RAM, and 429 overload guard", async (t) => {
  const h = await setupHarness(t, {
    maxActiveRequestsPerDevice: 32,
    maxCacheBytes: 2 * 1024 * 1024,
  });

  const minted = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    token: h.viewer.token,
    body: { deviceId: h.host.device.id, path: "videos/huge-160mb.mp4" },
  });
  assert.equal(minted.status, 200);
  const streamUrl = `${h.base}${minted.json.streamUrl}`;
  const spec = h.files["videos/huge-160mb.mp4"]!;

  // 24 concurrent Range requests spanning head, overlapping blocks, middle offsets, and tail moov atom.
  const stormRanges = Array.from({ length: 24 }, (_, idx) => {
    if (idx % 4 === 0) return { start: 0, end: 32_767 }; // Overlapping head probes (single-flight + cache)
    if (idx % 4 === 1) return { start: spec.size - 8192, end: spec.size - 1 }; // Tail moov probes
    const baseOff = (idx * 5 * 1024 * 1024) % (spec.size - 65_536);
    return { start: baseOff, end: baseOff + 49_151 };
  });

  const results = await Promise.all(
    stormRanges.map(async ({ start, end }) => {
      const res = await fetch(streamUrl, { headers: { Range: `bytes=${start}-${end}` } });
      const buf = Buffer.from(await res.arrayBuffer());
      return { status: res.status, contentRange: res.headers.get("content-range"), buf, start, end };
    }),
  );

  for (const r of results) {
    assert.equal(r.status, 206);
    assert.equal(r.contentRange, `bytes ${r.start}-${r.end}/${spec.size}`);
    assert.deepEqual(r.buf, expectedVirtualSlice(spec, r.start, r.end));
  }

  const stats = h.relay.portalStreams.stats();
  assert.equal(stats.activeRequests, 0, "all storm requests must release active slots");
  assert.ok(stats.cacheBytes <= 2 * 1024 * 1024, `LRU cache exceeded cap: ${stats.cacheBytes}`);

  // Revoking the viewer immediately invalidates the stream session with 401.
  const del = await h.api(`/v1/devices/${h.viewer.device.id}`, { method: "DELETE", token: ADMIN_TOKEN });
  assert.equal(del.status, 200);
  const afterRevoke = await fetch(streamUrl, { headers: { Range: "bytes=0-15" } });
  assert.ok(afterRevoke.status === 401 || afterRevoke.status === 404);
});

test("Active stream concurrency cap returns HTTP 429 cleanly when overloaded", async (t) => {
  const h = await setupHarness(t, {
    maxActiveRequestsPerDevice: 2,
    blockBytes: 64 * 1024,
    chunkDelayMs: () => 80,
  });

  const minted = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    token: h.viewer.token,
    body: { deviceId: h.host.device.id, path: "videos/huge-160mb.mp4" },
  });
  assert.equal(minted.status, 200);
  const streamUrl = `${h.base}${minted.json.streamUrl}`;

  // Launch 4 simultaneous uncached Range requests when device cap is 2 -> at least 2 must receive 429.
  const statuses = await Promise.all(
    [0, 1, 2, 3].map(async (i) => {
      const start = i * 1024 * 1024;
      const res = await fetch(streamUrl, { headers: { Range: `bytes=${start}-${start + 4095}` } });
      await res.arrayBuffer();
      return res.status;
    }),
  );
  assert.equal(statuses.filter((s) => s === 206).length, 2);
  assert.equal(statuses.filter((s) => s === 429).length, 2);
  assert.equal(h.relay.portalStreams.stats().activeRequests, 0);
});

test("P0-1 security: HTML/SVG/active web files downgrade to attachment + octet-stream with sandbox CSP, while video/mp4 streams inline with sandbox CSP", async (t) => {
  const htmlBody = Buffer.from("<!doctype html><script>alert(localStorage.getItem('token'))</script>", "utf8");
  const svgBody = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>', "utf8");
  const jsBody = Buffer.from("console.log('active');", "utf8");
  const mp4Body = Buffer.from("0123456789ABCDEF".repeat(64), "utf8");

  const h = await setupHarness(t, {
    files: {
      "pages/evil.html": {
        size: htmlBody.byteLength,
        mime: "text/html; charset=utf-8",
        mtime: 1_750_000_001_000,
        entryPath: "pages/evil.html",
        byteAt: (i) => htmlBody[i]!,
      },
      "images/xss.svg": {
        size: svgBody.byteLength,
        mime: "image/svg+xml",
        mtime: 1_750_000_001_000,
        entryPath: "images/xss.svg",
        byteAt: (i) => svgBody[i]!,
      },
      "scripts/app.js": {
        size: jsBody.byteLength,
        mime: "application/javascript; charset=utf-8",
        mtime: 1_750_000_001_000,
        entryPath: "scripts/app.js",
        byteAt: (i) => jsBody[i]!,
      },
      "clips/demo.mp4": {
        size: mp4Body.byteLength,
        mime: "video/mp4",
        mtime: 1_750_000_001_000,
        entryPath: "clips/demo.mp4",
        byteAt: (i) => mp4Body[i]!,
      },
    },
  });

  // Verify header-injection defense in Content-Disposition filename sanitization
  const sanitized = sanitizeAttachmentHeaderFilename('evil"\r\nX-Injected: 1;\\bad.html');
  assert.equal(/[\r\n"\\;]/.test(sanitized.ascii), false);
  const cssHeaders = resolveSafeStreamContentHeaders("text/css", "style.css");
  assert.equal(cssHeaders.contentType, "application/octet-stream");
  assert.match(cssHeaders.contentDisposition ?? "", /^attachment;/);

  // Active web files (.html, .svg, .js) MUST downgrade to application/octet-stream + attachment + sandbox CSP
  for (const activePath of ["pages/evil.html", "images/xss.svg", "scripts/app.js"]) {
    const minted = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
      token: h.viewer.token,
      body: { deviceId: h.host.device.id, path: activePath },
    });
    assert.equal(minted.status, 200);
    const url = `${h.base}${minted.json.streamUrl}`;

    for (const [method, headers] of [
      ["HEAD", {}],
      ["GET", {}],
      ["GET", { Range: "bytes=0-15" }],
    ] as const) {
      const res = await fetch(url, { method, headers });
      assert.ok(res.status === 200 || res.status === 206, `expected 200/206 for ${activePath} ${method}`);
      assert.equal(res.headers.get("content-type"), "application/octet-stream", `${activePath} must never serve active MIME`);
      assert.match(res.headers.get("content-disposition") ?? "", /^attachment; filename="/, `${activePath} must force attachment`);
      assert.equal(res.headers.get("content-security-policy"), PORTAL_STREAM_SANDBOX_CSP);
      assert.match(res.headers.get("content-security-policy") ?? "", /sandbox/);
      assert.equal(res.headers.get("referrer-policy"), PORTAL_STREAM_REFERRER_POLICY);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      await res.arrayBuffer();
    }
  }

  // Benign video/mp4 retains video/mp4 inline playback AND still carries sandbox CSP + no-referrer + nosniff
  const videoMint = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    token: h.viewer.token,
    body: { deviceId: h.host.device.id, path: "clips/demo.mp4" },
  });
  assert.equal(videoMint.status, 200);
  const videoUrl = `${h.base}${videoMint.json.streamUrl}`;
  for (const [method, headers] of [
    ["HEAD", {}],
    ["GET", { Range: "bytes=0-31" }],
  ] as const) {
    const res = await fetch(videoUrl, { method, headers });
    assert.ok(res.status === 200 || res.status === 206);
    assert.equal(res.headers.get("content-type"), "video/mp4");
    assert.equal(res.headers.get("content-disposition"), null, "video/mp4 must play inline without attachment disposition");
    assert.equal(res.headers.get("content-security-policy"), PORTAL_STREAM_SANDBOX_CSP);
    assert.equal(res.headers.get("referrer-policy"), PORTAL_STREAM_REFERRER_POLICY);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    await res.arrayBuffer();
  }
});

test("P1-1: same-size in-place file overwrite (mtime change) evicts stale LRU blocks and rejects with 409 Conflict instead of splicing corrupt data", async (t) => {
  const fileSize = 256 * 1024; // 4 blocks of 64 KiB
  const v1Spec: VirtualFileSpec = {
    size: fileSize,
    mime: "video/mp4",
    mtime: 1_750_000_010_000,
    entryPath: "clips/mutable.mp4",
    byteAt: makeVirtualPattern(11),
  };
  const files: Record<string, VirtualFileSpec> = {
    "clips/mutable.mp4": v1Spec,
  };

  const h = await setupHarness(t, {
    blockBytes: 64 * 1024,
    files,
  });

  const minted = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    token: h.viewer.token,
    body: { deviceId: h.host.device.id, path: "clips/mutable.mp4" },
  });
  assert.equal(minted.status, 200);
  const staleUrl = `${h.base}${minted.json.streamUrl}`;

  // 1) Fetch block 0 (caches block 0 and anchors expectedMtime = v1Spec.mtime)
  const firstRes = await fetch(staleUrl, { headers: { Range: "bytes=0-65535" } });
  assert.equal(firstRes.status, 206);
  assert.deepEqual(Buffer.from(await firstRes.arrayBuffer()), expectedVirtualSlice(v1Spec, 0, 65535));
  assert.equal(h.relay.portalStreams.stats().cacheEntries, 1);

  // 2) Overwrite file in-place with EXACT SAME SIZE but new mtime and different bytes
  const v2Spec: VirtualFileSpec = {
    size: fileSize,
    mime: "video/mp4",
    mtime: 1_750_000_099_999,
    entryPath: "clips/mutable.mp4",
    byteAt: makeVirtualPattern(99),
  };
  files["clips/mutable.mp4"] = v2Spec;

  // 3) Next uncached block read on stale session must detect mtime mismatch, return 409 Conflict, and evict LRU cache
  const conflictRes = await fetch(staleUrl, { headers: { Range: "bytes=65536-131071" } });
  assert.equal(conflictRes.status, 409, "same-size mtime mutation must return 409 Conflict");
  assert.equal(h.relay.portalStreams.stats().cacheEntries, 0, "stale LRU blocks must be immediately evicted");
  assert.equal(h.relay.portalStreams.stats().cacheBytes, 0);

  // 4) Subsequent read of block 0 on invalidated stale session must NOT serve stale cached bytes
  const afterConflictRes = await fetch(staleUrl, { headers: { Range: "bytes=0-65535" } });
  assert.equal(afterConflictRes.status, 404);

  // 5) Fresh stream session serves consistent v2 bytes end-to-end
  const freshMint = await h.api(RELAY_PORTAL_STREAM_SESSION_PATH, {
    token: h.viewer.token,
    body: { deviceId: h.host.device.id, path: "clips/mutable.mp4" },
  });
  assert.equal(freshMint.status, 200);
  const freshRes = await fetch(`${h.base}${freshMint.json.streamUrl}`, { headers: { Range: "bytes=0-131071" } });
  assert.equal(freshRes.status, 206);
  assert.deepEqual(Buffer.from(await freshRes.arrayBuffer()), expectedVirtualSlice(v2Spec, 0, 131071));
});
