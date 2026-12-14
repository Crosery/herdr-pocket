import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const moduleName = "node:module";
const { registerHooks } = await import(moduleName);
type Context = { parentURL?: string };

const protocolUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

let registered = false;
function ensureHooks() {
  if (registered) return;
  registered = true;
  registerHooks({
    resolve(id: string, ctx: Context, next: (id: string, ctx: Context) => { url: string }) {
      if (id === "@herdr-pocket/protocol") return next(protocolUrl, ctx);
      if (id === "react-native-reanimated") {
        return {
          shortCircuit: true,
          url: "data:text/javascript," + encodeURIComponent("export const Easing = { bezier: () => () => 0 };"),
        };
      }
      if (ctx.parentURL?.endsWith("/lib/keyboardAvoidance.ts") && id === "./keyboardMetrics") {
        return next(new URL("../src/lib/keyboardMetrics.ts", import.meta.url).href, ctx);
      }
      if (ctx.parentURL?.endsWith("/theme/tokens.ts")) {
        if (id === "../lib/ansi") {
          return next(new URL("../src/lib/ansi.ts", import.meta.url).href, ctx);
        }
        if (id === "../lib/extensions") {
          return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent("export {};") };
        }
      }
      return next(id, ctx);
    },
  });
}

function readMobile(rel: string): string {
  return readFileSync(new URL(rel, import.meta.url), "utf8");
}

test("0328-IME-1: resolveAndroidImeAvoidance guarantees 0px occlusion and 0px dead gap across Android 14 adjustResize, Android 15/16 edge-to-edge, Gboard resize, Modal, and iOS", async () => {
  ensureHooks();
  const {
    resolveAndroidImeAvoidance,
    resolveAndroidAlreadyResized,
    shouldIgnoreForeignKeyboardEvent,
  } = await import("../src/lib/keyboardAvoidance.ts");
  const { sanitizeKeyboardCoordinates } = await import("../src/lib/keyboardMetrics.ts");

  // 1. Android <=14 adjustResize: window already shrunk to 574dp above 340dp IME -> 0px extra padding (0px dead gap)
  const kbA14 = sanitizeKeyboardCoordinates({ screenX: 0, screenY: 574, width: 411, height: 340 }, 411, 574, "android", 914);
  assert.equal(kbA14.kind, "shown");
  const resA14 = resolveAndroidImeAvoidance({
    platform: "android",
    frame: { x: 0, y: 0, width: 411, height: 486 },
    windowFrame: { x: 0, y: 88, width: 411, height: 486 },
    keyboard: kbA14,
    keyboardVerticalOffset: 88,
    windowHeight: 574,
    screenHeight: 914,
    bottomInset: 24,
  });
  assert.equal(resA14.alreadyResized, true);
  assert.equal(resA14.paddingBottom, 0);

  // 2. Android 15/16 targetSdk=36 Edge-to-Edge (3-button nav 48dp subtracted by ReactRootView) -> exact full 336dp lift
  const kbA16Nav = sanitizeKeyboardCoordinates({ screenX: 0, screenY: 578, width: 411, height: 288 }, 411, 866, "android", 914);
  const resA16Nav = resolveAndroidImeAvoidance({
    platform: "android",
    frame: { x: 0, y: 0, width: 411, height: 826 },
    windowFrame: { x: 0, y: 88, width: 411, height: 826 },
    keyboard: kbA16Nav,
    keyboardVerticalOffset: 88,
    windowHeight: 866,
    screenHeight: 914,
    bottomInset: 48,
  });
  assert.equal(resA16Nav.alreadyResized, false);
  assert.equal(resA16Nav.paddingBottom, 336);
  const composerBottomA16 = 88 + 826 - resA16Nav.paddingBottom;
  assert.equal(composerBottomA16, 578, "composer bottom must sit pixel-flush on top of keyboard");

  // 3. Android live keyboardDidChangeFrame: Gboard Pinyin bar (+44dp) -> Emoji drawer (+84dp) -> QWERTY -> Hidden
  const frameDeltas = [
    { screenY: 578, height: 288, expectedPad: 336 },
    { screenY: 534, height: 332, expectedPad: 380 },
    { screenY: 494, height: 372, expectedPad: 420 },
    { screenY: 578, height: 288, expectedPad: 336 },
  ];
  for (const step of frameDeltas) {
    const kb = sanitizeKeyboardCoordinates(
      { screenX: 0, screenY: step.screenY, width: 411, height: step.height },
      411,
      866,
      "android",
      914,
    );
    const out = resolveAndroidImeAvoidance({
      platform: "android",
      frame: { x: 0, y: 0, width: 411, height: 826 },
      windowFrame: { x: 0, y: 88, width: 411, height: 826 },
      keyboard: kb,
      keyboardVerticalOffset: 88,
      windowHeight: 866,
      screenHeight: 914,
      bottomInset: 48,
    });
    assert.equal(out.paddingBottom, step.expectedPad, `Gboard resize at screenY=${step.screenY}`);
  }
  const hiddenOut = resolveAndroidImeAvoidance({
    platform: "android",
    frame: { x: 0, y: 0, width: 411, height: 826 },
    windowFrame: { x: 0, y: 88, width: 411, height: 826 },
    keyboard: { kind: "hidden" },
    keyboardVerticalOffset: 88,
    windowHeight: 866,
    screenHeight: 914,
    bottomInset: 48,
  });
  assert.equal(hiddenOut.paddingBottom, 0);

  // 4. Inside React Native <Modal> (PocketSheet) on Android Edge-to-Edge: effectiveOffset is 0, full lift applied
  const modalOut = resolveAndroidImeAvoidance({
    platform: "android",
    frame: { x: 0, y: 0, width: 411, height: 914 },
    windowFrame: null,
    keyboard: kbA16Nav,
    keyboardVerticalOffset: 88,
    windowHeight: 866,
    screenHeight: 914,
    bottomInset: 48,
    insideModal: true,
  });
  assert.equal(modalOut.effectiveOffset, 0);
  assert.equal(modalOut.paddingBottom, 336);

  // 5. Foreign iOS keyboard event guard (from cc-haha pattern)
  assert.equal(shouldIgnoreForeignKeyboardEvent("ios", { isEventFromThisApp: false }), true);
  assert.equal(shouldIgnoreForeignKeyboardEvent("ios", { isEventFromThisApp: true }), false);
  assert.equal(shouldIgnoreForeignKeyboardEvent("ios", {}), false);
  assert.equal(shouldIgnoreForeignKeyboardEvent("android", { isEventFromThisApp: false }), false);

  // 6. resolveAndroidAlreadyResized defensive boundaries
  assert.equal(resolveAndroidAlreadyResized("ios", 500, 900, 340), false);
  assert.equal(resolveAndroidAlreadyResized("android", Number.NaN, 914, 340), false);
  assert.equal(resolveAndroidAlreadyResized("android", 890, 914, 340), false);
  assert.equal(resolveAndroidAlreadyResized("android", 574, 914, 340), true);

  // 7. Seeded 500-case fuzz sweep across Android/iOS geometries
  let seed = 0x328_0328;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let i = 0; i < 500; i++) {
    const platform = i % 2 === 0 ? "android" : "ios";
    const screenH = 667 + Math.floor(rand() * 320);
    const headerH = 56 + Math.floor(rand() * 60);
    const bottomInset = platform === "android" ? (i % 3 === 0 ? 48 : 24) : 34;
    const imeTotal = 220 + Math.floor(rand() * 170);
    const edgeToEdge = platform === "android" && i % 4 !== 0;
    const resized = platform === "android" && !edgeToEdge;
    const kbScreenY = screenH - imeTotal;
    const reportedKbH = edgeToEdge ? Math.max(120, imeTotal - bottomInset) : imeTotal;
    const winH = resized ? kbScreenY : edgeToEdge ? screenH - bottomInset : screenH;
    const containerH = resized ? Math.max(200, kbScreenY - headerH) : screenH - headerH;
    const kb = sanitizeKeyboardCoordinates(
      { screenX: 0, screenY: kbScreenY, width: 400, height: reportedKbH },
      400,
      winH,
      platform,
      screenH,
    );
    const res = resolveAndroidImeAvoidance({
      platform,
      frame: { x: 0, y: 0, width: 400, height: containerH },
      windowFrame: { x: 0, y: headerH, width: 400, height: containerH },
      keyboard: kb,
      keyboardVerticalOffset: headerH,
      windowHeight: winH,
      screenHeight: screenH,
      bottomInset,
    });
    assert.ok(Number.isFinite(res.paddingBottom) && res.paddingBottom >= 0);
    if (kb.kind === "shown" && containerH - res.paddingBottom > 140) {
      const bottomAfterPad = headerH + containerH - res.paddingBottom;
      assert.ok(
        Math.abs(bottomAfterPad - kbScreenY) <= 1,
        `case ${i} (${platform}, resized=${resized}): bottomAfterPad=${bottomAfterPad} vs kbScreenY=${kbScreenY}`,
      );
    }
  }
});

test("0328-COMPOSER-2: computeAgentComposerRowFit guarantees 0px clipping across every width 320..440dp + tablets and all text scales & action modes", async () => {
  ensureHooks();
  const { computeAgentComposerRowFit } = await import("../src/lib/keyboardAvoidance.ts");

  const widths = [...Array.from({ length: 121 }, (_, idx) => 320 + idx), 744, 834, 1024];
  const scales = [0.85, 1, 1.15, 1.3, 1.6];
  const modes = [
    { stopOnly: false, stopBesideSend: false },
    { stopOnly: true, stopBesideSend: false },
    { stopOnly: false, stopBesideSend: true },
  ] as const;

  for (const w of widths) {
    for (const ts of scales) {
      for (const mode of modes) {
        for (const effortLen of [1, 2, 3]) {
          const fit = computeAgentComposerRowFit({
            windowWidth: w,
            textScale: ts,
            hasModelPill: true,
            hasThinkingPill: true,
            hasUsagePill: true,
            stopOnly: mode.stopOnly,
            stopBesideSend: mode.stopBesideSend,
            thinkingLabelLength: effortLen,
          });
          assert.equal(fit.clippedPx, 0, `clipped ${fit.clippedPx}px at w=${w}, ts=${ts}, mode=${JSON.stringify(mode)}`);
          assert.ok(
            fit.totalRequiredWidth <= fit.innerCardWidth,
            `total ${fit.totalRequiredWidth} > innerCard ${fit.innerCardWidth} at w=${w}, ts=${ts}`,
          );
          assert.ok(fit.modelMinWidth > 0 && fit.modelMinWidth <= fit.modelMaxWidth, `invalid model bounds at w=${w}`);
          assert.ok(fit.thinkingWidth > 0 && fit.usageWidth > 0, `thinking & usage visible at w=${w}`);
        }
      }
    }
  }

  // Specific check for 1000025204.jpg viewport (~411dp Android 14 phone, 1x scale, idle)
  const phone411 = computeAgentComposerRowFit({
    windowWidth: 411,
    textScale: 1,
    hasModelPill: true,
    hasThinkingPill: true,
    hasUsagePill: true,
    thinkingLabelLength: 1,
  });
  assert.equal(phone411.clippedPx, 0);
  assert.equal(phone411.usageMode, "percent");
  assert.ok(phone411.modelMaxWidth >= 90, `model pill readable (${phone411.modelMaxWidth}dp) on 411dp phone`);
});

test("0328-VISUAL-3: Desktop-aligned monochrome quota & progress palettes contain zero mint green and zero harsh cyan", async () => {
  ensureHooks();
  const {
    resolveAgentQuotaChipTone,
    resolveQuotaPaceBadgeTone,
    resolveContextProgressColor,
    resolveQuotaProgressColor,
  } = await import("../src/lib/keyboardAvoidance.ts");
  const { makePalette } = await import("../src/theme/tokens.ts");

  for (const dark of [false, true]) {
    const p = makePalette(dark);
    const forbiddenGreensAndCyan = new Set([
      p.mint.toLowerCase(),
      p.mintContainer.toLowerCase(),
      p.sky.toLowerCase(),
      p.skyContainer.toLowerCase(),
      "#15803d",
      "#dcfce7",
      "#0369a1",
    ]);

    const okChip = resolveAgentQuotaChipTone("ok", p, false);
    const okChipActive = resolveAgentQuotaChipTone("ok", p, true);
    for (const c of [okChip.fg, okChip.icon, okChip.bg, okChip.border, okChipActive.fg, okChipActive.bg, okChipActive.border]) {
      assert.equal(forbiddenGreensAndCyan.has(c.toLowerCase()), false, `unexpected green/cyan ${c} on ok quota chip (dark=${dark})`);
    }
    assert.equal(okChip.fg, p.ink);
    assert.equal(okChip.bg, p.surface2);

    const warnChip = resolveAgentQuotaChipTone("warn", p, false);
    assert.equal(warnChip.fg, p.warn);
    const badChip = resolveAgentQuotaChipTone("bad", p, false);
    assert.equal(badChip.fg, p.error);

    const relaxedPace = resolveQuotaPaceBadgeTone("relaxed", p);
    assert.equal(forbiddenGreensAndCyan.has(relaxedPace.fg.toLowerCase()), false);
    assert.equal(forbiddenGreensAndCyan.has(relaxedPace.bg.toLowerCase()), false);

    // Context & quota bars: monochrome ink healthy, amber warn, red critical
    assert.equal(resolveContextProgressColor(36.9, p), p.ink);
    assert.equal(resolveContextProgressColor(70, p), p.warn);
    assert.equal(resolveContextProgressColor(90, p), p.error);

    assert.equal(resolveQuotaProgressColor(73.7, p), p.ink);
    assert.equal(resolveQuotaProgressColor(51.7, p), p.ink);
    assert.equal(resolveQuotaProgressColor(35, p), p.warn);
    assert.equal(resolveQuotaProgressColor(12, p), p.error);
  }
});

test("0328-SOURCE-4: Structural & anti-regression guards across agent/[key].tsx, detail.tsx, PocketKeyboardAvoidingView.tsx, and useKeyboardState.ts", () => {
  const agentKeySrc = readMobile("../src/app/agent/[key].tsx");
  const detailSrc = readMobile("../src/components/detail.tsx");
  const kavSrc = readMobile("../src/components/PocketKeyboardAvoidingView.tsx");
  const kbStateSrc = readMobile("../src/lib/useKeyboardState.ts");

  // 1. IME avoidance hardening
  assert.match(kavSrc, /collapsable=\{false\}/, "PocketKeyboardAvoidingView must set collapsable={false} for Android Fabric measureInWindow");
  assert.match(kavSrc, /resolveAndroidImeAvoidance\(/, "PocketKeyboardAvoidingView must delegate to resolveAndroidImeAvoidance");
  assert.match(kavSrc, /IME_MEASURE_SETTLE_DELAY_MS/, "PocketKeyboardAvoidingView must schedule Android settle re-measurement");
  assert.match(kbStateSrc, /keyboardDidChangeFrame/, "useKeyboardState must subscribe to Android keyboardDidChangeFrame for Gboard height shifts");
  assert.match(kbStateSrc, /shouldIgnoreForeignKeyboardEvent/, "useKeyboardState must ignore foreign iOS keyboard events");

  // 2. Agent Detail header & SubDetail: zero green dots / mint pills
  assert.equal(/statusColors\(["']working["']/.test(agentKeySrc), false, "agent/[key].tsx must not render mint-green statusColors('working')");
  const deviceLineMatch = agentKeySrc.match(/function DeviceLine[\s\S]*?\n\}/);
  assert.ok(deviceLineMatch, "DeviceLine component expected");
  assert.equal(/borderRadius:\s*4/.test(deviceLineMatch[0]), false, "DeviceLine must not render a distracting status dot beside host name");

  // 3. detail.tsx: zero mint green quota pills, zero cyan sky progress bars, swipe-down PocketSheet usage card, zero-clipping composer row
  assert.equal(/statusColors\(["']working["']/.test(detailSrc), false, "detail.tsx must not use mint-green statusColors('working') for quota/pace pills");
  assert.equal(/p\.sky/.test(detailSrc), false, "detail.tsx must not use harsh cyan p.sky for cache or quota bars");
  assert.match(detailSrc, /resolveAgentQuotaChipTone\(/);
  assert.match(detailSrc, /resolveContextProgressColor\(/);
  assert.match(detailSrc, /resolveQuotaProgressColor\(/);
  assert.match(detailSrc, /const usageCardNode = usageOpen \? \(\s*<Modal/, "Context Window & Quota card must render inside swipe-down/tap-outside dismissible Modal sheet");
  assert.match(detailSrc, /shouldDismissSheetSwipe\(/, "Context Window & Quota sheet must support finger-following swipe-down dismissal");
  assert.match(detailSrc, /点击空白处关闭用量卡片/, "Context Window & Quota sheet must support tap-outside dismissal");
  assert.match(detailSrc, /computeAgentComposerRowFit\(/, "Classic chat bottom composer must use non-clipping computeAgentComposerRowFit");
  assert.match(detailSrc, /resolveAndroidAlreadyResized\(/, "detail.tsx must use resolveAndroidAlreadyResized instead of inline 0.65 magic number");
  assert.equal(/keyboardHeight \* 0\.65/.test(detailSrc), false, "detail.tsx must not hardcode inline 0.65 magic number");
  assert.match(detailSrc, /const WaitingCard = memo\(/, "WaitingCard must be memoized to avoid draft-typing recomputation");

  // 4. Zero emojis in newly polished surfaces
  const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  assert.equal(EMOJI_RE.test(kavSrc), false, "PocketKeyboardAvoidingView must remain emoji-free");
  assert.equal(EMOJI_RE.test(kbStateSrc), false, "useKeyboardState must remain emoji-free");
});
