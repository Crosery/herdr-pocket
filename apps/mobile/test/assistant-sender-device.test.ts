import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantItem } from "@herdr-pocket/protocol";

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

const HOOK_KEY = "__hpMobileSenderDeviceShimsInstalled__";
const PLATFORM_OS_KEY = "__hpMobileSenderDevicePlatformOS__";

async function ensureShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;
  g[PLATFORM_OS_KEY] = "ios";

  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  const virtualModules = new Map<string, string>([
    [
      "@react-native-async-storage/async-storage",
      `export default { async getItem() { return null; }, async setItem() {}, async removeItem() {} };`,
    ],
    [
      "react-native",
      `
        export const Platform = {
          get OS() { return globalThis.${PLATFORM_OS_KEY} ?? "ios"; },
          Version: 18,
          constants: {},
        };
        export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
        export const Linking = { openURL: async () => true, canOpenURL: async () => true };
        export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
      `,
    ],
    ["expo-constants", `export default { expoConfig: { version: "0.3.42" }, nativeAppVersion: "0.3.42" };`],
    [
      "expo-secure-store",
      `export async function getItemAsync() { return "mobile-test-token"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    ],
    ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
    ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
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
        return { url: "virtual-sender:pocket-native", shortCircuit: true };
      }
      if (virtualModules.has(specifier)) {
        return { url: `virtual-sender:${specifier}`, shortCircuit: true };
      }
      if (context.parentURL && (specifier.startsWith("./") || specifier.startsWith("../"))) {
        for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
          const candidate = new URL(specifier + suffix, context.parentURL);
          if (existsSync(fileURLToPath(candidate))) {
            return { url: candidate.href, shortCircuit: true };
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual-sender:pocket-native") {
        return { format: "module", source: "export default null;", shortCircuit: true };
      }
      if (url.startsWith("virtual-sender:")) {
        const modName = url.slice("virtual-sender:".length);
        return { format: "module", source: virtualModules.get(modName) ?? "export default {};", shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

await ensureShims();

const storeMod = (await import("../src/lib/store.ts")) as typeof import("../src/lib/store.ts");
const assistantMod = (await import("../src/lib/assistant.ts")) as typeof import("../src/lib/assistant.ts");

describe("Mobile assistant sender-device hint attachment & pure user bubble text", () => {
  test("sendToAssistant attaches clientKind=mobile and Platform.OS (iOS & Android) without localHostId and keeps bubble text clean", async () => {
    const origFetch = globalThis.fetch;
    const g = globalThis as Record<string, unknown>;
    storeMod.useSettings.getState().set({ server: "https://pocket.example.com", deviceId: "mobile-viewer-1" });
    assistantMod.resetAssistantThreadFences("reset-clear");

    const captured: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      captured.push(parsed);
      const item: AssistantItem = {
        id: `srv-m-${captured.length}`,
        ts: Date.now() + captured.length,
        role: "user",
        text: String(parsed.text ?? ""),
        via: "text",
        sourceDevice: {
          viewerDeviceId: "mobile-viewer-1",
          viewerDeviceName: "Pocket Phone",
          viewerPlatform: String((parsed.sourceDevice as { viewerPlatform?: string } | undefined)?.viewerPlatform ?? "unknown"),
          clientKind: "mobile",
        },
      };
      return new Response(JSON.stringify({ item }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      // iOS send
      g[PLATFORM_OS_KEY] = "ios";
      assert.deepEqual(assistantMod.buildMobileAssistantSourceDeviceHint(), {
        clientKind: "mobile",
        viewerPlatform: "ios",
      });
      await assistantMod.sendToAssistant("手机上看一下任务进展");
      assert.equal(captured[0]!.text, "手机上看一下任务进展");
      assert.deepEqual(captured[0]!.sourceDevice, { clientKind: "mobile", viewerPlatform: "ios" });

      // Android send
      g[PLATFORM_OS_KEY] = "android";
      assert.deepEqual(assistantMod.buildMobileAssistantSourceDeviceHint(), {
        clientKind: "mobile",
        viewerPlatform: "android",
      });
      await assistantMod.sendToAssistant("安卓端再确认一下");
      assert.equal(captured[1]!.text, "安卓端再确认一下");
      assert.deepEqual(captured[1]!.sourceDevice, { clientKind: "mobile", viewerPlatform: "android" });

      const items = assistantMod.useAssistant.getState().items;
      assert.equal(items.length, 2);
      for (const it of items) {
        assert.equal(it.text.includes("[当前消息发送设备"), false, "mobile visible bubble text must stay 100% pure");
        assert.equal(it.sourceDevice?.clientKind, "mobile");
        assert.equal(it.sourceDevice?.localHostId, undefined);
      }
    } finally {
      globalThis.fetch = origFetch;
      assistantMod.resetAssistantThreadFences("reset-clear");
    }
  });

  test("mock server mode records clean text and mobile sourceDevice metadata", async () => {
    const g = globalThis as Record<string, unknown>;
    g[PLATFORM_OS_KEY] = "ios";
    storeMod.useSettings.getState().set({ server: "mock://demo", deviceId: "mobile-demo-1" });
    assistantMod.resetAssistantThreadFences("reset-clear");

    await assistantMod.sendToAssistant("演示模式查状态");
    const lastUser = [...assistantMod.useAssistant.getState().items].reverse().find((x) => x.role === "user");
    assert.ok(lastUser);
    assert.equal(lastUser.text, "演示模式查状态");
    assert.equal(lastUser.sourceDevice?.clientKind, "mobile");
    assert.equal(lastUser.sourceDevice?.viewerPlatform, "ios");
  });
});
