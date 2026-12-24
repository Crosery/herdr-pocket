/**
 * ESM module hook helper for `p0-mobile-tea-reconnect-preserve-grant.test.ts`.
 * Uses static top-level Node imports so `.test.ts` stays free of dynamic `node:fs` indirection.
 */
import fs from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

let installed = false;
export const secureStoreMem = new Map();
export const appStateListeners = new Set();

export function installMobileTeaReconnectHooks() {
  if (installed) return;
  installed = true;

  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
  globalThis.__teaReconnectSecureStore = secureStoreMem;
  globalThis.__teaReconnectAppStateListeners = appStateListeners;

  const virtualModules = new Map([
    [
      "react-native",
      `
        export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
        export const AppState = {
          currentState: "active",
          addEventListener: (_evt, cb) => {
            globalThis.__teaReconnectAppStateListeners.add(cb);
            return { remove() { globalThis.__teaReconnectAppStateListeners.delete(cb); } };
          },
        };
        export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
        export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
        export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      `,
    ],
    [
      "@react-native-async-storage/async-storage",
      `const mem = new Map(); export default { getItem: async (k) => mem.get(k) ?? null, setItem: async (k, v) => { mem.set(k, v); }, removeItem: async (k) => { mem.delete(k); } };`,
    ],
    [
      "expo-secure-store",
      `
        const store = globalThis.__teaReconnectSecureStore;
        export async function getItemAsync(k) { if (k === "herdr-pocket.device-token") return "tok_mob_reconn"; return store.get(k) ?? null; }
        export async function setItemAsync(k, v) { store.set(k, v); }
        export async function deleteItemAsync(k) { store.delete(k); }
      `,
    ],
    ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
    ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
    ["expo-constants", `export default { expoConfig: { version: "0.3.46" } };`],
    ["expo-crypto", `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`],
    ["expo", `export function requireOptionalNativeModule() { return null; } export function requireNativeViewManager() { return null; }`],
    [
      "zustand",
      `
        function createImpl(init) {
          let state; const ls = new Set();
          const getState = () => state;
          const setState = (p, rep) => { const n = typeof p === "function" ? p(state) : p; if (n === state) return; const prev = state; state = rep ? n : Object.assign({}, state, n); for (const l of ls) l(state, prev); };
          const subscribe = (l) => { ls.add(l); return () => ls.delete(l); };
          const api = { getState, setState, subscribe }; state = init(setState, getState, api);
          const useStore = (sel) => (typeof sel === "function" ? sel(state) : state);
          Object.assign(useStore, api); return useStore;
        }
        export function create(init) { return typeof init === "function" ? createImpl(init) : (fn) => createImpl(fn); }
      `,
    ],
    ["zustand/middleware", `export function createJSONStorage(fn) { return fn(); } export function persist(init) { return (s, g, a) => init(s, g, a); }`],
  ]);

  registerHooks({
    resolve(spec, ctx, next) {
      if (spec === "@herdr-pocket/protocol") return { url: protoUrl, shortCircuit: true };
      if (virtualModules.has(spec)) return { url: `virtual-mob-reconn:${encodeURIComponent(spec)}`, shortCircuit: true };
      if (spec.startsWith(".") && ctx.parentURL?.startsWith("file:")) {
        const base = new URL(spec, ctx.parentURL);
        for (const c of [base.href, `${base.href}.ts`, `${base.href}.tsx`, `${base.href}/index.ts`]) {
          try { if (fs.existsSync(fileURLToPath(new URL(c)))) return { url: c, shortCircuit: true }; } catch { /* next */ }
        }
      }
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url.startsWith("virtual-mob-reconn:")) {
        return { format: "module", source: virtualModules.get(decodeURIComponent(url.slice("virtual-mob-reconn:".length))) ?? "", shortCircuit: true };
      }
      return next(url, ctx);
    },
  });
}
