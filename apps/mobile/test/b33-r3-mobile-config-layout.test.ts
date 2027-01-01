/**
 * Behavioral regression tests for Round-3 mobile config layout fixes:
 * - `MobileModelsHarnessGrid`: responsive flex-wrap grid (zero horizontal ScrollView), all 5+
 *   harnesses including OpenCode visible with >= 44dp height, click & disabled & show-all wiring.
 * - `MobileMarketTabBar`: responsive 3x2 wrapping tab bar (zero horizontal clipping of 已安装 /
 *   扩展源), exact `seg-*` testIDs, >= 44dp height, Light/Dark palettes & fallback track color.
 * - `MobileConfigKeyboardFrame` & `useConfigScrollBottomPad`: unconditional static-ESM
 *   `PocketKeyboardAvoidingView` + `useHeaderHeight` + `useSafeAreaInsets` wiring with
 *   `{ flex: 1, minHeight: 0 }` and single-source-of-truth bottom clearance.
 *
 * Pure component-render & layout-geometry assertions only (zero source-file reads).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { ReactNode } from "react";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__b33R3MobCfgHost";
const ENV_KEY = "__b33R3MobCfgEnv";
const host = createInteractiveReactHost();
const env = { platform: "android" as "ios" | "android" | "web", windowHeight: 844, insetBottom: 24, headerHeight: 64 };
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[ENV_KEY] = env;

installMobileTsxHooks({
  namespace: "b33-r3-mob-cfg",
  transpileTs: true,
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react/jsx-dev-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Pressable = makeHost("Pressable");
      export const ScrollView = makeHost("ScrollView");
      export const Platform = {
        get OS() { return globalThis.${ENV_KEY}.platform; },
        select: (m) => m[globalThis.${ENV_KEY}.platform] ?? m.default,
      };
      export function useWindowDimensions() {
        return { width: 390, height: globalThis.${ENV_KEY}.windowHeight };
      }
      export default { View, Pressable, ScrollView, Platform, useWindowDimensions };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "react-native-safe-area-context": `
      export function useSafeAreaInsets() {
        return { top: 0, bottom: globalThis.${ENV_KEY}.insetBottom, left: 0, right: 0 };
      }
    `,
    "expo-router/react-navigation": `
      export function useHeaderHeight() {
        return globalThis.${ENV_KEY}.headerHeight;
      }
    `,
    "./PocketKeyboardAvoidingView": `
      import { createElement } from "react";
      export function PocketKeyboardAvoidingView(props) {
        return createElement("PocketKeyboardAvoidingView", props, props?.children);
      }
    `,
    "react-native-reanimated": `
      export const Easing = { bezier: () => (t) => t };
    `,
  },
});

const { MobileModelsHarnessGrid } = await import("../src/components/MobileModelsHarnessGrid.tsx");
const {
  MARKET_TAB_ITEM_PAD_X_PX,
  MARKET_TAB_MIN_TOUCH_HEIGHT_DP,
  MobileMarketTabBar,
  computeMarketTabWidthPx,
} = await import("../src/components/MobileMarketTabBar.tsx");
const {
  CONFIG_SCROLL_FRAME_STYLE,
  MobileConfigKeyboardFrame,
  useConfigScrollBottomPad,
} = await import("../src/components/MobileConfigKeyboardFrame.tsx");
const { MOBILE_ZERO_INSET_FLOOR_DP } = await import("../src/lib/mobileBottomBoundary.ts");
const { MARKET_TABS } = await import("../src/lib/mobileMarketHelpers.ts");
const { fonts, makePalette, radius, space } = await import("../src/theme/tokens.ts");

const SAMPLE_HARNESSES = [
  { id: "claude", label: "Claude Code", shortLabel: "Claude", available: true, probed: true, disabled: false, statusLabel: "可用", isMissing: false },
  { id: "codex", label: "Codex CLI", shortLabel: "Codex", available: true, probed: true, disabled: false, statusLabel: "可用", isMissing: false },
  { id: "agy", label: "Antigravity", shortLabel: "Antigravity", available: true, probed: true, disabled: false, statusLabel: "可用", isMissing: false },
  { id: "opencode", label: "OpenCode", shortLabel: "OpenCode", available: true, probed: true, disabled: false, statusLabel: "可用", isMissing: false },
  { id: "omp", label: "OMP", shortLabel: "OMP", available: false, probed: true, disabled: true, statusLabel: "未安装", isMissing: true },
] as const;

describe("R3-B MobileModelsHarnessGrid", () => {
  test("renders all 5 harnesses including OpenCode in a flex-wrap grid with zero horizontal ScrollView", () => {
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const p = makePalette(dark);
      const selected: string[] = [];
      let showedAll = 0;

      const tree = host.render(MobileModelsHarnessGrid, {
        items: SAMPLE_HARNESSES,
        activeId: "claude",
        busy: false,
        hiddenCount: 2,
        palette: p,
        dotColor: p.primary,
        fonts,
        pillRadius: radius.pill,
        renderAvatar: (id: string) => ({ $$type: "el", type: "Avatar", props: { id } }) as unknown as ReactNode,
        onSelect: (id: string) => selected.push(id),
        onShowAll: () => {
          showedAll += 1;
        },
      });

      assert.equal(findNodes(tree, (n) => n.tag === "ScrollView").length, 0, "harness grid must not use horizontal ScrollView");
      const grid = findNodes(tree, (n) => n.props.testID === "mobile-models-harness-grid")[0];
      assert.ok(grid, "expected mobile-models-harness-grid root node");
      const gridStyle = flattenStyle(grid.props.style);
      assert.equal(gridStyle.flexDirection, "row");
      assert.equal(gridStyle.flexWrap, "wrap");
      assert.equal(gridStyle.width, "100%");

      for (const item of SAMPLE_HARNESSES) {
        const btn = findNodes(tree, (n) => n.props.testID === `mobile-models-harness-${item.id}`)[0];
        assert.ok(btn, `expected harness button for ${item.shortLabel}`);
        const st = flattenStyle(btn.props.style);
        assert.ok(Number(st.minHeight) >= 44, `${item.shortLabel} touch target height must be >= 44dp`);
        assert.equal(st.maxWidth, "100%");
        assert.equal(btn.props.accessibilityRole, "radio");
        assert.equal((btn.props.accessibilityState as { checked?: boolean })?.checked, item.id === "claude");
      }

      const openCodeBtn = findNodes(tree, (n) => n.props.testID === "mobile-models-harness-opencode")[0]!;
      assert.equal(collectText(openCodeBtn.children), "OpenCode");
      assert.equal(flattenStyle(openCodeBtn.props.style).backgroundColor, p.surface2);
      const claudeBtn = findNodes(tree, (n) => n.props.testID === "mobile-models-harness-claude")[0]!;
      assert.equal(flattenStyle(claudeBtn.props.style).backgroundColor, p.accentContainer);

      (openCodeBtn.props.onPress as () => void)();
      assert.deepEqual(selected, ["opencode"]);

      const disabledBtn = findNodes(tree, (n) => n.props.testID === "mobile-models-harness-omp")[0]!;
      (disabledBtn.props.onPress as () => void)();
      assert.deepEqual(selected, ["opencode"], "disabled harness must ignore presses");

      const moreBtn = findNodes(tree, (n) => n.props.testID === "mobile-models-harness-show-all")[0]!;
      assert.ok(Number(flattenStyle(moreBtn.props.style).minHeight) >= 44);
      (moreBtn.props.onPress as () => void)();
      assert.equal(showedAll, 1);
    }
  });
});

describe("R3-B MobileMarketTabBar", () => {
  test("renders all 6 MARKET_TABS including 已安装 and 扩展源 in a wrapped tablist with >= 44dp touch targets", () => {
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const p = makePalette(dark);
      const picked: string[] = [];

      const tree = host.render(MobileMarketTabBar, {
        segments: MARKET_TABS,
        value: "all",
        onChange: (next: string) => picked.push(next),
        palette: { ...p, segmentedTrack: undefined },
        fonts,
        radius,
      });

      assert.equal(findNodes(tree, (n) => n.tag === "ScrollView").length, 0, "marketplace tab bar must not horizontally clip via ScrollView");
      const bar = findNodes(tree, (n) => n.props.testID === "mobile-marketplace-tab-bar")[0];
      assert.ok(bar, "expected mobile-marketplace-tab-bar root");
      const barStyle = flattenStyle(bar.props.style);
      assert.equal(barStyle.flexDirection, "row");
      assert.equal(barStyle.flexWrap, "wrap");
      assert.equal(barStyle.width, "100%");
      assert.equal(barStyle.backgroundColor, p.surface2, "missing segmentedTrack falls back to palette.surface2");

      for (const tab of MARKET_TABS) {
        const el = findNodes(tree, (n) => n.props.testID === `seg-${tab.value}`)[0];
        assert.ok(el, `expected tab button seg-${tab.value}`);
        assert.equal(collectText(el.children), tab.label);
        assert.equal(el.props.accessibilityRole, "tab");
        assert.equal((el.props.accessibilityState as { selected?: boolean })?.selected, tab.value === "all");
        const st = flattenStyle(el.props.style);
        assert.ok(Number(st.minHeight) >= MARKET_TAB_MIN_TOUCH_HEIGHT_DP, `tab ${tab.label} height must be >= 44dp`);
        assert.equal(st.flexBasis, "30%");
        assert.equal(st.flexGrow, 1);
        assert.equal(st.minWidth, 0);
      }

      const installedTab = findNodes(tree, (n) => n.props.testID === "seg-installed")[0]!;
      const sourcesTab = findNodes(tree, (n) => n.props.testID === "seg-sources")[0]!;
      (installedTab.props.onPress as () => void)();
      (sourcesTab.props.onPress as () => void)();
      assert.deepEqual(picked, ["installed", "sources"]);
    }
  });

  test("fits longest 3-character CJK tab labels cleanly across narrow and standard phone viewports", () => {
    const labelFontPx = 13;
    const minNeededForThreeCjk = 3 * labelFontPx + MARKET_TAB_ITEM_PAD_X_PX * 2;
    for (const viewportW of [320, 360, 390, 414, 430]) {
      const containerW = viewportW - space.lg * 2;
      const tabW = computeMarketTabWidthPx(containerW, 3);
      assert.ok(
        tabW >= minNeededForThreeCjk,
        `at ${viewportW}px viewport, 3-col tab width ${tabW.toFixed(1)}px must be >= ${minNeededForThreeCjk}px`,
      );
    }
  });
});

describe("R3-B MobileConfigKeyboardFrame & useConfigScrollBottomPad", () => {
  test("renders PocketKeyboardAvoidingView unconditionally with header offset and flex: 1 / minHeight: 0", () => {
    host.reset();
    env.headerHeight = 56;
    const tree = host.render(MobileConfigKeyboardFrame, {
      testID: "cfg-frame",
      style: { paddingHorizontal: 0 },
      children: { $$type: "el", type: "ScrollView", props: { testID: "inner-scroll" } } as unknown as ReactNode,
    });
    const kav = findNodes(tree, (n) => n.tag === "PocketKeyboardAvoidingView")[0];
    assert.ok(kav, "must render real PocketKeyboardAvoidingView without bare-View fallback");
    assert.equal(kav.props.testID, "cfg-frame");
    assert.equal(kav.props.keyboardVerticalOffset, 56);
    const st = flattenStyle(kav.props.style);
    assert.equal(CONFIG_SCROLL_FRAME_STYLE.flex, 1);
    assert.equal(CONFIG_SCROLL_FRAME_STYLE.minHeight, 0);
    assert.equal(st.flex, 1);
    assert.equal(st.minHeight, 0);
    assert.equal(st.paddingHorizontal, 0);
    assert.equal(st.paddingBottom, undefined, "frame must not double-pad bottom on top of ScrollView paddingBottom");
    assert.equal(findNodes(tree, (n) => n.props.testID === "inner-scroll").length, 1);
  });

  test("derives ScrollView bottom clearance from solveMobileBottomBoundary without double-padding iOS", () => {
    env.platform = "android";
    env.insetBottom = 28;
    env.windowHeight = 520;
    assert.equal(useConfigScrollBottomPad(), 28 + 16);

    env.insetBottom = 0;
    assert.equal(useConfigScrollBottomPad(), MOBILE_ZERO_INSET_FLOOR_DP + 16);

    env.platform = "ios";
    env.insetBottom = 34;
    assert.equal(
      useConfigScrollBottomPad(),
      MOBILE_ZERO_INSET_FLOOR_DP + 16,
      "iOS defers Home Indicator inset to contentInsetAdjustmentBehavior",
    );
  });
});
