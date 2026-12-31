/**
 * Permanent compiled-component regression suite for v0.3.46-beta.31 P1 Mobile CreateAgentSheet UX:
 *  1. Zero-blocking SWR: while `spaces.list` is still loading (`isLoading=true`, `data=undefined`),
 *     primary submit stays enabled at 0ms and submits `agent.create` immediately with `launcher="shell"`.
 *  2. Minimal 1-2 step new-space layout: hides redundant single-host row, collapses launcher/existing-space/task
 *     into `更多选项 ▸` by default, and supports reversible 1-tap expansion to select custom AI launcher + initial task.
 *  3. Explicit `canCreate: false` disables submit cleanly and displays host reason.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Device, RpcMethods } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_B31_CREATE_SHEET_HOST__";
const STATE_KEY = "__HP_B31_CREATE_SHEET_STATE__";

const host = createInteractiveReactHost();
const rt = {
  queryState: {
    data: undefined as RpcMethods["spaces.list"]["result"] | undefined,
    isLoading: true,
    isError: false,
    error: null as Error | null,
    refetch: async () => ({}),
  },
  rpcCalls: [] as Array<{ host: string; method: string; params: Record<string, unknown> }>,
  pushedRoutes: [] as unknown[],
  dismissed: 0,
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[STATE_KEY] = rt;

const NS = "hp-b31-create-space-sheet";

installMobileTsxHooks({
  namespace: NS,
  transpileTs: true,
  stripBinaryRequires: true,
  resolveOverride(specifier) {
    const v = (k: string) => ({ url: `virtual-${NS}:${k}`, shortCircuit: true as const });
    if (specifier === "react") return v("react");
    if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") return v("jsx");
    if (specifier === "zustand") return v("zustand");
    if (specifier === "zustand/middleware") return v("zustand-mw");
    if (specifier === "react-native") return v("rn");
    if (specifier === "react-native-paper") return v("paper");
    if (specifier === "react-native-reanimated") return v("reanimated");
    if (specifier === "@expo/vector-icons") return v("icons");
    if (specifier === "@tanstack/react-query") return v("rq");
    if (specifier === "expo-router") return v("expo-router");
    if (specifier === "@react-native-async-storage/async-storage") return v("async-storage");
    if (specifier === "../theme/theme") return v("theme");
    if (specifier === "../lib/relay") return v("relay");
    if (specifier === "../lib/routerReadiness") return v("router");
    if (specifier === "./ui") return v("ui");
    if (specifier === "./agents") return v("agents");
    if (specifier === "./pocket") return v("pocket");
    if (specifier === "./configParts") return v("config-parts");
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    jsx: createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand-mw": createVirtualZustandMiddlewareSource(),
    "async-storage": `export default { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} };`,
    rn: `
      import { createElement } from "react";
      export const View = (p) => createElement("View", p, p.children);
      export const Text = (p) => createElement("Text", p, p.children);
      export const ScrollView = (p) => createElement("ScrollView", p, p.children);
      export const Pressable = (p) => createElement("Pressable", p, typeof p.children === "function" ? p.children({ pressed: false }) : p.children);
      export const Platform = { OS: "ios", select: (o) => o.ios ?? o.default };
      export const StyleSheet = { create: (s) => s, hairlineWidth: 1 };
      export default { View, Text, ScrollView, Pressable, Platform, StyleSheet };
    `,
    paper: `import { createElement } from "react"; export const Text = (p) => createElement("Text", p, p.children);`,
    reanimated: `export const Easing = { bezier: () => (t) => t };`,
    icons: `import { createElement } from "react"; export const MaterialCommunityIcons = (p) => createElement("Icon", p);`,
    "expo-router": `export const router = { push() {}, navigate() {}, replace() {}, back() {} };`,
    rq: `
      const ST = () => globalThis[${JSON.stringify(STATE_KEY)}];
      export function useQuery(opts) {
        const s = ST().queryState;
        return { data: s.data ?? opts.placeholderData, isLoading: s.isLoading, isError: s.isError, error: s.error, refetch: s.refetch };
      }
      export function useQueries({ queries }) {
        const s = ST().queryState;
        return queries.map(() => ({ isPending: s.isLoading, data: s.data }));
      }
    `,
    theme: `
      export const usePalette = () => ({
        dark: false, page: "#fff", surface: "#fff", surface2: "#f5f5f5", surface3: "#eee",
        ink: "#111", muted: "#666", faint: "#999", divider: "#ddd",
        error: "#e11d48", errorContainer: "#ffe4e6",
        accent: "#ec4899", accentContainer: "#fce7f3", accentText: "#9d174d",
        lavenderContainer: "#f3e8ff", dusk: "#6b21a8",
      });
    `,
    relay: `
      const ST = () => globalThis[${JSON.stringify(STATE_KEY)}];
      export async function call(host, method, params) {
        ST().rpcCalls.push({ host, method, params });
        return { agent: host + "/hc:new-1", task: "ok" };
      }
    `,
    router: `
      const ST = () => globalThis[${JSON.stringify(STATE_KEY)}];
      export const mobileRouter = { push(r) { ST().pushedRoutes.push(r); } };
    `,
    ui: `import { createElement } from "react"; export const HarnessAvatar = (p) => createElement("HarnessAvatar", p);`,
    agents: `import { createElement } from "react"; export const SpaceBadge = (p) => createElement("SpaceBadge", p);`,
    pocket: `
      import { createElement } from "react";
      export const PocketSheet = (p) => p.visible ? createElement("PocketSheet", p, createElement("Text", null, p.title), p.sub ? createElement("Text", null, p.sub) : null, p.children, p.footer) : null;
      export const PocketButton = (p) => createElement("PocketButton", p, p.children);
      export const PocketChip = (p) => createElement("PocketChip", p, p.label);
    `,
    "config-parts": `import { createElement } from "react"; export const Input = (p) => createElement("Input", p);`,
  },
});

const { CreateAgentSheet, resetCreateSpaceSwrCacheForTest } = await import("../src/components/CreateAgentSheet.tsx");

const singleHost: Device[] = [
  { id: "h1", name: "我的 Mac", kind: "host", platform: "macos", online: true, createdAt: 1, lastSeenAt: 2 },
];

describe("B31-Mobile-CreateSpace: Zero-blocking 0ms submit & collapsible 更多选项", () => {
  test("cold open with pending spaces.list keeps submit enabled at 0ms, collapses advanced panel, and submits shell immediately", async () => {
    host.reset();
    resetCreateSpaceSwrCacheForTest();
    rt.rpcCalls = [];
    rt.pushedRoutes = [];
    rt.dismissed = 0;
    rt.queryState = { data: undefined, isLoading: true, isError: false, error: null, refetch: async () => ({}) };

    const props = {
      visible: true,
      onDismiss: () => { rt.dismissed += 1; },
      target: { host: "h1", spaceName: null },
      hosts: singleHost,
    };

    let tree = host.render(CreateAgentSheet as unknown as (p: Record<string, unknown>) => unknown, props);
    host.flushEffects();
    tree = host.render(CreateAgentSheet as unknown as (p: Record<string, unknown>) => unknown, props);

    // 1. Advanced panel is collapsed by default, single-host selector is hidden, submit is enabled at 0ms.
    assert.equal(findNodes(tree, (n) => n.props.testID === "create-space-advanced-panel").length, 0);
    assert.equal(findNodes(tree, (n) => n.props.testID === "create-space-more-toggle").length, 1);
    const submitBtn = findNodes(tree, (n) => n.tag === "PocketButton" && n.props.size === "lg")[0];
    assert.ok(submitBtn, "primary submit button must render while spaces.list is still loading");
    assert.equal(submitBtn.props.disabled, false, "submit button MUST NOT be disabled while spaces.list loads");

    // 2. Typing a space name & pressing submit immediately calls agent.create with launcher="shell".
    const nameInput = findNodes(tree, (n) => n.tag === "Input" && n.props.accessibilityLabel === "空间名字")[0];
    assert.ok(nameInput);
    (nameInput.props.onChangeText as (v: string) => void)("api");
    tree = host.render(CreateAgentSheet as unknown as (p: Record<string, unknown>) => unknown, props);
    const readySubmit = findNodes(tree, (n) => n.tag === "PocketButton" && n.props.size === "lg")[0]!;
    await (readySubmit.props.onPress as () => Promise<void>)();

    assert.equal(rt.rpcCalls.length, 1);
    assert.equal(rt.rpcCalls[0]?.method, "agent.create");
    assert.deepEqual(rt.rpcCalls[0]?.params, {
      spaceName: "api",
      folder: undefined,
      launcher: "shell",
      task: undefined,
    });
    assert.equal(rt.dismissed, 1);
    assert.equal(rt.pushedRoutes.length, 1);
  });

  test("tapping 更多选项 expands launcher & initial task controls and explicit canCreate=false disables submit", async () => {
    host.reset();
    resetCreateSpaceSwrCacheForTest();
    rt.rpcCalls = [];
    rt.dismissed = 0;
    rt.queryState = {
      data: {
        canCreate: true,
        spaces: [{ id: "sp-1", name: "旧空间", folder: "/workspace/old", tabs: 1, terminals: 1 }],
        folders: ["/workspace/demo"],
        launchers: [
          { id: "shell", label: "终端", takesTask: false },
          { id: "claude", label: "Claude", takesTask: true },
        ],
      },
      isLoading: false,
      isError: false,
      error: null,
      refetch: async () => ({}),
    };

    const props = {
      visible: true,
      onDismiss: () => { rt.dismissed += 1; },
      target: { host: "h1", spaceName: null },
      hosts: singleHost,
    };

    let tree = host.render(CreateAgentSheet as unknown as (p: Record<string, unknown>) => unknown, props);
    host.flushEffects();
    tree = host.render(CreateAgentSheet as unknown as (p: Record<string, unknown>) => unknown, props);

    // Expand 更多选项
    const toggle = findNodes(tree, (n) => n.props.testID === "create-space-more-toggle")[0]!;
    (toggle.props.onPress as () => void)();
    tree = host.render(CreateAgentSheet as unknown as (p: Record<string, unknown>) => unknown, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "create-space-advanced-panel").length, 1);

    // Pick Claude launcher -> initial task field appears -> submit sends launcher + task
    const claudeChip = findNodes(tree, (n) => n.tag === "PocketChip" && n.props.label === "Claude")[0];
    assert.ok(claudeChip);
    (claudeChip.props.onPress as () => void)();
    tree = host.render(CreateAgentSheet as unknown as (p: Record<string, unknown>) => unknown, props);

    const taskInput = findNodes(tree, (n) => n.tag === "Input" && n.props.accessibilityLabel === "第一句话")[0];
    assert.ok(taskInput, "choosing Claude must reveal optional initial task input");
    (taskInput.props.onChangeText as (v: string) => void)("跑一下单测");
    tree = host.render(CreateAgentSheet as unknown as (p: Record<string, unknown>) => unknown, props);

    const submitBtn = findNodes(tree, (n) => n.tag === "PocketButton" && n.props.size === "lg")[0]!;
    await (submitBtn.props.onPress as () => Promise<void>)();
    assert.equal(rt.rpcCalls[0]?.params.launcher, "claude");
    assert.equal(rt.rpcCalls[0]?.params.task, "跑一下单测");

    // Explicit canCreate=false disables submit and displays reason.
    rt.queryState.data = {
      canCreate: false,
      reason: "只读模式已开启",
      spaces: [],
      folders: [],
      launchers: [{ id: "shell", label: "终端", takesTask: false }],
    };
    tree = host.render(CreateAgentSheet as unknown as (p: Record<string, unknown>) => unknown, props);
    assert.equal(findNodes(tree, (n) => n.tag === "PocketButton" && n.props.size === "lg")[0]?.props.disabled, true);
    assert.ok(collectText(tree).includes("只读模式已开启"));
  });
});
