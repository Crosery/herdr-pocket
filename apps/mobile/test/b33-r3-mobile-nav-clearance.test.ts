/**
 * Pure behavior and layout-geometry regression tests for R3-C mobile navigation clearance:
 * 1. Floating tab-bar list clearance accounts for the tab bar's top hairline border and
 *    keeps scroll viewports strictly above the bar across phone/tablet dimensions and insets.
 * 2. Unconsumed soft-keyboard overlap shrinks scroll viewports on iOS & Android edge-to-edge
 *    without double-subtracting on Android `adjustResize`.
 * 3. Standalone scrolling screens (`/settings`, `/today`) always keep safe tail clearance,
 *    including zero-inset Android devices.
 * 4. Real `ExperimentalSettingsView` rendering propagates `minHeight: 0`, `overflow: "hidden"`,
 *    `scrollIndicatorInsets`, `marginBottom`, `paddingBottom`, and keeps `故障排查` + return clickable.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { computeV3TabBarMetrics } from "../src/lib/layoutMetrics.ts";
import { SETTING_LABELS } from "../src/lib/phoneSettings.ts";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
const runtime = { bottomInset: 0 };
Object.assign(globalThis, { __r3cHost: host, __r3cState: runtime });

installMobileTsxHooks({
  namespace: "b33-r3-mobile-nav-clearance",
  transpileTs: true,
  stubs: {
    react: createVirtualReactHostSource("__r3cHost"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      export const View = "View";
      export const Text = "Text";
      export const ScrollView = "ScrollView";
      export const Pressable = "Pressable";
      export const StyleSheet = {
        create: (x) => x,
        flatten: (x) => (Array.isArray(x) ? Object.assign({}, ...x.filter(Boolean)) : x || {}),
        hairlineWidth: 0.5,
      };
    `,
    "react-native-paper": 'export const Text = "Text";',
    "react-native-safe-area-context":
      "export const useSafeAreaInsets = () => ({ top: 0, bottom: globalThis.__r3cState.bottomInset, left: 0, right: 0 });",
    "@expo/vector-icons": 'export const MaterialCommunityIcons = "Icon";',
    "../icons": 'export const CuteIcon = "Icon";',
    "../ui": 'export const SectionHeader = "SectionHeader";',
    "../pocket": `
      import { createElement as h } from "react";
      export const PocketSegmented = (p) => h("Segment", p, p.segments.map((item) =>
        h("Pressable", { onPress: () => p.onChange(item.value) }, item.label)));
    `,
    "../../theme/theme":
      'export const usePalette = () => ({ dark: globalThis.__r3cHost.isDark(), divider: "divider", ink: "ink", muted: "muted", faint: "faint", surface: "surface", surface2: "surface2", surface3: "surface3", accentBorder: "accentBorder", accentText: "accentText" });',
    "../../theme/tokens":
      "export const fonts = { body: 'b', bodySemi: 'bs', bodyBold: 'bb' }; export const radius = { card: 16, md: 12 }; export const space = { xs: 4, sm: 8, md: 12, lg: 16 };",
    "../../theme/pocketMotion":
      "export const useReducedMotionFlag = () => true; export const triggerCommitHaptic = () => {};",
  },
});

const {
  MOBILE_STACK_LAYER_GAP_DP,
  MOBILE_ZERO_INSET_FLOOR_DP,
} = await import("../src/lib/mobileBottomBoundary.ts");
const {
  EXPERIMENTAL_TAB_BAR_BORDER_DP,
  resolveStandaloneScrollBottomPad,
  resolveStickyBarBottomPad,
  solveMobileNavClearance,
} = await import("../src/lib/mobileNavClearance.ts");
const { ExperimentalSettingsView } = await import(
  "../src/components/experimental/ExperimentalSettingsView.tsx"
);

function renderSettings(props: Record<string, unknown>): RenderedNode[] {
  return host.render(
    ExperimentalSettingsView as (p: Record<string, unknown>) => unknown,
    props,
  );
}

test("floating /agents clearance includes tab-bar hairline border and stops strictly above the bar", () => {
  const viewports = [568, 640, 720, 844, 932];
  const insets = [0, 12, 24, 34, 48];
  for (const windowHeight of viewports) {
    for (const safeBottomInset of insets) {
      const v3 = computeV3TabBarMetrics(safeBottomInset);
      const res = solveMobileNavClearance({
        platform: "ios",
        windowHeight,
        screenHeight: windowHeight,
        safeBottomInset,
        tabBarMode: "floating",
        tabBarBorderWidth: 0.5,
        keyboardOpen: false,
        keyboardHeight: 0,
        keyboardConsumedByAncestor: false,
      });
      const expectedFootprint = v3.bottomOffset + v3.barHeight + EXPERIMENTAL_TAB_BAR_BORDER_DP;
      assert.equal(res.tabBarVisible, true);
      assert.equal(res.effectiveTabBarFootprint, expectedFootprint);
      assert.equal(res.scrollViewportBottomMargin, expectedFootprint + MOBILE_STACK_LAYER_GAP_DP);
      assert.ok(
        windowHeight - res.scrollViewportBottomMargin <=
          windowHeight - expectedFootprint - MOBILE_STACK_LAYER_GAP_DP,
      );
      assert.equal(res.scrollContentBottomPad, 16);
    }
  }
});

test("soft keyboard lifts unconsumed scroll viewports and avoids double-subtraction on Android adjustResize", () => {
  const iosEdge = solveMobileNavClearance({
    platform: "ios",
    windowHeight: 844,
    screenHeight: 844,
    safeBottomInset: 34,
    tabBarMode: "floating",
    keyboardOpen: true,
    keyboardHeight: 324,
    keyboardScreenY: 520,
    keyboardConsumedByAncestor: false,
  });
  assert.equal(iosEdge.tabBarVisible, false);
  assert.equal(iosEdge.effectiveTabBarFootprint, 0);
  assert.equal(iosEdge.scrollViewportBottomMargin, 324);
  assert.equal(iosEdge.scrollContentBottomPad, 34 + 16);

  const androidEdgeToEdge = solveMobileNavClearance({
    platform: "android",
    windowHeight: 844,
    screenHeight: 844,
    safeBottomInset: 24,
    tabBarMode: "floating",
    keyboardOpen: true,
    keyboardHeight: 300,
    keyboardScreenY: 544,
    keyboardConsumedByAncestor: false,
  });
  assert.equal(androidEdgeToEdge.androidAlreadyResized, false);
  assert.equal(androidEdgeToEdge.scrollViewportBottomMargin, 300);

  const androidResized = solveMobileNavClearance({
    platform: "android",
    windowHeight: 544,
    screenHeight: 844,
    safeBottomInset: 0,
    tabBarMode: "floating",
    keyboardOpen: true,
    keyboardHeight: 300,
    keyboardScreenY: 544,
    keyboardConsumedByAncestor: false,
  });
  assert.equal(androidResized.androidAlreadyResized, true);
  assert.equal(androidResized.scrollViewportBottomMargin, 0);
  assert.equal(androidResized.scrollContentBottomPad, MOBILE_ZERO_INSET_FLOOR_DP + 16);
});

test("seeded property check preserves clearance invariants across 500 viewport/inset/keyboard permutations", () => {
  let seed = 20270101;
  const nextInt = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };
  const modes = ["none", "docked", "floating"] as const;
  const platforms = ["ios", "android", "web"] as const;
  for (let i = 0; i < 500; i += 1) {
    const windowHeight = 320 + nextInt(800);
    const extraResize = nextInt(2) === 0 ? 0 : nextInt(340);
    const screenHeight = windowHeight + extraResize;
    const safeBottomInset = nextInt(56);
    const tabBarMode = modes[nextInt(modes.length)]!;
    const platform = platforms[nextInt(platforms.length)]!;
    const keyboardOpen = nextInt(2) === 1;
    const keyboardHeight = keyboardOpen ? 180 + nextInt(220) : 0;
    const keyboardConsumedByAncestor = nextInt(2) === 1;
    const res = solveMobileNavClearance({
      platform,
      windowHeight,
      screenHeight,
      safeBottomInset,
      tabBarMode,
      tabBarBorderWidth: nextInt(3) * 0.5,
      keyboardOpen,
      keyboardHeight,
      keyboardConsumedByAncestor,
    });
    assert.ok(Number.isFinite(res.scrollViewportBottomMargin) && res.scrollViewportBottomMargin >= 0);
    assert.ok(Number.isFinite(res.scrollContentBottomPad) && res.scrollContentBottomPad > 0);
    assert.ok(res.usableBottomY <= res.visibleBottomY);
    if (res.tabBarVisible && tabBarMode === "floating") {
      assert.ok(res.scrollViewportBottomMargin >= res.effectiveTabBarFootprint + MOBILE_STACK_LAYER_GAP_DP);
    }
    if (keyboardOpen && keyboardConsumedByAncestor) {
      assert.equal(res.unconsumedKeyboardTopY, res.visibleBottomY);
    }
  }
});

test("unmeasured windowHeight preserves natural flow without fabricating a device height", () => {
  for (const windowHeight of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
    const res = solveMobileNavClearance({
      platform: "web",
      windowHeight,
      safeBottomInset: 0,
      tabBarMode: "floating",
      keyboardOpen: false,
      keyboardHeight: 0,
      keyboardConsumedByAncestor: false,
    });
    assert.equal(res.scrollViewportBottomMargin, 0);
    assert.equal(res.effectiveTabBarFootprint, 0);
    assert.equal(res.visibleBottomY, 0);
    assert.equal(res.scrollContentBottomPad, resolveStandaloneScrollBottomPad(0));
    assert.equal(res.scrollContentBottomPad, MOBILE_ZERO_INSET_FLOOR_DP + 16);
  }
  assert.equal(resolveStandaloneScrollBottomPad(34), 50);
  assert.equal(resolveStandaloneScrollBottomPad(-5), MOBILE_ZERO_INSET_FLOOR_DP + 16);
});

test("resolveStickyBarBottomPad enforces zero-inset floor when closed and avoids dead gap while typing", () => {
  assert.equal(resolveStickyBarBottomPad(0, false, 8), MOBILE_ZERO_INSET_FLOOR_DP);
  assert.equal(resolveStickyBarBottomPad(34, false, 8), 42);
  assert.equal(resolveStickyBarBottomPad(34, true, 8), 8);
  assert.equal(resolveStickyBarBottomPad(0, true, 8), 8);
});

test("ExperimentalSettingsView bounds scroll viewport, propagates clearance, and keeps 故障排查 & back clickable", () => {
  for (const dark of [false, true]) {
    host.reset();
    host.setDark(dark);
    runtime.bottomInset = 0;
    const events: string[] = [];
    const baseTree = renderSettings({
      mode: "chat",
      onMode: (m: string) => events.push(`mode:${m}`),
      onBack: () => events.push("back"),
      onOpen: (id: string) => events.push(`open:${id}`),
      values: { ...SETTING_LABELS },
    });
    const rootStyle = flattenStyle(baseTree[0]?.props.style);
    assert.equal(rootStyle.flex, 1);
    assert.equal(rootStyle.minHeight, 0);
    assert.equal(rootStyle.overflow, "hidden");

    const scroll = findNodes(baseTree, (n) => n.props.testID === "experimental-settings-screen")[0];
    assert.ok(scroll);
    const scrollStyle = flattenStyle(scroll.props.style);
    const contentStyle = flattenStyle(scroll.props.contentContainerStyle);
    assert.equal(scrollStyle.flex, 1);
    assert.equal(scrollStyle.minHeight, 0);
    assert.equal(scrollStyle.marginBottom, 0);
    assert.equal(contentStyle.paddingBottom, MOBILE_ZERO_INSET_FLOOR_DP + 16);
    assert.deepEqual(scroll.props.scrollIndicatorInsets, { bottom: MOBILE_ZERO_INSET_FLOOR_DP + 16 });

    const supportBtn = findNodes(baseTree, (n) => n.props.testID === "phone-setting-support")[0];
    assert.ok(supportBtn);
    assert.match(collectText([supportBtn]), /故障排查/);
    (supportBtn.props.onPress as () => void)();

    const backBtn = findNodes(baseTree, (n) => n.props.testID === "phone-settings-back")[0];
    assert.ok(backBtn);
    (backBtn.props.onPress as () => void)();
    assert.deepEqual(events, ["open:support", "back"]);

    // Propagated live clearance overrides fallback (e.g. keyboard/safe-area aware screen wrapper)
    const customTree = renderSettings({
      mode: "chat",
      onMode: () => {},
      onBack: () => {},
      onOpen: () => {},
      values: { ...SETTING_LABELS },
      bottomPad: 44,
      viewportBottomInset: 120,
    });
    const customScroll = findNodes(customTree, (n) => n.props.testID === "experimental-settings-screen")[0];
    assert.ok(customScroll);
    assert.equal(flattenStyle(customScroll.props.style).marginBottom, 120);
    assert.equal(flattenStyle(customScroll.props.contentContainerStyle).paddingBottom, 44);
    assert.deepEqual(customScroll.props.scrollIndicatorInsets, { bottom: 44 });
  }
});
