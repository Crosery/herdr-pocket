import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AgentModelsResult } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_ISSUE130_MOBILE_HOST__";
const STORAGE_KEY = "__HP_ISSUE130_MOBILE_STORAGE__";

const host = createInteractiveReactHost();
const storageMap = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[STORAGE_KEY] = storageMap;

const NS = "hp-issue130-mobile";
installMobileTsxHooks({
  namespace: NS,
  transpileTs: true,
  stripBinaryRequires: true,
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.${STORAGE_KEY}.get(k) ?? null; },
        async setItem(k, v) { globalThis.${STORAGE_KEY}.set(k, String(v)); },
        async removeItem(k) { globalThis.${STORAGE_KEY}.delete(k); },
      };
    `,
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const Image = makeHost("Image");
      export const Modal = (props) => (props.visible ? createElement("Modal", props, props.children) : null);
      export const Platform = { OS: "ios", Version: "18.0", select: (m) => m.ios ?? m.default, constants: {} };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const StyleSheet = {
        hairlineWidth: 0.5,
        create: (s) => s,
        flatten: (s) => (!s ? {} : Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean).map((x) => StyleSheet.flatten(x))) : s),
      };
      export default { Platform, View, ScrollView, Pressable, TextInput, Text, Image, Modal, StyleSheet, Dimensions };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "expo-haptics": `export async function selectionAsync() {} export async function impactAsync() {} export const ImpactFeedbackStyle = { Light: "light" };`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t }; export default {};`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "react-native-svg": `import { createElement } from "react"; export function SvgXml(props) { return createElement("SvgXml", props); }`,
    "../theme/theme": `
      import { makePalette } from "../src/theme/tokens.ts";
      export function usePalette() { return makePalette(globalThis[${JSON.stringify(HOST_KEY)}].isDark()); }
    `,
    "./ModelBrandIcon": `import { createElement } from "react"; export function ModelBrandIcon(props) { return createElement("ModelBrandIcon", props); }`,
    "./pocket": `
      import { createElement } from "react";
      export function PocketSheet(props) { return props.visible ? createElement("PocketSheet", props, props.headerRight, props.children) : null; }
      export function PocketButton(props) { return createElement("Pressable", { accessibilityLabel: props.a11y, onPress: props.onPress }, props.children); }
      export function PocketSearch(props) { return createElement("PocketSearch", props); }
      export function PocketSpinner(props) { return createElement("PocketSpinner", props); }
    `,
  },
});

const {
  REMEMBERED_MODEL_EFFORT_STORAGE_KEY,
  clearRememberedModelEffortsForTest,
  getRememberedModelEffort,
  hydrateRememberedModelEfforts,
  rememberModelEffort,
  resetRememberedModelEffortsMemoryForTest,
} = await import("../src/lib/modelSwitchStatus.ts");
const { isEquivalentMobileModel } = await import("../src/lib/mobileModelSelection.ts");
const { EffortMeter, MobileModelPickerSheet } = await import("../src/components/MobileModelPickerSheet.tsx");

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

describe("Issue #130: Mobile remembered effort persistence, key normalization, and honest unset picker", () => {
  test("persists valuesByModel to AsyncStorage, normalizes provider/leaf + dot/hyphen + effort suffixes, and keeps strict membership (no clamping)", async () => {
    clearRememberedModelEffortsForTest();
    await new Promise((r) => setTimeout(r, 0));
    await hydrateRememberedModelEfforts();

    rememberModelEffort("anthropic/claude-opus-5-6:low", "xhigh");
    await new Promise((r) => setTimeout(r, 0));

    // Persisted in AsyncStorage
    const persistedRaw = storageMap.get(REMEMBERED_MODEL_EFFORT_STORAGE_KEY);
    assert.ok(persistedRaw, "rememberModelEffort must persist valuesByModel to AsyncStorage");
    assert.equal(JSON.parse(persistedRaw).valuesByModel["anthropic/claude-opus-5-6"], "xhigh");

    // Cold-restart simulation: clear memory only and re-hydrate from AsyncStorage
    resetRememberedModelEffortsMemoryForTest();
    await hydrateRememberedModelEfforts();

    // Equivalent provider/leaf, dot/hyphen, and :effort / -effort lookups all resolve
    const levels = ["low", "medium", "high", "xhigh"];
    assert.equal(getRememberedModelEffort("anthropic/claude-opus-5-6", levels), "xhigh");
    assert.equal(getRememberedModelEffort("anthropic/claude-opus-5.6", levels), "xhigh");
    assert.equal(getRememberedModelEffort("claude-opus-5.6", levels), "xhigh");
    assert.equal(getRememberedModelEffort("claude-opus-5-6-medium", levels), "xhigh");

    // Distinct explicit provider must NOT cross-match
    assert.equal(getRememberedModelEffort("openai/claude-opus-5-6", levels), undefined);

    // Strict membership preserved (no clamping when stored level is unsupported)
    assert.equal(getRememberedModelEffort("anthropic/claude-opus-5-6", ["low", "medium"]), undefined);

    // clearRememberedModelEffortsForTest wipes both memory and AsyncStorage
    clearRememberedModelEffortsForTest();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(getRememberedModelEffort("anthropic/claude-opus-5-6", levels), undefined);
    assert.equal(storageMap.get(REMEMBERED_MODEL_EFFORT_STORAGE_KEY), undefined);
  });

  test("isEquivalentMobileModel equates provider/leaf + dot/hyphen for non-Codex while staying strict for Codex", () => {
    assert.equal(isEquivalentMobileModel("anthropic/claude-opus-5-6", "claude-opus-5.6", false), true);
    assert.equal(isEquivalentMobileModel("provA/claude-opus-5-6", "provB/claude-opus-5.6", false), false);
    assert.equal(isEquivalentMobileModel("provider/gpt-5.4", "gpt-5.4", true), false);
    assert.equal(isEquivalentMobileModel("provider/gpt-5.4", "provider/gpt-5.4:high", true), true);
  });

  test("MobileModelPickerSheet renders honest unset pill (0 dots, inactive, >=44pt, zero emojis) when effectiveCurrentThinking is empty", () => {
    const RenderSheet = MobileModelPickerSheet as unknown as (props: Record<string, unknown>) => unknown;
    const sampleData: AgentModelsResult = {
      harness: "omp",
      currentModel: "anthropic/claude-opus-5-6",
      thinkingLevels: ["low", "medium", "high", "xhigh"],
      canSwitch: true,
      models: [{ id: "anthropic/claude-opus-5-6", label: "Claude Opus 5.6", source: "current" }],
    };

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const tree = host.render(RenderSheet, {
        visible: true,
        harness: "omp",
        isOmp: true,
        isCodex: false,
        activeModelData: sampleData,
        effectiveCurrentModel: "anthropic/claude-opus-5-6",
        resolvedLookupModel: "anthropic/claude-opus-5-6",
        effectiveCurrentThinking: "",
        thinkingLevels: ["low", "medium", "high", "xhigh"],
        modelLoading: false,
        modelSwitching: false,
        modelError: null,
        switchOutcome: null,
        modelFilter: "",
        ompTab: "session",
        editingRole: null,
        onFilterChange: () => {},
        onOmpTabChange: () => {},
        onEditingRoleChange: () => {},
        onSelectModel: () => {},
        onSelectThinking: () => {},
        onSelectRoleModel: () => {},
        onRetry: () => {},
        onRefresh: () => {},
        onDismiss: () => {},
      });

      const text = collectText(tree);
      assert.ok(text.includes("默认（未指定）"), "unset effort must render honest '默认（未指定）' pill");
      assert.equal(EMOJI_RE.test(text), false, "zero emojis allowed");

      const unsetPill = findNodes(
        tree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "默认思考强度（未指定）",
      )[0];
      assert.ok(unsetPill, "must render unset default radio pill");
      assert.equal((unsetPill.props.accessibilityState as { checked?: boolean })?.checked, false);
      const pillStyle = flattenStyle(unsetPill.props.style);
      assert.ok(Number(pillStyle.minHeight) >= 44, "unset pill touch target must be >= 44pt");

      // Check rendered EffortMeter inside unset pill has 0 filled dots (never fake 2-dot medium!)
      const dotViews = findNodes(
        [unsetPill],
        (n) => n.tag === "View" && flattenStyle(n.props.style).width === 5 && flattenStyle(n.props.style).height === 5,
      );
      assert.equal(dotViews.length, 4, "unset pill EffortMeter must render 4 unfilled dot indicators");
      for (const dot of dotViews) {
        assert.equal(flattenStyle(dot.props.style).opacity, 0.65, "unset pill must have 0 filled dots (never fake medium)");
      }
    }
  });
});
