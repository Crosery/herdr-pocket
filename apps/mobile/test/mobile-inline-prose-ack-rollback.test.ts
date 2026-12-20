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

const HOOK_KEY = "__hpMobileAckRollbackShimsInstalled__";

async function ensureShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { registerHooks } = (await import(modSpec)) as unknown as RegisterHooksApi;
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
        export const Platform = { OS: "ios", Version: 18, constants: {} };
        export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
        export const Linking = { openURL: async () => true, canOpenURL: async () => true };
        export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
      `,
    ],
    ["expo-constants", `export default { expoConfig: { version: "0.3.46" }, nativeAppVersion: "0.3.46" };`],
    [
      "expo-secure-store",
      `export async function getItemAsync() { return "mobile-ack-test-token"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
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
        return { url: "virtual-ack:pocket-native", shortCircuit: true };
      }
      if (virtualModules.has(specifier)) {
        return { url: `virtual-ack:${specifier}`, shortCircuit: true };
      }
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of ["", ".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          try {
            if (existsSync(fileURLToPath(candidate))) {
              return { url: candidate.href, shortCircuit: true };
            }
          } catch {
            // ignore non-file URLs
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual-ack:pocket-native") {
        return {
          format: "module",
          source: `export default null; export function getNativeHost() { return null; }`,
          shortCircuit: true,
        };
      }
      if (url.startsWith("virtual-ack:")) {
        const key = url.slice("virtual-ack:".length);
        const src = virtualModules.get(key);
        if (src) return { format: "module", source: src, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

describe("P0-4 & P1-7 Mobile ackIncident atomic rollback on HTTP 500 and retry recovery", () => {
  test("ackIncident rolls back BOTH notice and ordinary AssistantItem on HTTP 500 (zero unhandled rejection) and commits cleanly on HTTP 200 retry", async () => {
    await ensureShims();
    const { ackIncident, useAssistant } = await import("../src/lib/assistant.ts");
    const { useSettings } = await import("../src/lib/store.ts");

    const prevServer = useSettings.getState().server;
    const prevFetch = globalThis.fetch;
    useSettings.setState({ server: "https://pocket.example.com" });

    const seedItems: AssistantItem[] = [
      {
        id: "mob-notice-1",
        ts: 1_797_760_000_000,
        role: "notice",
        text: "吧台出酒机离线打不出酒",
        incidentKey: "incident:mob-ack-500",
        acknowledged: false,
        notice: {
          id: "n-mob-1",
          ts: 1_797_760_000_000,
          kind: "blocked",
          title: "酒馆店长微信急找",
          body: "吧台出酒机离线打不出酒",
          presentation: "inline_prose",
          triageTier: 2,
          urgent: true,
          incidentKey: "incident:mob-ack-500",
          dedupKey: "incident:mob-ack-500",
          acknowledged: false,
        },
      },
      {
        id: "mob-extra-2",
        ts: 1_797_760_001_000,
        role: "assistant",
        text: "普通气泡同步附带确认动作",
        incidentKey: "incident:mob-ack-500",
        acknowledged: false,
      },
    ];
    useAssistant.setState({ items: seedItems });

    let callCount = 0;
    globalThis.fetch = (async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(JSON.stringify({ error: "db_locked" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, acknowledged: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      // 1. First attempt hits HTTP 500 -> returns { ok: false, error } without throwing, rolls back BOTH items!
      const failed = await ackIncident("incident:mob-ack-500", "app");
      assert.equal(failed.ok, false, "HTTP 500 must return ok=false");
      assert.ok(failed.error && failed.error.length > 0, "HTTP 500 must surface retryable error message");

      const itemsAfterFail = useAssistant.getState().items;
      assert.equal(itemsAfterFail[0]?.notice?.acknowledged, false, "notice.acknowledged must roll back to false");
      assert.equal(itemsAfterFail[0]?.acknowledged, false, "notice item.acknowledged must roll back to false");
      assert.equal(itemsAfterFail[1]?.acknowledged, false, "ordinary AssistantItem.acknowledged must roll back to false");

      // 2. Retry succeeds with HTTP 200 -> updates BOTH notice and ordinary item cleanly!
      const ok = await ackIncident("incident:mob-ack-500", "app");
      assert.equal(ok.ok, true, "HTTP 200 retry must succeed");
      const itemsAfterOk = useAssistant.getState().items;
      assert.equal(itemsAfterOk[0]?.notice?.acknowledged, true);
      assert.equal(itemsAfterOk[0]?.acknowledged, true);
      assert.equal(itemsAfterOk[1]?.acknowledged, true);
    } finally {
      globalThis.fetch = prevFetch;
      useSettings.setState({ server: prevServer });
      useAssistant.setState({ items: [] });
    }
  });
});
