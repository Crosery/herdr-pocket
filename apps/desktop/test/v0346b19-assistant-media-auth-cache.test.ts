/**
 * Permanent zero-delay behavioral & compiled-render regression suite for generation-scoped
 * Assistant media attachment caching (`assistantAttachmentCache.ts`), auth invalidation,
 * single-flight preservation, redirect containment, and stale `onError` fencing.
 *
 * Zero `setTimeout` delays, zero `.tsx` source-grep, zero real devices/servers/models.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_media_cache_react_dom.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_REACT_DOM_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: 'import * as RD from "react-dom"; export * from "react-dom"; export const createPortal = (n) => n; export default { ...RD, createPortal };',
      };
    }
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" };
    if (/\.(?:webp|png|svg|jpg|jpeg)(?:\?.*)?$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: 'export default "/asset.png";' };
    }
    if (url.startsWith("file://") && url.endsWith(".tsx")) {
      const code = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(code, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
        fileName: fileURLToPath(url),
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AssistantItemAttachment } from "@herdr-pocket/protocol";
import {
  assistantAttachmentCacheStore,
  clearAssistantAttachmentBlobCache,
  evictAssistantAttachmentBlobUrl,
  getAssistantAttachmentCacheEpoch,
  getCachedAssistantAttachmentUrl,
  loadAssistantAttachmentBlobUrl,
  resolveSameOriginAttachmentUrl,
} from "../src/lib/assistantAttachments";
import { getActiveToken, startRelayLink, stopRelayLink } from "../src/lib/relay";
import { probeLocalMediaHttpStatus } from "../src/lib/mediaPlayerController";
import { pullVoiceprintFromRelay } from "../src/lib/voiceprintSync";
import "../src/lib/assistant";
import { settingsStore } from "../src/lib/store";

const { AssistantMediaAttachments } = await import("../src/components/AssistantMediaAttachments");

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const PNG_A = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const PNG_B = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6, 5]);
const RELAY_ORIGIN = "https://pocket.example.com";
const MED_ATT: AssistantItemAttachment = {
  id: "med_shared_01",
  kind: "image",
  name: "diagram.png",
  mime: "image/png",
  size: PNG_A.byteLength,
  url: "/v1/assistant/media/med_shared_01",
};

const origFetch = globalThis.fetch;
const origCreateObjectURL = URL.createObjectURL;
const origRevokeObjectURL = URL.revokeObjectURL;
const prevSettings = settingsStore.get();

afterEach(() => {
  stopRelayLink();
  clearAssistantAttachmentBlobCache();
  globalThis.fetch = origFetch;
  URL.createObjectURL = origCreateObjectURL;
  URL.revokeObjectURL = origRevokeObjectURL;
  settingsStore.set(prevSettings);
});

describe("Assistant media attachment generation-scoped auth & cache fences (zero-delay)", () => {
  test("1. Delayed A -> switch to B -> release A while B is in flight: zero pour-back, A finally never breaks B single-flight, and stale onError never evicts B", async () => {
    const createdBlobs: Array<{ url: string; blob: Blob }> = [];
    const revokedBlobs: string[] = [];
    let blobSeq = 0;
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      const u = `blob:test-gen/${++blobSeq}`;
      createdBlobs.push({ url: u, blob: blob as Blob });
      return u;
    };
    URL.revokeObjectURL = (u: string) => {
      revokedBlobs.push(u);
    };

    const gateA = deferred<Response>();
    const gateB = deferred<Response>();
    const fetchLog: Array<{ url: string; auth: string; redirect?: RequestRedirect }> = [];
    const mediaFetches = () => fetchLog.filter((e) => e.url.includes("/v1/assistant/media/"));
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(input);
      const h = (init?.headers ?? {}) as Record<string, string>;
      const auth = h.Authorization ?? "";
      fetchLog.push({ url: urlStr, auth, redirect: init?.redirect });
      if (!urlStr.includes("/v1/assistant/media/")) return new Response("{}", { status: 200 });
      if (auth === "Bearer tok-viewer-a") return gateA.promise;
      if (auth === "Bearer tok-viewer-b") return gateB.promise;
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch;

    // Session A starts delayed fetch for med_shared_01
    settingsStore.set({ ...settingsStore.get(), server: RELAY_ORIGIN, deviceId: "viewer-a" });
    startRelayLink(RELAY_ORIGIN, "tok-viewer-a");
    const epochA = getAssistantAttachmentCacheEpoch();
    const reqA = loadAssistantAttachmentBlobUrl(MED_ATT, RELAY_ORIGIN, getActiveToken(`${RELAY_ORIGIN}/`));
    assert.equal(mediaFetches().length, 1);
    assert.equal(mediaFetches()[0]!.auth, "Bearer tok-viewer-a");
    assert.equal(mediaFetches()[0]!.redirect, "error");

    // Switch to Session B on SAME server (even rotating token on same or different deviceId)
    settingsStore.set({ ...settingsStore.get(), server: RELAY_ORIGIN, deviceId: "viewer-b" });
    startRelayLink(RELAY_ORIGIN, "tok-viewer-b");
    const epochB = getAssistantAttachmentCacheEpoch();
    assert.ok(epochB > epochA, "switching viewer/token must advance attachment cache epoch");

    // Two concurrent callers in B share a single in-flight fetch
    const reqB1 = loadAssistantAttachmentBlobUrl(MED_ATT, RELAY_ORIGIN, getActiveToken(RELAY_ORIGIN));
    const reqB2 = loadAssistantAttachmentBlobUrl(MED_ATT, RELAY_ORIGIN, getActiveToken(RELAY_ORIGIN));
    assert.equal(mediaFetches().length, 2, "B concurrent callers must share single-flight");

    // Release delayed A BEFORE B settles -> must return null, create 0 blobs, and NOT clear B's in-flight slot!
    gateA.resolve(new Response(PNG_A, { status: 200, headers: { "content-type": "image/png" } }));
    const resultA = await reqA;
    assert.equal(resultA, null, "delayed A resolving after switch must return null");
    assert.equal(createdBlobs.length, 0, "delayed A must not create any blob URL after disposal");
    assert.equal(getCachedAssistantAttachmentUrl(MED_ATT, RELAY_ORIGIN, "tok-viewer-b"), null);

    // Third caller in B AFTER A's finally ran MUST STILL join B's existing single-flight (still 0 extra fetches!)
    const reqB3 = loadAssistantAttachmentBlobUrl(MED_ATT, RELAY_ORIGIN, getActiveToken(RELAY_ORIGIN));
    assert.equal(mediaFetches().length, 2, "old A finally must never delete B's same-key in-flight slot");

    // Release B -> all 3 callers receive the single B blob URL
    gateB.resolve(new Response(PNG_B, { status: 200, headers: { "content-type": "image/png" } }));
    const [resB1, resB2, resB3] = await Promise.all([reqB1, reqB2, reqB3]);
    assert.equal(resB1, "blob:test-gen/1");
    assert.equal(resB2, resB1);
    assert.equal(resB3, resB1);
    assert.equal(createdBlobs.length, 1);
    assert.equal(createdBlobs[0]!.blob.size, PNG_B.byteLength);

    // Stale A onError eviction (old epoch or old blob URL) MUST NOT evict or revoke B's live image!
    evictAssistantAttachmentBlobUrl(MED_ATT, RELAY_ORIGIN, { expectedUrl: "blob:test-gen/old-a", expectedEpoch: epochA });
    evictAssistantAttachmentBlobUrl(MED_ATT, RELAY_ORIGIN, { expectedUrl: "blob:test-gen/old-a" });
    assert.equal(getCachedAssistantAttachmentUrl(MED_ATT, RELAY_ORIGIN, "tok-viewer-b"), "blob:test-gen/1");
    assert.equal(revokedBlobs.length, 0, "stale viewer onError must never revoke new viewer's blob URL");
  });

  test("2. clearAssistantAttachmentBlobCache() between await fetch / await blob / await arrayBuffer / createObjectURL leaves zero cache pour-back and zero leaked blobs", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    let seq = 0;
    let clearInsideCreate = false;
    URL.createObjectURL = () => {
      const u = `blob:mid-clear/${++seq}`;
      created.push(u);
      if (clearInsideCreate) {
        clearInsideCreate = false;
        clearAssistantAttachmentBlobCache();
      }
      return u;
    };
    URL.revokeObjectURL = (u: string) => {
      revoked.push(u);
    };

    // (2a) Clear between fetch resolution and res.blob() completion
    const blobGate = deferred<Blob>();
    globalThis.fetch = (async () => ({
      ok: true,
      redirected: false,
      url: `${RELAY_ORIGIN}/v1/assistant/media/med_shared_01`,
      headers: new Headers({ "content-type": "image/png" }),
      blob: () => blobGate.promise,
    })) as unknown as typeof fetch;

    const pBlob = loadAssistantAttachmentBlobUrl(MED_ATT, RELAY_ORIGIN, "tok-1");
    await Promise.resolve();
    clearAssistantAttachmentBlobCache();
    blobGate.resolve(new Blob([PNG_A], { type: "image/png" }));
    assert.equal(await pBlob, null, "clear during await res.blob() must abort before createObjectURL");
    assert.equal(created.length, 0);
    assert.equal(getCachedAssistantAttachmentUrl(MED_ATT, RELAY_ORIGIN), null);

    // (2b) Clear between fetch resolution and res.arrayBuffer() completion (SVG data URI path)
    const svgAtt: AssistantItemAttachment = {
      id: "med_svg_01",
      kind: "svg",
      name: "chart.svg",
      mime: "image/svg+xml",
      url: "/v1/assistant/media/med_svg_01",
    };
    const arrGate = deferred<ArrayBuffer>();
    globalThis.fetch = (async () => ({
      ok: true,
      redirected: false,
      url: `${RELAY_ORIGIN}/v1/assistant/media/med_svg_01`,
      headers: new Headers({ "content-type": "image/svg+xml" }),
      arrayBuffer: () => arrGate.promise,
    })) as unknown as typeof fetch;

    const pSvg = loadAssistantAttachmentBlobUrl(svgAtt, RELAY_ORIGIN, "tok-1");
    await Promise.resolve();
    clearAssistantAttachmentBlobCache();
    arrGate.resolve(new TextEncoder().encode("<svg/>").buffer);
    assert.equal(await pSvg, null, "clear during await res.arrayBuffer() must not populate SVG cache");
    assert.equal(getCachedAssistantAttachmentUrl(svgAtt, RELAY_ORIGIN), null);

    // (2c) Clear occurring synchronously during createObjectURL -> immediately revokes created blob!
    globalThis.fetch = (async () =>
      new Response(PNG_A, { status: 200, headers: { "content-type": "image/png" } })) as typeof fetch;
    clearInsideCreate = true;
    const pCreate = await loadAssistantAttachmentBlobUrl(MED_ATT, RELAY_ORIGIN, "tok-1");
    assert.equal(pCreate, null, "blob created across disposal boundary must be rejected");
    assert.equal(created.length, 1);
    assert.deepEqual(revoked, created, "blob created across disposal boundary must be immediately revoked");
    assert.equal(getCachedAssistantAttachmentUrl(MED_ATT, RELAY_ORIGIN), null);
  });

  test("3. Credential rotation (same deviceId), logout, server switch, trailing-slash getActiveToken, redirect/traversal blocking, zero-byte rejection, previewUrl preservation & zero token leakage", async () => {
    const revoked: string[] = [];
    let seq = 0;
    URL.createObjectURL = () => `blob:rot/${++seq}`;
    URL.revokeObjectURL = (u: string) => { revoked.push(u); };

    const secretToken1 = "hp_secret_rotation_alpha_999";
    const secretToken2 = "hp_secret_rotation_beta_888";
    let fetchCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (!u.includes("/v1/assistant/media/")) return new Response("{}", { status: 200 });
      fetchCount += 1;
      if (u.includes("med_empty")) return new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "image/png" } });
      if (u.includes("med_redir")) {
        return {
          ok: true,
          redirected: true,
          url: "https://evil.example.net/steal.png",
          headers: new Headers({ "content-type": "image/png" }),
          blob: async () => new Blob([PNG_A], { type: "image/png" }),
        } as unknown as Response;
      }
      const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? "";
      if (auth === `Bearer ${secretToken1}`) return new Response(PNG_A, { status: 200, headers: { "content-type": "image/png" } });
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch;

    // Login with same deviceId + trailing-slash server normalization on getActiveToken
    settingsStore.set({ ...settingsStore.get(), server: `${RELAY_ORIGIN}/`, deviceId: "same-device" });
    startRelayLink(RELAY_ORIGIN, secretToken1);
    assert.equal(getActiveToken(`${RELAY_ORIGIN}/`), secretToken1, "getActiveToken must normalize trailing slash");
    assert.equal(getActiveToken(RELAY_ORIGIN), secretToken1);

    const url1 = await loadAssistantAttachmentBlobUrl(MED_ATT, `${RELAY_ORIGIN}/`, secretToken1);
    assert.equal(url1, "blob:rot/1");
    assert.equal(getCachedAssistantAttachmentUrl(MED_ATT, RELAY_ORIGIN, secretToken1), "blob:rot/1");

    // Plaintext token MUST NEVER appear in store state or rendered AssistantMediaAttachments DOM!
    const storeJson = JSON.stringify(assistantAttachmentCacheStore.get());
    assert.ok(!storeJson.includes(secretToken1));
    const renderedHtml = renderToStaticMarkup(
      React.createElement(AssistantMediaAttachments, {
        server: RELAY_ORIGIN,
        includeImages: true,
        attachments: [MED_ATT],
      }),
    );
    assert.ok(!renderedHtml.includes(secretToken1), "plaintext token must never enter DOM");
    assert.ok(renderedHtml.includes("blob:rot/1"));

    // Credential rotation on SAME server + SAME deviceId immediately invalidates & revokes prior blob
    startRelayLink(RELAY_ORIGIN, secretToken2);
    assert.deepEqual(revoked, ["blob:rot/1"], "credential rotation on same deviceId must immediately revoke cached blobs");
    assert.equal(getCachedAssistantAttachmentUrl(MED_ATT, RELAY_ORIGIN, secretToken2), null);
    const loadAfterRotate = await loadAssistantAttachmentBlobUrl(MED_ATT, RELAY_ORIGIN, secretToken2);
    assert.equal(loadAfterRotate, null, "401 under rotated token must fail cleanly without leaking old blob");

    // Re-cache under token1, then logout (stopRelayLink) immediately revokes all blobs
    startRelayLink(RELAY_ORIGIN, secretToken1);
    const url2 = await loadAssistantAttachmentBlobUrl(MED_ATT, RELAY_ORIGIN, secretToken1);
    assert.equal(url2, "blob:rot/2");
    stopRelayLink();
    assert.ok(revoked.includes("blob:rot/2"), "logout/stopRelayLink must immediately revoke cached blobs");
    assert.equal(getCachedAssistantAttachmentUrl(MED_ATT, RELAY_ORIGIN), null);

    // Zero-byte PNG, redirected response, traversal/userinfo/cross-origin URLs are all rejected
    startRelayLink(RELAY_ORIGIN, secretToken1);
    assert.equal(
      await loadAssistantAttachmentBlobUrl(
        { id: "med_empty", kind: "image", name: "e.png", mime: "image/png", url: "/v1/assistant/media/med_empty" },
        RELAY_ORIGIN,
        secretToken1,
      ),
      null,
      "0-byte PNG must not be cached as blob",
    );
    assert.equal(
      await loadAssistantAttachmentBlobUrl(
        { id: "med_redir", kind: "image", name: "r.png", mime: "image/png", url: "/v1/assistant/media/med_redir" },
        RELAY_ORIGIN,
        secretToken1,
      ),
      null,
      "redirected attachment response must be rejected",
    );
    assert.equal(resolveSameOriginAttachmentUrl("/v1/assistant/media/../../v1/devices", RELAY_ORIGIN), null);
    assert.equal(resolveSameOriginAttachmentUrl("https://user@pocket.example.com/v1/assistant/media/med_1", RELAY_ORIGIN), null);

    // Existing local previewUrl stays completely untouched (zero network fetch)
    const fetchesBeforePreview = fetchCount;
    const localPreviewAtt: AssistantItemAttachment = {
      id: "local_1",
      kind: "image",
      name: "local.png",
      mime: "image/png",
      previewUrl: "data:image/png;base64,AAAA",
      url: "/v1/assistant/media/med_should_not_fetch",
    };
    assert.equal(getCachedAssistantAttachmentUrl(localPreviewAtt, RELAY_ORIGIN), "data:image/png;base64,AAAA");
    assert.equal(await loadAssistantAttachmentBlobUrl(localPreviewAtt, RELAY_ORIGIN, secretToken1), "data:image/png;base64,AAAA");
    assert.equal(fetchCount, fetchesBeforePreview, "local previewUrl must remain intact without fetching");
  });

  test("4. Private media/binary GETs enforce cache:'no-store' (bypassing legacy 24h immutable HTTP caches) and never append auth tokens to URLs", async () => {
    URL.createObjectURL = () => "blob:nostore/1";
    URL.revokeObjectURL = () => {};
    const observed: Array<{ url: string; cache?: RequestCache; redirect?: RequestRedirect; auth: string }> = [];
    const secret = "hp_secret_no_query_leak_42";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const h = (init?.headers ?? {}) as Record<string, string>;
      observed.push({ url, cache: init?.cache, redirect: init?.redirect, auth: h.Authorization ?? "" });
      if (url.includes("/v1/assistant/media/")) {
        return new Response(PNG_A, {
          status: 200,
          headers: {
            "content-type": "image/png",
            "cache-control": "private, max-age=86400, immutable",
          },
        });
      }
      if (url.includes("/v1/voiceprint")) {
        return new Response(JSON.stringify({ voiceprint: null }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("", { status: 200 });
    }) as typeof fetch;

    settingsStore.set({ ...settingsStore.get(), server: RELAY_ORIGIN, deviceId: "viewer-nostore" });
    startRelayLink(RELAY_ORIGIN, secret);

    const blobUrl = await loadAssistantAttachmentBlobUrl(MED_ATT, RELAY_ORIGIN, secret);
    assert.equal(blobUrl, "blob:nostore/1");
    const mediaCall = observed.find((c) => c.url.includes("/v1/assistant/media/"));
    assert.ok(mediaCall, "expected authenticated media fetch");
    assert.equal(mediaCall.cache, "no-store", "bearer media GET must bypass browser HTTP cache via cache:'no-store'");
    assert.equal(mediaCall.redirect, "error");
    assert.equal(mediaCall.auth, `Bearer ${secret}`);
    assert.equal(mediaCall.url.includes(secret), false, "token must never be appended to media URL");
    assert.equal(mediaCall.url.includes("token="), false, "token query param must never be added to media URL");

    await pullVoiceprintFromRelay();
    const vpCall = observed.find((c) => c.url.includes("/v1/voiceprint"));
    assert.ok(vpCall, "expected voiceprint GET");
    assert.equal(vpCall.cache, "no-store", "private voiceprint GET must enforce cache:'no-store'");
    assert.equal(vpCall.url.includes(secret), false);

    await probeLocalMediaHttpStatus("http://127.0.0.1:41234/m/test.mp4");
    const localProbeCall = observed.find((c) => c.url.includes("127.0.0.1:41234/m/test.mp4"));
    assert.ok(localProbeCall);
    assert.equal(localProbeCall.cache, "no-store", "local media HEAD probe must enforce cache:'no-store'");
  });
});
