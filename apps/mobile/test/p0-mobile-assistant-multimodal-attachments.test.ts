/**
 * Permanent P0 regression suite for Mobile Personal Assistant multimodal image attachments:
 * 1. `assistantAttachments.ts` pure helpers: count/size/total caps, magic-byte MIME alignment,
 *    filename traversal sanitization, warm snapshot `previewUrl` stripping, lightbox gallery mapping,
 *    and authenticated Bearer fetch with SVG rejection & LRU caching.
 * 2. `assistant.ts` `sendToAssistant`: pure-image send (empty text + 2 images), optimistic bubble
 *    carrying `attachments`, canonical reconciliation by `attachmentCount` (zero duplicates), error
 *    rollback, and demo mock mode multimodal reply.
 * 3. Compiles and genuinely renders the REAL `<AssistantScreen />` (`apps/mobile/src/app/(tabs)/index.tsx`)
 *    React element tree + real `useEffect` lifecycle (ZERO `readFileSync`, ZERO `.tsx` source regex,
 *    ZERO `fsSpec` obfuscation!): verifies `icon="image"` picker button, staged thumbnail strip,
 *    pure-image send enablement, `<MobileAssistantBubbleImages />` failure/retry state (strictly 1 fetch
 *    on error — zero `resolvedMap` infinite loop — plus 1-tap `点击重试` recovery & `onError` fallback),
 *    and `<MobileLightboxModal />` `loadingItem` / `errorText` wiring.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantItem } from "@herdr-pocket/protocol";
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

const HOST_KEY = "__hpMobileAssistantMultimodalHost__";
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

const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[WARM_WRITES_KEY] = new Map<string, string>();

installMobileTsxHooks({
  namespace: "hp-mm-att",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-mm-att:pocket-native", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null; export const PocketAnimatedImageView = null;",
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.${WARM_WRITES_KEY}.get(k) ?? null; },
        async setItem(k, v) { globalThis.${WARM_WRITES_KEY}.set(k, v); },
        async removeItem(k) { globalThis.${WARM_WRITES_KEY}.delete(k); },
      };
    `,
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const RefreshControl = makeHost("RefreshControl");
      export const TextInput = makeHost("TextInput");
      export const Image = makeHost("Image");
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export function FlatList(props) {
        const header = typeof props.ListHeaderComponent === "function" ? props.ListHeaderComponent() : props.ListHeaderComponent;
        const rows = Array.isArray(props.data) && typeof props.renderItem === "function"
          ? props.data.map((item, index) => props.renderItem({ item, index, separators: {} }))
          : [];
        return createElement("FlatList", props, [header, ...rows]);
      }
      export const Animated = {
        View: makeHost("AnimatedView"),
        Text: makeHost("AnimatedText"),
        Value: class { constructor(v) { this._v = v; } interpolate() { return 0; } setValue(v) { this._v = v; } },
        timing: () => ({ start(cb) { cb?.({ finished: true }); }, stop() {} }),
        loop: () => ({ start() {}, stop() {} }),
        sequence: () => ({ start() {}, stop() {} }),
        parallel: () => ({ start() {}, stop() {} }),
        spring: () => ({ start() {}, stop() {} }),
      };
      export const Easing = { inOut: (x) => x, ease: (t) => t, linear: (t) => t, bezier: () => (t) => t };
      export const Keyboard = { dismiss() {}, addListener() { return { remove() {} }; } };
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844, scale: 3, fontScale: 1 }; }
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "react-native-safe-area-context": `
      export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "expo-clipboard": `export async function setStringAsync() {} export async function getStringAsync() { return ""; }`,
    "expo-haptics": `export async function selectionAsync() {} export async function impactAsync() {}`,
    "expo-linking": `export function openURL() { return Promise.resolve(true); } export function addEventListener() { return { remove() {} }; } export async function getInitialURL() { return null; }`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.2" }, nativeAppVersion: "0.3.46-beta.2" };`,
    "expo-secure-store": `export async function getItemAsync() { return "mobile-multimodal-token"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    "expo-router": `
      export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } };
      export function useFocusEffect() {}
      export function useIsFocused() { return true; }
      export function useLocalSearchParams() { return {}; }
    `,
    "react-native-reanimated": `
      import { createElement } from "react";
      export const FadeIn = { duration: () => ({}) };
      export const Easing = { bezier: () => (t) => t };
      export default { View: (props) => createElement("ReanimatedView", props, props?.children) };
    `,
    "../../components/ui": `
      import { createElement } from "react";
      export function Card(props) { return createElement("Card", props, props?.children); }
      export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); }
      export function IconTile(props) { return createElement("IconTile", props); }
      export function PageBackground(props) { return createElement("PageBackground", props, props?.children); }
      export function PocketToast(props) { return props?.visible ? createElement("PocketToast", props, props?.message) : null; }
      export function SendPill(props) { return createElement("SendPill", props); }
    `,
    "../../components/MobileLightboxModal": `
      import { createElement } from "react";
      export function MobileLightboxModal(props) { return createElement("MobileLightboxModal", props); }
    `,
    "../../components/icons": `
      import { createElement } from "react";
      export function CuteIcon(props) { return createElement("CuteIcon", props); }
    `,
    "../../components/MobileLivingCompanion": `
      import { createElement } from "react";
      export function CompanionPickerSheet() { return null; }
      export function MobileLivingCompanion(props) { return createElement("MobileLivingCompanion", props); }
    `,
    "../../components/MobileCalendarTab": `
      import { createElement } from "react";
      export function MobileCalendarTab(props) { return createElement("MobileCalendarTab", props); }
    `,
    "../../components/MobileTeaHouseView": `
      import { createElement } from "react";
      export function MobileTeaHouseView(props) { return createElement("MobileTeaHouseView", props); }
    `,
    "../../components/agents": `export function openAgent() {}`,
    "../../components/chat": `export function mdStyles() { return {}; }`,
    "../../components/md": `
      import { createElement } from "react";
      export function Md(props) { return createElement("Md", props, props?.children); }
    `,
    "../../components/MobileTextSelectModal": `export function MobileTextSelectModal() { return null; }`,
    "../../components/CallScreen": `export function CallBar() { return null; } export function CallScreen() { return null; }`,
    "../../components/notice": `
      import { createElement } from "react";
      export function AgentLink(props) { return createElement("AgentLink", props); }
      export function MobileInlineExtras(props) { return createElement("MobileInlineExtras", props); }
      export function NoticeBubble(props) { return createElement("NoticeBubble", props); }
      export function NoticeIcon(props) { return createElement("NoticeIcon", props); }
      export function noticeLook() { return { bg: "#fff", border: "#eee", fg: "#111" }; }
    `,
    "../../components/reminders": `export function RemindersSheet() { return null; }`,
    "../../components/PocketKeyboardAvoidingView": `
      import { createElement } from "react";
      export function PocketKeyboardAvoidingView(props) { return createElement("PocketKeyboardAvoidingView", props, props?.children); }
    `,
    "../../components/pocket": `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
    `,
    "../../lib/voice": `
      export function dismissCallMessage() {}
      export async function startCall() {}
      export function useVoice(sel) {
        const s = { phase: "idle", error: null, message: null, transcript: "", reply: "" };
        return sel ? sel(s) : s;
      }
    `,
    "../../lib/teaHouse": `
      export function useTeaHouse(sel) {
        const s = { totalUnread: 0, enabled: false };
        return sel ? sel(s) : s;
      }
    `,
    "../../lib/relay": `export async function pingNow() {}`,
    "../../lib/attach": `export function canPickImages() { return true; } export async function pickImages() { return []; }`,
    "../../lib/useKeyboardState": `
      export function bumpKeyboardShowSeq() {}
      export function useKeyboardState() { return { visible: false, height: 0, showSeq: 0 }; }
    `,
    "../../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
  },
});

const mod = await import("../src/lib/assistantAttachments.ts");
const { useSettings } = await import("../src/lib/store.ts");
const assistantMod = await import("../src/lib/assistant.ts");
const { default: AssistantScreen } = await import("../src/app/(tabs)/index.tsx");

async function settleMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("P0 Mobile Personal Assistant Multimodal Attachments", () => {
  test("assistantAttachments enforces count/byte limits, aligns magic-byte MIME, sanitizes filenames, and authenticates downloads", async () => {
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

      // P1-5: Native FileReader.readAsDataURL(res.blob()) is preferred when available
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
      const heavyChunk = new Uint8Array(6 * 1024 * 1024);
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
      globalThis.fetch = (async () =>
        new Response(VALID_PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } })) as typeof fetch;
      await mod.loadMobileAssistantAttachmentUri(
        { id: "att_reset_check", kind: "image", name: "r.png", mime: "image/png", size: VALID_PNG_BYTES.length, url: "/v1/assistant/attachments/att_reset_check" },
        "https://pocket.example.com",
        "tok",
      );
      assert.ok(mod.getMobileAssistantAttachmentCacheStats().count >= 1);
      assistantMod.resetAssistantThreadFences("server-switch");
      assert.deepEqual(mod.getMobileAssistantAttachmentCacheStats(), { count: 0, bytes: 0 });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("real rendered <AssistantScreen /> mounts image picker, staged pure-image composer strip, bounded fetch failure/retry (0 resolvedMap loop), and MobileLightboxModal props", async () => {
    const pngB64 = toB64(VALID_PNG_BYTES);
    const origFetch = globalThis.fetch;
    let shouldFail = true;
    let attachmentFetchCount = 0;

    try {
      mod.clearMobileAssistantAttachmentCache();
      host.reset();
      host.setDark(false);

      useSettings.setState({ server: "https://pocket.example.com", deviceId: "mobile-render-mm", textScale: 1 });
      assistantMod.useAssistantDraft.setState({
        draft: "",
        pictures: [
          {
            id: "staged-1",
            name: "staged.jpg",
            mime: "image/jpeg",
            data: toB64(VALID_JPEG_BYTES),
            bytes: VALID_JPEG_BYTES.length,
            width: 1,
            height: 1,
          },
        ],
      });
      assistantMod.useAssistant.setState({
        items: [
          {
            id: "u-render-img-1",
            ts: Date.now(),
            role: "user",
            text: "",
            via: "text",
            attachments: [
              {
                id: "att_render_retry_1",
                kind: "image",
                name: "retry-demo.png",
                mime: "image/png",
                size: VALID_PNG_BYTES.length,
                url: "/v1/assistant/attachments/att_render_retry_1",
              },
            ],
          },
        ],
        reminders: [],
        busy: false,
        busyLabel: null,
        ready: true,
        loaded: true,
        error: null,
        teaHouseEnabled: false,
      });

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const urlStr = String(input);
        if (urlStr.includes("/v1/assistant/attachments/att_render_retry_1")) {
          attachmentFetchCount += 1;
          if (shouldFail) {
            return new Response("upstream error", { status: 500 });
          }
          return new Response(VALID_PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
        }
        return new Response(JSON.stringify({ items: [], busy: false, ready: true, voice: false, reminders: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      // 1. Initial render: composer shows image picker + staged thumbnail strip + enabled pure-image SendPill + 0 degraded copy
      const tree1 = host.render(AssistantScreen);
      const text1 = collectText(tree1);
      assert.equal(text1.includes("仅本地预览/文件名参考"), false);
      assert.equal(text1.includes("未上传图片像素"), false);

      const imagePickerBtn = findNodes(tree1, (n) => n.tag === "IconTile" && n.props.icon === "image")[0];
      assert.ok(imagePickerBtn, "Composer must render icon='image' picker tile");
      const stagedThumb = findNodes(tree1, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "预览要发送的第 1 张图片")[0];
      assert.ok(stagedThumb, "Composer must render staged thumbnail strip for queued images");
      const sendPill = findNodes(tree1, (n) => n.tag === "SendPill")[0];
      assert.ok(sendPill, "Composer must render SendPill when pictures are staged with empty draft");
      assert.equal(sendPill.props.disabled, false, "Pure-image send (empty text + 1 staged image) must keep SendPill enabled");

      // 2. Flush real useEffect -> HTTP 500 failure -> MUST fetch strictly ONCE (zero resolvedMap infinite loop!)
      host.flushEffects();
      await settleMicrotasks();
      assert.equal(attachmentFetchCount, 1, "Failed attachment load must execute strictly 1 fetch");

      const failedTree = host.render(AssistantScreen);
      host.flushEffects();
      await settleMicrotasks();
      assert.equal(attachmentFetchCount, 1, "Re-render after failure must NOT re-trigger fetch loop");

      const brokenIcon = findNodes(failedTree, (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "image-broken-variant")[0];
      assert.ok(brokenIcon, "Failed bubble image must render image-broken-variant fallback icon");
      assert.ok(collectText(failedTree).includes("点击重试"), "Failed bubble image must render 点击重试 label");

      // 3. Tap failed tile to trigger real retryAttachment -> now returns HTTP 200 PNG -> renders <Image /> + MobileLightboxModal props!
      shouldFail = false;
      const retryBtn = findNodes(failedTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "重新加载图片 retry-demo.png")[0];
      assert.ok(retryBtn && typeof retryBtn.props.onPress === "function");
      (retryBtn.props.onPress as () => void)();

      host.render(AssistantScreen);
      host.flushEffects();
      await settleMicrotasks();
      assert.equal(attachmentFetchCount, 2, "Pressing 点击重试 must trigger exactly 1 retry fetch");

      const recoveredTree = host.render(AssistantScreen);
      const bubbleImg = findNodes(
        recoveredTree,
        (n) =>
          n.tag === "Image" &&
          typeof (n.props.source as { uri?: string } | undefined)?.uri === "string" &&
          (n.props.source as { uri: string }).uri === `data:image/png;base64,${pngB64}` &&
          typeof n.props.onError === "function",
      )[0];
      assert.ok(bubbleImg, "Recovered bubble image must render real <Image> with data URI and onError handler");

      // Press thumbnail -> opens real MobileLightboxModal with loadingItem & errorText wired
      const openBtn = findNodes(recoveredTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "查看图片 retry-demo.png")[0];
      assert.ok(openBtn && typeof openBtn.props.onPress === "function");
      (openBtn.props.onPress as () => void)();

      const lightboxTree = host.render(AssistantScreen);
      const bubbleLightbox = findNodes(
        lightboxTree,
        (n) => n.tag === "MobileLightboxModal" && n.props.visible === true && "loadingItem" in n.props && "errorText" in n.props,
      )[0];
      assert.ok(bubbleLightbox, "Tapping bubble image must open MobileLightboxModal with loadingItem & errorText props");
      assert.equal(bubbleLightbox.props.loadingItem, false);
      assert.equal(bubbleLightbox.props.errorText, null);

      // 4. Triggering <Image onError /> transitions cleanly back to image-broken-variant + 点击重试
      (bubbleImg.props.onError as () => void)();
      const afterImgErrTree = host.render(AssistantScreen);
      assert.ok(
        findNodes(afterImgErrTree, (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "image-broken-variant").length >= 1,
        "Image onError must transition tile to image-broken-variant fallback",
      );
      assert.ok(collectText(afterImgErrTree).includes("点击重试"));
    } finally {
      mod.clearMobileAssistantAttachmentCache();
      assistantMod.useAssistantDraft.getState().clearDraft();
      globalThis.fetch = origFetch;
    }
  });
});
