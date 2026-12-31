/**
 * Client store for real-time public upstream model pricing & leaderboard sync.
 *
 * - Strictly enforces HTTPS + allowlisted public upstream hosts (SSRF guard) + timeouts.
 * - Persists synced snapshots in localStorage with bounded TTL for instant warm boot.
 * - Gracefully degrades to cached snapshot or built-in offline catalog when offline.
 */

import { useSyncExternalStore } from "react";
import {
  MODEL_PRICING_CACHE_TTL_MS,
  MODEL_PRICING_FETCH_TIMEOUT_MS,
  MODEL_PRICING_MAX_PAYLOAD_BYTES,
  PUBLIC_PRICING_UPSTREAMS,
  createBuiltinPricingCatalogSnapshot,
  mergePricingCatalogs,
  parseModelsDevPricingPayload,
  parseOpenRouterModelsPayload,
  validatePublicPricingUpstreamUrl,
  type ModelPricingCatalogSnapshot,
  type ModelPricingEntry,
  type PricingUpstreamSourceId,
  type UpstreamSyncSourceState,
} from "@herdr-pocket/protocol";

const STORAGE_KEY = "herdr-pocket-model-pricing-v1";
const STORAGE_VERSION = 1;
/** Cap persisted entries so localStorage stays compact (< 250 KB). */
const MAX_PERSISTED_ENTRIES = 260;

export interface ModelPricingStoreSnapshot {
  catalog: ModelPricingCatalogSnapshot;
  syncing: boolean;
  lastError: string | null;
}

interface PersistedPricingPayload {
  version: number;
  syncedAt: number;
  sources: Record<PricingUpstreamSourceId, UpstreamSyncSourceState>;
  entries: ModelPricingEntry[];
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const listeners = new Set<() => void>();
let currentState: ModelPricingStoreSnapshot = loadInitialState();
let inflightSync: Promise<ModelPricingStoreSnapshot> | null = null;

function notify(): void {
  for (const fn of listeners) fn();
}

function setState(next: ModelPricingStoreSnapshot): void {
  currentState = next;
  notify();
}

function isValidPersistedEntry(raw: unknown): raw is ModelPricingEntry {
  if (!raw || typeof raw !== "object") return false;
  const e = raw as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    e.id.length > 0 &&
    typeof e.name === "string" &&
    typeof e.vendor === "string" &&
    typeof e.inputPerM === "number" &&
    Number.isFinite(e.inputPerM) &&
    typeof e.outputPerM === "number" &&
    Number.isFinite(e.outputPerM)
  );
}

function readCachedCatalog(): ModelPricingCatalogSnapshot | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedPricingPayload>;
    if (
      parsed.version !== STORAGE_VERSION ||
      typeof parsed.syncedAt !== "number" ||
      !Number.isFinite(parsed.syncedAt) ||
      !Array.isArray(parsed.entries)
    ) {
      return null;
    }
    const entries = parsed.entries.filter(isValidPersistedEntry);
    if (entries.length === 0) return null;
    const sources: Record<PricingUpstreamSourceId, UpstreamSyncSourceState> = {
      "models.dev": parsed.sources?.["models.dev"] ?? {
        source: "models.dev",
        ok: false,
        count: 0,
        fetchedAt: null,
      },
      openrouter: parsed.sources?.openrouter ?? {
        source: "openrouter",
        ok: false,
        count: 0,
        fetchedAt: null,
      },
    };
    return {
      entries,
      sources,
      syncedAt: parsed.syncedAt,
      mode: "cached",
    };
  } catch {
    return null;
  }
}

function persistCatalog(catalog: ModelPricingCatalogSnapshot): void {
  if (typeof localStorage === "undefined" || !catalog.syncedAt) return;
  try {
    const compactEntries = catalog.entries.slice(0, MAX_PERSISTED_ENTRIES);
    const payload: PersistedPricingPayload = {
      version: STORAGE_VERSION,
      syncedAt: catalog.syncedAt,
      sources: catalog.sources,
      entries: compactEntries,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Storage quota or private browsing mode: keep in-memory state only.
  }
}

function loadInitialState(): ModelPricingStoreSnapshot {
  const cached = readCachedCatalog();
  return {
    catalog: cached ?? createBuiltinPricingCatalogSnapshot(),
    syncing: false,
    lastError: null,
  };
}

/** Returns true if the active catalog has never been synced or is older than the TTL. */
export function isPricingCatalogStale(
  catalog: ModelPricingCatalogSnapshot,
  nowMs: number = Date.now(),
): boolean {
  if (!catalog.syncedAt) return true;
  return nowMs - catalog.syncedAt > MODEL_PRICING_CACHE_TTL_MS;
}

async function fetchJsonWithGuard(
  rawUrl: string,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const checked = validatePublicPricingUpstreamUrl(rawUrl);
  if (!checked.ok) {
    return { ok: false, error: `拦截非法上游地址 (${checked.reason})` };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(checked.url.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}` };
    }
    const lenHeader = response.headers?.get?.("content-length");
    if (lenHeader && Number(lenHeader) > MODEL_PRICING_MAX_PAYLOAD_BYTES) {
      return { ok: false, error: "响应体积超限" };
    }
    const text = await response.text();
    if (text.length > MODEL_PRICING_MAX_PAYLOAD_BYTES) {
      return { ok: false, error: "响应体积超限" };
    }
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { ok: false, error: "请求超时" };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export interface SyncPricingOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  nowMs?: number;
  urls?: Partial<Record<PricingUpstreamSourceId, string>>;
}

/**
 * Fetches live public model prices (input / output / cache read / cache write) and real-time
 * benchmark leaderboards from allowlisted public upstreams, falling back gracefully on error.
 */
export async function syncModelPricingFromUpstream(
  opts?: SyncPricingOptions,
): Promise<ModelPricingStoreSnapshot> {
  if (inflightSync && !opts?.fetchImpl && !opts?.urls) {
    return inflightSync;
  }

  const fetchImpl: FetchLike = opts?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = opts?.timeoutMs ?? MODEL_PRICING_FETCH_TIMEOUT_MS;
  const nowMs = opts?.nowMs ?? Date.now();
  const modelsDevUrl = opts?.urls?.["models.dev"] ?? PUBLIC_PRICING_UPSTREAMS["models.dev"];
  const openRouterUrl = opts?.urls?.openrouter ?? PUBLIC_PRICING_UPSTREAMS.openrouter;

  setState({ ...currentState, syncing: true, lastError: null });

  let job!: Promise<ModelPricingStoreSnapshot>;
  job = (async (): Promise<ModelPricingStoreSnapshot> => {
    try {
      const [mdRes, orRes] = await Promise.all([
        fetchJsonWithGuard(modelsDevUrl, fetchImpl, timeoutMs),
        fetchJsonWithGuard(openRouterUrl, fetchImpl, timeoutMs),
      ]);

      const mdEntries = mdRes.ok ? parseModelsDevPricingPayload(mdRes.data, nowMs) : [];
      const orEntries = orRes.ok ? parseOpenRouterModelsPayload(orRes.data, nowMs) : [];

      const sources: Record<PricingUpstreamSourceId, UpstreamSyncSourceState> = {
        "models.dev": mdRes.ok && mdEntries.length > 0
          ? { source: "models.dev", ok: true, count: mdEntries.length, fetchedAt: nowMs }
          : {
              source: "models.dev",
              ok: false,
              count: 0,
              fetchedAt: currentState.catalog.sources["models.dev"]?.fetchedAt ?? null,
              error: mdRes.ok ? "未解析到有效价格条目" : mdRes.error,
            },
        openrouter: orRes.ok && orEntries.length > 0
          ? { source: "openrouter", ok: true, count: orEntries.length, fetchedAt: nowMs }
          : {
              source: "openrouter",
              ok: false,
              count: 0,
              fetchedAt: currentState.catalog.sources.openrouter?.fetchedAt ?? null,
              error: orRes.ok ? "未解析到有效模型条目" : orRes.error,
            },
      };

      const anySuccess = sources["models.dev"].ok || sources.openrouter.ok;
      if (!anySuccess) {
        const failedSnap: ModelPricingStoreSnapshot = {
          catalog: {
            ...currentState.catalog,
            sources,
          },
          syncing: false,
          lastError: "上游同步失败，已回退离线内置价目表",
        };
        setState(failedSnap);
        return failedSnap;
      }

      const merged = mergePricingCatalogs({
        modelsDev: mdEntries,
        openRouter: orEntries,
        sources,
        syncedAt: nowMs,
        mode: "live",
      });
      persistCatalog(merged);

      const partialErr =
        !sources["models.dev"].ok
          ? `models.dev 不可达（${sources["models.dev"].error ?? "失败"}），已采用 OpenRouter + 内置表`
          : !sources.openrouter.ok
            ? `OpenRouter 不可达（${sources.openrouter.error ?? "失败"}），已采用 models.dev + 内置表`
            : null;

      const nextSnap: ModelPricingStoreSnapshot = {
        catalog: merged,
        syncing: false,
        lastError: partialErr,
      };
      setState(nextSnap);
      return nextSnap;
    } finally {
      if (inflightSync === job) inflightSync = null;
    }
  })();

  if (!opts?.fetchImpl && !opts?.urls) inflightSync = job;
  return job;
}

export function getModelPricingStoreSnapshot(): ModelPricingStoreSnapshot {
  return currentState;
}

export function resetModelPricingStoreForTest(): void {
  inflightSync = null;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  currentState = {
    catalog: createBuiltinPricingCatalogSnapshot(),
    syncing: false,
    lastError: null,
  };
  notify();
}

export function useModelPricingCatalog(): ModelPricingStoreSnapshot {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    () => currentState,
    () => currentState,
  );
}
