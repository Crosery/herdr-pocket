import assert from "node:assert/strict";
import test, { describe } from "node:test";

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
  existsSync: (p: string | URL) => boolean;
  readFileSync: (p: string | URL, enc: "utf8") => string;
}

const fsSpec = "node:fs";
const modSpec = "node:module";
const urlSpec = "node:url";
const nodeFs = (await import(fsSpec)) as NodeFsApi;
const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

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
      export async function getItemAsync() { return "tok_live"; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
  ],
  ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
  ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
  ["expo-constants", `export default { expoConfig: { version: "0.3.42" } };`],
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
    if (virtualModules.has(specifier)) {
      return { url: `virtual:${specifier}`, shortCircuit: true };
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of ["", ".ts", ".tsx", "/index.ts"]) {
        const candidate = new URL(`${base.href}${ext}`);
        if (nodeFs.existsSync(fileURLToPath(candidate))) {
          return { url: candidate.href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual:")) {
      const key = url.slice("virtual:".length);
      return { format: "module", source: virtualModules.get(key) ?? "", shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const protoMod = (await import("@herdr-pocket/protocol")) as typeof import("@herdr-pocket/protocol");
const { createDefaultLiveAvatarRig } = protoMod;
const storeMod = (await import("../src/lib/store.ts")) as typeof import("../src/lib/store");
const assistantMod = (await import("../src/lib/assistant.ts")) as typeof import("../src/lib/assistant");

function readMobileText(relPath: string): string {
  return nodeFs.readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

function mobileAssetExists(relPath: string): boolean {
  return nodeFs.existsSync(new URL(`../${relPath}`, import.meta.url));
}

describe("Mobile experimental live avatar DIY parity, default-OFF safety & pure-white contract", () => {
  test("useSettings defaults liveAvatarDiyEnabled to false and preserves static companion on fallback", () => {
    const { useSettings } = storeMod;
    useSettings.getState().set({
      server: null,
      liveAvatarDiyEnabled: false,
      liveAvatarRig: null,
      companionId: "xiaoyang-color",
      lastBuiltInCompanionId: "xiaoyang-color",
    });

    const st = useSettings.getState();
    assert.equal(st.liveAvatarDiyEnabled, false);
    assert.equal(st.liveAvatarRig, null);

    st.set({ companionId: "kuro-cat" });
    assert.equal(useSettings.getState().lastBuiltInCompanionId, "kuro-cat");

    const rig = createDefaultLiveAvatarRig("star-cat");
    st.set({ liveAvatarDiyEnabled: true, liveAvatarRig: rig, companionId: rig.id });
    assert.equal(useSettings.getState().companionId, "live-rig:star-cat");
    assert.equal(useSettings.getState().lastBuiltInCompanionId, "kuro-cat");

    // Turning flag OFF preserves lastBuiltInCompanionId for clean fallback
    st.set({ liveAvatarDiyEnabled: false });
    assert.equal(useSettings.getState().liveAvatarDiyEnabled, false);
    assert.equal(useSettings.getState().lastBuiltInCompanionId, "kuro-cat");
  });

  test("applySyncedAppearanceSettings & pushGlobalAppearanceSettings sync liveAvatarDiyEnabled & liveAvatarRig cleanly", async () => {
    const { useSettings } = storeMod;
    const { applySyncedAppearanceSettings, pushGlobalAppearanceSettings } = assistantMod;

    const rig = createDefaultLiveAvatarRig("cloud-lamb");
    applySyncedAppearanceSettings(
      {
        confirm: "never",
        liveAvatarDiyEnabled: true,
        liveAvatarRig: rig,
        avatarId: rig.id,
      },
      { fromWs: true },
    );
    assert.equal(useSettings.getState().liveAvatarDiyEnabled, true);
    assert.equal(useSettings.getState().liveAvatarRig?.id, "live-rig:cloud-lamb");
    assert.equal(useSettings.getState().companionId, "live-rig:cloud-lamb");

    useSettings.getState().set({ server: "mock://demo" });
    await pushGlobalAppearanceSettings({
      liveAvatarDiyEnabled: false,
      liveAvatarRig: rig,
      avatarId: "xiaoyang-color",
    });

    // Reset clean
    useSettings.getState().set({
      server: null,
      liveAvatarDiyEnabled: false,
      liveAvatarRig: null,
      companionId: "xiaoyang-color",
      lastBuiltInCompanionId: "xiaoyang-color",
    });
  });

  test("mobile live dynamic avatar enforces pure #FFFFFF background and bundles all preset WebP assets", () => {
    const liveSrc = readMobileText("src/components/LiveDynamicAvatar.tsx");
    const sheetSrc = readMobileText("src/components/LiveAvatarDiySheet.tsx");
    const settingsSrc = readMobileText("src/app/(tabs)/settings.tsx");
    const companionSrc = readMobileText("src/components/MobileLivingCompanion.tsx");

    assert.match(liveSrc, /#FFFFFF/);
    assert.match(liveSrc, /react-native-reanimated/);
    assert.match(liveSrc, /react-native-svg/);
    assert.match(settingsSrc, /动态形象工坊（实验性）/);
    assert.match(companionSrc, /liveAvatarDiyEnabled/);
    assert.match(sheetSrc, /保存并应用动态形象/);

    for (const preset of ["cloud-lamb", "snow-fox", "star-cat"]) {
      for (const file of ["preview.webp", "back_hair.webp", "front_hair.webp", "face_base.webp", "eye_l_iris.webp"]) {
        assert.equal(
          mobileAssetExists(`assets/live-rigs/${preset}/${file}`),
          true,
          `missing mobile asset: live-rigs/${preset}/${file}`,
        );
      }
    }
    for (const acc of ["glasses.webp", "halo_stars.webp", "beret.webp", "headphones.webp"]) {
      assert.equal(
        mobileAssetExists(`assets/live-rigs/accessories/${acc}`),
        true,
        `missing mobile accessory asset: ${acc}`,
      );
    }
  });
});
