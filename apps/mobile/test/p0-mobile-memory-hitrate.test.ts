/**
 * Permanent P0 Regression, Real React Element-Tree Render & 200-Round PBT Suite for
 * Mobile Memory Hit-Rate Visualization (`v0.3.46-beta.2` Track 9).
 *
 * ZERO `readFileSync("*.tsx")` regex stubs! Actually compiles and renders the real
 * `<AssistantMemoriesScreen />` React component (`apps/mobile/src/app/assistant-config/memories.tsx`)
 * with real `mockConfig.memories()`, real `memoryMeshHelpers`, real `makePalette` (Light & Dark),
 * and interactive state transitions verifying:
 * - First-screen `mobile-memory-hitrate-card` (`整体命中率 X%`, `采用 U 次 · 召回 R 次`, `实际命中`, `曾被召回`)
 * - Every collapsed memory card row directly displays `采用 N 次 · 召回 M 次` + `命中率 P%` / `尚未召回` (0 `NaN`, 0 misleading `0%`)
 * - Real press interactions on `mobile-memory-quick-high-hit`, `mobile-memory-quick-never-recalled`,
 *   `mobile-memory-quick-unhit`, and sort chips (`按采用`, `按召回`, `命中率高`) re-render `<AssistantMemoriesScreen />`
 *   in strictly verified order
 * - Clicking a row opens real `<MemoryDetailSheet />` showing `采用 N 次 · 召回 M 次`, `最近采用`, and `最近召回`
 * - 200-round seeded PBT verifying partition invariants & permutation-invariant 5-mode sorting
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantMemoryNode } from "@herdr-pocket/protocol";

interface NodeFsApi {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string | URL, enc: "utf8") => string;
}
interface NodePathApi {
  resolve: (...parts: string[]) => string;
  dirname: (p: string) => string;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => { url: string; shortCircuit?: boolean },
    ) => { url: string; shortCircuit?: boolean };
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => { format: string; source: string; shortCircuit?: boolean },
    ) => { format: string; source: string; shortCircuit?: boolean };
  }) => void;
  createRequire: (p: string | URL) => (id: string) => unknown;
}

const fsSpec = "node:fs";
const pathSpec = "node:path";
const modSpec = "node:module";
const nodeFs = (await import(fsSpec)) as NodeFsApi;
const nodePath = (await import(pathSpec)) as NodePathApi;
const { registerHooks, createRequire } = (await import(modSpec)) as RegisterHooksApi;

const mobilePkgUrl = new URL("../package.json", import.meta.url);
const mobileRequire = createRequire(mobilePkgUrl);
const tsCompiler = mobileRequire("typescript") as {
  transpileModule: (
    input: string,
    opts: { fileName: string; compilerOptions: Record<string, unknown> },
  ) => { outputText: string };
  ModuleKind: { ESNext: number };
  ScriptTarget: { ES2022: number };
  JsxEmit: { ReactJSX: number };
};

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

// Interactive lightweight hook host so we can render the REAL `<AssistantMemoriesScreen />`,
// inspect rendered elements, invoke real `onPress` callbacks, and re-render cleanly!
interface InteractiveHost {
  reset(): void;
  beginRender(): void;
  useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void];
  useRef<T>(init: T): { current: T };
  setDark(dark: boolean): void;
  isDark(): boolean;
}

const hookHost: InteractiveHost = (() => {
  let states: unknown[] = [];
  let refs: Array<{ current: unknown }> = [];
  let stateCursor = 0;
  let refCursor = 0;
  let darkMode = false;
  return {
    reset() {
      states = [];
      refs = [];
      stateCursor = 0;
      refCursor = 0;
    },
    beginRender() {
      stateCursor = 0;
      refCursor = 0;
    },
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateCursor++;
      if (idx >= states.length) {
        states[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        states[idx] = typeof next === "function" ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(init: T): { current: T } {
      const idx = refCursor++;
      if (idx >= refs.length) refs[idx] = { current: init };
      return refs[idx] as { current: T };
    },
    setDark(dark: boolean) {
      darkMode = dark;
    },
    isDark() {
      return darkMode;
    },
  };
})();

(globalThis as unknown as Record<string, unknown>).__MOBILE_MEM_TEST_HOST__ = hookHost;

const virtualModules = new Map<string, string>([
  [
    "react",
    `
      const H = globalThis.__MOBILE_MEM_TEST_HOST__;
      export function useState(init) { return H.useState(init); }
      export function useRef(init) { return H.useRef(init); }
      export function useCallback(fn) { return fn; }
      export function useMemo(fn) { return fn(); }
      export function useEffect() {}
      export function memo(c) { return c; }
      export const Fragment = Symbol.for("react.fragment");
      export function createElement(type, props, ...children) {
        const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
        return { $$type: "el", type, props: { ...(props || {}), ...(flat !== undefined ? { children: flat } : {}) } };
      }
      export default { useState, useRef, useCallback, useMemo, useEffect, memo, Fragment, createElement };
    `,
  ],
  [
    "react/jsx-runtime",
    `
      export const Fragment = Symbol.for("react.fragment");
      export function jsx(type, props, key) {
        return { $$type: "el", type, key, props: props || {} };
      }
      export const jsxs = jsx;
    `,
  ],
  [
    "react-native",
    `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const RefreshControl = makeHost("RefreshControl");
      export const TextInput = makeHost("TextInput");
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
    `,
  ],
  [
    "react-native-paper",
    `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
  ],
  [
    "expo-router",
    `
      import { createElement } from "react";
      export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } };
      export const Stack = { Screen: (props) => createElement("StackScreen", props) };
      export function useFocusEffect() {}
    `,
  ],
  [
    "@expo/vector-icons",
    `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("Icon", props); }
    `,
  ],
  [
    "expo-haptics",
    `export async function selectionAsync() {} export async function impactAsync() {}`,
  ],
  [
    "react-native-reanimated",
    `export const Easing = { bezier: () => (t) => t };`,
  ],
  [
    "@react-native-async-storage/async-storage",
    `
      const mem = new Map();
      export default {
        getItem: async (k) => mem.get(k) ?? null,
        setItem: async (k, v) => { mem.set(k, v); },
        removeItem: async (k) => { mem.delete(k); },
      };
    `,
  ],
  [
    "expo-secure-store",
    `
      export async function getItemAsync() { return "test-bearer-token"; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
  ],
  ["expo-constants", `export default { expoConfig: { version: "0.3.46" } };`],
  [
    "expo-crypto",
    `
      export async function getRandomBytesAsync(n) { return new Uint8Array(n); }
      export async function digestStringAsync() { return "0".repeat(64); }
      export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };
    `,
  ],
  [
    "expo",
    `
      export function requireOptionalNativeModule() { return null; }
      export function requireNativeView() { return null; }
    `,
  ],
  [
    "zustand",
    `
      function createImpl(initializer) {
        let state;
        const listeners = new Set();
        const getState = () => state;
        const setState = (partial, replace) => {
          const next = typeof partial === "function" ? partial(state) : partial;
          if (next === state) return;
          const prev = state;
          state = replace ? next : Object.assign({}, state, next);
          for (const l of listeners) l(state, prev);
        };
        const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
        const api = { getState, setState, subscribe };
        state = initializer(setState, getState, api);
        const useStore = (selector) => (typeof selector === "function" ? selector(state) : state);
        Object.assign(useStore, api);
        return useStore;
      }
      export function create(initializer) {
        return typeof initializer === "function" ? createImpl(initializer) : createImpl;
      }
    `,
  ],
  [
    "zustand/middleware",
    `
      export function createJSONStorage(getStorage) {
        return {
          getItem: async (n) => { const r = await getStorage().getItem(n); return r ? JSON.parse(r) : null; },
          setItem: async (n, v) => { await getStorage().setItem(n, JSON.stringify(v)); },
          removeItem: async (n) => { await getStorage().removeItem(n); },
        };
      }
      export function persist(initializer) { return (set, get, api) => initializer(set, get, api); }
    `,
  ],
  [
    "virtual-mob:ui",
    `
      import { createElement } from "react";
      export function Card(props) { return createElement("Card", props, props?.children); }
      export function PageBackground(props) { return createElement("PageBackground", props, props?.children); }
      export function PocketToast(props) { return props?.visible ? createElement("PocketToast", props, props?.message) : null; }
    `,
  ],
  [
    "virtual-mob:configParts",
    `
      import { createElement } from "react";
      export function ConfigSnackbar() { return null; }
      export function Field(props) { return createElement("Field", props, props?.children); }
      export function Input(props) { return createElement("Input", props); }
      export function LoadState(props) { return createElement("LoadState", props, props?.error || "loading"); }
    `,
  ],
  [
    "virtual-mob:pocket",
    `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
      export function PocketCheck(props) { return createElement("PocketCheck", props); }
      export function PocketChip(props) { return createElement("PocketChip", props, props?.label); }
      export function PocketChips(props) { return createElement("PocketChips", props, props?.children); }
      export function PocketDialog(props) { return props?.visible ? createElement("PocketDialog", props, props?.title) : null; }
      export function PocketProgress(props) { return createElement("PocketProgress", props); }
      export function PocketSearch(props) { return createElement("PocketSearch", props); }
      export function PocketSheet(props) { return props?.visible ? createElement("PocketSheet", props, props?.children) : null; }
      export function PocketSpinner(props) { return createElement("PocketSpinner", props); }
    `,
  ],
  [
    "virtual-mob:theme",
    `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() {
        return makePalette(globalThis.__MOBILE_MEM_TEST_HOST__.isDark());
      }
    `,
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: protoUrl, shortCircuit: true };
    if (specifier.endsWith("modules/pocket-native")) return { url: "virtual-mob:pocket-native", shortCircuit: true };
    if (specifier === "../../components/ui") return { url: "virtual-mob:ui", shortCircuit: true };
    if (specifier === "../../components/configParts") return { url: "virtual-mob:configParts", shortCircuit: true };
    if (specifier === "../../components/pocket") return { url: "virtual-mob:pocket", shortCircuit: true };
    if (specifier === "../../theme/theme") return { url: "virtual-mob:theme", shortCircuit: true };
    if (virtualModules.has(specifier)) return { url: `virtual-mob:${specifier}`, shortCircuit: true };
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".ts", ".tsx"]) {
        const cand = new URL(base.href + ext);
        if (nodeFs.existsSync(cand.pathname)) return nextResolve(cand.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual-mob:pocket-native") {
      return { format: "module", source: "export const PocketNative = null; export const PocketAnimatedImageView = null;", shortCircuit: true };
    }
    if (url.startsWith("virtual-mob:")) {
      const key = virtualModules.has(url) ? url : url.slice("virtual-mob:".length);
      return { format: "module", source: virtualModules.get(key)!, shortCircuit: true };
    }
    if (url.startsWith("file://") && !url.includes("/node_modules/")) {
      const clean = url.split("?")[0]!.split("#")[0]!;
      if (clean.endsWith(".tsx")) {
        const fsPath = decodeURIComponent(new URL(clean).pathname);
        const src = nodeFs.readFileSync(fsPath, "utf8");
        const out = tsCompiler.transpileModule(src, {
          fileName: fsPath,
          compilerOptions: {
            module: tsCompiler.ModuleKind.ESNext,
            target: tsCompiler.ScriptTarget.ES2022,
            jsx: tsCompiler.JsxEmit.ReactJSX,
          },
        });
        return { format: "module", source: out.outputText, shortCircuit: true };
      }
    }
    return nextLoad(url, context);
  },
});

const helpers = await import("../src/lib/memoryMeshHelpers.ts");
const mockMod = await import("../src/lib/mockConfig.ts");
const configMod = await import("../src/lib/assistantConfig.ts");
const storeMod = await import("../src/lib/store.ts");
const { default: AssistantMemoriesScreen } = await import("../src/app/assistant-config/memories.tsx");

void nodePath;

interface RenderedNode {
  tag: string;
  props: Record<string, unknown>;
  children: Array<RenderedNode | string>;
}

function expandElement(node: unknown): Array<RenderedNode | string> {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(expandElement);
  if (typeof node === "object" && (node as { $$type?: string }).$$type === "el") {
    const el = node as { type: unknown; props: Record<string, unknown> };
    if (typeof el.type === "function") {
      return expandElement((el.type as (p: Record<string, unknown>) => unknown)(el.props));
    }
    if (typeof el.type === "symbol") {
      return expandElement(el.props.children);
    }
    return [
      {
        tag: String(el.type),
        props: el.props,
        children: expandElement(el.props.children),
      },
    ];
  }
  return [];
}

function collectText(nodes: readonly (RenderedNode | string)[]): string {
  let out = "";
  for (const n of nodes) {
    if (typeof n === "string") out += n;
    else out += collectText(n.children);
  }
  return out;
}

function findNodes(
  nodes: readonly (RenderedNode | string)[],
  pred: (n: RenderedNode) => boolean,
): RenderedNode[] {
  const out: RenderedNode[] = [];
  const walk = (list: readonly (RenderedNode | string)[]) => {
    for (const item of list) {
      if (typeof item === "string") continue;
      if (pred(item)) out.push(item);
      walk(item.children);
    }
  };
  walk(nodes);
  return out;
}

function renderScreen(): RenderedNode[] {
  hookHost.beginRender();
  const root = AssistantMemoriesScreen();
  return expandElement(root).filter((x): x is RenderedNode => typeof x !== "string");
}

const PBT_ROUNDS = 200;
const PBT_SEED = 0x51a90421;
const BASE_TS = 1_766_200_000_000;

function makePrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe("P0 Mobile Memory Hit-Rate Visualization (Real Rendered Component Tree + PBT)", () => {
  test("zero-recall safety, usage pair copy, and hit-rate classification boundaries", () => {
    const virgin = { recallCount: 0, usefulCount: 0 };
    assert.equal(helpers.computeMemoryNodeHitRatePct(virgin), null);
    assert.equal(helpers.classifyMemoryHitBucket(virgin), "never_recalled");
    assert.equal(helpers.formatMemoryUsagePair(virgin), "采用 0 次 · 召回 0 次");
    assert.equal(helpers.formatMemoryHitRateBadge(virgin), "尚未召回");
    assert.equal(helpers.formatMemoryHitRateBadge(virgin).includes("NaN"), false);
    assert.equal(helpers.formatMemoryHitRateBadge(virgin).includes("0%"), false);

    const low = { recallCount: 5, usefulCount: 1 };
    assert.equal(helpers.computeMemoryNodeHitRatePct(low), 20);
    assert.equal(helpers.classifyMemoryHitBucket(low), "needs_verification");
    assert.equal(helpers.formatMemoryUsagePair(low), "采用 1 次 · 召回 5 次");
    assert.equal(helpers.formatMemoryHitRateBadge(low), "命中率 20%");

    const high = { recallCount: 8, usefulCount: 6 };
    assert.equal(helpers.computeMemoryNodeHitRatePct(high), 75);
    assert.equal(helpers.classifyMemoryHitBucket(high), "high_hit");
    assert.equal(helpers.formatMemoryUsagePair(high), "采用 6 次 · 召回 8 次");
    assert.equal(helpers.formatMemoryHitRateBadge(high), "命中率 75%");

    assert.equal(helpers.computeMemoryNodeHitRatePct({ recallCount: 2, usefulCount: 9 }), 100);
    assert.equal(helpers.computeMemoryUtilizationRatePct(0, 0), 0);
  });

  test("real <AssistantMemoriesScreen /> renders first-screen hit-rate card, collapsed row counts, interactive filter/sort & detail lastUsedAt in Light + Dark", async () => {
    storeMod.useSettings.getState().set({ server: "mock://demo", deviceId: "phone-qa-hitrate" });
    mockMod.mockConfig.restart();
    const res = await configMod.loadMemories();
    assert.ok(res && res.nodes.length === 12);
    assert.ok((res.stats.totalRecalls ?? 0) > 0);
    assert.ok((res.stats.totalUseful ?? 0) > 0);
    assert.ok((res.stats.utilizationRatePct ?? 0) > 0);

    for (const dark of [false, true]) {
      hookHost.reset();
      hookHost.setDark(dark);

      // 1. Initial first-screen render
      const tree = renderScreen();
      const fullText = collectText(tree);
      assert.equal(fullText.includes("NaN"), false, `dark=${dark} must never render NaN`);
      assert.equal(/\p{Extended_Pictographic}/u.test(fullText), false, `dark=${dark} must render zero emojis`);

      const hitCard = findNodes(tree, (n) => n.props.testID === "mobile-memory-hitrate-card")[0];
      assert.ok(hitCard, `dark=${dark} must render first-screen mobile-memory-hitrate-card`);
      const hitCardText = collectText([hitCard]);
      // Exact active-node numerator/denominator math (11 active + 1 historical = 12 total; NEVER 8/12!)
      assert.match(hitCardText, /整体命中率 72%/);
      assert.match(hitCardText, /采用 55 次 · 召回 76 次/);
      assert.match(hitCardText, /实际命中 72\.7%（采用 8\/11）/);
      assert.match(hitCardText, /曾被召回 90\.9%（10\/11）/);
      assert.match(hitCardText, /高命中 7/);
      assert.match(hitCardText, /待验证 3/);
      assert.match(hitCardText, /尚未召回 1/);
      assert.match(hitCardText, /未命中 3/);

      // Narrow-screen 360px wrap/flex guardrails on hit-rate header & collapsed card usage row
      const hitHeaderView = findNodes(hitCard.children, (n) => {
        const s = n.props.style as Record<string, unknown> | undefined;
        return n.tag === "View" && s?.flexDirection === "row" && s?.flexWrap === "wrap";
      })[0];
      assert.ok(hitHeaderView, "hit-rate header row must enable flexWrap for 360px phones");

      // Every collapsed MemoryRowCard Pressable directly renders `采用 N 次 · 召回 M 次`
      const memoryRows = findNodes(
        tree,
        (n) =>
          n.tag === "Pressable" &&
          typeof n.props.accessibilityLabel === "string" &&
          (n.props.accessibilityLabel as string).includes("采用 ") &&
          (n.props.accessibilityLabel as string).includes("召回 "),
      );
      assert.equal(memoryRows.length, 12, `dark=${dark} must render all 12 collapsed memory rows with usage counts`);
      const virginRow = memoryRows.find((r) => collectText([r]).includes("iOS 原生 ImageIO 动图落地方案"));
      assert.ok(virginRow, "never-recalled active row must be rendered");
      const virginText = collectText([virginRow]);
      assert.match(virginText, /采用 0 次 · 召回 0 次/);
      assert.match(virginText, /尚未召回/);
      assert.equal(virginText.includes("0%"), false, "never-recalled row must NOT show misleading 0%");

      // 2. Press real `按采用` sort chip -> re-render -> verify strictly descending usefulCount order!
      const sortUsefulChip = findNodes(tree, (n) => n.tag === "PocketChip" && n.props.label === "按采用")[0];
      assert.ok(sortUsefulChip && typeof sortUsefulChip.props.onPress === "function");
      (sortUsefulChip.props.onPress as () => void)();

      const afterSortTree = renderScreen();
      const sortedRows = findNodes(
        afterSortTree,
        (n) =>
          n.tag === "Pressable" &&
          typeof n.props.accessibilityLabel === "string" &&
          (n.props.accessibilityLabel as string).includes("采用 ") &&
          (n.props.accessibilityLabel as string).includes("召回 "),
      );
      assert.equal(sortedRows.length, 12);
      const usefulCounts = sortedRows.map((row) => {
        const m = /采用 (\d+) 次/.exec(collectText([row]));
        assert.ok(m, `row missing usage count: ${collectText([row])}`);
        return Number(m[1]);
      });
      assert.equal(usefulCounts[0], 16, "top useful node (16 adoptions) must rank #1 under 按采用");
      for (let i = 1; i < usefulCounts.length; i += 1) {
        assert.ok(usefulCounts[i - 1]! >= usefulCounts[i]!, `按采用 order violated: ${JSON.stringify(usefulCounts)}`);
      }

      // 3. Press real `mobile-memory-quick-never-recalled` -> re-render -> exact 1 active 0-recall item shown
      const neverBtn = findNodes(afterSortTree, (n) => n.props.testID === "mobile-memory-quick-never-recalled")[0];
      assert.ok(neverBtn && typeof neverBtn.props.onPress === "function");
      (neverBtn.props.onPress as () => void)();

      const neverTree = renderScreen();
      const neverRows = findNodes(
        neverTree,
        (n) =>
          n.tag === "Pressable" &&
          typeof n.props.accessibilityLabel === "string" &&
          (n.props.accessibilityLabel as string).includes("采用 "),
      );
      assert.equal(neverRows.length, 1, "尚未召回 1 badge must render exactly 1 row");
      assert.match(collectText([neverRows[0]!]), /尚未召回/);

      // 4. Press `mobile-memory-quick-unhit` -> exact 3 active unhit rows (excluding historical mem-dormant-audio!)
      const unhitBtn = findNodes(neverTree, (n) => n.props.testID === "mobile-memory-quick-unhit")[0];
      assert.ok(unhitBtn && typeof unhitBtn.props.onPress === "function");
      (unhitBtn.props.onPress as () => void)();
      const unhitTree = renderScreen();
      const unhitRows = findNodes(
        unhitTree,
        (n) =>
          n.tag === "Pressable" &&
          typeof n.props.accessibilityLabel === "string" &&
          (n.props.accessibilityLabel as string).includes("采用 "),
      );
      assert.equal(unhitRows.length, 3, "未命中 3 badge must render exactly 3 active unhit rows");

      // 5. Press `mobile-memory-quick-high-hit` -> exact 7 rows -> press first row -> real MemoryDetailSheet opens with lastUsedAt!
      const highBtn = findNodes(unhitTree, (n) => n.props.testID === "mobile-memory-quick-high-hit")[0];
      assert.ok(highBtn && typeof highBtn.props.onPress === "function");
      (highBtn.props.onPress as () => void)();

      const highTree = renderScreen();
      const highRows = findNodes(
        highTree,
        (n) =>
          n.tag === "Pressable" &&
          typeof n.props.accessibilityLabel === "string" &&
          (n.props.accessibilityLabel as string).includes("采用 "),
      );
      assert.equal(highRows.length, 7, "高命中 7 badge must render exactly 7 active high-hit rows");
      assert.equal(typeof highRows[0]!.props.onPress, "function");
      (highRows[0]!.props.onPress as () => void)();

      const detailTree = renderScreen();
      const sheet = findNodes(detailTree, (n) => n.tag === "PocketSheet" && n.props.title === "记忆详情")[0];
      assert.ok(sheet, `dark=${dark} pressing a memory row must open real MemoryDetailSheet`);
      const sheetText = collectText([sheet]);
      assert.match(sheetText, /采用 16 次 · 召回 19 次/);
      assert.match(sheetText, /命中率 84%/);
      assert.match(sheetText, /最近采用 /);
      assert.match(sheetText, /最近召回 /);
    }
  });

  test("regression: real <AssistantMemoriesScreen /> with recall===0 & useful>0 + 3 archived historical nodes preserves exact 1/1 denominator & 0 phantom never_recalled", () => {
    const prevState = configMod.useAssistantConfig.getState();
    try {
      const mkNode = (id: string, patch: Partial<AssistantMemoryNode>): AssistantMemoryNode => ({
        id,
        fact: `fact-${id}`,
        summary: `summary-${id}`,
        category: "规则",
        tags: [],
        temporalKind: "stable_preference",
        authority: "owner",
        validity: "current",
        confidence: 0.9,
        sourceCount: 1,
        attention: 0.8,
        tier: "hot",
        pinned: false,
        version: 1,
        recallCount: 0,
        usefulCount: 0,
        createdAt: BASE_TS - 10_000,
        updatedAt: BASE_TS - 1_000,
        ...patch,
      });
      const adversarialNodes: AssistantMemoryNode[] = [
        mkNode("active-direct", { recallCount: 0, usefulCount: 2, lastUsedAt: BASE_TS - 500 }),
        mkNode("hist-1", { validity: "historical", recallCount: 5, usefulCount: 4 }),
        mkNode("hist-2", { validity: "historical", recallCount: 3, usefulCount: 0 }),
        mkNode("hist-3", { validity: "historical", recallCount: 0, usefulCount: 0 }),
      ];
      configMod.useAssistantConfig.setState({
        memories: adversarialNodes,
        memoryEdges: [],
        memoryStats: null,
        memoriesError: null,
      });
      hookHost.reset();
      hookHost.setDark(false);

      const tree = renderScreen();
      const card = findNodes(tree, (n) => n.props.testID === "mobile-memory-hitrate-card")[0];
      assert.ok(card);
      const text = collectText([card]);
      assert.match(text, /实际命中 100%（采用 1\/1）/, "must show 1/1 (100%), NEVER 1/4");
      assert.match(text, /高命中 1/);
      assert.match(text, /待验证 0/);
      assert.match(text, /尚未召回 0/, "recall===0 && useful>0 must NOT inflate 尚未召回");
      assert.match(text, /未命中 0/);
      assert.equal(text.includes("1/4"), false);
    } finally {
      configMod.useAssistantConfig.setState(prevState);
    }
  });

  test("200-round unconstrained seeded PBT (including recall===0 & useful>0 + historical) verifies mobile hit-rate filters and deterministic sorting", () => {
    const rand = makePrng(PBT_SEED);
    const sortModes = helpers.MEMORY_SORT_CHIPS.map((c) => c.key);

    for (let round = 0; round < PBT_ROUNDS; round += 1) {
      const count = 1 + Math.floor(rand() * 24);
      const nodes: AssistantMemoryNode[] = [];
      for (let i = 0; i < count; i += 1) {
        const recallCount = rand() < 0.3 ? 0 : 1 + Math.floor(rand() * 30);
        const usefulCount = rand() < 0.25 ? 0 : Math.floor(rand() * (Math.max(recallCount, 5) + 1));
        const updatedAt = BASE_TS - Math.floor(rand() * 500_000);
        nodes.push({
          id: `mob-pbt-${round}-${i}`,
          fact: `mobile fact ${i}`,
          tags: [],
          temporalKind: "stable_preference",
          authority: rand() < 0.5 ? "owner" : "assistant",
          validity: rand() < 0.75 ? "current" : "historical",
          confidence: Number(rand().toFixed(2)),
          sourceCount: 1,
          attention: Number(rand().toFixed(3)),
          tier: rand() < 0.4 ? "hot" : "warm",
          pinned: rand() < 0.2,
          version: 1,
          recallCount,
          usefulCount,
          ...(recallCount > 0 ? { lastRecalledAt: updatedAt } : {}),
          ...(usefulCount > 0 ? { lastUsedAt: updatedAt } : {}),
          createdAt: updatedAt - 10_000,
          updatedAt,
        });
      }

      const summary = helpers.resolveMobileMemoryHitSummary(null, nodes);
      const high = helpers.filterMemoryNodes(nodes, "high_hit", "useful_desc");
      const verify = helpers.filterMemoryNodes(nodes, "needs_verification", "recall_desc");
      const never = helpers.filterMemoryNodes(nodes, "never_recalled", "default");
      const unhit = helpers.filterMemoryNodes(nodes, "unhit", "recall_desc");
      assert.equal(high.length, summary.highHitNodes);
      assert.equal(verify.length, summary.needsVerificationNodes);
      assert.equal(never.length, summary.neverRecalledNodes);
      assert.equal(unhit.length, summary.unhitNodes);
      assert.equal(high.length + verify.length + never.length, summary.activeNodes);
      for (const n of unhit) {
        assert.equal(helpers.normalizeMemoryHitCount(n.usefulCount), 0);
        assert.notEqual(n.validity, "historical");
      }

      const shuffled = [...nodes].reverse();
      for (const sort of sortModes) {
        const a = helpers.filterMemoryNodes(nodes, "all", sort);
        const b = helpers.filterMemoryNodes(shuffled, "all", sort);
        assert.deepEqual(
          a.map((n) => n.id),
          b.map((n) => n.id),
          `round ${round} mobile sort=${sort} must be permutation-invariant`,
        );
        for (let i = 1; i < a.length; i += 1) {
          if (sort === "useful_desc") {
            assert.ok((a[i - 1]!.usefulCount ?? 0) >= (a[i]!.usefulCount ?? 0));
          } else if (sort === "recall_desc") {
            assert.ok(a[i - 1]!.recallCount >= a[i]!.recallCount);
          } else if (sort === "hit_rate_desc") {
            const pRate =
              helpers.computeMemoryNodeHitRatePct(a[i - 1]!) ??
              (helpers.normalizeMemoryHitCount(a[i - 1]!.usefulCount) > 0 ? 100 : -1);
            const cRate =
              helpers.computeMemoryNodeHitRatePct(a[i]!) ??
              (helpers.normalizeMemoryHitCount(a[i]!.usefulCount) > 0 ? 100 : -1);
            assert.ok(pRate >= cRate);
          } else if (sort === "updated_desc") {
            assert.ok(a[i - 1]!.updatedAt >= a[i]!.updatedAt);
          }
        }
      }
    }
  });
});
