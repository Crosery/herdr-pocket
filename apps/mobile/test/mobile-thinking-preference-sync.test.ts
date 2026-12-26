import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AgentModelsResult } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_MOBILE_130_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

function createReactStubSource(): string {
  return `
    const h = () => globalThis[${JSON.stringify(HOST_KEY)}];
    export const Fragment = Symbol.for("react.fragment");
    export function createElement(type, props, ...children) {
      const p = Object.assign({}, props || {});
      if (children.length === 1) p.children = children[0];
      else if (children.length > 1) p.children = children;
      return { $$type: "el", type, key: p.key ?? null, props: p };
    }
    export function memo(fn) { return fn; }
    export function useMemo(fn) { return fn(); }
    export function useCallback(fn) { return fn; }
    export function useState(init) { return h().useState(init); }
    export function useRef(init) { return h().useRef(init); }
    export function useEffect(fn, deps) { return h().useEffect(fn, deps); }
    export default { Fragment, createElement, memo, useMemo, useCallback, useState, useRef, useEffect };
  `;
}

installMobileTsxHooks({
  namespace: "hp-mobile-130",
  stubs: {
    react: createReactStubSource(),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react/jsx-dev-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      import React from "react";
      const mk = (tag) => (props) => React.createElement(tag, props, props?.children);
      export const View = mk("View");
      export const Pressable = mk("Pressable");
      export const ScrollView = mk("ScrollView");
      export const Text = mk("Text");
      export const Platform = { OS: "ios", constants: {} };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { create: (s) => s, flatten: (s) => s };
      export default { View, Pressable, ScrollView, Text, Platform, AppState, StyleSheet };
    `,
    "./relay": `export class RelayError extends Error {}; export async function pairDevice() { return {}; } export function normalizeServer(s) { return s; } export async function revokeDevice() {} export function startLink() {} export function stopLink() {}`,
    "./auth": `export async function clearToken() {} export async function loadToken() { return null; } export async function saveToken() {}`,
    "./mock": `export function isMockServer() { return false; }`,
    "./store": `export const useSettings = { getState: () => ({ server: "", deviceId: "" }) };`,
    "react-native-paper": `
      import React from "react";
      export const Text = (props) => React.createElement("Text", props, props?.children);
    `,
    "react-native-reanimated": `export default {};`,
    "../theme/tokens": `
      export const fonts = { body: "body", bodySemi: "bodySemi", bodyBold: "bodyBold", mono: "mono", monoBold: "monoBold" };
      export const radius = { sm: 6, md: 10, card: 14, pill: 999 };
      export const space = { xs: 6, sm: 10, md: 14, lg: 18, xl: 24 };
    `,
    "@expo/vector-icons": `
      import React from "react";
      export const MaterialCommunityIcons = (props) => React.createElement("Icon", props);
    `,
    "../theme/theme": `
      export const usePalette = () => ({
        ink: "#111", muted: "#666", faint: "#999",
        surface: "#fff", surface2: "#f5f5f5", surface3: "#eaeaea",
        divider: "#ddd", primary: "#16a34a",
        accentContainer: "#dcfce7", accentText: "#166534", accentBorder: "#86efac",
        mint: "#16a34a", mintContainer: "#dcfce7",
        warn: "#b45309", warnContainer: "#fef3c7",
        error: "#dc2626", errorContainer: "#fee2e2", errorBorder: "#fca5a5",
      });
    `,
    "./ModelBrandIcon": `
      import React from "react";
      export const ModelBrandIcon = (props) => React.createElement("ModelBrandIcon", props);
    `,
    "./pocket": `
      import React from "react";
      export const PocketSheet = ({ visible, children, title }) =>
        visible ? React.createElement("PocketSheet", { title }, children) : null;
      export const PocketButton = (props) =>
        React.createElement("Pressable", { accessibilityLabel: props.a11y, onPress: props.onPress }, props.children);
      export const PocketSearch = (props) => React.createElement("PocketSearch", props);
      export const PocketSpinner = () => React.createElement("PocketSpinner");
    `,
  },
});

const modelSwitchStatus = await import("../src/lib/modelSwitchStatus.ts");
const mobileModelSelection = await import("../src/lib/mobileModelSelection.ts");
const mobileSession = await import("../src/lib/session.ts");
const { MobileModelPickerSheet } = await import("../src/components/MobileModelPickerSheet.tsx");

describe("Mobile thinking preference persistence, equivalence normalization, and neutral default indicator (#130)", () => {
  test("persists valuesByModel via attached AsyncStorage and hydrates across restarts with normalized key matching", async () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      async getItem(key: string) { return store.get(key) ?? null; },
      async setItem(key: string, val: string) { store.set(key, val); },
      async removeItem(key: string) { store.delete(key); },
    };

    modelSwitchStatus.attachRememberedEffortStorage(fakeStorage);
    modelSwitchStatus.clearRememberedModelEffortsForTest();

    modelSwitchStatus.rememberModelEffort("anthropic/claude-opus-5.6[1m]", "xhigh");
    modelSwitchStatus.rememberModelEffort("openai/gpt-6.2-astra-high", "max");
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(store.size >= 1, "rememberModelEffort must persist valuesByModel to storage");

    // Simulate cold restart: wipe in-memory state only, keep persisted storage, then hydrate
    modelSwitchStatus.clearRememberedModelEffortsForTest({ keepStorage: true });
    assert.equal(modelSwitchStatus.getRememberedModelEffort("anthropic/claude-opus-5-6"), undefined);

    await modelSwitchStatus.hydrateRememberedModelEfforts(fakeStorage);

    assert.equal(
      modelSwitchStatus.getRememberedModelEffort("claude-opus-5-6", ["low", "medium", "high", "xhigh"]),
      "xhigh",
    );
    assert.equal(
      modelSwitchStatus.getRememberedModelEffort("anthropic/claude-opus-5-6", ["low", "medium", "high", "xhigh"]),
      "xhigh",
    );
    assert.equal(
      modelSwitchStatus.getRememberedModelEffort("claude-opus-5.6-none", ["low", "medium", "high", "xhigh"]),
      "xhigh",
    );
    assert.equal(
      modelSwitchStatus.getRememberedModelEffort("gpt-6-2-astra", ["low", "medium", "high", "xhigh", "max"]),
      "max",
    );
    assert.equal(
      modelSwitchStatus.getRememberedModelEffort("azure/gpt-6.2-astra", ["low", "medium", "high", "xhigh", "max"]),
      undefined,
    );

    modelSwitchStatus.clearRememberedModelEffortsForTest();
    modelSwitchStatus.attachRememberedEffortStorage(null);
  });

  test("isEquivalentMobileModel and mobile timeout reconciliation normalize dot-vs-hyphen versions, [1m] brackets, and effort suffixes", async () => {
    const { isEquivalentMobileModel } = mobileModelSelection;
    assert.equal(isEquivalentMobileModel("anthropic/claude-opus-5.6[1m]", "claude-opus-5-6"), true);
    assert.equal(isEquivalentMobileModel("claude-opus-4.6 [1m]", "anthropic/claude-opus-4-6"), true);
    assert.equal(isEquivalentMobileModel("gpt-6.2-astra-xhigh", "openai/gpt-6.2-astra"), true);
    assert.equal(isEquivalentMobileModel("claude-opus-4-6-none", "claude-opus-4.6"), true);
    assert.equal(isEquivalentMobileModel("openai/gpt-6.2-astra", "azure/gpt-6.2-astra"), false);
    assert.equal(isEquivalentMobileModel("gemini-4-neon-high", "gemini-4-neon-xhigh"), false);

    const rec = await mobileSession.reconcileMobileModelSwitchAfterTimeout({
      requested: { modelId: "anthropic/claude-opus-5-6", thinkingLevel: "xhigh" },
      fetchModels: async () => ({ currentModel: "claude-opus-5.6[1m]", currentThinking: "xhigh" }),
    });
    assert.equal(rec.outcome, "confirmed");
  });

  test("MobileModelPickerSheet renders neutral 0-dot indicator instead of misleading 2-dot medium when effectiveCurrentThinking is empty, and highlights xhigh when known", () => {
    const RenderSheet = MobileModelPickerSheet as unknown as (props: Record<string, unknown>) => unknown;
    const sampleData: AgentModelsResult = {
      harness: "omp",
      currentModel: "anthropic/claude-opus-5-6",
      thinkingLevels: ["minimal", "low", "medium", "high", "xhigh"],
      canSwitch: true,
      models: [{ id: "anthropic/claude-opus-5-6", label: "Claude Opus 5.6", source: "current" }],
    };

    host.reset();
    const tree = host.render(RenderSheet, {
      visible: true,
      harness: "omp",
      isOmp: true,
      isCodex: false,
      activeModelData: sampleData,
      effectiveCurrentModel: "anthropic/claude-opus-5-6",
      resolvedLookupModel: "anthropic/claude-opus-5-6",
      effectiveCurrentThinking: "",
      thinkingLevels: ["minimal", "low", "medium", "high", "xhigh"],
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

    const defaultChip = findNodes(
      tree,
      (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "默认思考强度",
    )[0];
    assert.ok(defaultChip, "expected default/unknown thinking chip when effectiveCurrentThinking is empty");
    assert.ok(collectText([defaultChip]).includes("默认"));

    const dotViews = findNodes(
      [defaultChip],
      (n) => {
        const st = flattenStyle(n.props.style);
        return n.tag === "View" && st.width === 5 && st.height === 5;
      },
    );
    assert.equal(dotViews.length, 4, "EffortMeter renders 4 dot slots");
    const filledDots = dotViews.filter((d) => flattenStyle(d.props.style).backgroundColor !== "#ddd");
    assert.equal(filledDots.length, 0, "unknown/default thinking indicator must NOT show 2 filled medium dots");

    // When live xhigh IS known, picker marks xhigh checked and matches dot/bracket model variant in list
    host.reset();
    const xhighTree = host.render(RenderSheet, {
      visible: true,
      harness: "omp",
      isOmp: true,
      isCodex: false,
      activeModelData: { ...sampleData, currentThinking: "xhigh" },
      effectiveCurrentModel: "claude-opus-5.6[1m]",
      resolvedLookupModel: "claude-opus-5.6[1m]",
      effectiveCurrentThinking: "xhigh",
      thinkingLevels: ["minimal", "low", "medium", "high", "xhigh"],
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
    const checkedRadios = findNodes(
      xhighTree,
      (n) =>
        n.tag === "Pressable" &&
        n.props.accessibilityRole === "radio" &&
        (n.props.accessibilityState as { checked?: boolean } | undefined)?.checked === true,
    );
    assert.ok(
      checkedRadios.some((r) => r.props.accessibilityLabel === "anthropic/claude-opus-5-6"),
      "model row anthropic/claude-opus-5-6 must match equivalent claude-opus-5.6[1m]",
    );
    assert.ok(
      checkedRadios.some((r) => typeof r.props.accessibilityLabel === "string" && r.props.accessibilityLabel.includes("思考强度")),
      "xhigh effort chip must be checked",
    );
  });
});
