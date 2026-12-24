import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { configDir, stateDir } from "@herdr-pocket/update";

/** Shared ACP model option shape persisted in the capability catalog cache. */
export interface AcpCachedModelOption {
  id: string;
  label?: string;
  description?: string;
  isDefault?: boolean;
  thinkingLevels?: string[];
  reasoning?: boolean;
}

/** Subdirectory storing atomic per-harness ACP model & thinking-level capability caches. */
export const ACP_CATALOG_DISK_CACHE_DIR_NAME = "acp-catalog-cache";
/** Version stamp for serialized ACP capability cache payloads on disk. */
const ACP_CATALOG_DISK_CACHE_SCHEMA_VERSION = 1;
/** Default upper bound on cached models per harness when caller omits a limit. */
const ACP_CATALOG_DEFAULT_MAX_MODELS = 2048;
/** Owner-only POSIX permissions for state directories and serialized cache files. */
const CACHE_PRIVATE_DIR_MODE = 0o700;
const CACHE_PRIVATE_FILE_MODE = 0o600;

/** Heavy ACP harnesses whose cold startup unpacks large runtime bundles (e.g. ~1 GB). */
export const ACP_HEAVY_HARNESS_IDS: ReadonlySet<string> = new Set(["antigravity"]);
/** Background-only cold probe budget for heavy ACP harnesses (never blocks UI fastScan). */
export const ACP_HEAVY_HARNESS_PROBE_TIMEOUT_MS = 90_000;
/** Minimum interval between automatic background re-probes for heavy harnesses / fresh disk caches. */
export const ACP_AUTO_REPROBE_INTERVAL_MS = 5 * 60 * 1000;
/** Initial exponential backoff delay after a failed background ACP probe. */
export const ACP_PROBE_FAILURE_BACKOFF_BASE_MS = 30_000;
/** Maximum exponential backoff cap after consecutive failed background ACP probes. */
export const ACP_PROBE_FAILURE_BACKOFF_MAX_MS = 10 * 60 * 1000;
/** Exponential shift cap preventing integer overflow on long failure streaks. */
const MAX_BACKOFF_EXPONENT = 10;

export interface AcpCatalogDiskCacheEntry {
  readonly schemaVersion: number;
  readonly harnessId: string;
  readonly updatedAt: number;
  readonly version?: string;
  readonly supportsEffort?: boolean;
  readonly models: AcpCachedModelOption[];
}

export interface AcpProbeThrottleState {
  lastAttemptAt: number;
  lastSuccessAt: number;
  consecutiveFailures: number;
  nextRetryAt: number;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Returns true when the given harness ID requires heavy background probe budgeting & throttling. */
export function isHeavyAcpHarness(harnessId: string): boolean {
  return ACP_HEAVY_HARNESS_IDS.has(harnessId.trim().toLowerCase());
}

/** Resolves the per-probe RPC/spawn deadline for a harness (heavy harnesses get a longer background budget). */
export function resolveAcpProbeTimeoutMs(
  harnessId: string,
  baseTimeoutMs: number,
  heavyTimeoutMs = ACP_HEAVY_HARNESS_PROBE_TIMEOUT_MS,
): number {
  return isHeavyAcpHarness(harnessId) ? Math.max(baseTimeoutMs, heavyTimeoutMs) : baseTimeoutMs;
}

/** Computes bounded exponential failure backoff (`base * 2^(failures - 1)`, clamped to `maxMs`). */
export function resolveAcpProbeFailureBackoffMs(
  consecutiveFailures: number,
  baseMs = ACP_PROBE_FAILURE_BACKOFF_BASE_MS,
  maxMs = ACP_PROBE_FAILURE_BACKOFF_MAX_MS,
): number {
  if (consecutiveFailures <= 0 || baseMs <= 0 || maxMs <= 0) return 0;
  const shift = Math.min(consecutiveFailures - 1, MAX_BACKOFF_EXPONENT);
  return Math.min(maxMs, baseMs * (2 ** shift));
}

/**
 * Decides whether an automatic background re-probe should be skipped to prevent cold-start storms.
 * Explicit user `refresh: true` probes always bypass this throttle.
 */
export function shouldSkipBackgroundAcpReprobe(opts: {
  now: number;
  isHeavy: boolean;
  throttle?: AcpProbeThrottleState;
  diskUpdatedAt?: number;
  hasDiskModels: boolean;
  autoReprobeIntervalMs: number;
}): boolean {
  const { now, isHeavy, throttle, diskUpdatedAt, hasDiskModels, autoReprobeIntervalMs } = opts;
  if (throttle && throttle.nextRetryAt > now) return true;
  if (autoReprobeIntervalMs <= 0) return false;
  if (throttle && throttle.lastAttemptAt > 0 && now - throttle.lastAttemptAt < autoReprobeIntervalMs) {
    return isHeavy || hasDiskModels;
  }
  if (isHeavy && hasDiskModels && typeof diskUpdatedAt === "number" && diskUpdatedAt > 0) {
    if (now - diskUpdatedAt < autoReprobeIntervalMs) return true;
  }
  return false;
}

/**
 * Sanitizes a single model option entry read from disk or live session handshakes.
 */
export function sanitizeAcpCachedModelOption(raw: unknown): AcpCachedModelOption | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = nonEmptyString(rec.id);
  if (!id) return null;
  const label = nonEmptyString(rec.label) ?? id;
  const description = nonEmptyString(rec.description);
  const isDefault = rec.isDefault === true ? true : undefined;
  const reasoning = typeof rec.reasoning === "boolean" ? rec.reasoning : undefined;
  let thinkingLevels: string[] | undefined;
  if (Array.isArray(rec.thinkingLevels)) {
    const clean = rec.thinkingLevels
      .map((v) => (typeof v === "string" ? v.trim().toLowerCase() : ""))
      .filter(Boolean);
    thinkingLevels = [...new Set(clean)];
  }
  return {
    id,
    label,
    ...(description ? { description } : {}),
    ...(isDefault ? { isDefault: true } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
  };
}

/**
 * Merges newly observed live ACP models & thinkingLevels into an existing cached catalog.
 * Invariant: NEVER overwrites a non-empty existing model list with an empty `incoming` list.
 */
export function mergeAcpModelOptions(
  existing: readonly AcpCachedModelOption[] | undefined,
  incoming: readonly AcpCachedModelOption[] | undefined,
  limit = ACP_CATALOG_DEFAULT_MAX_MODELS,
): AcpCachedModelOption[] {
  const cleanExisting: AcpCachedModelOption[] = [];
  const existingById = new Map<string, AcpCachedModelOption>();
  for (const item of existing ?? []) {
    const clean = sanitizeAcpCachedModelOption(item);
    if (!clean || existingById.has(clean.id)) continue;
    existingById.set(clean.id, clean);
    cleanExisting.push(clean);
  }
  const cleanIncoming: AcpCachedModelOption[] = [];
  const incomingSeen = new Set<string>();
  for (const item of incoming ?? []) {
    const clean = sanitizeAcpCachedModelOption(item);
    if (!clean || incomingSeen.has(clean.id)) continue;
    incomingSeen.add(clean.id);
    cleanIncoming.push(clean);
  }
  if (cleanIncoming.length === 0) return cleanExisting.slice(0, limit);

  const incomingHasDefault = cleanIncoming.some((m) => m.isDefault === true);
  const merged: AcpCachedModelOption[] = [];
  const emitted = new Set<string>();

  for (const item of cleanIncoming) {
    if (merged.length >= limit) break;
    const prev = existingById.get(item.id);
    const thinkingLevels =
      item.thinkingLevels !== undefined
        ? (item.thinkingLevels.length > 0 ? item.thinkingLevels : prev?.thinkingLevels ?? item.thinkingLevels)
        : prev?.thinkingLevels;
    const reasoning = item.reasoning !== undefined ? item.reasoning : prev?.reasoning;
    const description = item.description ?? prev?.description;
    const label = item.label && item.label !== item.id ? item.label : (prev?.label ?? item.label ?? item.id);
    const isDefault = item.isDefault === true ? true : (!incomingHasDefault && prev?.isDefault === true ? true : undefined);
    merged.push({
      id: item.id,
      label,
      ...(description ? { description } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
    });
    emitted.add(item.id);
  }

  for (const prev of cleanExisting) {
    if (merged.length >= limit) break;
    if (emitted.has(prev.id)) continue;
    const { isDefault: _oldDefault, ...rest } = prev;
    merged.push(incomingHasDefault ? rest : prev);
    emitted.add(prev.id);
  }
  return merged;
}

/** Builds a compact deterministic signature for detecting meaningful catalog/thinking updates. */
export function acpCatalogSnapshotSignature(
  models: readonly AcpCachedModelOption[] | undefined,
  supportsEffort?: boolean,
  version?: string,
): string {
  const parts = (models ?? []).map(
    (m) => `${m.id}|${m.label ?? ""}|${m.isDefault ? "1" : "0"}|${m.thinkingLevels ? m.thinkingLevels.join(",") : "-"}`,
  );
  return `${version ?? ""}#${supportsEffort === undefined ? "" : supportsEffort ? "1" : "0"}#${parts.join(";")}`;
}

/**
 * Resolves the per-harness atomic capability cache path under `HERDR_POCKET_HOME`
 * (when explicitly configured) or the host state directory (`stateDir(env)`).
 */
export function resolveAcpCatalogCachePath(
  harnessId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const safeId = harnessId.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "_") || "unknown";
  const baseDir = env.HERDR_POCKET_HOME?.trim() ? configDir(env) : stateDir(env);
  return join(baseDir, ACP_CATALOG_DISK_CACHE_DIR_NAME, `${safeId}.json`);
}

/** Reads a validated per-harness ACP capability snapshot from disk, or returns `null` when absent/invalid. */
export function readAcpCatalogDiskCache(
  harnessId: string,
  env: NodeJS.ProcessEnv = process.env,
  limit = ACP_CATALOG_DEFAULT_MAX_MODELS,
): AcpCatalogDiskCacheEntry | null {
  try {
    const cachePath = resolveAcpCatalogCachePath(harnessId, env);
    if (!existsSync(cachePath)) return null;
    const parsed: unknown = JSON.parse(readFileSync(cachePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.schemaVersion !== ACP_CATALOG_DISK_CACHE_SCHEMA_VERSION) return null;
    if (!Array.isArray(obj.models) || obj.models.length === 0) return null;
    const models: AcpCachedModelOption[] = [];
    const seen = new Set<string>();
    for (const item of obj.models) {
      if (models.length >= limit) break;
      const clean = sanitizeAcpCachedModelOption(item);
      if (!clean || seen.has(clean.id)) continue;
      seen.add(clean.id);
      models.push(clean);
    }
    if (models.length === 0) return null;
    const updatedAt =
      typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
        ? obj.updatedAt
        : 0;
    const version = nonEmptyString(obj.version);
    const supportsEffort = typeof obj.supportsEffort === "boolean" ? obj.supportsEffort : undefined;
    return {
      schemaVersion: ACP_CATALOG_DISK_CACHE_SCHEMA_VERSION,
      harnessId: nonEmptyString(obj.harnessId) ?? harnessId,
      updatedAt,
      ...(version ? { version } : {}),
      ...(supportsEffort !== undefined ? { supportsEffort } : {}),
      models,
    };
  } catch {
    return null;
  }
}

/** Atomically persists a probed ACP harness capability catalog (`tmp` + `renameSync`) with owner-only permissions. */
export function writeAcpCatalogDiskCache(
  harnessId: string,
  entry: { models: readonly AcpCachedModelOption[]; supportsEffort?: boolean; version?: string; updatedAt?: number },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!Array.isArray(entry.models) || entry.models.length === 0) return;
  try {
    const cachePath = resolveAcpCatalogCachePath(harnessId, env);
    const dir = dirname(cachePath);
    mkdirSync(dir, { recursive: true, mode: CACHE_PRIVATE_DIR_MODE });
    const sanitized: AcpCachedModelOption[] = [];
    const seen = new Set<string>();
    for (const item of entry.models) {
      if (sanitized.length >= ACP_CATALOG_DEFAULT_MAX_MODELS) break;
      const clean = sanitizeAcpCachedModelOption(item);
      if (!clean || seen.has(clean.id)) continue;
      seen.add(clean.id);
      sanitized.push(clean);
    }
    if (sanitized.length === 0) return;
    const payload: AcpCatalogDiskCacheEntry = {
      schemaVersion: ACP_CATALOG_DISK_CACHE_SCHEMA_VERSION,
      harnessId: harnessId.trim().toLowerCase(),
      updatedAt: entry.updatedAt ?? Date.now(),
      ...(entry.version ? { version: entry.version } : {}),
      ...(entry.supportsEffort !== undefined ? { supportsEffort: entry.supportsEffort } : {}),
      models: sanitized,
    };
    const serialized = JSON.stringify(payload, null, 2);
    const tmpPath = `${cachePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: CACHE_PRIVATE_FILE_MODE });
    try {
      renameSync(tmpPath, cachePath);
    } catch {
      writeFileSync(cachePath, serialized, { encoding: "utf8", mode: CACHE_PRIVATE_FILE_MODE });
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // ignore best-effort temp cleanup
      }
    }
  } catch {
    // Disk cache persistence is best-effort and must never fail live discovery.
  }
}

export interface AcpSavedSessionRecord {
  sessionKey: string;
  cwd: string;
  harness: string;
  sessionId: string;
  approxBytes?: number;
  imageCount?: number;
  turnCount?: number;
  updatedAt?: number;
}

/** Loads persisted ACP session mappings from disk, dropping invalid entries safely. */
export function loadAcpSavedSessions<T extends AcpSavedSessionRecord = AcpSavedSessionRecord>(filePath: string): T[] {
  try {
    if (!existsSync(filePath)) return [];
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!Array.isArray(parsed)) return [];
    const out: T[] = [];
    for (const raw of parsed) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const sessionKey = nonEmptyString(item.sessionKey);
      const cwd = nonEmptyString(item.cwd);
      const harness = nonEmptyString(item.harness);
      const sessionId = nonEmptyString(item.sessionId);
      if (!sessionKey || !cwd || !isAbsolute(cwd) || !harness || !sessionId) continue;
      const approxBytes = typeof item.approxBytes === "number" && Number.isFinite(item.approxBytes) && item.approxBytes >= 0 ? Math.round(item.approxBytes) : undefined;
      const imageCount = typeof item.imageCount === "number" && Number.isFinite(item.imageCount) && item.imageCount >= 0 ? Math.round(item.imageCount) : undefined;
      const turnCount = typeof item.turnCount === "number" && Number.isFinite(item.turnCount) && item.turnCount >= 0 ? Math.round(item.turnCount) : undefined;
      const updatedAt = typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) && item.updatedAt > 0 ? Math.round(item.updatedAt) : undefined;
      out.push({
        sessionKey,
        cwd,
        harness,
        sessionId,
        ...(approxBytes !== undefined ? { approxBytes } : {}),
        ...(imageCount !== undefined ? { imageCount } : {}),
        ...(turnCount !== undefined ? { turnCount } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      } as T);
    }
    return out;
  } catch {
    return [];
  }
}

/** Builds a fast-scan harness snapshot hydrated with any non-empty disk-cached models/effort metadata. */
export function buildFastScanHarnessSnapshot<T extends {
  id: string;
  label: string;
  command: string;
  args: string[];
  available: boolean;
  probeStatus?: string;
  supportsModelSelect: boolean;
  supportsSessionResume: boolean;
  version?: string;
  supportsEffort?: boolean;
  models?: AcpCachedModelOption[];
}>(
  base: { id: string; label: string; command: string; args: string[] },
  diskCached: AcpCatalogDiskCacheEntry | null,
): T {
  return {
    ...base,
    available: true,
    probeStatus: "installed",
    supportsModelSelect: true,
    supportsSessionResume: true,
    ...(diskCached?.version ? { version: diskCached.version } : {}),
    ...(diskCached?.supportsEffort !== undefined ? { supportsEffort: diskCached.supportsEffort } : {}),
    ...(diskCached?.models.length ? { models: diskCached.models } : {}),
  } as T;
}

/** Computes merged catalog info & change flag when passively absorbing a live ACP session handshake. */
export function mergeAbsorbedSessionCatalog<T extends {
  id: string;
  label: string;
  command: string;
  args: string[];
  available: boolean;
  probeStatus?: string;
  supportsModelSelect: boolean;
  supportsSessionResume: boolean;
  version?: string;
  supportsEffort?: boolean;
  models?: AcpCachedModelOption[];
}>(opts: {
  config: { id: string; label?: string; command: string; args?: readonly string[] };
  prevInfo?: T;
  diskCached: AcpCatalogDiskCacheEntry | null;
  observed: readonly AcpCachedModelOption[];
  hasThoughtOption: boolean;
  hasConfigOptions: boolean;
  canSelect: boolean;
  canResume: boolean;
  sessionVersion?: string;
  maxModels: number;
}): { nextInfo: T; changed: boolean } | null {
  const { config, prevInfo, diskCached, observed, hasThoughtOption, hasConfigOptions, canSelect, canResume, sessionVersion, maxModels } = opts;
  if (observed.length === 0) return null;
  const existingModels = prevInfo?.models?.length ? prevInfo.models : diskCached?.models;
  const mergedModels = mergeAcpModelOptions(existingModels, observed, maxModels);
  if (mergedModels.length === 0) return null;
  const anyLevels = mergedModels.some((m) => (m.thinkingLevels?.length ?? 0) > 0);
  const allEmpty = mergedModels.every((m) => m.thinkingLevels !== undefined && m.thinkingLevels.length === 0);
  const supportsEffort = (hasThoughtOption || anyLevels)
    ? true
    : ((hasConfigOptions && !hasThoughtOption) || allEmpty)
      ? false
      : (prevInfo?.supportsEffort ?? diskCached?.supportsEffort);
  const version = sessionVersion ?? prevInfo?.version ?? diskCached?.version;
  const nextInfo = {
    id: config.id,
    label: prevInfo?.label ?? config.label ?? config.id,
    command: prevInfo?.command ?? config.command,
    args: prevInfo?.args ? [...prevInfo.args] : [...(config.args ?? [])],
    available: true,
    probeStatus: "installed",
    supportsModelSelect: canSelect || mergedModels.length > 0,
    supportsSessionResume: canResume || prevInfo?.supportsSessionResume || false,
    ...(version ? { version } : {}),
    ...(supportsEffort !== undefined ? { supportsEffort } : {}),
    models: mergedModels,
  } as T;
  const prevSig = acpCatalogSnapshotSignature(existingModels, prevInfo?.supportsEffort ?? diskCached?.supportsEffort, prevInfo?.version ?? diskCached?.version);
  const nextSig = acpCatalogSnapshotSignature(mergedModels, supportsEffort, version);
  return { nextInfo, changed: !prevInfo || prevSig !== nextSig };
}

/** Atomically persists ACP session mappings to disk with owner-only permissions. */
export function persistAcpSavedSessions(filePath: string, sessions: readonly AcpSavedSessionRecord[]): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: CACHE_PRIVATE_DIR_MODE });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(sessions, null, 2), { encoding: "utf8", mode: CACHE_PRIVATE_FILE_MODE });
  renameSync(tmpPath, filePath);
}

