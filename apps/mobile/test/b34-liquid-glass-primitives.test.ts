/**
 * Deterministic unit & virtual-render regression suite for Apple iOS 26 HIG Liquid Glass
 * mobile primitives (`glassTokens.ts`, `PocketGlassSurface.tsx`, `ExperimentalTabBar.tsx`,
 * `PhoneTabStrip.tsx`):
 * 1. Concentric corner radius math, warm Blush-Pink vs Paper theme detection, and Light/Dark
 *    surface token resolution across native iOS 26, non-native frosted, and Reduce Transparency.
 * 2. Native iOS 26 `UIGlassEffect` (`GlassView`) + `UIGlassContainerEffect` (`GlassContainer`)
 *    rendering, dynamic `colorScheme` sync, live `reduceTransparencyChanged` fallback, Android /
 *    older-iOS fallback, and zero-crash resilience when `expo-glass-effect` is unstubbed.
 * 3. `ExperimentalTabBar` floating glass pill geometry preserves `experimental-tab-bar`
 *    `paddingBottom === metrics.bottomOffset`, `experimental-tab-strip` `height === metrics.barHeight`,
 *    concentric active tab pill, and keyboard auto-hide on iOS & Android.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { MobileThemePackV1 } from "../src/lib/extensions.ts";
import {
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
const platformState = { OS: "ios" as "ios" | "android" | "web" };
const keyboardState = { keyboardOpen: false };
const insetState = { top: 47, bottom: 34, left: 0, right: 0 };
const a11yListeners = new Set<(enabled: boolean) => void>();
const a11yState = {
  reduceTransparency: false,
  emit(next: boolean) {
    a11yState.reduceTransparency = next;
    for (const fn of a11yListeners) fn(next);
  },
};

Object.assign(globalThis, {
  __b34GlassHost: host,
  __b34GlassPlatform: platformState,
  __b34GlassKeyboard: keyboardState,
  __b34GlassInsets: insetState,
  __b34GlassA11yListeners: a11yListeners,
  __b34GlassA11yState: a11yState,
});

installMobileTsxHooks({
  namespace: "b34-liquid-glass-primitives",
  transpileTs: true,
  stubs: {
    react: createVirtualReactHostSource("__b34GlassHost"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      export const View = "View";
      export const Text = "Text";
      export const Pressable = "Pressable";
      export const Platform = {
        get OS() { return globalThis.__b34GlassPlatform.OS; },
        select: (obj) => obj?.[globalThis.__b34GlassPlatform.OS] ?? obj?.default,
      };
      export const AccessibilityInfo = {
        isReduceTransparencyEnabled: async () => globalThis.__b34GlassA11yState.reduceTransparency,
        addEventListener: (ev, fn) => {
          if (ev === "reduceTransparencyChanged") globalThis.__b34GlassA11yListeners.add(fn);
          return { remove: () => { globalThis.__b34GlassA11yListeners.delete(fn); } };
        },
      };
      export const StyleSheet = {
        create: (x) => x,
        flatten: (x) => (Array.isArray(x) ? Object.assign({}, ...x.filter(Boolean)) : x || {}),
        hairlineWidth: 0.5,
      };
    `,
    "react-native-paper": 'export const Text = "Text";',
    "react-native-safe-area-context":
      "export const useSafeAreaInsets = () => globalThis.__b34GlassInsets;",
    "react-native-reanimated":
      "export const Easing = { bezier: () => (t) => t };",
    "../../theme/theme": `
      export function usePalette() {
        return globalThis.__b34GlassPalette;
      }
    `,
    "../theme/theme": `
      export function usePalette() {
        return globalThis.__b34GlassPalette;
      }
    `,
    "../icons": `
      import { createElement as h } from "react";
      export const CuteIcon = (p) => h("CuteIcon", p);
    `,
    "../../lib/assistant":
      "export const useAssistant = (sel) => sel({ unread: 2 });",
    "../../lib/mobileBotCollaborationClient":
      "export const computeNeedsYouBadgeCount = () => 0;",
    "../../lib/mobileTapHook":
      "export const notifyMobileTap = () => {};",
    "../../lib/useKeyboardState":
      "export const useKeyboardState = () => globalThis.__b34GlassKeyboard;",
    "../../theme/pocketMotion":
      "export const triggerCommitHaptic = () => {}; export const useReducedMotionFlag = () => false;",
    "./useSessionInbox":
      "export const useSessionInboxCount = () => 3;",
  },
});

const { MOBILE_BUILTIN_THEME_JSON } = await import("../src/lib/themePresets.ts");
const { makePalette } = await import("../src/theme/tokens.ts");
const { computeV3TabBarMetrics } = await import("../src/lib/layoutMetrics.ts");
const {
  LIQUID_GLASS_METRICS,
  computeConcentricRadius,
  detectWarmPinkPalette,
  resolveLiquidGlassStyle,
} = await import("../src/theme/glassTokens.ts");
const {
  PocketGlassContainer,
  PocketGlassSurface,
  configureLiquidGlassLoaderForTest,
  warmLiquidGlass,
} = await import("../src/components/PocketGlassSurface.tsx");
const { ExperimentalTabBar } = await import(
  "../src/components/experimental/ExperimentalTabBar.tsx"
);

const builtinPacks = MOBILE_BUILTIN_THEME_JSON as readonly MobileThemePackV1[];
const blushPack = builtinPacks.find((t) => t.id === "blush-pink") ?? null;
const paperPack = builtinPacks.find((t) => t.id === "minimal-white") ?? null;
Object.assign(globalThis, { __b34GlassPalette: makePalette(false, blushPack) });

describe("Apple iOS 26 HIG Liquid Glass tokens & concentric geometry", () => {
  test("computeConcentricRadius preserves pill radii and enforces >= 8pt floor", () => {
    assert.equal(computeConcentricRadius(LIQUID_GLASS_METRICS.pillRadius, 4), LIQUID_GLASS_METRICS.pillRadius);
    assert.equal(computeConcentricRadius(LIQUID_GLASS_METRICS.composerOuterRadius, LIQUID_GLASS_METRICS.composerInnerPad), 18);
    assert.equal(computeConcentricRadius(20, 12), 8);
    assert.equal(computeConcentricRadius(10, 8), 8);
  });

  test("detectWarmPinkPalette distinguishes Blush-Pink from Paper in both Light and Dark", () => {
    assert.ok(blushPack, "blush-pink built-in theme preset must exist");
    assert.ok(paperPack, "minimal-white built-in theme preset must exist");
    assert.equal(detectWarmPinkPalette(makePalette(false, blushPack)), true);
    assert.equal(detectWarmPinkPalette(makePalette(true, blushPack)), true);
    assert.equal(detectWarmPinkPalette(makePalette(false, paperPack)), false);
    assert.equal(detectWarmPinkPalette(makePalette(true, paperPack)), false);
  });

  test("resolveLiquidGlassStyle enforces native transparency, Reduce Transparency opacity, and Light/Dark colorScheme", () => {
    for (const pack of [blushPack, paperPack]) {
      for (const dark of [false, true]) {
        const pal = makePalette(dark, pack);
        for (const variant of ["chrome", "control", "composer", "capsule", "sheet"] as const) {
          const nativeGlass = resolveLiquidGlassStyle(pal, {
            variant,
            nativeGlassAvailable: true,
            reduceTransparency: false,
          });
          assert.equal(nativeGlass.useNativeGlass, true);
          assert.equal(nativeGlass.colorScheme, dark ? "dark" : "light");
          assert.equal(nativeGlass.backgroundColor, "transparent", "native UIGlassEffect must not paint opaque backgroundColor");
          assert.equal(nativeGlass.borderWidth, 0);
          assert.ok(nativeGlass.tintColor, "native glass should carry a subtle theme tint");

          const reduced = resolveLiquidGlassStyle(pal, {
            variant,
            nativeGlassAvailable: true,
            reduceTransparency: true,
          });
          assert.equal(reduced.useNativeGlass, false, "Reduce Transparency must disable native glass");
          assert.equal(reduced.backgroundColor, pal.surface, "Reduce Transparency must use opaque surface");
          assert.equal(reduced.borderColor, pal.divider);
          assert.equal(reduced.specularTopColor, "transparent");

          const androidFallback = resolveLiquidGlassStyle(pal, {
            variant,
            nativeGlassAvailable: false,
            reduceTransparency: false,
          });
          assert.equal(androidFallback.useNativeGlass, false);
          assert.match(androidFallback.backgroundColor, /^rgba\(/, "non-native frosted fallback should use translucent rgba");
          assert.notEqual(androidFallback.specularTopColor, "transparent");
        }
      }
    }
  });
});

describe("PocketGlassSurface & PocketGlassContainer native/fallback lifecycle", () => {
  test("renders native GlassView/GlassContainer on iOS 26+ and degrades live on Reduce Transparency or Android", async () => {
    const MockGlassView = "MockNativeGlassView";
    const MockGlassContainer = "MockNativeGlassContainer";
    let liquidAvailable = true;

    configureLiquidGlassLoaderForTest(async () => ({
      GlassView: MockGlassView as never,
      GlassContainer: MockGlassContainer as never,
      isLiquidGlassAvailable: () => liquidAvailable,
      isGlassEffectAPIAvailable: () => liquidAvailable,
    }));

    try {
      platformState.OS = "ios";
      a11yState.reduceTransparency = false;
      await warmLiquidGlass();

      // 1. iOS 26+ native Liquid Glass active (Light & Dark Blush-Pink)
      for (const dark of [false, true]) {
        const pal = makePalette(dark, blushPack);
        host.reset();
        const tree = host.render(PocketGlassSurface as never, {
          testID: "glass-pill",
          variant: "chrome",
          interactive: true,
          palette: pal,
          borderRadius: LIQUID_GLASS_METRICS.pillRadius,
        });
        host.flushEffects();
        const nativeNode = findNodes(tree, (n) => n.tag === MockGlassView)[0];
        assert.ok(nativeNode, `iOS 26 (${dark ? "dark" : "light"}) must render native GlassView`);
        assert.equal(nativeNode.props.glassEffectStyle, "regular");
        assert.equal(nativeNode.props.isInteractive, true);
        assert.equal(nativeNode.props.colorScheme, dark ? "dark" : "light");
        assert.equal(flattenStyle(nativeNode.props.style).backgroundColor, "transparent");
        assert.equal(flattenStyle(nativeNode.props.style).borderCurve, "continuous");
      }

      // 2. Optical grouping container renders native GlassContainer on iOS 26+
      host.reset();
      const containerTree = host.render(PocketGlassContainer as never, {
        testID: "glass-group",
        spacing: LIQUID_GLASS_METRICS.headerContainerSpacing,
      });
      const nativeContainer = findNodes(containerTree, (n) => n.tag === MockGlassContainer)[0];
      assert.ok(nativeContainer, "iOS 26 must render native GlassContainer");
      assert.equal(nativeContainer.props.spacing, LIQUID_GLASS_METRICS.headerContainerSpacing);

      // 3. Live Reduce Transparency toggle on a mounted surface immediately falls back to opaque View
      host.reset();
      const mountedGlass = host.render(PocketGlassSurface as never, {
        testID: "glass-pill",
        variant: "chrome",
        interactive: true,
        palette: makePalette(false, blushPack),
      });
      host.flushEffects();
      assert.equal(findNodes(mountedGlass, (n) => n.tag === MockGlassView).length, 1);
      a11yState.emit(true);
      const reducedTree = host.render(PocketGlassSurface as never, {
        testID: "glass-pill",
        variant: "chrome",
        interactive: true,
        palette: makePalette(false, blushPack),
      });
      assert.equal(findNodes(reducedTree, (n) => n.tag === MockGlassView).length, 0);
      const opaqueNode = findNodes(reducedTree, (n) => n.props.testID === "glass-pill")[0];
      assert.ok(opaqueNode);
      assert.equal(flattenStyle(opaqueNode.props.style).backgroundColor, makePalette(false, blushPack).surface);

      // 4. Older iOS (< 26) where isLiquidGlassAvailable() is false degrades cleanly to frosted View
      a11yState.emit(false);
      liquidAvailable = false;
      host.reset();
      const oldIosTree = host.render(PocketGlassSurface as never, {
        testID: "glass-pill",
        variant: "control",
        palette: makePalette(false, paperPack),
      });
      assert.equal(findNodes(oldIosTree, (n) => n.tag === MockGlassView).length, 0);
      assert.equal(findNodes(oldIosTree, (n) => n.props.testID === "glass-pill").length, 1);

      // 5. Android always renders fallback View and never invokes native GlassView
      liquidAvailable = true;
      platformState.OS = "android";
      host.reset();
      const androidTree = host.render(PocketGlassSurface as never, {
        testID: "glass-pill",
        variant: "chrome",
        palette: makePalette(true, blushPack),
      });
      assert.equal(findNodes(androidTree, (n) => n.tag === MockGlassView).length, 0);
      assert.equal(findNodes(androidTree, (n) => n.props.testID === "glass-pill").length, 1);

      // 6. Unstubbed / failing loader never throws (virtual Node test resilience)
      platformState.OS = "ios";
      configureLiquidGlassLoaderForTest(async () => {
        throw new Error("module not linked in virtual test");
      });
      await warmLiquidGlass();
      host.reset();
      const resilientTree = host.render(PocketGlassSurface as never, {
        testID: "glass-resilient",
        variant: "capsule",
        palette: makePalette(false, paperPack),
      });
      assert.equal(findNodes(resilientTree, (n) => n.props.testID === "glass-resilient").length, 1);
    } finally {
      a11yState.emit(false);
      platformState.OS = "ios";
      configureLiquidGlassLoaderForTest(null);
    }
  });
});

describe("ExperimentalTabBar floating Liquid Glass pill contract", () => {
  test("preserves v0310 clearance invariants, concentric active pill, and keyboard hide across iOS & Android", async () => {
    const MockGlassView = "MockNativeGlassView";
    configureLiquidGlassLoaderForTest(async () => ({
      GlassView: MockGlassView as never,
      isLiquidGlassAvailable: () => true,
      isGlassEffectAPIAvailable: () => true,
    }));

    try {
      const routes = ["agents", "index", "devices", "settings"].map((name) => ({ key: name, name }));
      const descriptors = Object.fromEntries(routes.map((r) => [r.key, { options: {} }]));
      const tabProps = {
        state: { index: 1, routes },
        descriptors,
        emitter: { emit: () => ({ defaultPrevented: false }) },
        navigateToTab: () => {},
      };

      for (const os of ["ios", "android"] as const) {
        platformState.OS = os;
        if (os === "ios") await warmLiquidGlass();
        for (const bottom of [0, 34]) {
          insetState.bottom = bottom;
          keyboardState.keyboardOpen = false;
          host.reset();
          const tree = host.render(ExperimentalTabBar as never, tabProps);
          const metrics = computeV3TabBarMetrics(bottom);

          const bar = findNodes(tree, (n) => n.props.testID === "experimental-tab-bar")[0];
          const pill = findNodes(tree, (n) => n.props.testID === "experimental-tab-pill")[0];
          const strip = findNodes(tree, (n) => n.props.testID === "experimental-tab-strip")[0];
          const activeSlot = findNodes(tree, (n) => n.props.testID === "experimental-tab-index")[0];

          assert.ok(bar && pill && strip && activeSlot, `${os}/bottom=${bottom}: tab bar nodes must mount`);
          assert.equal(flattenStyle(bar.props.style).paddingBottom, metrics.bottomOffset);
          assert.equal(flattenStyle(bar.props.style).backgroundColor, "transparent");
          assert.equal(flattenStyle(strip.props.style).height, metrics.barHeight);
          assert.equal(flattenStyle(pill.props.style).borderRadius, LIQUID_GLASS_METRICS.pillRadius);
          assert.equal(flattenStyle(activeSlot.props.style).borderRadius, LIQUID_GLASS_METRICS.pillRadius);
          if (os === "ios") {
            assert.equal(pill.tag, MockGlassView, "iOS 26 floating tab pill must use native GlassView");
            assert.equal(pill.props.isInteractive, true);
          }

          // Keyboard open must hide tab bar cleanly on both iOS and Android
          keyboardState.keyboardOpen = true;
          host.reset();
          const hidden = host.render(ExperimentalTabBar as never, tabProps);
          assert.equal(hidden.length, 0, `${os}: floating tab bar must hide while keyboard is open`);
        }
      }
    } finally {
      keyboardState.keyboardOpen = false;
      insetState.bottom = 34;
      platformState.OS = "ios";
      configureLiquidGlassLoaderForTest(null);
    }
  });
});
