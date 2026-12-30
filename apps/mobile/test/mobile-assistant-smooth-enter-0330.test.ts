/**
 * Permanent regression suite for Mobile Assistant smooth enter, zero scroll-induced avatar twitch,
 * zero bubble FadeInDown jitter, WeakMap mdStyles caching, structural-equality preservation,
 * stable optimistic -> canonical FlatList render keys, warm AsyncStorage snapshot hydration,
 * and silky 60fps/120fps streaming via `smoothStream.ts`.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantItem, AssistantState, ServerFrame } from "@herdr-pocket/protocol";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}
interface NodeFsApi {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string | URL, enc: "utf8") => string;
}

const fsSpec = "node:fs";
const modSpec = "node:module";
const urlSpec = "node:url";
const nodeFs = (await import(fsSpec)) as NodeFsApi;
const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

function readMobileText(relPath: string): string {
  return nodeFs.readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const virtualModules = new Map<string, string>([
  [
    "react-native",
    `
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
    `,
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
      export async function getItemAsync() { return "tok_test"; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
  ],
  ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
  ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
  ["expo-constants", `export default { expoConfig: { version: "0.3.30" } };`],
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
      export function requireNativeViewManager() { return null; }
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
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: protoUrl, shortCircuit: true };
    }
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-asst-smooth:pocket-native", shortCircuit: true };
    }
    if (virtualModules.has(specifier)) {
      return { url: `virtual-asst-smooth:${specifier}`, shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(base.href + ext);
        if (nodeFs.existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual-asst-smooth:pocket-native") {
      return {
        format: "module",
        source: "export const PocketNative = null; export const PocketAnimatedImageView = null;",
        shortCircuit: true,
      };
    }
    if (url.startsWith("virtual-asst-smooth:")) {
      return {
        format: "module",
        source: virtualModules.get(url.slice("virtual-asst-smooth:".length))!,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const storeMod = await import("../src/lib/store.ts");
const assistantMod = await import("../src/lib/assistant.ts");

function makeState(items: AssistantItem[], overrides: Partial<AssistantState> = {}): AssistantState {
  return {
    items,
    busy: false,
    ready: true,
    voice: false,
    model: "gpt-test",
    reminders: [],
    settings: { confirm: "never" },
    ...overrides,
  };
}

describe("Mobile Assistant Smooth Enter, Zero Scroll-Avatar Twitch & Silky Streaming", () => {
  test("applyAssistantState & upsertItem preserve exact array and object references on identical reload and tail streaming", () => {
    storeMod.useSettings.getState().set({ server: "https://relay.example.com", deviceId: "phone-1" });
    assistantMod.resetAssistantThreadFences("reset-clear");

    const baseItems: AssistantItem[] = [
      { id: "u1", ts: 1000, role: "user", text: "总结一下今天进度", via: "text" },
      { id: "a1", ts: 2000, role: "assistant", text: "已完成三个修复。", steps: ["查看日志", "核对测试"] },
    ];
    assistantMod.applyAssistantState(makeState(baseItems));

    const snap1 = assistantMod.useAssistant.getState();
    const itemsRef1 = snap1.items;
    const u1Ref = snap1.items[0];
    const a1Ref = snap1.items[1];

    // Identical reload (deep-cloned objects) MUST notify 0 subscribers and preserve exact references!
    let notifications = 0;
    const unsub = assistantMod.useAssistant.subscribe(() => {
      notifications += 1;
    });
    assistantMod.applyAssistantState(
      makeState([
        { id: "u1", ts: 1000, role: "user", text: "总结一下今天进度", via: "text" },
        { id: "a1", ts: 2000, role: "assistant", text: "已完成三个修复。", steps: ["查看日志", "核对测试"] },
      ]),
    );
    unsub();

    assert.equal(notifications, 0, "Identical GET /v1/assistant reload must produce 0 store notifications");
    assert.equal(assistantMod.useAssistant.getState().items, itemsRef1, "Identical reload must preserve prev.items array ref");
    assert.equal(assistantMod.useAssistant.getState().items[0], u1Ref);
    assert.equal(assistantMod.useAssistant.getState().items[1], a1Ref);

    // Streaming tail updates with advancing timestamps preserve older item refs identically
    assistantMod.upsertItem({ id: "a2", ts: 3000, role: "assistant", text: "第一段" });
    const streamItem0 = assistantMod.useAssistant.getState().items[0];
    const streamItem1 = assistantMod.useAssistant.getState().items[1];
    assistantMod.upsertItem({ id: "a2", ts: 3050, role: "assistant", text: "第一段\n\n第二段继续流式输出" });
    assert.equal(assistantMod.useAssistant.getState().items[0], streamItem0, "Older user item ref must stay identical during streaming");
    assert.equal(assistantMod.useAssistant.getState().items[1], streamItem1, "Older assistant item ref must stay identical during streaming");

    // Duplicate identical upsert is a complete no-op
    let dupNotifications = 0;
    const unsubDup = assistantMod.useAssistant.subscribe(() => {
      dupNotifications += 1;
    });
    assistantMod.upsertItem({ id: "a2", ts: 3050, role: "assistant", text: "第一段\n\n第二段继续流式输出" });
    unsubDup();
    assert.equal(dupNotifications, 0, "Identical upsertItem must be a no-op");
  });

  test("getAssistantItemRenderKey stays identical across optimistic -> canonical reconciliation (upsertItem, applyAssistantState & reset)", async () => {
    storeMod.useSettings.getState().set({ server: "https://relay.example.com", deviceId: "phone-1" });
    assistantMod.resetAssistantThreadFences("reset-clear");
    assistantMod.applyAssistantState(makeState([]));

    const origFetch = globalThis.fetch;
    let resolvePost: ((res: Response) => void) | null = null;
    const waitForPost = async () => {
      for (let i = 0; i < 20 && !resolvePost; i++) {
        await new Promise((r) => setTimeout(r, 2));
      }
      assert.ok(resolvePost, "Expected POST /v1/assistant/messages to be dispatched");
      const fn = resolvePost;
      resolvePost = null;
      return fn;
    };
    try {
      globalThis.fetch = (() =>
        new Promise<Response>((resolve) => {
          resolvePost = resolve;
        })) as typeof fetch;

      // Path A: Reconcile via WS `upsertItem` before POST resolves
      const p1 = assistantMod.sendToAssistant("帮我看下日历");
      const optItem1 = assistantMod.useAssistant.getState().items.find((x) => assistantMod.isOptimisticAssistantItem(x));
      assert.ok(optItem1, "Optimistic item must mount immediately");
      const optRenderKey1 = assistantMod.getAssistantItemRenderKey(optItem1);
      const finishPost1 = await waitForPost();

      assistantMod.onAssistantFrame({
        type: "assistant_item",
        item: { id: "srv_u_101", ts: optItem1.ts + 5, role: "user", text: "帮我看下日历", via: "text" },
      } as ServerFrame);

      const reconciled1 = assistantMod.useAssistant.getState().items.find((x) => x.id === "srv_u_101");
      assert.ok(reconciled1);
      assert.equal(
        assistantMod.getAssistantItemRenderKey(reconciled1),
        optRenderKey1,
        "Canonical WS item must keep exact optimistic render key (zero remount blink)",
      );

      finishPost1({
        ok: true,
        status: 200,
        json: async () => ({ item: reconciled1 }),
      } as Response);
      await p1;

      // Path B: Reconcile via `applyAssistantState` before POST resolves
      const p2 = assistantMod.sendToAssistant("检查线上节点");
      const optItem2 = assistantMod.useAssistant.getState().items.find((x) => assistantMod.isOptimisticAssistantItem(x));
      assert.ok(optItem2);
      const optRenderKey2 = assistantMod.getAssistantItemRenderKey(optItem2);
      const finishPost2 = await waitForPost();

      assistantMod.applyAssistantState(
        makeState([
          reconciled1,
          { id: "srv_u_102", ts: optItem2.ts + 5, role: "user", text: "检查线上节点", via: "text" },
        ]),
      );
      const reconciled2 = assistantMod.useAssistant.getState().items.find((x) => x.id === "srv_u_102");
      assert.ok(reconciled2);
      assert.equal(
        assistantMod.getAssistantItemRenderKey(reconciled2),
        optRenderKey2,
        "Canonical GET item must keep exact optimistic render key",
      );

      finishPost2({
        ok: true,
        status: 200,
        json: async () => ({ item: reconciled2 }),
      } as Response);
      await p2;

      // Reset clears render-key aliases cleanly
      assistantMod.resetAssistantThreadFences("reset-clear");
      assert.equal(assistantMod.getAssistantItemRenderKey({ id: "srv_u_101" }), "srv_u_101");
      assert.equal(assistantMod.getAssistantItemRenderKey({ id: "srv_u_102" }), "srv_u_102");
    } finally {
      globalThis.fetch = origFetch;
      assistantMod.resetAssistantThreadFences("reset-clear");
    }
  });

  test("warm snapshot persists bounded canonical items to AsyncStorage and hydrates Frame 0 cleanly on cold start", async () => {
    const server = "https://warm-cache.example.com";
    storeMod.useSettings.getState().set({ server, deviceId: "phone-1" });
    assistantMod.resetAssistantThreadFences("reset-clear");

    const sample: AssistantItem[] = [
      { id: "w1", ts: 1000, role: "user", text: "上次聊到哪里了？", via: "text" },
      { id: "w2", ts: 2000, role: "assistant", text: "正在准备正式版发布。" },
    ];
    assistantMod.applyAssistantState(makeState(sample));

    // Wait past debounce window (300ms) for warm snapshot flush
    await new Promise((r) => setTimeout(r, 360));

    // Simulate cold start on same server without clearing warm cache ("server-switch" clears memory only)
    assistantMod.resetAssistantThreadFences("server-switch");
    assert.equal(assistantMod.useAssistant.getState().items.length, 0);
    assert.equal(assistantMod.useAssistant.getState().loaded, false);

    const hydrated = await assistantMod.hydrateWarmAssistantSnapshot();
    assert.equal(hydrated, true);
    assert.equal(assistantMod.useAssistant.getState().items.length, 2);
    assert.equal(assistantMod.useAssistant.getState().items[1]?.text, "正在准备正式版发布。");
    assert.equal(assistantMod.useAssistant.getState().loaded, false, "Hydration must keep loaded=false until server confirms");

    // Clean up warm snapshot via reset-clear
    assistantMod.resetAssistantThreadFences("reset-clear");
    await new Promise((r) => setTimeout(r, 20));
    assistantMod.resetAssistantThreadFences("server-switch");
    const afterClear = await assistantMod.hydrateWarmAssistantSnapshot();
    assert.equal(afterClear, false, "reset-clear must purge persisted warm snapshot");
  });

  test("index.tsx eliminates FadeInDown bubble twitch, scroll-induced avatar twitch, WeakMap mdStyles miss, and wires smoothStream + persistent chat mount", () => {
    const indexSrc = stripComments(readMobileText("src/app/(tabs)/index.tsx"));

    // 1. ZERO FadeInDown anywhere in index.tsx (killed inverted-FlatList bubble & thinking bounce)
    assert.equal(indexSrc.includes("FadeInDown"), false, "index.tsx must remove FadeInDown completely");
    assert.match(indexSrc, /entering=\{FadeIn\.duration\(ASSISTANT_THINKING_FADE_MS\)\}/);

    // 2. Kill scroll-induced avatar twitch: NEVER toggle isScrolling on scroll drags
    const headerStart = indexSrc.indexOf("const AssistantHeaderCompanion = memo(");
    const headerEnd = indexSrc.indexOf("const AssistantChatBody = memo(");
    assert.ok(headerStart > 0 && headerEnd > headerStart);
    const headerBody = indexSrc.slice(headerStart, headerEnd);
    assert.equal(headerBody.includes("isScrolling"), false, "AssistantHeaderCompanion must NEVER toggle isScrolling on scroll drags");
    const chatBodySlice = indexSrc.slice(headerEnd, indexSrc.indexOf("const AssistantComposerSlot = memo("));
    assert.equal(chatBodySlice.includes("onScrollBeginDrag"), false, "AssistantChatBody must NOT toggle scroll state on drag start");
    assert.equal(chatBodySlice.includes("onScrollEndDrag"), false, "AssistantChatBody must NOT toggle scroll state on drag end");
    assert.equal(indexSrc.includes("setScrolling"), false, "Root AssistantScreen must NOT maintain scrolling state");

    // 3. WeakMap-cached mdStyles & zero duplicate fixCjkEmphasis inside Bubble
    assert.match(indexSrc, /const assistantMdStyleCache = new WeakMap</);
    assert.equal(indexSrc.includes("fixCjkEmphasis("), false, "Bubble must NOT double-call fixCjkEmphasis (Md already runs it)");
    const bubbleBody = indexSrc.slice(indexSrc.indexOf("const Bubble = memo("), indexSrc.indexOf("function Meta("));
    assert.match(bubbleBody, /assistantMdStyleCache\.get\(p\)/);
    assert.match(bubbleBody, /useSmoothStreamText\(/);
    assert.match(bubbleBody, /splitStableMarkdownPrefix\(/);
    assert.match(bubbleBody, /<StableAssistantMdBlock\b/);

    // 4. FlatList stability, live arrival tracker, ItemSeparatorComponent (no gap in inverted contentStyle), persistent chat mount
    const chatBody = indexSrc.slice(headerEnd, indexSrc.indexOf("const AssistantComposerSlot = memo("));
    assert.match(chatBody, /createLiveArrivalTracker\(/);
    assert.match(chatBody, /updateLiveArrivalTracker\(/);
    assert.match(chatBody, /getAssistantItemRenderKey\(it\)/);
    assert.match(chatBody, /ItemSeparatorComponent=\{AssistantRowGap\}/);
    assert.match(chatBody, /maintainVisibleContentPosition=\{ASSISTANT_MAINTAIN_VISIBLE_POS\}/);
    assert.match(chatBody, /initialNumToRender=\{ASSISTANT_FLATLIST_INITIAL_RENDER\}/);
    assert.equal(/paddingVertical:\s*space\.md,\s*gap:\s*space\.md/.test(chatBody), false, "Inverted FlatList contentStyle must use ItemSeparatorComponent instead of gap");
    assert.match(chatBody, /正在加载对话…/);

    // 5. Persistent chat mount across segment switches & zero startup 44px banner jump
    assert.match(indexSrc, /display:\s*segment === "chat" \? "flex" : "none"/);
    assert.match(indexSrc, /!online\s*\?\s*\(\s*link === "offline" \|\| link === "unauthorized" \|\| loaded/);

    // 6. Hygiene guardrails (zero emojis / bright-green / P2P / 豆包 / 阿墨 / legacy pink)
    const assistantSrc = stripComments(readMobileText("src/lib/assistant.ts"));
    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const FORBIDDEN_HEXES = ["#FEE9F2", "#FF7EA8", "#FFE3EC", "#B8336A", "#1E1A26", "#27212F", "#15803D", "#059669", "#10B981"];
    for (const [label, code] of [
      ["index.tsx", indexSrc],
      ["assistant.ts", assistantSrc],
    ] as const) {
      assert.equal(EMOJI_RE.test(code), false, `${label} must contain ZERO emojis`);
      assert.equal(code.includes("p.mint"), false, `${label} must contain ZERO p.mint`);
      assert.equal(code.includes("p.almaDotDone"), false, `${label} must contain ZERO p.almaDotDone`);
      assert.equal(/\bP2P\b/.test(code), false, `${label} must contain ZERO P2P`);
      assert.equal(code.includes("豆包"), false, `${label} must contain ZERO 豆包`);
      assert.equal(code.includes("阿墨"), false, `${label} must contain ZERO 阿墨`);
      const upper = code.toUpperCase();
      for (const hex of FORBIDDEN_HEXES) {
        assert.equal(upper.includes(hex), false, `${label} must contain ZERO forbidden hex ${hex}`);
      }
    }
  });
});
