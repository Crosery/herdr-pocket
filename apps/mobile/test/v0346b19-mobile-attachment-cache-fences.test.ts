/**
 * Permanent security, identity-isolation, generation-lock, old-onError, and temporary media
 * ticket regression suite for Mobile Assistant Attachments (`assistantAttachments.ts`, `auth.ts`,
 * `assistant.ts`, `MobileAssistantMediaAttachments.tsx`).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantItemAttachment } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
  nodeHttp,
  type NodeHttpServerLike,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_B19_ATT_HOST__";
const SECURE_KEY = "__HP_B19_ATT_SECURE__";
const host = createInteractiveReactHost();
const secureStoreMap = new Map<string, string>();
const memAsync = new Map<string, string>();

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[SECURE_KEY] = secureStoreMap;
g.__HP_B19_ATT_ASYNC__ = memAsync;

const NS = "hp-b19-mobile-att-fences";

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) return { url: `virtual-${NS}:pocket-native`, shortCircuit: true };
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") return { url: `virtual-${NS}:theme-hook`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null;",
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Image = makeHost("Image");
      export const Pressable = makeHost("Pressable");
      export const Text = makeHost("Text");
      export const Linking = { openURL: async () => true };
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s || {} };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.__HP_B19_ATT_ASYNC__.get(k) ?? null; },
        async setItem(k, v) { globalThis.__HP_B19_ATT_ASYNC__.set(k, v); },
        async removeItem(k) { globalThis.__HP_B19_ATT_ASYNC__.delete(k); },
      };
    `,
    "expo-secure-store": `
      export async function getItemAsync(k) { return globalThis.${SECURE_KEY}.get(k) ?? null; }
      export async function setItemAsync(k, v) { globalThis.${SECURE_KEY}.set(k, v); }
      export async function deleteItemAsync(k) { globalThis.${SECURE_KEY}.delete(k); }
    `,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.19" }, nativeAppVersion: "0.3.46-beta.19" };`,
    "theme-hook": `import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}"; export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }`,
  },
});

const attMod = await import("../src/lib/assistantAttachments.ts");
const authMod = await import("../src/lib/auth.ts");
const mediaCompMod = await import("../src/components/MobileAssistantMediaAttachments.tsx");
const { makePalette } = await import("../src/theme/tokens.ts");

const SERVER = "https://pocket.example.com";
const PNG_A = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);
const PNG_B = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb, 0xcc, 0xdd]);
const MEDIA_ATT: AssistantItemAttachment = {
  id: "med_aaaaaaaaaaaaaaaaaaaaaaaa",
  kind: "image",
  name: "chart.png",
  mime: "image/png",
  size: PNG_A.length,
  url: "/v1/assistant/media/med_aaaaaaaaaaaaaaaaaaaaaaaa",
};
const VIDEO_ATT: AssistantItemAttachment = {
  id: "med_bbbbbbbbbbbbbbbbbbbbbbbb",
  kind: "video",
  name: "clip.mp4",
  mime: "video/mp4",
  size: 1024,
  url: "/v1/assistant/media/med_bbbbbbbbbbbbbbbbbbbbbbbb",
};

describe("Mobile assistantAttachments identity isolation, generation locks, old-onError & ticket fences", () => {
  test("1. Viewer switch on same server, same-device token rotation & zero plaintext token in cache keys", async () => {
    const origFetch = globalThis.fetch;
    const tokA = "secret-bearer-token-viewer-alpha-987654";
    const tokB = "secret-bearer-token-viewer-beta-123456";
    let fetchCount = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCount += 1;
      const auth = new Headers(init?.headers).get("authorization") || "";
      assert.equal(init?.redirect, "manual", "authenticated media fetch must use redirect: manual");
      if (auth === `Bearer ${tokA}`) return new Response(PNG_A, { status: 200, headers: { "content-type": "image/png" } });
      if (auth === `Bearer ${tokB}`) return new Response(PNG_B, { status: 200, headers: { "content-type": "image/png" } });
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch;

    try {
      attMod.clearMobileAssistantAttachmentCache();
      attMod.syncMobileAssistantAttachmentScope(SERVER, "viewer-1");

      // Viewer 1 loads asset -> cached
      const uriA = await attMod.loadMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, tokA, { viewerId: "viewer-1" });
      assert.ok(uriA && uriA.startsWith("data:image/png;base64,"));
      assert.equal(fetchCount, 1);

      // Zero plaintext token anywhere in cache keys
      const stats = attMod.getMobileAssistantAttachmentCacheDiagnostics();
      assert.equal(stats.count, 1);
      for (const k of stats.keys) {
        assert.equal(k.includes(tokA), false, "cache key MUST NEVER store plaintext Bearer token");
      }

      // Same server, switch to Viewer 2 -> MUST NOT hit Viewer 1 cache!
      attMod.syncMobileAssistantAttachmentScope(SERVER, "viewer-2");
      assert.equal(attMod.getCachedMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, { viewerId: "viewer-2" }), null);
      assert.equal(attMod.getMobileAssistantAttachmentCacheStats().count, 0);

      // Viewer 2 loads with tokB -> fresh fetch returning PNG_B
      const uriB = await attMod.loadMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, tokB, { viewerId: "viewer-2" });
      assert.ok(uriB && uriB !== uriA);
      assert.equal(fetchCount, 2);

      // Same viewer (`viewer-2`), same server, credential rotates via saveToken() -> cache invalidated!
      const epochBeforeRotate = attMod.getMobileAssistantAttachmentCacheEpoch();
      await authMod.saveToken("secret-bearer-token-rotated-555555");
      assert.ok(attMod.getMobileAssistantAttachmentCacheEpoch() > epochBeforeRotate);
      assert.equal(attMod.getCachedMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, { viewerId: "viewer-2" }), null);

      // Same viewer (`viewer-2`), direct token rotation without saveToken() -> cache invalidated & re-fetched!
      await attMod.loadMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, tokA, { viewerId: "viewer-2" });
      assert.equal(fetchCount, 3);
      const afterDirectRotate = await attMod.loadMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, tokB, { viewerId: "viewer-2" });
      assert.equal(fetchCount, 4);
      assert.equal(afterDirectRotate, uriB);

      // clearToken() wipes cache & bumps epoch
      const epochBeforeClear = attMod.getMobileAssistantAttachmentCacheEpoch();
      await authMod.clearToken();
      assert.ok(attMod.getMobileAssistantAttachmentCacheEpoch() > epochBeforeClear);
      assert.equal(attMod.getMobileAssistantAttachmentCacheStats().count, 0);

      // Local optimistic previewUrl still works seamlessly with 0 network calls
      const localPreview: AssistantItemAttachment = { ...MEDIA_ATT, previewUrl: "data:image/png;base64,LOCALPREVIEW" };
      assert.equal(attMod.getCachedMobileAssistantAttachmentUri(localPreview, SERVER, { viewerId: "viewer-2" }), "data:image/png;base64,LOCALPREVIEW");
      assert.equal(await attMod.loadMobileAssistantAttachmentUri(localPreview, SERVER, null, { viewerId: "viewer-2" }), "data:image/png;base64,LOCALPREVIEW");
      assert.equal(fetchCount, 4);
    } finally {
      globalThis.fetch = origFetch;
      attMod.clearMobileAssistantAttachmentCache();
    }
  });

  test("2. Delayed A -> clear -> B single-flight -> release A: A never poisons cache and A's finally never deletes B's lock", async () => {
    const origFetch = globalThis.fetch;
    const tok = "tok-single-flight-lock-test";
    const gates: Array<() => void> = [];
    let fetchCalls = 0;

    globalThis.fetch = (async () => {
      const idx = ++fetchCalls;
      await new Promise<void>((resolve) => { gates.push(resolve); });
      return new Response(idx === 1 ? PNG_A : PNG_B, { status: 200, headers: { "content-type": "image/png" } });
    }) as typeof fetch;

    try {
      attMod.clearMobileAssistantAttachmentCache();
      attMod.syncMobileAssistantAttachmentScope(SERVER, "viewer-1");

      // Launch slow request A
      const reqA = attMod.loadMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, tok, { viewerId: "viewer-1" });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(fetchCalls, 1);

      // Clear cache (disconnect / reset / switch) while A is in flight
      attMod.clearMobileAssistantAttachmentCache();

      // Launch B1 and concurrent B2 -> MUST coalesce into single-flight (fetchCalls = 2, NOT 3)
      const reqB1 = attMod.loadMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, tok, { viewerId: "viewer-1" });
      const reqB2 = attMod.loadMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, tok, { viewerId: "viewer-1" });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(fetchCalls, 2, "B1 and B2 must share one in-flight request");

      // Now release delayed A BEFORE B completes
      gates[0]!();
      const resA = await reqA;
      assert.equal(resA, null, "delayed A settled after clear must return null and never write back");
      assert.equal(attMod.getMobileAssistantAttachmentCacheDiagnostics().count, 0, "delayed A must NOT poison cache");
      assert.equal(attMod.getMobileAssistantAttachmentCacheDiagnostics().inFlightCount, 1, "delayed A finally MUST NOT delete B's in-flight lock");

      // Launch B3 AFTER A's finally ran -> MUST still join B's single-flight lock (fetchCalls stays 2!)
      const reqB3 = attMod.loadMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, tok, { viewerId: "viewer-1" });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(fetchCalls, 2, "B3 must reuse B's intact single-flight lock even after A finished");

      // Release B -> B1, B2, B3 all receive PNG_B and cache holds only PNG_B
      gates[1]!();
      const [uriB1, uriB2, uriB3] = await Promise.all([reqB1, reqB2, reqB3]);
      assert.ok(uriB1 && uriB1 === uriB2 && uriB2 === uriB3);
      assert.equal(attMod.getCachedMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, { viewerId: "viewer-1", token: tok }), uriB1);
      assert.equal(attMod.getMobileAssistantAttachmentCacheDiagnostics().inFlightCount, 0);
    } finally {
      globalThis.fetch = origFetch;
      attMod.clearMobileAssistantAttachmentCache();
    }
  });

  test("3. Old Image onError (API + compiled MobileAssistantMediaAttachments) NEVER clears newer B cache or state", async () => {
    const origFetch = globalThis.fetch;
    const tokA = "tok-onerror-alpha";
    const tokB = "tok-onerror-beta";
    let fetchStep = 0;

    globalThis.fetch = (async () => {
      fetchStep += 1;
      return new Response(fetchStep === 1 ? PNG_A : PNG_B, { status: 200, headers: { "content-type": "image/png" } });
    }) as typeof fetch;

    try {
      attMod.clearMobileAssistantAttachmentCache();
      attMod.syncMobileAssistantAttachmentScope(SERVER, "v-err");

      const uriA = await attMod.loadMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, tokA, { viewerId: "v-err" });
      const epochA = attMod.getMobileAssistantAttachmentCacheEpoch();
      assert.ok(uriA);

      // Render component at epoch A -> captures onError handler bound to (uriA, epochA)
      const RenderMedia = mediaCompMod.MobileAssistantMediaAttachments as unknown as (props: Record<string, unknown>) => unknown;
      const evictCalls: Array<{ uri: string; epoch: number }> = [];
      const baseProps = {
        attachments: [MEDIA_ATT],
        palette: makePalette(false),
        server: SERVER,
        viewerId: "v-err",
        includeImages: true,
        getCachedUri: (a: AssistantItemAttachment) => attMod.getCachedMobileAssistantAttachmentUri(a, SERVER, { viewerId: "v-err" }),
        onMediaLoadError: (a: AssistantItemAttachment, failedUri: string, failedEpoch: number) => {
          evictCalls.push({ uri: failedUri, epoch: failedEpoch });
          attMod.evictMobileAssistantAttachmentUri(a, SERVER, { viewerId: "v-err", expectedUri: failedUri, expectedEpoch: failedEpoch });
        },
      };

      host.reset();
      const treeA = host.render(RenderMedia, baseProps);
      host.flushEffects();
      const imgA = findNodes(treeA, (n) => n.props.testID === `mobile-media-img-${MEDIA_ATT.id}`)[0];
      assert.ok(imgA && (imgA.props.source as { uri?: string })?.uri === uriA);
      const staleOnErrorA = imgA.props.onError as () => void;

      // Rotate to B (clears A, advances epoch, caches uriB)
      const uriB = await attMod.loadMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, tokB, { viewerId: "v-err" });
      assert.ok(uriB && uriB !== uriA);

      // Re-render component at epoch B -> displays uriB
      let treeB = host.render(RenderMedia, baseProps);
      host.flushEffects();
      treeB = host.render(RenderMedia, baseProps);
      const imgB = findNodes(treeB, (n) => n.props.testID === `mobile-media-img-${MEDIA_ATT.id}`)[0];
      assert.ok(imgB && (imgB.props.source as { uri?: string })?.uri === uriB);

      // Fire stale onError from render A AND direct stale API eviction with (uriA, epochA)
      staleOnErrorA();
      attMod.evictMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, { viewerId: "v-err", expectedUri: uriA, expectedEpoch: epochA });
      attMod.evictMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, { viewerId: "v-err", expectedUri: uriA });

      // B MUST remain intact in both cache AND component UI!
      assert.equal(evictCalls.length, 0, "stale onError from earlier epoch must be ignored by component");
      assert.equal(attMod.getCachedMobileAssistantAttachmentUri(MEDIA_ATT, SERVER, { viewerId: "v-err", token: tokB }), uriB);
      const treeAfterStaleErr = host.render(RenderMedia, baseProps);
      const imgStillB = findNodes(treeAfterStaleErr, (n) => n.props.testID === `mobile-media-img-${MEDIA_ATT.id}`)[0];
      assert.ok(imgStillB && (imgStillB.props.source as { uri?: string })?.uri === uriB);
      assert.equal(collectText(treeAfterStaleErr).includes("加载失败"), false);
    } finally {
      globalThis.fetch = origFetch;
      attMod.clearMobileAssistantAttachmentCache();
    }
  });

  test("4. Temporary media ticket audit: fences in-flight clear/switch, enforces redirect: manual, exact asset path, non-expired & zero token leak", async () => {
    const origFetch = globalThis.fetch;
    const tok = "secret-ticket-bearer-tok";
    let mode: "ok" | "redirect" | "wrong-asset" | "expired" | "token-leak" | "delayed" = "ok";
    const gate: { release: (() => void) | null } = { release: null };

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(init?.redirect, "manual", "ticket POST must enforce redirect: manual");
      if (mode === "redirect") return new Response(null, { status: 307, headers: { location: "https://evil.example/steal" } });
      if (mode === "wrong-asset") {
        return new Response(JSON.stringify({ url: "/v1/assistant/media/med_cccccccccccccccccccccccc?t=sig1", expiresAt: Date.now() + 60_000 }), { status: 200 });
      }
      if (mode === "expired") {
        return new Response(JSON.stringify({ url: `${VIDEO_ATT.url}?t=sig2`, expiresAt: Date.now() - 1000 }), { status: 200 });
      }
      if (mode === "token-leak") {
        return new Response(JSON.stringify({ url: `${VIDEO_ATT.url}?t=${tok}`, expiresAt: Date.now() + 60_000 }), { status: 200 });
      }
      if (mode === "delayed") {
        await new Promise<void>((r) => { gate.release = r; });
      }
      return new Response(JSON.stringify({ url: `${VIDEO_ATT.url}?t=valid-hmac-ticket`, expiresAt: Date.now() + 120_000 }), { status: 200 });
    }) as typeof fetch;

    try {
      attMod.clearMobileAssistantAttachmentCache();
      attMod.syncMobileAssistantAttachmentScope(SERVER, "v-ticket");

      mode = "ok";
      const valid = await attMod.requestMobileMediaSignedUrl(VIDEO_ATT, SERVER, tok, { viewerId: "v-ticket" });
      assert.equal(valid, `${SERVER}${VIDEO_ATT.url}?t=valid-hmac-ticket`);

      mode = "redirect";
      assert.equal(await attMod.requestMobileMediaSignedUrl(VIDEO_ATT, SERVER, tok, { viewerId: "v-ticket" }), null);

      mode = "wrong-asset";
      assert.equal(await attMod.requestMobileMediaSignedUrl(VIDEO_ATT, SERVER, tok, { viewerId: "v-ticket" }), null);

      mode = "expired";
      assert.equal(await attMod.requestMobileMediaSignedUrl(VIDEO_ATT, SERVER, tok, { viewerId: "v-ticket" }), null);

      mode = "token-leak";
      assert.equal(await attMod.requestMobileMediaSignedUrl(VIDEO_ATT, SERVER, tok, { viewerId: "v-ticket" }), null);

      // In-flight ticket interrupted by disconnect/clear/viewer-switch MUST be discarded
      mode = "delayed";
      const pendingTicket = attMod.requestMobileMediaSignedUrl(VIDEO_ATT, SERVER, tok, { viewerId: "v-ticket" });
      await new Promise((r) => setTimeout(r, 15));
      attMod.syncMobileAssistantAttachmentScope(SERVER, "v-ticket-next");
      gate.release?.();
      assert.equal(await pendingTicket, null, "ticket resolved after viewer switch/clear must be discarded");
    } finally {
      globalThis.fetch = origFetch;
      attMod.clearMobileAssistantAttachmentCache();
    }
  });

  test("5. Private media GET enforces HTTP no-store/no-cache revalidation headers & init.cache='no-store' over real loopback HTTP (never token in URL)", async () => {
    const origFetch = globalThis.fetch;
    const tok = "secret-http-cache-bypass-tok";
    const capturedInits: Array<{ url: string; cache: unknown; redirect: unknown; cc: string | null; pragma: string | null }> = [];
    const serverSeen: Array<{ url: string; auth: string; cc: string; pragma: string }> = [];

    const srv: NodeHttpServerLike = nodeHttp.createServer((req, res) => {
      const hdrs = (req as unknown as { headers?: Record<string, string | undefined> }).headers ?? {};
      const reqUrl = req.url || "";
      const auth = hdrs.authorization || "";
      serverSeen.push({
        url: reqUrl,
        auth,
        cc: hdrs["cache-control"] || "",
        pragma: hdrs.pragma || "",
      });
      if (auth === `Bearer ${tok}`) {
        // Simulate legacy relay returning 24h immutable private cache header
        res.writeHead(200, {
          "content-type": "image/png",
          "cache-control": "private, max-age=86400, immutable",
        });
        res.end(PNG_A as unknown as string);
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });

    const baseUrl = await new Promise<string>((resolve, reject) => {
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (!addr || typeof addr === "string") return reject(new Error("no port"));
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      capturedInits.push({
        url: String(input),
        cache: init?.cache,
        redirect: init?.redirect,
        cc: h.get("cache-control"),
        pragma: h.get("pragma"),
      });
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      attMod.clearMobileAssistantAttachmentCache();
      attMod.syncMobileAssistantAttachmentScope(baseUrl, "v-http");

      const okUri = await attMod.loadMobileAssistantAttachmentUri(MEDIA_ATT, baseUrl, tok, { viewerId: "v-http" });
      assert.ok(okUri && okUri.startsWith("data:image/png;base64,"));
      assert.equal(serverSeen.length, 1);

      // Clear JS cache and re-fetch WITHOUT Bearer auth -> MUST still reach server with no-store & receive 401 -> null
      attMod.clearMobileAssistantAttachmentCache();
      const unauthUri = await attMod.loadMobileAssistantAttachmentUri(MEDIA_ATT, baseUrl, null, { viewerId: "v-http" });
      assert.equal(unauthUri, null);
      assert.equal(serverSeen.length, 2, "unauthenticated follow-up must reach server instead of serving cached legacy immutable response");

      assert.equal(capturedInits.length, 2);
      for (const entry of capturedInits) {
        assert.equal(entry.cache, "no-store");
        assert.equal(entry.redirect, "manual");
        assert.equal(entry.cc, "no-cache, no-store");
        assert.equal(entry.pragma, "no-cache");
        assert.equal(entry.url.includes(tok), false, "Bearer token must NEVER appear in fetch URL");
      }
      for (const hit of serverSeen) {
        assert.equal(hit.cc, "no-cache, no-store");
        assert.equal(hit.pragma, "no-cache");
        assert.equal(hit.url.includes(tok), false);
      }
    } finally {
      globalThis.fetch = origFetch;
      srv.close();
      attMod.clearMobileAssistantAttachmentCache();
    }
  });
});
