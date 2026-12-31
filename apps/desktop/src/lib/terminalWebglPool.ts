export const MAX_WEBGL_POOL = 14;
export const MAX_DESKTOP_ACTIVE_WEBGL_POOL = 2;
export const MAX_MOBILE_WEBGL_POOL = 2;
export const MAX_LINUX_WEBKIT_WEBGL_POOL = 2;
export const MAX_IDLE_WARM_SLOTS = 1;
export const IDLE_WARM_DECAY_MS = 3_000;
const LINUX_WEBKIT_IDLE_DECAY_MS = 3_000;

/**
 * Identifies Linux WebKit2GTK (Tauri desktop on Linux) where WebKitWebProcess retains large
 * glibc [heap] arenas and GPU/WebGL2 backing stores aggressively.
 */
export function isLinuxWebKitUserAgent(uaOverride?: string, platformOverride?: string): boolean {
  try {
    const nav = typeof navigator !== "undefined" ? navigator : undefined;
    const ua = uaOverride ?? (typeof nav?.userAgent === "string" ? nav.userAgent : "");
    const plat = platformOverride ?? (typeof nav?.platform === "string" ? nav.platform : "");
    const isLinux = /\bLinux\b/i.test(ua) || /\bLinux\b/i.test(plat);
    const isMobile = /Android|iPhone|iPad|iPod|Mobile|OpenHarmony|HarmonyOS|ArkWeb/i.test(ua);
    const isWebKit = /AppleWebKit/i.test(ua) && !/(?:Chrome|Chromium|Edg|CriOS)\//i.test(ua);
    return isLinux && !isMobile && isWebKit;
  } catch {
    return false;
  }
}

/**
 * Mobile / H5 / HarmonyOS GPUs hit context limits at 2–4 WebGL contexts, and Linux WebKit2GTK
 * retains large GPU/heap allocations per WebGL2 terminal context; keep macOS/Windows desktop
 * `MAX_WEBGL_POOL = 14` while capping mobile and Linux WebKit2GTK to <= 2.
 */
export function resolveWebglPoolLimit(): number {
  try {
    const nav = typeof navigator !== "undefined" ? navigator : undefined;
    const ua = typeof nav?.userAgent === "string" ? nav.userAgent : "";
    const isMobileUa = /Android|iPhone|iPad|iPod|Mobile|OpenHarmony|HarmonyOS|ArkWeb/i.test(ua);
    const win = typeof window !== "undefined" ? window : undefined;
    const narrowViewport = typeof win?.innerWidth === "number" && win.innerWidth > 0 && win.innerWidth <= 820;
    const coarsePointer = Boolean(win?.matchMedia?.("(pointer: coarse)")?.matches);
    const maxTouch = typeof nav?.maxTouchPoints === "number" ? nav.maxTouchPoints : 0;
    if (isMobileUa || (coarsePointer && narrowViewport) || (maxTouch > 0 && narrowViewport)) {
      return MAX_MOBILE_WEBGL_POOL;
    }
    if (isLinuxWebKitUserAgent(ua)) {
      return MAX_LINUX_WEBKIT_WEBGL_POOL;
    }
  } catch {
    // ignore environment probe failures
  }
  return MAX_WEBGL_POOL;
}

/**
 * Phase A memory-slimming ceiling for live desktop terminal WebGL2 contexts (`<= 2` active contexts
 * across macOS, Windows, Linux, and Mobile) so background tabs release GPU VRAM promptly.
 */
export function resolveDesktopActiveWebglLimit(): number {
  return Math.min(MAX_DESKTOP_ACTIVE_WEBGL_POOL, resolveWebglPoolLimit());
}

export function resolveIdleWarmWebglCap(activeCount: number, linuxWebKit = isLinuxWebKitUserAgent()): number {
  if (linuxWebKit || activeCount === 0) return 0;
  return Math.min(MAX_IDLE_WARM_SLOTS, Math.max(1, resolveWebglPoolLimit() - 1));
}

interface WebglPoolEntry {
  key: symbol;
  active: boolean;
  lastTouched: number;
  evict: () => void;
}

const pool = new Map<symbol, WebglPoolEntry>();
const pendingEvictTimers = new Map<symbol, ReturnType<typeof setTimeout>>();
const idleDecayTimers = new Map<symbol, ReturnType<typeof setTimeout>>();
let touchSeq = 0;

function cancelIdleDecay(key: symbol): void {
  const timer = idleDecayTimers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    idleDecayTimers.delete(key);
  }
}

function pruneExcessWarmSlots(maxIdleOverride?: number): void {
  const inactive: WebglPoolEntry[] = [];
  let activeCount = 0;
  for (const entry of pool.values()) {
    if (entry.active) activeCount += 1;
    else inactive.push(entry);
  }
  const maxIdle = maxIdleOverride !== undefined ? Math.max(0, Math.floor(maxIdleOverride)) : resolveIdleWarmWebglCap(activeCount);
  if (inactive.length <= maxIdle) return;
  inactive.sort((a, b) => a.lastTouched - b.lastTouched);
  const toEvict = inactive.slice(0, inactive.length - maxIdle);
  for (const victim of toEvict) {
    pool.delete(victim.key);
    cancelIdleDecay(victim.key);
    victim.evict();
  }
}

/** Returns the number of currently active or warm WebGL2 terminal contexts tracked by the pool. */
export function getActiveWebglPoolCount(): number {
  return pool.size;
}

export interface AcquireWebglSlotOptions {
  /** Optional tighter ceiling (e.g. `resolveDesktopActiveWebglLimit()` <= 2) for desktop VRAM slimming. */
  maxSlots?: number;
}

export interface MarkWebglInactiveOptions {
  /** Override idle warm slot cap on decay (pass `0` to release hidden tab VRAM completely). */
  maxIdleSlots?: number;
  /** Override decay delay in ms before pruning inactive slots. */
  decayMs?: number;
}

/**
 * Acquires or reactivates a slot in the warm WebGL2 LRU pool.
 * Evicts inactive LRU entries asynchronously on overflow so click-to-paint is never blocked by `addon.dispose()`.
 */
export function acquireWebglSlot(key: symbol, evict: () => void, options?: AcquireWebglSlotOptions): boolean {
  const existing = pool.get(key);
  if (existing) {
    existing.active = true;
    existing.lastTouched = ++touchSeq;
    existing.evict = evict;
    cancelIdleDecay(key);
    return true;
  }

  const baseLimit = resolveWebglPoolLimit();
  const limit =
    options?.maxSlots !== undefined && Number.isFinite(options.maxSlots)
      ? Math.min(baseLimit, Math.max(1, Math.floor(options.maxSlots)))
      : baseLimit;
  while (pool.size >= limit) {
    let victim: WebglPoolEntry | null = null;
    for (const entry of pool.values()) {
      if (entry.active) continue;
      if (!victim || entry.lastTouched < victim.lastTouched) {
        victim = entry;
      }
    }
    if (!victim) {
      const pendingTimer = pendingEvictTimers.get(key);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        pendingEvictTimers.delete(key);
        evict();
      }
      return false;
    }
    pool.delete(victim.key);
    cancelIdleDecay(victim.key);
    const victimKey = victim.key;
    const victimEvict = victim.evict;
    const oldTimer = pendingEvictTimers.get(victimKey);
    if (oldTimer !== undefined) clearTimeout(oldTimer);
    const timer = setTimeout(() => {
      if (pendingEvictTimers.get(victimKey) === timer) {
        pendingEvictTimers.delete(victimKey);
      }
      if (!pool.has(victimKey)) {
        victimEvict();
      }
    }, 0);
    pendingEvictTimers.set(victimKey, timer);
  }

  const canceled = pendingEvictTimers.get(key);
  if (canceled !== undefined) {
    clearTimeout(canceled);
    pendingEvictTimers.delete(key);
  }

  pool.set(key, {
    key,
    active: true,
    lastTouched: ++touchSeq,
    evict,
  });
  return true;
}

/** Marks a terminal's WebGL2 context as background-warm so switching back is fast while releasing hidden VRAM on decay. */
export function markWebglSlotInactive(key: symbol, options?: MarkWebglInactiveOptions): void {
  const entry = pool.get(key);
  if (!entry) return;
  entry.active = false;
  entry.lastTouched = ++touchSeq;
  cancelIdleDecay(key);
  const decayMs =
    options?.decayMs !== undefined && Number.isFinite(options.decayMs)
      ? Math.max(0, Math.floor(options.decayMs))
      : isLinuxWebKitUserAgent()
        ? LINUX_WEBKIT_IDLE_DECAY_MS
        : IDLE_WARM_DECAY_MS;
  const maxIdleOverride = options?.maxIdleSlots;
  const timer = setTimeout(() => {
    idleDecayTimers.delete(key);
    const cur = pool.get(key);
    if (!cur || cur.active) return;
    pruneExcessWarmSlots(maxIdleOverride);
  }, decayMs);
  (timer as { unref?: () => void }).unref?.();
  idleDecayTimers.set(key, timer);
}

/** Immediately removes a terminal's slot from the pool (on unmount or underlay DOM fallback). */
export function releaseWebglSlot(key: symbol): void {
  cancelIdleDecay(key);
  const pending = pendingEvictTimers.get(key);
  if (pending !== undefined) {
    clearTimeout(pending);
    pendingEvictTimers.delete(key);
  }
  pool.delete(key);
}

/**
 * Releases all inactive warm WebGL2 contexts when the desktop window is hidden/minimized,
 * freeing GPU VRAM and allowing macOS/laptop GPUs to drop into low-power idle states.
 * Active visible terminals remain intact; hidden terminals re-acquire WebGL in O(1) on return.
 */
export function releaseInactiveWebglOnHide(): number {
  const victims: WebglPoolEntry[] = [];
  for (const entry of pool.values()) {
    if (!entry.active) victims.push(entry);
  }
  for (const victim of victims) {
    pool.delete(victim.key);
    cancelIdleDecay(victim.key);
    const pending = pendingEvictTimers.get(victim.key);
    if (pending !== undefined) {
      clearTimeout(pending);
      pendingEvictTimers.delete(victim.key);
    }
    victim.evict();
  }
  return victims.length;
}

/** Clears pool state for deterministic unit tests. */
export function resetWebglPoolForTest(): void {
  for (const timer of idleDecayTimers.values()) {
    clearTimeout(timer);
  }
  idleDecayTimers.clear();
  for (const timer of pendingEvictTimers.values()) {
    clearTimeout(timer);
  }
  pendingEvictTimers.clear();
  pool.clear();
  touchSeq = 0;
}
