/**
 * Unified Hostd Local-RPC Hot-Read & Projection Cache (`hotReadCache.ts`).
 *
 * Eliminates redundant I/O, child-process probes, JSON/SHA-256 hashing, and repeated event
 * projection across 1..N concurrent local/remote clients while enforcing strict zero-staleness
 * invariants:
 *   1. `RevisionHotCache<T>`: single-flight coalescing + revision-stamped LRU + tag invalidation
 *      + late-flight fencing (an older/invalidated flight can NEVER write stale data into cache)
 *      + error non-poisoning + explicit stale-if-error fallback lookup for transient upstream timeouts.
 *   2. `SessionProjectedCache`: live-SSE revision-bound projected head cache (with pos-safe tail
 *      slicing via `sliceCachedEventsPage`) + reference-identity `WeakMap` projection memo for
 *      polling and paginated history reads.
 *   3. `ModelCatalogMemoProxy`: fast `statSync`-metadata-stamped memo + single-flight proxy around
 *      `modelCatalogCache` so hot `agent.models` reads across windows/agents skip repeated `PATH`
 *      scans, 8MB config/binary hashing, and subprocess spawns while invalidating instantaneously
 *      when any harness config file's `(dev, ino, mtimeMs, size)` changes.
 *   4. `QuotaProjectionMemo`: revision-keyed O(1) memo for prioritized `agent.usage` quota bars.
 */
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  normalizeSwitchHarness,
  type AgentModelOption,
  type AgentQuotaBar,
  type ConvEvent,
  type RpcMethods,
} from "@herdr-pocket/protocol";
import { ModelCatalogCache, modelCatalogCache } from "./modelCatalogCache.ts";
import { HOST_SWR_REVISION_WAIT_MS, raceSwrBounded } from "./rpcProbeIsolation.ts";
import { sliceCachedEventsPage, type EventsPageResult } from "./unifloEventsResilience.ts";

/** Default maximum entries retained per `RevisionHotCache` instance. */
export const HOT_READ_CACHE_DEFAULT_MAX_ENTRIES = 256;
/** Maximum projected session heads cached across active live-SSE sessions. */
export const SESSION_PROJECTED_HEAD_MAX_ENTRIES = 64;
/** Live-SSE projected head reuse ceiling (ms); still invalidated immediately on any revision/peer change. */
export const SESSION_PROJECTED_HEAD_LIVE_TTL_MS = 30_000;
/** Hot catalog reuse ceiling (ms) when watched harness config `stat()` metadata is unchanged. */
export const MODEL_CATALOG_HOT_TTL_MS = 60_000;
/** Maximum catalog scopes retained in `ModelCatalogMemoProxy`. */
export const MODEL_CATALOG_PROXY_MAX_SCOPES = 256;
/** Maximum `(quotaRevision, snapshotStamp, harness, model)` memo entries in `QuotaProjectionMemo`. */
export const QUOTA_PROJECTION_MEMO_MAX_ENTRIES = 128;

export interface HotCacheStats {
  hits: number;
  misses: number;
  coalesced: number;
  invalidations: number;
  evictions: number;
}

interface HotCacheEntry<T> {
  value: T;
  revision: string;
  tags: ReadonlySet<string>;
  storedAt: number;
  expiresAt: number;
  epoch: number;
}

interface HotFlightEntry<T> {
  revision: string;
  epoch: number;
  promise: Promise<T>;
}

/**
 * Single-flight coalescing + revision-stamped LRU cache with tag invalidation, late-flight fencing,
 * and opt-in stale-if-error retrieval for transient upstream timeout resilience.
 */
export class RevisionHotCache<T> {
  private readonly entries = new Map<string, HotCacheEntry<T>>();
  private readonly lastGood = new Map<string, { value: T; revision: string; storedAt: number; tags: ReadonlySet<string> }>();
  private readonly flights = new Map<string, HotFlightEntry<T>>();
  private readonly maxEntries: number;
  private readonly now: () => number;
  private epoch = 0;
  private readonly statsData: HotCacheStats = {
    hits: 0,
    misses: 0,
    coalesced: 0,
    invalidations: 0,
    evictions: 0,
  };

  constructor(opts?: { maxEntries?: number; now?: () => number }) {
    this.maxEntries = Math.max(1, Math.floor(opts?.maxEntries ?? HOT_READ_CACHE_DEFAULT_MAX_ENTRIES));
    this.now = opts?.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  stats(): HotCacheStats {
    return { ...this.statsData };
  }

  resetStats(): void {
    this.statsData.hits = 0;
    this.statsData.misses = 0;
    this.statsData.coalesced = 0;
    this.statsData.invalidations = 0;
    this.statsData.evictions = 0;
  }

  drop(key: string): void {
    this.epoch += 1;
    const deleted = this.entries.delete(key);
    this.lastGood.delete(key);
    this.flights.delete(key);
    if (deleted) this.statsData.invalidations += 1;
  }

  invalidateTag(tag: string): void {
    if (!tag) return;
    this.epoch += 1;
    let removed = 0;
    for (const [k, entry] of this.entries) {
      if (entry.tags.has(tag)) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    for (const prev of this.lastGood.values()) {
      if (prev.tags.has(tag)) prev.revision = "";
    }
    // Also detach any in-flight entries so a racing stale read cannot repopulate this tag.
    for (const k of [...this.flights.keys()]) {
      if (k.includes(tag)) this.flights.delete(k);
    }
    if (removed > 0) this.statsData.invalidations += removed;
  }

  invalidateWhere(predicate: (key: string, value: T) => boolean): void {
    this.epoch += 1;
    let removed = 0;
    for (const [k, entry] of this.entries) {
      if (predicate(k, entry.value)) {
        this.entries.delete(k);
        this.lastGood.delete(k);
        this.flights.delete(k);
        removed += 1;
      }
    }
    if (removed > 0) this.statsData.invalidations += removed;
  }

  clear(): void {
    this.epoch += 1;
    const count = this.entries.size;
    this.entries.clear();
    this.lastGood.clear();
    this.flights.clear();
    if (count > 0) this.statsData.invalidations += count;
  }

  /**
   * Returns the most recent successfully loaded value for `key` if stored within `maxAgeMs`.
   * Never used on normal cache hits — strictly for graceful stale-if-error fallback on transient timeouts.
   */
  getStale(key: string, maxAgeMs: number): T | undefined {
    if (maxAgeMs <= 0) return undefined;
    const prev = this.lastGood.get(key);
    if (!prev) return undefined;
    if (this.now() - prev.storedAt > maxAgeMs) {
      this.lastGood.delete(key);
      return undefined;
    }
    return prev.value;
  }

  async getOrLoad(
    key: string,
    opts: {
      revision: string;
      ttlMs: number;
      tags?: readonly string[];
      bypassCache?: boolean;
      staleWhileRevalidateMs?: number;
      swrWaitMs?: number;
    },
    load: () => Promise<T>,
  ): Promise<T> {
    const nowMs = this.now();
    if (!opts.bypassCache && opts.ttlMs > 0) {
      const hit = this.entries.get(key);
      if (hit && hit.revision === opts.revision && nowMs < hit.expiresAt) {
        // Refresh LRU order.
        this.entries.delete(key);
        this.entries.set(key, hit);
        this.statsData.hits += 1;
        return hit.value;
      }
      if (hit && hit.revision !== opts.revision) {
        this.entries.delete(key);
      }
    }

    const swrMaxMs = !opts.bypassCache && opts.staleWhileRevalidateMs && opts.staleWhileRevalidateMs > 0
      ? opts.staleWhileRevalidateMs
      : 0;
    const staleEntry = swrMaxMs > 0 ? this.lastGood.get(key) : undefined;
    const swrCandidate = staleEntry && nowMs - staleEntry.storedAt <= swrMaxMs ? staleEntry : undefined;

    const activeFlight = this.flights.get(key);
    if (!opts.bypassCache && activeFlight && activeFlight.revision === opts.revision) {
      this.statsData.coalesced += 1;
      if (swrCandidate) {
        const waitMs = swrCandidate.revision === opts.revision ? 0 : (opts.swrWaitMs ?? HOST_SWR_REVISION_WAIT_MS);
        return (await raceSwrBounded(activeFlight.promise, swrCandidate.value, waitMs)).value;
      }
      return activeFlight.promise;
    }

    this.statsData.misses += 1;
    const startEpoch = this.epoch;
    const tagSet = new Set<string>(opts.tags ?? []);
    let flight!: HotFlightEntry<T>;
    const promise = Promise.resolve()
      .then(load)
      .then((value) => {
        const storedAt = this.now();
        // Fence: never allow a superseded or invalidated flight to populate the cache.
        if (
          opts.ttlMs > 0 &&
          this.flights.get(key) === flight &&
          this.epoch === startEpoch
        ) {
          this.entries.delete(key);
          this.entries.set(key, {
            value,
            revision: opts.revision,
            tags: tagSet,
            storedAt,
            expiresAt: storedAt + opts.ttlMs,
            epoch: startEpoch,
          });
          while (this.entries.size > this.maxEntries) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined) break;
            this.entries.delete(oldest);
            this.statsData.evictions += 1;
          }
          this.lastGood.delete(key);
          this.lastGood.set(key, { value, revision: opts.revision, storedAt, tags: tagSet });
          while (this.lastGood.size > this.maxEntries) {
            const oldest = this.lastGood.keys().next().value;
            if (oldest === undefined) break;
            this.lastGood.delete(oldest);
          }
        }
        return value;
      })
      .finally(() => {
        if (this.flights.get(key) === flight) {
          this.flights.delete(key);
        }
      });

    flight = { revision: opts.revision, epoch: startEpoch, promise };
    this.flights.set(key, flight);
    if (swrCandidate) {
      const waitMs = swrCandidate.revision === opts.revision ? 0 : (opts.swrWaitMs ?? HOST_SWR_REVISION_WAIT_MS);
      return (await raceSwrBounded(promise, swrCandidate.value, waitMs)).value;
    }
    return promise;
  }
}

type SessionPage = RpcMethods["session.events"]["result"];

interface ProjectedHeadEntry {
  revision: number;
  projectionRev: number;
  limit: number;
  page: SessionPage;
  lineage?: () => boolean;
  at: number;
}

interface ProjectedRefMemoEntry {
  ownerScope: string;
  projectionRev: number;
  projected: ConvEvent[];
}

/**
 * Dual-layer projected-page cache for `SessionRpcReader`:
 * - Layer 1 (Live-SSE head cache): skips upstream read, `observe`, and `project` completely when
 *   `(owner, sub, key, sessionRevision, projectionRev, lineage)` are unchanged within TTL.
 * - Layer 2 (Reference-identity projection memo): even in polling mode or paginated history reads,
 *   skips re-running `PeerTimeline.projectMany` when `source.read()` returns an already-cached
 *   `page.events` array reference for the same `(owner, sub, projectionRev)`.
 */
export class SessionProjectedCache {
  private readonly heads = new Map<string, ProjectedHeadEntry>();
  private readonly refMemo = new WeakMap<readonly ConvEvent[], ProjectedRefMemoEntry>();
  private readonly maxHeads: number;
  private readonly liveTtlMs: number;
  private readonly now: () => number;
  private readonly statsData: HotCacheStats = {
    hits: 0,
    misses: 0,
    coalesced: 0,
    invalidations: 0,
    evictions: 0,
  };

  constructor(opts?: { maxHeads?: number; liveTtlMs?: number; now?: () => number }) {
    this.maxHeads = Math.max(1, Math.floor(opts?.maxHeads ?? SESSION_PROJECTED_HEAD_MAX_ENTRIES));
    this.liveTtlMs = Math.max(0, Math.floor(opts?.liveTtlMs ?? SESSION_PROJECTED_HEAD_LIVE_TTL_MS));
    this.now = opts?.now ?? (() => Date.now());
  }

  stats(): HotCacheStats {
    return { ...this.statsData };
  }

  private headKey(owner: string, sub: string | undefined, sessionKey: string): string {
    return `${owner}\0${sub ?? ""}\0${sessionKey}`;
  }

  getLiveHead(opts: {
    owner: string;
    sub: string | undefined;
    sessionKey: string;
    limit: number;
    revision: number;
    projectionRev: number;
  }): SessionPage | null {
    if (this.liveTtlMs <= 0) return null;
    const key = this.headKey(opts.owner, opts.sub, opts.sessionKey);
    const entry = this.heads.get(key);
    if (!entry) return null;
    if (
      entry.revision !== opts.revision ||
      entry.projectionRev !== opts.projectionRev ||
      (entry.lineage && !entry.lineage()) ||
      this.now() - entry.at >= this.liveTtlMs
    ) {
      this.heads.delete(key);
      return null;
    }
    if (entry.limit < opts.limit && entry.page.more) {
      return null;
    }
    // Refresh LRU order.
    this.heads.delete(key);
    this.heads.set(key, entry);
    this.statsData.hits += 1;
    if (entry.page.events.length <= opts.limit) {
      return entry.page;
    }
    const sliced: EventsPageResult = sliceCachedEventsPage(
      { events: entry.page.events, more: entry.page.more, nextBefore: entry.page.nextBefore ?? null },
      opts.limit,
    );
    return {
      sessionKey: entry.page.sessionKey,
      events: sliced.events,
      more: sliced.more,
      nextBefore: sliced.nextBefore,
    };
  }

  setLiveHead(opts: {
    owner: string;
    sub: string | undefined;
    sessionKey: string;
    limit: number;
    revision: number;
    projectionRev: number;
    page: SessionPage;
    lineage?: () => boolean;
  }): void {
    if (this.liveTtlMs <= 0) return;
    const key = this.headKey(opts.owner, opts.sub, opts.sessionKey);
    const prev = this.heads.get(key);
    // Keep the wider cached head if a narrower read lands for the exact same revision.
    if (
      prev &&
      prev.revision === opts.revision &&
      prev.projectionRev === opts.projectionRev &&
      prev.limit > opts.limit &&
      opts.page.more
    ) {
      return;
    }
    this.heads.delete(key);
    this.heads.set(key, {
      revision: opts.revision,
      projectionRev: opts.projectionRev,
      limit: opts.limit,
      page: opts.page,
      lineage: opts.lineage,
      at: this.now(),
    });
    while (this.heads.size > this.maxHeads) {
      const oldest = this.heads.keys().next().value;
      if (oldest === undefined) break;
      this.heads.delete(oldest);
      this.statsData.evictions += 1;
    }
  }

  getProjectedByRef(
    rawEvents: readonly ConvEvent[],
    ownerScope: string,
    projectionRev: number,
  ): ConvEvent[] | null {
    const memo = this.refMemo.get(rawEvents);
    if (!memo) return null;
    if (memo.ownerScope !== ownerScope || memo.projectionRev !== projectionRev) return null;
    this.statsData.hits += 1;
    return memo.projected;
  }

  setProjectedByRef(
    rawEvents: readonly ConvEvent[],
    ownerScope: string,
    projectionRev: number,
    projected: ConvEvent[],
  ): void {
    this.refMemo.set(rawEvents, { ownerScope, projectionRev, projected });
  }

  invalidateSession(sessionKey: string): void {
    if (!sessionKey) return;
    const suffix = `\0${sessionKey}`;
    for (const key of [...this.heads.keys()]) {
      if (key.endsWith(suffix)) {
        this.heads.delete(key);
        this.statsData.invalidations += 1;
      }
    }
  }

  clear(): void {
    const n = this.heads.size;
    this.heads.clear();
    if (n > 0) this.statsData.invalidations += n;
  }
}

export interface ModelCatalogQueryLike {
  harness: string;
  executable?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  refresh?: boolean;
  waitForFresh?: boolean;
}

export interface ModelCatalogResultLike {
  models: AgentModelOption[];
  inputStamp: string;
  pending?: boolean;
  stale?: boolean;
  error?: string;
}

export interface ModelCatalogReaderLike {
  read(query: ModelCatalogQueryLike): Promise<ModelCatalogResultLike>;
}

function modelConfigInputPaths(harness: string, env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  const codex = env.CODEX_HOME || join(home, ".codex");
  switch (harness) {
    case "claude":
      return [join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json")];
    case "codex":
      return [join(codex, "models_cache.json"), join(codex, "config.toml")];
    case "omp":
      return ["config.yml", "models.yml", "models.json"].map((n) => join(home, ".omp", "agent", n));
    case "pi":
      return [join(home, ".pi", "agent", "models.json")];
    case "opencode":
      return [env.OPENCODE_CONFIG || join(config, "opencode", "opencode.json"), join(config, "opencode", "opencode.jsonc")];
    case "gemini":
      return [join(home, ".gemini", "settings.json")];
    case "antigravity":
      return [join(home, ".gemini", "antigravity-cli", "settings.json")];
    default:
      return [];
  }
}

/** Fast metadata-only stamp (`statSync` dev/ino/ctimeMs/mtimeMs/size) with ZERO file reads or SHA-256 hashing. */
export function computeFastModelConfigStatStamp(harness: string, env: NodeJS.ProcessEnv = process.env): string {
  const paths = modelConfigInputPaths(harness, env);
  if (paths.length === 0) return "none";
  const parts: string[] = [];
  for (const p of paths) {
    try {
      const st = statSync(p, { throwIfNoEntry: false });
      parts.push(st?.isFile() ? `${st.dev}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}` : "absent");
    } catch {
      parts.push("err");
    }
  }
  return parts.join("|");
}

function buildModelCatalogEnvKey(env: NodeJS.ProcessEnv): string {
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (
      /^(?:ANTHROPIC|CLAUDE|CODEX|GOOGLE|GEMINI|OPENAI|OPENCODE|AGY|OMP|PI|XDG|ATMAMIS|ATMA|HERDR_POCKET)_|^(?:PATH|HOME|USERPROFILE|SystemRoot|SYSTEMROOT|LANG|LC_ALL|HTTPS?_PROXY|NO_PROXY)$/.test(
        k,
      )
    ) {
      pairs.push(`${k}=${v ?? ""}`);
    }
  }
  pairs.sort();
  return pairs.join("\0");
}

interface ModelCatalogMemoEntry {
  statStamp: string;
  catalog: ModelCatalogResultLike;
  expiresAt: number;
}

/**
 * Single-flight + `statSync`-metadata-validated proxy around `ModelCatalogCache`.
 * Prevents repeated `PATH` scans, 8MB config/binary SHA-256 hashing, and child-process discovery
 * across agents and windows while immediately invalidating on any config file modification.
 */
export class ModelCatalogMemoProxy implements ModelCatalogReaderLike {
  private readonly upstream: ModelCatalogReaderLike;
  private readonly entries = new Map<string, ModelCatalogMemoEntry>();
  private readonly flights = new Map<string, { statStamp: string; promise: Promise<ModelCatalogResultLike> }>();
  private readonly ttlMs: number;
  private readonly maxScopes: number;
  private readonly now: () => number;
  private readonly statsData: HotCacheStats = {
    hits: 0,
    misses: 0,
    coalesced: 0,
    invalidations: 0,
    evictions: 0,
  };

  constructor(
    upstream: ModelCatalogReaderLike,
    opts?: { ttlMs?: number; maxScopes?: number; now?: () => number },
  ) {
    this.upstream = upstream;
    this.ttlMs = Math.max(0, Math.floor(opts?.ttlMs ?? MODEL_CATALOG_HOT_TTL_MS));
    this.maxScopes = Math.max(1, Math.floor(opts?.maxScopes ?? MODEL_CATALOG_PROXY_MAX_SCOPES));
    this.now = opts?.now ?? (() => Date.now());
  }

  stats(): HotCacheStats {
    return { ...this.statsData };
  }

  invalidate(harness?: string): void {
    if (!harness) {
      const n = this.entries.size;
      this.entries.clear();
      this.flights.clear();
      if (n > 0) this.statsData.invalidations += n;
      return;
    }
    const norm = normalizeSwitchHarness(harness);
    const prefix = `${norm}\0`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        this.statsData.invalidations += 1;
      }
    }
    for (const key of [...this.flights.keys()]) {
      if (key.startsWith(prefix)) this.flights.delete(key);
    }
  }

  async read(query: ModelCatalogQueryLike): Promise<ModelCatalogResultLike> {
    const harness = normalizeSwitchHarness(query.harness);
    const env = query.env ?? process.env;
    const resolvedCwd = resolve(query.cwd || env.HOME || env.USERPROFILE || homedir());
    const scopeKey = `${harness}\0${resolvedCwd}\0${query.executable ?? ""}\0${buildModelCatalogEnvKey(env)}`;
    const statStamp = computeFastModelConfigStatStamp(harness, env);
    const nowMs = this.now();

    if (query.refresh === true) {
      this.entries.delete(scopeKey);
      this.flights.delete(`${scopeKey}\0wait`);
      this.flights.delete(`${scopeKey}\0swr`);
      this.statsData.invalidations += 1;
      this.statsData.misses += 1;
      const fresh = await this.upstream.read(query);
      const afterStamp = computeFastModelConfigStatStamp(harness, env);
      this.store(scopeKey, afterStamp, fresh, this.now());
      return fresh;
    }

    const hit = this.entries.get(scopeKey);
    if (hit && hit.statStamp === statStamp && nowMs < hit.expiresAt && !(query.waitForFresh && hit.catalog.pending)) {
      this.entries.delete(scopeKey);
      this.entries.set(scopeKey, hit);
      this.statsData.hits += 1;
      return {
        ...hit.catalog,
        models: hit.catalog.models.slice(),
      };
    }
    if (hit && hit.statStamp !== statStamp) {
      this.entries.delete(scopeKey);
      this.statsData.invalidations += 1;
    }

    const flightKey = `${scopeKey}\0${query.waitForFresh ? "wait" : "swr"}`;
    const active = this.flights.get(flightKey);
    if (active && active.statStamp === statStamp) {
      this.statsData.coalesced += 1;
      const res = await active.promise;
      return { ...res, models: res.models.slice() };
    }

    this.statsData.misses += 1;
    let flightEntry!: { statStamp: string; promise: Promise<ModelCatalogResultLike> };
    const promise = this.upstream
      .read(query)
      .then((res) => {
        if (this.flights.get(flightKey) === flightEntry && computeFastModelConfigStatStamp(harness, env) === statStamp) {
          this.store(scopeKey, statStamp, res, this.now());
        }
        return res;
      })
      .finally(() => {
        if (this.flights.get(flightKey) === flightEntry) {
          this.flights.delete(flightKey);
        }
      });
    flightEntry = { statStamp, promise };
    this.flights.set(flightKey, flightEntry);
    const out = await promise;
    return { ...out, models: out.models.slice() };
  }

  private store(scopeKey: string, statStamp: string, catalog: ModelCatalogResultLike, nowMs: number): void {
    // Never pin transient `pending: true` SWR placeholders or errors; wait until upstream settles
    // so callers immediately observe newly discovered models once background probing finishes.
    if (catalog.error || catalog.pending) return;
    if (this.ttlMs <= 0) return;
    this.entries.delete(scopeKey);
    this.entries.set(scopeKey, { statStamp, catalog, expiresAt: nowMs + this.ttlMs });
    while (this.entries.size > this.maxScopes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      this.statsData.evictions += 1;
    }
  }
}

/**
 * Revision-keyed O(1) memo for merged/prioritized `agent.usage` quota bars.
 * Avoids re-iterating, deduplicating, and sorting all 12 quota sources on every hot `agent.usage` call.
 */
export class QuotaProjectionMemo {
  private readonly cache = new Map<string, AgentQuotaBar[]>();
  private stamp = "";
  private readonly maxEntries: number;

  constructor(maxEntries = QUOTA_PROJECTION_MEMO_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  getOrCompute(
    revisionStamp: string,
    harness: string | undefined,
    model: string | undefined,
    compute: () => AgentQuotaBar[],
  ): AgentQuotaBar[] {
    if (this.stamp !== revisionStamp) {
      this.cache.clear();
      this.stamp = revisionStamp;
    }
    const key = `${harness ?? ""}\0${model ?? ""}`;
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const computed = compute();
    this.cache.set(key, computed);
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    return computed;
  }

  clear(): void {
    this.cache.clear();
    this.stamp = "";
  }
}

/**
 * Nominal `ModelCatalogCache` subclass backed by `ModelCatalogMemoProxy`, directly assignable to
 * `getAgentModels` / `getHarnessModels` `discovery` without modifying `modelCatalogCache.ts`.
 */
export class CachedModelCatalog extends ModelCatalogCache {
  private readonly proxy: ModelCatalogMemoProxy;

  constructor(
    upstream: ModelCatalogReaderLike = modelCatalogCache,
    opts?: { ttlMs?: number; maxScopes?: number; now?: () => number },
  ) {
    super();
    this.proxy = new ModelCatalogMemoProxy(upstream, opts);
  }

  override read(query: ModelCatalogQueryLike): Promise<ModelCatalogResultLike> {
    return this.proxy.read(query);
  }

  invalidate(harness?: string): void {
    this.proxy.invalidate(harness);
  }

  stats(): HotCacheStats {
    return this.proxy.stats();
  }
}
