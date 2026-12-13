import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, test } from "node:test";
import ts from "typescript";
import {
  clearInlineVideoPosterCache,
  createInlineVideoSlotPool,
  getCachedInlineVideoPoster,
  getInlineVideoPosterCacheSize,
  INLINE_VIDEO_MAX_ACTIVE_DEFAULT,
  INLINE_VIDEO_MAX_ACTIVE_LINUX,
  INLINE_VIDEO_POSTER_CACHE_MAX,
  inlineVideoSlotPool,
  resolveInlineVideoMaxActive,
  resolveInlineVideoMountDecision,
  setCachedInlineVideoPoster,
} from "../src/lib/inlineVideoBudget.ts";
import {
  clearDesktopMediaQueueForTest,
  createMediaReadQueue,
  DESKTOP_THUMB_SOFT_PRESSURE_MAX,
  getDesktopMediaQueueStatsForTest,
  loadCachedChatThumbnail,
} from "../src/lib/mediaReadQueue.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: url,
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const {
  RichMarkdown,
  clearMarkdownParseCacheForTest,
  getMarkdownParseCacheStatsForTest,
  MARKDOWN_CACHE_SOFT_PRESSURE_MAX,
} = await import("../src/lib/markdown.tsx");
const { applyMemoryPressureCacheTrim, parseMemoryPressureLevel } = await import(
  "../src/lib/memoryPressureCleanup.ts"
);

describe("Issue #51: Linux WebKit2GTK inline video GStreamer pipeline budget & memory-pressure cache eviction", () => {
  test("resolveInlineVideoMaxActive caps Linux WebKit strictly lower than macOS/default", () => {
    assert.equal(
      resolveInlineVideoMaxActive("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)", "Linux x86_64"),
      INLINE_VIDEO_MAX_ACTIVE_LINUX,
    );
    assert.equal(
      resolveInlineVideoMaxActive("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", "MacIntel"),
      INLINE_VIDEO_MAX_ACTIVE_DEFAULT,
    );
    assert.ok(INLINE_VIDEO_MAX_ACTIVE_LINUX <= 4);
  });

  test("resolveInlineVideoMountDecision prevents off-screen eager local video mounts and pocket-local double loads", () => {
    // Off-screen local video in live browser runtime MUST NOT mount `<video>`
    assert.equal(
      resolveInlineVideoMountDecision({
        hasIntersectionObserver: true,
        isInViewport: false,
        isDocumentVisible: true,
        memoryPressureHard: false,
        hasLoopbackPending: false,
        slotGranted: true,
        statusGone: false,
        hasSrc: true,
      }),
      false,
    );

    // Visible local video waiting for Tauri loopback registration MUST wait before binding src (no double load)
    assert.equal(
      resolveInlineVideoMountDecision({
        hasIntersectionObserver: true,
        isInViewport: true,
        isDocumentVisible: true,
        memoryPressureHard: false,
        hasLoopbackPending: true,
        slotGranted: true,
        statusGone: false,
        hasSrc: true,
      }),
      false,
    );

    // Hidden document or hard memory pressure MUST tear down `<video>`
    assert.equal(
      resolveInlineVideoMountDecision({
        hasIntersectionObserver: true,
        isInViewport: true,
        isDocumentVisible: false,
        memoryPressureHard: false,
        hasLoopbackPending: false,
        slotGranted: true,
        statusGone: false,
        hasSrc: true,
      }),
      false,
    );
    assert.equal(
      resolveInlineVideoMountDecision({
        hasIntersectionObserver: true,
        isInViewport: true,
        isDocumentVisible: true,
        memoryPressureHard: true,
        hasLoopbackPending: false,
        slotGranted: true,
        statusGone: false,
        hasSrc: true,
      }),
      false,
    );

    // Visible, settled, unpressured, slot-granted card mounts cleanly
    assert.equal(
      resolveInlineVideoMountDecision({
        hasIntersectionObserver: true,
        isInViewport: true,
        isDocumentVisible: true,
        memoryPressureHard: false,
        hasLoopbackPending: false,
        slotGranted: true,
        statusGone: false,
        hasSrc: true,
      }),
      true,
    );

    // Node SSR (no IntersectionObserver) preserves immediate `<video>` render for SSR compatibility
    assert.equal(
      resolveInlineVideoMountDecision({
        hasIntersectionObserver: false,
        isInViewport: false,
        isDocumentVisible: true,
        memoryPressureHard: false,
        hasLoopbackPending: true,
        slotGranted: false,
        statusGone: false,
        hasSrc: true,
      }),
      true,
    );
  });

  test("InlineVideoSlotPool enforces strict O(1) active pipeline ceiling under 50-video burst & evictAll", () => {
    const pool = createInlineVideoSlotPool(INLINE_VIDEO_MAX_ACTIVE_LINUX);
    const evicted: string[] = [];

    for (let i = 0; i < 50; i += 1) {
      const id = `vid-${i}`;
      pool.acquire(id, () => evicted.push(id));
      assert.ok(pool.activeCount() <= INLINE_VIDEO_MAX_ACTIVE_LINUX);
    }
    assert.equal(pool.activeCount(), INLINE_VIDEO_MAX_ACTIVE_LINUX);
    assert.equal(evicted.length, 50 - INLINE_VIDEO_MAX_ACTIVE_LINUX);
    assert.equal(pool.has("vid-49"), true);
    assert.equal(pool.has("vid-0"), false);

    pool.evictAll();
    assert.equal(pool.activeCount(), 0);
    assert.equal(evicted.length, 50);
  });

  test("inlineVideoPosterCache stays bounded by LRU cap and clears completely", () => {
    clearInlineVideoPosterCache();
    for (let i = 0; i < INLINE_VIDEO_POSTER_CACHE_MAX + 10; i += 1) {
      setCachedInlineVideoPoster(`k-${i}`, `data:image/jpeg;base64,frame-${i}`);
    }
    assert.equal(getInlineVideoPosterCacheSize(), INLINE_VIDEO_POSTER_CACHE_MAX);
    assert.equal(getCachedInlineVideoPoster("k-0"), null);
    assert.equal(getCachedInlineVideoPoster(`k-${INLINE_VIDEO_POSTER_CACHE_MAX + 9}`), `data:image/jpeg;base64,frame-${INLINE_VIDEO_POSTER_CACHE_MAX + 9}`);
    clearInlineVideoPosterCache();
    assert.equal(getInlineVideoPosterCacheSize(), 0);
  });

  test("mediaReadQueue.trimCache revokes evicted blob URLs on soft pressure and clears on hard pressure", async () => {
    const revoked: string[] = [];
    let seq = 0;
    const q = createMediaReadQueue({
      cacheMax: 100,
      decodeToUrl: () => `blob:thumb-${++seq}`,
      revokeObjectUrl: (u) => revoked.push(u),
    });

    for (let i = 0; i < 70; i += 1) {
      const handle = q.load({
        deviceId: "host-a",
        path: `/tmp/img-${i}.png`,
        fetcher: async () => ({ base64: "AA==", mime: "image/png" }),
      });
      await handle.promise;
    }
    assert.equal(q.stats().cacheSize, 70);

    const softRemoved = q.trimCache(DESKTOP_THUMB_SOFT_PRESSURE_MAX);
    assert.equal(softRemoved, 70 - DESKTOP_THUMB_SOFT_PRESSURE_MAX);
    assert.equal(q.stats().cacheSize, DESKTOP_THUMB_SOFT_PRESSURE_MAX);
    assert.equal(revoked.length, 70 - DESKTOP_THUMB_SOFT_PRESSURE_MAX);

    const hardRemoved = q.trimCache(0);
    assert.equal(hardRemoved, DESKTOP_THUMB_SOFT_PRESSURE_MAX);
    assert.equal(q.stats().cacheSize, 0);
    assert.equal(revoked.length, 70);
  });

  test("applyMemoryPressureCacheTrim trims markdownParseCache, default mediaReadQueue, active video slots, and poster cache", async () => {
    clearMarkdownParseCacheForTest();
    clearDesktopMediaQueueForTest();
    clearInlineVideoPosterCache();
    inlineVideoSlotPool.evictAll();

    // Populate markdownParseCache past soft threshold
    for (let i = 0; i < MARKDOWN_CACHE_SOFT_PRESSURE_MAX + 25; i += 1) {
      renderToStaticMarkup(createElement(RichMarkdown, { text: `Paragraph #${i} with **bold** text` }));
    }
    assert.equal(getMarkdownParseCacheStatsForTest().size, MARKDOWN_CACHE_SOFT_PRESSURE_MAX + 25);

    // Populate poster cache + active inline video slot
    setCachedInlineVideoPoster("p1", "data:image/jpeg;base64,abc");
    let slotEvicted = false;
    inlineVideoSlotPool.acquire("live-vid-1", () => {
      slotEvicted = true;
    });

    assert.equal(parseMemoryPressureLevel({ level: "soft" }), "soft");
    assert.equal(parseMemoryPressureLevel({ level: "hard" }), "hard");
    assert.equal(parseMemoryPressureLevel(null), "soft");

    // Soft pressure trims markdownParseCache down to cap without killing active video slot
    const softRes = applyMemoryPressureCacheTrim("soft");
    assert.equal(softRes.evictedMarkdownEntries, 25);
    assert.equal(getMarkdownParseCacheStatsForTest().size, MARKDOWN_CACHE_SOFT_PRESSURE_MAX);
    assert.equal(slotEvicted, false);

    // Hard pressure clears markdownParseCache, mediaReadQueue, active video slots, and poster cache
    await loadCachedChatThumbnail({
      deviceId: "h1",
      path: "/tmp/a.png",
      fetcher: async () => ({ base64: "AA==", mime: "image/png" }),
    }).promise;
    const hardRes = applyMemoryPressureCacheTrim("hard");
    assert.equal(hardRes.evictedMarkdownEntries, MARKDOWN_CACHE_SOFT_PRESSURE_MAX);
    assert.equal(getMarkdownParseCacheStatsForTest().size, 0);
    assert.equal(getDesktopMediaQueueStatsForTest().cacheSize, 0);
    assert.equal(slotEvicted, true);
    assert.equal(inlineVideoSlotPool.activeCount(), 0);
    assert.equal(getInlineVideoPosterCacheSize(), 0);
  });

  test("ChatTimeline, DesktopShell, and Linux Rust mainwin/resources wire deterministic teardown & WebKit2GTK cache cleanup", () => {
    const chatTimeline = readFileSync(new URL("../src/components/ChatTimeline.tsx", import.meta.url), "utf8");
    const desktopShell = readFileSync(new URL("../src/shell/DesktopShell.tsx", import.meta.url), "utf8");
    const mainwinRs = readFileSync(new URL("../src-tauri/src/mainwin.rs", import.meta.url), "utf8");
    const resourcesRs = readFileSync(new URL("../src-tauri/src/resources.rs", import.meta.url), "utf8");

    const cardStart = chatTimeline.indexOf("export const ChatInlineVideoCard = memo(");
    const cardEnd = chatTimeline.indexOf("export function InlineVideoStrip(", cardStart);
    assert.ok(cardStart > 0 && cardEnd > cardStart);
    const cardSrc = chatTimeline.slice(cardStart, cardEnd);

    assert.match(cardSrc, /videoRef/, "ChatInlineVideoCard must attach a ref to <video>");
    assert.match(cardSrc, /releaseMediaElement\(/, "ChatInlineVideoCard must call releaseMediaElement on teardown");
    assert.match(cardSrc, /inlineVideoSlotPool/, "ChatInlineVideoCard must enforce bounded active video slot pool");
    assert.match(cardSrc, /resolveInlineVideoMountDecision/, "ChatInlineVideoCard must use pure viewport/loopback/pressure mount policy");
    assert.doesNotMatch(cardSrc, /obs\.disconnect\(\);\s*\n\s*\}\s*\n\s*\},\s*\{\s*rootMargin:\s*"160px"/, "IntersectionObserver must stay persistent to release off-screen videos");

    assert.match(desktopShell, /applyMemoryPressureCacheTrim/, "DesktopShell must trim caches on pocket:memory-pressure");
    assert.match(mainwinRs, /CacheModel::DocumentViewer/, "Linux mainwin.rs must configure WebKit2GTK CacheModel::DocumentViewer");
    assert.match(mainwinRs, /pub fn clear_linux_webkit_cache/, "mainwin.rs must expose clear_linux_webkit_cache");
    assert.match(mainwinRs, /ctx\.clear_cache\(\)/, "clear_linux_webkit_cache must clear Linux WebKit2GTK WebContext cache");
    assert.match(resourcesRs, /clear_linux_webkit_cache/, "resources.rs must call clear_linux_webkit_cache on hard memory pressure");
  });
});
