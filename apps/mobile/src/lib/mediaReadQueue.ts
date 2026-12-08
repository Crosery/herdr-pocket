/**
 * Priority-aware, concurrency-capped mobile media thumbnail scheduler, 96-entry data-URI LRU cache,
 * folder-read preemption barrier, and 64-entry directory SWR cache.
 *
 * Kept dependency-free (type-only protocol imports) so Expo Metro, TypeScript, and Node unit tests
 * execute the exact same scheduler logic.
 */

import type { RpcResult } from "@herdr-pocket/protocol";

/** Max concurrent passive thumbnail RPCs per host on mobile links (4G/5G/Wi-Fi). */
export const MOBILE_THUMB_CONCURRENCY_PER_HOST = 2;
/** Max cached thumbnail data URIs retained across list recycling (LRU evicted). */
export const MOBILE_THUMB_CACHE_MAX = 96;
/** Max remembered missing thumbnail keys to prevent repeated failed RPCs. */
export const MOBILE_THUMB_MISSING_MAX = 256;
/** Default thumbnail longest-edge pixel budget requested from hostd on mobile. */
export const MOBILE_THUMB_DEFAULT_MAX_PX = 480;
/** Per-request RPC timeout (ms) for mobile inline chat thumbnails. */
export const MOBILE_THUMB_RPC_TIMEOUT_MS = 18_000;
/** Safety ceiling (ms) for folder-read preemption so mobile thumbnails never starve forever. */
export const MOBILE_FOLDER_PREEMPT_MAX_MS = 2_500;
/** Max cached directory listings retained across mobile folder navigation (LRU). */
export const MOBILE_DIR_SWR_CACHE_MAX = 64;
/** Max age (ms) for serving a cached mobile directory listing immediately before silent refresh. */
export const MOBILE_DIR_SWR_TTL_MS = 60_000;

export type MobileThumbReadResponse = Pick<RpcResult<"files.read">, "base64" | "mime" | "thumbnail">;
export type MobileDirListing = RpcResult<"files.list">;

export interface MobileThumbLoadRequest {
  deviceId: string;
  path: string;
  maxPx?: number;
  fetcher: () => Promise<MobileThumbReadResponse>;
}

export interface MobileThumbHandle {
  promise: Promise<string | null>;
  cancel: () => void;
}

export interface MobileMediaReadQueueOptions {
  concurrencyPerHost?: number;
  cacheMax?: number;
  missingMax?: number;
  folderPreemptMaxMs?: number;
  now?: () => number;
}

interface MobileTaskWaiter {
  resolve: (uri: string | null) => void;
  reject: (err: unknown) => void;
  settled: boolean;
}

interface MobileQueuedTask {
  key: string;
  deviceId: string;
  path: string;
  maxPx: number;
  fetcher: () => Promise<MobileThumbReadResponse>;
  started: boolean;
  waiters: Set<MobileTaskWaiter>;
}

interface MobileHostState {
  active: number;
  queue: MobileQueuedTask[];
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

function makeMobileThumbKey(deviceId: string, path: string, maxPx: number): string {
  return `${deviceId}\u0000${path}\u0000${maxPx}`;
}

export function createMobileMediaReadQueue(opts: MobileMediaReadQueueOptions = {}) {
  const concurrencyPerHost = Math.max(1, Math.floor(opts.concurrencyPerHost ?? MOBILE_THUMB_CONCURRENCY_PER_HOST));
  const cacheMax = Math.max(1, Math.floor(opts.cacheMax ?? MOBILE_THUMB_CACHE_MAX));
  const missingMax = Math.max(1, Math.floor(opts.missingMax ?? MOBILE_THUMB_MISSING_MAX));
  const folderPreemptMaxMs = Math.max(1, Math.floor(opts.folderPreemptMaxMs ?? MOBILE_FOLDER_PREEMPT_MAX_MS));
  const now = opts.now ?? Date.now;

  const cache = new Map<string, string>();
  const missing = new Set<string>();
  const inFlightByKey = new Map<string, MobileQueuedTask>();
  const hosts = new Map<string, MobileHostState>();

  function getHost(deviceId: string): MobileHostState {
    let st = hosts.get(deviceId);
    if (!st) {
      st = { active: 0, queue: [], preemptCount: 0, preemptUntil: 0, safetyTimer: null };
      hosts.set(deviceId, st);
    }
    return st;
  }

  function isHostPreempted(host: MobileHostState): boolean {
    return host.preemptCount > 0 && now() < host.preemptUntil;
  }

  function getCachedUri(deviceId: string, path: string, maxPx = MOBILE_THUMB_DEFAULT_MAX_PX): string | null {
    const key = makeMobileThumbKey(deviceId, path, maxPx);
    const hit = cache.get(key);
    if (!hit) return null;
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }

  function putCachedUri(key: string, uri: string): void {
    missing.delete(key);
    if (cache.has(key)) {
      cache.delete(key);
    } else {
      while (cache.size >= cacheMax) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }
    cache.set(key, uri);
  }

  function isKnownMissing(deviceId: string, path: string, maxPx = MOBILE_THUMB_DEFAULT_MAX_PX): boolean {
    return missing.has(makeMobileThumbKey(deviceId, path, maxPx));
  }

  function markMissingKey(key: string): void {
    if (missing.has(key)) {
      missing.delete(key);
    } else {
      while (missing.size >= missingMax) {
        const oldest = missing.keys().next().value;
        if (oldest === undefined) break;
        missing.delete(oldest);
      }
    }
    missing.add(key);
  }

  function markMissing(deviceId: string, path: string, maxPx = MOBILE_THUMB_DEFAULT_MAX_PX): void {
    markMissingKey(makeMobileThumbKey(deviceId, path, maxPx));
  }

  function cleanupIdleHost(deviceId: string, host: MobileHostState): void {
    if (host.active === 0 && host.queue.length === 0 && host.preemptCount === 0 && !host.safetyTimer) {
      hosts.delete(deviceId);
    }
  }

  function drainHost(deviceId: string): void {
    const host = hosts.get(deviceId);
    if (!host) return;
    while (!isHostPreempted(host) && host.active < concurrencyPerHost && host.queue.length > 0) {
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
            const uri = res.base64 && res.mime ? `data:${res.mime};base64,${res.base64}` : null;
            if (uri) {
              putCachedUri(task.key, uri);
            } else {
              markMissingKey(task.key);
            }
            for (const waiter of task.waiters) {
              if (!waiter.settled) {
                waiter.settled = true;
                waiter.resolve(uri);
              }
            }
            task.waiters.clear();
          },
          (err: unknown) => {
            markMissingKey(task.key);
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

  function load(req: MobileThumbLoadRequest): MobileThumbHandle {
    const maxPx = req.maxPx ?? MOBILE_THUMB_DEFAULT_MAX_PX;
    const key = makeMobileThumbKey(req.deviceId, req.path, maxPx);
    const cached = getCachedUri(req.deviceId, req.path, maxPx);
    if (cached) {
      return {
        promise: Promise.resolve(cached),
        cancel: () => {},
      };
    }
    if (missing.has(key)) {
      return {
        promise: Promise.resolve(null),
        cancel: () => {},
      };
    }

    const host = getHost(req.deviceId);
    let task = inFlightByKey.get(key);
    if (task) {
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
        waiters: new Set<MobileTaskWaiter>(),
      };
      inFlightByKey.set(key, task);
      host.queue.push(task);
    }

    const boundTask = task;
    let waiter!: MobileTaskWaiter;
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

  function beginMobileFolderPriority(deviceId: string): () => void {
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
      endMobileFolderPriority(deviceId);
    };
  }

  function endMobileFolderPriority(deviceId: string): void {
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

  async function withMobileFolderPriority<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
    const release = beginMobileFolderPriority(deviceId);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  function clear(): void {
    cache.clear();
    missing.clear();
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
      missingSize: missing.size,
      inFlightKeys: inFlightByKey.size,
      active,
      queued,
      preemptedHosts,
    };
  }

  return {
    getCachedUri,
    isKnownMissing,
    markMissing,
    load,
    beginMobileFolderPriority,
    endMobileFolderPriority,
    withMobileFolderPriority,
    clear,
    stats,
  };
}

function normalizeMobileDirCwd(cwd: string | undefined): string {
  if (!cwd) return "";
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  return trimmed.replace(/[\\/]+$/, "") || "/";
}

function normalizeMobileDirRel(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
}

export function makeMobileDirSwrKey(
  deviceId: string,
  cwd: string | undefined,
  path: string,
  showHidden: boolean,
): string {
  return `${deviceId}\u0000${normalizeMobileDirCwd(cwd)}\u0000${normalizeMobileDirRel(path)}\u0000${showHidden ? 1 : 0}`;
}

export interface MobileDirSwrCache {
  get: (key: string, nowMs?: number) => MobileDirListing | undefined;
  set: (key: string, listing: MobileDirListing, nowMs?: number) => void;
  delete: (key: string) => void;
  invalidateWorkspacePath: (
    deviceId: string,
    cwd: string | undefined,
    relPath: string,
    opts?: { includeDescendants?: boolean },
  ) => void;
  clear: () => void;
  size: () => number;
}

export function createMobileDirSwrCache(
  maxEntries = MOBILE_DIR_SWR_CACHE_MAX,
  ttlMs = MOBILE_DIR_SWR_TTL_MS,
): MobileDirSwrCache {
  const cap = Math.max(1, Math.floor(maxEntries));
  const ttl = Math.max(1, Math.floor(ttlMs));
  const entries = new Map<string, { at: number; listing: MobileDirListing }>();

  return {
    get(key, nowMs = Date.now()) {
      const hit = entries.get(key);
      if (!hit) return undefined;
      if (nowMs - hit.at >= ttl) {
        entries.delete(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, hit);
      return hit.listing;
    },
    set(key, listing, nowMs = Date.now()) {
      if (entries.has(key)) {
        entries.delete(key);
      } else {
        while (entries.size >= cap) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          entries.delete(oldest);
        }
      }
      entries.set(key, { at: nowMs, listing });
    },
    delete(key) {
      entries.delete(key);
    },
    invalidateWorkspacePath(deviceId, cwd, relPath, opts) {
      const prefix = `${deviceId}\u0000${normalizeMobileDirCwd(cwd)}\u0000`;
      const normPath = normalizeMobileDirRel(relPath);
      const descendantPrefix = normPath ? `${normPath}/` : "";
      for (const key of [...entries.keys()]) {
        if (!key.startsWith(prefix)) continue;
        const parts = key.split("\u0000");
        const cachedPath = parts[2] ?? "";
        if (
          cachedPath === normPath ||
          (opts?.includeDescendants && (normPath === "" || cachedPath.startsWith(descendantPrefix)))
        ) {
          entries.delete(key);
        }
      }
    },
    clear() {
      entries.clear();
    },
    size() {
      return entries.size;
    },
  };
}

const defaultMobileMediaQueue = createMobileMediaReadQueue();

export const getCachedMobileThumbnailUri = defaultMobileMediaQueue.getCachedUri;
export const isMobileThumbnailKnownMissing = defaultMobileMediaQueue.isKnownMissing;
export const markMobileThumbnailMissing = defaultMobileMediaQueue.markMissing;
export const loadCachedMobileThumbnail = defaultMobileMediaQueue.load;
export const beginMobileFolderPriority = defaultMobileMediaQueue.beginMobileFolderPriority;
export const endMobileFolderPriority = defaultMobileMediaQueue.endMobileFolderPriority;
export const withMobileFolderPriority = defaultMobileMediaQueue.withMobileFolderPriority;
export const clearMobileMediaQueueForTest = defaultMobileMediaQueue.clear;
export const getMobileMediaQueueStatsForTest = defaultMobileMediaQueue.stats;

export const sharedMobileDirSwrCache = createMobileDirSwrCache();
