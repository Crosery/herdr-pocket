/**
 * Multimodal image attachment helpers for Mobile Personal Assistant (`apps/mobile`).
 *
 * Mirrors Desktop `assistantAttachments.ts` and ChatUI `attach.ts`:
 * - Uses protocol-defined limits (`ASSISTANT_ATTACHMENT_LIMITS`: max 6 images, 5 MiB/image, 12 MiB total).
 * - Aligns MIME & filename from real raster magic bytes before upload so Relay validation passes cleanly.
 * - Fetches authenticated Relay attachment images using viewer Bearer auth and caches
 *   data URIs in a bounded LRU so `Image` and `MobileLightboxModal` render seamlessly without leaking tokens in URLs.
 */
import {
  ASSISTANT_ATTACHMENT_LIMITS,
  ASSISTANT_ATTACHMENTS_PREFIX,
  ASSISTANT_MEDIA_PREFIX,
  type AssistantImageUploadInput,
  type AssistantItemAttachment,
} from "@herdr-pocket/protocol";
import type { Attachment } from "./attach.ts";

export const MOBILE_ASSISTANT_MAX_IMAGES = ASSISTANT_ATTACHMENT_LIMITS.maxImages;
export const MOBILE_ASSISTANT_MAX_IMAGE_BYTES = ASSISTANT_ATTACHMENT_LIMITS.maxImageBytes;
export const MOBILE_ASSISTANT_MAX_TOTAL_IMAGE_BYTES = ASSISTANT_ATTACHMENT_LIMITS.maxTotalBytes;
/** Maximum entry count for cached authenticated attachment data URIs. */
export const MOBILE_ASSISTANT_ATTACHMENT_CACHE_MAX = 48;
/** Strict serialized byte ceiling (24 MiB) for cached mobile attachment data URIs so JS heap stays bounded. */
export const MOBILE_ASSISTANT_ATTACHMENT_CACHE_MAX_BYTES = 24 * 1024 * 1024;
/** Chunk size for fallback base64 encoding when native `FileReader` is unavailable (Node tests). */
const FALLBACK_BASE64_CHUNK_BYTES = 0x8000;

const ALLOWED_IMAGE_MIME_SET = new Set<string>(ASSISTANT_ATTACHMENT_LIMITS.allowedImageMimes);
const RASTER_EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};
const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function decodeBase64Prefix(b64: string): Uint8Array {
  const clean = b64.slice(0, 24).replace(/[^A-Za-z0-9+/=]/g, "");
  const pad = clean.length % 4 === 0 ? 0 : 4 - (clean.length % 4);
  const full = clean + "=".repeat(pad);
  if (typeof atob === "function") {
    const bin = atob(full);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }
  const bytes: number[] = [];
  for (let i = 0; i < full.length; i += 4) {
    const c1 = B64_CHARS.indexOf(full[i]!);
    const c2 = B64_CHARS.indexOf(full[i + 1]!);
    const c3 = full[i + 2] === "=" ? -1 : B64_CHARS.indexOf(full[i + 2]!);
    const c4 = full[i + 3] === "=" ? -1 : B64_CHARS.indexOf(full[i + 3]!);
    if (c1 < 0 || c2 < 0) break;
    bytes.push((c1 << 2) | (c2 >> 4));
    if (c3 >= 0) bytes.push(((c2 & 15) << 4) | (c3 >> 2));
    if (c4 >= 0) bytes.push(((c3 & 3) << 6) | c4);
  }
  return new Uint8Array(bytes);
}

/** Sniffs real raster MIME from base64 magic bytes (pure & dependency-free for headless unit tests). */
export function sniffMobileRasterMimeFromBase64(b64: string): string | null {
  if (!b64) return null;
  try {
    const b = decodeBase64Prefix(b64);
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
    if (
      b.length > 8 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47 &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a
    ) {
      return "image/png";
    }
    if (
      b.length > 6 &&
      b[0] === 0x47 &&
      b[1] === 0x49 &&
      b[2] === 0x46 &&
      b[3] === 0x38 &&
      (b[4] === 0x37 || b[4] === 0x39) &&
      b[5] === 0x61
    ) {
      return "image/gif";
    }
    if (
      b.length > 12 &&
      b[0] === 0x52 &&
      b[1] === 0x49 &&
      b[2] === 0x46 &&
      b[3] === 0x46 &&
      b[8] === 0x57 &&
      b[9] === 0x45 &&
      b[10] === 0x42 &&
      b[11] === 0x50
    ) {
      return "image/webp";
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeMobileImageFilename(raw: string, fallbackExt = "jpg"): string {
  const base = (raw || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/\.\.+/g, ".").replace(/[\x00-\x1f\x7f]/g, "").trim().replace(/^\.+/, "");
  return (cleaned || `image.${fallbackExt}`).slice(0, ASSISTANT_ATTACHMENT_LIMITS.maxNameChars);
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa === "function") {
    const parts: string[] = [];
    for (let i = 0; i < bytes.length; i += FALLBACK_BASE64_CHUNK_BYTES) {
      parts.push(String.fromCharCode(...bytes.subarray(i, i + FALLBACK_BASE64_CHUNK_BYTES)));
    }
    return btoa(parts.join(""));
  }
  const out: string[] = new Array(Math.ceil(bytes.length / 3) * 4);
  let p = 0;
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out[p++] = B64_CHARS[(triplet >> 18) & 63]!;
    out[p++] = B64_CHARS[(triplet >> 12) & 63]!;
    out[p++] = has1 ? B64_CHARS[(triplet >> 6) & 63]! : "=";
    out[p++] = has2 ? B64_CHARS[triplet & 63]! : "=";
  }
  return out.join("");
}

/** Reads a `Blob` directly via native `FileReader.readAsDataURL` so React Native avoids double Base64 JS loops. */
async function readBlobAsDataUrl(blob: Blob, contentType: string): Promise<string | null> {
  if (typeof FileReader !== "function") return null;
  return await new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const raw = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = raw.indexOf(",");
      if (commaIdx < 0) {
        resolve(null);
        return;
      }
      const payload = raw.slice(commaIdx + 1).trim();
      if (!payload) {
        resolve(null);
        return;
      }
      resolve(`data:${contentType};base64,${payload}`);
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

/** Appends picked images within `ASSISTANT_ATTACHMENT_LIMITS`, returning a user-facing note if any were skipped. */
export function addAssistantPictures(
  current: readonly Attachment[],
  picked: readonly Attachment[],
): { list: Attachment[]; note?: string } {
  const list = [...current];
  let note: string | undefined;
  let total = list.reduce((sum, item) => sum + item.bytes, 0);
  const maxFileMb = Math.round(MOBILE_ASSISTANT_MAX_IMAGE_BYTES / (1024 * 1024));
  const maxTotalMb = Math.round(MOBILE_ASSISTANT_MAX_TOTAL_IMAGE_BYTES / (1024 * 1024));

  for (const item of picked) {
    if (list.length >= MOBILE_ASSISTANT_MAX_IMAGES) {
      note = `一次最多发 ${MOBILE_ASSISTANT_MAX_IMAGES} 张图片`;
      break;
    }
    if (item.bytes <= 0) {
      note = "已跳过空图片";
      continue;
    }
    if (item.bytes > MOBILE_ASSISTANT_MAX_IMAGE_BYTES) {
      note = `单张图片不能超过 ${maxFileMb} MB，已跳过`;
      continue;
    }
    if (total + item.bytes > MOBILE_ASSISTANT_MAX_TOTAL_IMAGE_BYTES) {
      note = `图片总大小不能超过 ${maxTotalMb} MB，有的没加上`;
      continue;
    }
    list.push(item);
    total += item.bytes;
  }
  return { list, note };
}

export interface MobileAssistantImageSubmission {
  images: AssistantImageUploadInput[];
  previewAttachments: AssistantItemAttachment[];
}

export interface MobileAssistantImageCandidate {
  id: string;
  name: string;
  mime: string;
  data: string;
  bytes: number;
  width?: number;
  height?: number;
}

/** Normalizes picked mobile pictures into wire `images` payloads + optimistic bubble `previewAttachments`. */
export function buildMobileAssistantImageSubmission(
  pictures: readonly MobileAssistantImageCandidate[],
): MobileAssistantImageSubmission {
  const images: AssistantImageUploadInput[] = [];
  const previewAttachments: AssistantItemAttachment[] = [];

  for (const pic of pictures.slice(0, MOBILE_ASSISTANT_MAX_IMAGES)) {
    const cleanDeclared = (pic.mime || "image/jpeg").split(";")[0]!.trim().toLowerCase();
    const sniffed = sniffMobileRasterMimeFromBase64(pic.data);
    const effectiveMime = sniffed ?? cleanDeclared;
    if (!ALLOWED_IMAGE_MIME_SET.has(effectiveMime) || !pic.data) continue;
    const ext = RASTER_EXT_BY_MIME[effectiveMime] ?? "jpg";
    const baseName = sanitizeMobileImageFilename(pic.name, ext);
    const safeName =
      sniffed && sniffed !== cleanDeclared
        ? /\.[^./\\]+$/.test(baseName)
          ? baseName.replace(/\.[^./\\]+$/, `.${ext}`)
          : `${baseName}.${ext}`
        : baseName;
    const width =
      typeof pic.width === "number" && Number.isFinite(pic.width) && pic.width > 0
        ? Math.round(pic.width)
        : undefined;
    const height =
      typeof pic.height === "number" && Number.isFinite(pic.height) && pic.height > 0
        ? Math.round(pic.height)
        : undefined;
    images.push({
      name: safeName,
      mime: effectiveMime,
      data: pic.data,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    });
    previewAttachments.push({
      id: pic.id,
      kind: "image",
      name: safeName,
      mime: effectiveMime,
      size: pic.bytes,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      previewUrl: `data:${effectiveMime};base64,${pic.data}`,
    });
  }

  return { images, previewAttachments };
}

/** Strips ephemeral `previewUrl` from persisted warm snapshots so AsyncStorage stays small. */
export function stripWarmAttachmentPreviewUrls(
  attachments: readonly AssistantItemAttachment[] | undefined,
): AssistantItemAttachment[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.map(({ previewUrl: _previewUrl, ...rest }) => ({ ...rest }));
}

export interface MobileLightboxImageEntry {
  id: string;
  name: string;
  uri?: string;
  mime?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
}

/** Builds `MobileLightboxModal` gallery entries from an assistant bubble's image attachments. */
export function toMobileAssistantLightboxItems(
  attachments: readonly AssistantItemAttachment[],
  resolvedById: Readonly<Record<string, string>>,
): MobileLightboxImageEntry[] {
  return attachments
    .filter((att) => att.kind === "image")
    .map((att) => ({
      id: att.id,
      name: att.name,
      uri: resolvedById[att.id] ?? att.previewUrl,
      mime: att.mime,
      sizeBytes: att.size,
      ...(att.width !== undefined ? { width: att.width } : {}),
      ...(att.height !== undefined ? { height: att.height } : {}),
    }));
}

// ---------------------------------------------------------------------------
// Authenticated Relay attachment fetcher & byte-bounded LRU data-URI cache
// ---------------------------------------------------------------------------

interface CachedMobileAttachmentEntry {
  uri: string;
  /** Serialized data-URI byte length (bounded by `MOBILE_ASSISTANT_ATTACHMENT_CACHE_MAX_BYTES`). */
  bytes: number;
}

const mobileAttachmentCache = new Map<string, CachedMobileAttachmentEntry>();
const mobileAttachmentInFlight = new Map<string, Promise<string | null>>();
let mobileAttachmentCacheBytes = 0;

function cacheKeyOf(server: string, url: string): string {
  return `${server.replace(/\/+$/, "")}\0${url}`;
}

/**
 * Resolves an attachment URL against the active Relay server origin and enforces strict same-origin
 * plus attachment-path containment so viewer Bearer tokens are NEVER sent cross-origin.
 */
export function resolveSafeMobileAttachmentUrl(attUrl: string, server: string): string | null {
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

function setCachedMobileAttachment(key: string, uri: string): void {
  const prev = mobileAttachmentCache.get(key);
  if (prev) {
    mobileAttachmentCacheBytes = Math.max(0, mobileAttachmentCacheBytes - prev.bytes);
    mobileAttachmentCache.delete(key);
  }
  const entryBytes = uri.length;
  if (entryBytes > MOBILE_ASSISTANT_ATTACHMENT_CACHE_MAX_BYTES) return;
  mobileAttachmentCache.set(key, { uri, bytes: entryBytes });
  mobileAttachmentCacheBytes += entryBytes;
  while (
    mobileAttachmentCache.size > MOBILE_ASSISTANT_ATTACHMENT_CACHE_MAX ||
    mobileAttachmentCacheBytes > MOBILE_ASSISTANT_ATTACHMENT_CACHE_MAX_BYTES
  ) {
    const oldestKey = mobileAttachmentCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = mobileAttachmentCache.get(oldestKey);
    mobileAttachmentCache.delete(oldestKey);
    if (oldest) {
      mobileAttachmentCacheBytes = Math.max(0, mobileAttachmentCacheBytes - oldest.bytes);
    }
  }
}

export function getCachedMobileAssistantAttachmentUri(
  att: AssistantItemAttachment,
  server: string | null | undefined,
): string | null {
  if (att.previewUrl) return att.previewUrl;
  if (!att.url || !server) return null;
  const key = cacheKeyOf(server, att.url);
  const hit = mobileAttachmentCache.get(key);
  if (!hit) return null;
  mobileAttachmentCache.delete(key);
  mobileAttachmentCache.set(key, hit);
  return hit.uri;
}

export function evictMobileAssistantAttachmentUri(
  att: AssistantItemAttachment,
  server: string | null | undefined,
): void {
  if (!att.url || !server) return;
  const key = cacheKeyOf(server, att.url);
  const existing = mobileAttachmentCache.get(key);
  if (existing) {
    mobileAttachmentCacheBytes = Math.max(0, mobileAttachmentCacheBytes - existing.bytes);
    mobileAttachmentCache.delete(key);
  }
  mobileAttachmentInFlight.delete(key);
}

export function getMobileAssistantAttachmentCacheStats(): { count: number; bytes: number } {
  return { count: mobileAttachmentCache.size, bytes: mobileAttachmentCacheBytes };
}

export async function loadMobileAssistantAttachmentUri(
  att: AssistantItemAttachment,
  server: string | null | undefined,
  token: string | null | undefined,
): Promise<string | null> {
  if (att.previewUrl) return att.previewUrl;
  if (!att.url || !server) return null;
  const fullUrl = resolveSafeMobileAttachmentUrl(att.url, server);
  if (!fullUrl) return null;
  const key = cacheKeyOf(server, att.url);
  const cached = getCachedMobileAssistantAttachmentUri(att, server);
  if (cached) return cached;

  const inflight = mobileAttachmentInFlight.get(key);
  if (inflight) return inflight;

  const promise = (async (): Promise<string | null> => {
    try {
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(fullUrl, { headers });
      if (!res.ok) return null;
      const contentType = (res.headers.get("content-type") || "").split(";")[0]!.trim().toLowerCase();
      const isMediaAssetUrl = fullUrl.includes(`${ASSISTANT_MEDIA_PREFIX}/`);
      const allowedMime =
        ALLOWED_IMAGE_MIME_SET.has(contentType) ||
        (isMediaAssetUrl &&
          (contentType === "image/svg+xml" ||
            contentType === "video/mp4" ||
            contentType === "video/webm" ||
            contentType.startsWith("audio/")));
      if (!allowedMime) return null;

      let uri: string | null = null;
      if (typeof FileReader === "function" && typeof res.blob === "function") {
        const blob = await res.blob();
        if (blob && blob.size > 0) {
          uri = await readBlobAsDataUrl(blob, contentType);
        }
      }
      if (!uri) {
        const arrBuf = await res.arrayBuffer();
        const bytes = new Uint8Array(arrBuf);
        if (bytes.length === 0) return null;
        uri = `data:${contentType};base64,${bytesToBase64(bytes)}`;
      }
      setCachedMobileAttachment(key, uri);
      return uri;
    } catch {
      return null;
    } finally {
      mobileAttachmentInFlight.delete(key);
    }
  })();

  mobileAttachmentInFlight.set(key, promise);
  return promise;
}

export function clearMobileAssistantAttachmentCache(): void {
  mobileAttachmentCache.clear();
  mobileAttachmentCacheBytes = 0;
  mobileAttachmentInFlight.clear();
}

/**
 * Exchanges viewer Bearer auth for a short-lived, asset-scoped HMAC-signed playback URL
 * (`POST /v1/assistant/media/:assetId/ticket`) so native Mobile `<video>` / `<audio>` players
 * and `Linking.openURL` can stream media without exposing Bearer tokens in URLs.
 */
export async function requestMobileMediaSignedUrl(
  att: AssistantItemAttachment,
  server: string | null | undefined,
  token: string | null | undefined,
): Promise<string | null> {
  if (!att.url || !server) return null;
  const fullUrl = resolveSafeMobileAttachmentUrl(att.url, server);
  if (!fullUrl) return null;
  let parsedAsset: URL;
  try {
    parsedAsset = new URL(fullUrl);
  } catch {
    return null;
  }
  if (!parsedAsset.pathname.includes(`${ASSISTANT_MEDIA_PREFIX}/`)) {
    return null;
  }
  const ticketEndpoint = `${parsedAsset.origin}${parsedAsset.pathname.replace(/\/+$/, "")}/ticket`;
  try {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(ticketEndpoint, { method: "POST", headers });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { url?: unknown } | null;
    if (!body || typeof body.url !== "string" || !body.url.trim()) return null;
    const base = server.trim().replace(/\/+$/, "");
    const rawSigned =
      body.url.startsWith("http://") || body.url.startsWith("https://")
        ? body.url
        : `${base}${body.url.startsWith("/") ? body.url : `/${body.url}`}`;
    const signedUrl = new URL(rawSigned);
    if (signedUrl.origin !== parsedAsset.origin) return null;
    if (!signedUrl.pathname.includes(`${ASSISTANT_MEDIA_PREFIX}/`)) return null;
    if (!signedUrl.searchParams.get("t")) return null;
    return signedUrl.toString();
  } catch {
    return null;
  }
}
