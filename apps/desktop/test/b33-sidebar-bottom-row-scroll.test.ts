/**
 * Permanent deterministic regression suite for beta.33 desktop sidebar
 * viewport fit, single-source-of-truth CSS tokens, 640/720/768/900 whole-row fit,
 * ultra-long list reachability, return-from-assistant & keyboard focus reveal,
 * and WCAG 2.2 SC 2.4.11 / SC 2.5.8 structural invariants.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FocusEvent } from "react";
import { describe, test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import { findHeadlessChromeBinary } from "./_headlessBrowserHelper.mjs";
import {
  SIDEBAR_CLIP_TOLERANCE_PX,
  computeOverflowEdgeState,
  computeRowClipMetrics,
  computeScrollTopToRevealRow,
  computeSpacesAutoMaxHeight,
  computeWholeRowFitHeight,
  createSidebarScrollBodyHandlers,
  readSidebarBlockStyleMetrics,
  revealSidebarAgentRow,
  syncBlockScrollEdgeAttrs,
  type FitRowMetric,
  type VerticalBounds,
} from "../src/shell/sidebarViewportFit.ts";
import { createSidebarScrollGuard } from "../src/shell/sidebarScrollGuard.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

const TEST_SPACES_MAX_RATIO = 0.36;
const TEST_BLOCK_MIN_HEIGHT = 84;
const TEST_AGENT_PAD_TOP = 4;
const TEST_AGENT_PAD_BOTTOM = 12;
const TEST_SPACES_PAD_BOTTOM = 6;
const TEST_HEADER_HEIGHT = 32;

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeCssBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `missing CSS block for ${selector}`);
  return match[1]!;
}

describe("sidebarViewportFit — clip geometry & overflow edge state", () => {
  test("computeRowClipMetrics matches subpixel tolerance at top and bottom boundaries", () => {
    const viewport: VerticalBounds = { top: 395, bottom: 797 };
    assert.deepEqual(computeRowClipMetrics({ top: 420, bottom: 480 }, viewport), {
      visiblePx: 60,
      cutTopPx: 0,
      cutBottomPx: 0,
      cutPx: 0,
      clipped: false,
      fullyVisible: true,
    });

    const subpixel = computeRowClipMetrics({ top: 394.4, bottom: 440 }, viewport);
    assert.equal(subpixel.clipped, false);
    assert.equal(subpixel.fullyVisible, true);

    // 1440x900 baseline bottom row cut (9.7px).
    const bottomCut = computeRowClipMetrics({ top: 764.6, bottom: 806.7 }, viewport);
    assert.equal(bottomCut.clipped, true);
    assert.equal(Number(bottomCut.cutBottomPx.toFixed(1)), 9.7);
    assert.equal(bottomCut.fullyVisible, false);

    // 1440x900 scrolled group header top cut (22px).
    const topCut = computeRowClipMetrics({ top: 373, bottom: 399 }, viewport);
    assert.equal(topCut.clipped, true);
    assert.equal(topCut.cutTopPx, 22);
    assert.equal(topCut.visiblePx, 4);

    // Completely offscreen above top edge is invisible, not clipped.
    const offscreen = computeRowClipMetrics({ top: 300, bottom: 340 }, viewport);
    assert.equal(offscreen.visiblePx, 0);
    assert.equal(offscreen.clipped, false);
    assert.equal(offscreen.fullyVisible, false);
  });

  test("computeOverflowEdgeState hides bottom fade when list fits or rests at bottom", () => {
    assert.deepEqual(computeOverflowEdgeState(0, 402, 396), {
      canScrollTop: false,
      canScrollBottom: false,
    });
    assert.deepEqual(computeOverflowEdgeState(0, 300, 620), {
      canScrollTop: false,
      canScrollBottom: true,
    });
    assert.deepEqual(computeOverflowEdgeState(120, 300, 620), {
      canScrollTop: true,
      canScrollBottom: true,
    });
    assert.deepEqual(computeOverflowEdgeState(319.5, 300, 620), {
      canScrollTop: true,
      canScrollBottom: false,
    });
    assert.deepEqual(computeOverflowEdgeState(0, 0, 100), {
      canScrollTop: false,
      canScrollBottom: false,
    });
  });
});

describe("sidebarViewportFit — whole-row fit across 640/720/768/900 & orphan header guard", () => {
  const spaceBottoms = [30, 60, 90, 120, 159, 189, 219];
  const spaceHeaders = [true, false, false, false, true, false, false];

  test("returns null when all space rows fit inside the ratio budget", () => {
    assert.equal(
      computeSpacesAutoMaxHeight({
        availableHeight: 678,
        headerHeight: TEST_HEADER_HEIGHT,
        itemBottoms: [30, 60, 90, 120, 159, 189],
        isHeaderFlags: [true, false, false, false, true, false],
        paddingBottom: TEST_SPACES_PAD_BOTTOM,
        maxRatio: TEST_SPACES_MAX_RATIO,
        minHeight: TEST_BLOCK_MIN_HEIGHT,
      }),
      null,
    );
  });

  test("snaps overflowing Spaces block cleanly without cutting rows or stranding machine headers at 640/720/768", () => {
    for (const c of [
      { label: "640", listsHeight: 418 },
      { label: "720", listsHeight: 498 },
      { label: "768", listsHeight: 546 },
    ]) {
      const budget = Math.floor(c.listsHeight * TEST_SPACES_MAX_RATIO);
      const snapped = computeSpacesAutoMaxHeight({
        availableHeight: c.listsHeight,
        headerHeight: TEST_HEADER_HEIGHT,
        itemBottoms: spaceBottoms,
        isHeaderFlags: spaceHeaders,
        paddingBottom: TEST_SPACES_PAD_BOTTOM,
        maxRatio: TEST_SPACES_MAX_RATIO,
        minHeight: TEST_BLOCK_MIN_HEIGHT,
      });
      assert.ok(snapped !== null, `${c.label}: overflowing spaces must snap`);
      assert.ok(snapped >= TEST_BLOCK_MIN_HEIGHT, `${c.label}: must honor min height`);
      assert.ok(snapped <= budget, `${c.label}: snapped=${snapped} must not exceed budget=${budget}`);

      const bodyBottom = snapped - TEST_HEADER_HEIGHT;
      const lastIndex = spaceBottoms.findLastIndex((b) => Math.round(TEST_HEADER_HEIGHT + b) <= budget);
      assert.ok(lastIndex >= 0);
      if (spaceHeaders[lastIndex] && lastIndex > 0) {
        assert.equal(bodyBottom, spaceBottoms[lastIndex - 1], `${c.label}: must avoid orphan trailing machine header`);
      } else {
        assert.equal(bodyBottom, spaceBottoms[lastIndex], `${c.label}: must align to last whole row`);
      }
    }
  });

  test("computeWholeRowFitHeight avoids leaving an orphaned agent group header at 720px and 640px", () => {
    const agentRows: FitRowMetric[] = [
      { top: 0, bottom: 26, isHeader: true },   // 需要你 1
      { top: 26, bottom: 82 },                  // row 1
      { top: 86, bottom: 112, isHeader: true }, // 运行中 2
      { top: 112, bottom: 167 },                // row 2
      { top: 167, bottom: 223 },                // row 3 (with swarm toggle)
      { top: 227, bottom: 253, isHeader: true },// 已完成 1
      { top: 253, bottom: 298 },                // row 4
      { top: 302, bottom: 328, isHeader: true },// 空闲 1
      { top: 328, bottom: 373 },                // row 5
    ];

    // Budget ends right after 已完成 1 header (260px), before row 4 completes (298px).
    const fitted720 = computeWholeRowFitHeight({
      budget: 260,
      headerHeight: 0,
      rows: agentRows,
      paddingBottom: TEST_AGENT_PAD_BOTTOM,
      minHeight: 0,
    });
    assert.equal(fitted720, 223, "must snap back to row 3 bottom instead of stranding 已完成 1 header");

    // Verify at scrollTop=0 zero visible rows are clipped.
    for (const row of agentRows) {
      const m = computeRowClipMetrics(row, { top: 0, bottom: fitted720! });
      assert.equal(m.clipped, false, `row [${row.top},${row.bottom}] must not be half-cut at scrollTop=0`);
    }

    // Budget that fits everything + paddingBottom returns null (no artificial clamp).
    assert.equal(
      computeWholeRowFitHeight({
        budget: 400,
        headerHeight: 0,
        rows: agentRows,
        paddingBottom: TEST_AGENT_PAD_BOTTOM,
        minHeight: 0,
      }),
      null,
    );

    // Budget of 640px compact sidebar (e.g. 240px body) leaves rows 1..3 intact and hides row 4 cleanly.
    const fitted640 = computeWholeRowFitHeight({
      budget: 240,
      headerHeight: 0,
      rows: agentRows,
      paddingBottom: TEST_AGENT_PAD_BOTTOM,
      minHeight: 0,
    });
    assert.equal(fitted640, 223);
  });

  test("handles unsorted/invalid inputs cleanly", () => {
    assert.equal(
      computeSpacesAutoMaxHeight({
        availableHeight: 400,
        headerHeight: TEST_HEADER_HEIGHT,
        itemBottoms: [180, Number.NaN, -10, 60, 120],
        paddingBottom: TEST_SPACES_PAD_BOTTOM,
        maxRatio: TEST_SPACES_MAX_RATIO,
        minHeight: TEST_BLOCK_MIN_HEIGHT,
      }),
      92,
    );
    assert.equal(
      computeSpacesAutoMaxHeight({
        availableHeight: 0,
        headerHeight: TEST_HEADER_HEIGHT,
        itemBottoms: [30, 60],
        paddingBottom: TEST_SPACES_PAD_BOTTOM,
        maxRatio: TEST_SPACES_MAX_RATIO,
        minHeight: TEST_BLOCK_MIN_HEIGHT,
      }),
      null,
    );
  });

  test("property check: snapped height never cuts a visible row across 120 seeded layouts", () => {
    const rng = createMulberry32(0xb3351d);
    for (let trial = 0; trial < 120; trial += 1) {
      const availableHeight = 360 + Math.floor(rng() * 840);
      const count = 2 + Math.floor(rng() * 40);
      const rows: FitRowMetric[] = [];
      let cursor = 0;
      for (let i = 0; i < count; i += 1) {
        const h = 26 + Math.floor(rng() * 20);
        rows.push({ top: cursor, bottom: cursor + h, isHeader: i % 5 === 0 });
        cursor += h;
        if (rng() < 0.2) cursor += 9;
      }
      const budget = Math.floor(availableHeight * TEST_SPACES_MAX_RATIO);
      const snapped = computeWholeRowFitHeight({
        budget,
        headerHeight: TEST_HEADER_HEIGHT,
        rows,
        paddingBottom: TEST_SPACES_PAD_BOTTOM,
        minHeight: TEST_BLOCK_MIN_HEIGHT,
      });
      if (snapped === null) {
        assert.ok(TEST_HEADER_HEIGHT + rows.at(-1)!.bottom + TEST_SPACES_PAD_BOTTOM <= budget);
        continue;
      }
      const bodyVisibleBottom = snapped - TEST_HEADER_HEIGHT;
      if (Math.round(TEST_HEADER_HEIGHT + rows[0]!.bottom) <= budget && snapped <= budget) {
        for (let i = 0; i < rows.length; i += 1) {
          const metrics = computeRowClipMetrics(rows[i]!, { top: 0, bottom: bodyVisibleBottom });
          assert.equal(
            metrics.clipped,
            false,
            `trial=${trial} row=${i} must not be half-cut (snapped=${snapped}, top=${rows[i]!.top}, bottom=${rows[i]!.bottom})`,
          );
        }
      }
    }
  });
});

describe("sidebarViewportFit — ultra-long list reachability, return reveal & keyboard focus", () => {
  test("every row in a 200-item variable-height list scrolls completely into view across 640..900 equivalents", () => {
    const rows: VerticalBounds[] = [];
    let y = 0;
    for (let i = 0; i < 200; i += 1) {
      if (i % 12 === 0) y += 26;
      const h = i % 3 === 0 ? 60 : i % 2 === 0 ? 44 : 32;
      rows.push({ top: y, bottom: y + h });
      y += h + 2;
    }
    const scrollHeight = y + TEST_AGENT_PAD_BOTTOM;

    for (const clientHeight of [223, 240, 320, 400, 620]) {
      let scrollTop = 0;
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!;
        scrollTop = computeScrollTopToRevealRow({
          currentScrollTop: scrollTop,
          clientHeight,
          scrollHeight,
          row,
          padTop: TEST_AGENT_PAD_TOP,
          padBottom: TEST_AGENT_PAD_BOTTOM,
        });
        const maxScroll = Math.max(0, scrollHeight - clientHeight);
        assert.ok(scrollTop >= 0 && scrollTop <= maxScroll);
        const clip = computeRowClipMetrics(row, { top: scrollTop, bottom: scrollTop + clientHeight });
        assert.equal(clip.cutTopPx <= SIDEBAR_CLIP_TOLERANCE_PX, true);
        assert.equal(clip.cutBottomPx <= SIDEBAR_CLIP_TOLERANCE_PX, true);
      }

      // First row reachability from bottom.
      assert.equal(
        computeScrollTopToRevealRow({
          currentScrollTop: scrollHeight - clientHeight,
          clientHeight,
          scrollHeight,
          row: rows[0]!,
          padTop: TEST_AGENT_PAD_TOP,
          padBottom: TEST_AGENT_PAD_BOTTOM,
        }),
        Math.max(0, rows[0]!.top - TEST_AGENT_PAD_TOP),
      );
    }

    // Tall row exceeding viewport aligns top cleanly at padTop.
    assert.equal(
      computeScrollTopToRevealRow({
        currentScrollTop: 100,
        clientHeight: 120,
        scrollHeight: 800,
        row: { top: 240, bottom: 420 },
        padTop: TEST_AGENT_PAD_TOP,
        padBottom: TEST_AGENT_PAD_BOTTOM,
      }),
      240 - TEST_AGENT_PAD_TOP,
    );
  });

  test("revealSidebarAgentRow and keyboard onFocus handler reveal obscured items using computed CSS tokens", () => {
    const prevGetComputedStyle = globalThis.getComputedStyle;
    const attrs = new Map<string, string>();
    const blockEl = {
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
    } as unknown as HTMLElement;

    let scrollTop = 220;
    const rowsData = [
      { key: "dev/hc:a1", top: 26, bottom: 86 },
      { key: "dev/hc:a2", top: 120, bottom: 180 },
      { key: "dev/hc:a3", top: 520, bottom: 564 },
    ];
    const rowNodes = rowsData.map((d) => ({
      getAttribute: (k: string) => (k === "data-agent-key" ? d.key : null),
      closest: function () { return this; },
      getBoundingClientRect: () => ({
        top: d.top - scrollTop,
        bottom: d.bottom - scrollTop,
        height: d.bottom - d.top,
      }),
    }));
    const bodyEl = {
      get scrollTop() { return scrollTop; },
      set scrollTop(v: number) { scrollTop = v; },
      clientHeight: 300,
      scrollHeight: 600,
      getBoundingClientRect: () => ({ top: 0, bottom: 300, height: 300 }),
      querySelectorAll: () => rowNodes,
      contains: (node: unknown) => rowNodes.includes(node as (typeof rowNodes)[number]),
    } as unknown as HTMLElement;

    globalThis.getComputedStyle = ((el: HTMLElement) => {
      if (el === blockEl) {
        return {
          minHeight: "84px",
          paddingBottom: "0px",
          getPropertyValue: (name: string) => (name === "--v3-spaces-auto-ratio" ? "0.36" : ""),
        };
      }
      return {
        minHeight: "0px",
        paddingBottom: "12px",
        getPropertyValue: (name: string) => {
          if (name === "--v3-reveal-pad-top") return "4px";
          if (name === "--v3-reveal-pad-bottom") return "12px";
          return "";
        },
      };
    }) as unknown as typeof getComputedStyle;

    try {
      // Returning to clipped top row reveals it cleanly with padTop=4.
      assert.equal(revealSidebarAgentRow(bodyEl, "dev/hc:a1", blockEl), true);
      assert.equal(scrollTop, 22);
      assert.deepEqual(syncBlockScrollEdgeAttrs(blockEl, bodyEl), { canScrollTop: true, canScrollBottom: true });
      assert.equal(revealSidebarAgentRow(bodyEl, "dev/hc:a1", blockEl), false);

      // Keyboard focus on offscreen bottom row reveals it cleanly with padBottom=12.
      const guard = createSidebarScrollGuard();
      const handlers = createSidebarScrollBodyHandlers(
        guard,
        { current: blockEl },
        { current: bodyEl as HTMLDivElement },
      );
      handlers.onFocus({
        target: rowNodes[2],
        currentTarget: bodyEl,
      } as unknown as FocusEvent<HTMLDivElement>);
      assert.equal(scrollTop, 276);
      assert.equal(attrs.get("data-can-scroll-top"), "1");
      assert.equal(attrs.get("data-can-scroll-bottom"), "1");
      guard.dispose();
    } finally {
      globalThis.getComputedStyle = prevGetComputedStyle;
    }
  });
});

// Render both real scrollports. The demo supplies real spaces and host metadata;
// enough independent sessions to fill even a viewport of minimum WCAG targets
// ensures neither list can pass by simply fitting without a scroll.
const sidebarEntry = String.raw`
import {createElement as h} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {Provider} from "@radix-ui/react-tooltip";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import {ToastProvider} from "/src/components/PocketUI";
import {ShellSidebar} from "/src/shell/ShellSidebar";
import {shellStore, openAgentTab} from "/src/shell/shellStore";
import {settingsStore, liveStore} from "/src/lib/store";
import {mockApi, DEMO_URL} from "/src/lib/mock";
import "/src/styles/ui-flagship-polish.css";

const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
window.run = async () => {
  document.documentElement.dataset.calm = "";
  settingsStore.set({server:DEMO_URL, deviceId:"viewer"});
  mockApi.connect();
  const {agents, devices} = liveStore.get();
  const base = Object.values(agents).flat().find(a => devices[a.deviceId]?.online && !a.isShell && a.sessionKey);
  const minTargetPx = 24;
  const sessions = Array.from({length: Math.ceil(innerHeight / minTargetPx)}, (_, index) => ({
    ...base, key:base.key + "-" + index, localId:base.localId + "-" + index,
    sessionKey:base.sessionKey + "-" + index, title:base.title + " " + index
  }));
  liveStore.set({agents:{...agents, [base.deviceId]:[...agents[base.deviceId], ...sessions]}});
  shellStore.set({workbenchMode:"assistant",selectedSpace:null});
  const noop = () => {};
  const root = createRoot(document.querySelector("#test"));
  flushSync(() => root.render(h(Provider,null,h(ToastProvider,null,
    h("div",{className:"v3 is-assistant-mode"},h(ShellSidebar,{
      collapsed:false,canToggle:true,onToggle:noop,onConnectRelay:noop,onPairPhone:noop,
      onNewAgent:noop,onNewSpace:noop,onNewTerminal:noop
    }))))));
  await document.fonts.ready;
  await frame();
  await frame();
};

window.checkBlock = (kind) => {
  const spaces = kind === "spaces";
  const block = document.querySelector(".v3-block-" + kind);
  const body = block.querySelector(".v3-block-body");
  const rows = [...body.querySelectorAll(spaces ? ".v3-row.v3-space" : ".v3-row.v3-agent")];
  const edges = () => [block.dataset.canScrollTop, block.dataset.canScrollBottom];
  const scroll = (offset) => {
    body.scrollTop = offset;
    body.dispatchEvent(new Event("scroll"));
    return edges();
  };
  const focus = (row) => {
    const before = body.scrollTop;
    // Native focus scrolling would hide a missing React onFocus handler.
    row.focus({preventScroll:true});
    const rect = row.getBoundingClientRect();
    const port = body.getBoundingClientRect();
    return {focused:document.activeElement === row, delta:body.scrollTop-before,
            top:rect.top-port.top, bottom:rect.bottom-port.top, height:port.height, edges:edges()};
  };
  const fitElement = spaces ? block : body;
  const fit = parseFloat(fitElement.style.getPropertyValue("--v3-" + kind + "-auto-max-h"));
  const footer = document.querySelector(".v3-footer");
  const bottomGap = footer ? Math.round(footer.getBoundingClientRect().top - body.getBoundingClientRect().bottom) : 0;
  const atTop = scroll(0);
  const atBottom = scroll(body.scrollHeight);
  const first = focus(rows[0]);
  const last = focus(rows.at(-1));
  return {fit, bottomGap, atTop, atBottom, first, last};
};

window.returnToWork = async () => {
  const body = document.querySelector(".v3-block-agents .v3-block-body");
  const target = [...body.querySelectorAll(".v3-agent[data-agent-key]")].at(-1);
  const key = target.dataset.agentKey;
  flushSync(() => {
    openAgentTab(key, "chat", {followSpace:false});
    shellStore.set({workbenchMode:"assistant"});
  });
  await frame();
  body.scrollTop = 0;
  body.dispatchEvent(new Event("scroll"));
  const outside = target.getBoundingClientRect().top >= body.getBoundingClientRect().bottom;
  flushSync(() => shellStore.set({workbenchMode:"work"}));
  await frame();
  const row = [...body.querySelectorAll(".v3-agent[data-agent-key]")].find(el => el.dataset.agentKey === key);
  const rect = row.getBoundingClientRect();
  const port = body.getBoundingClientRect();
  return {outside, top:rect.top-port.top, bottom:rect.bottom-port.top, height:port.height};
};
`;

describe("single-source-of-truth CSS tokens, ShellSidebar readability & WCAG 2.2 contracts", () => {
  const css = readFileSync(resolve(DESKTOP_ROOT, "src/styles/shell.css"), "utf8");

  test("sidebarViewportFit.ts has zero duplicate hardcoded CSS ratio/height/padding constants", (t) => {
    const block = {} as HTMLElement;
    const body = {} as HTMLElement;
    // Vary every input independently of the default stylesheet. An implementation
    // returning its own copy of the current CSS numbers must fail this test.
    const props = new Map<string, string>();
    const previous = globalThis.getComputedStyle;
    t.after(() => { globalThis.getComputedStyle = previous; });
    globalThis.getComputedStyle = (node) => ({
      minHeight: node === block ? props.get("min-height") : "",
      paddingBottom: node === body ? props.get("padding-bottom") : "",
      getPropertyValue(name: string) {
        const owner = name === "--v3-spaces-auto-ratio" ? block : body;
        return node === owner ? props.get(name) ?? "" : "";
      },
    } as CSSStyleDeclaration);
    for (const ratio of [TEST_SPACES_MAX_RATIO, 1 - TEST_SPACES_MAX_RATIO]) {
      const height = Math.floor(TEST_BLOCK_MIN_HEIGHT * ratio);
      const pad = Math.floor(TEST_AGENT_PAD_BOTTOM * ratio);
      props.set("--v3-spaces-auto-ratio", String(ratio));
      props.set("min-height", height + "px");
      props.set("padding-bottom", TEST_SPACES_PAD_BOTTOM + "px");
      props.set("--v3-reveal-pad-top", pad + "px");
      props.set("--v3-reveal-pad-bottom", TEST_AGENT_PAD_BOTTOM - pad + "px");
      assert.deepEqual(readSidebarBlockStyleMetrics(block, body), {
        spacesAutoRatio: ratio, blockMinHeight: height, paddingBottom: TEST_SPACES_PAD_BOTTOM,
        revealPadTop: pad, revealPadBottom: TEST_AGENT_PAD_BOTTOM - pad,
      });
      props.delete("--v3-reveal-pad-bottom");
      assert.equal(readSidebarBlockStyleMetrics(block, body).revealPadBottom, TEST_SPACES_PAD_BOTTOM);
    }
  });

  test("shell.css owns the single source of truth and preserves existing protected contracts", () => {
    assert.match(makeCssBlock(css, ".v3-block"), /--v3-block-min-h:\s*84px;/);
    const spaces = makeCssBlock(css, ".v3-block-spaces");
    assert.match(spaces, /--v3-spaces-auto-ratio:\s*0\.36;/);
    assert.match(spaces, /max-height:\s*var\(--v3-spaces-auto-max-h,\s*calc\(var\(--v3-spaces-auto-ratio\) \* 100%\)\)/);
    assert.match(makeCssBlock(css, ".v3-block-spaces.has-ratio"), /max-height:\s*72%/);
    assert.match(makeCssBlock(css, '.v3-block[data-can-scroll-bottom="0"]::after'), /opacity:\s*0/);

    const spacesBody = makeCssBlock(css, ".v3-block-spaces .v3-block-body");
    assert.match(spacesBody, /--v3-reveal-pad-top:\s*4px;/);
    assert.match(spacesBody, /--v3-reveal-pad-bottom:\s*6px;/);
    assert.match(spacesBody, /overscroll-behavior-y:\s*contain;/);

    assert.match(makeCssBlock(css, ".v3-agent-activity"), /margin-top:\s*0;/);
    assert.match(makeCssBlock(css, ".v3-row.v3-agent.has-activity"), /padding-block:\s*4px;/);

    const agentsBody = makeCssBlock(css, ".v3-block-agents .v3-block-body");
    assert.match(agentsBody, /--v3-reveal-pad-top:\s*4px;/);
    assert.match(agentsBody, /--v3-reveal-pad-bottom:\s*12px;/);
    assert.doesNotMatch(agentsBody, /--v3-agents-auto-max-h/);
    assert.match(agentsBody, /padding-top:\s*0;/);
    assert.match(agentsBody, /padding-bottom:\s*12px;/);
    assert.match(agentsBody, /scroll-padding-top:\s*32px;/);
    assert.match(agentsBody, /scroll-padding-bottom:\s*12px;/);
    assert.match(makeCssBlock(css, ".v3-block-agents .v3-block-body .v3-group-head"), /position:\s*relative;/);
    assert.doesNotMatch(css, /\.v3-block-agents[^}]*:has\(/);
  });

  test("meets WCAG 2.2 SC 2.4.11 focus-not-obscured and SC 2.5.8 target size in sidebar controls", () => {
    assert.match(css, /\.v3-block-spaces\s+\.v3-row\s*\{[^}]*scroll-margin-block:\s*var\(--v3-reveal-pad-top\)\s+var\(--v3-reveal-pad-bottom\);/);
    assert.match(css, /\.v3-block-agents\s+\.v3-block-body\s+\.v3-agent\s*\{[^}]*scroll-margin-block:\s*var\(--v3-reveal-pad-top\)\s+var\(--v3-reveal-pad-bottom\);/);
    assert.match(makeCssBlock(css, ".v3-seg-mini-btn:focus-visible"), /outline:\s*2px solid var\(--v3-accent\)/);
    const headIcon = makeCssBlock(css, ".v3-block-head .v3-icon-btn.small");
    assert.match(headIcon, /min-width:\s*24px/);
    assert.match(headIcon, /min-height:\s*24px/);
    assert.match(makeCssBlock(css, ".v3-seg-mini-btn"), /min-height:\s*24px/);
  });

  test("ShellSidebar delegates scroll/fit/focus cleanly with readable JSX", async (t) => {
    assert.ok(findHeadlessChromeBinary(), "real Chromium is required for scrollport geometry");
    await runRendererProbe(t, {entry:sidebarEntry, entries:["src/shell/ShellSidebar.tsx"]}, async (page) => {
      // The 720p regression viewport must overflow both lists.
      const hdWidth = 1280;
      const hdHeight = 720;
      await page.setViewport(hdWidth, hdHeight);
      // Background CDP pages can change activeElement without delivering focusin.
      // Give this isolated page keyboard focus so React receives real focus events.
      await page.send("Emulation.setFocusEmulationEnabled", {enabled:true});
      assert.equal(await page.evalJson("document.hasFocus()"), true);
      await page.evalJson("run()");
      function assertVisible(row: {top:number; bottom:number; height:number}, label:string) {
        assert.ok(row.bottom > row.top, label + " must have a real hit area");
        assert.ok(row.top >= -SIDEBAR_CLIP_TOLERANCE_PX, label + " clipped at top");
        assert.ok(row.bottom <= row.height + SIDEBAR_CLIP_TOLERANCE_PX, label + " clipped at bottom");
      }
      for (const kind of ["spaces", "agents"]) {
        const state = await page.evalJson(`checkBlock("${kind}")`);
        if (kind === "spaces") {
          assert.ok(state.fit > 0, "spaces must apply auto-fit CSS from the rendered rows");
        } else {
          assert.equal(state.fit, null, "agents body must fill full flex height without dead void cap");
          assert.ok(Math.abs(state.bottomGap) <= 2, `agents body must meet footer with 0px dead void (got ${state.bottomGap}px)`);
        }
        assert.deepEqual(state.atTop, ["0", "1"], kind);
        assert.deepEqual(state.atBottom, ["1", "0"], kind);
        assert.ok(state.first.focused && state.first.delta < 0, kind + " must reveal the first row");
        assert.equal(state.first.edges[1], "1", kind + " must restore bottom fade");
        assertVisible(state.first, kind + " first");
        assert.ok(state.last.focused && state.last.delta > 0, kind + " must reveal the last row");
        assert.equal(state.last.edges[0], "1", kind + " must restore top fade");
        assertVisible(state.last, kind + " last");
      }
      const result = await page.evalJson("returnToWork()");
      assert.ok(result.outside, "active agent must start below the fold");
      assertVisible(result, "active agent after return to work");
    });
  });
});
