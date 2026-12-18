import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { closeSync, ftruncateSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILES_LIMITS } from "@herdr-pocket/protocol";
import {
  clearThumbnailCacheForTest,
  getThumbnailStatsForTest,
  readFileSlice,
} from "../src/files.ts";
import { readChunkForRpc } from "../src/portal/p2pFiles.ts";

/**
 * Builds a valid uncompressed 24-bit BMP header for `width x height` pixels.
 * Combined with `ftruncateSync`, creates arbitrarily large valid raster images
 * (including > 64 MiB) in < 1 ms using sparse OS blocks.
 */
function writeSparseBmp(filePath: string, width: number, height: number): number {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const headerBytes = 54;
  const totalBytes = headerBytes + pixelBytes;
  const hdr = Buffer.alloc(headerBytes);
  hdr.write("BM", 0, "ascii");
  hdr.writeUInt32LE(totalBytes, 2);
  hdr.writeUInt32LE(headerBytes, 10);
  hdr.writeUInt32LE(40, 14); // BITMAPINFOHEADER
  hdr.writeInt32LE(width, 18);
  hdr.writeInt32LE(height, 22);
  hdr.writeUInt16LE(1, 26); // planes
  hdr.writeUInt16LE(24, 28); // bpp
  hdr.writeUInt32LE(0, 30); // BI_RGB
  hdr.writeUInt32LE(pixelBytes, 34);

  const fd = openSync(filePath, "w");
  try {
    writeSync(fd, hdr, 0, hdr.length, 0);
    // Write a non-zero stripe near the start so the image has visible contrast.
    const stripe = Buffer.alloc(Math.min(rowStride * 8, pixelBytes), 0x88);
    writeSync(fd, stripe, 0, stripe.length, headerBytes);
    ftruncateSync(fd, totalBytes);
  } finally {
    closeSync(fd);
  }
  return totalBytes;
}

let dir = "";

before(() => {
  dir = mkdtempSync(join(tmpdir(), "hp-media-perf-"));
  clearThumbnailCacheForTest();
});

after(() => {
  clearThumbnailCacheForTest();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("readFileSlice(thumbnail:true) never dumps multi-MB raw base64 when thumbnail encoding fails", async () => {
  // 2.5 MiB corrupt PNG: every external image encoder rejects it.
  // Regression for hostd/src/files.ts falling back to base64-encoding the entire raw file
  // when a chat thumbnail encoder fails, stalling Relay WebSockets.
  const corruptPath = join(dir, "corrupt-huge.png");
  const payload = Buffer.alloc(2.5 * 1024 * 1024, 0xaa);
  payload.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  writeFileSync(corruptPath, payload);

  clearThumbnailCacheForTest();
  const res = await readFileSlice(dir, {
    path: "corrupt-huge.png",
    thumbnail: true,
    thumbMaxPx: 480,
  });

  assert.equal(res.kind, "image");
  assert.equal(res.truncated, true, "oversized un-thumbnailable image must report truncated:true instead of raw base64 bomb");
  assert.equal(res.bytes, 0, "must not return raw multi-MB bytes for a failed thumbnail");
  assert.equal(res.base64, undefined, "must not attach multi-MB raw base64 payload on failed thumbnail");
  assert.equal(res.thumbnail, false);
});

test("readFileSlice(thumbnail:true) still generates a compact thumbnail for images larger than FILES_LIMITS.image (64 MiB)", async () => {
  // 4800 x 4800 x 3 + 54 = 69,120,054 bytes (> 64 MiB FILES_LIMITS.image).
  // Unpatched code checked `size > FILES_LIMITS.image` BEFORE `p.thumbnail === true` and
  // rejected thumbnail generation completely.
  const hugeBmpPath = join(dir, "oversized-render.bmp");
  const totalBytes = writeSparseBmp(hugeBmpPath, 4800, 4800);
  assert.ok(totalBytes > FILES_LIMITS.image, `expected > ${FILES_LIMITS.image}, got ${totalBytes}`);

  clearThumbnailCacheForTest();
  const res = await readFileSlice(dir, {
    path: "oversized-render.bmp",
    thumbnail: true,
    thumbMaxPx: 480,
  });

  assert.equal(res.kind, "image");
  assert.equal(res.size, totalBytes);
  // On hosts with an image encoder (macOS sips / cwebp / ffmpeg), thumbnail succeeds compactly.
  if (process.platform === "darwin") {
    assert.equal(res.thumbnail, true, "macOS sips must produce a thumbnail even when source > FILES_LIMITS.image");
    assert.equal(res.truncated, false);
    assert.ok(typeof res.base64 === "string" && res.base64.length > 64, "thumbnail base64 must be present");
    assert.ok(res.bytes > 0 && res.bytes < 256 * 1024, `thumbnail should be compact, got ${res.bytes} bytes`);
  } else {
    // Even without an encoder, it must NEVER dump > 1 MiB raw base64.
    assert.ok(!res.base64 || res.bytes <= 1024 * 1024);
  }
});

test("32-way concurrent thumbnail storm deduplicates via single-flight and keeps cache bounded", async () => {
  const stormBmp = join(dir, "storm-1600x1200.bmp");
  const origSize = writeSparseBmp(stormBmp, 1600, 1200);
  assert.ok(origSize > 5 * 1024 * 1024);

  clearThumbnailCacheForTest();
  const results = await Promise.all(
    Array.from({ length: 32 }, () =>
      readFileSlice(dir, {
        path: "storm-1600x1200.bmp",
        thumbnail: true,
        thumbMaxPx: 480,
      }),
    ),
  );

  const stats = getThumbnailStatsForTest();
  assert.equal(stats.inFlight, 0, "all single-flight entries must drain cleanly");
  if (process.platform === "darwin") {
    assert.equal(stats.encodeCount, 1, "32 concurrent requests for same file must encode exactly once");
    assert.equal(stats.cacheEntries, 1);
    const firstB64 = results[0]!.base64;
    assert.ok(firstB64 && firstB64.length > 64);
    for (const r of results) {
      assert.equal(r.thumbnail, true);
      assert.equal(r.base64, firstB64);
      assert.ok(r.bytes < origSize / 20, "thumbnail must be drastically smaller than raw BMP");
    }
  }
});

test("64-way concurrent readFileChunk stress preserves exact byte integrity across 6 MiB binary", async () => {
  const binPath = join(dir, "chunk-stress-6mb.bin");
  const total = 6 * 1024 * 1024;
  const expected = Buffer.allocUnsafe(total);
  for (let i = 0; i < total; i += 4) {
    expected.writeUInt32LE((i * 2654435761) >>> 0, i);
  }
  writeFileSync(binPath, expected);

  const chunkSize = 256 * 1024; // 24 chunks, each read ~2-3x concurrently -> 64 total ops
  const offsets: number[] = [];
  for (let off = 0; off < total; off += chunkSize) offsets.push(off);
  const requests = Array.from({ length: 64 }, (_, idx) => {
    const off = offsets[idx % offsets.length]!;
    return readChunkForRpc(dir, { path: "chunk-stress-6mb.bin", offset: off, length: chunkSize }, {}).then((res) => ({
      off,
      res,
    }));
  });

  const got = await Promise.all(requests);
  for (const { off, res } of got) {
    assert.equal(res.offset, off);
    assert.equal(res.size, total);
    const decoded = Buffer.from(res.base64, "base64");
    const wantSlice = expected.subarray(off, Math.min(total, off + chunkSize));
    assert.equal(decoded.byteLength, wantSlice.byteLength);
    assert.equal(Buffer.compare(decoded, wantSlice), 0, `byte mismatch at offset ${off}`);
    assert.equal(res.eof, off + decoded.byteLength === total);
  }
});
