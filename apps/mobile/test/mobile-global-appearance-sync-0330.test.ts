/**
 * Permanent regression suite for Mobile global instant sync of Assistant Avatar,
 * Custom Name, and Status Indicator Skin (`POST /v1/assistant/settings` + WS `assistant_settings`
 * + stale-GET fencing + zero outbound echo loop + UI & V3 prefetch wiring).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantState, ServerFrame } from "@herdr-pocket/protocol";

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
      export async function getItemAsync() { return "tok_sync"; }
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
      return { url: "virtual-sync:pocket-native", shortCircuit: true };
    }
    if (virtualModules.has(specifier)) {
      return { url: `virtual-sync:${specifier}`, shortCircuit: true };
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
    if (url === "virtual-sync:pocket-native") {
      return {
        format: "module",
        source: "export const PocketNative = null; export const PocketAnimatedImageView = null;",
        shortCircuit: true,
      };
    }
    if (url.startsWith("virtual-sync:")) {
      return { format: "module", source: virtualModules.get(url.slice("virtual-sync:".length))!, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const storeMod = await import("../src/lib/store.ts");
const assistantMod = await import("../src/lib/assistant.ts");

describe("Mobile Global Instant Sync (Avatar, Custom Name & Status Indicator Skin)", () => {
  test("inbound assistant_settings WS frame immediately updates useSettings with ZERO outbound POST echo", () => {
    storeMod.useSettings.getState().set({
      server: "https://sync-relay.example.com",
      deviceId: "phone-sync",
      companionId: "xiaoyang",
      assistantCustomName: "",
      statusIndicatorSkin: "equalizer",
    });

    const origFetch = globalThis.fetch;
    let outboundCalls = 0;
    globalThis.fetch = (async () => {
      outboundCalls += 1;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as typeof fetch;

    try {
      const handled = assistantMod.onAssistantFrame({
        type: "assistant_settings",
        settings: {
          confirm: "always",
          avatarId: "kuro-cat",
          customName: "小黑猫",
          statusIndicatorSkin: "radar",
        },
        by: "desktop-1",
      } as ServerFrame);

      assert.equal(handled, true);
      assert.equal(storeMod.useSettings.getState().companionId, "kuro-cat");
      assert.equal(storeMod.useSettings.getState().assistantCustomName, "小黑猫");
      assert.equal(storeMod.useSettings.getState().statusIndicatorSkin, "radar");
      assert.equal(assistantMod.useAssistant.getState().confirm, "always");
      assert.equal(outboundCalls, 0, "Inbound assistant_settings MUST NOT trigger any outbound POST echo loop");

      // Re-applying identical settings is a complete no-op on useSettings
      let settingsNotifications = 0;
      const unsub = storeMod.useSettings.subscribe(() => {
        settingsNotifications += 1;
      });
      assistantMod.applySyncedAppearanceSettings(
        {
          confirm: "always",
          avatarId: "kuro-cat",
          customName: "小黑猫",
          statusIndicatorSkin: "radar",
        },
        { fromWs: true },
      );
      unsub();
      assert.equal(settingsNotifications, 0, "Identical synced appearance settings must emit 0 store notifications");

      // Unknown Desktop-only avatar ID falls back safely to 1st default full-color lamb without crashing
      assistantMod.applySyncedAppearanceSettings(
        { confirm: "always", avatarId: "desktop-only-v9" },
        { fromWs: true },
      );
      assert.equal(storeMod.useSettings.getState().companionId, "xiaoyang-color");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("pushGlobalAppearanceSettings posts to /v1/assistant/settings and fences out stale in-flight GET /v1/assistant", async () => {
    storeMod.useSettings.getState().set({
      server: "https://sync-relay.example.com",
      deviceId: "phone-sync",
      companionId: "xiaoyang",
      assistantCustomName: "",
      statusIndicatorSkin: "equalizer",
    });
    assistantMod.resetAssistantThreadFences("reset-clear");

    const origFetch = globalThis.fetch;
    const postedPayloads: Record<string, unknown>[] = [];
    let resolveStaleGet: ((res: Response) => void) | null = null;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/assistant") && (!init?.method || init.method === "GET")) {
        return new Promise<Response>((resolve) => {
          resolveStaleGet = resolve;
        });
      }
      if (url.endsWith("/v1/assistant/settings")) {
        postedPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return {
          ok: true,
          status: 200,
          json: async () => ({ confirm: "never", ...postedPayloads[postedPayloads.length - 1] }),
        } as Response;
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;

    try {
      // 1. Start GET /v1/assistant before local tap
      const loadPromise = assistantMod.loadAssistant();
      for (let i = 0; i < 20 && !resolveStaleGet; i++) {
        await new Promise((r) => setTimeout(r, 2));
      }
      assert.ok(resolveStaleGet, "GET /v1/assistant must be in-flight");

      // 2. Local user selects fox-architect + beacon skin while GET is still in flight
      storeMod.useSettings.getState().set({ companionId: "fox-architect", statusIndicatorSkin: "beacon" });
      await assistantMod.pushGlobalAppearanceSettings({
        avatarId: "fox-architect",
        customName: "阿狐助手",
        statusIndicatorSkin: "beacon",
      });

      assert.equal(postedPayloads.length, 1);
      assert.deepEqual(postedPayloads[0], {
        avatarId: "fox-architect",
        customName: "阿狐助手",
        statusIndicatorSkin: "beacon",
      });

      // 3. Stale GET resolves with older avatarId/skin — MUST NOT clobber newer local selection!
      const staleState: AssistantState = {
        items: [],
        busy: false,
        ready: true,
        voice: false,
        model: "m",
        reminders: [],
        settings: {
          confirm: "never",
          avatarId: "panda-ops",
          customName: "旧名字",
          statusIndicatorSkin: "spark",
        },
      };
      resolveStaleGet!({
        ok: true,
        status: 200,
        json: async () => staleState,
      } as Response);
      await loadPromise;

      assert.equal(storeMod.useSettings.getState().companionId, "fox-architect", "Stale GET must NOT clobber newer local avatar");
      assert.equal(storeMod.useSettings.getState().statusIndicatorSkin, "beacon", "Stale GET must NOT clobber newer local skin");

      // 4. Subsequent WS assistant_settings frame DOES apply immediately
      assistantMod.onAssistantFrame({
        type: "assistant_settings",
        settings: { confirm: "never", avatarId: "shiba-dev", statusIndicatorSkin: "arc" },
      } as ServerFrame);
      assert.equal(storeMod.useSettings.getState().companionId, "shiba-dev");
      assert.equal(storeMod.useSettings.getState().statusIndicatorSkin, "arc");

      // 5. Offline/error tolerance: pushGlobalAppearanceSettings never throws unhandled error
      globalThis.fetch = (async () => {
        throw new Error("network_down");
      }) as typeof fetch;
      await assistantMod.pushGlobalAppearanceSettings({ avatarId: "panda-ops" });
    } finally {
      globalThis.fetch = origFetch;
      assistantMod.resetAssistantThreadFences("reset-clear");
    }
  });

  test("MobileLivingCompanion, settings.tsx, StatusIndicatorGlyph, AgentsHubV3, and mock.ts wire sync & prefetch cleanly with zero hygiene violations", () => {
    const companionSrc = stripComments(readMobileText("src/components/MobileLivingCompanion.tsx"));
    const settingsSrc = stripComments(readMobileText("src/app/(tabs)/settings.tsx"));
    const glyphSrc = stripComments(readMobileText("src/components/StatusIndicatorGlyph.tsx"));
    const hubV3Src = stripComments(readMobileText("src/components/AgentsHubV3.tsx"));
    const mockSrc = readMobileText("src/lib/mock.ts");

    assert.match(companionSrc, /pushGlobalAppearanceSettings\(\{\s*avatarId:\s*char\.id\s*\}\)/);
    assert.match(companionSrc, /pushGlobalAppearanceSettings\(\{\s*customName:/);
    assert.match(companionSrc, /ASSISTANT_CUSTOM_NAME_SYNC_DEBOUNCE_MS = 250/);

    assert.match(settingsSrc, /pushGlobalAppearanceSettings\(\{\s*statusIndicatorSkin:\s*next\s*\}\)/);
    assert.match(glyphSrc, /onSelectSkin\?:/);
    assert.match(hubV3Src, /prefetchMobileSessionEvents\(agent\.deviceId,\s*agent\.key,\s*agent\.sessionKey\)/);
    assert.match(mockSrc, /setAppearanceSettings\(/);

    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const FORBIDDEN_HEXES = ["#FEE9F2", "#FF7EA8", "#FFE3EC", "#B8336A", "#1E1A26", "#27212F", "#15803D", "#059669", "#10B981"];
    for (const [label, code] of [
      ["MobileLivingCompanion.tsx", companionSrc],
      ["settings.tsx", settingsSrc],
      ["StatusIndicatorGlyph.tsx", glyphSrc],
      ["AgentsHubV3.tsx", hubV3Src],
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
