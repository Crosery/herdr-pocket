import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, it } from "node:test";
import { FilesError, listFiles, readFileSlice } from "../src/files.ts";
import {
  DirectoryEtagCache,
  decodeBinaryFileFrame,
  encodeBinaryFileFrame,
  readBinaryFileChunk,
  statFileWithEtag,
  streamBinaryFileFrames,
} from "../src/fileTransferFast.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "hp-hostd-fast-"));
  tempDirs.push(dir);
  return dir;
}

describe("hostd fileTransferFast: ETag 304 directory cache & zero-Base64 binary streaming", () => {
  it("caches directory ETags, returns notModified=true on If-None-Match, and invalidates on mutation", async () => {
    const root = createWorkspace();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "alpha.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "src", "beta.ts"), "export const b = 2;\n");

    const cache = new DirectoryEtagCache();
    const first = await cache.listWithEtag(root, { path: "src" });
    assert.equal(first.notModified, false);
    assert.equal(first.entries?.length, 2);
    assert.ok(first.etag.startsWith('W/"d-'));
    assert.equal(cache.stats.scanCount, 1);

    // Repeat with matching If-None-Match -> notModified=true, zero entries serialized, zero re-scan!
    const second = await cache.listWithEtag(root, { path: "src", ifNoneMatch: first.etag });
    assert.equal(second.notModified, true);
    assert.equal(second.etag, first.etag);
    assert.equal(second.entries, undefined);
    assert.equal(cache.stats.scanCount, 1);
    assert.equal(cache.stats.cacheHits, 1);

    // Mutate directory (add file & bump mtime deterministically so fs granularity never flakes)
    writeFileSync(join(root, "src", "gamma.ts"), "export const c = 3;\n");
    const futureSec = Math.floor(Date.now() / 1000) + 10;
    utimesSync(join(root, "src"), futureSec, futureSec);

    const third = await cache.listWithEtag(root, { path: "src", ifNoneMatch: first.etag });
    assert.equal(third.notModified, false);
    assert.notEqual(third.etag, first.etag);
    assert.equal(third.entries?.length, 3);
    assert.equal(cache.stats.scanCount, 2);
  });

  it("enforces path traversal and private credential guards identically to files.ts", async () => {
    const root = createWorkspace();
    writeFileSync(join(root, ".env"), "SECRET=do-not-read\n");
    writeFileSync(join(root, "id_rsa"), "PRIVATE KEY\n");

    await assert.rejects(
      () => readBinaryFileChunk(root, { path: "../etc/passwd" }),
      (err: unknown) => err instanceof FilesError && (err.code === "bad_request" || err.code === "forbidden"),
    );
    await assert.rejects(
      () => readBinaryFileChunk(root, { path: ".env" }),
      (err: unknown) => err instanceof FilesError && err.code === "forbidden",
    );
    await assert.rejects(
      () => statFileWithEtag(root, "id_rsa"),
      (err: unknown) => err instanceof FilesError && err.code === "forbidden",
    );
  });

  it("frames and streams binary chunks with SHA-256 integrity, ETag 304, and detects 1-bit corruption", async () => {
    const root = createWorkspace();
    const raw = randomBytes(300 * 1024);
    writeFileSync(join(root, "model.bin"), raw);

    const meta = await statFileWithEtag(root, "model.bin");
    assert.equal(meta.notModified, false);
    assert.equal(meta.size, raw.length);

    const meta304 = await statFileWithEtag(root, "model.bin", meta.etag);
    assert.equal(meta304.notModified, true);

    const chunk304 = await readBinaryFileChunk(root, { path: "model.bin", ifNoneMatch: meta.etag });
    assert.equal(chunk304.notModified, true);

    // Stream full file in 128 KiB HPFB binary frames and verify byte-exact reassembly
    const parts: Uint8Array[] = [];
    let frameCount = 0;
    for await (const item of streamBinaryFileFrames(root, { path: "model.bin", chunkBytes: 128 * 1024 })) {
      const decoded = decodeBinaryFileFrame(item.frame);
      assert.equal(decoded.offset, item.offset);
      assert.equal(decoded.payload.length, item.bytes);
      parts.push(decoded.payload);
      frameCount += 1;
    }
    assert.equal(frameCount, 3);
    const rebuilt = Buffer.concat(parts);
    assert.equal(Buffer.compare(rebuilt, raw), 0);

    // 1-bit corruption in binary frame payload MUST be rejected by SHA-256 check
    const frame = encodeBinaryFileFrame({ seq: 0, offset: 0, payload: raw.subarray(0, 1024), eof: true });
    frame[frame.length - 1]! ^= 0x01;
    assert.throws(
      () => decodeBinaryFileFrame(frame),
      (err: unknown) => err instanceof FilesError && err.code === "conflict",
    );
  });

  it("reproducible disk benchmark: binary frames vs legacy Base64 JSON-RPC + ETag directory cache", async () => {
    const root = createWorkspace();
    const payload = randomBytes(1024 * 1024); // 1 MiB binary file
    writeFileSync(join(root, "artifact.bin"), payload);
    mkdirSync(join(root, "many"));
    for (let i = 0; i < 120; i += 1) {
      writeFileSync(join(root, "many", `file_${String(i).padStart(3, "0")}.ts`), `export const n = ${i};\n`);
    }

    // Legacy Base64 JSON-RPC reads (256 KiB slices)
    const tLegacy0 = performance.now();
    let legacyFileWireBytes = 0;
    for (let off = 0; off < payload.length; off += 256 * 1024) {
      const slice = payload.subarray(off, Math.min(off + 256 * 1024, payload.length));
      const rpcEnvelope = JSON.stringify({
        type: "rpc_res",
        result: { offset: off, bytes: slice.length, base64: slice.toString("base64") },
      });
      legacyFileWireBytes += Buffer.byteLength(rpcEnvelope, "utf8");
    }
    // Also exercise real `readFileSlice` sanity check on text file
    const sampleRead = await readFileSlice(root, { path: "many/file_000.ts" });
    assert.equal(sampleRead.binary, false);
    const legacyFileMs = performance.now() - tLegacy0;

    // New Zero-Base64 Binary Stream from disk
    const tFast0 = performance.now();
    let fastFileWireBytes = 0;
    const h = createHash("sha256");
    for await (const item of streamBinaryFileFrames(root, { path: "artifact.bin", chunkBytes: 256 * 1024 })) {
      fastFileWireBytes += item.frame.byteLength;
      const decoded = decodeBinaryFileFrame(item.frame);
      h.update(decoded.payload);
    }
    const fastFileMs = performance.now() - tFast0;
    assert.equal(h.digest("hex"), createHash("sha256").update(payload).digest("hex"));

    // Repeated directory listing (15 iterations): legacy listFiles vs DirectoryEtagCache
    const tDirLegacy0 = performance.now();
    let legacyDirBytes = 0;
    for (let i = 0; i < 15; i += 1) {
      const res = await listFiles(root, { path: "many" });
      legacyDirBytes += Buffer.byteLength(JSON.stringify(res), "utf8");
    }
    const legacyDirMs = performance.now() - tDirLegacy0;

    const dirCache = new DirectoryEtagCache();
    const tDirFast0 = performance.now();
    let fastDirBytes = 0;
    let currentEtag: string | undefined;
    for (let i = 0; i < 15; i += 1) {
      const res = await dirCache.listWithEtag(root, { path: "many", ifNoneMatch: currentEtag });
      currentEtag = res.etag;
      fastDirBytes += Buffer.byteLength(JSON.stringify(res), "utf8");
    }
    const fastDirMs = performance.now() - tDirFast0;

    const fileWireSavedPct = Number((((legacyFileWireBytes - fastFileWireBytes) / legacyFileWireBytes) * 100).toFixed(2));
    const dirWireSavedPct = Number((((legacyDirBytes - fastDirBytes) / legacyDirBytes) * 100).toFixed(2));
    assert.ok(fileWireSavedPct >= 24, `expected >= 24% wire reduction, got ${fileWireSavedPct}%`);
    assert.ok(dirWireSavedPct >= 88, `expected >= 88% dir wire reduction, got ${dirWireSavedPct}%`);

    console.log(
      "[W2-BENCHMARK][hostd]",
      JSON.stringify({
        fileBytes: payload.length,
        legacyFileWireBytes,
        fastFileWireBytes,
        fileWireSavedPct,
        legacyFileMs: Number(legacyFileMs.toFixed(2)),
        fastFileMs: Number(fastFileMs.toFixed(2)),
        legacyDirBytes,
        fastDirBytes,
        dirWireSavedPct,
        legacyDirMs: Number(legacyDirMs.toFixed(2)),
        fastDirMs: Number(fastDirMs.toFixed(2)),
      }),
    );
  });
});
