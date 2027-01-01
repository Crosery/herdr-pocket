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
  validateAssistantUserText,
  type AssistantImageUploadInput,
  type AssistantItemAttachment,
} from "@herdr-pocket/protocol";
export { validateAssistantUserText };
import type { Attachment } from "./attachmentTypes.ts";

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

/**
 * Pure synchronous SHA-256 (RFC 6234) over UTF-8 bytes so Bearer tokens are NEVER stored
 * in plaintext inside cache keys, in-flight lock maps, or diagnostics.
 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256HexSync(input: string): string {
  const utf8 = typeof TextEncoder === "function" ? new TextEncoder().encode(input) : new Uint8Array(Array.from(input, (ch) => ch.charCodeAt(0) & 0xff));
  const bitLen = utf8.length * 8;
  const totalLen = Math.ceil((utf8.length + 9) / 64) * 64;
  const buf = new Uint8Array(totalLen);
  buf.set(utf8);
  buf[utf8.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

function makeProcessSalt(): string {
  try {
    if (globalThis.crypto?.getRandomValues) {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    }
  } catch { /* fallback */ }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

const PROCESS_TOKEN_SALT = makeProcessSalt();

function digestAuthToken(token: string | null | undefined): string {
  const clean = typeof token === "string" ? token.trim() : "";
  if (!clean) return "anon";
  return sha256HexSync(`${PROCESS_TOKEN_SALT}\0${clean}`).slice(0, 32);
}

export interface MobileAttachmentAuthScope {
  viewerId?: string | null;
  token?: string | null;
}

export interface MobileAttachmentEvictOptions extends MobileAttachmentAuthScope {
  /** When set (e.g. from `<Image onError>`), ONLY evict if cached URI equals this exact URI and never delete newer in-flight locks. */
  expectedUri?: string | null;
  /** When set, ignore stale evictions from an earlier cache epoch. */
  expectedEpoch?: number;
}

interface CachedMobileAttachmentEntry {
  uri: string;
  /** Serialized data-URI byte length (bounded by `MOBILE_ASSISTANT_ATTACHMENT_CACHE_MAX_BYTES`). */
  bytes: number;
  epoch: number;
}

interface InFlightMobileAttachmentSlot {
  readonly key: string;
  readonly epoch: number;
  promise: Promise<string | null>;
}

const mobileAttachmentCache = new Map<string, CachedMobileAttachmentEntry>();
const mobileAttachmentInFlight = new Map<string, InFlightMobileAttachmentSlot>();
const cacheEpochListeners = new Set<(epoch: number) => void>();
let mobileAttachmentCacheBytes = 0;
let mobileAttachmentCacheEpoch = 1;
let activeScopeServer = "";
let activeScopeViewerId = "";
let activeScopeTokenDigest: string | null = null;

function normServerKey(server: string | null | undefined): string {
  return typeof server === "string" ? server.trim().replace(/\/+$/, "") : "";
}

function normViewerKey(viewerId: string | null | undefined): string {
  return typeof viewerId === "string" ? viewerId.trim() : "";
}

function notifyCacheEpochListeners(): void {
  const epoch = mobileAttachmentCacheEpoch;
  for (const listener of cacheEpochListeners) {
    try {
      listener(epoch);
    } catch { /* ignore subscriber errors */ }
  }
}

function invalidateCacheEpoch(): void {
  mobileAttachmentCache.clear();
  mobileAttachmentCacheBytes = 0;
  mobileAttachmentInFlight.clear();
  mobileAttachmentCacheEpoch += 1;
  notifyCacheEpochListeners();
}

function cacheKeyOf(server: string, url: string, viewerId: string, tokenDigest: string): string {
  return `${normServerKey(server)}\0${viewerId}\0${tokenDigest}\0${url}`;
}

export function getMobileAssistantAttachmentCacheEpoch(): number {
  return mobileAttachmentCacheEpoch;
}

export function subscribeMobileAssistantAttachmentCacheEpoch(listener: (epoch: number) => void): () => void {
  cacheEpochListeners.add(listener);
  return () => {
    cacheEpochListeners.delete(listener);
  };
}

/**
 * Synchronizes active viewer/server identity. Any server change or viewer switch on the same server
 * immediately invalidates prior cached entries & in-flight locks and bumps `cacheEpoch`.
 */
export function syncMobileAssistantAttachmentScope(
  server: string | null | undefined,
  viewerId: string | null | undefined,
): void {
  const nextServer = normServerKey(server);
  const nextViewer = normViewerKey(viewerId);
  if (nextServer === activeScopeServer && nextViewer === activeScopeViewerId) return;
  activeScopeServer = nextServer;
  activeScopeViewerId = nextViewer;
  activeScopeTokenDigest = null;
  invalidateCacheEpoch();
}

function reconcileActiveScope(server: string, viewerId: string, tokenDigest: string): void {
  const normSrv = normServerKey(server);
  const scopeChanged =
    (activeScopeServer !== "" && normSrv !== activeScopeServer) ||
    viewerId !== activeScopeViewerId ||
    (activeScopeTokenDigest !== null && tokenDigest !== activeScopeTokenDigest);
  activeScopeServer = normSrv;
  activeScopeViewerId = viewerId;
  activeScopeTokenDigest = tokenDigest;
  if (scopeChanged) {
    invalidateCacheEpoch();
  }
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

function setCachedMobileAttachment(key: string, uri: string, epoch: number): void {
  if (epoch !== mobileAttachmentCacheEpoch) return;
  const prev = mobileAttachmentCache.get(key);
  if (prev) {
    mobileAttachmentCacheBytes = Math.max(0, mobileAttachmentCacheBytes - prev.bytes);
    mobileAttachmentCache.delete(key);
  }
  const entryBytes = uri.length;
  if (entryBytes > MOBILE_ASSISTANT_ATTACHMENT_CACHE_MAX_BYTES) return;
  mobileAttachmentCache.set(key, { uri, bytes: entryBytes, epoch });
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
  scope?: MobileAttachmentAuthScope,
): string | null {
  if (att.previewUrl) return att.previewUrl;
  if (!att.url || !server) return null;
  const normSrv = normServerKey(server);
  if (!normSrv || (activeScopeServer && normSrv !== activeScopeServer)) return null;
  const viewer = scope?.viewerId !== undefined ? normViewerKey(scope.viewerId) : activeScopeViewerId;
  if (scope?.viewerId !== undefined && viewer !== activeScopeViewerId) return null;
  const tokDigest = scope?.token !== undefined ? digestAuthToken(scope.token) : activeScopeTokenDigest;
  if (tokDigest === null || (activeScopeTokenDigest !== null && tokDigest !== activeScopeTokenDigest)) return null;
  const key = cacheKeyOf(normSrv, att.url, viewer, tokDigest);
  const hit = mobileAttachmentCache.get(key);
  if (!hit || hit.epoch !== mobileAttachmentCacheEpoch) return null;
  mobileAttachmentCache.delete(key);
  mobileAttachmentCache.set(key, hit);
  return hit.uri;
}

export function evictMobileAssistantAttachmentUri(
  att: AssistantItemAttachment,
  server: string | null | undefined,
  opts?: MobileAttachmentEvictOptions,
): void {
  if (!att.url || !server) return;
  if (opts?.expectedEpoch !== undefined && opts.expectedEpoch !== mobileAttachmentCacheEpoch) return;
  const normSrv = normServerKey(server);
  const viewer = opts?.viewerId !== undefined ? normViewerKey(opts.viewerId) : activeScopeViewerId;
  const tokDigest = opts?.token !== undefined ? digestAuthToken(opts.token) : activeScopeTokenDigest;
  if (tokDigest === null) return;
  const key = cacheKeyOf(normSrv, att.url, viewer, tokDigest);
  const existing = mobileAttachmentCache.get(key);
  if (existing) {
    if (opts?.expectedUri && existing.uri !== opts.expectedUri) return;
    mobileAttachmentCacheBytes = Math.max(0, mobileAttachmentCacheBytes - existing.bytes);
    mobileAttachmentCache.delete(key);
  }
  // An `<Image onError>` eviction targeting an already-rendered URI MUST NEVER delete a newer in-flight lock.
  if (!opts?.expectedUri) {
    const slot = mobileAttachmentInFlight.get(key);
    if (slot && (opts?.expectedEpoch === undefined || slot.epoch === opts.expectedEpoch)) {
      mobileAttachmentInFlight.delete(key);
    }
  }
}

export function getMobileAssistantAttachmentCacheStats(): { count: number; bytes: number } {
  return { count: mobileAttachmentCache.size, bytes: mobileAttachmentCacheBytes };
}

export function getMobileAssistantAttachmentCacheDiagnostics(): {
  count: number;
  bytes: number;
  epoch: number;
  inFlightCount: number;
  keys: string[];
} {
  return {
    count: mobileAttachmentCache.size,
    bytes: mobileAttachmentCacheBytes,
    epoch: mobileAttachmentCacheEpoch,
    inFlightCount: mobileAttachmentInFlight.size,
    keys: [...mobileAttachmentCache.keys()],
  };
}

export async function loadMobileAssistantAttachmentUri(
  att: AssistantItemAttachment,
  server: string | null | undefined,
  token: string | null | undefined,
  scope?: { viewerId?: string | null },
): Promise<string | null> {
  if (att.previewUrl) return att.previewUrl;
  if (!att.url || !server) return null;
  const fullUrl = resolveSafeMobileAttachmentUrl(att.url, server);
  if (!fullUrl) return null;
  const normSrv = normServerKey(server);
  const viewer = scope?.viewerId !== undefined ? normViewerKey(scope.viewerId) : activeScopeViewerId;
  const tokDigest = digestAuthToken(token);
  reconcileActiveScope(normSrv, viewer, tokDigest);

  const key = cacheKeyOf(normSrv, att.url, viewer, tokDigest);
  const cached = getCachedMobileAssistantAttachmentUri(att, normSrv, { viewerId: viewer, token });
  if (cached) return cached;

  const inflight = mobileAttachmentInFlight.get(key);
  if (inflight && inflight.epoch === mobileAttachmentCacheEpoch) return inflight.promise;

  const myEpoch = mobileAttachmentCacheEpoch;
  const slot: InFlightMobileAttachmentSlot = { key, epoch: myEpoch, promise: Promise.resolve(null) };
  const isStale = () => mobileAttachmentCacheEpoch !== myEpoch || mobileAttachmentInFlight.get(key) !== slot;

  const promise = (async (): Promise<string | null> => {
    try {
      // Force HTTP/OS cache revalidation on private Relay attachment/media GETs so legacy
      // `private, max-age=86400, immutable` responses cannot survive viewer switch or logout.
      const headers: Record<string, string> = {
        "Cache-Control": "no-cache, no-store",
        Pragma: "no-cache",
      };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(fullUrl, { headers, cache: "no-store", redirect: "manual" });
      if (isStale()) return null;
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
        if (isStale()) return null;
        if (blob && blob.size > 0) {
          uri = await readBlobAsDataUrl(blob, contentType);
        }
      }
      if (!uri) {
        const arrBuf = await res.arrayBuffer();
        if (isStale()) return null;
        const bytes = new Uint8Array(arrBuf);
        if (bytes.length === 0) return null;
        uri = `data:${contentType};base64,${bytesToBase64(bytes)}`;
      }
      if (isStale()) return null;
      setCachedMobileAttachment(key, uri, myEpoch);
      return uri;
    } catch {
      return null;
    } finally {
      // Strictly identity-checked lock release: a delayed request A MUST NEVER delete a newer slot B.
      if (mobileAttachmentInFlight.get(key) === slot) {
        mobileAttachmentInFlight.delete(key);
      }
    }
  })();

  slot.promise = promise;
  mobileAttachmentInFlight.set(key, slot);
  return promise;
}

export function clearMobileAssistantAttachmentCache(): void {
  activeScopeTokenDigest = null;
  invalidateCacheEpoch();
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
  scope?: { viewerId?: string | null },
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
  const normSrv = normServerKey(server);
  const viewer = scope?.viewerId !== undefined ? normViewerKey(scope.viewerId) : activeScopeViewerId;
  reconcileActiveScope(normSrv, viewer, digestAuthToken(token));
  const myEpoch = mobileAttachmentCacheEpoch;
  const ticketEndpoint = `${parsedAsset.origin}${parsedAsset.pathname.replace(/\/+$/, "")}/ticket`;
  try {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(ticketEndpoint, { method: "POST", headers, redirect: "manual" });
    if (mobileAttachmentCacheEpoch !== myEpoch) return null;
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { url?: unknown; expiresAt?: unknown } | null;
    if (mobileAttachmentCacheEpoch !== myEpoch) return null;
    if (!body || typeof body.url !== "string" || !body.url.trim()) return null;
    if (typeof body.expiresAt === "number" && Number.isFinite(body.expiresAt) && body.expiresAt <= Date.now()) {
      return null;
    }
    const base = normSrv;
    const rawSigned =
      body.url.startsWith("http://") || body.url.startsWith("https://")
        ? body.url
        : `${base}${body.url.startsWith("/") ? body.url : `/${body.url}`}`;
    const signedUrl = new URL(rawSigned);
    if (signedUrl.origin !== parsedAsset.origin) return null;
    if (signedUrl.pathname.replace(/\/+$/, "") !== parsedAsset.pathname.replace(/\/+$/, "")) return null;
    const ticketParam = signedUrl.searchParams.get("t");
    if (!ticketParam || !ticketParam.trim()) return null;
    if (token && signedUrl.toString().includes(token)) return null;
    return signedUrl.toString();
  } catch {
    return null;
  }
}
