/**
 * Permanent P0 regression suite for Mobile Personal Assistant multimodal image attachments:
 * 1. `assistantAttachments.ts` pure helpers: count/size/total caps, magic-byte MIME alignment,
 *    filename traversal sanitization, warm snapshot `previewUrl` stripping, lightbox gallery mapping,
 *    and authenticated Bearer fetch with SVG rejection & LRU caching.
 * 2. `assistant.ts` `sendToAssistant`: pure-image send (empty text + 2 images), optimistic bubble
 *    carrying `attachments`, canonical reconciliation by `attachmentCount` (zero duplicates), error
 *    rollback, and demo mock mode multimodal reply.
 * 3. `(tabs)/index.tsx` source wiring: image picker button, staged thumbnail strip, bubble
 *    `MobileAssistantBubbleImages` + `MobileLightboxModal`, pure-image send enablement, AND
 *    zero regression to protected composer focus / viewport-anchor contracts.
 */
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

const HOOK_KEY = "__hpMobileAssistantMultimodalShims__";
const WARM_WRITES_KEY = "__hpMobileAssistantMultimodalWarmWrites__";

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const VALID_JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

function toB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

async function ensureShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;
  g[WARM_WRITES_KEY] = new Map<string, string>();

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
      `export default {
        async getItem(k) { return globalThis.${WARM_WRITES_KEY}.get(k) ?? null; },
        async setItem(k, v) { globalThis.${WARM_WRITES_KEY}.set(k, v); },
        async removeItem(k) { globalThis.${WARM_WRITES_KEY}.delete(k); },
      };`,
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
    ["expo-constants", `export default { expoConfig: { version: "0.3.46-beta.2" }, nativeAppVersion: "0.3.46-beta.2" };`],
    [
      "expo-secure-store",
      `export async function getItemAsync() { return "mobile-multimodal-token"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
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
        return { url: "virtual-mm:pocket-native", shortCircuit: true };
      }
      if (virtualModules.has(specifier)) {
        return { url: `virtual-mm:${specifier}`, shortCircuit: true };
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
      if (url === "virtual-mm:pocket-native") {
        return { format: "module", source: "export const PocketNative = null; export default null;", shortCircuit: true };
      }
      if (url.startsWith("virtual-mm:")) {
        const modName = url.slice("virtual-mm:".length);
        return { format: "module", source: virtualModules.get(modName) ?? "export default {};", shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

describe("P0 Mobile Personal Assistant Multimodal Attachments", () => {
  test("assistantAttachments enforces count/byte limits, aligns magic-byte MIME, sanitizes filenames, and authenticates downloads", async () => {
    await ensureShims();
    const mod = await import("../src/lib/assistantAttachments.ts");

    const pngB64 = toB64(VALID_PNG_BYTES);
    const jpegB64 = toB64(VALID_JPEG_BYTES);
    assert.equal(mod.sniffMobileRasterMimeFromBase64(pngB64), "image/png");
    assert.equal(mod.sniffMobileRasterMimeFromBase64(jpegB64), "image/jpeg");

    // Count limit
    const many = Array.from({ length: mod.MOBILE_ASSISTANT_MAX_IMAGES + 2 }, (_, i) => ({
      id: `p-${i}`,
      name: `pic-${i}.jpg`,
      mime: "image/jpeg" as const,
      data: jpegB64,
      bytes: VALID_JPEG_BYTES.length,
      width: 2,
      height: 2,
    }));
    const added = mod.addAssistantPictures([], many);
    assert.equal(added.list.length, mod.MOBILE_ASSISTANT_MAX_IMAGES);
    assert.ok(added.note?.includes(String(mod.MOBILE_ASSISTANT_MAX_IMAGES)));

    // Single oversized image rejected
    const oversized = mod.addAssistantPictures([], [
      {
        id: "huge",
        name: "huge.jpg",
        mime: "image/jpeg" as const,
        data: jpegB64,
        bytes: mod.MOBILE_ASSISTANT_MAX_IMAGE_BYTES + 1,
        width: 2000,
        height: 2000,
      },
    ]);
    assert.equal(oversized.list.length, 0);
    assert.ok(oversized.note);

    // Magic-byte MIME alignment + path traversal sanitization + SVG rejection + P2-4 width/height forwarding
    const sub = mod.buildMobileAssistantImageSubmission([
      { id: "m1", name: "../../etc/passwd.png", mime: "image/png", data: jpegB64, bytes: VALID_JPEG_BYTES.length, width: 1200, height: 800 },
      { id: "m2", name: "evil.svg", mime: "image/svg+xml", data: toB64(new TextEncoder().encode("<svg/>")), bytes: 6, width: 100, height: 100 },
      { id: "m3", name: "clean.png", mime: "image/png", data: pngB64, bytes: VALID_PNG_BYTES.length, width: 640, height: 480 },
    ]);
    assert.equal(sub.images.length, 2, "SVG skipped; misnamed JPEG + valid PNG kept");
    assert.equal(sub.images[0]!.mime, "image/jpeg");
    assert.equal(sub.images[0]!.name, "passwd.jpg");
    assert.equal(sub.images[0]!.width, 1200);
    assert.equal(sub.images[0]!.height, 800);
    assert.equal(sub.images[1]!.mime, "image/png");
    assert.equal(sub.images[1]!.name, "clean.png");
    assert.equal(sub.images[1]!.width, 640);
    assert.equal(sub.images[1]!.height, 480);
    assert.equal(sub.previewAttachments[0]!.width, 1200);
    assert.equal(sub.previewAttachments[0]!.height, 800);
    assert.equal(sub.previewAttachments[1]!.width, 640);
    assert.equal(sub.previewAttachments[1]!.height, 480);
    assert.ok(sub.previewAttachments[0]!.previewUrl?.startsWith("data:image/jpeg;base64,"));

    // Warm snapshot strips previewUrl
    const stripped = mod.stripWarmAttachmentPreviewUrls(sub.previewAttachments)!;
    assert.equal(stripped.length, 2);
    assert.equal("previewUrl" in stripped[0]!, false);

    // Lightbox mapping
    const lbItems = mod.toMobileAssistantLightboxItems(
      [{ id: "att_1", kind: "image", name: "photo.png", mime: "image/png", size: 67, url: "/v1/assistant/attachments/att_1" }],
      { att_1: `data:image/png;base64,${pngB64}` },
    );
    assert.equal(lbItems.length, 1);
    assert.equal(lbItems[0]!.uri, `data:image/png;base64,${pngB64}`);

    // Authenticated fetch with Bearer header, cache hit, and SVG rejection
    mod.clearMobileAssistantAttachmentCache();
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    let seenAuth = "";
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls += 1;
        seenAuth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? "";
        if (String(input).includes("att_svg")) {
          return new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } });
        }
        return new Response(VALID_PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
      }) as typeof fetch;

      const att = {
        id: "att_good",
        kind: "image" as const,
        name: "good.png",
        mime: "image/png",
        size: VALID_PNG_BYTES.length,
        url: "/v1/assistant/attachments/att_good",
      };
      const uri1 = await mod.loadMobileAssistantAttachmentUri(att, "https://pocket.example.com", "mobile-token-123");
      const uri2 = await mod.loadMobileAssistantAttachmentUri(att, "https://pocket.example.com", "mobile-token-123");
      assert.equal(uri1, `data:image/png;base64,${pngB64}`);
      assert.equal(uri2, uri1);
      assert.equal(fetchCalls, 1, "second read must hit bounded LRU cache");
      assert.equal(seenAuth, "Bearer mobile-token-123");

      const svgRes = await mod.loadMobileAssistantAttachmentUri(
        { id: "att_svg", kind: "image", name: "x.svg", mime: "image/svg+xml", size: 6, url: "/v1/assistant/attachments/att_svg" },
        "https://pocket.example.com",
        "mobile-token-123",
      );
      assert.equal(svgRes, null, "SVG attachment response must be rejected");

      // P1-3: Cross-origin URLs MUST be blocked before fetch (0 Bearer token leaks!)
      const callsBeforeCrossOrigin = fetchCalls;
      assert.equal(
        mod.resolveSafeMobileAttachmentUrl("https://evil.example.net/v1/assistant/attachments/att_x", "https://pocket.example.com"),
        null,
      );
      assert.equal(
        mod.resolveSafeMobileAttachmentUrl("//evil.example.net/v1/assistant/attachments/att_x", "https://pocket.example.com"),
        null,
      );
      assert.equal(
        mod.resolveSafeMobileAttachmentUrl("/v1/assistant/attachments/att_ok", "https://pocket.example.com/relay"),
        "https://pocket.example.com/relay/v1/assistant/attachments/att_ok",
      );
      const crossOriginRes = await mod.loadMobileAssistantAttachmentUri(
        { id: "att_x", kind: "image", name: "x.png", mime: "image/png", size: 67, url: "https://evil.example.net/v1/assistant/attachments/att_x" },
        "https://pocket.example.com",
        "secret-mobile-token",
      );
      assert.equal(crossOriginRes, null);
      assert.equal(fetchCalls, callsBeforeCrossOrigin, "Cross-origin attachment URL must NEVER invoke fetch");

      // P1-5: Native FileReader.readAsDataURL(res.blob()) is preferred when available (avoids arrayBuffer JS re-encode)
      const g = globalThis as unknown as { FileReader?: unknown };
      const origFileReader = g.FileReader;
      let fileReaderCalls = 0;
      let arrayBufferCalls = 0;
      try {
        class MockFileReader {
          result: string | null = null;
          onloadend: (() => void) | null = null;
          onerror: (() => void) | null = null;
          readAsDataURL(_blob: Blob): void {
            fileReaderCalls += 1;
            this.result = `data:application/octet-stream;base64,${pngB64}`;
            queueMicrotask(() => this.onloadend?.());
          }
        }
        g.FileReader = MockFileReader;
        globalThis.fetch = (async () => ({
          ok: true,
          headers: new Headers({ "content-type": "image/png" }),
          blob: async () => new Blob([VALID_PNG_BYTES], { type: "image/png" }),
          arrayBuffer: async () => {
            arrayBufferCalls += 1;
            return VALID_PNG_BYTES.buffer;
          },
        })) as unknown as typeof fetch;

        const frUri = await mod.loadMobileAssistantAttachmentUri(
          { id: "att_fr", kind: "image", name: "fr.png", mime: "image/png", size: VALID_PNG_BYTES.length, url: "/v1/assistant/attachments/att_fr" },
          "https://pocket.example.com",
          "mobile-token-123",
        );
        assert.equal(frUri, `data:image/png;base64,${pngB64}`);
        assert.equal(fileReaderCalls, 1, "RN FileReader.readAsDataURL must be used when available");
        assert.equal(arrayBufferCalls, 0, "arrayBuffer fallback must NOT run when FileReader succeeds");
      } finally {
        g.FileReader = origFileReader;
      }

      // P1-5: Strict 24 MiB byte-bounded LRU evicts older heavy entries so mobile JS heap stays bounded
      mod.clearMobileAssistantAttachmentCache();
      const heavyChunk = new Uint8Array(6 * 1024 * 1024); // ~8 MiB base64 each -> 4 entries = ~32 MiB > 24 MiB cap
      heavyChunk.set(VALID_PNG_BYTES, 0);
      globalThis.fetch = (async () =>
        new Response(heavyChunk, { status: 200, headers: { "content-type": "image/png" } })) as typeof fetch;
      for (let i = 0; i < 4; i += 1) {
        const loaded = await mod.loadMobileAssistantAttachmentUri(
          {
            id: `att_heavy_${i}`,
            kind: "image",
            name: `heavy-${i}.png`,
            mime: "image/png",
            size: heavyChunk.length,
            url: `/v1/assistant/attachments/att_heavy_${i}`,
          },
          "https://pocket.example.com",
          "mobile-token-123",
        );
        assert.ok(loaded?.startsWith("data:image/png;base64,"));
      }
      const stats = mod.getMobileAssistantAttachmentCacheStats();
      assert.ok(
        stats.bytes <= mod.MOBILE_ASSISTANT_ATTACHMENT_CACHE_MAX_BYTES,
        `Cache bytes (${stats.bytes}) must stay <= 24 MiB ceiling (${mod.MOBILE_ASSISTANT_ATTACHMENT_CACHE_MAX_BYTES})`,
      );
      assert.ok(stats.count <= 3, `Oldest heavy entry must be evicted under 24 MiB budget, got count=${stats.count}`);
      assert.equal(
        mod.getCachedMobileAssistantAttachmentUri(
          { id: "att_heavy_0", kind: "image", name: "heavy-0.png", mime: "image/png", size: heavyChunk.length, url: "/v1/assistant/attachments/att_heavy_0" },
          "https://pocket.example.com",
        ),
        null,
        "Oldest heavy image must be evicted from LRU cache",
      );
    } finally {
      mod.clearMobileAssistantAttachmentCache();
      globalThis.fetch = origFetch;
    }
  });

  test("sendToAssistant supports pure-image send, reconciles by attachmentCount without duplicates, and preserves mock mode parity", async () => {
    await ensureShims();
    const { useSettings } = await import("../src/lib/store.ts");
    const assistantMod = await import("../src/lib/assistant.ts");

    const pngB64 = toB64(VALID_PNG_BYTES);
    const postedBodies: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;

    try {
      useSettings.setState({ server: "https://pocket.example.com", deviceId: "mobile-dev-1" });
      assistantMod.useAssistant.setState({ items: [], busy: false, busyLabel: null, ready: true, loaded: true, error: null });

      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedBodies.push(body);
        const imgs = Array.isArray(body.images) ? (body.images as Array<{ name: string; mime: string }>) : [];
        const serverItem: AssistantItem = {
          id: `u-srv-${postedBodies.length}`,
          ts: Date.now(),
          role: "user",
          text: String(body.text ?? ""),
          via: "text",
          attachments: imgs.map((img, i) => ({
            id: `att_${"a".repeat(31)}${i}`,
            kind: "image",
            name: img.name,
            mime: img.mime,
            size: VALID_PNG_BYTES.length,
            url: `/v1/assistant/attachments/att_${"a".repeat(31)}${i}`,
          })),
        };
        return new Response(JSON.stringify({ item: serverItem }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      await assistantMod.sendToAssistant("", {
        images: [
          { name: "s1.png", mime: "image/png", data: pngB64 },
          { name: "s2.png", mime: "image/png", data: pngB64 },
        ],
      });

      assert.equal(postedBodies.length, 1);
      assert.equal(postedBodies[0]!.text, "");
      assert.equal((postedBodies[0]!.images as unknown[]).length, 2);

      const items = assistantMod.useAssistant.getState().items;
      assert.equal(items.length, 1, "optimistic bubble must reconcile cleanly into 1 canonical user item");
      assert.equal(items[0]!.id, "u-srv-1");
      assert.equal(items[0]!.attachments?.length, 2);

      // Demo mock mode also attaches images cleanly
      useSettings.setState({ server: "mock://demo", deviceId: "mock-mobile" });
      assistantMod.useAssistant.setState({ items: [], busy: false, busyLabel: null, ready: true, loaded: true, error: null });
      await assistantMod.sendToAssistant("看看演示图", {
        images: [{ name: "demo.png", mime: "image/png", data: pngB64 }],
      });
      const mockState = (await import("../src/lib/mock.ts")).mockAssistant.state();
      const mockUser = [...mockState.items].reverse().find((it) => it.role === "user");
      assert.equal(mockUser?.text, "看看演示图");
      assert.equal(mockUser?.attachments?.length, 1);

      // P1-5: resetAssistantThreadFences clears cached mobile attachment URIs
      const attMod = await import("../src/lib/assistantAttachments.ts");
      globalThis.fetch = (async () =>
        new Response(VALID_PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } })) as typeof fetch;
      await attMod.loadMobileAssistantAttachmentUri(
        { id: "att_reset_check", kind: "image", name: "r.png", mime: "image/png", size: VALID_PNG_BYTES.length, url: "/v1/assistant/attachments/att_reset_check" },
        "https://pocket.example.com",
        "tok",
      );
      assert.ok(attMod.getMobileAssistantAttachmentCacheStats().count >= 1);
      assistantMod.resetAssistantThreadFences("server-switch");
      assert.deepEqual(attMod.getMobileAssistantAttachmentCacheStats(), { count: 0, bytes: 0 });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("(tabs)/index.tsx wires mobile assistant image picker, thumbnail strip, failure/retry state (no resolvedMap loop), & MobileLightboxModal error/loading state", async () => {
    const fsSpec = "node:fs";
    const pathSpec = "node:path";
    const urlSpec = "node:url";
    const fs = (await import(fsSpec)) as { readFileSync: (p: string, enc: "utf8") => string };
    const path = (await import(pathSpec)) as { dirname: (p: string) => string; join: (...s: string[]) => string; resolve: (...s: string[]) => string };
    const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: string | URL) => string };
    const indexPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/app/(tabs)/index.tsx");
    const src = fs.readFileSync(indexPath, "utf8");

    assert.match(src, /import \{ MobileLightboxModal/);
    assert.match(src, /MobileAssistantBubbleImages/);
    assert.match(src, /buildMobileAssistantImageSubmission/);
    assert.match(src, /icon="image"/);
    assert.match(src, /!value\.trim\(\) && pictures\.length === 0/);
    assert.equal(src.includes("仅本地预览/文件名参考"), false);
    assert.equal(src.includes("未上传图片像素"), false);

    // P1-4: MobileAssistantBubbleImages must track failedIds + retryNonce without depending on resolvedMap in fetch useEffect
    const bubbleImagesStart = src.indexOf("const MobileAssistantBubbleImages = memo(");
    const bubbleImagesEnd = src.indexOf("const Bubble = memo(", bubbleImagesStart);
    assert.ok(bubbleImagesStart > 0 && bubbleImagesEnd > bubbleImagesStart);
    const bubbleImagesSrc = src.slice(bubbleImagesStart, bubbleImagesEnd);
    assert.match(bubbleImagesSrc, /const \[failedIds, setFailedIds\]/);
    assert.match(bubbleImagesSrc, /const \[retryNonce, setRetryNonce\]/);
    assert.match(bubbleImagesSrc, /\}, \[imageAtts, retryNonce, server\]\);/);
    assert.equal(bubbleImagesSrc.includes("[imageAtts, resolvedMap, server]"), false, "resolvedMap MUST NOT be in fetch useEffect deps");
    assert.match(bubbleImagesSrc, /image-broken-variant/);
    assert.match(bubbleImagesSrc, /点击重试/);
    assert.match(bubbleImagesSrc, /onError=\{\(\) => \{/);
    assert.match(bubbleImagesSrc, /loadingItem=\{/);
    assert.match(bubbleImagesSrc, /errorText=\{/);
  });
});
