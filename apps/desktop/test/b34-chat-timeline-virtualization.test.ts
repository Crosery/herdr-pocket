import assert from "node:assert/strict";
import test from "node:test";
import {
  TIMELINE_VIRTUALIZATION_THRESHOLD_ROWS,
  TIMELINE_VIRTUAL_OVERSCAN_ROWS,
  computeTimelineVirtualWindow,
  estimateTimelineRowHeight,
} from "../src/components/chatTimelineVirtualizer.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

test("computeTimelineVirtualWindow unit & seeded PBT: short lists stay unvirtualized, long lists conserve height & anchor tail", () => {
  const shortHeights = Array.from({ length: TIMELINE_VIRTUALIZATION_THRESHOLD_ROWS - 1 }, () => 80);
  const shortWin = computeTimelineVirtualWindow({
    count: shortHeights.length,
    heights: shortHeights,
    scrollTop: 0,
    viewportHeight: 600,
    anchorTail: true,
  });
  assert.equal(shortWin.virtualized, false);
  assert.equal(shortWin.startIndex, 0);
  assert.equal(shortWin.endIndex, shortHeights.length - 1);

  const rowCount = 300;
  const heights = Array.from({ length: rowCount }, (_, i) =>
    estimateTimelineRowHeight({ kind: i % 2 === 0 ? "user" : "assistant", text: "x".repeat((i % 7) * 60 + 20) }),
  );
  const tailWin = computeTimelineVirtualWindow({
    count: rowCount,
    heights,
    scrollTop: 0,
    viewportHeight: 600,
    anchorTail: true,
  });
  assert.equal(tailWin.virtualized, true);
  assert.equal(tailWin.endIndex, rowCount - 1);
  assert.ok(tailWin.endIndex - tailWin.startIndex + 1 < 40, "tail mount must stay bounded");
  assert.ok(tailWin.topSpacerPx > 10_000);
  assert.equal(tailWin.bottomSpacerPx, 0);

  // Seeded PBT across 100 scroll positions verifying height conservation & pinned-index preservation.
  let seed = 0x51a7b34;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let trial = 0; trial < 100; trial += 1) {
    const scrollTop = Math.floor(nextRand() * tailWin.totalHeightPx);
    const pinnedIdx = Math.floor(nextRand() * rowCount);
    const win = computeTimelineVirtualWindow({
      count: rowCount,
      heights,
      scrollTop,
      viewportHeight: 500 + Math.floor(nextRand() * 400),
      overscan: TIMELINE_VIRTUAL_OVERSCAN_ROWS,
      pinnedIndices: [pinnedIdx],
    });
    assert.equal(win.virtualized, true);
    assert.ok(win.startIndex >= 0 && win.endIndex < rowCount && win.startIndex <= win.endIndex);
    let mountedHeight = 0;
    for (let i = win.startIndex; i <= win.endIndex; i += 1) mountedHeight += heights[i]!;
    assert.ok(
      Math.abs(win.topSpacerPx + mountedHeight + win.bottomSpacerPx - win.totalHeightPx) <= 2,
      `height conservation failed on trial ${trial}`,
    );
    const pinnedVisible =
      (pinnedIdx >= win.startIndex && pinnedIdx <= win.endIndex) || win.extraPinnedIndices.includes(pinnedIdx);
    assert.equal(pinnedVisible, true, "pinned row must never be dropped");
  }
});

test("Real Chromium E2E: ChatTimelineRows virtualizes 240 rows, anchors tail on mount, and mounts top rows on scroll", async (t) => {
  const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "/src/styles/tokens.css";
import "/src/styles/app.css";

const { ToastProvider } = await import("/src/components/PocketUI.tsx");
const { ChatTimelineRows } = await import("/src/components/ChatTimeline.tsx");

function makeRows(prefix, total) {
  const out = [];
  for (let i = 0; i < total; i += 1) {
    if (i % 2 === 0) {
      out.push({ kind: "user", id: prefix + "-u-" + i, text: "User message #" + i + " " + "hello ".repeat(6), ts: 1_700_000_000_000 + i * 1000, pos: String(i), attachedLines: [], attachedCount: 0 });
    } else {
      out.push({ kind: "assistant", id: prefix + "-a-" + i, text: "Assistant reply #" + i + " with **markdown** and \`code_" + i + "\`.", ts: 1_700_000_000_000 + i * 1000, pos: String(i) });
    }
  }
  return out;
}

const rowsA = makeRows("sessA", 240);
const rowsB = makeRows("sessB", 180);

const host = document.getElementById("test");
host.innerHTML = '<div id="scroller" class="chat-scroll" style="height:560px;width:760px;overflow-y:auto;position:relative;"><div id="inner"></div></div>';
const scroller = document.getElementById("scroller");
const inner = document.getElementById("inner");
const root = createRoot(inner);

function renderSession(scopeKey, rows) {
  flushSync(() => {
    root.render(
      h(ToastProvider, null,
        h(ChatTimelineRows, {
          rows,
          subs: [],
          isWorking: false,
          isVisible: true,
          isTailSegment: true,
          sessionScopeKey: scopeKey,
          agentKey: scopeKey,
        }),
      ),
    );
  });
}

window.run = async () => {
  const t0 = performance.now();
  renderSession("sessA", rowsA);
  const mountMs = Math.round(performance.now() - t0);
  const winEl = scroller.querySelector('[data-testid="chat-timeline-virtual-window"]');
  const initialStart = Number(winEl?.getAttribute("data-virtual-start") ?? "-1");
  const initialEnd = Number(winEl?.getAttribute("data-virtual-end") ?? "-1");
  const initialMountedSlots = scroller.querySelectorAll('[data-virtual-row-index]').length;
  const initialScrollHeight = scroller.scrollHeight;

  scroller.scrollTop = scroller.scrollHeight;
  scroller.dispatchEvent(new Event("scroll"));
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const bottomEnd = Number(scroller.querySelector('[data-testid="chat-timeline-virtual-window"]')?.getAttribute("data-virtual-end") ?? "-1");

  scroller.scrollTop = 0;
  scroller.dispatchEvent(new Event("scroll"));
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const topStart = Number(scroller.querySelector('[data-testid="chat-timeline-virtual-window"]')?.getAttribute("data-virtual-start") ?? "-1");
  const topMountedSlots = scroller.querySelectorAll('[data-virtual-row-index]').length;
  const hasRowZero = Boolean(scroller.querySelector('[data-virtual-row-index="0"]'));

  renderSession("sessB", rowsB);
  const switchEnd = Number(scroller.querySelector('[data-testid="chat-timeline-virtual-window"]')?.getAttribute("data-virtual-end") ?? "-1");
  const switchMountedSlots = scroller.querySelectorAll('[data-virtual-row-index]').length;

  return {
    mountMs,
    initialStart,
    initialEnd,
    initialMountedSlots,
    initialScrollHeight,
    bottomEnd,
    topStart,
    topMountedSlots,
    hasRowZero,
    switchEnd,
    switchMountedSlots,
  };
};
`;

  await runRendererProbe(
    t,
    { entry, entries: ["src/components/ChatTimeline.tsx", "src/components/PocketUI.tsx"] },
    async (page) => {
      await page.send("Emulation.setDeviceMetricsOverride", { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
      const out = await page.evalJson("window.run()") as Record<string, unknown>;
      assert.ok((out.initialMountedSlots as number) > 0 && (out.initialMountedSlots as number) < 45, `expected bounded initial DOM slice, got ${out.initialMountedSlots}`);
      assert.equal(out.bottomEnd, 239, "tail end index should reach final row 239");
      assert.equal(out.topStart, 0, "scrolling to top must mount index 0");
      assert.equal(out.hasRowZero, true, "row 0 must be mounted at top");
      assert.ok((out.topMountedSlots as number) < 45, `top scroll slice must stay bounded, got ${out.topMountedSlots}`);
      assert.ok((out.switchMountedSlots as number) > 0 && (out.switchMountedSlots as number) < 45, `switched session slice must stay bounded, got ${out.switchMountedSlots}`);
      assert.ok((out.initialScrollHeight as number) > 5_000, "virtual spacers must preserve full scrollable height");
    },
  );
});
