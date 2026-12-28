/**
 * Permanent deterministic regression & real-browser verification suite for T-039:
 * Zero vertical scroll flicker across Desktop/H5 Assistant, H5 Hero, H5 Sessions Hub,
 * Desktop Sidebar, and Desktop/H5 Terminal surfaces.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import {
  ASSISTANT_SCROLL_AT_BOTTOM_EPSILON_PX,
  ASSISTANT_SCROLL_PIN_THRESHOLD_PX,
  beginInstantProgrammaticScroll,
  clearProgrammaticScrollLatch,
  consumeProgrammaticScrollEcho,
  createInitialScrollIntentSnapshot,
  evaluateAssistantScrollTransition,
  isPointerInScrollbarTrack,
} from "../src/lib/assistantScrollFocus.ts";
import {
  PHONE_HERO_COMPACT_ENTER_PX,
  PHONE_HERO_COMPACT_EXIT_PX,
  QUEUE_PILL_HIDE_HYSTERESIS_PX,
  QUEUE_PILL_SHOW_HYSTERESIS_PX,
  computeQueuePillCompensatedScrollTop,
  evaluateQueuePillVisibility,
  nextPhoneHeroCompactState,
} from "../src/mobile/mobileScrollHysteresis.ts";
import {
  SIDEBAR_SCROLL_SETTLE_MS,
  createSidebarScrollGuard,
} from "../src/shell/sidebarScrollGuard.ts";
import {
  TERMINAL_BACKING_SCROLL_SETTLE_MS,
  createTerminalBacking,
} from "../src/lib/terminalFrameHandoff.ts";
import { reconcileTerminalBottomSticky } from "../src/lib/terminalScroll.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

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

describe("Group 1 — Assistant scroll state machine: zero +70px teleports, zero upward snap-back, reliable programmatic latch", () => {
  test("downward scroll through 72px near-bottom band NEVER teleports and only re-pins at true bottom (<= 4px)", () => {
    const scrollHeight = 14_736;
    const clientHeight = 600;
    const maxTop = scrollHeight - clientHeight; // 14136
    let pinned = false;
    let prevTop = maxTop - 112; // dist = 112

    for (let step = 1; step <= 8; step += 1) {
      const top = Math.min(maxTop, prevTop + 14);
      const dist = maxTop - top;
      const res = evaluateAssistantScrollTransition({
        wasPinned: pinned,
        prevScrollTop: prevTop,
        prevScrollHeight: scrollHeight,
        prevClientHeight: clientHeight,
        scrollTop: top,
        scrollHeight,
        clientHeight,
        hasUpwardUserIntent: false,
        isProgrammatic: false,
      });
      assert.equal(res.shouldRestoreBottom, false, `step ${step} (dist=${dist}): must NEVER teleport during downward scroll`);
      if (dist > ASSISTANT_SCROLL_AT_BOTTOM_EPSILON_PX) {
        assert.equal(res.pinned, false, `step ${step} (dist=${dist}): must stay unpinned above ${ASSISTANT_SCROLL_AT_BOTTOM_EPSILON_PX}px`);
      } else {
        assert.equal(res.pinned, true, `step ${step} (dist=${dist}): reaching true bottom must re-pin cleanly`);
      }
      pinned = res.pinned;
      prevTop = res.nextRecordedScrollTop;
    }
    assert.equal(pinned, true);
  });

  test("short-overflow thread (maxScroll=64px) scrolls smoothly without +49.5px teleport", () => {
    const clientHeight = 700;
    const scrollHeight = 764;
    let pinned = false;
    let prevTop = 0;
    for (const top of [14, 28, 42, 56, 60, 64]) {
      const res = evaluateAssistantScrollTransition({
        wasPinned: pinned,
        prevScrollTop: prevTop,
        prevScrollHeight: scrollHeight,
        prevClientHeight: clientHeight,
        scrollTop: top,
        scrollHeight,
        clientHeight,
        hasUpwardUserIntent: false,
        isProgrammatic: false,
      });
      assert.equal(res.shouldRestoreBottom, false, `short overflow top=${top} must never teleport`);
      pinned = res.pinned;
      prevTop = res.nextRecordedScrollTop;
    }
    assert.equal(pinned, true);
  });

  test("10/10 overlay scrollbar drag steps, 6/6 gentle upward ticks, and post-180ms upward inertia unpin with ZERO snap-back", () => {
    const scrollHeight = 13_241;
    const clientHeight = 600;
    const maxTop = scrollHeight - clientHeight; // 12641

    // 1) 10/10 macOS overlay scrollbar drag steps without DOM upward intent (layout unchanged)
    let pinned = true;
    let prevTop = maxTop;
    for (let i = 1; i <= 10; i += 1) {
      const top = maxTop - i * 80;
      const res = evaluateAssistantScrollTransition({
        wasPinned: pinned,
        prevScrollTop: prevTop,
        prevScrollHeight: scrollHeight,
        prevClientHeight: clientHeight,
        scrollTop: top,
        scrollHeight,
        clientHeight,
        hasUpwardUserIntent: false,
        isProgrammatic: false,
      });
      assert.equal(res.pinned, false, `drag step ${i}: must unpin immediately`);
      assert.equal(res.shouldRestoreBottom, false, `drag step ${i}: must NEVER snap back to bottom`);
      assert.equal(res.nextRecordedScrollTop, top);
      pinned = res.pinned;
      prevTop = res.nextRecordedScrollTop;
    }

    // 2) Post-180ms touch/wheel upward inertia (12641 -> 12611, hasUpwardUserIntent=false, layout unchanged)
    const inertia = evaluateAssistantScrollTransition({
      wasPinned: true,
      prevScrollTop: maxTop,
      prevScrollHeight: scrollHeight,
      prevClientHeight: clientHeight,
      scrollTop: maxTop - 30,
      scrollHeight,
      clientHeight,
      hasUpwardUserIntent: false,
      isProgrammatic: false,
    });
    assert.equal(inertia.pinned, false);
    assert.equal(inertia.shouldRestoreBottom, false);

    // 3) isPointerInScrollbarTrack detects both classic gutter and macOS overlay scrollbar right edge
    const classicEl = {
      offsetWidth: 800,
      clientWidth: 785,
      getBoundingClientRect: () => ({ right: 800, width: 800 } as DOMRect),
    };
    assert.equal(isPointerInScrollbarTrack(classicEl, 792, 792), true);
    assert.equal(isPointerInScrollbarTrack(classicEl, 400, 400), false);

    const overlayEl = {
      offsetWidth: 800,
      clientWidth: 800,
      getBoundingClientRect: () => ({ right: 800, width: 800 } as DOMRect),
    };
    assert.equal(isPointerInScrollbarTrack(overlayEl, 790, 790), true);
    assert.equal(isPointerInScrollbarTrack(overlayEl, 500, 500), false);
  });

  test("expected-target programmatic scroll latch survives async scroll echo without swallowing user scroll", () => {
    const intent = createInitialScrollIntentSnapshot();
    beginInstantProgrammaticScroll(intent, 2400);
    // Matching async scroll echo is recognized once and immediately disarms the latch
    assert.equal(consumeProgrammaticScrollEcho(intent, 2400.5), true);
    assert.equal(consumeProgrammaticScrollEcho(intent, 2400.5), false);

    // If the user displaces scrollTop before the programmatic echo arrives, user scroll wins immediately
    beginInstantProgrammaticScroll(intent, 2400);
    assert.equal(consumeProgrammaticScrollEcho(intent, 2320), false);
    assert.equal(intent.pendingProgrammaticTargetTop, null);

    clearProgrammaticScrollLatch(intent);
  });

  test("300-run seeded PBT: zero teleports during downward glides and zero snap-backs on unchanging-layout upward drags", () => {
    const rng = createMulberry32(0x0346_b211);
    for (let run = 0; run < 300; run += 1) {
      const clientHeight = 420 + Math.floor(rng() * 480);
      let scrollHeight = clientHeight + 60 + Math.floor(rng() * 3000);
      let prevHeight = scrollHeight;
      let pinned = true;
      let scrollTop = scrollHeight - clientHeight;
      let prevTop = scrollTop;

      for (let step = 0; step < 30; step += 1) {
        const action = Math.floor(rng() * 4);
        if (action === 0) {
          // User drags or inertia-glides upward with unchanged layout (even without upward intent flag)
          const maxTop = scrollHeight - clientHeight;
          const nextTop = Math.max(0, scrollTop - (5 + Math.floor(rng() * 140)));
          if (nextTop < Math.min(prevTop, maxTop) - 1) {
            const res = evaluateAssistantScrollTransition({
              wasPinned: pinned,
              prevScrollTop: prevTop,
              prevScrollHeight: prevHeight,
              prevClientHeight: clientHeight,
              scrollTop: nextTop,
              scrollHeight,
              clientHeight,
              hasUpwardUserIntent: false,
              isProgrammatic: false,
            });
            assert.equal(res.pinned, false, `run=${run} step=${step}: unchanged-layout upward scroll must unpin`);
            assert.equal(res.shouldRestoreBottom, false, `run=${run} step=${step}: must never snap back`);
            pinned = res.pinned;
            scrollTop = nextTop;
            prevTop = res.nextRecordedScrollTop;
          }
        } else if (action === 1 && !pinned) {
          // Gentle downward scroll step — must NEVER teleport
          const maxTop = scrollHeight - clientHeight;
          const nextTop = Math.min(maxTop, scrollTop + (6 + Math.floor(rng() * 24)));
          const res = evaluateAssistantScrollTransition({
            wasPinned: pinned,
            prevScrollTop: prevTop,
            prevScrollHeight: prevHeight,
            prevClientHeight: clientHeight,
            scrollTop: nextTop,
            scrollHeight,
            clientHeight,
            hasUpwardUserIntent: false,
            isProgrammatic: false,
          });
          assert.equal(res.shouldRestoreBottom, false, `run=${run} step=${step}: downward scroll must never teleport`);
          if (maxTop - nextTop > ASSISTANT_SCROLL_AT_BOTTOM_EPSILON_PX) {
            assert.equal(res.pinned, false, `run=${run} step=${step}: must not prematurely re-pin at dist=${maxTop - nextTop}`);
          }
          pinned = res.pinned;
          scrollTop = nextTop;
          prevTop = res.nextRecordedScrollTop;
        } else if (action === 2) {
          // Content grows while pinned (shrink-then-grow race)
          const oldH = scrollHeight;
          scrollHeight += 20 + Math.floor(rng() * 120);
          const res = evaluateAssistantScrollTransition({
            wasPinned: pinned,
            prevScrollTop: prevTop,
            prevScrollHeight: oldH,
            prevClientHeight: clientHeight,
            scrollTop,
            scrollHeight,
            clientHeight,
            hasUpwardUserIntent: false,
            isProgrammatic: false,
          });
          if (pinned) {
            assert.equal(res.pinned, true, `run=${run} step=${step}: content growth while pinned must stay pinned`);
            scrollTop = scrollHeight - clientHeight;
          }
          pinned = res.pinned;
          prevTop = res.nextRecordedScrollTop;
          prevHeight = scrollHeight;
        } else {
          // Keep prevHeight synced on steady frames
          prevHeight = scrollHeight;
        }
        assert.ok(ASSISTANT_SCROLL_PIN_THRESHOLD_PX > ASSISTANT_SCROLL_AT_BOTTOM_EPSILON_PX);
      }
    }
  });
});

describe("Group 2 & Group 3 — H5 Hero pure-GPU compact hysteresis & Sessions Hub zero-jump queue pill", () => {
  test("nextPhoneHeroCompactState uses constant hysteresis thresholds without oscillating inside [26, 72]", () => {
    assert.equal(PHONE_HERO_COMPACT_ENTER_PX, 72);
    assert.equal(PHONE_HERO_COMPACT_EXIT_PX, 26);

    let compact = false;
    assert.equal(compact = nextPhoneHeroCompactState(compact, 50), false);
    assert.equal(compact = nextPhoneHeroCompactState(compact, 72), false);
    assert.equal(compact = nextPhoneHeroCompactState(compact, 73), true);

    // Oscillating between 26..72 keeps compact=true without strobing
    for (const d of [60, 40, 26, 55, 70, 30]) {
      assert.equal(compact = nextPhoneHeroCompactState(compact, d), true);
    }
    assert.equal(compact = nextPhoneHeroCompactState(compact, 25), false);
    for (const d of [30, 50, 72, 40]) {
      assert.equal(compact = nextPhoneHeroCompactState(compact, d), false);
    }
  });

  test("H5 Sessions queue pill asymmetric hysteresis eliminates ±12px strobing and scrollTop compensation preserves 0px anchor Y", () => {
    assert.equal(QUEUE_PILL_SHOW_HYSTERESIS_PX, 16);
    assert.equal(QUEUE_PILL_HIDE_HYSTERESIS_PX, 24);

    // Crossing scrollTop=58 downward only shows once queueBottom <= 42
    let visible = false;
    assert.equal(visible = evaluateQueuePillVisibility(visible, 58, 58), false);
    assert.equal(visible = evaluateQueuePillVisibility(visible, 43, 58), false);
    assert.equal(visible = evaluateQueuePillVisibility(visible, 42, 58), true);

    // Oscillating ±12px around the boundary (queueBottom in 46..70) causes 0 toggles
    for (const qb of [46, 58, 70, 52, 68, 81]) {
      assert.equal(visible = evaluateQueuePillVisibility(visible, qb, 58), true, `queueBottom=${qb} must stay visible inside hysteresis band`);
    }
    // Only hides once queueBottom >= 58 + 24 = 82
    assert.equal(visible = evaluateQueuePillVisibility(visible, 82, 58), false);

    // 200-run seeded proof of exact 0.00px visual anchor invariant on mount & unmount
    const rng = createMulberry32(0x0346_b212);
    for (let i = 0; i < 200; i += 1) {
      const s0 = 48 + Math.floor(rng() * 40);
      const pillH = 28 + Math.floor(rng() * 20);
      const anchorContentY = 400 + Math.floor(rng() * 800);
      const t0 = 180 + Math.floor(rng() * 600);

      const visualBeforeShow = s0 + anchorContentY - t0;
      const tAfterShow = computeQueuePillCompensatedScrollTop(false, true, t0, pillH);
      const visualAfterShow = (s0 + pillH) + anchorContentY - tAfterShow;
      assert.equal(visualAfterShow, visualBeforeShow, `run ${i}: showing queue pill must cause 0px anchor shift`);

      const tAfterHide = computeQueuePillCompensatedScrollTop(true, false, tAfterShow, pillH);
      const visualAfterHide = s0 + anchorContentY - tAfterHide;
      assert.equal(visualAfterHide, visualAfterShow, `run ${i}: hiding queue pill must cause 0px anchor shift`);
    }
  });
});

describe("Group 4 & Group 5 — Sidebar scroll guard, terminal backing debounce, and exact-bottom terminal re-arm", () => {
  test("createSidebarScrollGuard suppresses hover during scroll, avoids duplicate DOM writes, and releases immediately on pointerdown", () => {
    let setCalls = 0;
    let removeCalls = 0;
    const attrs = new Map<string, string>();
    const fakeEl = {
      getAttribute: (k: string) => attrs.get(k) ?? null,
      hasAttribute: (k: string) => attrs.has(k),
      setAttribute: (k: string, v: string) => { setCalls += 1; attrs.set(k, v); },
      removeAttribute: (k: string) => { removeCalls += 1; attrs.delete(k); },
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
      const guard = createSidebarScrollGuard(SIDEBAR_SCROLL_SETTLE_MS);
      assert.equal(guard.isScrolling(), false);

      // 40 rapid scroll ticks only write data-scrolling="1" ONCE
      for (let i = 0; i < 40; i += 1) guard.onScroll(fakeEl);
      assert.equal(guard.isScrolling(), true);
      assert.equal(attrs.get("data-scrolling"), "1");
      assert.equal(setCalls, 1);

      // Settle timer fires -> clears attribute cleanly
      const activeTimer = scheduled.filter((e) => !e.cleared);
      assert.equal(activeTimer.length, 1);
      activeTimer[0]!.fn();
      assert.equal(guard.isScrolling(), false);
      assert.equal(attrs.has("data-scrolling"), false);
      assert.equal(removeCalls, 1);

      // Pointerdown during active scroll releases immediately (0 dropped clicks)
      guard.onScroll(fakeEl);
      assert.equal(guard.isScrolling(), true);
      guard.onPointerDown(fakeEl);
      assert.equal(guard.isScrolling(), false);
      assert.equal(attrs.has("data-scrolling"), false);
      guard.dispose();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  test("createTerminalBacking debounces full-canvas drawImage across 200 scrollback ticks and skips redundant style writes", () => {
    let drawCalls = 0;
    let widthWrites = 0;
    let heightWrites = 0;
    const backingCanvas = {
      width: 0,
      height: 0,
      inert: false,
      dataset: {} as Record<string, string>,
      parentElement: null as unknown,
      style: (() => {
        let w = "";
        let h = "";
        return {
          pointerEvents: "",
          get width() { return w; },
          set width(v: string) { widthWrites += 1; w = v; },
          get height() { return h; },
          set height(v: string) { heightWrites += 1; h = v; },
        };
      })(),
      setAttribute() {},
      remove() { backingCanvas.parentElement = null; },
      getContext: () => ({
        canvas: backingCanvas,
        drawImage: () => { drawCalls += 1; },
      }),
    };
    const parent = {};
    const srcCanvas = {
      isConnected: true,
      parentElement: parent,
      width: 1600,
      height: 800,
      style: { width: "800px", height: "400px" },
      ownerDocument: { createElement: () => backingCanvas },
      before: () => { backingCanvas.parentElement = parent; },
    };
    let viewportY = 650;
    const term = {
      rows: 40,
      options: { allowTransparency: false },
      modes: { synchronizedOutputMode: false },
      buffer: { active: { get viewportY() { return viewportY; } } },
    };
    const addon = { _renderer: { _canvas: srcCanvas, _gl: { isContextLost: () => false } } };

    const scheduled: Array<{ id: number; fn: () => void; ms: number; cleared: boolean; fired: boolean }> = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let nextId = 1;
    (globalThis as Record<string, unknown>).setTimeout = (fn: () => void, ms = 0) => {
      const entry = { id: nextId++, fn, ms, cleared: false, fired: false };
      scheduled.push(entry);
      return entry.id;
    };
    (globalThis as Record<string, unknown>).clearTimeout = (id: number) => {
      const found = scheduled.find((e) => e.id === id);
      if (found) found.cleared = true;
    };

    try {
      const backing = createTerminalBacking(term as never);
      // Initial mount paints immediately synchronously (0 blank frames on immediate context loss)
      backing.paint(addon, 0, 39);
      assert.equal(drawCalls, 1);
      assert.equal(widthWrites, 1);
      assert.equal(heightWrites, 1);

      // In-place render at same viewportY paints dirty slice with 0 redundant style writes
      backing.paint(addon, 10, 12);
      assert.equal(drawCalls, 2);
      assert.equal(widthWrites, 1);
      assert.equal(heightWrites, 1);

      // 200 rapid scrollback ticks -> ZERO synchronous full-canvas drawImage calls mid-scroll!
      for (let i = 1; i <= 200; i += 1) {
        viewportY = 650 - i;
        backing.paint(addon, 0, 39);
      }
      assert.equal(drawCalls, 2, "active scrollback must debounce full-canvas drawImage instead of copying 200 times");
      assert.equal(widthWrites, 1, "active scrollback must not touch layer.style.width");
      assert.equal(heightWrites, 1, "active scrollback must not touch layer.style.height");

      // Exactly 1 pending settle timer at TERMINAL_BACKING_SCROLL_SETTLE_MS -> fires 1 sync copy
      const liveTimers = scheduled.filter((e) => !e.cleared && !e.fired);
      assert.equal(liveTimers.length, 1);
      assert.equal(liveTimers[0]!.ms, TERMINAL_BACKING_SCROLL_SETTLE_MS);
      liveTimers[0]!.fired = true;
      liveTimers[0]!.fn();
      assert.equal(drawCalls, 3, "exactly one settled full-canvas copy after scroll ends");

      // Forced promotion paint executes immediately even after viewport moved
      viewportY = 420;
      backing.paint(addon, 0, 39, true);
      assert.equal(drawCalls, 4);

      // release() cancels any pending settle timer cleanly
      viewportY = 410;
      backing.paint(addon, 0, 39);
      assert.equal(scheduled.filter((e) => !e.cleared && !e.fired).length, 1);
      backing.release();
      assert.equal(scheduled.filter((e) => !e.cleared && !e.fired).length, 0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  test("reconcileTerminalBottomSticky with allowNearBottomSnap=false never cancels wheel inertia at baseY - 1 and re-arms cleanly at exact baseY", () => {
    // Scrolling down into baseY - 1 must NOT snap or cancel active wheel inertia
    const atNear = reconcileTerminalBottomSticky({
      prev: { wasAtBottom: false, savedOffsetFromBottom: 12 },
      isAltBuffer: false,
      baseY: 650,
      viewportY: 649,
      hasUserScrollUpIntent: false,
      hasUserScrollAdjustIntent: true,
      allowNearBottomSnap: false,
    });
    assert.deepEqual(atNear, {
      wasAtBottom: false,
      savedOffsetFromBottom: 1,
      shouldSnapToBottom: false,
    });

    // Reaching exact baseY cleanly re-arms wasAtBottom=true without forced snap reversal
    const atExact = reconcileTerminalBottomSticky({
      prev: { wasAtBottom: false, savedOffsetFromBottom: 1 },
      isAltBuffer: false,
      baseY: 650,
      viewportY: 650,
      hasUserScrollUpIntent: false,
      hasUserScrollAdjustIntent: true,
      allowNearBottomSnap: false,
    });
    assert.deepEqual(atExact, {
      wasAtBottom: true,
      savedOffsetFromBottom: 0,
      shouldSnapToBottom: false,
    });
  });

  test("CSS guardrails: mobile-phone.css removes height transition & hp-breathe; shell.css removes body mask-image and seals 4px sticky gap", () => {
    const mobilePhoneCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/mobile-phone.css"), "utf8");
    const shellCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/shell.css"), "utf8");

    assert.equal(mobilePhoneCss.includes("hp-breathe"), false, "hp-breathe 120Hz infinite animation must be removed");
    assert.equal(mobilePhoneCss.includes("transition: height"), false, "phone hero must never transition layout height");
    assert.equal(mobilePhoneCss.includes(":has(.mp-exp-asst-header[data-compact])"), false, "must not invalidate :has([data-compact])");
    assert.match(mobilePhoneCss, /\.mp-exp-asst-header\[data-compact\]\s+\.hp-hero\s+\.hp-portrait\s*\{[^}]*transform:\s*scale\(/s);

    const bodyBlock = shellCss.slice(shellCss.indexOf("\n.v3-block-body {"), shellCss.indexOf("}", shellCss.indexOf("\n.v3-block-body {")));
    assert.equal(bodyBlock.includes("mask-image"), false, ".v3-block-body must not apply mask-image directly on scroll container");
    assert.match(shellCss, /\.v3-block:not\(\.is-folded\)::after\s*\{[^}]*pointer-events:\s*none;[^}]*linear-gradient\(/s);
    assert.match(shellCss, /\.v3-agent-swarm-group\s*\{[^}]*contain:\s*layout style paint;/s);
    assert.match(shellCss, /\.v3-block-agents\s+\.v3-group-head\s*\{[^}]*box-shadow:\s*0 -1px 0 var\(--v3-sidebar-bg,\s*var\(--surface\)\),\s*0 -5px 0 var\(--v3-sidebar-bg,\s*var\(--surface\)\);/s);
  });
});

describe("Real Headless Chromium Browser Verification — Zero Scroll Mutations, Zero Reflows, Zero Mask-Image Jank (Light & Dark)", () => {
  const entry = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { PocketMotionScope, PocketTraceMotion } from "/src/components/PocketMotion.tsx";
import { StatusIndicatorGlyph } from "/src/components/StatusIndicator.tsx";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/assistant-call.css";
import "/src/styles/mobile-v3.css";
import "/src/styles/mobile-phone.css";

const h = React.createElement;
const host = document.getElementById("test");
const root = createRoot(host);
const frame = () => new Promise(r => requestAnimationFrame(r));

function Harness() {
  const scopeRef = React.useRef(null);
  return h("div", { ref: scopeRef, style: { width: "100%", height: "100%", display: "flex", flexDirection: "column", gap: "8px", overflow: "hidden" } },
    // 1) Assistant thread stage + 12 settled PocketTraceMotion blocks
    h("div", { className: "assistant-pane-root", "data-chatui-parity": "1", style: { height: "140px", flex: "none" } },
      h("div", { className: "asst-stage-lower", "data-stage-layout": "thread" },
        h(PocketMotionScope, { anchor: scopeRef },
          h("div", { className: "chat-scroll asst-chat-scroll", id: "probe-asst-scroll", style: { flex: 1, overflowY: "auto" } },
            h("div", { className: "asst-chat-column" },
              ...Array.from({ length: 12 }, (_, idx) =>
                h(PocketTraceMotion, { key: idx, active: false },
                  h("div", { style: { height: "84px", padding: "8px", border: "1px solid var(--divider)" } }, "Trace #" + idx)
                )
              )
            )
          )
        )
      )
    ),
    // 2) H5 Phone Assistant Hero layout
    h("div", { className: "phone-home", style: { position: "relative", height: "120px", display: "flex", flexDirection: "column", flex: "none" } },
      h("div", { className: "mp-exp-asst-header", id: "probe-hero-header" },
        h("div", { className: "mp-exp-asst-row hp-hero-row", id: "probe-hero-row" },
          h("div", { className: "hp-left-actions" }),
          h("button", { type: "button", className: "pk-icon-btn hp-hero", id: "probe-hero-btn" },
            h("span", { className: "hp-portrait", id: "probe-hero-portrait" })
          ),
          h("div", null)
        )
      ),
      h("div", { className: "asst-chat-scroll", id: "probe-hero-scroll", style: { flex: 1, overflowY: "auto" } },
        h("div", { style: { height: "600px" } }, "body")
      )
    ),
    // 3) Sidebar with StatusIndicatorGlyph working rows (fits completely inside 540px viewport)
    h("div", { className: "v3", style: { height: "160px", display: "flex", flexDirection: "column", flex: "none" } },
      h("section", { className: "v3-block v3-block-agents", id: "probe-sb-block", style: { height: "160px" } },
        h("div", { className: "v3-block-body", id: "probe-sb-body" },
          ...Array.from({ length: 16 }, (_, idx) =>
            h("div", { key: idx, className: "v3-agent-swarm-group", style: { height: "34px" } },
              h("div", { className: "v3-row" },
                h("span", null, "Agent #" + idx),
                h(StatusIndicatorGlyph, { kind: "working", label: "w-" + idx })
              )
            )
          )
        )
      )
    )
  );
}

window.run = async (theme) => {
  document.documentElement.dataset.theme = theme;
  flushSync(() => root.render(h(Harness, { key: theme })));
  await frame();
  await frame();

  // A) Assistant mask-image removed on real stage + ::before overlay present + 0 PocketTraceMotion style mutations on scroll
  const asstScroll = document.getElementById("probe-asst-scroll");
  const asstStageLower = asstScroll.parentElement;
  const asstScrollMask = getComputedStyle(asstScroll).maskImage || getComputedStyle(asstScroll).webkitMaskImage || "none";
  const asstOverlay = getComputedStyle(asstStageLower, "::before");
  let traceStyleMutations = 0;
  const traceMo = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "attributes" && r.attributeName === "style") traceStyleMutations += 1;
    }
  });
  traceMo.observe(asstScroll, { attributes: true, subtree: true, attributeFilter: ["style"] });
  for (let i = 1; i <= 15; i += 1) {
    asstScroll.scrollTop = i * 60;
    await frame();
  }
  for (let i = 14; i >= 0; i -= 1) {
    asstScroll.scrollTop = i * 60;
    await frame();
  }
  traceMo.disconnect();

  // B) H5 Hero fixed layout height + GPU transform scale + 0 idle infinite animations
  const heroHeader = document.getElementById("probe-hero-header");
  const heroRow = document.getElementById("probe-hero-row");
  const heroPortrait = document.getElementById("probe-hero-portrait");
  const heroScroll = document.getElementById("probe-hero-scroll");
  delete heroHeader.dataset.compact;
  await frame();
  const idleAnimations = heroPortrait.getAnimations().length;
  const beforeRowH = heroRow.getBoundingClientRect().height;
  const beforeScrollTop = heroScroll.getBoundingClientRect().top;
  heroHeader.dataset.compact = "true";
  await frame();
  await frame();
  const afterRowH = heroRow.getBoundingClientRect().height;
  const afterScrollTop = heroScroll.getBoundingClientRect().top;
  const portraitTransform = getComputedStyle(heroPortrait).transform;

  // C) Sidebar mask-image removed + overlay ::after present + 0 mid-scroll StatusIndicator DOM mutations + settled sync
  const sbBlock = document.getElementById("probe-sb-block");
  const sbBody = document.getElementById("probe-sb-body");
  sbBody.scrollTop = 0;
  const sbBodyMask = getComputedStyle(sbBody).maskImage || getComputedStyle(sbBody).webkitMaskImage || "none";
  const sbAfter = getComputedStyle(sbBlock, "::after");
  const firstSwarmGroup = sbBody.querySelector(".v3-agent-swarm-group");
  const swarmContain = getComputedStyle(firstSwarmGroup).contain;

  // Let initial IntersectionObserver deliver initial clip state before starting scroll pass
  await frame();
  await frame();
  let midScrollClipMutations = 0;
  const sbMo = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "attributes" && r.attributeName === "data-motion-clipped") midScrollClipMutations += 1;
    }
  });
  sbMo.observe(sbBody, { attributes: true, subtree: true, attributeFilter: ["data-motion-clipped"] });
  const maxSbTop = Math.max(0, sbBody.scrollHeight - sbBody.clientHeight);
  for (let i = 1; i <= 12; i += 1) {
    sbBody.scrollTop = Math.round((maxSbTop * i) / 12);
    await frame();
  }
  sbMo.disconnect();

  return {
    asstScrollMask,
    asstOverlayBg: asstOverlay.backgroundImage,
    asstOverlayPe: asstOverlay.pointerEvents,
    traceStyleMutations,
    idleAnimations,
    heroRowHeightDelta: Math.abs(afterRowH - beforeRowH),
    heroScrollTopDelta: Math.abs(afterScrollTop - beforeScrollTop),
    portraitTransform,
    sbBodyMask,
    sbAfterBg: sbAfter.backgroundImage,
    sbAfterPe: sbAfter.pointerEvents,
    swarmContain,
    midScrollClipMutations,
  };
};
window.glyphState = () => {
  const sb = document.getElementById("probe-sb-body");
  const glyphs = [...document.querySelectorAll("#probe-sb-body .si-work")];
  return {
    sh: sb?.scrollHeight ?? 0,
    ch: sb?.clientHeight ?? 0,
    st: sb?.scrollTop ?? 0,
    firstClipped: glyphs[0]?.hasAttribute("data-motion-clipped") ?? false,
    lastClipped: glyphs[glyphs.length - 1]?.hasAttribute("data-motion-clipped") ?? false,
  };
};
`;

  test("Light & Dark real Chromium verification: 0 trace mutations, 0 hero layout shift, 0 idle hero animations, 0 mid-scroll glyph mutations, 0 scroller mask-image", async (t) => {
    await runRendererProbe(
      t,
      {
        entry,
        entries: [
          "src/components/PocketMotion.tsx",
          "src/components/StatusIndicator.tsx",
        ],
      },
      async (page) => {
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: 1280,
          height: 800,
          deviceScaleFactor: 1,
          mobile: false,
        });
        for (const theme of ["light", "dark"] as const) {
          const res = await page.evalJson(`window.run(${JSON.stringify(theme)})`);
          assert.equal(res.asstScrollMask, "none", `[${theme}] .asst-chat-scroll must not use mask-image`);
          assert.match(res.asstOverlayBg, /linear-gradient\(/, `[${theme}] .asst-stage-lower::before must render top fade`);
          assert.equal(res.asstOverlayPe, "none", `[${theme}] top fade overlay must be pointer-events: none`);
          assert.equal(res.traceStyleMutations, 0, `[${theme}] settled PocketTraceMotion must emit 0 inline style mutations on scroll`);

          assert.equal(res.idleAnimations, 0, `[${theme}] .hp-hero .hp-portrait must have 0 idle infinite animations`);
          assert.equal(res.heroRowHeightDelta, 0, `[${theme}] toggling [data-compact] must cause 0px hero row height shift`);
          assert.equal(res.heroScrollTopDelta, 0, `[${theme}] toggling [data-compact] must cause 0px sibling scroller shift`);
          assert.notEqual(res.portraitTransform, "none", `[${theme}] compact hero portrait must apply GPU transform scale`);

          assert.equal(res.sbBodyMask, "none", `[${theme}] .v3-block-body must not use mask-image`);
          assert.match(res.sbAfterBg, /linear-gradient\(/, `[${theme}] .v3-block::after must render non-scrolling fade`);
          assert.equal(res.sbAfterPe, "none", `[${theme}] sidebar fade overlay must be pointer-events: none`);
          assert.match(res.swarmContain, /^(?:content|.*layout.*paint.*)$/, `[${theme}] .v3-agent-swarm-group must enable CSS containment`);
          assert.equal(res.midScrollClipMutations, 0, `[${theme}] StatusIndicator must cause 0 mid-scroll data-motion-clipped DOM mutations`);

          await page.waitFor("window.glyphState().firstClipped === true && window.glyphState().lastClipped === false", 3000);
        }
      },
    );
  });
});
