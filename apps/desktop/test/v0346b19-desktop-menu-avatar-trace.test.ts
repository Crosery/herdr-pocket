/**
 * Permanent regression suite for Desktop β19 3-item UI polish:
 *  1. Model menu `默认` button geometry (non-stretching centerline alignment with `设置`, clean 1.6x growth)
 *     + subpixel-accurate trigger-rect portal anchoring helper (`computeAnchoredPopoverBox` + `boxesNearlyEqual`).
 *  2. All assistant avatars free of outer breathing/pulse/stroke/shadow rings while keeping real circular clip,
 *     portrait/video fallback, keyboard focus ring, and single live status label.
 *  3. Single-layer trace text (`TraceShimmerText` emits zero `data-text` duplication and CSS removes
 *     `::before { content: attr(data-text) }` + opposing `translate3d`, preserving aria-hidden decor/sweep/hi
 *     with linear-gradient mask for a single 160-220ms bottom hairline sweep and tabular-nums).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import os from "node:os";
import path, { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(?:css|png|jpg|jpeg|webp|svg|mp4|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.startsWith("file://") && url.endsWith(".tsx")) {
      const code = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(code, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
        fileName: fileURLToPath(url),
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  applyPortalStyles,
  boxesNearlyEqual,
  measureAnchoredPopoverBox,
  POPOVER_TRANSITION_TRACK_MAX_MS,
  toAnchoredPopoverStyle,
} from "../src/lib/anchoredPopover";
import { computeAnchoredPopoverBox, POPOVER_WIDTH_GUTTER_PX } from "../src/lib/botRoomGuards";

const {
  AssistantThinkingOrb,
  bindThinkingVideoPlayback,
  mountThinkingFallbackPoseLoop,
} = await import("../src/components/AssistantThinkingOrb");
const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover");
const { createXiaoyangRig } = await import("../src/lib/xiaoyangMotionEngine");
const { TraceShimmerText } = await import("../src/components/CompactTraceViewport");
const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readCss = (rel: string) => fs.readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");

describe("Desktop β19 3-item polish: model menu anchor & button, ring-free avatars, and single-layer trace", () => {
  test("1. Model menu footer aligns 默认 with 设置 at min-height:26 without stretch, and portal anchoring preserves <=0.05px fractional accuracy & clamping", () => {
    const callCss = readCss("src/styles/assistant-call.css");
    const defaultBtnRule = callCss.match(/\.v3-ump-foot\.has-effort-slider\s+\.asst-effort-default-btn\s*\{([^}]*)\}/)?.[1] ?? "";
    assert.ok(defaultBtnRule.length > 0, "expected .v3-ump-foot.has-effort-slider .asst-effort-default-btn rule");
    assert.match(defaultBtnRule, /align-self:\s*center/);
    assert.match(defaultBtnRule, /flex:\s*none/);
    assert.match(defaultBtnRule, /white-space:\s*nowrap/);
    assert.match(defaultBtnRule, /min-height:\s*26px/);

    const settingsBtnRule = callCss.match(/\.v3-ump-foot\.has-effort-slider\s+\.v3-ump-settings-btn\s*\{([^}]*)\}/)?.[1] ?? "";
    assert.match(settingsBtnRule, /align-self:\s*center/);
    assert.match(settingsBtnRule, /min-height:\s*26px/);

    // Subpixel fractional anchor left (e.g. 1475px viewport) preserves exact trigger left (<= 0.01px error)
    const box = computeAnchoredPopoverBox({ left: 455.5, top: 901.25, bottom: 931.25, width: 120 }, 476, 1475, 981);
    assert.equal(box.left, 455.5);
    assert.equal(box.maxWidth, 476);
    assert.equal(boxesNearlyEqual(box, { ...box, left: 455.52 }), true);
    assert.equal(boxesNearlyEqual(box, { ...box, left: 456.5 }), false);

    // Narrow 960px / right-edge clamp stays within viewport margins (POPOVER_VIEWPORT_MARGIN_PX = 8)
    const clamped = computeAnchoredPopoverBox({ left: 600.4, top: 660, bottom: 690, width: 120 }, 476, 960, 720);
    assert.ok(clamped.left >= 8 && clamped.left + clamped.maxWidth <= 952);
    assert.ok(POPOVER_TRANSITION_TRACK_MAX_MS >= 420 && POPOVER_TRANSITION_TRACK_MAX_MS <= 650, "bounded transition rAF window must cover 380ms shift without idle spinning");
  });

  test("1b. Portal width uses single-source min(preferred, vw-24) across narrow->wide round-trip, double-shrink, and transform-scaled portal frames", () => {
    assert.equal(POPOVER_WIDTH_GUTTER_PX, 24);
    const props = new Map<string, string>();
    const fakePortalStyle: Record<string, unknown> = {
      left: "",
      bottom: "",
      width: "",
      maxWidth: "",
      setProperty(k: string, v: string) {
        props.set(k, v);
      },
    };
    const fakePortal = {
      style: fakePortalStyle,
      // Simulate historical narrow clamp (396px) and transient CSS transform scale(0.8) shrinkage:
      // neither may ever feed back as a lower cap on subsequent measurements.
      getBoundingClientRect: () => ({ left: 16, top: 196, width: 316.8, height: 300, right: 332.8, bottom: 496 }),
    } as unknown as HTMLElement;

    const sequence: Array<{ vw: number; vh: number; anchorLeft: number; expectedW: number }> = [
      { vw: 960, vh: 720, anchorLeft: 234, expectedW: 476 },
      { vw: 420, vh: 640, anchorLeft: 144, expectedW: 396 },
      { vw: 420, vh: 640, anchorLeft: 144, expectedW: 396 }, // repeated narrow sample must not double-shrink
      { vw: 438, vh: 660, anchorLeft: 144, expectedW: 414 },
      { vw: 476, vh: 640, anchorLeft: 144, expectedW: 452 },
      { vw: 491, vh: 640, anchorLeft: 144, expectedW: 467 },
      { vw: 492, vh: 640, anchorLeft: 144, expectedW: 468 },
      { vw: 500, vh: 640, anchorLeft: 144, expectedW: 476 },
      { vw: 960, vh: 720, anchorLeft: 234, expectedW: 476 },
      { vw: 1475, vh: 981, anchorLeft: 561.5, expectedW: 476 },
      { vw: 420, vh: 640, anchorLeft: 144, expectedW: 396 },
      { vw: 1475, vh: 981, anchorLeft: 561.5, expectedW: 476 },
    ];

    for (const step of sequence) {
      const anchor = {
        getBoundingClientRect: () => ({ left: step.anchorLeft, top: step.vh - 54, bottom: step.vh - 28, width: 77, height: 26, right: step.anchorLeft + 77 }),
      };
      const box = measureAnchoredPopoverBox(anchor, 476, { width: step.vw, height: step.vh });
      assert.ok(box, `expected box at vw=${step.vw}`);
      assert.equal(box.maxWidth, step.expectedW, `vw=${step.vw} must recover single-source width ${step.expectedW}`);
      assert.ok(box.left >= 8 && box.left + box.maxWidth <= step.vw - 8, `vw=${step.vw} portal [${box.left}, ${box.left + box.maxWidth}] must stay inside viewport`);

      applyPortalStyles(fakePortal, box);
      assert.equal(fakePortalStyle.width, `${step.expectedW}px`);
      assert.equal(fakePortalStyle.maxWidth, `${step.expectedW}px`);
      assert.equal(props.get("--asst-popover-width"), `${step.expectedW}px`);

      const reactStyle = toAnchoredPopoverStyle(box) as Record<string, unknown>;
      assert.equal(reactStyle.width, step.expectedW);
      assert.equal(reactStyle.maxWidth, step.expectedW);
      assert.equal(reactStyle["--asst-popover-width"], `${step.expectedW}px`);
    }

    // Thinking popover (268px) preserves its own width down to 292px and shrinks cleanly below 292px
    const anchorNarrow = { getBoundingClientRect: () => ({ left: 144, top: 586, bottom: 612, width: 64, height: 26, right: 208 }) };
    assert.equal(measureAnchoredPopoverBox(anchorNarrow, 268, { width: 420, height: 640 })?.maxWidth, 268);
    assert.equal(measureAnchoredPopoverBox(anchorNarrow, 268, { width: 280, height: 640 })?.maxWidth, 256);

    // Portal child CSS consumes the exact same --asst-popover-width single source with higher specificity than .is-unified
    const collabCss = readCss("src/styles/bot-collaboration.css");
    assert.match(collabCss, /\.asst-popover-portal\s+\.asst-driver-popover\.is-unified/);
    assert.match(collabCss, /width:\s*var\(--asst-popover-width,\s*100%\)/);
  });

  test("1c. Narrow 1.6x model menu allows header/row wrap with primary model title priority, full accessible title tooltip, and internal list scrolling", () => {
    const html = renderToStaticMarkup(
      React.createElement(AssistantUnifiedModelPopover, {
        cfg: {
          rev: 1,
          name: "小羊",
          executionMode: "model",
          onboardingCompleted: true,
          providers: [{ id: "custom", label: "custom", protocol: "openai", baseUrl: "https://api.example.com/v1", hasKey: true }],
          models: [
            { provider: "custom", model: "gpt-5.4", effort: "xhigh" },
            { provider: "custom", model: "gpt-5.4-mini", effort: "high" },
            { provider: "custom", model: "claude-sonnet-4-6-20250929-extended", effort: "medium" },
          ],
          acp: { harness: "claude", model: "", effort: "high" },
          connectors: [],
          plugins: {},
        },
        harnesses: [],
        driverMode: "model",
        activeAgentKey: null,
        onSelectAcp: () => {},
        onSelectHttpModel: () => {},
      }),
    );
    assert.match(html, /class="v3-ump-row-title truncate" title="gpt-5\.4">GPT-5\.4</);
    assert.match(html, /class="v3-ump-row-title truncate" title="gpt-5\.4-mini">GPT-5\.4 Mini</);
    assert.match(html, /title="claude-sonnet-4-6-20250929-extended"/);

    const callCss = readCss("src/styles/assistant-call.css");
    const hdBlock = callCss.match(/\.v3-ump-pane-hd\s*\{([^}]*)\}/)?.[1] ?? "";
    const titleBlock = callCss.match(/\.v3-ump-pane-title\s*\{([^}]*)\}/)?.[1] ?? "";
    const rowMainBlock = callCss.match(/\.v3-ump-row-main\s*\{([^}]*)\}/)?.[1] ?? "";
    const rowTitleBlock = callCss.match(/\.v3-ump-row-title\s*\{([^}]*)\}/)?.[1] ?? "";
    const rowDetailBlock = callCss.match(/\.v3-ump-row-detail\s*\{([^}]*)\}/)?.[1] ?? "";
    assert.match(hdBlock, /flex-wrap:\s*wrap/);
    assert.match(titleBlock, /white-space:\s*nowrap/);
    assert.match(rowMainBlock, /flex-wrap:\s*wrap/);
    assert.match(rowTitleBlock, /flex:\s*0 0 auto/);
    assert.doesNotMatch(rowDetailBlock, /max-width:\s*46%/);
  });

  test("2. All assistant avatars eliminate outer breathing aura, stroke, and drop-shadow while keeping real circular clip container and live status text", () => {
    const orbHtml = renderToStaticMarkup(React.createElement(AssistantThinkingOrb, { label: "正在分析结果，规划下一步…" }));
    assert.match(orbHtml, /class="asst-think-media-ring"/);
    assert.match(orbHtml, /<img[^>]+class="asst-think-media-img"/);
    assert.match(orbHtml, /正在分析结果，规划下一步/);

    const callCss = readCss("src/styles/assistant-call.css");
    const auraBlock = callCss.match(/^\.asst-think-aura\s*\{([^}]*)\}/m)?.[1] ?? "";
    assert.match(auraBlock, /display:\s*none/);
    assert.match(auraBlock, /animation:\s*none/);

    const ringBlock = callCss.match(/^\.asst-think-media-ring\s*\{([^}]*)\}/m)?.[1] ?? "";
    assert.match(ringBlock, /border-radius:\s*50%/);
    assert.match(ringBlock, /overflow:\s*hidden/);
    assert.match(ringBlock, /border:\s*0/);
    assert.match(ringBlock, /box-shadow:\s*none/);
    assert.match(ringBlock, /background:\s*transparent/);

    // Stage & welcome data-plate frames must not paint pink/purple inset ring or halo drop-shadow
    for (const plate of ["light", "night", "neutral"]) {
      const m = callCss.match(new RegExp(`\\.asst-bighead-frame\\[data-plate="${plate}"\\]\\s*\\{([^}]*)\\}`));
      assert.ok(m?.[1], `expected plate rule for ${plate}`);
      assert.match(m[1], /box-shadow:\s*none/);
    }

    const appCss = readCss("src/styles/app.css");
    const orbOuterBlocks = [...appCss.matchAll(/(?:^|\})\s*\.xiaoyang-orb\s+\.ring-outer\s*\{([^}]*)\}/gm)].map((m) => m[1] ?? "");
    const orbInnerBlocks = [...appCss.matchAll(/(?:^|\})\s*\.xiaoyang-orb\s+\.ring-inner\s*\{([^}]*)\}/gm)].map((m) => m[1] ?? "");
    assert.ok(orbOuterBlocks.some((b) => /display:\s*none/.test(b)), ".xiaoyang-orb .ring-outer must be hidden");
    assert.ok(orbInnerBlocks.some((b) => /display:\s*none/.test(b)), ".xiaoyang-orb .ring-inner must be hidden");
  });

  test("2b. AssistantThinkingOrb SVG pose loop runs zero rAF/listeners while portrait media is healthy, animates only when fallback SVG mounts, pauses on reduced-motion/blur/hidden, and cleans up on recovery", () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevMO = globalThis.MutationObserver;

    let nextRafId = 1;
    let rafRequests = 0;
    let rafCancels = 0;
    const rafQueue = new Map<number, (ts: number) => void>();
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    const mqListeners = new Set<() => void>();
    let reducedMotion = false;
    let visibilityState: "visible" | "hidden" = "visible";
    let moCount = 0;
    let moDisconnected = 0;
    const rootAttrs = new Map<string, string>();
    const rootDataset: Record<string, string | undefined> = {};

    const fakeWindow = {
      requestAnimationFrame(cb: (ts: number) => void) {
        rafRequests += 1;
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelAnimationFrame(id: number) {
        if (rafQueue.delete(id)) rafCancels += 1;
      },
      addEventListener(type: string, fn: () => void) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        winListeners.get(type)?.delete(fn);
      },
      matchMedia() {
        return {
          get matches() { return reducedMotion; },
          addEventListener(_t: string, fn: () => void) { mqListeners.add(fn); },
          removeEventListener(_t: string, fn: () => void) { mqListeners.delete(fn); },
        };
      },
    };
    const fakeDocument = {
      get visibilityState() { return visibilityState; },
      documentElement: {
        dataset: rootDataset,
        getAttribute(name: string) { return rootAttrs.get(name) ?? null; },
      },
      addEventListener(type: string, fn: () => void) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        docListeners.get(type)?.delete(fn);
      },
    };
    class FakeMO {
      cb: () => void;
      constructor(cb: () => void) { this.cb = cb; moCount += 1; }
      observe() {}
      disconnect() { moDisconnected += 1; }
    }
    const makeSvgPart = () => {
      const attrs = new Map<string, string>();
      return { attrs, setAttribute(k: string, v: string) { attrs.set(k, v); } };
    };
    const emit = (map: Map<string, Set<() => void>>, type: string) => {
      for (const fn of [...(map.get(type) ?? [])]) fn();
    };
    const stepRaf = (ts: number) => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(ts);
    };

    try {
      (globalThis as unknown as { window: unknown }).window = fakeWindow;
      (globalThis as unknown as { document: unknown }).document = fakeDocument;
      (globalThis as unknown as { MutationObserver: unknown }).MutationObserver = FakeMO;

      const rig = createXiaoyangRig("thinking");
      const head = makeSvgPart();
      const earL = makeSvgPart();
      const earR = makeSvgPart();
      const gaze = makeSvgPart();
      const blink = makeSvgPart();
      const mountedSvg = { isConnected: true };

      // (a) Healthy portrait/video path (mediaFailed=false): zero rAF, zero observers, zero listeners
      const cleanHealthy = mountThinkingFallbackPoseLoop({
        mediaFailed: false,
        getRefs: () => ({ svg: mountedSvg, head, earL, earR, gaze, blink }),
        rig,
        getMood: () => "thinking",
      });
      assert.equal(rafRequests, 0, "healthy portrait must never start SVG pose rAF loop");
      assert.equal(moCount, 0, "healthy portrait must not create MutationObserver");
      assert.equal((winListeners.get("blur")?.size ?? 0) + (docListeners.get("visibilitychange")?.size ?? 0), 0);
      cleanHealthy();

      // (b) mediaFailed=true but fallback SVG not connected/mounted: still zero rAF & listeners
      const cleanDisconnected = mountThinkingFallbackPoseLoop({
        mediaFailed: true,
        getRefs: () => ({ svg: { isConnected: false }, head, earL, earR, gaze, blink }),
        rig,
        getMood: () => "thinking",
      });
      assert.equal(rafRequests, 0, "disconnected fallback SVG must not start rAF");
      assert.equal(moCount, 0);
      cleanDisconnected();

      // (c) mediaFailed=true with mounted fallback SVG: animates frames & mutates real SVG transforms
      const cleanupFallback = mountThinkingFallbackPoseLoop({
        mediaFailed: true,
        getRefs: () => ({ svg: mountedSvg, head, earL, earR, gaze, blink }),
        rig,
        getMood: () => "thinking",
      });
      assert.equal(rafQueue.size, 1, "mounted fallback SVG must schedule rAF");
      assert.equal(moCount, 1);
      stepRaf(16);
      stepRaf(32);
      assert.match(head.attrs.get("transform") ?? "", /^translate\(0 /);
      assert.match(earL.attrs.get("transform") ?? "", /^rotate\(/);
      assert.match(blink.attrs.get("transform") ?? "", /scale\(/);
      assert.equal(rafQueue.size, 1);

      // (d) Blur pauses immediately (0 pending rAF); focus resumes
      emit(winListeners, "blur");
      assert.equal(rafQueue.size, 0, "blur must cancel pending fallback rAF");
      emit(winListeners, "focus");
      assert.equal(rafQueue.size, 1, "focus must resume fallback rAF");

      // (e) Hidden tab pauses immediately; visible resumes
      visibilityState = "hidden";
      emit(docListeners, "visibilitychange");
      assert.equal(rafQueue.size, 0, "hidden document must cancel fallback rAF");
      visibilityState = "visible";
      emit(docListeners, "visibilitychange");
      assert.equal(rafQueue.size, 1, "visible document must resume fallback rAF");

      // (f) Reduced-motion pauses immediately; turning off resumes
      reducedMotion = true;
      for (const fn of [...mqListeners]) fn();
      assert.equal(rafQueue.size, 0, "prefers-reduced-motion must cancel fallback rAF");
      reducedMotion = false;
      for (const fn of [...mqListeners]) fn();
      assert.equal(rafQueue.size, 1, "clearing reduced-motion must resume fallback rAF");

      // (g) Switching back to real portrait media cleans up rAF, observer, and every listener
      const staleTick = [...rafQueue.values()][0];
      cleanupFallback();
      assert.equal(rafQueue.size, 0, "cleanup must cancel pending rAF");
      assert.ok(rafCancels >= 1);
      assert.equal(moDisconnected, 1, "cleanup must disconnect MutationObserver");
      assert.equal(mqListeners.size, 0, "cleanup must remove matchMedia listener");
      assert.equal(docListeners.get("visibilitychange")?.size ?? 0, 0);
      assert.equal(winListeners.get("focus")?.size ?? 0, 0);
      assert.equal(winListeners.get("blur")?.size ?? 0, 0);

      // Stale rAF tick firing after cleanup must be a strict no-op
      const beforeReqs = rafRequests;
      staleTick?.(64);
      assert.equal(rafRequests, beforeReqs, "stale tick after cleanup must not re-schedule rAF");
    } finally {
      (globalThis as unknown as { window: unknown }).window = prevWindow;
      (globalThis as unknown as { document: unknown }).document = prevDocument;
      (globalThis as unknown as { MutationObserver: unknown }).MutationObserver = prevMO;
    }
  });

  test("2c. bindThinkingVideoPlayback reacts immediately to data-app-focused (pointerdown / native callback) and prefers-reduced-motion changes without waiting on OS focus or elapsedSec, and unbinds on unmount", () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevMO = globalThis.MutationObserver;

    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    const mqListeners = new Set<() => void>();
    const observers: Array<{ cb: () => void; disconnected: boolean }> = [];
    let reducedMotion = false;
    let visibilityState: "visible" | "hidden" = "visible";
    const rootAttrs = new Map<string, string>();
    const rootDataset: Record<string, string | undefined> = { appFocused: "true" };

    const videoState = { paused: true, playCalls: 0, pauseCalls: 0, currentTime: 1.417 };
    const fakeVideo = {
      get paused() { return videoState.paused; },
      play() {
        videoState.playCalls += 1;
        videoState.paused = false;
        return Promise.resolve();
      },
      pause() {
        videoState.pauseCalls += 1;
        videoState.paused = true;
      },
    };
    const fakeWindow = {
      addEventListener(type: string, fn: () => void) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        winListeners.get(type)?.delete(fn);
      },
      matchMedia() {
        return {
          get matches() { return reducedMotion; },
          addEventListener(_t: string, fn: () => void) { mqListeners.add(fn); },
          removeEventListener(_t: string, fn: () => void) { mqListeners.delete(fn); },
        };
      },
    };
    const fakeDocument = {
      get visibilityState() { return visibilityState; },
      documentElement: {
        dataset: rootDataset,
        getAttribute(name: string) { return rootAttrs.get(name) ?? null; },
      },
      addEventListener(type: string, fn: () => void) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        docListeners.get(type)?.delete(fn);
      },
    };
    class FakeMO {
      entry: { cb: () => void; disconnected: boolean };
      constructor(cb: () => void) {
        this.entry = { cb, disconnected: false };
        observers.push(this.entry);
      }
      observe() {}
      disconnect() { this.entry.disconnected = true; }
    }
    const triggerAttrMutation = () => {
      for (const o of observers) if (!o.disconnected) o.cb();
    };
    const emit = (map: Map<string, Set<() => void>>, type: string) => {
      for (const fn of [...(map.get(type) ?? [])]) fn();
    };

    try {
      (globalThis as unknown as { window: unknown }).window = fakeWindow;
      (globalThis as unknown as { document: unknown }).document = fakeDocument;
      (globalThis as unknown as { MutationObserver: unknown }).MutationObserver = FakeMO;

      const unbind = bindThinkingVideoPlayback({ getVideo: () => fakeVideo });
      assert.equal(videoState.paused, false, "initial active focus must play video");
      assert.equal(observers.length, 1);

      // (1) DesktopShell blur -> data-app-focused=false + window blur => pauses immediately
      rootDataset.appFocused = "false";
      emit(winListeners, "blur");
      triggerAttrMutation();
      assert.equal(videoState.paused, true, "blur must pause video");

      // (2) pointerdown without OS focus -> DesktopShell sets data-app-focused=true => resumes immediately at same currentTime
      rootDataset.appFocused = "true";
      triggerAttrMutation();
      assert.equal(videoState.paused, false, "data-app-focused=true via pointerdown must resume video without OS focus");
      assert.equal(videoState.currentTime, 1.417);

      // (3) Native callback sets data-app-focused=false directly (no window blur) => pauses immediately
      rootDataset.appFocused = "false";
      triggerAttrMutation();
      assert.equal(videoState.paused, true, "native data-app-focused=false must pause video without window blur");

      // (4) Native callback sets data-app-focused=true directly => resumes immediately
      rootDataset.appFocused = "true";
      triggerAttrMutation();
      assert.equal(videoState.paused, false, "native data-app-focused=true must resume video");

      // (5) prefers-reduced-motion change => pauses and resumes synchronously via matchMedia change
      reducedMotion = true;
      for (const fn of [...mqListeners]) fn();
      assert.equal(videoState.paused, true, "prefers-reduced-motion:reduce must pause immediately");
      reducedMotion = false;
      for (const fn of [...mqListeners]) fn();
      assert.equal(videoState.paused, false, "clearing prefers-reduced-motion must resume immediately");

      // (6) Hidden tab pauses; visible resumes
      visibilityState = "hidden";
      emit(docListeners, "visibilitychange");
      assert.equal(videoState.paused, true);
      visibilityState = "visible";
      emit(docListeners, "visibilitychange");
      assert.equal(videoState.paused, false);

      // (7) Unmount cleanly disconnects observer and unbinds all listeners
      unbind();
      assert.equal(observers[0]?.disconnected, true);
      assert.equal(mqListeners.size, 0);
      assert.equal(docListeners.get("visibilitychange")?.size ?? 0, 0);
      assert.equal(winListeners.get("focus")?.size ?? 0, 0);
      assert.equal(winListeners.get("blur")?.size ?? 0, 0);
    } finally {
      (globalThis as unknown as { window: unknown }).window = prevWindow;
      (globalThis as unknown as { document: unknown }).document = prevDocument;
      (globalThis as unknown as { MutationObserver: unknown }).MutationObserver = prevMO;
    }
  });

  test("3. TraceShimmerText renders single-layer glyphs with zero attr(data-text) duplication, single 160-220ms hairline sweep, and tabular-nums", () => {
    const html = renderToStaticMarkup(
      React.createElement(TraceShimmerText, { active: true, className: "ctv-ds-footer-text" }, "深度推演中，用时 37 秒 …"),
    );
    assert.match(html, /class="ctv-shimmer-base">深度推演中，用时 37 秒 …<\/span>/);
    assert.equal(html.includes("data-text="), false, "TraceShimmerText must not emit data-text duplication attribute");
    assert.match(html, /class="ctv-shimmer-decor"[^>]*aria-hidden="true"/);
    assert.match(html, /class="ctv-shimmer-sweep"[^>]*aria-hidden="true"/);
    assert.match(html, /class="ctv-shimmer-hi"[^>]*aria-hidden="true"><\/span>/);

    const traceCss = readCss("src/styles/compact-trace.css");
    assert.equal(traceCss.includes("attr(data-text)"), false, "compact-trace.css must not render second glyph layer via ::before attr(data-text)");
    assert.equal(traceCss.includes("ctvShimmerHighlight"), false, "compact-trace.css must remove opposing double translate3d highlight keyframe");

    const baseBlock = traceCss.match(/^\.ctv-shimmer-base\s*\{([^}]*)\}/m)?.[1] ?? "";
    assert.match(baseBlock, /font-variant-numeric:\s*tabular-nums/);

    const sweepBlock = traceCss.match(/^\.ctv-shimmer-sweep\s*\{([^}]*)\}/m)?.[1] ?? "";
    assert.match(sweepBlock, /mask-image:\s*linear-gradient/i);
    assert.equal(/\binfinite\b/.test(sweepBlock), false, "step hairline sweep must run once per step change, not infinite");
    const durMatch = sweepBlock.match(/animation:\s*ctvShimmerSweep\s+(\d+)ms\b/);
    assert.ok(durMatch?.[1], "expected explicit ms duration on ctvShimmerSweep");
    const durMs = Number(durMatch[1]);
    assert.ok(durMs >= 160 && durMs <= 220, `expected single sweep duration in [160, 220]ms, got ${durMs}ms`);
  });

  test("4. Real Chromium behavior: pause-state visibility (opacity=1), narrow H5 scope-card scroll reachability, 82%/540px user bubbles at 420x640 1.6x & desktop, and borderless radial avatar plates", async (t) => {
    const home = os.homedir();
    const candidates: string[] = [
      process.env.CHROME_PATH || "",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/usr/bin/chromium",
      "/usr/bin/google-chrome",
    ].filter(Boolean);
    for (const root of [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(home, "Library/Caches/ms-playwright"), path.join(home, ".cache/ms-playwright")].filter((p): p is string => Boolean(p))) {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root).sort().reverse()) {
        if (entry.startsWith("chromium-")) {
          candidates.push(
            path.join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
            path.join(root, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
            path.join(root, entry, "chrome-linux/chrome"),
          );
        }
      }
    }
    const chromeBin = candidates.find((p) => fs.existsSync(p)) ?? null;
    if (!chromeBin) {
      t.skip("No Chromium binary available in this environment");
      return;
    }

    const htmlDoc = `<!doctype html>
<html data-app-focused="false" data-theme="light">
<head>
<meta charset="utf-8" />
<style>${readCss("src/styles/tokens.css")}\n${readCss("src/styles/app.css")}\n${readCss("src/styles/assistant-call.css")}\n${readCss("src/styles/bot-collaboration.css")}\n${readCss("src/styles/mobile-v3.css")}</style>
</head>
<body style="margin:0;padding:0;background:var(--bg);color:var(--ink);">
  <div id="pause-stage">
    <div class="asst-approval-settled-line" id="settled-line">已批准：构建任务</div>
    <div style="display:flex;flex-direction:column;height:260px;overflow:hidden;">
      <div class="mp-exp-scope-panel is-open" id="scope-panel" style="display:flex;flex-direction:column;flex:1 1 auto;min-height:0;">
        <div class="mp-exp-scope-card" id="scope-card">
          ${Array.from({ length: 14 }, (_, i) => `<button type="button" class="mp-exp-scope-row" id="scope-item-${i}" style="min-height:36px;flex-shrink:0;">电脑主机 ${i + 1}</button>`).join("")}
        </div>
      </div>
    </div>
  </div>
  <div id="avatar-stage" class="asst-avatar-stage is-stage">
    <span class="asst-bighead-frame" data-plate="light" id="stage-light"></span>
    <span class="asst-bighead-frame" data-plate="neutral" id="stage-neutral"></span>
  </div>
  <div id="welcome-stage" class="asst-avatar-stage is-welcome">
    <span class="asst-bighead-frame" data-plate="light" id="welcome-light"></span>
  </div>
  <div class="asst-think-pill"><span class="asst-think-orb"><span class="asst-think-media-ring" id="think-ring"></span></span></div>
  <div class="assistant-pane-root" data-chatui-parity="1" id="chat-stage" style="display:flex;flex-direction:column;width:100%;padding:0 16px;box-sizing:border-box;">
    <div class="bubble-row user" id="row-short"><div class="bubble user" id="bub-short">好的</div></div>
    <div class="bubble-row user" id="row-cjk"><div class="bubble user" id="bub-cjk">请核对桌面端与移动端在超宽屏及窄屏大字模式下的气泡换行、滚动可达与失焦暂停表现，确保无二次压窄或横向溢出。</div></div>
    <div class="bubble-row user" id="row-token"><div class="bubble user" id="bub-token">https://pocket.example.com/sessions/very_long_continuous_identifier_0123456789abcdef0123456789abcdef_end</div></div>
  </div>
</body>
</html>`;

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(htmlDoc);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/`;
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-b19-pause-bubble-"));
    const isHeadlessShell = path.basename(chromeBin).includes("headless-shell");
    const proc = spawn(chromeBin, [
      isHeadlessShell ? "--headless" : "--headless=new",
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      "--no-first-run", "--use-mock-keychain", "--password-store=basic",
      "--disable-gpu", "--disable-dev-shm-usage", "--mute-audio", "--disable-extensions",
      "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "about:blank",
    ], { stdio: ["ignore", "ignore", "pipe"] });

    let ws: WebSocket | null = null;
    try {
      const port = await new Promise<number>((resolvePort, rejectPort) => {
        let buf = "";
        const timer = setTimeout(() => rejectPort(new Error(`Chrome startup timeout: ${buf}`)), 15_000);
        proc.stderr.on("data", (d) => {
          buf += String(d);
          const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(buf);
          if (m) { clearTimeout(timer); resolvePort(Number(m[1])); }
        });
      });
      const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
      const target = list.find((item) => item.type === "page") ?? ((await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json()) as { webSocketDebuggerUrl: string });
      ws = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise<void>((res, rej) => {
        ws!.addEventListener("open", () => res(), { once: true });
        ws!.addEventListener("error", (e) => rej(e), { once: true });
      });
      let nextId = 1;
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string } };
        if (typeof msg.id === "number" && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message));
          else entry.resolve(msg.result);
        }
      });
      const send = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<unknown>((resolveCmd, rejectCmd) => {
          const id = nextId++;
          pending.set(id, { resolve: resolveCmd, reject: rejectCmd });
          ws!.send(JSON.stringify({ id, method, params }));
        });
      const evalJs = async <T,>(expression: string): Promise<T> => {
        const res = (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
          result?: { value?: T };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        };
        if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
        return res.result?.value as T;
      };

      await send("Page.enable");
      await send("Runtime.enable");
      await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 640, deviceScaleFactor: 2, mobile: false });
      await send("Page.navigate", { url });
      await evalJs(`new Promise((r) => { const check = () => document.readyState === "complete" ? r(true) : setTimeout(check, 20); check(); })`);

      // 1) Pause-state visibility (opacity=1, animationName=none) & narrow H5 scope-card scroll reachability
      const pauseAndScroll = await evalJs<{
        settledAnim: string; settledOpacity: string;
        panelAnim: string; panelOpacity: string;
        cardMinH: string; cardScrollable: boolean; lastReachable: boolean;
      }>(`(() => {
        const settled = document.getElementById("settled-line");
        const panel = document.getElementById("scope-panel");
        const card = document.getElementById("scope-card");
        const last = document.getElementById("scope-item-13");
        const sCs = getComputedStyle(settled);
        const pCs = getComputedStyle(panel);
        const cCs = getComputedStyle(card);
        card.scrollTop = card.scrollHeight;
        const cRect = card.getBoundingClientRect();
        const lRect = last.getBoundingClientRect();
        return {
          settledAnim: sCs.animationName,
          settledOpacity: sCs.opacity,
          panelAnim: pCs.animationName,
          panelOpacity: pCs.opacity,
          cardMinH: cCs.minHeight,
          cardScrollable: card.scrollHeight > card.clientHeight,
          lastReachable: lRect.bottom <= cRect.bottom + 1.5 && lRect.top >= cRect.top - 1.5,
        };
      })()`);
      assert.equal(pauseAndScroll.settledAnim, "none");
      assert.equal(pauseAndScroll.settledOpacity, "1");
      assert.equal(pauseAndScroll.panelAnim, "none");
      assert.equal(pauseAndScroll.panelOpacity, "1");
      assert.equal(pauseAndScroll.cardMinH, "0px");
      assert.equal(pauseAndScroll.cardScrollable, true);
      assert.equal(pauseAndScroll.lastReachable, true);

      // 2) Stage/welcome avatar plates keep subtle radial-gradient with 0 border/shadow while thinking orb stays transparent
      const plates = await evalJs<{
        stageLightBg: string; stageLightShadow: string; stageLightBorder: string;
        welcomeLightBg: string; stageNeutralLightBg: string; stageNeutralDarkBg: string;
        thinkBg: string; thinkShadow: string;
      }>(`(() => {
        const sl = getComputedStyle(document.getElementById("stage-light"));
        const wl = getComputedStyle(document.getElementById("welcome-light"));
        const snL = getComputedStyle(document.getElementById("stage-neutral")).backgroundImage;
        document.documentElement.dataset.theme = "dark";
        const snD = getComputedStyle(document.getElementById("stage-neutral")).backgroundImage;
        document.documentElement.dataset.theme = "light";
        const tr = getComputedStyle(document.getElementById("think-ring"));
        return {
          stageLightBg: sl.backgroundImage,
          stageLightShadow: sl.boxShadow,
          stageLightBorder: sl.borderTopWidth,
          welcomeLightBg: wl.backgroundImage,
          stageNeutralLightBg: snL,
          stageNeutralDarkBg: snD,
          thinkBg: tr.backgroundColor,
          thinkShadow: tr.boxShadow,
        };
      })()`);
      assert.match(plates.stageLightBg, /radial-gradient/);
      assert.match(plates.welcomeLightBg, /radial-gradient/);
      assert.match(plates.stageNeutralLightBg, /radial-gradient/);
      assert.match(plates.stageNeutralDarkBg, /radial-gradient/);
      assert.equal(plates.stageLightShadow, "none");
      assert.equal(plates.stageLightBorder, "0px");
      assert.equal(plates.thinkBg, "rgba(0, 0, 0, 0)");
      assert.equal(plates.thinkShadow, "none");

      // 3) User bubbles (short, long CJK, unbroken token) at 420x640 1.6x AND 1280x800 1.0x
      for (const vp of [
        { width: 420, height: 640, ts: 1.6 },
        { width: 1280, height: 800, ts: 1 },
      ]) {
        await send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 2, mobile: false });
        const check = await evalJs<{
          stageW: number;
          rows: Array<{ id: string; rowW: number; bubW: number; bubOverflowX: boolean; outOfStage: boolean; cap: number }>;
        }>(`(() => {
          document.documentElement.style.setProperty("--ts", ${JSON.stringify(String(vp.ts))});
          const stage = document.getElementById("chat-stage");
          const sr = stage.getBoundingClientRect();
          const contentW = sr.width - 32;
          const cap = Math.min(contentW * 0.82, 540);
          const rows = ["short", "cjk", "token"].map((id) => {
            const row = document.getElementById("row-" + id);
            const bub = document.getElementById("bub-" + id);
            const rr = row.getBoundingClientRect();
            const br = bub.getBoundingClientRect();
            return {
              id,
              rowW: +rr.width.toFixed(1),
              bubW: +br.width.toFixed(1),
              bubOverflowX: bub.scrollWidth > bub.clientWidth + 1,
              outOfStage: rr.left < sr.left - 0.5 || rr.right > sr.right + 0.5 || br.right > sr.right + 0.5,
              cap: +cap.toFixed(1),
            };
          });
          return { stageW: +contentW.toFixed(1), rows };
        })()`);
        for (const r of check.rows) {
          assert.equal(r.bubOverflowX, false, `${vp.width}x${vp.height} ${r.id} must not overflow bubble horizontally`);
          assert.equal(r.outOfStage, false, `${vp.width}x${vp.height} ${r.id} must stay inside stage bounds`);
          assert.ok(r.rowW <= r.cap + 1.5, `${vp.width}x${vp.height} ${r.id} rowW=${r.rowW} must obey cap=${r.cap}`);
          assert.ok(Math.abs(r.rowW - r.bubW) <= 1.5, `${vp.width}x${vp.height} ${r.id} inner bubble must not double-squash inside row (${r.bubW} vs ${r.rowW})`);
        }
      }
    } finally {
      try { ws?.close(); } catch {}
      try { proc.kill("SIGTERM"); } catch {}
      await new Promise((r) => setTimeout(r, 120));
      try { proc.kill("SIGKILL"); } catch {}
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
