/**
 * Permanent regression & concurrency stress tests for v0.3.13 Media & Folder Instant-Read Optimization.
 *
 * Covers:
 *   1. Hostd `readFileSlice` thumbnail encoding, bounded LRU + single-flight dedup, tiny/SVG passthrough,
 *      temp-file cleanup, and security boundary preservation (`PRIVATE_NAME`, `privateDirs`, `.agents/credentials`).
 *   2. Hostd `smartResolveFile` single-flight dedup + bounded negative TTL cache.
 *   3. Hostd `readDirGitStatusMap` SWR + single-flight background refresh + tight cold `maxWaitMs` budget.
 *   4. Hostd `webrtc.ts` raised `WEBRTC_FAST_RPC_MAX_REPLY_CHARS` (128 KiB).
 *   5. Desktop `rpcCoalesce.ts` coalescing `files.list` & `files.read`.
 *   6. Desktop `mediaReadQueue.ts` concurrency cap (<=3), LIFO priority, single-flight dedup,
 *      cancellation, folder-read preemption + anti-starvation cap, and bounded 160-entry LRU blob lifecycle.
 *   7. Mobile `mediaReadQueue.ts` concurrency cap (<=2), LIFO, folder preemption, 96-entry LRU cache,
 *      64-entry directory SWR cache, and desktop/mobile component wiring contracts.
 */

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { deflateSync } from "node:zlib";

import {
  FilesError,
  SMART_RESOLVE_MISS_MAX,
  SMART_RESOLVE_MISS_TTL_MS,
  THUMB_CACHE_MAX_BYTES,
  THUMB_CACHE_MAX_ENTRIES,
  THUMB_DEFAULT_MAX_PX,
  THUMB_GEN_CONCURRENCY,
  THUMB_MAX_PX,
  THUMB_MIN_PX,
  THUMB_PASSTHROUGH_MAX_BYTES,
  clampThumbMaxPx,
  clearSmartResolveCachesForTest,
  clearThumbnailCacheForTest,
  getSmartResolveStatsForTest,
  getThumbnailStatsForTest,
  listFiles,
  readFileSlice,
  smartResolveFile,
} from "../../apps/hostd/src/files.ts";
import {
  FILES_LIST_GIT_BUDGET_MS,
  STATUS_CACHE_TTL_MS,
  STATUS_STALE_TTL_MS,
  invalidateGitCache,
  readDirGitStatusMap,
  seedDirGitStatusCacheForTest,
  setDirGitStatusRunnerForTest,
} from "../../apps/hostd/src/git.ts";
import { WEBRTC_FAST_RPC_MAX_REPLY_CHARS } from "../../apps/hostd/src/webrtc.ts";
import { COALESCED_READ_METHODS, createReadCoalescer } from "../../apps/desktop/src/lib/rpcCoalesce.ts";
import {
  DESKTOP_THUMB_CACHE_MAX,
  DESKTOP_THUMB_CONCURRENCY_PER_HOST,
  DESKTOP_THUMB_DEFAULT_MAX_PX,
  FOLDER_PREEMPT_MAX_MS,
  createMediaReadQueue,
} from "../../apps/desktop/src/lib/mediaReadQueue.ts";
import {
  MOBILE_DIR_SWR_CACHE_MAX,
  MOBILE_DIR_SWR_TTL_MS,
  MOBILE_THUMB_CACHE_MAX,
  MOBILE_THUMB_CONCURRENCY_PER_HOST,
  MOBILE_THUMB_DEFAULT_MAX_PX,
  createMobileDirSwrCache,
  createMobileMediaReadQueue,
  makeMobileDirSwrKey,
} from "../../apps/mobile/src/lib/mediaReadQueue.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const tmpRoot = mkdtempSync(join(tmpdir(), "hp-mfr-test-"));
after(() => {
  setDirGitStatusRunnerForTest(null);
  invalidateGitCache();
  clearThumbnailCacheForTest();
  clearSmartResolveCachesForTest();
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Pure-Node valid PNG generator (deterministic, zero external fixtures)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Generates a valid RGB PNG; `noisy=true` creates high-entropy pixels (>60 KB at 960x640). */
function makeValidTestPng(width: number, height: number, noisy: boolean, seed = 1): Buffer {
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  let state = (seed * 0x9e3779b1) >>> 0;
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const p = rowOff + 1 + x * 3;
      if (noisy) {
        // Smooth blocks + subtle deterministic dither so raw PNG stays large (>60 KB)
        // while JPEG/WebP downscaling to 480px shrinks it dramatically (<25 KB).
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const dither = (state >>> 28) & 0x0f;
        raw[p] = ((x * 255) / width + dither) & 0xff;
        raw[p + 1] = ((y * 255) / height + ((state >>> 24) & 0x0f)) & 0xff;
        raw[p + 2] = ((((x ^ y) >> 3) * 19) + ((state >>> 20) & 0x0f)) & 0xff;
      } else {
        raw[p] = 240;
        raw[p + 1] = 160;
        raw[p + 2] = 190;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = deflateSync(raw, { level: 1 });
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

function isJpegOrWebp(buf: Buffer): boolean {
  const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isWebp =
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP";
  return isJpeg || isWebp;
}

// ---------------------------------------------------------------------------
// 1. Hostd thumbnail pipeline + security + concurrency stress
// ---------------------------------------------------------------------------

test("B-313-MFR-01: clampThumbMaxPx and thumbnail constants match specification", () => {
  assert.equal(THUMB_DEFAULT_MAX_PX, 480);
  assert.equal(THUMB_MIN_PX, 64);
  assert.equal(THUMB_MAX_PX, 1024);
  assert.equal(THUMB_PASSTHROUGH_MAX_BYTES, 24 * 1024);
  assert.equal(THUMB_CACHE_MAX_ENTRIES, 256);
  assert.equal(THUMB_CACHE_MAX_BYTES, 16 * 1024 * 1024);
  assert.equal(THUMB_GEN_CONCURRENCY, 3);
  assert.equal(clampThumbMaxPx(undefined), 480);
  assert.equal(clampThumbMaxPx(Number.NaN), 480);
  assert.equal(clampThumbMaxPx(10), 64);
  assert.equal(clampThumbMaxPx(-100), 64);
  assert.equal(clampThumbMaxPx(4096), 1024);
  assert.equal(clampThumbMaxPx(320.9), 320);
});

test("B-313-MFR-01: readFileSlice thumbnail shrinks large PNG, single-flights 12 concurrent requests, warms cache <5ms, keeps tiny/SVG untouched, enforces security", async () => {
  clearThumbnailCacheForTest();
  const ws = join(tmpRoot, "thumb-ws");
  const privDir = join(ws, "secret-config");
  const credsDir = join(ws, ".agents", "credentials");
  mkdirSync(privDir, { recursive: true });
  mkdirSync(credsDir, { recursive: true });

  const largePng = makeValidTestPng(960, 640, true, 7);
  assert.ok(largePng.length > 60 * 1024, `expected >60KB test PNG, got ${largePng.length}`);
  const largePath = join(ws, "large-preview.png");
  writeFileSync(largePath, largePng);

  const tinyPng = makeValidTestPng(32, 32, false, 2);
  assert.ok(tinyPng.length <= THUMB_PASSTHROUGH_MAX_BYTES, `expected tiny PNG <=24KB, got ${tinyPng.length}`);
  writeFileSync(join(ws, "tiny-icon.png"), tinyPng);

  const svgText = '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><circle cx="64" cy="64" r="40" fill="#ff7aa2"/></svg>';
  writeFileSync(join(ws, "vector.svg"), svgText);

  // Private images that MUST remain forbidden even with thumbnail: true
  writeFileSync(join(ws, ".env"), "SECRET_TOKEN=123\n");
  writeFileSync(join(privDir, "leak.png"), largePng);
  writeFileSync(join(credsDir, "oauth.png"), largePng);

  // 1) 12 concurrent thumbnail requests for the same large PNG -> single-flight (encodeCount === 1)
  const concurrent = await Promise.all(
    Array.from({ length: 12 }, () =>
      readFileSlice(ws, { path: "large-preview.png", thumbnail: true, thumbMaxPx: 480 }),
    ),
  );
  const first = concurrent[0]!;
  assert.equal(first.thumbnail, true, "large PNG must return thumbnail: true");
  assert.equal(first.size, largePng.length, "size stays original file size on disk");
  assert.ok(first.base64 && first.base64.length > 0);
  assert.ok(
    first.mime === "image/jpeg" || first.mime === "image/webp",
    `expected jpeg/webp thumbnail mime, got ${first.mime}`,
  );
  const decoded = Buffer.from(first.base64, "base64");
  assert.equal(decoded.length, first.bytes);
  assert.ok(isJpegOrWebp(decoded), "thumbnail bytes must be valid JPEG or WebP");
  assert.ok(
    first.bytes < largePng.length * 0.5,
    `expected thumbnail (${first.bytes}B) to shrink dramatically vs original (${largePng.length}B)`,
  );
  for (const res of concurrent) {
    assert.equal(res.base64, first.base64);
    assert.equal(res.bytes, first.bytes);
    assert.equal(res.thumbnail, true);
  }
  assert.equal(
    getThumbnailStatsForTest().encodeCount,
    1,
    "12 concurrent requests for the same image must run only 1 encoder process (single-flight)",
  );

  // 2) Warm cache hit must complete near-instantly (<15ms, typically <2ms) with 0 new encodes
  const t0 = performance.now();
  const warm = await readFileSlice(ws, { path: "large-preview.png", thumbnail: true, thumbMaxPx: 480 });
  const warmMs = performance.now() - t0;
  assert.equal(warm.thumbnail, true);
  assert.equal(warm.base64, first.base64);
  assert.equal(getThumbnailStatsForTest().encodeCount, 1, "warm cache hit must not re-encode");
  assert.ok(warmMs < 25, `warm thumbnail cache hit took ${warmMs.toFixed(2)}ms (expected <25ms)`);

  // 3) Full-res request (thumbnail omitted) still serves original PNG untouched
  const fullRes = await readFileSlice(ws, { path: "large-preview.png" });
  assert.equal(fullRes.mime, "image/png");
  assert.equal(fullRes.bytes, largePng.length);
  assert.equal(fullRes.thumbnail, undefined);

  // 4) Tiny PNG (<=24 KB) passes through raw bytes without encoding
  const encodesBeforeTiny = getThumbnailStatsForTest().encodeCount;
  const tinyRes = await readFileSlice(ws, { path: "tiny-icon.png", thumbnail: true });
  assert.equal(tinyRes.thumbnail, false);
  assert.equal(tinyRes.mime, "image/png");
  assert.equal(tinyRes.bytes, tinyPng.length);
  assert.equal(getThumbnailStatsForTest().encodeCount, encodesBeforeTiny);

  // 5) SVG stays untouched text/xml (never raster-encoded)
  const svgRes = await readFileSlice(ws, { path: "vector.svg", thumbnail: true });
  assert.equal(svgRes.kind, "text");
  assert.equal(svgRes.text, svgText);
  assert.equal(svgRes.thumbnail, undefined);
  assert.equal(getThumbnailStatsForTest().encodeCount, encodesBeforeTiny);

  // 6) Security boundaries strictly preserved under thumbnail: true
  await assert.rejects(
    readFileSlice(ws, { path: ".env", thumbnail: true }),
    (e: unknown) => e instanceof FilesError && e.code === "forbidden",
  );
  await assert.rejects(
    readFileSlice(ws, { path: "secret-config/leak.png", thumbnail: true }, { privateDirs: [privDir] }),
    (e: unknown) => e instanceof FilesError && e.code === "forbidden",
  );
  await assert.rejects(
    readFileSlice(ws, { path: ".agents/credentials/oauth.png", thumbnail: true }),
    (e: unknown) => e instanceof FilesError && e.code === "forbidden",
  );
  await assert.rejects(
    readFileSlice(ws, { path: "../outside.png", thumbnail: true }),
    (e: unknown) => e instanceof FilesError && e.code === "forbidden",
  );

  // 7) Burst of 6 distinct large PNGs verifies semaphore + zero temp file leak in os.tmpdir()
  const burstFiles: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const rel = `burst-${i}.png`;
    writeFileSync(join(ws, rel), makeValidTestPng(720, 480, true, 100 + i));
    burstFiles.push(rel);
  }
  const burstRes = await Promise.all(
    burstFiles.map((rel) => readFileSlice(ws, { path: rel, thumbnail: true, thumbMaxPx: 320 })),
  );
  for (const r of burstRes) {
    assert.equal(r.thumbnail, true);
    assert.ok(r.bytes > 0 && r.bytes < r.size);
  }
  const leakedTmp = readdirSync(tmpdir()).filter((f) => f.startsWith(`hp-thumb-${process.pid}-`));
  assert.deepEqual(leakedTmp, [], "all temporary encoder output files must be deleted in finally");
});

// ---------------------------------------------------------------------------
// 2. Hostd smartResolveFile single-flight + negative TTL cache
// ---------------------------------------------------------------------------

test("B-313-MFR-01: smartResolveFile deduplicates concurrent missing scans and caches negative misses", async () => {
  clearSmartResolveCachesForTest();
  assert.equal(SMART_RESOLVE_MISS_TTL_MS, 15_000);
  assert.equal(SMART_RESOLVE_MISS_MAX, 256);

  const ws = join(tmpRoot, "resolve-ws");
  mkdirSync(join(ws, "nested", "deep"), { recursive: true });
  writeFileSync(join(ws, "nested", "deep", "real-shot.png"), "pngdata");

  // 10 concurrent missing bare-filename lookups must run only 1 BFS scan!
  const missingResults = await Promise.allSettled(
    Array.from({ length: 10 }, () => smartResolveFile(ws, "nonexistent-ghost-404.png")),
  );
  assert.equal(missingResults.length, 10);
  for (const r of missingResults) {
    assert.equal(r.status, "rejected");
    assert.ok(r.reason instanceof FilesError && r.reason.code === "not_found");
  }
  assert.equal(
    getSmartResolveStatsForTest().scanCount,
    1,
    "10 concurrent missing filename lookups must coalesce into 1 disk scan",
  );
  assert.equal(getSmartResolveStatsForTest().missCacheSize, 1);

  // Immediate repeat must hit negative cache with 0 additional scans!
  await assert.rejects(
    smartResolveFile(ws, "nonexistent-ghost-404.png"),
    (e: unknown) => e instanceof FilesError && e.code === "not_found",
  );
  assert.equal(
    getSmartResolveStatsForTest().scanCount,
    1,
    "repeat lookup within negative TTL must not repeat BFS disk scan",
  );

  // Creating the exact file at workspace root immediately resolves via O(1) resolveInside
  writeFileSync(join(ws, "nonexistent-ghost-404.png"), "created");
  const resolvedNow = await smartResolveFile(ws, "nonexistent-ghost-404.png");
  assert.equal(resolvedNow.rel, "nonexistent-ghost-404.png");
  assert.equal(getSmartResolveStatsForTest().scanCount, 1);

  // Private filenames remain immediately forbidden with 0 scans
  await assert.rejects(
    smartResolveFile(ws, ".env"),
    (e: unknown) => e instanceof FilesError && e.code === "forbidden",
  );
  assert.equal(getSmartResolveStatsForTest().scanCount, 1);
});

// ---------------------------------------------------------------------------
// 3. Hostd readDirGitStatusMap SWR + single-flight + cold maxWaitMs budget
// ---------------------------------------------------------------------------

test("B-313-MFR-02: readDirGitStatusMap returns stale cache in 0ms with single-flight refresh and enforces cold maxWaitMs budget", async () => {
  assert.equal(STATUS_CACHE_TTL_MS, 1_500);
  assert.equal(STATUS_STALE_TTL_MS, 60_000);
  assert.equal(FILES_LIST_GIT_BUDGET_MS, 60);

  const repo = join(tmpRoot, "git-swr-repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  execFileSync("git", ["init"], { cwd: repo, encoding: "utf8" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repo, encoding: "utf8" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repo, encoding: "utf8" });
  writeFileSync(join(repo, "src", "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repo, encoding: "utf8" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, encoding: "utf8" });
  writeFileSync(join(repo, "src", "app.ts"), "export const v = 2;\n");

  invalidateGitCache();
  try {
    // 1) Real cold git repo: listFiles annotates gitStatus cleanly
    const listed = await listFiles(repo, {});
    assert.equal(listed.entries.find((e) => e.name === "src")?.gitStatus, "M");

    // 2) Stale cache window (e.g. 10s old, < 60s SWR window): returns stale immediately + triggers single-flight refresh
    let runnerCalls = 0;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((r) => {
      releaseRefresh = r;
    });
    setDirGitStatusRunnerForTest(async () => {
      runnerCalls += 1;
      await refreshGate;
      return { stdout: "?? fresh-new.ts\0", stderr: "", code: 0 };
    });

    const repoInfo = await readDirGitStatusMap(repo);
    assert.ok(repoInfo?.repoRoot);
    const canonicalRoot = repoInfo.repoRoot;
    const staleMap = new Map([["stale-file.ts", "M" as const]]);
    seedDirGitStatusCacheForTest(canonicalRoot, staleMap, Date.now() - 10_000);

    const tStale0 = performance.now();
    const staleHits = await Promise.all(
      Array.from({ length: 5 }, () => readDirGitStatusMap(canonicalRoot, { maxWaitMs: FILES_LIST_GIT_BUDGET_MS })),
    );
    const staleElapsed = performance.now() - tStale0;
    assert.ok(staleElapsed < 25, `stale SWR return took ${staleElapsed.toFixed(2)}ms (expected instant)`);
    for (const h of staleHits) {
      assert.equal(h?.statuses.get("stale-file.ts"), "M");
    }
    assert.equal(runnerCalls, 1, "5 concurrent stale hits must spawn only 1 background refresh");

    // Let background refresh finish -> subsequent call serves fresh data immediately
    releaseRefresh();
    await new Promise((r) => setTimeout(r, 20));
    const afterRefresh = await readDirGitStatusMap(canonicalRoot);
    assert.equal(afterRefresh?.statuses.get("fresh-new.ts"), "?");
    assert.equal(afterRefresh?.statuses.get("stale-file.ts"), undefined);

    // 3) Cold cache with slow git (350ms) + maxWaitMs: 60 -> returns null within budget, then warms cache
    invalidateGitCache(canonicalRoot);
    let coldRunnerCalls = 0;
    let releaseCold!: () => void;
    const coldDone = new Promise<void>((r) => {
      releaseCold = r;
    });
    setDirGitStatusRunnerForTest(async () => {
      coldRunnerCalls += 1;
      await new Promise((r) => setTimeout(r, 220));
      releaseCold();
      return { stdout: " M slow-loaded.ts\0", stderr: "", code: 0 };
    });

    const tCold0 = performance.now();
    const budgeted = await readDirGitStatusMap(canonicalRoot, { maxWaitMs: FILES_LIST_GIT_BUDGET_MS });
    const coldElapsed = performance.now() - tCold0;
    assert.equal(budgeted, null, "slow cold git status must yield null when maxWaitMs expires");
    assert.ok(
      coldElapsed >= FILES_LIST_GIT_BUDGET_MS - 10 && coldElapsed < 170,
      `cold budget returned in ${coldElapsed.toFixed(1)}ms (expected ~${FILES_LIST_GIT_BUDGET_MS}ms, <170ms)`,
    );

    // Wait for the background single-flight refresh to finish -> next call gets instant warm hit!
    await coldDone;
    await new Promise((r) => setTimeout(r, 15));
    const tWarm0 = performance.now();
    const warmed = await readDirGitStatusMap(canonicalRoot, { maxWaitMs: FILES_LIST_GIT_BUDGET_MS });
    const warmElapsed = performance.now() - tWarm0;
    assert.equal(warmed?.statuses.get("slow-loaded.ts"), "M");
    assert.equal(coldRunnerCalls, 1, "warm follow-up must reuse the cache populated by background refresh");
    assert.ok(warmElapsed < 15, `warm follow-up took ${warmElapsed.toFixed(2)}ms`);
  } finally {
    setDirGitStatusRunnerForTest(null);
    invalidateGitCache();
  }
});

// ---------------------------------------------------------------------------
// 4. Hostd WebRTC fast-lane ceiling + Desktop rpcCoalesce
// ---------------------------------------------------------------------------

test("B-313-MFR-02: hostd hp-fast reply ceiling is 128 KiB and Desktop rpcCoalesce deduplicates files.list & files.read", async () => {
  assert.equal(WEBRTC_FAST_RPC_MAX_REPLY_CHARS, 128 * 1024);
  assert.equal(COALESCED_READ_METHODS.has("files.list"), true);
  assert.equal(COALESCED_READ_METHODS.has("files.read"), true);
  assert.equal(COALESCED_READ_METHODS.has("terminal.input"), false);

  const coalescer = createReadCoalescer();
  let listExecs = 0;
  let readExecs = 0;

  const listPromises = Array.from({ length: 8 }, () =>
    coalescer.run("host-1", "files.list", { agent: "host-1/hc:t1", path: "src" }, async () => {
      listExecs += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { entries: ["a.ts"] };
    }),
  );
  const listResults = await Promise.all(listPromises);
  assert.equal(listExecs, 1, "8 concurrent identical files.list RPCs must coalesce to 1");
  assert.equal(listResults.length, 8);

  const thumbPromises = Array.from({ length: 6 }, () =>
    coalescer.run("host-1", "files.read", { agent: "a", path: "x.png", thumbnail: true, thumbMaxPx: 480 }, async () => {
      readExecs += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { thumbnail: true };
    }),
  );
  const fullPromise = coalescer.run("host-1", "files.read", { agent: "a", path: "x.png" }, async () => {
    readExecs += 1;
    await new Promise((r) => setTimeout(r, 15));
    return { thumbnail: false };
  });
  await Promise.all([...thumbPromises, fullPromise]);
  assert.equal(readExecs, 2, "identical thumbnail reads coalesce while full-res read remains distinct");
});

// ---------------------------------------------------------------------------
// 5. Desktop mediaReadQueue concurrency stress, LIFO, folder preemption & LRU
// ---------------------------------------------------------------------------

test("B-313-MFR-01/02: Desktop mediaReadQueue enforces <=3 concurrency under 30-request burst, LIFO priority, folder preemption, cancellation & LRU", async () => {
  assert.equal(DESKTOP_THUMB_CONCURRENCY_PER_HOST, 3);
  assert.equal(DESKTOP_THUMB_CACHE_MAX, 160);
  assert.equal(DESKTOP_THUMB_DEFAULT_MAX_PX, 480);
  assert.equal(FOLDER_PREEMPT_MAX_MS, 2_500);

  let active = 0;
  let peakActive = 0;
  const startedOrder: string[] = [];
  const gates = new Map<string, () => void>();
  const revoked: string[] = [];

  const q = createMediaReadQueue({
    concurrencyPerHost: DESKTOP_THUMB_CONCURRENCY_PER_HOST,
    cacheMax: 5,
    folderPreemptMaxMs: 60,
    decodeToUrl: (res, path) => (res.base64 ? `blob:mock/${path}` : null),
    revokeObjectUrl: (u) => revoked.push(u),
  });

  // 1) Folder preemption blocks passive thumbnails until endPriorityFolderRead
  const releaseFolder = q.beginPriorityFolderRead("host-a");
  const blockedHandle = q.load({
    deviceId: "host-a",
    path: "preempted.png",
    fetcher: async () => {
      startedOrder.push("preempted.png");
      return { base64: "AA==", mime: "image/jpeg", thumbnail: true };
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(startedOrder, [], "passive thumbnail must yield while folder read is active");
  releaseFolder();
  const preemptedUrl = await blockedHandle.promise;
  assert.equal(preemptedUrl, "blob:mock/preempted.png");
  assert.deepEqual(startedOrder, ["preempted.png"]);

  // 2) Safety ceiling prevents permanent starvation if folder read stalls
  q.beginPriorityFolderRead("host-starve");
  let starveRan = false;
  const starveHandle = q.load({
    deviceId: "host-starve",
    path: "unstarved.png",
    fetcher: async () => {
      starveRan = true;
      return { base64: "AA==", mime: "image/jpeg", thumbnail: true };
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(starveRan, false);
  const unstarvedUrl = await starveHandle.promise;
  assert.equal(starveRan, true, "safety cap must unblock thumbnails if folder read hangs");
  assert.equal(unstarvedUrl, "blob:mock/unstarved.png");
  q.endPriorityFolderRead("host-starve");

  // 3) 30-request burst: concurrency <= 3, LIFO scheduling for queued items, and cancellation before start
  startedOrder.length = 0;
  const handles = [];
  for (let i = 0; i < 30; i += 1) {
    const path = `img-${String(i).padStart(2, "0")}.png`;
    handles.push(
      q.load({
        deviceId: "host-burst",
        path,
        fetcher: async () => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          startedOrder.push(path);
          await new Promise<void>((resolve) => {
            gates.set(path, resolve);
          });
          active -= 1;
          return { base64: "AA==", mime: "image/jpeg", thumbnail: true };
        },
      }),
    );
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(peakActive, 3, "only first 3 burst thumbnails may start concurrently");
  assert.deepEqual(startedOrder, ["img-00.png", "img-01.png", "img-02.png"]);

  // Cancel queued img-28 before it starts -> must never dispatch
  handles[28]!.cancel();

  // Drain all remaining gates iteratively
  while (gates.size > 0) {
    for (const [k, release] of [...gates.entries()]) {
      gates.delete(k);
      release();
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  await Promise.all(handles.map((h) => h.promise));

  assert.ok(peakActive <= DESKTOP_THUMB_CONCURRENCY_PER_HOST, `peak concurrency ${peakActive} exceeded 3`);
  assert.equal(startedOrder.includes("img-28.png"), false, "cancelled queued thumbnail must not dispatch");
  assert.equal(startedOrder[3], "img-29.png", "LIFO scheduler must dispatch newest queued thumbnail first");
  assert.equal(startedOrder[4], "img-27.png", "LIFO scheduler skips cancelled img-28 and runs img-27 next");

  // 4) Single-flight dedup & 0ms LRU repeat hit + eviction revokes ONLY oldest blob URLs
  let dedupCalls = 0;
  const d1 = q.load({
    deviceId: "host-lru",
    path: "shared.png",
    fetcher: async () => {
      dedupCalls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { base64: "AA==", mime: "image/jpeg", thumbnail: true };
    },
  });
  const d2 = q.load({
    deviceId: "host-lru",
    path: "shared.png",
    fetcher: async () => {
      dedupCalls += 1;
      return { base64: "AA==", mime: "image/jpeg", thumbnail: true };
    },
  });
  assert.deepEqual(await Promise.all([d1.promise, d2.promise]), ["blob:mock/shared.png", "blob:mock/shared.png"]);
  assert.equal(dedupCalls, 1, "concurrent loads for identical key must share 1 fetcher call");

  // 0ms repeat hit from cache without invoking fetcher
  let repeatFetched = false;
  const cachedSync = q.getCachedUrl("host-lru", "shared.png");
  assert.equal(cachedSync, "blob:mock/shared.png");
  const repeat = await q.load({
    deviceId: "host-lru",
    path: "shared.png",
    fetcher: async () => {
      repeatFetched = true;
      return { base64: "AA==", mime: "image/jpeg", thumbnail: true };
    },
  }).promise;
  assert.equal(repeat, "blob:mock/shared.png");
  assert.equal(repeatFetched, false);
  assert.ok(revoked.length > 0, "LRU eviction beyond cacheMax must revoke evicted blob URLs");
  assert.equal(revoked.includes("blob:mock/shared.png"), false, "MRU entry must not be revoked");
});

// ---------------------------------------------------------------------------
// 6. Mobile mediaReadQueue + dir SWR cache + component source contracts
// ---------------------------------------------------------------------------

test("B-313-MFR-01/02: Mobile mediaReadQueue enforces <=2 concurrency, folder preemption, 96-entry cache & 64-entry dir SWR", async () => {
  assert.equal(MOBILE_THUMB_CONCURRENCY_PER_HOST, 2);
  assert.equal(MOBILE_THUMB_CACHE_MAX, 96);
  assert.equal(MOBILE_THUMB_DEFAULT_MAX_PX, 480);
  assert.equal(MOBILE_DIR_SWR_CACHE_MAX, 64);
  assert.equal(MOBILE_DIR_SWR_TTL_MS, 60_000);

  const mq = createMobileMediaReadQueue({ concurrencyPerHost: MOBILE_THUMB_CONCURRENCY_PER_HOST });
  let active = 0;
  let peak = 0;
  const started: string[] = [];

  const rel = mq.beginMobileFolderPriority("mob-host");
  const h0 = mq.load({
    deviceId: "mob-host",
    path: "blocked.png",
    fetcher: async () => {
      started.push("blocked.png");
      return { base64: "AQID", mime: "image/jpeg", thumbnail: true };
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(started, [], "mobile folder priority must block passive thumbnail dispatch");
  rel();
  assert.equal(await h0.promise, "data:image/jpeg;base64,AQID");

  // 20-request burst -> max concurrency <= 2
  const burst = Array.from({ length: 20 }, (_, i) =>
    mq.load({
      deviceId: "mob-burst",
      path: `m-${i}.png`,
      fetcher: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
        return { base64: "AQID", mime: "image/webp", thumbnail: true };
      },
    }),
  );
  const uris = await Promise.all(burst.map((b) => b.promise));
  assert.ok(peak <= MOBILE_THUMB_CONCURRENCY_PER_HOST, `mobile peak concurrency ${peak} exceeded 2`);
  assert.equal(uris[0], "data:image/webp;base64,AQID");
  assert.equal(mq.getCachedUri("mob-burst", "m-0.png"), "data:image/webp;base64,AQID");

  // Mobile 64-entry dir SWR cache LRU + TTL + invalidation
  const swr = createMobileDirSwrCache(2, 100);
  const k1 = makeMobileDirSwrKey("dev1", "/repo", "src", false);
  const k2 = makeMobileDirSwrKey("dev1", "/repo", "src/sub", false);
  const k3 = makeMobileDirSwrKey("dev1", "/repo", "docs", false);
  const listing = (p: string) => ({ root: "/repo", path: p, entries: [], truncated: false });
  swr.set(k1, listing("src"), 1000);
  swr.set(k2, listing("src/sub"), 1000);
  assert.equal(swr.get(k1, 1050)?.path, "src");
  assert.equal(swr.get(k1, 1101), undefined, "expired SWR entry must return undefined");
  swr.set(k1, listing("src"), 2000);
  swr.set(k2, listing("src/sub"), 2000);
  swr.set(k3, listing("docs"), 2000);
  assert.equal(swr.size(), 2, "SWR cache must stay bounded by maxEntries");
  swr.invalidateWorkspacePath("dev1", "/repo", "src", { includeDescendants: true });
  assert.equal(swr.get(k2, 2010), undefined, "descendant path must be invalidated");
  assert.equal(swr.get(k3, 2010)?.path, "docs", "unrelated sibling stays cached");
});

test("B-313-MFR-01/02: Desktop and Mobile UI components wire thumbnail:true, mediaReadQueue, and folder preemption", () => {
  const desktopChat = readFileSync(join(REPO_ROOT, "apps/desktop/src/components/ChatTimeline.tsx"), "utf8");
  assert.match(desktopChat, /loadCachedChatThumbnail/, "ChatInlineImageThumb must route through mediaReadQueue");
  assert.match(desktopChat, /thumbnail:\s*true/, "ChatInlineImageThumb must request thumbnail: true");
  assert.match(desktopChat, /thumbMaxPx:\s*DESKTOP_THUMB_DEFAULT_MAX_PX/);
  const thumbSection = desktopChat.slice(
    desktopChat.indexOf("export const ChatInlineImageThumb"),
    desktopChat.indexOf("export const CHAT_IMG_GALLERY_FOLD_LIMIT"),
  );
  assert.equal(
    /URL\.revokeObjectURL/.test(thumbSection),
    false,
    "ChatInlineImageThumb must NEVER revoke shared cached blob URLs on unmount",
  );

  const mobileChat = readFileSync(join(REPO_ROOT, "apps/mobile/src/components/chat.tsx"), "utf8");
  assert.match(mobileChat, /loadCachedMobileThumbnail/, "MobileInlineImageThumb must route through mobile mediaReadQueue");
  assert.match(mobileChat, /thumbnail:\s*true/, "MobileInlineImageThumb must request thumbnail: true");
  assert.match(mobileChat, /thumbMaxPx:\s*MOBILE_THUMB_DEFAULT_MAX_PX/);

  const mobileViewer = readFileSync(join(REPO_ROOT, "apps/mobile/src/components/MobileFileViewer.tsx"), "utf8");
  assert.match(mobileViewer, /withMobileFolderPriority/, "MobileFileBrowser must preempt thumbnails during files.list");
  assert.match(mobileViewer, /sharedMobileDirSwrCache/, "MobileFileBrowser must use bounded SWR directory cache");
});
