import assert from "node:assert/strict";
import test from "node:test";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_QUIET_WAIT_HOST__";
const STATS_KEY = "__HP_QUIET_WAIT_STATS__";

const host = createInteractiveReactHost();
const stats = { loopCalls: 0, timingCalls: 0 };
const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[STATS_KEY] = stats;

const NS = "hp-mobile-quiet-wait";
installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    const v = (k: string) => ({ url: `virtual-${NS}:${k}`, shortCircuit: true as const });
    if (specifier === "../theme/pocketMotion") return v("pocketMotion");
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      import { createElement } from "react";
      const S = () => globalThis[${JSON.stringify(STATS_KEY)}];
      const mk = (tag) => (props) => createElement(tag, props, props?.children);
      export const View = mk("View");
      export const Pressable = mk("Pressable");
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
      export const Animated = {
        Value: function Val(v) { this.v = v; },
        View: mk("Animated.View"),
        loop: () => { S().loopCalls += 1; return { start() {}, stop() {} }; },
        timing: () => { S().timingCalls += 1; return { start() {}, stop() {} }; },
      };
      export default { View, Pressable, StyleSheet, Animated };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export const Text = (props) => createElement("Text", props, props?.children);
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export const MaterialCommunityIcons = (props) => createElement("Icon", props);
    `,
    pocketMotion: `export const POCKET_SPRING = {}; export const triggerCommitHaptic = () => {};`,
  },
});

const { CalmWaitingBubble } = await import("../src/components/MobileMuseElements.tsx");

test("CalmWaitingBubble appearance='status' renders polite status label with zero animated dot loops", () => {
  host.reset();
  stats.loopCalls = 0;
  stats.timingCalls = 0;
  const label = "正在整理当前工作区";
  const RenderBubble = CalmWaitingBubble as unknown as (p: Record<string, unknown>) => unknown;
  const tree = host.render(RenderBubble, {
    appearance: "status",
    accessibilityLabel: label,
    palette: { dark: false, muted: "#686D78", surface: "#FFFFFF", divider: "#E4E5EA" },
  });
  host.flushEffects();

  assert.equal(collectText(tree).includes(label), true, "status mode must render its exact accessibilityLabel");
  assert.equal(
    findNodes(tree, (n) => n.props?.accessibilityLiveRegion === "polite").length >= 1,
    true,
    "status mode must expose accessibilityLiveRegion='polite'",
  );
  assert.equal(stats.loopCalls, 0, "status mode must not start Animated.loop");
  assert.equal(stats.timingCalls, 0, "status mode must not start Animated.timing");
  assert.equal(findNodes(tree, (n) => n.tag === "Animated.View").length, 0, "status mode must not mount legacy bouncing dot pills");
});
