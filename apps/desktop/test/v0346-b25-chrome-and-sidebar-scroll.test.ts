/**
 * Permanent deterministic regression & real-Chromium browser verification suite for:
 * - T-065: macOS topbar traffic-light startup/fullscreen synchronization, ProductBrandAvatar
 *   CSS-controlled visibility, and tight top-left spacing across fullscreen & windowed overlay
 *   (expanded & collapsed).
 * - T-066: Sidebar Agent group headers stay static (`position: relative`) during vertical
 *   scrolling and active scroll/wheel suppresses lingering native tooltips & hover state.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TrafficLightMetrics } from "../src/lib/native.ts";
import {
  MACOS_FULLSCREEN_SETTLE_RECHECK_MS,
  TRAFFIC_LIGHT_RESYNC_DEBOUNCE_MS,
  applyTrafficLightMetrics,
  startTrafficLightSync,
  type TrafficLightSyncRoot,
} from "../src/lib/trafficLightSync.ts";
import {
  SIDEBAR_SCROLL_SETTLE_MS,
  createSidebarScrollGuard,
} from "../src/shell/sidebarScrollGuard.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

function createFakeRoot() {
  const attrs = new Map<string, string>();
  const cssVars = new Map<string, string>();
  const root: TrafficLightSyncRoot = {
    setAttribute(name, value) {
      attrs.set(name, value);
    },
    toggleAttribute(name, force) {
      const next = force === undefined ? !attrs.has(name) : Boolean(force);
      if (next) attrs.set(name, "");
      else attrs.delete(name);
      return next;
    },
    style: {
      setProperty(name, value) {
        cssVars.set(name, value);
      },
    },
  };
  return { root, attrs, cssVars };
}

function createFakeTarget() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    hidden: false,
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    emit(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

describe("T-065 — startTrafficLightSync startup fullscreen race, ordering, and re-sync", () => {
  test("attaches listener first, re-queries on listener ready + settle + resize/focus/visibilitychange, and rejects stale query responses", async () => {
    const events: string[] = [];
    const { root, attrs, cssVars } = createFakeRoot();
    const fakeWin = createFakeTarget();
    const fakeDoc = createFakeTarget();

    const resolvers: Array<(m: TrafficLightMetrics) => void> = [];
    let pushHandler: ((m: TrafficLightMetrics) => void) | null = null;
    let readyHandler: (() => void) | undefined;
    let unlistenCalled = 0;

    const scheduled: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let nextTimerId = 1;
    (globalThis as Record<string, unknown>).setTimeout = (fn: () => void, ms = 0) => {
      const entry = { id: nextTimerId++, fn, ms, cleared: false };
      scheduled.push(entry);
      return entry.id;
    };
    (globalThis as Record<string, unknown>).clearTimeout = (id: number) => {
      const entry = scheduled.find((e) => e.id === id);
      if (entry) entry.cleared = true;
    };

    try {
      const dispose = startTrafficLightSync({
        root,
        win: fakeWin as unknown as Window,
        doc: fakeDoc as unknown as Document,
        queryMetrics: () => {
          events.push("query");
          return new Promise<TrafficLightMetrics>((resolve) => {
            resolvers.push(resolve);
          });
        },
        onMetrics: (cb, onReady) => {
          events.push("listen");
          pushHandler = cb;
          readyHandler = onReady;
          return () => {
            unlistenCalled += 1;
          };
        },
      });

      assert.equal(attrs.get("data-titlebar"), "overlay");
      assert.deepEqual(events, ["listen", "query"], "listener must register before initial query");
      assert.equal(resolvers.length, 1);

      // Post-startup settle timer is scheduled at MACOS_FULLSCREEN_SETTLE_RECHECK_MS.
      const settleEntry = scheduled.find((e) => e.ms === MACOS_FULLSCREEN_SETTLE_RECHECK_MS && !e.cleared);
      assert.ok(settleEntry, "expected post-startup fullscreen settle recheck timer");

      // Async listener attaches -> triggers immediate post-attach re-query (#2).
      readyHandler?.();
      assert.equal(resolvers.length, 2, "listener ready must trigger fresh query");

      // Push event arrives with authoritative fullscreen=true BEFORE query #1/#2 settle.
      pushHandler?.({ supported: true, fullscreen: true, safeLeft: 14, safeTop: 0 });
      assert.equal(attrs.has("data-fullscreen"), true);
      assert.equal(cssVars.get("--tl-safe-left"), "14px");
      assert.equal(cssVars.get("--safe-top"), "0px");

      // Stale query #1 resolves late with pre-animation windowed fallback -> MUST NOT clobber fullscreen!
      resolvers[0]!({ supported: true, fullscreen: false, safeLeft: 88, safeTop: 38 });
      await Promise.resolve();
      assert.equal(attrs.has("data-fullscreen"), true, "stale early query must never revert fullscreen");
      assert.equal(cssVars.get("--tl-safe-left"), "14px");

      // Settle timer fires -> triggers query #3 which confirms fullscreen=true.
      settleEntry.fn();
      assert.equal(resolvers.length, 3);
      resolvers[2]!({ supported: true, fullscreen: true, safeLeft: 14, safeTop: 0 });
      await Promise.resolve();
      assert.equal(attrs.has("data-fullscreen"), true);

      // Resize + focus bursts debounce into a single query (#4) at TRAFFIC_LIGHT_RESYNC_DEBOUNCE_MS.
      fakeWin.emit("resize");
      fakeWin.emit("focus");
      const activeDebounces = scheduled.filter((e) => e.ms === TRAFFIC_LIGHT_RESYNC_DEBOUNCE_MS && !e.cleared);
      assert.equal(activeDebounces.length, 1);
      activeDebounces[0]!.fn();
      assert.equal(resolvers.length, 4);
      resolvers[3]!({ supported: true, fullscreen: false, safeLeft: 87, safeTop: 38 });
      await Promise.resolve();
      assert.equal(attrs.has("data-fullscreen"), false);
      assert.equal(cssVars.get("--tl-safe-left"), "87px");
      assert.equal(cssVars.get("--safe-top"), "38px");

      // visibilitychange only re-syncs when visible (not hidden).
      fakeDoc.hidden = true;
      fakeDoc.emit("visibilitychange");
      assert.equal(scheduled.filter((e) => e.ms === TRAFFIC_LIGHT_RESYNC_DEBOUNCE_MS && !e.cleared).length, 1);
      fakeDoc.hidden = false;
      fakeDoc.emit("visibilitychange");
      const visDebounce = scheduled.filter((e) => e.ms === TRAFFIC_LIGHT_RESYNC_DEBOUNCE_MS && !e.cleared).at(-1)!;
      visDebounce.fn();
      assert.equal(resolvers.length, 5);

      // Unsupported payload is safely ignored.
      applyTrafficLightMetrics(root, { supported: false, fullscreen: true, safeLeft: 0, safeTop: 0 });
      assert.equal(attrs.has("data-fullscreen"), false);
      assert.equal(cssVars.get("--tl-safe-left"), "87px");

      // Dispose removes all listeners, clears pending timers, and ignores late query #5.
      dispose();
      assert.equal(unlistenCalled, 1);
      assert.equal(fakeWin.listenerCount("resize"), 0);
      assert.equal(fakeWin.listenerCount("focus"), 0);
      assert.equal(fakeDoc.listenerCount("visibilitychange"), 0);
      resolvers[4]!({ supported: true, fullscreen: true, safeLeft: 14, safeTop: 0 });
      await Promise.resolve();
      assert.equal(attrs.has("data-fullscreen"), false, "disposed sync must ignore late responses");
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});

describe("T-066 — createSidebarScrollGuard suppresses lingering tooltips & hover state on scroll/wheel", () => {
  test("stashes & removes [title] on scroll start once, fires onScrollStart, restores cleanly on settle and pointerdown", () => {
    const rowAttrs = new Map<string, string>([["title", "Audio Recording Analysis And Logic Review"]]);
    const chipAttrs = new Map<string, string>([["title", "MacBook Pro"]]);
    const makeNode = (map: Map<string, string>) => ({
      isConnected: true,
      getAttribute: (k: string) => map.get(k) ?? null,
      hasAttribute: (k: string) => map.has(k),
      setAttribute: (k: string, v: string) => { map.set(k, v); },
      removeAttribute: (k: string) => { map.delete(k); },
    });
    const rowNode = makeNode(rowAttrs);
    const chipNode = makeNode(chipAttrs);

    let queryCalls = 0;
    const containerAttrs = new Map<string, string>();
    const container = {
      scrollHeight: 900,
      clientHeight: 300,
      getAttribute: (k: string) => containerAttrs.get(k) ?? null,
      hasAttribute: (k: string) => containerAttrs.has(k),
      setAttribute: (k: string, v: string) => { containerAttrs.set(k, v); },
      removeAttribute: (k: string) => { containerAttrs.delete(k); },
      querySelectorAll: (sel: string) => {
        assert.equal(sel, "[title]");
        queryCalls += 1;
        return [rowNode, chipNode].filter((n) => n.hasAttribute("title"));
      },
    } as unknown as HTMLElement;

    const scheduled: Array<{ id: number; fn: () => void; cleared: boolean }> = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let nextId = 1;
    (globalThis as Record<string, unknown>).setTimeout = (fn: () => void) => {
      const entry = { id: nextId++, fn, cleared: false };
      scheduled.push(entry);
      return entry.id;
    };
    (globalThis as Record<string, unknown>).clearTimeout = (id: number) => {
      const found = scheduled.find((e) => e.id === id);
      if (found) found.cleared = true;
    };

    try {
      let scrollStarts = 0;
      const guard = createSidebarScrollGuard(SIDEBAR_SCROLL_SETTLE_MS, () => {
        scrollStarts += 1;
      });

      // Vertical wheel immediately dismisses active tooltips before rows move under cursor.
      guard.onWheel(container, 18);
      assert.equal(guard.isScrolling(), true);
      assert.equal(scrollStarts, 1);
      assert.equal(queryCalls, 1);
      assert.equal(rowAttrs.has("title"), false, "row title must be suppressed during scroll");
      assert.equal(chipAttrs.has("title"), false, "child chip title must be suppressed during scroll");

      // Subsequent 30 rapid scroll frames perform ZERO redundant DOM sweeps or callbacks.
      for (let i = 0; i < 30; i += 1) guard.onScroll(container);
      assert.equal(scrollStarts, 1);
      assert.equal(queryCalls, 1);

      // Settle timer restores all titles faithfully.
      const pending = scheduled.filter((e) => !e.cleared);
      assert.equal(pending.length, 1);
      pending[0]!.fn();
      assert.equal(guard.isScrolling(), false);
      assert.equal(rowAttrs.get("title"), "Audio Recording Analysis And Logic Review");
      assert.equal(chipAttrs.get("title"), "MacBook Pro");

      // Pointerdown releases immediately and restores titles without waiting for settle.
      guard.onScroll(container);
      assert.equal(rowAttrs.has("title"), false);
      guard.onPointerDown(container);
      assert.equal(guard.isScrolling(), false);
      assert.equal(rowAttrs.get("title"), "Audio Recording Analysis And Logic Review");
      assert.equal(chipAttrs.get("title"), "MacBook Pro");

      // Wheel over non-scrollable container (scrollHeight <= clientHeight) is a no-op.
      const shortContainer = { ...container, scrollHeight: 200, clientHeight: 300 } as unknown as HTMLElement;
      guard.onWheel(shortContainer, 24);
      assert.equal(guard.isScrolling(), false);

      guard.dispose();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});

describe("Real Headless Chromium Browser Verification — T-065 Top-Left Chrome & T-066 Static Group Header + Tooltip Suppression (Light & Dark)", () => {
  const entry = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ProductBrandAvatar } from "/src/components/ProductBrandAvatar.tsx";
import { createSidebarScrollGuard } from "/src/shell/sidebarScrollGuard.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/ui-flagship-polish.css";

const h = React.createElement;
const host = document.getElementById("test");
host.style.height = "720px";
host.style.width = "100%";
const root = createRoot(host);
const frame = () => new Promise((r) => requestAnimationFrame(r));

function ShellChromeHarness({ collapsed }) {
  const guardRef = React.useRef(null);
  if (!guardRef.current) guardRef.current = createSidebarScrollGuard(140);
  React.useEffect(() => () => guardRef.current?.dispose(), []);

  return h("div", { className: "v3" + (collapsed ? " collapsed" : ""), style: { width: "100%", height: "100%", "--v3-sidebar-w": "268px" } },
    h("aside", { className: "v3-sidebar", id: "probe-sidebar" },
      h("div", { className: "v3-brand", id: "probe-brand" },
        collapsed ? null : h("div", { className: "v3-brand-name", id: "probe-brand-name" },
          h(ProductBrandAvatar, { size: 20, radius: 5, testId: "sidebar-product-brand-avatar" }),
          h("span", { className: "truncate", id: "probe-brand-text" }, "Atmamis"),
        ),
        h("button", { type: "button", className: "v3-icon-btn v3-brand-search", id: "probe-search-btn", "aria-label": "search" }, "S"),
        h("button", { type: "button", className: "v3-icon-btn", id: "probe-toggle-btn", "aria-label": "toggle" }, "T"),
      ),
      h("div", { className: "v3-lists" },
        h("section", { className: "v3-block v3-block-agents", id: "probe-agents-block", style: { flex: "1 1 auto", minHeight: "320px" } },
          h("div", { className: "v3-block-head" }, h("span", null, "Agent"), h("span", { className: "v3-count v3-sec-count" }, "42")),
          h("div", {
            className: "v3-block-body",
            id: "probe-agents-body",
            onScroll: (e) => guardRef.current.onScroll(e.currentTarget),
            onPointerDown: (e) => guardRef.current.onPointerDown(e.currentTarget),
          },
            h("div", null,
              h("button", { type: "button", className: "v3-group-head", id: "probe-group-head-idle" },
                h("span", { className: "truncate" }, "空闲"),
                h("span", { className: "v3-count" }, "42"),
              ),
              ...Array.from({ length: 24 }, (_, idx) =>
                h("div", { key: idx, className: "v3-agent-swarm-group" },
                  h("div", {
                    className: "v3-row v3-agent",
                    id: "probe-agent-row-" + idx,
                    title: "Audio Recording Analysis And Logic Review #" + idx,
                  },
                    h("span", { className: "v3-row-label truncate" }, "Agent Row #" + idx),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
    h("div", { className: "v3-work" },
      h("div", { className: "v3-tabs" + (collapsed ? " lights" : ""), id: "probe-tabs" },
        h("div", { className: "v3-tab-scroll" },
          h("div", { className: "v3-tab on", id: "probe-first-tab", style: { padding: "0 10px", height: "28px", display: "inline-flex", alignItems: "center" } }, "Refactor"),
        ),
      ),
    ),
  );
}

window.run = async ({ theme, overlay, fullscreen, safeLeft, collapsed }) => {
  const docEl = document.documentElement;
  docEl.setAttribute("data-theme", theme);
  if (overlay) docEl.setAttribute("data-titlebar", "overlay");
  else docEl.removeAttribute("data-titlebar");
  docEl.toggleAttribute("data-fullscreen", Boolean(fullscreen));
  docEl.style.setProperty("--tl-safe-left", safeLeft + "px");
  docEl.style.setProperty("--safe-top", fullscreen ? "0px" : "38px");

  flushSync(() => root.render(h(ShellChromeHarness, { key: theme + "-" + collapsed, collapsed })));
  await frame();
  await frame();

  const sidebar = document.getElementById("probe-sidebar");
  const brand = document.getElementById("probe-brand");
  const brandText = document.getElementById("probe-brand-text");
  const brandImg = document.querySelector('[data-testid="sidebar-product-brand-avatar"]');
  const searchBtn = document.getElementById("probe-search-btn");
  const toggleBtn = document.getElementById("probe-toggle-btn");
  const tabs = document.getElementById("probe-tabs");
  const firstTab = document.getElementById("probe-first-tab");
  const head = document.getElementById("probe-group-head-idle");
  const body = document.getElementById("probe-agents-body");
  const row0 = document.getElementById("probe-agent-row-0");

  const sidebarRect = sidebar.getBoundingClientRect();
  const brandRect = brand.getBoundingClientRect();
  const brandTextRect = brandText ? brandText.getBoundingClientRect() : null;
  const brandImgRect = brandImg ? brandImg.getBoundingClientRect() : null;
  const searchRect = searchBtn.getBoundingClientRect();
  const toggleRect = toggleBtn.getBoundingClientRect();
  const tabsRect = tabs.getBoundingClientRect();
  const firstTabRect = firstTab.getBoundingClientRect();

  // Verify T-066 scroll behavior & tooltip suppression on expanded view
  let scrollResult = null;
  if (!collapsed && head && body && row0) {
    body.scrollTop = 0;
    await frame();
    const headStyle = getComputedStyle(head);
    const headTopBefore = head.getBoundingClientRect().top;
    const titleBefore = row0.getAttribute("title");
    body.scrollTop = 160;
    body.dispatchEvent(new Event("scroll"));
    await frame();
    const headTopAfter = head.getBoundingClientRect().top;
    const titleDuringScroll = row0.getAttribute("title");
    const scrollingAttrDuring = body.getAttribute("data-scrolling");
    await new Promise((r) => setTimeout(r, 200));
    const titleAfterSettle = row0.getAttribute("title");
    const scrollingAttrAfter = body.getAttribute("data-scrolling");
    scrollResult = {
      headPosition: headStyle.position,
      headTopBefore,
      headTopAfter,
      headScrollDelta: Math.round(headTopBefore - headTopAfter),
      titleBefore,
      titleDuringScroll,
      scrollingAttrDuring,
      titleAfterSettle,
      scrollingAttrAfter,
    };
  }

  return {
    sidebarWidth: sidebarRect.width,
    brandRect: { left: brandRect.left, right: brandRect.right, width: brandRect.width, height: brandRect.height },
    brandTextLeft: brandTextRect ? brandTextRect.left : null,
    brandImgInlineDisplay: brandImg ? brandImg.style.display : null,
    brandImgComputedDisplay: brandImg ? getComputedStyle(brandImg).display : null,
    brandImgLeft: brandImgRect ? brandImgRect.left : null,
    searchRect: { left: searchRect.left, right: searchRect.right, width: searchRect.width },
    toggleRect: { left: toggleRect.left, right: toggleRect.right, width: toggleRect.width },
    tabsLeft: tabsRect.left,
    firstTabLeft: firstTabRect.left,
    scrollResult,
  };
};
`;

  test("Light & Dark Chromium acceptance: fullscreen/windowed expanded & collapsed top-left geometry + ProductBrandAvatar + static group header + scroll tooltip suppression", async (t) => {
    await runRendererProbe(
      t,
      {
        entry,
        entries: [
          "src/components/ProductBrandAvatar.tsx",
          "src/shell/sidebarScrollGuard.ts",
        ],
      },
      async (page) => {
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: 1280,
          height: 760,
          deviceScaleFactor: 1,
          mobile: false,
        });

        for (const theme of ["light", "dark"] as const) {
          // 1) Fullscreen + Expanded: zero 88px dead gap, avatar visible flush-left (<= 16px)
          const fsExpanded = await page.evalJson(
            `window.run(${JSON.stringify({ theme, overlay: true, fullscreen: true, safeLeft: 14, collapsed: false })})`,
          );
          assert.equal(fsExpanded.brandImgInlineDisplay, "", `[${theme}] ProductBrandAvatar must not set inline display style`);
          assert.equal(fsExpanded.brandImgComputedDisplay, "block", `[${theme}] fullscreen expanded brand avatar must be visible`);
          assert.ok(fsExpanded.brandImgLeft >= 10 && fsExpanded.brandImgLeft <= 16, `[${theme}] fullscreen brand avatar left=${fsExpanded.brandImgLeft} must be flush-left (~12px, zero 88px dead gap)`);
          assert.ok(fsExpanded.brandTextLeft < 48, `[${theme}] fullscreen Atmamis text left=${fsExpanded.brandTextLeft} must have no oversized blank gap`);

          // T-066 assertions in same real-browser DOM
          assert.ok(fsExpanded.scrollResult, "expected scrollResult on expanded sidebar");
          assert.equal(fsExpanded.scrollResult.headPosition, "relative", `[${theme}] .v3-group-head must be position: relative (never sticky)`);
          assert.ok(
            fsExpanded.scrollResult.headScrollDelta >= 150 && fsExpanded.scrollResult.headScrollDelta <= 170,
            `[${theme}] scrolling 160px must move .v3-group-head up by ~160px (got ${fsExpanded.scrollResult.headScrollDelta}px)`,
          );
          assert.equal(fsExpanded.scrollResult.titleBefore, "Audio Recording Analysis And Logic Review #0");
          assert.equal(fsExpanded.scrollResult.scrollingAttrDuring, "1");
          assert.equal(fsExpanded.scrollResult.titleDuringScroll, null, `[${theme}] native title tooltip must be suppressed while scrolling`);
          assert.equal(fsExpanded.scrollResult.scrollingAttrAfter, null);
          assert.equal(fsExpanded.scrollResult.titleAfterSettle, "Audio Recording Analysis And Logic Review #0", `[${theme}] native title tooltip must restore cleanly after scroll settles`);

          // 2) Fullscreen + Collapsed: toggle centered in 48px rail, tabs start immediately right of rail (zero ~116px dead gap)
          const fsCollapsed = await page.evalJson(
            `window.run(${JSON.stringify({ theme, overlay: true, fullscreen: true, safeLeft: 14, collapsed: true })})`,
          );
          assert.equal(fsCollapsed.sidebarWidth, 48, `[${theme}] fullscreen collapsed sidebar rail must be 48px`);
          assert.equal(fsCollapsed.brandRect.left, 0);
          assert.ok(fsCollapsed.brandRect.width >= 47 && fsCollapsed.brandRect.width <= 48, `[${theme}] fullscreen collapsed brand (width=${fsCollapsed.brandRect.width}) must fit inside 48px rail`);
          const brandCenterX = fsCollapsed.brandRect.left + fsCollapsed.brandRect.width / 2;
          assert.ok(
            Math.abs((fsCollapsed.toggleRect.left + fsCollapsed.toggleRect.right) / 2 - brandCenterX) <= 1,
            `[${theme}] fullscreen collapsed toggle button must be centered in rail`,
          );
          assert.equal(fsCollapsed.tabsLeft, 48);
          assert.ok(
            fsCollapsed.firstTabLeft >= 56 && fsCollapsed.firstTabLeft <= 64,
            `[${theme}] fullscreen collapsed first tab left=${fsCollapsed.firstTabLeft} must sit immediately beside 48px rail (zero leftover traffic-light offset)`,
          );

          // 3) Windowed Overlay + Expanded (macOS Tahoe safeLeft=87): ProductBrandAvatar obeys CSS display:none, Atmamis sits tight after traffic lights
          const winExpanded = await page.evalJson(
            `window.run(${JSON.stringify({ theme, overlay: true, fullscreen: false, safeLeft: 87, collapsed: false })})`,
          );
          assert.equal(winExpanded.brandImgInlineDisplay, "");
          assert.equal(winExpanded.brandImgComputedDisplay, "none", `[${theme}] windowed overlay must hide brand avatar via CSS (not overridden by inline style)`);
          assert.ok(
            winExpanded.brandTextLeft >= 78 && winExpanded.brandTextLeft <= 88,
            `[${theme}] windowed overlay expanded Atmamis left=${winExpanded.brandTextLeft} must sit tightly right after traffic lights`,
          );

          // 4) Windowed Overlay + Collapsed (macOS Tahoe safeLeft=87): zero overlap between controls/divider and first tab, tight symmetrical gap
          const winCollapsed = await page.evalJson(
            `window.run(${JSON.stringify({ theme, overlay: true, fullscreen: false, safeLeft: 87, collapsed: true })})`,
          );
          assert.ok(
            winCollapsed.searchRect.left >= 78 && winCollapsed.searchRect.left <= 88,
            `[${theme}] windowed collapsed search icon left=${winCollapsed.searchRect.left} must align with expanded brand axis`,
          );
          assert.ok(
            winCollapsed.brandRect.right <= winCollapsed.firstTabLeft,
            `[${theme}] collapsed brand controls (right=${winCollapsed.brandRect.right}) must never overlap first tab (left=${winCollapsed.firstTabLeft})`,
          );
          const gapAfterBrand = winCollapsed.firstTabLeft - winCollapsed.brandRect.right;
          assert.ok(
            gapAfterBrand >= 0 && gapAfterBrand <= 10,
            `[${theme}] windowed collapsed gap between brand divider & first tab (${gapAfterBrand}px) must stay tight and symmetrical`,
          );
        }
      },
    );
  });
});
