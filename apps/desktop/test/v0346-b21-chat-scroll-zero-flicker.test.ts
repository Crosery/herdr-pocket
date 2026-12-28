import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ChatRow } from "../src/lib/chatFold.ts";
import {
  captureReadingAnchor,
  isPureProgrammaticScrollEcho,
  restoreReadingAnchor,
} from "../src/lib/chatLayoutTelemetry.ts";
import {
  CHAT_WINDOW_GAP_PX,
  CHAT_WINDOW_MIN_HEIGHT_MULTIPLIER,
  buildSlotOffsets,
  chatPageSize,
  computeDynamicChatWindowSize,
  createChatSlotHeightCache,
  indexThread,
  isSpacerIntersectingViewport,
  locateChatPage,
  paintWindow,
  recordChatSlotHeight,
} from "../src/lib/chatWindow.ts";
import {
  buildInlineImageCardStyle,
  computeSoloImageDisplaySize,
  createMediaReadQueue,
  isImmediateImageSrc,
  makeChatImageDimensionKey,
  parseImageBytesDimensions,
  parseThumbResponseDimensions,
} from "../src/lib/mediaReadQueue.ts";
import {
  clearMermaidSvgCacheForTest,
  getCachedMermaidDiagram,
  getCachedMermaidRenderedHeight,
  recordMermaidRenderedHeight,
  setCachedMermaidDiagram,
  trimMermaidSvgCache,
} from "../src/lib/mermaidRenderer.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const userRow = (id: string, ts: number): ChatRow => ({
  kind: "user",
  id,
  ts,
  text: id,
  attachedLines: [],
  attachedCount: 0,
});

function buildPngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  return bytes;
}

function buildGifHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(10);
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  bytes[6] = width & 0xff;
  bytes[7] = (width >>> 8) & 0xff;
  bytes[8] = height & 0xff;
  bytes[9] = (height >>> 8) & 0xff;
  return bytes;
}

function buildWebpVp8xHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58], 8);
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 0xff;
  bytes[25] = (w >>> 8) & 0xff;
  bytes[26] = (w >>> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >>> 8) & 0xff;
  bytes[29] = (h >>> 16) & 0xff;
  return bytes;
}

function buildWebpVp8lHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(25);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c], 8);
  bytes[20] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  bytes[21] = packed & 0xff;
  bytes[22] = (packed >>> 8) & 0xff;
  bytes[23] = (packed >>> 16) & 0xff;
  bytes[24] = (packed >>> 24) & 0xff;
  return bytes;
}

function buildJpegSof0Header(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0
    0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0
    (height >>> 8) & 0xff, height & 0xff,
    (width >>> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00,
  ]);
}

describe("v0.3.46-beta.21 ChatUI Vertical Scroll Zero-Flicker Regression Suite", () => {
  test("RC1: compact/mixed/asymmetric windows enforce asymmetric hysteresis with ZERO A<->B ping-pong and dynamic >=2.5*vh growth", () => {
    const count = 210;
    const rows = Array.from({ length: count }, (_, i) => userRow(`r-${i}`, i));
    const index = indexThread([{ kind: "rows", id: "compact", rows }]);

    // Compact rows averaging 30px + 10px gap = 40px -> 48 rows = 1910px; at vh = 870px, 2.5*vh = 2175px.
    const baseSize = chatPageSize(670);
    const grownAt870 = computeDynamicChatWindowSize(baseSize, 48, count, 48 * 30 + 47 * 10, 870);
    assert.ok(grownAt870 > baseSize, `Expected dynamic growth above ${baseSize} for compact rows at vh=870, got ${grownAt870}`);
    assert.ok(grownAt870 * 40 >= 870 * CHAT_WINDOW_MIN_HEIGHT_MULTIPLIER);

    // Tall-enough rows (72px each at vh=540 -> 3456px >> 1350px) must NOT expand baseSize.
    assert.equal(computeDynamicChatWindowSize(48, 48, 480, 3456, 540), 48);

    // Pure programmatic scroll echo detection distinguishes restore echo from user scroll.
    assert.equal(isPureProgrammaticScrollEcho(true, 9400, 9400), true);
    assert.equal(isPureProgrammaticScrollEcho(true, 9400.5, 9400), true);
    assert.equal(isPureProgrammaticScrollEcho(true, 9440, 9400), false);
    assert.equal(isPureProgrammaticScrollEcho(false, 9400, 9400), false);
    assert.equal(isPureProgrammaticScrollEcho(true, 9400, null), false);

    // Spacer viewport intersection helper.
    assert.equal(isSpacerIntersectingViewport({ top: 100, bottom: 770 }, { bottom: 101 }, null), true);
    assert.equal(isSpacerIntersectingViewport({ top: 100, bottom: 770 }, { bottom: 99 }, { top: 771 }), false);
    assert.equal(isSpacerIntersectingViewport({ top: 100, bottom: 770 }, null, { top: 769 }), true);

    // Property-based simulation across compact, mixed, and extreme asymmetric height profiles.
    const profiles: Array<{ name: string; vh: number; heightAt: (i: number) => number }> = [
      { name: "compact-670", vh: 670, heightAt: () => 30 },
      { name: "compact-870", vh: 870, heightAt: () => 34 },
      { name: "mixed-670", vh: 670, heightAt: (i) => (i % 7 === 0 ? 280 : i % 3 === 0 ? 96 : 38) },
      { name: "asymmetric-670", vh: 670, heightAt: (i) => (i < 105 ? 340 : 34) },
    ];

    for (const profile of profiles) {
      const cache = createChatSlotHeightCache();
      for (let i = 0; i < count; i++) {
        recordChatSlotHeight(cache, index.slots[i]!.key, profile.heightAt(i));
      }
      const offsets = buildSlotOffsets(index.slots, cache);
      const totalH = offsets[count]! - CHAT_WINDOW_GAP_PX;
      const base = chatPageSize(profile.vh);
      const sampleMounted = offsets[base]! - CHAT_WINDOW_GAP_PX;
      const size = computeDynamicChatWindowSize(base, base, count, sampleMounted, profile.vh);

      let page = paintWindow(index, count - size, size, cache);
      let scrollTop = Math.max(0, totalH - profile.vh);

      const makeRects = (p: typeof page, st: number) => {
        const viewport = { top: 0, bottom: profile.vh, height: profile.vh } as DOMRect;
        const beforeRect = p.before > 0 ? ({ top: -st, bottom: p.before - st, height: p.before } as DOMRect) : undefined;
        const mountedBottom = offsets[p.end]! - CHAT_WINDOW_GAP_PX;
        const afterRect = p.after > 0 ? ({ top: mountedBottom + CHAT_WINDOW_GAP_PX - st, bottom: totalH - st, height: p.after } as DOMRect) : undefined;
        const mountedHeight = offsets[p.end]! - offsets[p.first]! - CHAT_WINDOW_GAP_PX;
        return { viewport, beforeRect, afterRect, mountedHeight };
      };

      // Sweep upward then downward in 48px steps; after EVERY shift, idle re-evaluation must NEVER bounce back!
      for (const delta of [-48, 48]) {
        for (let step = 0; step < 260; step++) {
          scrollTop = Math.max(0, Math.min(totalH - profile.vh, scrollTop + delta));
          const { viewport, beforeRect, afterRect, mountedHeight } = makeRects(page, scrollTop);
          const next = locateChatPage(page, index, size, viewport, beforeRect, afterRect, { heights: cache, mountedHeight });
          if (next !== page.first) {
            page = paintWindow(index, next, size, cache);
            const post = makeRects(page, scrollTop);
            const bounce = locateChatPage(page, index, size, post.viewport, post.beforeRect, post.afterRect, {
              heights: cache,
              mountedHeight: post.mountedHeight,
            });
            assert.equal(
              bounce,
              page.first,
              `[${profile.name}] ping-pong detected after shifting to ${page.first} at scrollTop=${scrollTop}: bounced immediately to ${bounce}`,
            );
          }
        }
      }
    }
  });

  test("RC2: restoreReadingAnchor eliminates browser-clamp double-subtraction (+443..+511px downward jump) while preserving concurrent wheel deltas", () => {
    const createClampingScroller = (initialScrollTop: number, initialScrollHeight: number, clientHeight: number) => {
      let scrollTop = initialScrollTop;
      let scrollHeight = initialScrollHeight;
      const scroller = {
        clientHeight,
        get scrollHeight() { return scrollHeight; },
        set scrollHeight(next: number) {
          scrollHeight = next;
          const maxTop = Math.max(0, scrollHeight - clientHeight);
          if (scrollTop > maxTop) scrollTop = maxTop; // Simulate Chromium clamp on shrink!
        },
        get scrollTop() { return scrollTop; },
        set scrollTop(v: number) {
          const maxTop = Math.max(0, scrollHeight - clientHeight);
          scrollTop = Math.max(0, Math.min(maxTop, v));
        },
        getBoundingClientRect: () => ({ top: 100 }),
      } as unknown as HTMLElement & { scrollHeight: number };
      return scroller;
    };

    // Scenario A: Downward shift unmounts tall top rows -> scrollHeight shrinks 20000 -> 13800 (-6200px).
    // Chromium clamps scrollTop 18500 -> 13130 before useLayoutEffect runs.
    const scroller = createClampingScroller(18500, 20000, 670);
    const rowY = [18200, 18500, 18800, 19100];
    const children = rowY.map((_, i) => ({
      getBoundingClientRect: () => ({ top: 100 + rowY[i]! - scroller.scrollTop }),
      dataset: { chatPos: `p-${i}` },
    }));
    const column = {
      children,
      contains: (el: unknown) => children.includes(el as (typeof children)[number]),
    } as unknown as HTMLElement;

    const anchor = captureReadingAnchor(scroller, column);
    assert.ok(anchor);
    assert.equal(anchor.row, children[2]);
    assert.equal(anchor.viewportTop, 300);
    assert.equal(anchor.capturedScrollTop, 18500);

    for (let i = 0; i < rowY.length; i++) rowY[i]! -= 6200;
    scroller.scrollHeight = 13800; // Chromium clamps scrollTop from 18500 -> 13130
    assert.equal(scroller.scrollTop, 13130);

    restoreReadingAnchor(scroller, column, anchor);
    assert.equal(scroller.scrollTop, 12300, "Must restore directly without double-subtracting browser clamp");
    assert.equal(children[2]!.getBoundingClientRect().top - 100, 300, "Anchor row must stay at exact viewportTop=300px");
    assert.equal(restoreReadingAnchor(scroller, column, anchor), 0, "Repeated restore must be idempotent");

    // Scenario B: Shrink exceeds remaining room (maxScrollTop = 12000 < desired 12300) -> stay at bottom, 0 upward jump!
    const scrollerB = createClampingScroller(18500, 20000, 670);
    const rowYB = [18200, 18500, 18800, 19100];
    const childrenB = rowYB.map((_, i) => ({
      getBoundingClientRect: () => ({ top: 100 + rowYB[i]! - scrollerB.scrollTop }),
      dataset: { chatPos: `b-${i}` },
    }));
    const columnB = {
      children: childrenB,
      contains: (el: unknown) => childrenB.includes(el as (typeof childrenB)[number]),
    } as unknown as HTMLElement;
    const anchorB = captureReadingAnchor(scrollerB, columnB);
    for (let i = 0; i < rowYB.length; i++) rowYB[i]! -= 6200;
    scrollerB.scrollHeight = 12670; // maxScrollTop = 12000
    restoreReadingAnchor(scrollerB, columnB, anchorB);
    assert.equal(scrollerB.scrollTop, 12000, "Must stay clamped at maxScrollTop without backward jump");

    // Scenario C: Unclamped concurrent wheel (+24px) during image growth (+104px) is preserved exactly.
    const scrollerC = createClampingScroller(4000, 20000, 670);
    const rowYC = [3900, 4100, 4300, 4500];
    const childrenC = rowYC.map((_, i) => ({
      getBoundingClientRect: () => ({ top: 100 + rowYC[i]! - scrollerC.scrollTop }),
      dataset: { chatPos: `c-${i}` },
    }));
    const columnC = {
      children: childrenC,
      contains: (el: unknown) => childrenC.includes(el as (typeof childrenC)[number]),
    } as unknown as HTMLElement;
    const anchorC = captureReadingAnchor(scrollerC, columnC);
    const beforeTop = childrenC[2]!.getBoundingClientRect().top;
    scrollerC.scrollTop += 24;
    for (let i = 0; i < rowYC.length; i++) rowYC[i]! += 104;
    restoreReadingAnchor(scrollerC, columnC, anchorC);
    assert.equal(childrenC[2]!.getBoundingClientRect().top, beforeTop - 24);
  });

  test("RC4: binary image dimension cache (PNG/GIF/WebP/JPEG/SVG), solo box math, and Mermaid height cache", async () => {
    assert.deepEqual(parseImageBytesDimensions(buildPngHeader(640, 480)), { width: 640, height: 480 });
    assert.deepEqual(parseImageBytesDimensions(buildGifHeader(320, 200)), { width: 320, height: 200 });
    assert.deepEqual(parseImageBytesDimensions(buildWebpVp8xHeader(1200, 800)), { width: 1200, height: 800 });
    assert.deepEqual(parseImageBytesDimensions(buildWebpVp8lHeader(400, 400)), { width: 400, height: 400 });
    assert.deepEqual(parseImageBytesDimensions(buildJpegSof0Header(1024, 768)), { width: 1024, height: 768 });
    assert.equal(parseImageBytesDimensions(new Uint8Array([0, 1, 2, 3])), null);
    assert.deepEqual(
      parseThumbResponseDimensions({ text: '<svg viewBox="0 0 240 120"></svg>' }, "/workspace/demo/icon.svg"),
      { width: 240, height: 120 },
    );

    const q = createMediaReadQueue({
      decodeToUrl: () => "blob:mock-thumb-1",
      revokeObjectUrl: () => {},
    });
    const pngB64 = Buffer.from(buildPngHeader(1200, 800)).toString("base64");
    const url = await q.load({
      deviceId: "dev-1",
      path: "/workspace/demo/shot.png",
      fetcher: async () => ({ base64: pngB64, mime: "image/png" }),
    }).promise;
    assert.equal(url, "blob:mock-thumb-1");
    assert.deepEqual(
      q.getCachedDimensions(makeChatImageDimensionKey("dev-1", "/workspace/demo/shot.png")),
      { width: 1200, height: 800 },
    );
    assert.deepEqual(computeSoloImageDisplaySize(1200, 800), { width: 270, height: 180 });
    assert.deepEqual(computeSoloImageDisplaySize(400, 400), { width: 186, height: 186 });
    assert.deepEqual(buildInlineImageCardStyle({ width: 1200, height: 800 }), {
      "--img-w": "270px",
      "--img-h": "180px",
      "--img-ar": "1200 / 800",
    });
    assert.equal(isImmediateImageSrc("blob:https://pocket.example.com/abc"), true);
    assert.equal(isImmediateImageSrc("data:image/png;base64,AA=="), true);
    assert.equal(isImmediateImageSrc("https://pocket.example.com/a.png"), false);
    q.clear();

    clearMermaidSvgCacheForTest();
    const src = "flowchart LR\n  A --> B";
    setCachedMermaidDiagram(src, "light", {
      svg: '<svg data-hp-mermaid-svg="true" viewBox="0 0 200 57"></svg>',
      width: 200,
      height: 57,
      diagramType: "flowchart-v2",
    });
    assert.equal(recordMermaidRenderedHeight(src, "light", 89), 89);
    assert.equal(getCachedMermaidDiagram(src, "light")?.renderedHeight, 89);
    trimMermaidSvgCache(0);
    assert.equal(getCachedMermaidDiagram(src, "light"), null);
    assert.equal(getCachedMermaidRenderedHeight(src), 89);
    clearMermaidSvgCacheForTest();
    assert.equal(getCachedMermaidRenderedHeight(src), 0);
  });

  test("RC1..RC5 REAL Headless Chromium: 0Hz idle ping-pong, 0px clamp jump, 0 cv:auto on windowed rows, 0px InlineImageStrip & Mermaid remount jump, 0px blank spacer frame", async (t) => {
    const entry = String.raw`
import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useChatWindow } from "/src/lib/useChatWindow.ts";
import { captureReadingAnchor, isPureProgrammaticScrollEcho, restoreReadingAnchor } from "/src/lib/chatLayoutTelemetry.ts";
import { InlineImageStrip } from "/src/components/ChatTimeline.tsx";
import { MermaidDiagramBlock } from "/src/components/MermaidDiagramBlock.tsx";
import { clearMermaidSvgCacheForTest, recordMermaidRenderedHeight } from "/src/lib/mermaidRenderer.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/chat-tools.css";
import "/src/styles/mermaid.css";

const h = React.createElement;
const root = createRoot(document.getElementById("test"));
const frame = () => new Promise((r) => requestAnimationFrame(r));
const settle = async (n = 3) => { for (let i = 0; i < n; i++) await frame(); };

function Harness({ mode }) {
  const count = 210;
  const rows = useMemo(
    () => Array.from({ length: count }, (_, i) => ({ kind: "user", id: "r" + i, ts: i, text: "Row " + i })),
    [],
  );
  const heightOf = (i) => {
    if (mode === "compact") return 32;
    if (mode === "asym") return i < 105 ? 360 : 38;
    return 180;
  };
  const [bottom, setBottom] = useState(true);
  const scrollRef = useRef(null);
  const anchorRef = useRef(null);
  const shiftCountRef = useRef(0);
  const lastFirstRef = useRef(-1);
  const progTopRef = useRef(null);
  const segments = useMemo(() => [{ kind: "rows", id: mode, rows }], [mode, rows]);
  const { page, before, after, shift } = useChatWindow(segments, mode, bottom, undefined, true, scrollRef);

  if (lastFirstRef.current !== -1 && lastFirstRef.current !== page.first) {
    shiftCountRef.current += 1;
  }
  lastFirstRef.current = page.first;

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const col = el?.querySelector(".t3-chat-column");
    if (!el || !col) return;
    if (bottom) {
      el.scrollTop = el.scrollHeight;
      anchorRef.current = null;
    } else {
      const restored = restoreReadingAnchor(el, col, anchorRef.current);
      if (restored !== 0) progTopRef.current = el.scrollTop;
      anchorRef.current = captureReadingAnchor(el, col, anchorRef.current);
    }
    window.__H = {
      el, col, page, before, after, setBottom,
      getShiftCount: () => shiftCountRef.current,
      resetShiftCount: () => { shiftCountRef.current = 0; },
      scrollByUser: (dy) => {
        progTopRef.current = null;
        if (bottom) flushSync(() => setBottom(false));
        el.scrollTop += dy;
        anchorRef.current = captureReadingAnchor(el, col, anchorRef.current);
        shift(el);
      },
      jumpToScrollTop: (targetTop) => {
        progTopRef.current = null;
        if (bottom) flushSync(() => setBottom(false));
        el.scrollTop = targetTop;
        anchorRef.current = captureReadingAnchor(el, col, anchorRef.current);
        shift(el);
      },
    };
  });

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el || bottom) return;
    if (isPureProgrammaticScrollEcho(true, el.scrollTop, progTopRef.current)) return;
    progTopRef.current = null;
    const col = el.querySelector(".t3-chat-column");
    if (col) anchorRef.current = captureReadingAnchor(el, col, anchorRef.current);
    shift(el);
  };

  return h(
    "div",
    {
      ref: scrollRef,
      className: "chat-scroll agent-chat",
      onScroll,
      style: { height: "100%", width: "100%", overflow: "auto", overflowAnchor: "none" },
    },
    h(
      "div",
      { className: "t3-chat-column", "data-chat-windowed": "true", style: { display: "flex", flexDirection: "column", gap: "10px" } },
      page.before > 0 ? h("div", { ref: before, "data-chat-spacer": "before", style: { height: page.before, flex: "none" } }) : null,
      page.segments[0].rows.map((row) =>
        h("div", { key: row.id, className: "bubble-row user", "data-row-id": row.id, style: { height: heightOf(row.ts) + "px", flex: "none" } }, row.text),
      ),
      page.after > 0 ? h("div", { ref: after, "data-chat-spacer": "after", style: { height: page.after, flex: "none" } }) : null,
    ),
  );
}

window.run = async () => {
  // 1. Compact 210-row thread: check content-visibility: visible + 0Hz idle ping-pong!
  flushSync(() => root.render(h(Harness, { key: "compact", mode: "compact" })));
  await settle(4);
  const cvAutoCount = Array.from(window.__H.col.children).filter(
    (c) => !c.dataset.chatSpacer && getComputedStyle(c).contentVisibility === "auto",
  ).length;
  for (let i = 0; i < 18; i++) {
    window.__H.scrollByUser(-140);
    await frame();
  }
  await settle(3);
  window.__H.resetShiftCount();
  for (let i = 0; i < 16; i++) await frame();
  const idleCompactShifts = window.__H.getShiftCount();

  // 2. Asymmetric thread (360px tall top + 38px short bottom): scroll DOWN across transition -> 0 visual reversal!
  flushSync(() => root.render(h(Harness, { key: "asym", mode: "asym" })));
  await settle(4);
  window.__H.jumpToScrollTop(75 * 370);
  await settle(3);
  let maxDownwardReversalPx = 0;
  let anchorTeleports = 0;
  for (let i = 0; i < 40; i++) {
    const { el, col } = window.__H;
    const beforeAnchor = captureReadingAnchor(el, col);
    const beforeTop = beforeAnchor ? beforeAnchor.row.getBoundingClientRect().top : 0;
    const beforeId = beforeAnchor?.row?.getAttribute?.("data-row-id");
    window.__H.scrollByUser(120);
    await frame();
    if (beforeId) {
      const sameRow = col.querySelector('[data-row-id="' + beforeId + '"]');
      if (!sameRow) {
        anchorTeleports += 1;
      } else {
        const backwardJump = sameRow.getBoundingClientRect().top - beforeTop;
        if (backwardJump > maxDownwardReversalPx) maxDownwardReversalPx = backwardJump;
      }
    }
  }

  // 3. Deep scrollbar jump into top & bottom spacers -> 0px blank spacer immediately after sync shift!
  flushSync(() => root.render(h(Harness, { key: "jump", mode: "jump" })));
  await settle(4);
  const measureBlank = () => {
    const { el, before, after } = window.__H;
    const vp = el.getBoundingClientRect();
    const bRect = before.current?.getBoundingClientRect();
    const aRect = after.current?.getBoundingClientRect();
    return {
      blankTopPx: bRect ? Math.max(0, Math.round(bRect.bottom - vp.top)) : 0,
      blankBottomPx: aRect ? Math.max(0, Math.round(vp.bottom - aRect.top)) : 0,
    };
  };
  window.__H.jumpToScrollTop(Math.round(window.__H.page.before * 0.35));
  const jumpTopBlank = measureBlank();
  await settle(2);
  window.__H.jumpToScrollTop(Math.round(window.__H.el.scrollHeight - window.__H.el.clientHeight - 400));
  const jumpBottomBlank = measureBlank();

  // 4. REAL InlineImageStrip (DirectInlineImageThumb) honoring item.width/item.height + eager data: image -> 0px skeleton-to-image jump!
  const png1x1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  let resolveImg;
  const imgPromise = new Promise((r) => { resolveImg = r; });
  const imgHost = document.createElement("div");
  document.body.appendChild(imgHost);
  const imgRoot = createRoot(imgHost);
  flushSync(() =>
    imgRoot.render(
      h(InlineImageStrip, {
        targets: [],
        directItems: [{ id: "att-1200x800", name: "shot.png", width: 1200, height: 800, loadSrc: () => imgPromise }],
      }),
    ),
  );
  const skelCard = imgHost.querySelector(".chat-img-card");
  const skelHeight = Math.round(skelCard.getBoundingClientRect().height);
  const skelHasDims = skelCard.getAttribute("data-has-dims");
  resolveImg(png1x1);
  await settle(3);
  const loadedCard = imgHost.querySelector(".chat-img-card");
  const loadedImg = imgHost.querySelector(".chat-img-card img");
  const loadedImgHeight = Math.round(loadedCard.getBoundingClientRect().height);
  const imgAttrs = {
    width: loadedImg?.getAttribute("width"),
    height: loadedImg?.getAttribute("height"),
    loading: loadedImg?.getAttribute("loading"),
    decoding: loadedImg?.getAttribute("decoding"),
  };
  imgRoot.unmount();
  imgHost.remove();

  // 5. REAL MermaidDiagramBlock remount height reservation when SVG cache is evicted (both compact 89px & tall 320px).
  clearMermaidSvgCacheForTest();
  const shortCode = "flowchart LR\n  M1 --> M2";
  const tallCode = "flowchart TD\n  T1 --> T2\n  T2 --> T3";
  recordMermaidRenderedHeight(shortCode, "light", 89);
  recordMermaidRenderedHeight(tallCode, "light", 320);
  const mmdHost = document.createElement("div");
  mmdHost.style.cssText = "position:fixed;top:5000px;left:0;width:640px;";
  document.body.appendChild(mmdHost);
  const mmdRoot = createRoot(mmdHost);
  flushSync(() =>
    mmdRoot.render(
      h(React.Fragment, null,
        h(MermaidDiagramBlock, { code: shortCode, scheme: "light" }),
        h(MermaidDiagramBlock, { code: tallCode, scheme: "light" }),
      ),
    ),
  );
  const stages = Array.from(mmdHost.querySelectorAll('[data-testid="mermaid-canvas-wrap"]'));
  const mmdShortH = Math.round(stages[0].getBoundingClientRect().height);
  const mmdTallH = Math.round(stages[1].getBoundingClientRect().height);
  mmdRoot.unmount();
  mmdHost.remove();

  return {
    cvAutoCount,
    idleCompactShifts,
    maxDownwardReversalPx: Math.round(maxDownwardReversalPx),
    anchorTeleports,
    jumpTopBlank,
    jumpBottomBlank,
    skelHeight,
    skelHasDims,
    loadedImgHeight,
    imgAttrs,
    mmdShortH,
    mmdTallH,
  };
};
`;

    await runRendererProbe(
      t,
      {
        entry,
        entries: [
          "src/lib/useChatWindow.ts",
          "src/lib/chatLayoutTelemetry.ts",
          "src/components/ChatTimeline.tsx",
          "src/components/MermaidDiagramBlock.tsx",
        ],
      },
      async (page) => {
        const res = await page.evalJson("window.run()");
        assert.equal(res.cvAutoCount, 0, `Windowed chat column must have 0 content-visibility:auto rows, got ${res.cvAutoCount}`);
        assert.equal(res.idleCompactShifts, 0, `Compact thread must have 0 idle window shifts (no 120Hz ping-pong), got ${res.idleCompactShifts}`);
        assert.ok(res.maxDownwardReversalPx <= 2, `Asymmetric downward scroll must have <=2px reversal, got +${res.maxDownwardReversalPx}px`);
        assert.equal(res.anchorTeleports, 0, `Asymmetric downward scroll must have 0 anchor teleports, got ${res.anchorTeleports}`);
        assert.equal(res.jumpTopBlank.blankTopPx, 0, `Deep jump into top spacer must leave 0px blank, got ${JSON.stringify(res.jumpTopBlank)}`);
        assert.equal(res.jumpBottomBlank.blankBottomPx, 0, `Deep jump into bottom spacer must leave 0px blank, got ${JSON.stringify(res.jumpBottomBlank)}`);
        assert.equal(res.skelHasDims, "true", "DirectInlineImageThumb must reserve dimensions via data-has-dims on Frame 0");
        assert.equal(res.skelHeight, res.loadedImgHeight, `Solo image card skeleton (${res.skelHeight}px) must equal loaded height (${res.loadedImgHeight}px)`);
        assert.equal(res.imgAttrs.width, "1200");
        assert.equal(res.imgAttrs.height, "800");
        assert.equal(res.imgAttrs.loading, "eager");
        assert.equal(res.imgAttrs.decoding, "sync");
        assert.equal(res.mmdShortH, 89, `Remounted compact Mermaid placeholder must reserve exact 89px, got ${res.mmdShortH}px`);
        assert.equal(res.mmdTallH, 320, `Remounted tall Mermaid placeholder must reserve exact 320px, got ${res.mmdTallH}px`);
      },
    );
  });
});
