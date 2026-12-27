/**
 * Authenticated Relay attachment blob-URL cache & loader (`assistantAttachmentCache`).
 *
 * Security & concurrency invariants (Layer 1 — generation-scoped slot isolation):
 * - Every blob cache + in-flight map belongs to a unique `AttachmentCacheGeneration` object
 *   identified by a strictly monotonic non-secret `epoch`.
 * - Plaintext auth tokens NEVER enter cache keys, DOM attributes, logs, disk, or derived public IDs.
 * - Cache keys reuse `resolveSameOriginAttachmentUrl` directly (single source of URL normalization,
 *   same-origin enforcement, and `/v1/assistant/{attachments,media}/` prefix containment).
 * - Fetches enforce `redirect: "error"` plus post-response `res.redirected` & `res.url` containment
 *   so Bearer headers or response bytes can never leak across origins, prefixes, or redirects.
 * - Any logout, credential rotation (even with identical `deviceId`), viewer switch, server switch,
 *   or thread reset disposes the current generation and immediately revokes all its `blob:` URLs:
 *     1) Old `finally` handlers only touch their own disposed `gen.inFlight` (never deleting a new
 *        generation's single-flight entry for the same URL);
 *     2) Every `await` boundary (`fetch`, `arrayBuffer`/`blob`, and `createObjectURL`) re-verifies
 *        `gen === currentGen && !gen.disposed`, revoking any stale blob instead of pouring back;
 *     3) Stale `onError` evictions verify `expectedEpoch` and `expectedUrl` so an old viewer's
 *        image error can never evict a new viewer's live image at the same URL.
 */
import {
  ASSISTANT_ATTACHMENT_LIMITS,
  ASSISTANT_ATTACHMENTS_PREFIX,
  ASSISTANT_MEDIA_PREFIX,
  type AssistantItemAttachment,
} from "@herdr-pocket/protocol";
import { createStore } from "./store";

/** Bounded LRU capacity for authenticated Relay attachment blob URLs. */
export const ASSISTANT_ATTACHMENT_BLOB_CACHE_MAX = 64;

const ALLOWED_UPLOAD_IMAGE_MIME_SET = new Set<string>(ASSISTANT_ATTACHMENT_LIMITS.allowedImageMimes);

interface AttachmentCacheGeneration {
  readonly epoch: number;
  readonly blobCache: Map<string, string>;
  readonly inFlight: Map<string, Promise<string | null>>;
  /** Process-local private auth sentinel (never exported, logged, serialized, or placed in keys/DOM). */
  boundToken: string | null | undefined;
  disposed: boolean;
}

let attachmentCacheEpoch = 1;
let currentGen: AttachmentCacheGeneration = {
  epoch: attachmentCacheEpoch,
  blobCache: new Map(),
  inFlight: new Map(),
  boundToken: undefined,
  disposed: false,
};

/** Public non-secret monotonic generation store so UI strips reset state immediately on viewer/auth changes. */
export const assistantAttachmentCacheStore = createStore<{ epoch: number }>({ epoch: attachmentCacheEpoch });

export function getAssistantAttachmentCacheEpoch(): number {
  return currentGen.epoch;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function revokeBlobUrlSafely(url: string | undefined): void {
  if (!url?.startsWith("blob:")) return;
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // ignore
  }
}

function evictLruOverflow(gen: AttachmentCacheGeneration): void {
  while (gen.blobCache.size > ASSISTANT_ATTACHMENT_BLOB_CACHE_MAX) {
    const oldestKey = gen.blobCache.keys().next().value;
    if (!oldestKey) break;
    const oldestUrl = gen.blobCache.get(oldestKey);
    gen.blobCache.delete(oldestKey);
    revokeBlobUrlSafely(oldestUrl);
  }
}

/**
 * Resolves an attachment URL against the active Relay server origin and enforces strict same-origin
 * plus attachment/media path containment so viewer Bearer tokens are NEVER dispatched cross-origin.
 */
export function resolveSameOriginAttachmentUrl(attUrl: string, server: string): string | null {
  const trimmedUrl = attUrl.trim();
  const trimmedServer = server.trim();
  if (!trimmedUrl || !trimmedServer) return null;
  let baseUrl: URL;
  try {
    baseUrl = new URL(trimmedServer.replace(/\/+$/, ""));
  } catch {
    return null;
  }
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") return null;
  const base = trimmedServer.replace(/\/+$/, "");
  const basePath = baseUrl.pathname.replace(/\/+$/, "");
  const rawTarget =
    trimmedUrl.startsWith("http://") || trimmedUrl.startsWith("https://") || trimmedUrl.startsWith("//")
      ? trimmedUrl
      : `${base}${trimmedUrl.startsWith("/") ? trimmedUrl : `/${trimmedUrl}`}`;
  let resolved: URL;
  try {
    resolved = new URL(rawTarget, `${base}/`);
  } catch {
    return null;
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
  if (resolved.username || resolved.password) return null;
  if (resolved.origin !== baseUrl.origin) return null;
  const expectedSubpathPrefix = `${basePath}${ASSISTANT_ATTACHMENTS_PREFIX}/`;
  const expectedRootPrefix = `${ASSISTANT_ATTACHMENTS_PREFIX}/`;
  const expectedMediaSubpathPrefix = `${basePath}${ASSISTANT_MEDIA_PREFIX}/`;
  const expectedMediaRootPrefix = `${ASSISTANT_MEDIA_PREFIX}/`;
  if (
    !resolved.pathname.startsWith(expectedSubpathPrefix) &&
    !resolved.pathname.startsWith(expectedRootPrefix) &&
    !resolved.pathname.startsWith(expectedMediaSubpathPrefix) &&
    !resolved.pathname.startsWith(expectedMediaRootPrefix)
  ) {
    return null;
  }
  return resolved.toString();
}

export function clearAssistantAttachmentBlobCache(): void {
  const prev = currentGen;
  prev.disposed = true;
  prev.boundToken = undefined;
  for (const url of prev.blobCache.values()) {
    revokeBlobUrlSafely(url);
  }
  prev.blobCache.clear();
  prev.inFlight.clear();
  attachmentCacheEpoch += 1;
  currentGen = {
    epoch: attachmentCacheEpoch,
    blobCache: new Map(),
    inFlight: new Map(),
    boundToken: undefined,
    disposed: false,
  };
  assistantAttachmentCacheStore.set({ epoch: attachmentCacheEpoch });
}

export function getCachedAssistantAttachmentUrl(
  att: AssistantItemAttachment,
  server: string | null | undefined,
  token?: string | null,
): string | null {
  if (att.previewUrl) return att.previewUrl;
  if (!att.url || !server) return null;
  if (token !== undefined && currentGen.boundToken !== undefined && currentGen.boundToken !== (token ?? null)) {
    return null;
  }
  const key = resolveSameOriginAttachmentUrl(att.url, server);
  if (!key) return null;
  const hit = currentGen.blobCache.get(key);
  if (!hit) return null;
  // Refresh LRU recency.
  currentGen.blobCache.delete(key);
  currentGen.blobCache.set(key, hit);
  return hit;
}

export function evictAssistantAttachmentBlobUrl(
  att: AssistantItemAttachment,
  server: string | null | undefined,
  opts?: { expectedUrl?: string; expectedEpoch?: number },
): void {
  if (!att.url || !server) return;
  if (opts?.expectedEpoch !== undefined && opts.expectedEpoch !== currentGen.epoch) return;
  const key = resolveSameOriginAttachmentUrl(att.url, server);
  if (!key) return;
  const existing = currentGen.blobCache.get(key);
  if (opts?.expectedUrl !== undefined) {
    if (existing !== opts.expectedUrl) return;
    currentGen.blobCache.delete(key);
    revokeBlobUrlSafely(existing);
    return;
  }
  currentGen.blobCache.delete(key);
  currentGen.inFlight.delete(key);
  revokeBlobUrlSafely(existing);
}

export async function loadAssistantAttachmentBlobUrl(
  att: AssistantItemAttachment,
  server: string | null | undefined,
  token: string | null | undefined,
): Promise<string | null> {
  if (att.previewUrl) return att.previewUrl;
  if (!att.url || !server) return null;
  const fullUrl = resolveSameOriginAttachmentUrl(att.url, server);
  if (!fullUrl) return null;

  const normToken = token ?? null;
  if (currentGen.boundToken !== undefined && currentGen.boundToken !== normToken) {
    clearAssistantAttachmentBlobCache();
  }
  if (currentGen.boundToken === undefined) {
    currentGen.boundToken = normToken;
  }

  const gen = currentGen;
  const cached = gen.blobCache.get(fullUrl);
  if (cached) {
    gen.blobCache.delete(fullUrl);
    gen.blobCache.set(fullUrl, cached);
    return cached;
  }

  const pending = gen.inFlight.get(fullUrl);
  if (pending) return pending;

  const isGenAlive = (): boolean => gen === currentGen && !gen.disposed;

  let req!: Promise<string | null>;
  req = (async (): Promise<string | null> => {
    try {
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(fullUrl, { headers, redirect: "error", cache: "no-store" });
      if (!isGenAlive() || !res.ok || res.redirected) return null;
      if (res.url && !resolveSameOriginAttachmentUrl(res.url, server)) return null;
      const contentType = (res.headers.get("content-type") || "").split(";")[0]!.trim().toLowerCase();
      const isMediaAssetUrl = fullUrl.includes(`${ASSISTANT_MEDIA_PREFIX}/`);
      const allowedMediaMime =
        ALLOWED_UPLOAD_IMAGE_MIME_SET.has(contentType) ||
        (isMediaAssetUrl &&
          (contentType === "image/svg+xml" ||
            contentType === "video/mp4" ||
            contentType === "video/webm" ||
            contentType.startsWith("audio/")));
      if (!allowedMediaMime) return null;
      // Security isolation (P0-2): NEVER mount `image/svg+xml` as a same-origin `blob:` URL.
      if (contentType === "image/svg+xml") {
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (!isGenAlive() || bytes.byteLength === 0) return null;
        const dataUri = `data:image/svg+xml;base64,${bytesToBase64(bytes)}`;
        gen.blobCache.set(fullUrl, dataUri);
        evictLruOverflow(gen);
        return dataUri;
      }
      const blob = await res.blob();
      if (!isGenAlive() || blob.size === 0) return null;
      if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null;
      const objectUrl = URL.createObjectURL(blob);
      if (!isGenAlive()) {
        revokeBlobUrlSafely(objectUrl);
        return null;
      }
      const prevExisting = gen.blobCache.get(fullUrl);
      if (prevExisting && prevExisting !== objectUrl) revokeBlobUrlSafely(prevExisting);
      gen.blobCache.set(fullUrl, objectUrl);
      evictLruOverflow(gen);
      return objectUrl;
    } catch {
      return null;
    } finally {
      if (gen.inFlight.get(fullUrl) === req) {
        gen.inFlight.delete(fullUrl);
      }
    }
  })();

  gen.inFlight.set(fullUrl, req);
  return req;
}
