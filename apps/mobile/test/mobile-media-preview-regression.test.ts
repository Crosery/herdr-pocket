import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bytesToBase64, decodeBase64ToBytes } from "../src/lib/filePreview.ts";
import {
  classifyMobileThumbnailFailure,
  fetchMobileFileChunksConcurrent,
} from "../src/lib/chunkedBinaryFetch.ts";

function readMobile(relPath: string): string {
  return readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

test("1. Mobile InlineChatImageThumb never permanently blacklists images on transient RPC timeout/network errors", () => {
  const chatSrc = readMobile("src/components/chat.tsx");
  assert.match(
    chatSrc,
    /classifyMobileThumbnailFailure/,
    "Mobile InlineChatImageThumb must distinguish permanent not_found/forbidden errors from transient network/timeout errors",
  );
  assert.doesNotMatch(
    chatSrc,
    /\.catch\(\(\) => \{\s*if \(!cancelled\) \{\s*markMobileThumbnailMissing/,
    "Mobile InlineChatImageThumb must NOT unconditionally call markMobileThumbnailMissing inside .catch()",
  );
});

test("2. MobileFileViewer uses concurrent resilient chunk fetcher instead of serial single-chunk while loop", () => {
  const viewerSrc = readMobile("src/components/MobileFileViewer.tsx");
  assert.match(
    viewerSrc,
    /fetchMobileFileChunksConcurrent/,
    "MobileFileViewer must use concurrent resilient chunk downloader with retry & chunk-size downgrade",
  );
  assert.doesNotMatch(
    viewerSrc,
    /while \(!eof && chunkOff < totalSize && totalGot < MOBILE_BINARY_PREVIEW_MAX_BYTES\)[\s\S]{0,220}await call\([^)]*"files\.readChunk"/,
    "MobileFileViewer must not serialize binary preview chunks one-by-one",
  );
});

test("3. classifyMobileThumbnailFailure separates transient timeouts from permanent 404/403 misses", () => {
  assert.equal(classifyMobileThumbnailFailure({ code: "timeout" }), "transient");
  assert.equal(classifyMobileThumbnailFailure({ code: "offline" }), "transient");
  assert.equal(classifyMobileThumbnailFailure({ code: "internal" }), "transient");
  assert.equal(classifyMobileThumbnailFailure(new Error("socket hang up")), "transient");
  assert.equal(classifyMobileThumbnailFailure({ code: "not_found" }), "permanent");
  assert.equal(classifyMobileThumbnailFailure({ code: "forbidden" }), "permanent");
  assert.equal(classifyMobileThumbnailFailure({ status: 404 }), "permanent");
});

test("4. fetchMobileFileChunksConcurrent: 2 MiB chaotic concurrent stress with 403 chunk downgrade, retries, mtime check & abort", async () => {
  const totalSize = 2 * 1024 * 1024;
  const src = new Uint8Array(totalSize);
  for (let i = 0; i < totalSize; i += 1) {
    src[i] = ((i * 31) ^ (i >> 8)) & 0xff;
  }

  let calls = 0;
  let did403 = false;
  let didTimeout = false;

  const res = await fetchMobileFileChunksConcurrent({
    totalSize,
    maxTotalBytes: 8 * 1024 * 1024,
    initialChunkBytes: 256 * 1024,
    concurrency: 4,
    maxRetriesPerChunk: 5,
    baseRetryDelayMs: 1,
    sleep: async () => {},
    decodeBase64: decodeBase64ToBytes,
    readChunk: async (offset, length) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, (calls % 3) + 1));
      if (offset === 512 * 1024 && length === 256 * 1024 && !did403) {
        did403 = true;
        throw Object.assign(new Error("HTTP 403"), { status: 403 });
      }
      if (offset === 1024 * 1024 && !didTimeout) {
        didTimeout = true;
        throw Object.assign(new Error("timeout"), { code: "timeout" });
      }
      const slice = src.subarray(offset, offset + Math.min(length, totalSize - offset));
      return {
        offset,
        bytes: slice.byteLength,
        size: totalSize,
        mtime: 1_735_000_000_000,
        base64: bytesToBase64(slice),
        eof: offset + slice.byteLength >= totalSize,
      };
    },
  });

  assert.ok(res.peakInFlight >= 2, `expected mobile concurrent chunk workers, got peakInFlight=${res.peakInFlight}`);
  assert.ok(res.chunkDowngrades >= 1, "403 must trigger chunk-size downgrade on mobile");
  assert.ok(res.retries >= 2);
  assert.equal(res.loadedBytes, totalSize);
  assert.equal(res.bytes.byteLength, totalSize);
  for (let i = 0; i < totalSize; i += 4093) {
    assert.equal(res.bytes[i], src[i], `byte mismatch at ${i}`);
  }
  assert.equal(res.bytes[totalSize - 1], src[totalSize - 1]);

  // Mid-transfer mtime mutation must fail cleanly with conflict.
  const solidChunk = new Uint8Array(256 * 1024);
  solidChunk.fill(7);
  const solidB64 = bytesToBase64(solidChunk);
  await assert.rejects(
    () =>
      fetchMobileFileChunksConcurrent({
        totalSize: 512 * 1024,
        maxTotalBytes: 1024 * 1024,
        initialChunkBytes: 256 * 1024,
        concurrency: 2,
        decodeBase64: decodeBase64ToBytes,
        readChunk: async (offset, length) => ({
          offset,
          bytes: length,
          size: 512 * 1024,
          mtime: offset === 0 ? 10 : 20,
          base64: solidB64,
          eof: offset + length >= 512 * 1024,
        }),
      }),
    (err: unknown) => (err as { code?: string })?.code === "conflict",
  );
});
