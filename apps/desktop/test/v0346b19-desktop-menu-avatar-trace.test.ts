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
import fs from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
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

const { AssistantThinkingOrb } = await import("../src/components/AssistantThinkingOrb");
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
});
