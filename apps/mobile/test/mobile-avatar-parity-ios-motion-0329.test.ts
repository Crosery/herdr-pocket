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
  readFileSync: {
    (p: string | URL, enc: "utf8"): string;
    (p: string | URL): Uint8Array;
  };
  statSync: (p: string | URL) => { size: number };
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

function assertValidWebp(relPath: string): void {
  const full = new URL(`../${relPath}`, import.meta.url);
  const st = nodeFs.statSync(full);
  assert.ok(st.size > 128, `Expected non-empty WebP asset at ${relPath}, got ${st.size}B`);
  const buf = nodeFs.readFileSync(full);
  const header = String.fromCharCode(buf[0] ?? 0, buf[1] ?? 0, buf[2] ?? 0, buf[3] ?? 0);
  const fourcc = String.fromCharCode(buf[8] ?? 0, buf[9] ?? 0, buf[10] ?? 0, buf[11] ?? 0);
  assert.equal(header, "RIFF", `${relPath}: expected RIFF header`);
  assert.equal(fourcc, "WEBP", `${relPath}: expected WEBP FourCC`);
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

// Stub React Native / Expo runtime modules so pure store & helper modules load cleanly in Node.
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
      const mem = new Map();
      export async function getItemAsync(k) { return mem.get(k) ?? null; }
      export async function setItemAsync(k, v) { mem.set(k, v); }
      export async function deleteItemAsync(k) { mem.delete(k); }
    `,
  ],
  ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
  ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
  ["expo-constants", `export default { expoConfig: { version: "0.3.29" } };`],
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
      return { url: "virtual-0329:pocket-native", shortCircuit: true };
    }
    if (virtualModules.has(specifier)) {
      return { url: `virtual-0329:${specifier}`, shortCircuit: true };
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
    if (url === "virtual-0329:pocket-native") {
      return {
        format: "module",
        source: "export const PocketNative = null; export const PocketAnimatedImageView = null;",
        shortCircuit: true,
      };
    }
    if (url.startsWith("virtual-0329:")) {
      return { format: "module", source: virtualModules.get(url.slice("virtual-0329:".length))!, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const companionMod = await import("../src/lib/mobileCompanion.ts");
const assistantMod = await import("../src/lib/assistant.ts");
const storeMod = await import("../src/lib/store.ts");

// ---------------------------------------------------------------------------
// 1. 8-Avatar 100% Parity & Zero Cross-Character Leakage (96/96 pairs)
// ---------------------------------------------------------------------------

describe("0329-1: 8-Avatar strict uniqueness & zero cross-character leakage", () => {
  test("all 8 companion slots have 8 unique previewAssets that exist on disk as valid WebP", () => {
    assert.equal(companionMod.MOBILE_COMPANION_CHARACTERS.length, 8);
    const ids = new Set(companionMod.MOBILE_COMPANION_CHARACTERS.map((c) => c.id));
    const previews = new Set(companionMod.MOBILE_COMPANION_CHARACTERS.map((c) => c.previewAsset));
    assert.equal(ids.size, 8, "all 8 companion IDs must be unique");
    assert.equal(previews.size, 8, "all 8 companion previewAssets must be unique (Slot 1 & Slot 3 must NEVER collide)");

    const slot1 = companionMod.resolveMobileCompanionCharacter("xiaoyang");
    const slot3 = companionMod.resolveMobileCompanionCharacter("xiaoyang-ink");
    const slot4 = companionMod.resolveMobileCompanionCharacter("xiaoyang-pocket");
    assert.equal(slot1.previewAsset, "posters/xiaoyang-ink.webp");
    assert.equal(slot3.previewAsset, "posters/xiaoyang-night.webp");
    assert.equal(slot4.previewAsset, "posters/xiaoyang-ink-pocket-wave.webp");
    assert.equal(slot3.inkPlate, false, "Starry Night Xiaoyang must not get a stark white ink-plate halo");

    for (const c of companionMod.MOBILE_COMPANION_CHARACTERS) {
      assertValidWebp(`assets/companions/${c.previewAsset}`);
    }
    for (const rel of [
      "assets/companions/motion/xiaoyang-night/idle.webp",
      "assets/companions/motion/xiaoyang-night/thinking.webp",
      "assets/companions/motion/xiaoyang-night/happy.webp",
      "assets/companions/motion/xiaoyang-pocket/idle.webp",
      "assets/companions/motion/xiaoyang-pocket/thinking.webp",
      "assets/companions/motion/xiaoyang-pocket/happy.webp",
    ]) {
      assertValidWebp(rel);
    }
  });

  test("all 8 × 12 = 96 (character, mood) poster & motion paths stay strictly inside each character namespace", () => {
    const FORBIDDEN_SLOT1_MOTION = /(?:greeting|searching|coding|schedule|alert)\.webp$/;
    const FORBIDDEN_SLOT1_POSTER = /(?:pocket|browser|workbench|calendar|telemetry|command|night|sleepy)/;

    let checkedPairs = 0;
    for (const char of companionMod.MOBILE_COMPANION_CHARACTERS) {
      for (const mood of companionMod.MOBILE_COMPANION_MOODS) {
        checkedPairs += 1;
        const poster = companionMod.resolveMobileCompanionPosterPath(char.id, mood);
        const motion = companionMod.resolveMobileCompanionMotionPath(char.id, mood);
        assertValidWebp(`assets/companions/${poster}`);

        switch (char.id) {
          case "xiaoyang":
            assert.equal(poster, "posters/xiaoyang-ink.webp", `Slot 1 (${mood}) must stay close-up xiaoyang-ink.webp`);
            assert.equal(FORBIDDEN_SLOT1_POSTER.test(poster), false);
            assert.match(motion, /^motion\/xiaoyang-ink\/(?:idle|listening|thinking|happy|sleepy)\.webp$/);
            assert.equal(
              FORBIDDEN_SLOT1_MOTION.test(motion),
              false,
              `Slot 1 (${mood}) must NEVER jump to pocket greeting or full-body scene clip (${motion})`,
            );
            assertValidWebp(`assets/companions/${motion}`);
            break;
          case "xiaoyang-color":
            assert.match(poster, /^color-xiaoyang\/.+\.webp$/);
            assert.match(motion, /^motion\/xiaoyang-color\/(?:idle|thinking|happy)\.webp$/);
            assertValidWebp(`assets/companions/${motion}`);
            break;
          case "xiaoyang-ink":
            assert.equal(poster, "posters/xiaoyang-night.webp", `Slot 3 (${mood}) must stay Starry Night Xiaoyang`);
            assert.match(motion, /^motion\/xiaoyang-night\/(?:idle|thinking|happy)\.webp$/);
            assert.equal(motion.includes("xiaoyang-ink"), false, "Slot 3 must NEVER leak Slot 1 xiaoyang-ink motion");
            assertValidWebp(`assets/companions/${motion}`);
            break;
          case "xiaoyang-pocket":
            assert.match(
              poster,
              /^posters\/xiaoyang-ink-pocket-(?:wave|peek|cheer)\.webp$/,
              `Slot 4 (${mood}) must ALWAYS stay inside the >_ pocket`,
            );
            assert.match(motion, /^motion\/xiaoyang-pocket\/(?:idle|thinking|happy)\.webp$/);
            assert.equal(motion.includes("xiaoyang-ink"), false, "Slot 4 must NEVER leak Slot 1 xiaoyang-ink motion");
            assertValidWebp(`assets/companions/${motion}`);
            break;
          default:
            assert.equal(poster, `posters/${char.id}.webp`);
            assert.match(motion, new RegExp(`^motion/${char.id}/(?:idle|thinking|happy)\\.webp$`));
            assertValidWebp(`assets/companions/${motion}`);
            break;
        }
      }
    }
    assert.equal(checkedPairs, 96);
  });

  test("shouldPlayCompanionMotion supports living idle hero (pauseWhenIdle: false) while strictly pausing on background/blur/scroll/typing/reducedMotion", () => {
    // Hero avatar stays dynamically alive at rest when pauseWhenIdle: false
    assert.equal(
      companionMod.shouldPlayCompanionMotion({
        appActive: true,
        screenFocused: true,
        reducedMotion: false,
        hasMotionClip: true,
        mood: "idle",
        busy: false,
        pauseWhenIdle: false,
      }),
      true,
    );
    // Default pauseWhenIdle remains backward-compatible (pauses at quiet idle)
    assert.equal(
      companionMod.shouldPlayCompanionMotion({
        appActive: true,
        screenFocused: true,
        reducedMotion: false,
        hasMotionClip: true,
        mood: "idle",
        busy: false,
      }),
      false,
    );
    // Strict pause invariants STILL hold even when pauseWhenIdle: false
    for (const override of [
      { appActive: false },
      { screenFocused: false },
      { reducedMotion: true },
      { isScrolling: true },
      { isTyping: true },
      { hasMotionClip: false },
    ]) {
      assert.equal(
        companionMod.shouldPlayCompanionMotion({
          appActive: true,
          screenFocused: true,
          reducedMotion: false,
          hasMotionClip: true,
          mood: "idle",
          busy: true,
          pauseWhenIdle: false,
          ...override,
        }),
        false,
        `Motion must pause when ${JSON.stringify(override)}`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 2. iOS Native Animated WebP Module Contract (Zero Third-Party CocoaPods)
// ---------------------------------------------------------------------------

describe("0329-2: iOS Native Animated WebP View (ImageIO + CAKeyframeAnimation)", () => {
  test("PocketAnimatedImage.swift implements ImageIO WebP decoding, bounded NSCache, zero-flash swap, and auto-pause lifecycle", () => {
    const swift = readMobileText("modules/pocket-native/ios/PocketAnimatedImage.swift");
    assert.match(swift, /final class PocketAnimatedImageView:\s*ExpoView/);
    assert.match(swift, /import ImageIO/);
    assert.match(swift, /import QuartzCore/);
    assert.match(swift, /CGImageSourceCreateWithURL/);
    assert.match(swift, /CGImageSourceCreateWithData/);
    assert.match(swift, /kCGImagePropertyWebPDictionary/);
    assert.match(swift, /kCGImagePropertyWebPUnclampedDelayTime/);
    assert.match(swift, /kCGImagePropertyWebPDelayTime/);
    assert.match(swift, /kCGImagePropertyGIFDictionary/);
    assert.match(swift, /kCGImagePropertyPNGDictionary/);
    assert.match(swift, /CAKeyframeAnimation\(keyPath:\s*"contents"\)/);
    assert.match(swift, /calculationMode\s*=\s*\.discrete/);
    assert.match(swift, /NSCache<NSString,\s*DecodedAnimatedImage>/);
    assert.match(swift, /totalCostLimit/);
    assert.match(swift, /loadGeneration/);
    assert.match(swift, /lastDisplayedFrame/);
    assert.match(swift, /didMoveToWindow/);
    assert.match(swift, /prepareForRecycle/);
    assert.match(swift, /UIApplication\.didEnterBackgroundNotification/);
    assert.match(swift, /UIApplication\.willEnterForegroundNotification/);
    assert.match(swift, /URLSession\.shared\.dataTask/);
  });

  test("PocketNativeModule.swift keeps PocketHtmlPreview as default first view, registers PocketAnimatedImageView cleanly, and podspec adds zero third-party pods", () => {
    const modSwift = readMobileText("modules/pocket-native/ios/PocketNativeModule.swift");
    const htmlIdx = modSwift.indexOf("View(PocketHtmlPreview.self)");
    const animIdx = modSwift.indexOf("View(PocketAnimatedImageView.self)");
    assert.ok(htmlIdx > 0 && animIdx > htmlIdx, "PocketHtmlPreview must remain the first/default View to preserve requireNativeView('PocketNative')");
    assert.match(modSwift, /Constant\("supportsNativeAnimatedImage"\)\s*\{\s*true\s*\}/);
    assert.match(modSwift, /ViewName\("PocketAnimatedImageView"\)/);
    assert.match(modSwift, /Prop\("uri"\)/);
    assert.match(modSwift, /Prop\("paused"/);
    assert.match(modSwift, /Prop\("contentMode"/);
    assert.equal(modSwift.includes("OnViewDestroys"), false, "OnViewDestroys is Android-only and must not appear in iOS Swift");

    const podspec = readMobileText("modules/pocket-native/ios/PocketNative.podspec");
    assert.match(podspec, /ImageIO/);
    assert.match(podspec, /QuartzCore/);
    assert.equal(/SDWebImage|FLAnimatedImage|YYImage|Kingfisher|Nuke/i.test(podspec), false, "Must add ZERO third-party image CocoaPods");

    const indexTs = readMobileText("modules/pocket-native/index.ts");
    assert.match(indexTs, /supportsNativeAnimatedImage\?:\s*boolean/);
    assert.match(indexTs, /export const PocketAnimatedImageView/);
    assert.match(indexTs, /requireNativeView<PocketAnimatedImageProps>\("PocketNative",\s*"PocketAnimatedImageView"\)/);
  });
});

// ---------------------------------------------------------------------------
// 3. Mobile assistant.ts Busy Continuity (Zero "你好" true -> false -> true Flicker)
// ---------------------------------------------------------------------------

describe("0329-3: Mobile assistant.ts busy continuity across WS/POST reconcile & stale GETs", () => {
  test("canonical user item reconciling before assistant_busy(true) keeps busy continuously true with ZERO true->false->true flicker", async () => {
    const origFetch = globalThis.fetch;
    storeMod.useSettings.getState().set({ server: "https://pocket.example.com", deviceId: "phone-0329" });
    assistantMod.resetAssistantThreadFences("reset-clear");

    const initialState: AssistantState = {
      items: [{ id: "srv-init", role: "assistant", text: "准备好了", ts: 1000 }],
      busy: false,
      ready: true,
      voice: false,
      model: "demo-model",
      reminders: [],
      settings: { confirm: "never" },
    };
    assistantMod.applyAssistantState(initialState);

    let resolveStaleGet: ((r: Response) => void) | null = null;
    let resolvePost: ((r: Response) => void) | null = null;

    globalThis.fetch = ((url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/v1/assistant") && (!init?.method || init.method === "GET")) {
        return new Promise<Response>((res) => {
          resolveStaleGet = res;
        });
      }
      if (u.endsWith("/v1/assistant/messages")) {
        return new Promise<Response>((res) => {
          resolvePost = res;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    }) as typeof fetch;

    const busyTrace: boolean[] = [assistantMod.useAssistant.getState().busy];
    const unsub = assistantMod.useAssistant.subscribe((s) => {
      if (busyTrace[busyTrace.length - 1] !== s.busy) busyTrace.push(s.busy);
    });

    try {
      // Kick off a slow GET snapshot before sending "你好"
      const slowGet = assistantMod.loadAssistant();
      for (let i = 0; i < 8 && !resolveStaleGet; i++) await Promise.resolve();

      // 1. User sends "你好" -> busy flips false -> true immediately
      const sendPromise = assistantMod.sendToAssistant("你好");
      assert.equal(assistantMod.useAssistant.getState().busy, true);
      for (let i = 0; i < 8 && !resolvePost; i++) await Promise.resolve();

      // 2. Canonical user item arrives via WS BEFORE assistant_busy(true)
      const canonicalUser: AssistantItem = { id: "srv-u-hello", role: "user", text: "你好", ts: 2000, via: "text" };
      assistantMod.onAssistantFrame({ type: "assistant_item", item: canonicalUser } as ServerFrame);
      assert.equal(assistantMod.useAssistant.getState().busy, true, "WS canonical user echo must NOT drop busy to false");

      // 3. Stale GET snapshot (busy: false, started pre-send) arrives AFTER WS canonical user echo
      assert.ok(resolveStaleGet);
      (resolveStaleGet as unknown as (r: Response) => void)(new Response(JSON.stringify(initialState), { status: 200 }));
      await slowGet;
      assert.equal(assistantMod.useAssistant.getState().busy, true, "stale GET after WS user echo must NOT flicker busy to false");

      // 4. POST response arrives BEFORE assistant_busy(true)
      assert.ok(resolvePost);
      (resolvePost as unknown as (r: Response) => void)(new Response(JSON.stringify({ item: canonicalUser }), { status: 200 }));
      await sendPromise;
      assert.equal(assistantMod.useAssistant.getState().busy, true, "POST settle before assistant_busy(true) must NOT flicker busy to false");

      // 5. Server now emits assistant_busy(true) -> seamlessly stays true
      assistantMod.onAssistantFrame({ type: "assistant_busy", busy: true, label: "思考中" } as ServerFrame);
      assert.equal(assistantMod.useAssistant.getState().busy, true);

      // 6. Assistant streams reply and emits assistant_busy(false) -> transitions true -> false ONCE
      assistantMod.onAssistantFrame({
        type: "assistant_item",
        item: { id: "srv-a-hello", role: "assistant", text: "你好呀，我在。", ts: 2500 },
      } as ServerFrame);
      assert.equal(assistantMod.useAssistant.getState().busy, true, "while serverBusy is still true, streaming reply keeps busy true");

      assistantMod.onAssistantFrame({ type: "assistant_busy", busy: false } as ServerFrame);
      assert.equal(assistantMod.useAssistant.getState().busy, false);

      assert.deepEqual(
        busyTrace,
        [false, true, false],
        `Expected single clean busy pulse [false, true, false] with ZERO flicker, got ${JSON.stringify(busyTrace)}`,
      );
    } finally {
      unsub();
      globalThis.fetch = origFetch;
      assistantMod.resetAssistantThreadFences("reset-clear");
    }
  });

  test("busy latch clears cleanly on direct assistant reply, post-send assistant_busy(false), unready server, failed POST, and 20-turn adversarial stress", async () => {
    const origFetch = globalThis.fetch;
    storeMod.useSettings.getState().set({ server: "https://pocket.example.com", deviceId: "phone-0329-stress" });
    assistantMod.resetAssistantThreadFences("reset-clear");

    let nextItemId = 1;
    let shouldFailPost = false;

    globalThis.fetch = ((url: string | URL) => {
      const u = String(url);
      if (u.endsWith("/v1/assistant/messages")) {
        if (shouldFailPost) return Promise.reject(new Error("offline"));
        const id = `srv-u-${nextItemId++}`;
        return Promise.resolve(
          new Response(JSON.stringify({ item: { id, role: "user", text: "ping", ts: 3000 + nextItemId } }), { status: 200 }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    }) as typeof fetch;

    try {
      // A. Direct assistant reply without assistant_busy frames clears busy cleanly
      assistantMod.applyAssistantState({
        items: [],
        busy: false,
        ready: true,
        voice: false,
        model: "m",
        reminders: [],
        settings: { confirm: "never" },
      });
      await assistantMod.sendToAssistant("ping");
      assert.equal(assistantMod.useAssistant.getState().busy, true);
      assistantMod.onAssistantFrame({
        type: "assistant_item",
        item: { id: "srv-a-direct", role: "assistant", text: "pong", ts: 4000 },
      } as ServerFrame);
      assert.equal(assistantMod.useAssistant.getState().busy, false);

      // B. Post-send assistant_busy(false) without assistant reply clears busy cleanly
      await assistantMod.sendToAssistant("ping");
      assert.equal(assistantMod.useAssistant.getState().busy, true);
      assistantMod.onAssistantFrame({ type: "assistant_busy", busy: false } as ServerFrame);
      assert.equal(assistantMod.useAssistant.getState().busy, false);

      // C. Unready server (ready: false) clears busy once POST finishes
      assistantMod.applyAssistantState({
        items: [],
        busy: false,
        ready: false,
        voice: false,
        reminders: [],
        settings: { confirm: "never" },
      });
      await assistantMod.sendToAssistant("ping");
      assert.equal(assistantMod.useAssistant.getState().busy, false);

      // D. Failed POST rolls back busy to false
      assistantMod.applyAssistantState({
        items: [],
        busy: false,
        ready: true,
        voice: false,
        model: "m",
        reminders: [],
        settings: { confirm: "never" },
      });
      shouldFailPost = true;
      await assert.rejects(() => assistantMod.sendToAssistant("fail-msg"));
      assert.equal(assistantMod.useAssistant.getState().busy, false);
      shouldFailPost = false;

      // E. 20-turn rapid stress: zero flicker & zero stuck busy
      for (let turn = 0; turn < 20; turn += 1) {
        const trace: boolean[] = [assistantMod.useAssistant.getState().busy];
        const unsub = assistantMod.useAssistant.subscribe((s) => {
          if (trace[trace.length - 1] !== s.busy) trace.push(s.busy);
        });
        const p = assistantMod.sendToAssistant(`turn-${turn}`);
        assistantMod.onAssistantFrame({
          type: "assistant_item",
          item: { id: `srv-u-turn-${turn}`, role: "user", text: `turn-${turn}`, ts: 10_000 + turn * 10 },
        } as ServerFrame);
        await p;
        assistantMod.onAssistantFrame({ type: "assistant_busy", busy: true, label: "处理中" } as ServerFrame);
        assistantMod.onAssistantFrame({
          type: "assistant_item",
          item: { id: `srv-a-turn-${turn}`, role: "assistant", text: `reply-${turn}`, ts: 10_005 + turn * 10 },
        } as ServerFrame);
        assistantMod.onAssistantFrame({ type: "assistant_busy", busy: false } as ServerFrame);
        unsub();
        assert.deepEqual(trace, [false, true, false], `turn ${turn} must have zero busy flicker`);
      }
    } finally {
      globalThis.fetch = origFetch;
      assistantMod.resetAssistantThreadFences("reset-clear");
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Pure Centered Header, Minimal Picker & Cobalt/Emerald Agent Status Clarity
// ---------------------------------------------------------------------------

describe("0329-4: Pure centered top avatar, minimal picker chrome & cobalt/emerald status clarity", () => {
  test("AssistantHeaderCompanion renders ONLY centered living avatar (size 46, pauseWhenIdle={false}) with zero right-side text column", () => {
    const indexSrc = stripComments(readMobileText("src/app/(tabs)/index.tsx"));
    const headerStart = indexSrc.indexOf("const AssistantHeaderCompanion = memo(");
    const headerEnd = indexSrc.indexOf("const AssistantChatBody = memo(");
    assert.ok(headerStart > 0 && headerEnd > headerStart);
    const headerBody = indexSrc.slice(headerStart, headerEnd);

    assert.match(headerBody, /<MobileLivingCompanion[\s\S]*pauseWhenIdle=\{false\}[\s\S]*size=\{46\}/);
    assert.equal(headerBody.includes("<Text"), false, "AssistantHeaderCompanion must NOT render right-side title/mood/status text beside the centered avatar");
    assert.equal(headerBody.includes("chevron-down"), false, "AssistantHeaderCompanion must NOT render chevron-down beside the centered avatar");
    assert.match(indexSrc, /!online\s*\?\s*\(/, "Offline status must render as an unobtrusive inline notice below the header");
  });

  test("MobileLivingCompanion wires iOS PocketAnimatedImageView, native living halo, and strips verbose subtitle from CompanionPickerSheet", () => {
    const compSrc = stripComments(readMobileText("src/components/MobileLivingCompanion.tsx"));
    assert.match(compSrc, /import\s*\{\s*PocketAnimatedImageView\s*\}\s*from\s*"\.\.\/\.\.\/modules\/pocket-native"/);
    assert.match(compSrc, /Platform\.OS === "ios"/);
    assert.match(compSrc, /Image\.resolveAssetSource/);
    assert.match(compSrc, /<NativeAnimatedView[\s\S]*paused=\{!playMotion\}/);
    assert.match(compSrc, /resolveMobileCompanionPosterPath/);
    assert.match(compSrc, /resolveMobileCompanionMotionPath/);
    for (const clipKey of [
      "motion/xiaoyang-night/idle.webp",
      "motion/xiaoyang-night/thinking.webp",
      "motion/xiaoyang-night/happy.webp",
      "motion/xiaoyang-pocket/idle.webp",
      "motion/xiaoyang-pocket/thinking.webp",
      "motion/xiaoyang-pocket/happy.webp",
    ]) {
      assert.equal(compSrc.includes(clipKey), true, `MobileLivingCompanion.tsx must statically bundle ${clipKey}`);
    }

    const pickerBody = compSrc.slice(compSrc.indexOf("export function CompanionPickerSheet"));
    assert.equal(/sub=/.test(pickerBody), false, "CompanionPickerSheet must NOT render verbose sub= subtitle");
    assert.match(pickerBody, /placeholder=\{DEFAULT_ASSISTANT_NAME\}/, "Nickname input must use minimal placeholder `小羊`");
  });

  test("StatusPill, AgentRow, and AgentsHubV3 render unmistakable cobalt 运行中 and emerald checkmark 已完成 without green left stripes", () => {
    const uiSrc = stripComments(readMobileText("src/components/ui.tsx"));
    const agentsSrc = stripComments(readMobileText("src/components/agents.tsx"));
    const v3Src = stripComments(readMobileText("src/components/AgentsHubV3.tsx"));

    const pillBody = uiSrc.slice(uiSrc.indexOf("export function StatusPill"), uiSrc.indexOf("export function HarnessAvatar"));
    assert.match(uiSrc, /#2563EB/i, "Light working accent must match cobalt #2563EB");
    assert.match(uiSrc, /#60A5FA/i, "Dark working accent must match cobalt #60A5FA");
    assert.match(uiSrc, /#16A34A/i, "Light done checkmark circle must use emerald #16A34A");
    assert.match(uiSrc, /#34D399/i, "Dark done checkmark circle must use emerald #34D399");
    assert.match(pillBody, /name="check"[\s\S]{0,40}color="#FFFFFF"/, "Done badge must show crisp bold white checkmark");
    assert.equal(pillBody.includes("withRepeat"), false, "StatusPill must keep zero per-row infinite Reanimated loops");

    assert.match(agentsSrc, /"运行中"/);
    assert.match(v3Src, /#2563EB/i);
    assert.match(v3Src, /#16A34A/i);
    assert.match(v3Src, /name="check"[\s\S]{0,40}color="#FFFFFF"/);
  });

  test("IMG_0339 parity: Assistant replies are borderless ChatUI prose with collapsible steps ABOVE body, clean accent links, copy footer, neutral user pill & borderless MobileAssistantThinkingOrb", () => {
    // Pure helper checks
    assert.equal(companionMod.ASSISTANT_THINKING_ELAPSED_SHOW_AFTER_SEC, 3);
    assert.equal(companionMod.normalizeMobileThinkingLabel(null), "正在思考");
    assert.equal(companionMod.normalizeMobileThinkingLabel("在想"), "正在思考");
    assert.equal(companionMod.normalizeMobileThinkingLabel("正在想…"), "正在思考");
    assert.equal(companionMod.normalizeMobileThinkingLabel("在查 2 项…"), "在查 2 项");
    assert.equal(companionMod.formatMobileExecStepsSummary(["搜索了「推特新闻」"]), "已执行 1 步 · 搜索了「推特新闻」");
    assert.equal(
      companionMod.formatMobileExecStepsSummary(["读取日程", "整理待办"]),
      "已执行 2 步 · 整理待办",
    );

    const indexSrc = stripComments(readMobileText("src/app/(tabs)/index.tsx"));

    // 1. Borderless MobileAssistantThinkingOrb (ZERO TypingDots, ZERO grey bordered box, locked thinking mood, 3s elapsed timer)
    const thinkStart = indexSrc.indexOf("const MobileAssistantThinkingOrb = memo(");
    const thinkEnd = indexSrc.indexOf("const AssistantExecChain = memo(");
    assert.ok(thinkStart > 0 && thinkEnd > thinkStart);
    const thinkBody = indexSrc.slice(thinkStart, thinkEnd);
    assert.equal(indexSrc.includes("TypingDots"), false, "Assistant screen must remove <TypingDots /> completely");
    assert.equal(thinkBody.includes("borderColor: p.divider"), false, "MobileAssistantThinkingOrb must have ZERO boxy capsule border");
    assert.match(thinkBody, /<MobileLivingCompanion\s+mood="thinking"\s+busy\s+pauseWhenIdle=\{false\}\s+size=\{32\}\s*\/>/);
    assert.match(thinkBody, /ASSISTANT_THINKING_ELAPSED_SHOW_AFTER_SEC/);
    assert.match(thinkBody, /elapsedSec >= ASSISTANT_THINKING_ELAPSED_SHOW_AFTER_SEC/);

    // 2. Collapsible AssistantExecChain accordion rendered ABOVE body prose (never bare grey text dumped underneath)
    const bubbleStart = indexSrc.indexOf("const Bubble = memo(");
    const bubbleEnd = indexSrc.indexOf("function Meta(");
    assert.ok(bubbleStart > 0 && bubbleEnd > bubbleStart);
    const bubbleBody = indexSrc.slice(bubbleStart, bubbleEnd);

    const stepsIdx = bubbleBody.indexOf("<AssistantExecChain");
    const mdIdx = bubbleBody.indexOf("<Md style={styles}>");
    assert.ok(stepsIdx > 0 && mdIdx > stepsIdx, "AssistantExecChain steps accordion must render ABOVE <Md> reply body");
    assert.equal(bubbleBody.includes("item.steps.join"), false, "Must NOT dump raw joined steps text underneath assistant bubble");

    // 3. Borderless ChatUI editorial prose for normal replies (error box ONLY when item.error), non-underlined accent links, copy button
    assert.match(bubbleBody, /textDecorationLine:\s*"none"/, "Assistant markdown links must strip raw default underline");
    assert.match(bubbleBody, /color:\s*p\.accentText/, "Assistant markdown links must use p.accentText");
    assert.equal(bubbleBody.includes("p.bubble"), false, "User messages must use soft neutral surface2 pill, ZERO pale-blue p.bubble box");
    assert.equal(bubbleBody.includes("p.accentBorder"), false, "User messages must NOT use pale-blue p.accentBorder");
    assert.match(bubbleBody, /item\.error\s*\?/);
    assert.match(bubbleBody, /alignSelf:\s*"stretch",\s*paddingHorizontal:\s*2,\s*paddingVertical:\s*space\.xxs/);
    assert.match(bubbleBody, /Clipboard\.setStringAsync/);
    assert.match(bubbleBody, /copied\s*\?\s*"已复制"\s*:\s*"复制"/);
  });
});
