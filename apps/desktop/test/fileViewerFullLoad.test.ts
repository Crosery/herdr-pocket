/**
 * Focused unit & state-machine tests for Desktop File Viewer full-file auto-loading
 * (`apps/desktop/src/lib/fileFullLoad.ts`).
 *
 * Covers:
 *   - 0-byte text file & small single-chunk files
 *   - Exact chunk-boundary files (1024 KB, 2048 KB, 3072 KB) and EOF clamp
 *   - 3,429 KB HTML (`design-preview-v5.html`) with 3-byte CJK & 4-byte UTF-8 boundary cuts + tail `<script>`
 *   - 8 MiB multi-chunk auto-assembly & monotonic progress telemetry
 *   - Infinite-loop guards (`bytes === 0` or non-advancing offset while `truncated: true`)
 *   - AbortSignal cancellation & rapid tab-switch race isolation
 *   - First-chunk rejection vs mid-load partial-prefix error preservation
 *   - Binary pass-through & > 32 MiB safety ceiling (vs exact-ceiling completion)
 *   - HTML `activeHtmlUrl` vs `srcDoc` completeness, truncation notice suppression, and large-file render perf guards
 *
 * Runs cleanly both via `apps/desktop` test runner (`--import ./test/_loader.mjs`) and standalone:
 *   node --test apps/desktop/test/fileViewerFullLoad.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const PROTOCOL_ENTRY_URL = pathToFileURL(
  path.resolve(REPO_ROOT, "packages/protocol/src/index.ts"),
).href;
const FILE_FULL_LOAD_PATH = path.resolve(DESKTOP_ROOT, "src/lib/fileFullLoad.ts");
const FILE_FULL_LOAD_URL = pathToFileURL(FILE_FULL_LOAD_PATH).href;
const WORKBENCH_PATH = path.resolve(DESKTOP_ROOT, "src/views/WorkbenchView.tsx");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY_URL, context);
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const ONE_MIB = 1024 * 1024;
const THIRTY_TWO_MIB = 32 * 1024 * 1024;

interface FileReadSlice {
  path: string;
  size: number;
  mtime: number;
  binary: boolean;
  kind?: string;
  truncated: boolean;
  offset: number;
  bytes: number;
  text?: string;
  base64?: string;
  mime?: string;
  previewHtml?: string;
  language?: string;
}

interface FileFullLoadProgress {
  loadedBytes: number;
  totalBytes: number;
  chunksLoaded: number;
}

interface FileFullLoadResult {
  slice: FileReadSlice;
  text: string;
  complete: boolean;
  cappedBySafetyCeiling: boolean;
  stalled: boolean;
  chunksLoaded: number;
  loadedBytes: number;
  partialError?: Error;
}

interface FileFullLoadModule {
  FILE_FULL_LOAD_CHUNK_BYTES: number;
  FILE_FULL_LOAD_MAX_BYTES: number;
  FILE_SOURCE_RICH_MAX_LINES: number;
  FILE_SOURCE_RICH_MAX_CHARS: number;
  isAbortError: (err: unknown) => boolean;
  loadFileFull: (
    readSlice: (req: { offset: number; maxBytes: number }) => Promise<FileReadSlice>,
    options?: {
      chunkBytes?: number;
      maxTotalBytes?: number;
      signal?: AbortSignal;
      onProgress?: (progress: FileFullLoadProgress) => void;
    },
  ) => Promise<FileFullLoadResult>;
  shouldUseRichCodeLines: (input: {
    textLength: number;
    lineCount: number;
    hasLineHighlight?: boolean;
  }) => boolean;
  shouldShowTextTruncationNotice: (input: {
    isBinary: boolean;
    isHtmlPreviewWithUrl: boolean;
    cappedBySafetyCeiling: boolean;
    stalled?: boolean;
    partialError?: boolean;
  }) => boolean;
  resolveHtmlSrcDoc: (input: {
    bundledHtml: string | null;
    text: string;
    textComplete: boolean;
  }) => string | null;
  shouldComputeSourceView: (input: {
    preview: boolean;
    isHtml: boolean;
    isMd: boolean;
    isSvg: boolean;
    isTextTable: boolean;
    isRichDocPreview: boolean;
  }) => boolean;
}

async function loadModule(): Promise<FileFullLoadModule> {
  assert.equal(
    existsSync(FILE_FULL_LOAD_PATH),
    true,
    "Expected apps/desktop/src/lib/fileFullLoad.ts to exist and export loadFileFull & render policy helpers",
  );
  return (await import(FILE_FULL_LOAD_URL)) as FileFullLoadModule;
}

/** Simulates hostd `readFileSlice` UTF-8 boundary slicing on an in-memory UTF-8 buffer. */
function makeUtf8SliceReader(
  filePath: string,
  content: string,
  opts?: {
    serverMaxBytes?: number;
    language?: string;
    forceFinalTruncatedTrue?: boolean;
    onRequest?: (req: { offset: number; maxBytes: number }) => void;
  },
) {
  const buf = Buffer.from(content, "utf8");
  const serverMax = opts?.serverMaxBytes ?? ONE_MIB;

  return async (req: { offset: number; maxBytes: number }): Promise<FileReadSlice> => {
    opts?.onRequest?.(req);
    const maxBytes = Math.max(4, Math.min(req.maxBytes, serverMax));
    let offset = Math.max(0, Math.min(req.offset, buf.length));
    while (offset < buf.length && (buf[offset]! & 0xc0) === 0x80) {
      offset += 1;
    }
    let end = Math.min(buf.length, offset + maxBytes);
    if (end < buf.length) {
      for (let i = end - 1; i >= Math.max(offset, end - 4); i -= 1) {
        const b = buf[i]!;
        if ((b & 0xc0) === 0x80) continue;
        const len = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
        if (i + len > end) end = i;
        break;
      }
    }
    const bytes = end - offset;
    const truncated =
      end < buf.length ? true : Boolean(opts?.forceFinalTruncatedTrue && buf.length > 0);
    return {
      path: filePath,
      size: buf.length,
      mtime: 1_700_000_000_000,
      binary: false,
      kind: "text",
      truncated,
      offset,
      bytes,
      text: buf.subarray(offset, end).toString("utf8"),
      ...(opts?.language ? { language: opts.language } : {}),
    };
  };
}

function buildUtf8BoundaryHtml3429Kb(): string {
  const target = 3429 * 1024;
  const chunks: string[] = [];
  let bytes = 0;
  const push = (s: string) => {
    chunks.push(s);
    bytes += Buffer.byteLength(s, "utf8");
  };
  const padTo = (pos: number) => {
    const gap = pos - bytes;
    assert.ok(gap >= 0);
    if (gap > 0) push("x".repeat(gap));
  };

  push("<!doctype html><html><head><meta charset=\"utf-8\"><title>Preview</title></head><body><!--");
  padTo(ONE_MIB - 1);
  push("汉边界A");
  padTo(2 * ONE_MIB - 2);
  push("字边界B");
  padTo(3 * ONE_MIB - 4);
  push("\u{20000}界C");
  const tail = "--><script id=\"tail\">window.__FULL__=3429;</script></body></html>";
  padTo(target - Buffer.byteLength(tail, "utf8"));
  push(tail);
  return chunks.join("");
}

// ---------------------------------------------------------------------------
// 1. 0-byte & small files
// ---------------------------------------------------------------------------

test("loadFileFull handles 0-byte text files cleanly in a single read", async () => {
  const { loadFileFull } = await loadModule();
  const requests: Array<{ offset: number; maxBytes: number }> = [];
  const res = await loadFileFull(
    makeUtf8SliceReader("empty.txt", "", {
      onRequest: (r) => requests.push(r),
    }),
  );

  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.offset, 0);
  assert.equal(res.complete, true);
  assert.equal(res.cappedBySafetyCeiling, false);
  assert.equal(res.stalled, false);
  assert.equal(res.chunksLoaded, 1);
  assert.equal(res.loadedBytes, 0);
  assert.equal(res.text, "");
  assert.equal(res.slice.truncated, false);
  assert.equal(res.slice.bytes, 0);
});

// ---------------------------------------------------------------------------
// 2. Exact chunk-boundary files (1024 KB, 2048 KB, 3072 KB) + EOF clamp
// ---------------------------------------------------------------------------

test("loadFileFull cleanly assembles exact 1024 KB, 2048 KB, and 3072 KB boundary files without extra requests", async () => {
  const { loadFileFull } = await loadModule();

  for (const [label, kb, expectedChunks] of [
    ["1024 KB", 1024, 1],
    ["2048 KB", 2048, 2],
    ["3072 KB", 3072, 3],
  ] as const) {
    const content = "A".repeat(kb * 1024);
    const offsets: number[] = [];
    const res = await loadFileFull(
      makeUtf8SliceReader(`exact-${kb}kb.txt`, content, {
        onRequest: (r) => offsets.push(r.offset),
      }),
    );

    assert.equal(res.complete, true, `${label} must complete`);
    assert.equal(res.cappedBySafetyCeiling, false, `${label} must not hit safety ceiling`);
    assert.equal(res.stalled, false, `${label} must not stall`);
    assert.equal(res.chunksLoaded, expectedChunks, `${label} chunk count`);
    assert.equal(offsets.length, expectedChunks, `${label} request count`);
    assert.equal(res.loadedBytes, kb * 1024, `${label} byte count`);
    assert.equal(res.slice.truncated, false, `${label} slice.truncated must be false`);
    assert.equal(res.slice.offset, 0);
    assert.equal(res.slice.bytes, kb * 1024);
    assert.equal(res.text.length, kb * 1024);
  }

  // Even if a server mistakenly leaves `truncated: true` when `offset + bytes >= size`,
  // loadFileFull must recognize EOF and stop cleanly without issuing another request.
  const eofOffsets: number[] = [];
  const eofRes = await loadFileFull(
    makeUtf8SliceReader("eof-quirk.txt", "B".repeat(2 * ONE_MIB), {
      forceFinalTruncatedTrue: true,
      onRequest: (r) => eofOffsets.push(r.offset),
    }),
  );
  assert.equal(eofRes.complete, true);
  assert.equal(eofRes.chunksLoaded, 2);
  assert.deepEqual(eofOffsets, [0, ONE_MIB]);
  assert.equal(eofRes.slice.truncated, false);
});

// ---------------------------------------------------------------------------
// 3. 3,429 KB HTML file with multi-byte CJK / 4-byte UTF-8 boundary cuts + tail <script>
// ---------------------------------------------------------------------------

test("loadFileFull assembles a 3,429 KB HTML file across UTF-8 multi-byte boundaries with zero mojibake and intact tail <script>", async () => {
  const { loadFileFull } = await loadModule();
  const original = buildUtf8BoundaryHtml3429Kb();
  const offsets: number[] = [];
  const res = await loadFileFull(
    makeUtf8SliceReader("design-preview-v5.html", original, {
      language: "html",
      onRequest: (r) => offsets.push(r.offset),
    }),
  );

  assert.equal(res.complete, true);
  assert.equal(res.cappedBySafetyCeiling, false);
  assert.equal(res.stalled, false);
  assert.equal(res.chunksLoaded, 4);
  assert.deepEqual(offsets, [0, ONE_MIB - 1, 2 * ONE_MIB - 2, 3 * ONE_MIB - 4]);
  assert.equal(res.loadedBytes, 3429 * 1024);
  assert.equal(res.slice.truncated, false);
  assert.equal(res.slice.language, "html");
  assert.equal(res.text.includes("\uFFFD"), false, "zero UTF-8 replacement chars allowed");
  assert.equal(res.text.includes("汉边界A"), true);
  assert.equal(res.text.includes("字边界B"), true);
  assert.equal(res.text.includes("\u{20000}界C"), true);
  assert.equal(res.text.includes("window.__FULL__=3429;"), true);
  assert.equal(res.text, original);
});

// ---------------------------------------------------------------------------
// 4. 8 MiB multi-chunk file & monotonic progress callbacks
// ---------------------------------------------------------------------------

test("loadFileFull loads an 8 MiB multi-chunk file end-to-end and reports monotonic progress", async () => {
  const { loadFileFull } = await loadModule();
  const totalBytes = 8 * ONE_MIB;
  const content = "0123456789abcdef".repeat(totalBytes / 16);
  const progressEvents: FileFullLoadProgress[] = [];

  const res = await loadFileFull(makeUtf8SliceReader("dataset-export.csv", content), {
    onProgress: (p) => progressEvents.push({ ...p }),
  });

  assert.equal(res.complete, true);
  assert.equal(res.chunksLoaded, 8);
  assert.equal(res.loadedBytes, totalBytes);
  assert.equal(res.slice.truncated, false);
  assert.equal(res.text.length, totalBytes);
  assert.equal(progressEvents.length, 8);
  for (let i = 0; i < progressEvents.length; i += 1) {
    assert.equal(progressEvents[i]!.chunksLoaded, i + 1);
    assert.equal(progressEvents[i]!.totalBytes, totalBytes);
    assert.equal(progressEvents[i]!.loadedBytes, (i + 1) * ONE_MIB);
  }
});

// ---------------------------------------------------------------------------
// 5. Infinite-loop protection (`bytes === 0` or non-advancing offset)
// ---------------------------------------------------------------------------

test("loadFileFull terminates without infinite-looping when server returns bytes === 0 or non-advancing offset with truncated: true", async () => {
  const { loadFileFull } = await loadModule();

  // Case A: zero bytes on first chunk while claiming truncated: true
  let callsA = 0;
  const resA = await loadFileFull(async () => {
    callsA += 1;
    assert.ok(callsA <= 3, "must not infinite-loop on bytes === 0");
    return {
      path: "stalled.log",
      size: 5 * ONE_MIB,
      mtime: 1,
      binary: false,
      kind: "text",
      truncated: true,
      offset: 0,
      bytes: 0,
      text: "",
    };
  });
  assert.equal(callsA, 1);
  assert.equal(resA.complete, false);
  assert.equal(resA.stalled, true);
  assert.equal(resA.cappedBySafetyCeiling, false);
  assert.equal(resA.slice.truncated, true);

  // Case B: chunk 1 succeeds, chunk 2 returns bytes === 0 with truncated: true
  let callsB = 0;
  const resB = await loadFileFull(async ({ offset }) => {
    callsB += 1;
    assert.ok(callsB <= 3, "must not infinite-loop on mid-stream bytes === 0");
    if (callsB === 1) {
      return {
        path: "stalled-mid.log",
        size: 3 * ONE_MIB,
        mtime: 1,
        binary: false,
        kind: "text",
        truncated: true,
        offset: 0,
        bytes: 16,
        text: "chunk-one-prefix",
      };
    }
    return {
      path: "stalled-mid.log",
      size: 3 * ONE_MIB,
      mtime: 1,
      binary: false,
      kind: "text",
      truncated: true,
      offset,
      bytes: 0,
      text: "",
    };
  });
  assert.equal(callsB, 2);
  assert.equal(resB.complete, false);
  assert.equal(resB.stalled, true);
  assert.equal(resB.text, "chunk-one-prefix");
  assert.equal(resB.loadedBytes, 16);

  // Case C: chunk 2 returns a regressed offset (`offset + bytes <= cursor`)
  let callsC = 0;
  const resC = await loadFileFull(async () => {
    callsC += 1;
    assert.ok(callsC <= 3, "must not infinite-loop on regressed offset");
    return {
      path: "regressed.log",
      size: 3 * ONE_MIB,
      mtime: 1,
      binary: false,
      kind: "text",
      truncated: true,
      offset: 0,
      bytes: 8,
      text: "12345678",
    };
  });
  assert.equal(callsC, 2);
  assert.equal(resC.complete, false);
  assert.equal(resC.stalled, true);
  assert.equal(resC.text, "12345678", "regressed duplicate chunk must not corrupt assembled text");
});

// ---------------------------------------------------------------------------
// 6. AbortSignal & rapid tab-switch race isolation
// ---------------------------------------------------------------------------

test("loadFileFull honors AbortSignal before start and mid-load, preventing tab-switch stale overwrites", async () => {
  const { loadFileFull, isAbortError } = await loadModule();

  // Pre-aborted signal issues zero slice calls
  const preAborted = new AbortController();
  preAborted.abort();
  let preCalls = 0;
  await assert.rejects(
    () =>
      loadFileFull(
        async () => {
          preCalls += 1;
          throw new Error("should not execute");
        },
        { signal: preAborted.signal },
      ),
    (err: unknown) => isAbortError(err),
  );
  assert.equal(preCalls, 0);

  // Mid-load tab switch race: Tab A (slow 3-chunk file) is aborted when Tab B (fast 1-chunk file) opens
  let activeViewerState: { path: string; text: string } | null = null;
  let releaseTabAChunk2!: () => void;
  const tabAChunk2Gate = new Promise<void>((resolve) => {
    releaseTabAChunk2 = resolve;
  });

  const tabACtrl = new AbortController();
  let tabAChunks = 0;
  let tabAProgressAfterAbort = 0;

  const tabAPromise = loadFileFull(
    async ({ offset }) => {
      tabAChunks += 1;
      if (tabAChunks === 1) {
        return {
          path: "slow-design-preview-v5.html",
          size: 3 * ONE_MIB,
          mtime: 1,
          binary: false,
          kind: "text",
          truncated: true,
          offset,
          bytes: ONE_MIB,
          text: "STALE_A_1",
        };
      }
      await tabAChunk2Gate;
      return {
        path: "slow-design-preview-v5.html",
        size: 3 * ONE_MIB,
        mtime: 1,
        binary: false,
        kind: "text",
        truncated: false,
        offset,
        bytes: 2 * ONE_MIB,
        text: "STALE_A_2",
      };
    },
    {
      signal: tabACtrl.signal,
      onProgress: () => {
        if (tabACtrl.signal.aborted) tabAProgressAfterAbort += 1;
      },
    },
  )
    .then((res) => {
      activeViewerState = { path: res.slice.path, text: res.text };
    })
    .catch((err: unknown) => {
      if (!isAbortError(err)) throw err;
    });

  // Yield until Tab A is waiting on chunk 2
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(tabAChunks, 2, "Tab A should have started chunk 2 before tab switch");

  // User switches to Tab B -> abort Tab A, load Tab B, then let Tab A's in-flight RPC settle
  tabACtrl.abort();
  const tabBRes = await loadFileFull(makeUtf8SliceReader("notes.md", "# Fresh Tab B\n"));
  activeViewerState = { path: tabBRes.slice.path, text: tabBRes.text };

  releaseTabAChunk2();
  await tabAPromise;

  assert.deepEqual(activeViewerState, {
    path: "notes.md",
    text: "# Fresh Tab B\n",
  });
  assert.equal(tabAProgressAfterAbort, 0, "no onProgress callback may fire after abort");
});

// ---------------------------------------------------------------------------
// 7. First-chunk error vs mid-load error preservation
// ---------------------------------------------------------------------------

test("loadFileFull rejects on chunk-1 errors and preserves loaded prefix with partialError on mid-load failures", async () => {
  const { loadFileFull } = await loadModule();

  // Chunk 1 error must reject
  await assert.rejects(
    () =>
      loadFileFull(async () => {
        throw new Error("forbidden: private file");
      }),
    /forbidden: private file/,
  );

  // Mid-load failure on chunk 3 preserves chunks 1 & 2 cleanly
  let call = 0;
  const res = await loadFileFull(async ({ offset }) => {
    call += 1;
    if (call === 1) {
      return {
        path: "report-large.md",
        size: 4 * ONE_MIB,
        mtime: 1,
        binary: false,
        kind: "text",
        truncated: true,
        offset,
        bytes: ONE_MIB,
        text: "PART_1|",
      };
    }
    if (call === 2) {
      return {
        path: "report-large.md",
        size: 4 * ONE_MIB,
        mtime: 1,
        binary: false,
        kind: "text",
        truncated: true,
        offset,
        bytes: ONE_MIB,
        text: "PART_2|",
      };
    }
    throw new Error("relay timeout on chunk 3");
  });

  assert.equal(res.complete, false);
  assert.equal(res.cappedBySafetyCeiling, false);
  assert.equal(res.stalled, false);
  assert.equal(res.chunksLoaded, 2);
  assert.equal(res.loadedBytes, 2 * ONE_MIB);
  assert.equal(res.text, "PART_1|PART_2|");
  assert.equal(res.slice.truncated, true);
  assert.equal(res.slice.bytes, 2 * ONE_MIB);
  assert.ok(res.partialError instanceof Error);
  assert.match(res.partialError.message, /relay timeout on chunk 3/);
});

// ---------------------------------------------------------------------------
// 8. Binary pass-through & > 32 MiB true huge-file safety ceiling
// ---------------------------------------------------------------------------

test("loadFileFull passes binary slices through in 1 call and enforces the 32 MiB huge-file safety ceiling cleanly", async () => {
  const { loadFileFull, FILE_FULL_LOAD_MAX_BYTES } = await loadModule();
  assert.equal(FILE_FULL_LOAD_MAX_BYTES, THIRTY_TWO_MIB);

  // Binary file returns immediately in 1 call (never enters text loop)
  let binCalls = 0;
  const binRes = await loadFileFull(async () => {
    binCalls += 1;
    return {
      path: "deck.pdf",
      size: 10 * ONE_MIB,
      mtime: 1,
      binary: true,
      kind: "pdf",
      truncated: true,
      offset: 0,
      bytes: 0,
      mime: "application/pdf",
    };
  });
  assert.equal(binCalls, 1);
  assert.equal(binRes.slice.binary, true);
  assert.equal(binRes.text, "");
  assert.equal(binRes.cappedBySafetyCeiling, false);

  // Huge text file (36 MiB > 32 MiB default ceiling) stops cleanly at <= 32 MiB
  const hugeSize = 36 * ONE_MIB;
  const maxBytesRequested: number[] = [];
  const hugeRes = await loadFileFull(async ({ offset, maxBytes }) => {
    maxBytesRequested.push(maxBytes);
    const bytes = Math.min(maxBytes, hugeSize - offset);
    return {
      path: "huge-dump.log",
      size: hugeSize,
      mtime: 1,
      binary: false,
      kind: "text",
      truncated: offset + bytes < hugeSize,
      offset,
      bytes,
      // Lightweight text representation while keeping exact wire byte accounting
      text: "L",
    };
  });
  assert.equal(hugeRes.complete, false);
  assert.equal(hugeRes.cappedBySafetyCeiling, true);
  assert.equal(hugeRes.stalled, false);
  assert.equal(hugeRes.loadedBytes, THIRTY_TWO_MIB);
  assert.equal(hugeRes.slice.truncated, true);
  assert.equal(hugeRes.chunksLoaded, 32);

  // Non-multiple safety ceiling clamps the final chunk request so loadedBytes never exceeds maxTotalBytes
  const cappedRequests: number[] = [];
  const customCeiling = 2_500_000;
  const customRes = await loadFileFull(
    async ({ offset, maxBytes }) => {
      cappedRequests.push(maxBytes);
      const bytes = Math.min(maxBytes, 5_000_000 - offset);
      return {
        path: "custom-cap.txt",
        size: 5_000_000,
        mtime: 1,
        binary: false,
        kind: "text",
        truncated: offset + bytes < 5_000_000,
        offset,
        bytes,
        text: "C",
      };
    },
    { chunkBytes: ONE_MIB, maxTotalBytes: customCeiling },
  );
  assert.equal(customRes.cappedBySafetyCeiling, true);
  assert.equal(customRes.loadedBytes, customCeiling);
  assert.deepEqual(cappedRequests, [ONE_MIB, ONE_MIB, customCeiling - 2 * ONE_MIB]);

  // File whose size is EXACTLY equal to maxTotalBytes completes cleanly without ceiling warning
  const exactCapRes = await loadFileFull(
    makeUtf8SliceReader("exact-cap.txt", "Z".repeat(2 * ONE_MIB)),
    { chunkBytes: ONE_MIB, maxTotalBytes: 2 * ONE_MIB },
  );
  assert.equal(exactCapRes.complete, true);
  assert.equal(exactCapRes.cappedBySafetyCeiling, false);
  assert.equal(exactCapRes.slice.truncated, false);
});

// ---------------------------------------------------------------------------
// 9. Presentation & render-perf guards + zero `继续加载` click-loop contract
// ---------------------------------------------------------------------------

test("HTML srcDoc guard, truncation-notice suppression under activeHtmlUrl, and large-file render-perf policies hold across all states", async () => {
  const {
    FILE_SOURCE_RICH_MAX_CHARS,
    FILE_SOURCE_RICH_MAX_LINES,
    resolveHtmlSrcDoc,
    shouldComputeSourceView,
    shouldShowTextTruncationNotice,
    shouldUseRichCodeLines,
  } = await loadModule();

  assert.equal(FILE_SOURCE_RICH_MAX_LINES, 5000);
  assert.equal(FILE_SOURCE_RICH_MAX_CHARS, 300_000);

  // resolveHtmlSrcDoc: never feed incomplete/truncated HTML into srcDoc
  assert.equal(
    resolveHtmlSrcDoc({ bundledHtml: "<html>bundled</html>", text: "partial", textComplete: false }),
    "<html>bundled</html>",
  );
  assert.equal(
    resolveHtmlSrcDoc({ bundledHtml: null, text: "<html>partial", textComplete: false }),
    null,
  );
  assert.equal(
    resolveHtmlSrcDoc({ bundledHtml: null, text: "", textComplete: true }),
    null,
  );
  assert.equal(
    resolveHtmlSrcDoc({ bundledHtml: null, text: "<html>full</html>", textComplete: true }),
    "<html>full</html>",
  );

  // shouldShowTextTruncationNotice: NEVER over binary or live activeHtmlUrl HTML preview
  assert.equal(
    shouldShowTextTruncationNotice({
      isBinary: true,
      isHtmlPreviewWithUrl: false,
      cappedBySafetyCeiling: true,
    }),
    false,
  );
  assert.equal(
    shouldShowTextTruncationNotice({
      isBinary: false,
      isHtmlPreviewWithUrl: true,
      cappedBySafetyCeiling: true,
      stalled: true,
      partialError: true,
    }),
    false,
  );
  assert.equal(
    shouldShowTextTruncationNotice({
      isBinary: false,
      isHtmlPreviewWithUrl: false,
      cappedBySafetyCeiling: false,
      stalled: false,
      partialError: false,
    }),
    false,
  );
  assert.equal(
    shouldShowTextTruncationNotice({
      isBinary: false,
      isHtmlPreviewWithUrl: false,
      cappedBySafetyCeiling: true,
    }),
    true,
  );
  assert.equal(
    shouldShowTextTruncationNotice({
      isBinary: false,
      isHtmlPreviewWithUrl: false,
      cappedBySafetyCeiling: false,
      partialError: true,
    }),
    true,
  );

  // shouldUseRichCodeLines: requires BOTH <= 5000 lines AND <= 300,000 chars
  assert.equal(shouldUseRichCodeLines({ lineCount: 5000, textLength: 300_000 }), true);
  assert.equal(shouldUseRichCodeLines({ lineCount: 5001, textLength: 50_000 }), false);
  assert.equal(shouldUseRichCodeLines({ lineCount: 1, textLength: 3_511_296 }), false);
  assert.equal(shouldUseRichCodeLines({ lineCount: 2500, textLength: 300_001 }), false);

  // shouldComputeSourceView: skip eager source splitting/tokenization in preview mode
  assert.equal(
    shouldComputeSourceView({
      preview: true,
      isHtml: true,
      isMd: false,
      isSvg: false,
      isTextTable: false,
      isRichDocPreview: false,
    }),
    false,
  );
  assert.equal(
    shouldComputeSourceView({
      preview: false,
      isHtml: true,
      isMd: false,
      isSvg: false,
      isTextTable: false,
      isRichDocPreview: false,
    }),
    true,
  );
  assert.equal(
    shouldComputeSourceView({
      preview: true,
      isHtml: false,
      isMd: false,
      isSvg: false,
      isTextTable: false,
      isRichDocPreview: false,
    }),
    true,
  );

  // Ensure WorkbenchView FileViewer has zero manual click-by-click `继续加载` loop
  const wbSrc = readFileSync(WORKBENCH_PATH, "utf8");
  const fvStart = wbSrc.indexOf("export function FileViewer(");
  const fvEnd = wbSrc.indexOf("// Web pane", fvStart);
  const fvSrc = wbSrc.slice(fvStart, fvEnd);
  assert.equal(fvSrc.includes("继续加载"), false, "FileViewer must not render manual '继续加载' pagination");
});
