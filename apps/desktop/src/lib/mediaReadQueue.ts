/**
 * Priority-aware, concurrency-capped client scheduler and bounded LRU object-URL cache
 * for passive inline chat image thumbnails.
 *
 * Guarantees:
 * - At most `DESKTOP_THUMB_CONCURRENCY_PER_HOST` thumbnail RPCs run concurrently per remote host.
 * - LIFO dispatch so the most recently visible viewport thumbnails load ahead of scrolled-past ones.
 * - Single-flight deduplication per `(deviceId, path, maxPx)` across concurrent mounts.
 * - Shared bounded LRU blob-URL cache (`DESKTOP_THUMB_CACHE_MAX` entries) owned here rather than
 *   by individual React components, so re-mounts / pane switches render in 0 ms with zero RPCs
 *   and `blob:` URLs are revoked ONLY on LRU eviction.
 * - Folder-read preemption (`beginPriorityFolderRead` / `endPriorityFolderRead`) yields passive
 *   thumbnail dispatch while `files.list` is in-flight for a host (capped by `FOLDER_PREEMPT_MAX_MS`).
 */

import type { RpcResult } from "@herdr-pocket/protocol";

/** Max concurrent passive thumbnail RPCs per remote host so media never saturates a link. */
export const DESKTOP_THUMB_CONCURRENCY_PER_HOST = 3;
/** Max cached thumbnail object URLs retained across re-mounts and pane switches (LRU evicted). */
export const DESKTOP_THUMB_CACHE_MAX = 160;
/** Retained thumbnail object URLs ceiling under soft memory pressure. */
export const DESKTOP_THUMB_SOFT_PRESSURE_MAX = 48;
/** Default thumbnail longest-edge pixel budget requested from hostd for chat inline thumbnails. */
export const DESKTOP_THUMB_DEFAULT_MAX_PX = 480;
/** Max cached image intrinsic `(width, height)` entries retained across window remounts. */
export const DESKTOP_THUMB_DIMENSIONS_CACHE_MAX = 512;
/** Solo inline image display bounds matching `.chat-img-strip.is-solo .chat-img-card` (280x196 minus 10px padding+border). */
export const CHAT_SOLO_IMG_MAX_WIDTH_PX = 270;
export const CHAT_SOLO_IMG_MAX_HEIGHT_PX = 186;
export const CHAT_SOLO_IMG_MIN_WIDTH_PX = 64;
export const CHAT_SOLO_IMG_MIN_HEIGHT_PX = 48;
/** Per-request RPC timeout (ms) for fetching a remote chat thumbnail. */
export const DESKTOP_THUMB_RPC_TIMEOUT_MS = 20_000;
/** Safety ceiling (ms) for folder-read preemption so passive thumbnails can never starve forever. */
export const FOLDER_PREEMPT_MAX_MS = 2_500;

export type ThumbReadResponse = Pick<RpcResult<"files.read">, "base64" | "mime" | "text" | "thumbnail">;

export interface ImageIntrinsicDimensions {
  width: number;
  height: number;
}

export interface CachedThumbEntry {
  url: string;
  refSafe?: boolean;
  naturalWidth?: number;
  naturalHeight?: number;
}

export interface ChatThumbnailLoadRequest {
  deviceId: string;
  path: string;
  maxPx?: number;
  fetcher: () => Promise<ThumbReadResponse>;
}

export interface ChatThumbnailHandle {
  promise: Promise<string | null>;
  cancel: () => void;
}

export interface MediaReadQueueOptions {
  concurrencyPerHost?: number;
  cacheMax?: number;
  folderPreemptMaxMs?: number;
  now?: () => number;
  decodeToUrl?: (res: ThumbReadResponse, path: string) => string | null;
  revokeObjectUrl?: (url: string) => void;
}

interface TaskWaiter {
  resolve: (url: string | null) => void;
  reject: (err: unknown) => void;
  settled: boolean;
}

interface QueuedThumbTask {
  key: string;
  deviceId: string;
  path: string;
  maxPx: number;
  fetcher: () => Promise<ThumbReadResponse>;
  started: boolean;
  waiters: Set<TaskWaiter>;
}

interface HostQueueState {
  active: number;
  queue: QueuedThumbTask[];
  preemptCount: number;
  preemptUntil: number;
  safetyTimer: ReturnType<typeof setTimeout> | null;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const fn = (timer as { unref?: () => void }).unref;
    if (typeof fn === "function") fn.call(timer);
  }
}

function makeThumbCacheKey(deviceId: string, path: string, maxPx: number): string {
  return `${deviceId}\u0000${path}\u0000${maxPx}`;
}

export function makeChatImageDimensionKey(scope: string, target: string): string {
  return `${scope}\u0000${target}`;
}

/** True when `src` is already resident in memory (`blob:`/`data:`), so lazy-loading would only cause decode flicker. */
export function isImmediateImageSrc(src: string | null | undefined): boolean {
  return Boolean(src && (src.startsWith("blob:") || src.startsWith("data:")));
}

/** Computes the exact CSS display size for a solo inline chat image so Frame 0 matches decoded size to 0px. */
export function computeSoloImageDisplaySize(
  naturalWidth: number | undefined,
  naturalHeight: number | undefined,
): ImageIntrinsicDimensions | null {
  if (
    !Number.isFinite(naturalWidth) ||
    !Number.isFinite(naturalHeight) ||
    !naturalWidth ||
    !naturalHeight ||
    naturalWidth <= 0 ||
    naturalHeight <= 0
  ) {
    return null;
  }
  const scale = Math.min(
    1,
    CHAT_SOLO_IMG_MAX_WIDTH_PX / naturalWidth,
    CHAT_SOLO_IMG_MAX_HEIGHT_PX / naturalHeight,
  );
  const width = Math.max(
    CHAT_SOLO_IMG_MIN_WIDTH_PX,
    Math.min(CHAT_SOLO_IMG_MAX_WIDTH_PX, Math.round(naturalWidth * scale)),
  );
  const height = Math.max(
    CHAT_SOLO_IMG_MIN_HEIGHT_PX,
    Math.min(CHAT_SOLO_IMG_MAX_HEIGHT_PX, Math.round(naturalHeight * scale)),
  );
  return { width, height };
}

/** Builds CSS custom properties & data attributes reserving exact inline card dimensions on Frame 0. */
export function buildInlineImageCardStyle(
  dims: ImageIntrinsicDimensions | null | undefined,
): Record<string, string> | undefined {
  if (!dims) return undefined;
  const display = computeSoloImageDisplaySize(dims.width, dims.height);
  if (!display) return undefined;
  return {
    "--img-w": `${display.width}px`,
    "--img-h": `${display.height}px`,
    "--img-ar": `${dims.width} / ${dims.height}`,
  };
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0) +
    ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!)
  );
}

/** Fast, zero-DOM binary header parser extracting `(width, height)` for PNG, GIF, WebP, and JPEG. */
export function parseImageBytesDimensions(bytes: Uint8Array): ImageIntrinsicDimensions | null {
  const len = bytes.length;
  // PNG: 8-byte signature + IHDR chunk (width at 16, height at 20)
  if (
    len >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const w = readUint32BE(bytes, 16);
    const h = readUint32BE(bytes, 20);
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  }
  // GIF87a / GIF89a
  if (
    len >= 10 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    const w = readUint16LE(bytes, 6);
    const h = readUint16LE(bytes, 8);
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  }
  // WebP (RIFF....WEBP)
  if (
    len >= 25 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    // VP8X extended format
    if (len >= 30 && bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x58) {
      const w = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
      const h = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    // VP8L lossless format
    if (bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x4c && bytes[20] === 0x2f) {
      const bits = bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >>> 14) & 0x3fff) + 1;
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    // VP8 lossy keyframe
    if (len >= 30 && bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x20) {
      const w = readUint16LE(bytes, 26) & 0x3fff;
      const h = readUint16LE(bytes, 28) & 0x3fff;
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
  }
  // JPEG (SOI FF D8 -> scan for SOF0..SOF15)
  if (len >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= len) {
      if (bytes[offset] !== 0xff) break;
      while (offset < len && bytes[offset] === 0xff) offset += 1;
      if (offset >= len) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > len) break;
      const segLen = readUint16BE(bytes, offset);
      if (segLen < 2 || offset + segLen > len) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7 && offset + 7 <= len) {
        const h = readUint16BE(bytes, offset + 3);
        const w = readUint16BE(bytes, offset + 5);
        return w > 0 && h > 0 ? { width: w, height: h } : null;
      }
      offset += segLen;
    }
  }
  return null;
}

export function parseThumbResponseDimensions(res: ThumbReadResponse, path: string): ImageIntrinsicDimensions | null {
  if (res.base64) {
    try {
      return parseImageBytesDimensions(decodeBase64ToUint8Array(res.base64));
    } catch {
      return null;
    }
  }
  if (res.text && /\.svg$/i.test(path) && res.text.includes("<svg")) {
    const vb = /\bviewBox\s*=\s*["']\s*[+-]?\d*\.?\d+[\s,]+[+-]?\d*\.?\d+[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)\s*["']/i.exec(
      res.text,
    );
    if (vb) {
      const w = Math.round(Number(vb[1]));
      const h = Math.round(Number(vb[2]));
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return { width: w, height: h };
    }
    const open = /<svg\b[^>]*>/i.exec(res.text)?.[0] ?? "";
    const wm = /\bwidth\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/i.exec(open);
    const hm = /\bheight\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/i.exec(open);
    const w = wm ? Math.round(Number(wm[1])) : 0;
    const h = hm ? Math.round(Number(hm[1])) : 0;
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  return null;
}

function decodeBase64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    const out = new Uint8Array(buf.byteLength);
    out.set(buf);
    return out;
  }
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function defaultDecodeThumbToUrl(res: ThumbReadResponse, path: string): string | null {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function" || typeof Blob === "undefined") {
    return null;
  }
  if (res.base64 && res.mime) {
    const bytes = decodeBase64ToUint8Array(res.base64);
    return URL.createObjectURL(new Blob([bytes], { type: res.mime }));
  }
  if (res.text && /\.svg$/i.test(path) && res.text.includes("<svg")) {
    return URL.createObjectURL(new Blob([res.text], { type: "image/svg+xml" }));
  }
  return null;
}

function defaultRevokeObjectUrl(url: string): void {
  if (url.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore revoke errors in shimmed runtimes
    }
  }
}

export function createMediaReadQueue(opts: MediaReadQueueOptions = {}) {
  const concurrencyPerHost = Math.max(1, Math.floor(opts.concurrencyPerHost ?? DESKTOP_THUMB_CONCURRENCY_PER_HOST));
  const cacheMax = Math.max(1, Math.floor(opts.cacheMax ?? DESKTOP_THUMB_CACHE_MAX));
  const folderPreemptMaxMs = Math.max(1, Math.floor(opts.folderPreemptMaxMs ?? FOLDER_PREEMPT_MAX_MS));
  const now = opts.now ?? Date.now;
  const decodeToUrl = opts.decodeToUrl ?? defaultDecodeThumbToUrl;
  const revokeObjectUrl = opts.revokeObjectUrl ?? defaultRevokeObjectUrl;

  const cache = new Map<string, CachedThumbEntry>();
  const dimensionsCache = new Map<string, ImageIntrinsicDimensions>();
  const inFlightByKey = new Map<string, QueuedThumbTask>();
  const hosts = new Map<string, HostQueueState>();

  function getCachedDimensions(key: string): ImageIntrinsicDimensions | null {
    if (!key) return null;
    const hit = dimensionsCache.get(key);
    if (!hit) return null;
    dimensionsCache.delete(key);
    dimensionsCache.set(key, hit);
    return hit;
  }

  function recordCachedDimensions(
    key: string,
    width: number,
    height: number,
  ): ImageIntrinsicDimensions | null {
    if (!key || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return null;
    }
    const dims: ImageIntrinsicDimensions = { width: Math.round(width), height: Math.round(height) };
    dimensionsCache.delete(key);
    dimensionsCache.set(key, dims);
    while (dimensionsCache.size > DESKTOP_THUMB_DIMENSIONS_CACHE_MAX) {
      const oldest = dimensionsCache.keys().next().value;
      if (oldest === undefined) break;
      dimensionsCache.delete(oldest);
    }
    return dims;
  }

  function getHost(deviceId: string): HostQueueState {
    let st = hosts.get(deviceId);
    if (!st) {
      st = { active: 0, queue: [], preemptCount: 0, preemptUntil: 0, safetyTimer: null };
      hosts.set(deviceId, st);
    }
    return st;
  }

  function isHostPreempted(host: HostQueueState): boolean {
    return host.preemptCount > 0 && now() < host.preemptUntil;
  }

  function getCachedUrl(deviceId: string, path: string, maxPx = DESKTOP_THUMB_DEFAULT_MAX_PX): string | null {
    const key = makeThumbCacheKey(deviceId, path, maxPx);
    const entry = cache.get(key);
    if (!entry) return null;
    // Refresh LRU recency.
    cache.delete(key);
    cache.set(key, entry);
    return entry.url;
  }

  function putCachedUrl(key: string, url: string, dims?: ImageIntrinsicDimensions | null): void {
    const existing = cache.get(key);
    if (existing) {
      if (existing.url !== url) {
        revokeObjectUrl(existing.url);
      }
      cache.delete(key);
    } else {
      while (cache.size >= cacheMax) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldestEntry = cache.get(oldestKey);
        cache.delete(oldestKey);
        if (oldestEntry) {
          revokeObjectUrl(oldestEntry.url);
        }
      }
    }
    cache.set(key, {
      url,
      refSafe: true,
      ...(dims ? { naturalWidth: dims.width, naturalHeight: dims.height } : {}),
    });
  }

  function cleanupIdleHost(deviceId: string, host: HostQueueState): void {
    if (host.active === 0 && host.queue.length === 0 && host.preemptCount === 0 && !host.safetyTimer) {
      hosts.delete(deviceId);
    }
  }

  function drainHost(deviceId: string): void {
    const host = hosts.get(deviceId);
    if (!host) return;
    while (!isHostPreempted(host) && host.active < concurrencyPerHost && host.queue.length > 0) {
      // LIFO: most recently visible/requested thumbnail goes first.
      const task = host.queue.pop()!;
      if (task.waiters.size === 0) {
        if (inFlightByKey.get(task.key) === task) {
          inFlightByKey.delete(task.key);
        }
        continue;
      }
      task.started = true;
      host.active += 1;

      void Promise.resolve()
        .then(() => task.fetcher())
        .then(
          (res) => {
            const dims = parseThumbResponseDimensions(res, task.path);
            if (dims) {
              recordCachedDimensions(makeChatImageDimensionKey(task.deviceId, task.path), dims.width, dims.height);
            }
            const url = decodeToUrl(res, task.path);
            if (url) {
              putCachedUrl(task.key, url, dims);
            }
            for (const waiter of task.waiters) {
              if (!waiter.settled) {
                waiter.settled = true;
                waiter.resolve(url);
              }
            }
            task.waiters.clear();
          },
          (err: unknown) => {
            for (const waiter of task.waiters) {
              if (!waiter.settled) {
                waiter.settled = true;
                waiter.reject(err);
              }
            }
            task.waiters.clear();
          },
        )
        .finally(() => {
          if (inFlightByKey.get(task.key) === task) {
            inFlightByKey.delete(task.key);
          }
          host.active = Math.max(0, host.active - 1);
          drainHost(deviceId);
          cleanupIdleHost(deviceId, host);
        });
    }
    cleanupIdleHost(deviceId, host);
  }

  function load(req: ChatThumbnailLoadRequest): ChatThumbnailHandle {
    const maxPx = req.maxPx ?? DESKTOP_THUMB_DEFAULT_MAX_PX;
    const key = makeThumbCacheKey(req.deviceId, req.path, maxPx);
    const cached = getCachedUrl(req.deviceId, req.path, maxPx);
    if (cached) {
      return {
        promise: Promise.resolve(cached),
        cancel: () => {},
      };
    }

    const host = getHost(req.deviceId);
    let task = inFlightByKey.get(key);
    if (task) {
      // Promote still-queued single-flight task to the top of the LIFO stack.
      if (!task.started) {
        const idx = host.queue.indexOf(task);
        if (idx >= 0 && idx < host.queue.length - 1) {
          host.queue.splice(idx, 1);
          host.queue.push(task);
        }
      }
    } else {
      task = {
        key,
        deviceId: req.deviceId,
        path: req.path,
        maxPx,
        fetcher: req.fetcher,
        started: false,
        waiters: new Set<TaskWaiter>(),
      };
      inFlightByKey.set(key, task);
      host.queue.push(task);
    }

    const boundTask = task;
    let waiter!: TaskWaiter;
    const promise = new Promise<string | null>((resolve, reject) => {
      waiter = { resolve, reject, settled: false };
      boundTask.waiters.add(waiter);
    });

    const cancel = () => {
      if (waiter.settled) return;
      waiter.settled = true;
      boundTask.waiters.delete(waiter);
      waiter.resolve(null);
      if (!boundTask.started && boundTask.waiters.size === 0) {
        const idx = host.queue.indexOf(boundTask);
        if (idx >= 0) host.queue.splice(idx, 1);
        if (inFlightByKey.get(boundTask.key) === boundTask) {
          inFlightByKey.delete(boundTask.key);
        }
        cleanupIdleHost(req.deviceId, host);
      }
    };

    drainHost(req.deviceId);
    return { promise, cancel };
  }

  function beginPriorityFolderRead(deviceId: string): () => void {
    const host = getHost(deviceId);
    host.preemptCount += 1;
    if (host.preemptCount === 1 || now() >= host.preemptUntil) {
      host.preemptUntil = now() + folderPreemptMaxMs;
      if (host.safetyTimer) {
        clearTimeout(host.safetyTimer);
      }
      host.safetyTimer = setTimeout(() => {
        host.safetyTimer = null;
        host.preemptUntil = 0;
        drainHost(deviceId);
      }, folderPreemptMaxMs);
      unrefTimer(host.safetyTimer);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      endPriorityFolderRead(deviceId);
    };
  }

  function endPriorityFolderRead(deviceId: string): void {
    const host = hosts.get(deviceId);
    if (!host) return;
    if (host.preemptCount > 0) {
      host.preemptCount -= 1;
    }
    if (host.preemptCount === 0) {
      host.preemptUntil = 0;
      if (host.safetyTimer) {
        clearTimeout(host.safetyTimer);
        host.safetyTimer = null;
      }
      drainHost(deviceId);
    }
  }

  async function withPriorityFolderRead<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
    const release = beginPriorityFolderRead(deviceId);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  function trimCache(maxEntries: number): number {
    const cap = Math.max(0, Math.floor(maxEntries));
    let removed = 0;
    while (cache.size > cap) {
      const oldest = cache.entries().next().value as [string, CachedThumbEntry] | undefined;
      if (!oldest) break;
      cache.delete(oldest[0]);
      revokeObjectUrl(oldest[1].url);
      removed += 1;
    }
    return removed;
  }

  function clear(): void {
    for (const entry of cache.values()) {
      revokeObjectUrl(entry.url);
    }
    cache.clear();
    dimensionsCache.clear();
    for (const host of hosts.values()) {
      if (host.safetyTimer) {
        clearTimeout(host.safetyTimer);
        host.safetyTimer = null;
      }
      for (const task of host.queue) {
        for (const waiter of task.waiters) {
          if (!waiter.settled) {
            waiter.settled = true;
            waiter.resolve(null);
          }
        }
        task.waiters.clear();
      }
      host.queue.length = 0;
      host.preemptCount = 0;
      host.preemptUntil = 0;
    }
    inFlightByKey.clear();
    hosts.clear();
  }

  function stats() {
    let active = 0;
    let queued = 0;
    let preemptedHosts = 0;
    for (const host of hosts.values()) {
      active += host.active;
      queued += host.queue.length;
      if (isHostPreempted(host)) preemptedHosts += 1;
    }
    return {
      cacheSize: cache.size,
      inFlightKeys: inFlightByKey.size,
      active,
      queued,
      preemptedHosts,
    };
  }

  return {
    getCachedUrl,
    getCachedDimensions,
    recordCachedDimensions,
    load,
    beginPriorityFolderRead,
    endPriorityFolderRead,
    withPriorityFolderRead,
    trimCache,
    clear,
    stats,
  };
}

const defaultDesktopMediaQueue = createMediaReadQueue();

export const getCachedChatThumbnailUrl = defaultDesktopMediaQueue.getCachedUrl;
export const getCachedChatImageDimensions = defaultDesktopMediaQueue.getCachedDimensions;
export const recordCachedChatImageDimensions = defaultDesktopMediaQueue.recordCachedDimensions;
export const loadCachedChatThumbnail = defaultDesktopMediaQueue.load;
export const beginPriorityFolderRead = defaultDesktopMediaQueue.beginPriorityFolderRead;
export const endPriorityFolderRead = defaultDesktopMediaQueue.endPriorityFolderRead;
export const withPriorityFolderRead = defaultDesktopMediaQueue.withPriorityFolderRead;
export const trimDesktopMediaCache = defaultDesktopMediaQueue.trimCache;
export const clearDesktopMediaCache = defaultDesktopMediaQueue.clear;
export const clearDesktopMediaQueueForTest = defaultDesktopMediaQueue.clear;
export const getDesktopMediaQueueStatsForTest = defaultDesktopMediaQueue.stats;
