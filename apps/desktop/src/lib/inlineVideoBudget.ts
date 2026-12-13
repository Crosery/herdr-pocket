import { isLinuxWebKitUserAgent } from "./terminalWebglPool";

/** Maximum concurrent inline chat `<video>` pipelines on Linux WebKit2GTK (GStreamer / EGL budget). */
export const INLINE_VIDEO_MAX_ACTIVE_LINUX = 4;
/** Maximum concurrent inline chat `<video>` pipelines on macOS / Windows / Chromium. */
export const INLINE_VIDEO_MAX_ACTIVE_DEFAULT = 8;
/** IntersectionObserver rootMargin around the viewport for mounting/unmounting inline video cards. */
export const INLINE_VIDEO_INTERSECT_ROOT_MARGIN = "200px 0px";
/** Bounded LRU capacity for lightweight captured JPEG poster thumbnails retained after `<video>` unmounts. */
export const INLINE_VIDEO_POSTER_CACHE_MAX = 24;
/** Maximum longest-edge pixels when capturing an inline video poster frame to canvas. */
export const INLINE_VIDEO_POSTER_MAX_PX = 480;
/** JPEG encode quality for captured inline video poster frames. */
export const INLINE_VIDEO_POSTER_JPEG_QUALITY = 0.72;

export function resolveInlineVideoMaxActive(userAgent?: string, platform?: string): number {
  return isLinuxWebKitUserAgent(userAgent, platform)
    ? INLINE_VIDEO_MAX_ACTIVE_LINUX
    : INLINE_VIDEO_MAX_ACTIVE_DEFAULT;
}

export interface InlineVideoMountInput {
  hasIntersectionObserver: boolean;
  isInViewport: boolean;
  isDocumentVisible: boolean;
  memoryPressureHard: boolean;
  hasLoopbackPending: boolean;
  slotGranted: boolean;
  statusGone: boolean;
  hasSrc: boolean;
}

/**
 * Pure policy deciding whether an inline chat video card should mount a live `<video>` element.
 * - In SSR / test runtimes without `IntersectionObserver`, preserves immediate `<video>` markup.
 * - In real browser / WebKit2GTK / WKWebView runtimes, strictly requires viewport visibility,
 *   visible document, no hard memory pressure, settled local loopback URL (preventing double
 *   `pocket-local://` + `127.0.0.1` pipeline creation), and an active pool slot.
 */
export function resolveInlineVideoMountDecision(input: InlineVideoMountInput): boolean {
  if (input.statusGone || !input.hasSrc) return false;
  if (!input.hasIntersectionObserver) return true;
  if (!input.isInViewport) return false;
  if (!input.isDocumentVisible) return false;
  if (input.memoryPressureHard) return false;
  if (input.hasLoopbackPending) return false;
  return input.slotGranted;
}

export interface InlineVideoSlotPool {
  acquire: (id: string, onEvict: () => void) => boolean;
  release: (id: string) => void;
  evictAll: () => void;
  activeCount: () => number;
  has: (id: string) => boolean;
}

/**
 * Bounded LRU pool limiting how many inline chat `<video>` media pipelines may be mounted at once.
 * When the active set reaches `maxActive`, the least-recently-acquired card is evicted first so
 * GStreamer / AVPlayer / GPU decoder pipelines stay O(1) bounded regardless of chat history length.
 */
export function createInlineVideoSlotPool(maxActive: number): InlineVideoSlotPool {
  const cap = Math.max(1, Math.floor(maxActive));
  const active = new Map<string, () => void>();

  function acquire(id: string, onEvict: () => void): boolean {
    if (active.has(id)) {
      active.delete(id);
      active.set(id, onEvict);
      return true;
    }
    while (active.size >= cap) {
      const oldest = active.entries().next().value as [string, () => void] | undefined;
      if (!oldest) break;
      active.delete(oldest[0]);
      try {
        oldest[1]();
      } catch {
        // ignore eviction callback errors from unmounted components
      }
    }
    active.set(id, onEvict);
    return true;
  }

  function release(id: string): void {
    active.delete(id);
  }

  function evictAll(): void {
    const callbacks = [...active.values()];
    active.clear();
    for (const cb of callbacks) {
      try {
        cb();
      } catch {
        // ignore eviction callback errors
      }
    }
  }

  return {
    acquire,
    release,
    evictAll,
    activeCount: () => active.size,
    has: (id: string) => active.has(id),
  };
}

export const inlineVideoSlotPool = createInlineVideoSlotPool(resolveInlineVideoMaxActive());

const posterCache = new Map<string, string>();

export function getCachedInlineVideoPoster(key: string): string | null {
  const hit = posterCache.get(key);
  if (!hit) return null;
  posterCache.delete(key);
  posterCache.set(key, hit);
  return hit;
}

export function setCachedInlineVideoPoster(key: string, dataUrl: string): void {
  if (!key || !dataUrl) return;
  if (posterCache.has(key)) posterCache.delete(key);
  posterCache.set(key, dataUrl);
  while (posterCache.size > INLINE_VIDEO_POSTER_CACHE_MAX) {
    const oldest = posterCache.keys().next().value;
    if (oldest === undefined) break;
    posterCache.delete(oldest);
  }
}

export function clearInlineVideoPosterCache(): void {
  posterCache.clear();
}

export function getInlineVideoPosterCacheSize(): number {
  return posterCache.size;
}
