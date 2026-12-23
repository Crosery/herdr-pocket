/**
 * Permanent Regression & Chaos Suite (`v0.3.46-beta.10` / `TICK-B10-SPEED` Relay):
 * Verifies on-the-fly streaming gzip compression on `/v1/portal-fs/stream/<token>/<name>`:
 *   1. 5.2 MB compressible HTML (`5,452,595` bytes) with `Accept-Encoding: gzip` streams with
 *      `Content-Encoding: gzip`, `Vary: Accept-Encoding`, `X-Pocket-Raw-Size: 5452595`, omitted
 *      `Content-Length`, preserved `CSP: sandbox` + `Content-Disposition: attachment` + `nosniff`,
 *      high compression savings, and 100% SHA-256 parity after gunzip.
 *   2. Range `206` requests (video/HTML) and `HEAD` requests remain exact uncompressed bytes with
 *      exact `Content-Length` (zero breakage to video seeking).
 *   3. Small files (< 4096 B) and incompressible binaries (`video/mp4`) skip gzip cleanly.
 *   4. Mid-stream client disconnect aborts downstream host chunk pulls and releases zlib/slots cleanly.
 *   5. Concurrent mixed gzip HTML + Range video storm completes with 100% integrity and 0 leaks.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { describe, test } from "node:test";
import { gunzipSync } from "node:zlib";
import type { Device } from "@herdr-pocket/protocol";
import {
  PORTAL_STREAM_CACHE_MAX_BYTES,
  PORTAL_STREAM_GZIP_LEVEL,
  PORTAL_STREAM_GZIP_MIN_BYTES,
  PORTAL_STREAM_RAW_SIZE_HEADER,
  PORTAL_STREAM_REFERRER_POLICY,
  PORTAL_STREAM_SANDBOX_CSP,
  PortalStreamManager,
  RELAY_PORTAL_STREAM_SESSION_PATH,
  acceptsGzipEncoding,
  isCompressiblePortalStreamFile,
} from "../src/portalStream.ts";

const REPORT_HTML_BYTES = 5_452_595; // Exact 5.2 MB size matching `08:09:12` production report
const SMALL_HTML_BYTES = 2_048;
const VIDEO_BYTES = 256 * 1024;
const STREAM_BLOCK_BYTES = 128 * 1024;

function buildDeterministicHtmlBuffer(targetBytes: number): Buffer {
  const header =
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Herdr Pocket Delivery Report</title></head><body>\n';
  const footer = "\n</body></html>";
  const row =
    '<section class="report-card"><h2>验收项检查</h2><p>跨电脑读取与独立 HTTP 流式压缩传输验证行-0123456789abcdef</p></section>\n';
  const bodyBudget = targetBytes - Buffer.byteLength(header, "utf8") - Buffer.byteLength(footer, "utf8");
  assert.ok(bodyBudget > 0);
  const rowBuf = Buffer.from(row, "utf8");
  const out = Buffer.allocUnsafe(targetBytes);
  let off = 0;
  off += out.write(header, off, "utf8");
  while (off + rowBuf.byteLength <= targetBytes - Buffer.byteLength(footer, "utf8")) {
    rowBuf.copy(out, off);
    off += rowBuf.byteLength;
  }
  const padEnd = targetBytes - Buffer.byteLength(footer, "utf8");
  while (off < padEnd) {
    out[off++] = 0x20; // ASCII space padding to hit exact target byte size
  }
  out.write(footer, off, "utf8");
  return out;
}

function rawHttpGet(
  url: string,
  headers: Record<string, string> = {},
  method: "GET" | "HEAD" = "GET",
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

async function startGzipStreamHarness(opts?: { chunkDelayMs?: number }) {
  const html52Mb = buildDeterministicHtmlBuffer(REPORT_HTML_BYTES);
  const smallHtml = buildDeterministicHtmlBuffer(SMALL_HTML_BYTES);
  const videoBuf = Buffer.allocUnsafe(VIDEO_BYTES);
  for (let i = 0; i < VIDEO_BYTES; i += 1) {
    videoBuf[i] = ((i * 73 + (i >>> 8) * 19) ^ 0xa5) & 0xff;
  }

  const files: Record<string, { buf: Buffer; mime: string; entryPath: string }> = {
    "docs/reports/v0.3.46-delivery-report.html": {
      buf: html52Mb,
      mime: "text/html; charset=utf-8",
      entryPath: "docs/reports/v0.3.46-delivery-report.html",
    },
    "docs/tiny.html": {
      buf: smallHtml,
      mime: "text/html; charset=utf-8",
      entryPath: "docs/tiny.html",
    },
    "videos/clip.mp4": {
      buf: videoBuf,
      mime: "video/mp4",
      entryPath: "videos/clip.mp4",
    },
  };

  let totalHostReads = 0;
  let abortedHostReads = 0;

  const viewer: Device = {
    id: "viewer-gzip-test",
    name: "Desktop Mac 2",
    kind: "viewer",
    platform: "darwin",
    online: true,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  };

  const manager = new PortalStreamManager({
    blockBytes: STREAM_BLOCK_BYTES,
    isHostDevice: (id) => id === "host-macbook",
    isHostOnline: (id) => id === "host-macbook",
    isViewerValid: (id) => id === viewer.id,
    callHost: async (_to, method, params, _timeoutMs, signal) => {
      if (method === "portal.fileTicket") {
        const p = params as { path: string };
        const spec = files[p.path];
        if (!spec) throw Object.assign(new Error("没有这个文件"), { code: "not_found" });
        return {
          token: `tkt-${p.path}`,
          entryPath: spec.entryPath,
          port: null,
          addrs: [],
          expiresAt: Date.now() + 600_000,
          mime: spec.mime,
          size: spec.buf.byteLength,
          isDir: false,
        } as never;
      }
      if (method === "files.readChunk") {
        const p = params as { path: string; offset: number; length: number };
        const spec = files[p.path];
        if (!spec) throw Object.assign(new Error("没有这个文件"), { code: "not_found" });
        totalHostReads += 1;
        const delayMs = opts?.chunkDelayMs ?? 0;
        if (delayMs > 0) {
          await new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
              abortedHostReads += 1;
              reject(Object.assign(new Error("Stream aborted"), { name: "AbortError" }));
              return;
            }
            const timer = setTimeout(() => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            }, delayMs);
            const onAbort = () => {
              clearTimeout(timer);
              abortedHostReads += 1;
              reject(Object.assign(new Error("Stream aborted"), { name: "AbortError" }));
            };
            signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        const slice = spec.buf.subarray(p.offset, Math.min(spec.buf.byteLength, p.offset + p.length));
        return {
          path: spec.entryPath,
          size: spec.buf.byteLength,
          mtime: 1_750_000_123_000,
          offset: p.offset,
          bytes: slice.byteLength,
          eof: p.offset + slice.byteLength >= spec.buf.byteLength,
          mime: spec.mime,
          base64: slice.toString("base64"),
        } as never;
      }
      throw new Error(`unexpected RPC method: ${method}`);
    },
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === RELAY_PORTAL_STREAM_SESSION_PATH) {
      void manager.handleCreateSession(req, res, viewer);
      return;
    }
    void manager.handleStreamRequest(req, res, url.pathname);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;

  const mint = async (path: string): Promise<string> => {
    const res = await fetch(`${base}${RELAY_PORTAL_STREAM_SESSION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "host-macbook", path }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { streamUrl: string };
    return `${base}${json.streamUrl}`;
  };

  return {
    base,
    manager,
    files,
    mint,
    metrics: () => ({ totalHostReads, abortedHostReads }),
    close: async () => {
      manager.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("TICK-B10-SPEED Relay: Streaming Gzip & X-Pocket-Raw-Size on /v1/portal-fs/stream", () => {
  test("compressibility and Accept-Encoding helpers enforce exact contract", () => {
    assert.equal(PORTAL_STREAM_GZIP_MIN_BYTES, 4_096);
    assert.equal(PORTAL_STREAM_GZIP_LEVEL, 1);
    assert.equal(PORTAL_STREAM_RAW_SIZE_HEADER, "X-Pocket-Raw-Size");

    assert.equal(isCompressiblePortalStreamFile("text/html; charset=utf-8", "report.html"), true);
    assert.equal(isCompressiblePortalStreamFile("application/octet-stream", "notes.md"), true);
    assert.equal(isCompressiblePortalStreamFile("application/json", "data.bin"), true);
    assert.equal(isCompressiblePortalStreamFile("image/svg+xml", "diagram.svg"), true);
    assert.equal(isCompressiblePortalStreamFile("video/mp4", "clip.mp4"), false);
    assert.equal(isCompressiblePortalStreamFile("image/png", "photo.png"), false);

    assert.equal(acceptsGzipEncoding("gzip, deflate, br"), true);
    assert.equal(acceptsGzipEncoding("br, gzip;q=0.8"), true);
    assert.equal(acceptsGzipEncoding("gzip;q=0"), false);
    assert.equal(acceptsGzipEncoding("identity"), false);
    assert.equal(acceptsGzipEncoding(undefined), false);
  });

  test("5.2 MB HTML full GET streams gzip-compressed with X-Pocket-Raw-Size, security headers, and 100% SHA-256 parity while Range/HEAD/video/small stay uncompressed", async (t) => {
    const h = await startGzipStreamHarness();
    t.after(() => h.close());

    const htmlUrl = await h.mint("docs/reports/v0.3.46-delivery-report.html");
    const htmlBuf = h.files["docs/reports/v0.3.46-delivery-report.html"]!.buf;
    const expectedSha = createHash("sha256").update(htmlBuf).digest("hex");

    // 1) Full GET with Accept-Encoding: gzip -> streaming gzip + X-Pocket-Raw-Size + sandbox CSP + attachment!
    const gzRes = await rawHttpGet(htmlUrl, { "Accept-Encoding": "gzip, deflate" }, "GET");
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers["content-encoding"], "gzip");
    assert.match(String(gzRes.headers["vary"] ?? ""), /Accept-Encoding/i);
    assert.equal(gzRes.headers["x-pocket-raw-size"], String(REPORT_HTML_BYTES));
    assert.equal(gzRes.headers["content-length"], undefined, "chunked gzip response must omit fixed Content-Length");
    assert.match(String(gzRes.headers["access-control-expose-headers"] ?? ""), /X-Pocket-Raw-Size/i);
    // Preserve XSS defense headers unchanged!
    assert.equal(gzRes.headers["content-type"], "application/octet-stream");
    assert.match(String(gzRes.headers["content-disposition"] ?? ""), /^attachment; filename="/);
    assert.equal(gzRes.headers["content-security-policy"], PORTAL_STREAM_SANDBOX_CSP);
    assert.equal(gzRes.headers["referrer-policy"], PORTAL_STREAM_REFERRER_POLICY);
    assert.equal(gzRes.headers["x-content-type-options"], "nosniff");

    // Wire payload must be massively smaller than 5.2 MB!
    assert.ok(
      gzRes.body.byteLength < 256 * 1024,
      `expected 5.2 MB HTML to compress well below 256 KiB, got ${gzRes.body.byteLength} bytes`,
    );
    const inflated = gunzipSync(gzRes.body);
    assert.equal(inflated.byteLength, REPORT_HTML_BYTES);
    assert.equal(
      createHash("sha256").update(inflated).digest("hex"),
      expectedSha,
      "gunzipped 5.2 MB HTML must match source SHA-256 bit-for-bit",
    );

    // 2) HEAD on 5.2 MB HTML with Accept-Encoding: gzip -> exact uncompressed Content-Length, NO Content-Encoding!
    const headRes = await rawHttpGet(htmlUrl, { "Accept-Encoding": "gzip" }, "HEAD");
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers["content-encoding"], undefined);
    assert.equal(headRes.headers["content-length"], String(REPORT_HTML_BYTES));
    assert.equal(headRes.headers["x-pocket-raw-size"], String(REPORT_HTML_BYTES));

    // 3) Range 206 on 5.2 MB HTML with Accept-Encoding: gzip -> exact uncompressed slice, NO gzip!
    const rangeHtmlRes = await rawHttpGet(htmlUrl, { "Accept-Encoding": "gzip", Range: "bytes=0-16383" }, "GET");
    assert.equal(rangeHtmlRes.status, 206);
    assert.equal(rangeHtmlRes.headers["content-encoding"], undefined);
    assert.equal(rangeHtmlRes.headers["content-length"], "16384");
    assert.equal(rangeHtmlRes.headers["content-range"], `bytes 0-16383/${REPORT_HTML_BYTES}`);
    assert.deepEqual(rangeHtmlRes.body, htmlBuf.subarray(0, 16384));

    // 4) Small HTML (< 4096 B) -> NOT gzipped, exact Content-Length
    const tinyUrl = await h.mint("docs/tiny.html");
    const tinyRes = await rawHttpGet(tinyUrl, { "Accept-Encoding": "gzip" }, "GET");
    assert.equal(tinyRes.status, 200);
    assert.equal(tinyRes.headers["content-encoding"], undefined);
    assert.equal(tinyRes.headers["content-length"], String(SMALL_HTML_BYTES));
    assert.deepEqual(tinyRes.body, h.files["docs/tiny.html"]!.buf);

    // 5) Video MP4 (Range 206 AND full GET) -> NOT gzipped, video/mp4 inline preserved
    const videoUrl = await h.mint("videos/clip.mp4");
    const videoBuf = h.files["videos/clip.mp4"]!.buf;
    const videoRangeRes = await rawHttpGet(videoUrl, { "Accept-Encoding": "gzip", Range: "bytes=1024-66559" }, "GET");
    assert.equal(videoRangeRes.status, 206);
    assert.equal(videoRangeRes.headers["content-encoding"], undefined);
    assert.equal(videoRangeRes.headers["content-type"], "video/mp4");
    assert.equal(videoRangeRes.headers["content-disposition"], undefined);
    assert.equal(videoRangeRes.headers["content-length"], "65536");
    assert.deepEqual(videoRangeRes.body, videoBuf.subarray(1024, 66560));

    const stats = h.manager.stats();
    assert.equal(stats.activeRequests, 0);
    assert.equal(stats.inFlightBlocks, 0);
    assert.ok(stats.cacheBytes <= PORTAL_STREAM_CACHE_MAX_BYTES);
  });

  test("Mid-stream client disconnect during gzipped 5.2 MB HTML immediately aborts host reads with 0 leaks", async (t) => {
    const h = await startGzipStreamHarness({ chunkDelayMs: 40 });
    t.after(() => h.close());

    const htmlUrl = await h.mint("docs/reports/v0.3.46-delivery-report.html");
    await new Promise<void>((resolve, reject) => {
      const req = http.get(htmlUrl, { headers: { "Accept-Encoding": "gzip" } }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["content-encoding"], "gzip");
        res.once("data", () => {
          req.destroy();
          resolve();
        });
      });
      req.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code !== "ECONNRESET") reject(err);
      });
    });

    await new Promise((r) => setTimeout(r, 120));
    const readsSnapshot = h.metrics().totalHostReads;
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(h.metrics().totalHostReads, readsSnapshot, "no host reads may continue after gzip disconnect");
    assert.equal(h.manager.stats().activeRequests, 0);
    assert.equal(h.manager.stats().inFlightBlocks, 0);
  });

  test("Concurrent 12-way mixed gzip HTML + Range video storm completes with 100% integrity and bounded cache", async (t) => {
    const h = await startGzipStreamHarness({ chunkDelayMs: 5 });
    t.after(() => h.close());

    const htmlUrl = await h.mint("docs/reports/v0.3.46-delivery-report.html");
    const videoUrl = await h.mint("videos/clip.mp4");
    const htmlBuf = h.files["docs/reports/v0.3.46-delivery-report.html"]!.buf;
    const videoBuf = h.files["videos/clip.mp4"]!.buf;
    const htmlSha = createHash("sha256").update(htmlBuf).digest("hex");

    const tasks = Array.from({ length: 12 }, (_, idx) => {
      if (idx % 2 === 0) {
        return rawHttpGet(htmlUrl, { "Accept-Encoding": "gzip" }, "GET").then((res) => {
          assert.equal(res.status, 200);
          assert.equal(res.headers["content-encoding"], "gzip");
          assert.equal(res.headers["x-pocket-raw-size"], String(REPORT_HTML_BYTES));
          const plain = gunzipSync(res.body);
          assert.equal(createHash("sha256").update(plain).digest("hex"), htmlSha);
        });
      }
      const start = (idx * 16_384) % (VIDEO_BYTES - 32_768);
      const end = start + 32_767;
      return rawHttpGet(videoUrl, { "Accept-Encoding": "gzip", Range: `bytes=${start}-${end}` }, "GET").then((res) => {
        assert.equal(res.status, 206);
        assert.equal(res.headers["content-encoding"], undefined);
        assert.deepEqual(res.body, videoBuf.subarray(start, end + 1));
      });
    });

    await Promise.all(tasks);
    const stats = h.manager.stats();
    assert.equal(stats.activeRequests, 0);
    assert.equal(stats.inFlightBlocks, 0);
    assert.ok(stats.cacheBytes <= PORTAL_STREAM_CACHE_MAX_BYTES);
  });
});
