import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@xterm/xterm") {
      return { url: "herdr-test-stub:xterm", shortCircuit: true };
    }
    if (specifier.startsWith("@xterm/addon-")) {
      return { url: "herdr-test-stub:xterm-addon", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-test-stub:tauri", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "herdr-test-stub:xterm") {
      return { format: "module", shortCircuit: true, source: "export class Terminal {}" };
    }
    if (url === "herdr-test-stub:xterm-addon") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export class FitAddon {}\nexport class WebglAddon {}\nexport class Unicode11Addon {}\nexport class ImageAddon {}",
      };
    }
    if (url === "herdr-test-stub:tauri") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const invoke = async () => null;\nexport const listen = async () => () => {};\nexport const emit = async () => {};\nexport default {};",
      };
    }
    if (/\.(css|svg|webp|png|jpg|gif|woff2?)$/.test(url)) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      fileName: url,
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const {
  RichMarkdown,
  clearMarkdownParseCacheForTest,
  getMarkdownParseCacheStatsForTest,
  trimMarkdownParseCache,
} = await import("../src/lib/markdown.tsx");
const { pushFocusRestore, restoreSavedFocus } = await import("../src/lib/paneFind.ts");
const {
  MAX_HOT_MOUNTED_AGENT_TABS,
  SOFT_MEMORY_PRESSURE_HOT_TOTAL_PANES,
  selectHotMountedTabIds,
} = await import("../src/shell/ShellWork.tsx");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

function readDesktop(relPath: string): string {
  return readFileSync(resolve(DESKTOP_ROOT, relPath), "utf8");
}

test("1. selectHotMountedTabIds skips oversized split tabs instead of breaking and evicting all remaining warm tabs", () => {
  // Real-world regression: switching from a 6-pane split tab to a 1-pane tab under soft memory
  // pressure (paneCap = 6) previously hit `1 + 6 > 6 -> break;`, immediately dropping EVERY other
  // warm background tab (mountedTabs collapsed to 1) instead of keeping smaller 1-pane tabs warm.
  const paneCountByTab = new Map<string, number>([
    ["active-1p", 1],
    ["heavy-6p", 6],
    ["warm-1p-a", 1],
    ["warm-1p-b", 1],
    ["warm-2p-c", 2],
  ]);

  const mounted = selectHotMountedTabIds({
    activeId: "active-1p",
    bootHydrated: true,
    keptAgentIds: ["active-1p", "heavy-6p", "warm-1p-a", "warm-1p-b", "warm-2p-c"],
    keptNonAgentIds: [],
    maxHotAgentTabs: 4,
    paneCountByTab,
    maxHotTotalPanes: SOFT_MEMORY_PRESSURE_HOT_TOTAL_PANES, // 6
  });

  assert.equal(mounted.has("active-1p"), true);
  assert.equal(mounted.has("heavy-6p"), false, "6-pane tab exceeds remaining budget 5");
  assert.equal(mounted.has("warm-1p-a"), true, "must continue past oversized tab to keep warm-1p-a hot");
  assert.equal(mounted.has("warm-1p-b"), true, "must continue past oversized tab to keep warm-1p-b hot");
  assert.equal(mounted.has("warm-2p-c"), true, "must keep warm-2p-c hot (total panes 1+1+1+2 = 5 <= 6)");

  let totalPanes = 0;
  for (const id of mounted) totalPanes += paneCountByTab.get(id) ?? 1;
  assert.ok(totalPanes <= SOFT_MEMORY_PRESSURE_HOT_TOTAL_PANES);
  assert.ok(mounted.size <= MAX_HOT_MOUNTED_AGENT_TABS);
});

test("2. RichMarkdown caches large (>120KB) documents across repeated renders and releases on trimMarkdownParseCache(0)", () => {
  clearMarkdownParseCacheForTest();
  // ~150 KB markdown document (exceeds 120,000-char standard LRU cap).
  const para = "这是一个包含 `code_token_123` 与 **加粗内容** 的长段落，用于验证大文件渲染不会重复同步解析。\n\n";
  const hugeMd = `# 大型报告\n\n${para.repeat(2600)}`;
  assert.ok(hugeMd.length > 130_000, `expected >130KB markdown, got ${hugeMd.length}`);

  const html1 = renderToStaticMarkup(React.createElement(RichMarkdown, { text: hugeMd, variant: "document" }));
  const afterFirst = getMarkdownParseCacheStatsForTest();
  const html2 = renderToStaticMarkup(React.createElement(RichMarkdown, { text: hugeMd, variant: "document" }));
  const afterSecond = getMarkdownParseCacheStatsForTest();

  assert.equal(html1, html2);
  assert.equal(
    afterSecond.misses,
    afterFirst.misses,
    "re-rendering the same large >120KB document must hit single-slot large-doc memo with zero re-parse",
  );
  assert.equal(afterSecond.hits, afterFirst.hits + 1);

  trimMarkdownParseCache(0);
  renderToStaticMarkup(React.createElement(RichMarkdown, { text: hugeMd, variant: "document" }));
  const afterTrim = getMarkdownParseCacheStatsForTest();
  assert.equal(afterTrim.misses, afterSecond.misses + 1, "trimMarkdownParseCache(0) must release large-doc memo");
  clearMarkdownParseCacheForTest();
});

test("3. pushFocusRestore / restoreSavedFocus skips elements trapped inside inert or hidden background tabs", () => {
  const focusCalls: string[] = [];
  const makeFakeEl = (id: string, opts: { connected?: boolean; inert?: boolean } = {}) =>
    ({
      isConnected: opts.connected ?? true,
      closest: (selector: string) =>
        opts.inert && (selector.includes("inert") || selector.includes("is-hidden")) ? {} : null,
      focus: () => {
        focusCalls.push(id);
      },
    }) as unknown as Element;

  const liveFallback = makeFakeEl("live-composer", { connected: true, inert: false });
  const inertTabInput = makeFakeEl("hidden-tab-input", { connected: true, inert: true });

  pushFocusRestore(liveFallback);
  pushFocusRestore(inertTabInput);

  const restored = restoreSavedFocus();
  assert.equal(restored, true);
  assert.deepEqual(
    focusCalls,
    ["live-composer"],
    "restoreSavedFocus must skip inert/hidden background tab elements instead of silently dropping focus",
  );
});

test("4. PocketMediaPlayer re-binds media event listeners and releases prior decoder across resolvedSrc/reloadNonce swaps", () => {
  const src = readDesktop("src/components/PocketMediaPlayer.tsx");
  // Regression for B-MEDIA-PLAYER: `<video key={`${resolvedSrc}#${reloadNonce}`}>` remounts a brand-new
  // DOM element when `pocket-local://` upgrades to loopback `http://127.0.0.1:<port>/m/...` or retries.
  // Both the release effect and the event-listener effect MUST depend on `resolvedSrc` and `reloadNonce`.
  const releaseBlockMatch = src.match(
    /\/\/ Release hardware video decoder[\s\S]*?releaseMediaElement\(v\)[\s\S]*?\},\s*\[([^\]]*)\]\);/,
  );
  assert.ok(releaseBlockMatch, "must keep hardware decoder release effect");
  assert.match(releaseBlockMatch[1]!, /resolvedSrc/, "release effect must run cleanup when resolvedSrc remounts <video>");
  assert.match(releaseBlockMatch[1]!, /reloadNonce/, "release effect must run cleanup when reloadNonce remounts <video>");

  const listenerBlockMatch = src.match(
    /v\.addEventListener\("loadedmetadata",\s*onLoadedMeta\)[\s\S]*?\},\s*\[([^\]]*)\]\);/,
  );
  assert.ok(listenerBlockMatch, "must keep media event listener binding effect");
  assert.match(
    listenerBlockMatch[1]!,
    /resolvedSrc/,
    "media event listener effect must re-bind after loopback resolvedSrc remounts <video>",
  );
  assert.match(
    listenerBlockMatch[1]!,
    /reloadNonce/,
    "media event listener effect must re-bind after retry reloadNonce remounts <video>",
  );
});

test("5. WorkbenchView FileViewer builds blobUrl from chunked rawBinaryBytes for images/videos/audio, avoids retry wipe, uses concurrent chunk fetch, and avoids duplicate JSON.parse", () => {
  const src = readDesktop("src/views/WorkbenchView.tsx");

  // 5a: blobUrl must work for chunked rawBinaryBytes across image/video/audio/pdf, not only isPdfExt.
  assert.doesNotMatch(
    src,
    /const blobUrl = useMemo\(\(\) => \{\s*if \(rawBinaryBytes && isPdfExt\)/,
    "blobUrl must support chunked rawBinaryBytes for image/video/audio as well as PDF",
  );
  assert.match(
    src,
    /resolveMediaBlobUrlFromBytes|rawBinaryBytes && \(isPdfExt \|\| isImageExt \|\| isAudioExt \|\| isVideoExt\)/,
    "blobUrl must construct Object URL from chunked rawBinaryBytes for all direct media types",
  );

  // 5b: Remote binary chunk fetch must use concurrent chunk fetcher, not a serial while-loop await.
  assert.match(src, /fetchFileChunksConcurrent/, "WorkbenchView must use concurrent resilient chunk downloader");
  assert.doesNotMatch(
    src,
    /while \(!eof && chunkOff < res\.size\)[\s\S]{0,220}await rpcCall\([^)]*"files\.readChunk"/,
    "WorkbenchView must not download remote binary chunks serially one-by-one",
  );

  // 5c: Main file-load useEffect must not put `fetchedBytes` directly in its dependency array (causes retryRev>0 data wipe).
  const loadEffectIdx = src.indexOf("const sameLoadedFile =");
  assert.ok(loadEffectIdx > 0);
  const loadEffectTail = src.slice(loadEffectIdx, loadEffectIdx + 3600);
  const depsMatch = loadEffectTail.match(/\}\s*,\s*\[([^\]]*tab\.path[^\]]*)\]\);/);
  assert.ok(depsMatch, "expected file-load useEffect dependency array");
  assert.doesNotMatch(
    depsMatch[1]!,
    /\bfetchedBytes\b/,
    "file-load useEffect must track fetchedBytes via ref instead of deps so chunk completion never wipes data on retry",
  );

  // 5d: JSON parsing must not double-parse multi-MB JSON files unconditionally.
  assert.match(
    src,
    /JSON_PRETTY_MAX_CHARS|parseJsonPreviewSafely/,
    "WorkbenchView must bound and deduplicate JSON pretty/table parsing on large files",
  );

  // 5e: fetchCachedMarkdownAsset & progressiveImageSrc must scope relative thumbnail cache keys by workspace cwd.
  assert.match(
    src,
    /fetchCachedMarkdownAsset[\s\S]{0,600}buildScopedThumbnailCachePath[\s\S]{0,600}loadCachedChatThumbnail/,
    "fetchCachedMarkdownAsset must scope relative paths by cwd before hitting thumbnail queue",
  );
  assert.match(
    src,
    /const scopedTargetPath = buildScopedThumbnailCachePath\(targetPath,\s*agentCwd\);[\s\S]{0,900}path:\s*scopedTargetPath/,
    "progressiveImageSrc must read and write mediaReadQueue using the same cwd-scoped targetPath key",
  );
});

test("6. ChatInlineImageThumb uses local thumbnail URL and never blacklists images on transient errors", () => {
  const src = readDesktop("src/components/ChatTimeline.tsx");
  assert.match(
    src,
    /localFileStreamUrl\(target,\s*cwd,\s*\{\s*thumbMaxPx:\s*DESKTOP_THUMB_DEFAULT_MAX_PX\s*\}\)/,
    "local chat inline thumbnails must request downscaled ?thumb= stream instead of decoding multi-MB full-res bitmaps",
  );
  assert.match(
    src,
    /classifyThumbnailLoadFailure/,
    "ChatInlineImageThumb must distinguish permanent not_found/forbidden errors from transient timeouts/disconnects",
  );
});

test("7. VirtualizedCodeViewer virtualizes soft-wrap mode and supports O(1) logical Cmd+A / non-blocking Cmd+C", () => {
  const src = readDesktop("src/components/VirtualizedCodeViewer.tsx");
  assert.match(
    src,
    /computeSoftWrapVirtualWindow/,
    "soft-wrap mode must window visible lines instead of mounting 50,000+ DOM rows simultaneously",
  );
  assert.match(
    src,
    /resolveCodeViewerCopyPlan/,
    "read-only VirtualizedCodeViewer must handle logical Cmd+A and non-blocking plain-text copy without DOM TextIterator freeze",
  );
});

test("8. PocketDataGrid coalesces scroll updates via rAF and defers filtering via useDeferredValue", () => {
  const src = readDesktop("src/components/FilePreviewRenderers.tsx");
  assert.match(src, /useDeferredValue/, "PocketDataGrid must defer large-table search filtering");
  assert.doesNotMatch(
    src,
    /onScroll=\{\(e\) => setScrollTop\(e\.currentTarget\.scrollTop\)\}/,
    "PocketDataGrid must coalesce scrollTop updates with requestAnimationFrame instead of synchronous setState per event",
  );
});

test("9. AgentsView & TerminalSurface guard split-pane auto-focus with canAutoFocusDomTarget (zero focus theft)", () => {
  const agentsSrc = readDesktop("src/views/AgentsView.tsx");
  const termSrc = readDesktop("src/components/TerminalSurface.tsx");
  assert.match(
    agentsSrc,
    /canAutoFocusDomTarget/,
    "AgentsView split-pane focus effect must guard against stealing focus from inputs, popovers, overlays, or text selections",
  );
  assert.match(
    termSrc,
    /canAutoFocusDomTarget/,
    "TerminalSurface split-pane focus effect must guard against stealing focus from inputs, popovers, overlays, or text selections",
  );
});

test("10. TaskBoardView isolates agent selector from raw liveStore.agents heartbeat churn", () => {
  const src = readDesktop("src/views/TaskBoardView.tsx");
  assert.doesNotMatch(
    src,
    /const agentsMap = liveStore\.use\(\(s\) => s\.agents\);/,
    "TaskBoardView must not subscribe to raw liveStore.agents map and re-render on every unrelated agent heartbeat",
  );
});

test("11. fetchFileChunksConcurrent: 8 MiB chaotic fault-injection stress (4x concurrency, 403 downgrade, retry backoff, zero holes, mtime guard & abort)", async () => {
  const { fetchFileChunksConcurrent } = await import("../src/lib/chunkedMediaFetch.ts");

  const totalSize = 8 * 1024 * 1024;
  const source = Buffer.allocUnsafe(totalSize);
  for (let i = 0; i < totalSize; i += 4) {
    source.writeUInt32LE(((i + 7) * 2654435761) >>> 0, i);
  }

  let calls = 0;
  let injected403 = false;
  let injectedTimeout = false;
  let injectedPartial = false;
  let lastProgress = 0;

  const res = await fetchFileChunksConcurrent({
    totalSize,
    concurrency: 4,
    initialChunkBytes: 1024 * 1024,
    maxRetriesPerChunk: 5,
    baseRetryDelayMs: 1,
    sleep: async () => {},
    onProgress: (loaded, total) => {
      assert.ok(loaded >= lastProgress, `progress must be monotonic (${loaded} < ${lastProgress})`);
      assert.equal(total, totalSize);
      lastProgress = loaded;
    },
    readChunk: async (offset, length) => {
      calls += 1;
      // Inject deterministic async jitter so multiple workers overlap in-flight and finish out-of-order.
      await new Promise((r) => setTimeout(r, (calls % 3) + 1));

      // Inject 403 on first 1 MiB chunk at offset 1 MiB -> must downgrade chunk size (1 MiB -> 256 KiB).
      if (offset === 1024 * 1024 && length === 1024 * 1024 && !injected403) {
        injected403 = true;
        throw Object.assign(new Error("HTTP 403 chunk too large"), { status: 403 });
      }
      // Inject transient timeout on offset 3 MiB -> must retry cleanly.
      if (offset === 3 * 1024 * 1024 && !injectedTimeout) {
        injectedTimeout = true;
        throw Object.assign(new Error("Request timeout"), { code: "timeout" });
      }
      // Inject partial short read on offset 5 MiB -> must enqueue exact remainder without hole.
      let actualLen = Math.min(length, totalSize - offset);
      if (offset === 5 * 1024 * 1024 && actualLen > 128 * 1024 && !injectedPartial) {
        injectedPartial = true;
        actualLen = 128 * 1024;
      }

      const slice = source.subarray(offset, offset + actualLen);
      return {
        offset,
        bytes: actualLen,
        size: totalSize,
        mtime: 1_735_000_000_000,
        mime: "image/png",
        base64: slice.toString("base64"),
        eof: offset + actualLen >= totalSize,
      };
    },
  });

  assert.ok(res.peakInFlight >= 2, `expected concurrent workers (peakInFlight >= 2), got ${res.peakInFlight}`);
  assert.ok(res.chunkDowngrades >= 1, "403 oversized chunk must trigger adaptive chunk-size downgrade");
  assert.ok(res.retries >= 2, "injected 403 + timeout faults must be retried");
  assert.equal(lastProgress, totalSize);
  assert.equal(res.bytes.byteLength, totalSize);
  assert.equal(Buffer.compare(Buffer.from(res.bytes), source), 0, "reassembled 8 MiB buffer must match byte-for-byte");

  // Mid-transfer mtime mutation must abort with conflict error instead of silently returning corrupt media.
  await assert.rejects(
    () =>
      fetchFileChunksConcurrent({
        totalSize: 512 * 1024,
        initialChunkBytes: 256 * 1024,
        concurrency: 2,
        readChunk: async (offset, length) => ({
          offset,
          bytes: length,
          size: 512 * 1024,
          mtime: offset === 0 ? 1000 : 2000,
          base64: Buffer.alloc(length, 1).toString("base64"),
          eof: offset + length >= 512 * 1024,
        }),
      }),
    (err: unknown) => (err as { code?: string })?.code === "conflict",
  );

  // AbortSignal cancellation must stop workers promptly.
  const ctrl = new AbortController();
  ctrl.abort(new DOMException("Cancelled", "AbortError"));
  await assert.rejects(
    () =>
      fetchFileChunksConcurrent({
        totalSize: 512 * 1024,
        signal: ctrl.signal,
        readChunk: async () => {
          throw new Error("should not execute after abort");
        },
      }),
    (err: unknown) => (err as { name?: string })?.name === "AbortError",
  );
});

test("12. resolveMediaBlobUrlFromBytes handles chunked image/video/audio/pdf & classifyThumbnailLoadFailure separates transient vs permanent", async () => {
  const { classifyThumbnailLoadFailure, resolveMediaBlobUrlFromBytes } = await import(
    "../src/lib/chunkedMediaFetch.ts"
  );

  const createdBlobs: Blob[] = [];
  const fakeCreate = (b: Blob) => {
    createdBlobs.push(b);
    return `blob:mock/${createdBlobs.length}`;
  };
  const bytes = new Uint8Array([1, 2, 3, 4]);

  const cases = [
    { path: "photo.png", isImageExt: true, wantMime: "image/png" },
    { path: "clip.mp4", isVideoExt: true, wantMime: "video/mp4" },
    { path: "voice.mp3", isAudioExt: true, wantMime: "audio/mpeg" },
    { path: "doc.pdf", isPdfExt: true, wantMime: "application/pdf" },
  ] as const;

  for (const c of cases) {
    createdBlobs.length = 0;
    const url = resolveMediaBlobUrlFromBytes({
      rawBinaryBytes: bytes,
      path: c.path,
      mime: undefined, // intentionally missing to verify path inference fallback
      isPdfExt: Boolean("isPdfExt" in c && c.isPdfExt),
      isImageExt: Boolean("isImageExt" in c && c.isImageExt),
      isAudioExt: Boolean("isAudioExt" in c && c.isAudioExt),
      isVideoExt: Boolean("isVideoExt" in c && c.isVideoExt),
      skipDirectStream: false,
      createObjectURL: fakeCreate,
    });
    assert.ok(url && url.startsWith("blob:mock/"), `expected blob url for ${c.path}`);
    assert.equal(createdBlobs[0]?.type, c.wantMime);
  }

  // Transient failures must NEVER permanently blacklist chat images.
  assert.equal(classifyThumbnailLoadFailure({ code: "timeout", message: "Request timed out" }), "transient");
  assert.equal(classifyThumbnailLoadFailure({ code: "offline", message: "host offline" }), "transient");
  assert.equal(classifyThumbnailLoadFailure({ code: "internal", message: "busy" }), "transient");
  assert.equal(classifyThumbnailLoadFailure(new Error("network reset")), "transient");
  assert.equal(classifyThumbnailLoadFailure(null), "transient");

  // Permanent failures cleanly mark missing.
  assert.equal(classifyThumbnailLoadFailure({ code: "not_found" }), "permanent");
  assert.equal(classifyThumbnailLoadFailure({ code: "forbidden" }), "permanent");
  assert.equal(classifyThumbnailLoadFailure({ status: 404 }), "permanent");
  assert.equal(classifyThumbnailLoadFailure({ message: "ENOENT: no such file" }), "permanent");
});

test("13. 100,000-line soft-wrap virtualization window & O(1) logical copy stress stay within strict bounds", async () => {
  const {
    MAX_SOFT_WRAP_WINDOW_LINES,
    computeSoftWrapVirtualWindow,
    resolveCodeViewerCopyPlan,
  } = await import("../src/lib/codeViewerModel.ts");

  const totalLines = 100_000;
  for (let i = 0; i < 200; i += 1) {
    const scrollTop = Math.floor((i / 199) * totalLines * 20);
    const anchorLine = i % 10 === 0 ? ((i * 7919) % totalLines) + 1 : null;
    const win = computeSoftWrapVirtualWindow({
      totalLines,
      scrollTop,
      viewportHeight: 800,
      estimatedLineHeight: 20,
      anchorLine,
    });
    const renderedCount = win.endIdx - win.startIdx;
    assert.ok(
      renderedCount > 0 && renderedCount <= MAX_SOFT_WRAP_WINDOW_LINES,
      `step ${i}: rendered ${renderedCount} rows exceeded cap ${MAX_SOFT_WRAP_WINDOW_LINES}`,
    );
    if (anchorLine !== null) {
      assert.ok(
        anchorLine - 1 >= win.startIdx && anchorLine - 1 < win.endIdx,
        `anchor line ${anchorLine} must lie inside rendered window [${win.startIdx}, ${win.endIdx})`,
      );
    }
  }

  // Oversized viewport + overscan exceeding maxWindowLines (e.g. 8000px tall viewport + 100-line
  // overscan = 600 unclamped rows) MUST strictly clamp to maxWindowLines (kills endIdx-startIdx>maxWindow mutant).
  for (const scrollTop of [0, 50_000 * 20, 99_950 * 20]) {
    const clampedWin = computeSoftWrapVirtualWindow({
      totalLines,
      scrollTop,
      viewportHeight: 8_000,
      estimatedLineHeight: 20,
      overscan: 100,
      maxWindowLines: 240,
    });
    assert.equal(
      clampedWin.endIdx - clampedWin.startIdx,
      240,
      `oversized viewport at scrollTop=${scrollTop} must strictly clamp rendered rows to 240`,
    );
  }
  const tightCapWin = computeSoftWrapVirtualWindow({
    totalLines: 10_000,
    scrollTop: 5_000 * 20,
    viewportHeight: 4_000,
    estimatedLineHeight: 20,
    overscan: 80,
    maxWindowLines: 80,
  });
  assert.equal(tightCapWin.endIdx - tightCapWin.startIdx, 80);

  // O(1) logical copy plan over 100,000 lines (~5.4 MB) completes rapidly without DOM traversal.
  const hugeLines = Array.from({ length: totalLines }, (_, idx) => `const line_${idx} = "payload_${idx.toString(16)}";`);
  const t0 = performance.now();
  const planAll = resolveCodeViewerCopyPlan({
    lines: hugeLines,
    allSelected: true,
    selection: { startLine: 1, endLine: totalLines },
    hasNativeDomSelection: false,
  });
  const elapsedMs = performance.now() - t0;
  assert.equal(planAll.kind, "logical-lines");
  assert.equal(planAll.lineCount, totalLines);
  assert.ok(planAll.text.startsWith('const line_0 = "payload_0";\n'));
  assert.ok(planAll.text.endsWith(`const line_${totalLines - 1} = "payload_${(totalLines - 1).toString(16)}";`));
  assert.ok(elapsedMs < 250, `logical 100k-line copy plan should be fast, took ${elapsedMs.toFixed(1)}ms`);

  // Native partial DOM text selection is respected when allSelected is false.
  const planNative = resolveCodeViewerCopyPlan({
    lines: hugeLines,
    allSelected: false,
    selection: { startLine: 10, endLine: 20 },
    hasNativeDomSelection: true,
  });
  assert.equal(planNative.kind, "native-dom");
});

test("14. shouldAutoFocusPaneTarget enforces strict structural focus-steal immunity with ZERO magic time windows (2,000-step adversarial & clock-skew stress)", async () => {
  const { shouldAutoFocusPaneTarget } = await import("../src/lib/focusGuard.ts");

  const paneA = { tagName: "DIV", isConnected: true };
  const paneB = { tagName: "DIV", isConnected: true };
  const makeNode = (opts: {
    tagName: string;
    pane?: object | null;
    inTransient?: boolean;
    inert?: boolean;
    role?: string;
    isContentEditable?: boolean;
  }) => ({
    tagName: opts.tagName,
    isConnected: true,
    isContentEditable: Boolean(opts.isContentEditable),
    getAttribute: (name: string) => (name === "role" ? (opts.role ?? null) : null),
    closest: (sel: string) => {
      if (opts.inert && (sel.includes("inert") || sel.includes("is-hidden"))) return {};
      if (opts.inTransient && (sel.includes("dialog") || sel.includes("pane-find-bar") || sel.includes("pk-popover"))) {
        return {};
      }
      if (sel === ".v3-pane") return opts.pane ?? null;
      return null;
    },
  });

  const composerB = makeNode({ tagName: "TEXTAREA", pane: paneB });
  const composerA = makeNode({ tagName: "TEXTAREA", pane: paneA });
  const findInputB = makeNode({ tagName: "INPUT", pane: paneB, inTransient: true });
  const samePaneBtnB = makeNode({ tagName: "BUTTON", pane: paneB });
  const sidebarSearch = makeNode({ tagName: "INPUT", pane: null });
  const bodyEl = makeNode({ tagName: "BODY", pane: null });

  const paneBDesc = {
    ...paneB,
    contains: (other: unknown) => other === composerB || other === findInputB || other === samePaneBtnB,
  };

  // Must ALLOW intentional switch from Pane A composer -> Pane B composer, or neutral body -> Pane B.
  assert.equal(
    shouldAutoFocusPaneTarget({
      target: composerB,
      targetPane: paneBDesc,
      activeElement: composerA,
      overlayCount: 0,
      hasNonCollapsedSelection: false,
      pointerButtonsDown: 0,
    }),
    true,
  );
  assert.equal(
    shouldAutoFocusPaneTarget({
      target: composerB,
      targetPane: paneBDesc,
      activeElement: bodyEl,
      overlayCount: 0,
      hasNonCollapsedSelection: false,
      pointerButtonsDown: 0,
    }),
    true,
  );

  // Must DENY every focus-steal scenario!
  assert.equal(
    shouldAutoFocusPaneTarget({
      target: composerB,
      targetPane: paneBDesc,
      activeElement: findInputB,
      overlayCount: 0,
      hasNonCollapsedSelection: false,
      pointerButtonsDown: 0,
    }),
    false,
    "must not steal focus from PaneFindBar input",
  );
  assert.equal(
    shouldAutoFocusPaneTarget({
      target: composerB,
      targetPane: paneBDesc,
      activeElement: samePaneBtnB,
      overlayCount: 0,
      hasNonCollapsedSelection: false,
      pointerButtonsDown: 0,
    }),
    false,
    "must not steal focus from interactive button clicked inside target pane",
  );
  assert.equal(
    shouldAutoFocusPaneTarget({
      target: composerB,
      targetPane: paneBDesc,
      activeElement: sidebarSearch,
      overlayCount: 0,
      hasNonCollapsedSelection: false,
      pointerButtonsDown: 0,
    }),
    false,
    "must not steal focus from sidebar/topbar/taskboard search input",
  );
  assert.equal(
    shouldAutoFocusPaneTarget({
      target: composerB,
      targetPane: paneBDesc,
      activeElement: bodyEl,
      overlayCount: 1,
      hasNonCollapsedSelection: false,
      pointerButtonsDown: 0,
    }),
    false,
    "must not steal focus while modal/lightbox overlay is open",
  );
  assert.equal(
    shouldAutoFocusPaneTarget({
      target: composerB,
      targetPane: paneBDesc,
      activeElement: bodyEl,
      overlayCount: 0,
      hasNonCollapsedSelection: true,
      pointerButtonsDown: 0,
    }),
    false,
    "must not steal focus and destroy active text selection",
  );
  assert.equal(
    shouldAutoFocusPaneTarget({
      target: composerB,
      targetPane: paneBDesc,
      activeElement: bodyEl,
      overlayCount: 0,
      hasNonCollapsedSelection: false,
      pointerButtonsDown: 1,
    }),
    false,
    "must not steal focus mid pointer-drag selection",
  );

  // 2,000-step adversarial clock-skew stress (±1 year Date.now jump proves ZERO hidden magic time windows).
  const realDateNow = Date.now;
  try {
    const offsets = [-365 * 86400_000, -86400_000, 0, 86400_000, 365 * 86400_000];
    for (let step = 0; step < 2_000; step += 1) {
      const skew = offsets[step % offsets.length]!;
      Date.now = () => realDateNow() + skew;
      const blocked = step % 2 === 0;
      const allowed = shouldAutoFocusPaneTarget({
        target: composerB,
        targetPane: paneBDesc,
        activeElement: blocked ? sidebarSearch : composerA,
        overlayCount: 0,
        hasNonCollapsedSelection: false,
        pointerButtonsDown: 0,
      });
      assert.equal(allowed, !blocked, `step ${step} (skew=${skew}) must be 100% invariant to clock skew`);
    }
  } finally {
    Date.now = realDateNow;
  }
});

test("15. selectTaskBoardOnlineAgentSig remains stable across 500 unrelated agent heartbeat updates and reacts to real status changes", async () => {
  const { selectTaskBoardOnlineAgentSig } = await import("../src/views/TaskBoardView.tsx");

  const makeState = (tick: number, statusOverride?: string) => ({
    devices: { dev1: { online: true }, dev2: { online: false } },
    agents: {
      dev1: [
        {
          key: "dev1/a1",
          localId: "a1",
          deviceId: "dev1",
          title: "Worker 1",
          status: statusOverride ?? "working",
          isShell: false,
          exitedToShell: false,
          // Simulated volatile heartbeat fields changing every tick:
          updatedAt: tick,
          summary: `step ${tick}`,
        },
        {
          key: "dev1/shell",
          localId: "shell",
          deviceId: "dev1",
          title: `zsh ${tick}`,
          status: "idle",
          isShell: true,
          exitedToShell: false,
        },
      ],
      dev2: [
        {
          key: "dev2/offline",
          localId: "off1",
          deviceId: "dev2",
          title: `Offline ${tick}`,
          status: "idle",
          isShell: false,
          exitedToShell: false,
        },
      ],
    },
  });

  const baseline = selectTaskBoardOnlineAgentSig(makeState(0) as never);
  for (let tick = 1; tick <= 500; tick += 1) {
    const next = selectTaskBoardOnlineAgentSig(makeState(tick) as never);
    assert.equal(next, baseline, `unrelated heartbeat tick ${tick} must NOT invalidate TaskBoardView selector`);
  }

  const changed = selectTaskBoardOnlineAgentSig(makeState(501, "idle") as never);
  assert.notEqual(changed, baseline, "actual online agent status change must update TaskBoardView selector");
});

test("16. Cross-workspace relative thumbnail cache isolation: identical ./cover.png across repoA vs repoB never collides on same deviceId", async () => {
  const { buildScopedThumbnailCachePath } = await import("../src/lib/chunkedMediaFetch.ts");
  const { createMediaReadQueue } = await import("../src/lib/mediaReadQueue.ts");

  const keyA = buildScopedThumbnailCachePath("./cover.png", "/workspace/repo-a/");
  const keyB = buildScopedThumbnailCachePath("./cover.png", "/workspace/repo-b");
  const absKey1 = buildScopedThumbnailCachePath("/shared/snap.png", "/workspace/repo-a");
  const absKey2 = buildScopedThumbnailCachePath("/shared/snap.png", "/workspace/repo-b");

  assert.notEqual(keyA, keyB, "same relative path under different cwds must produce distinct cache keys");
  assert.equal(absKey1, absKey2, "absolute paths stay canonical so chat thumbs and FileViewer share 0ms cache hits");

  const queue = createMediaReadQueue({
    decodeToUrl: (res) => (res.base64 ? `blob:${res.base64}` : null),
    revokeObjectUrl: () => {},
  });

  const urlA = await queue.load({
    deviceId: "dev-1",
    path: keyA,
    maxPx: 1024,
    fetcher: async () => ({ base64: "REPO_A_BYTES", mime: "image/png", thumbnail: true }),
  }).promise;
  const urlB = await queue.load({
    deviceId: "dev-1",
    path: keyB,
    maxPx: 1024,
    fetcher: async () => ({ base64: "REPO_B_BYTES", mime: "image/png", thumbnail: true }),
  }).promise;

  assert.equal(urlA, "blob:REPO_A_BYTES");
  assert.equal(urlB, "blob:REPO_B_BYTES");
  assert.equal(queue.getCachedUrl("dev-1", keyA, 1024), "blob:REPO_A_BYTES");
  assert.equal(queue.getCachedUrl("dev-1", keyB, 1024), "blob:REPO_B_BYTES");
});
