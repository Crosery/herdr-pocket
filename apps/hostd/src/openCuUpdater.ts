/**
 * Upstream OpenCU (`Daily-AC/opencu`, MIT) latest-version discovery and
 * idle-safe managed auto-updater for Herdr Pocket `hostd`.
 *
 * - Official-first multi-source version discovery (GitHub Releases + npm) with
 *   bounded TTL cache, single-flight dedup, failure exponential backoff, and
 *   strict stable semver validation (rejects prereleases & malformed tags).
 * - Session safety gate: never disrupts active OpenCU sessions (`activeSessionCount() > 0`
 *   defers swap until idle) and never overwrites user-managed `system` installs.
 */

import http from "node:http";
import https from "node:https";
import type { LogLevel, RpcResult } from "@herdr-pocket/protocol";
import {
  OPENCU_ALLOWED_METADATA_HOSTS,
  assertAllowedUpstreamUrl,
  compareOpenCuVersions,
  isLoopbackOriginUrl,
  normalizeStrictStableSemver,
} from "./openCuLaunch.ts";

export {
  OPENCU_ALLOWED_METADATA_HOSTS,
  OPENCU_ALLOWED_RELEASE_DOWNLOAD_HOSTS,
  OPENCU_PURE_SWIFT_MIN_VERSION,
  OPENCU_STAGED_SMOKE_TIMEOUT_MS,
  assertAllowedUpstreamUrl,
  assertNoSymlinkPath,
  compareOpenCuVersions,
  isLoopbackOriginUrl,
  normalizeStrictStableSemver,
  parseStrictStableSemver,
  parseVerificationJson,
  readOpenCuManifestMetadata,
  resolveContainedRootPath,
  resolveOfficialGithubReleaseChecksums,
  resolveOpenCuLaunchStrategy,
  runStagedOpenCuSmokeCheck,
  verifyStagedOpenCuEngineIntegrity,
  withTargetDirInstallLock,
  type OpenCuLaunchResolutionInput,
  type OpenCuLaunchResolutionResult,
  type OpenCuRootManifestMetadata,
  type OpenCuVerificationDigest,
  type StagedSmokeExecResult,
} from "./openCuLaunch.ts";

/** Default verified official upstream version used when `"latest"` is requested while offline. */
export const OPENCU_DEFAULT_INSTALL_VERSION = "0.9.5";
/** Bounded TTL cache duration for upstream release version lookups (6 hours). */
export const OPENCU_UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1_000;
/** Periodic background check cadence for managed OpenCU auto-updates (6 hours). */
export const OPENCU_AUTO_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1_000;
/** Initial non-blocking delay after hostd boot before the first background upstream check (45 seconds). */
export const OPENCU_AUTO_UPDATE_INITIAL_DELAY_MS = 45_000;
/** Exponential failure backoff base after consecutive upstream lookup failures (60 seconds). */
export const OPENCU_UPDATE_BACKOFF_BASE_MS = 60_000;
/** Upper cap for exponential failure backoff (6 hours). */
export const OPENCU_UPDATE_BACKOFF_MAX_MS = 6 * 60 * 60 * 1_000;
/** Maximum exponent applied in exponential backoff (`2^6`). */
export const OPENCU_UPDATE_BACKOFF_MAX_EXPONENT = 6;
/** Network request timeout for upstream release metadata queries (12 seconds). */
export const OPENCU_UPDATE_FETCH_TIMEOUT_MS = 12_000;
/** Deferred swap retry interval when an active OpenCU session prevents immediate swap (30 seconds). */
export const OPENCU_IDLE_RETRY_DELAY_MS = 30_000;
/** Maximum allowed HTTP redirects during metadata fetch. */
const OPENCU_META_MAX_REDIRECTS = 3;
/** Maximum allowed metadata response body size in bytes (512 KiB). */
const OPENCU_META_MAX_BODY_BYTES = 512 * 1024;
/** Error marker thrown when an OpenCU session starts mid-download before atomic swap. */
export const OPENCU_SWAP_DEFERRED_ERROR_CODE = "SWAP_DEFERRED_ACTIVE_SESSION";

export const OPENCU_OFFICIAL_GITHUB_RELEASE_API = "https://api.github.com/repos/Daily-AC/opencu/releases/latest";
export const OPENCU_OFFICIAL_NPM_LATEST_URLS = [
  "https://registry.npmjs.org/%40z10%2Fopencu/latest",
  "https://registry.npmmirror.com/%40z10%2Fopencu/latest",
] as const;

export interface OpenCuLatestVersionResult {
  version: string;
  source: "github" | "npm" | "cache";
  checkedAt: number;
}

export class OpenCuVersionCache {
  cached: { version: string; source: "github" | "npm"; checkedAt: number } | null = null;
  inflight: Promise<OpenCuLatestVersionResult | null> | null = null;
  failures = 0;
  nextAllowedAt = 0;

  reset(): void {
    this.cached = null;
    this.inflight = null;
    this.failures = 0;
    this.nextAllowedAt = 0;
  }
}

export const SHARED_OPENCU_VERSION_CACHE = new OpenCuVersionCache();

export interface OpenCuVersionDiscoveryDeps {
  fetchJsonFn?: (url: string, timeoutMs?: number) => Promise<unknown>;
  githubReleaseApiUrl?: string;
  npmLatestUrls?: readonly string[];
  timeoutMs?: number;
  ttlMs?: number;
  nowFn?: () => number;
  bypassCache?: boolean;
  cache?: OpenCuVersionCache;
}

function fetchTrustedJsonOnce(
  urlStr: string,
  timeoutMs: number,
  allowLoopback: boolean,
  redirectsLeft = OPENCU_META_MAX_REDIRECTS,
): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    let parsed: URL;
    try {
      parsed = assertAllowedUpstreamUrl(urlStr, { allowLoopback, allowedHosts: OPENCU_ALLOWED_METADATA_HOSTS });
    } catch (err) {
      reject(err);
      return;
    }
    const mod = parsed.protocol === "https:" ? https : http;
    let settled = false;
    const finish = (err: Error | null, data?: unknown) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolvePromise(data);
    };
    const req = mod.request(
      parsed,
      {
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": "herdr-pocket-hostd/opencu-updater" },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const loc = res.headers.location;
        if ([301, 302, 303, 307, 308].includes(status) && loc && redirectsLeft > 0) {
          res.resume();
          try {
            const nextAllowLoopback = allowLoopback && isLoopbackOriginUrl(urlStr);
            fetchTrustedJsonOnce(new URL(loc, urlStr).toString(), timeoutMs, nextAllowLoopback, redirectsLeft - 1).then(
              (v) => finish(null, v),
              (e) => finish(e instanceof Error ? e : new Error(String(e))),
            );
          } catch (e) {
            finish(e instanceof Error ? e : new Error(String(e)));
          }
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          finish(new Error(`HTTP ${status} fetching ${urlStr}`));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buf.byteLength;
          if (bytes > OPENCU_META_MAX_BODY_BYTES) {
            req.destroy(new Error("UPSTREAM_META_TOO_LARGE"));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          try {
            finish(null, JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (e) {
            finish(e instanceof Error ? e : new Error(String(e)));
          }
        });
        res.on("error", (err) => finish(err));
      },
    );
    req.on("timeout", () => req.destroy(new Error(`UPSTREAM_META_TIMEOUT after ${timeoutMs}ms`)));
    req.on("error", (err) => finish(err));
    req.end();
  });
}

function extractGithubStableVersion(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const rec = payload as Record<string, unknown>;
  if (rec.draft === true || rec.prerelease === true || typeof rec.tag_name !== "string") return null;
  return normalizeStrictStableSemver(rec.tag_name);
}

function extractNpmStableVersion(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const rec = payload as Record<string, unknown>;
  return typeof rec.version === "string" ? normalizeStrictStableSemver(rec.version) : null;
}

export async function resolveLatestOpenCuUpstreamVersion(
  deps?: OpenCuVersionDiscoveryDeps,
): Promise<OpenCuLatestVersionResult | null> {
  const cache = deps?.cache ?? SHARED_OPENCU_VERSION_CACHE;
  const nowFn = deps?.nowFn ?? Date.now;
  const now = nowFn();
  const ttlMs = Math.max(1, deps?.ttlMs ?? OPENCU_UPDATE_CHECK_TTL_MS);

  if (!deps?.bypassCache && cache.cached && now - cache.cached.checkedAt < ttlMs) {
    return { version: cache.cached.version, source: "cache", checkedAt: cache.cached.checkedAt };
  }
  if (!deps?.bypassCache && cache.nextAllowedAt > now) {
    return cache.cached ? { version: cache.cached.version, source: "cache", checkedAt: cache.cached.checkedAt } : null;
  }
  if (cache.inflight) return cache.inflight;

  const customEndpoints = Boolean(deps?.githubReleaseApiUrl || deps?.npmLatestUrls);
  const timeoutMs = Math.max(200, deps?.timeoutMs ?? OPENCU_UPDATE_FETCH_TIMEOUT_MS);
  const fetchJson = deps?.fetchJsonFn ?? ((u: string, t = timeoutMs) => fetchTrustedJsonOnce(u, t, customEndpoints));
  const githubUrl = deps?.githubReleaseApiUrl ?? OPENCU_OFFICIAL_GITHUB_RELEASE_API;
  const npmUrls = deps?.npmLatestUrls ?? OPENCU_OFFICIAL_NPM_LATEST_URLS;

  const task = (async (): Promise<OpenCuLatestVersionResult | null> => {
    const candidates: Array<{ version: string; source: "github" | "npm" }> = [];
    const probeJson = async (url: string): Promise<unknown | null> => {
      try {
        assertAllowedUpstreamUrl(url, { allowLoopback: customEndpoints, allowedHosts: OPENCU_ALLOWED_METADATA_HOSTS });
        return await fetchJson(url, timeoutMs);
      } catch {
        return null;
      }
    };

    const ghVer = extractGithubStableVersion(await probeJson(githubUrl));
    if (ghVer) candidates.push({ version: ghVer, source: "github" });

    for (const npmUrl of npmUrls) {
      const npmVer = extractNpmStableVersion(await probeJson(npmUrl));
      if (npmVer) {
        candidates.push({ version: npmVer, source: "npm" });
        break;
      }
    }

    const checkedAt = nowFn();
    if (candidates.length === 0) {
      cache.failures += 1;
      const exp = Math.min(OPENCU_UPDATE_BACKOFF_MAX_EXPONENT, Math.max(0, cache.failures - 1));
      cache.nextAllowedAt = checkedAt + Math.min(OPENCU_UPDATE_BACKOFF_MAX_MS, OPENCU_UPDATE_BACKOFF_BASE_MS * 2 ** exp);
      return null;
    }

    candidates.sort((a, b) => compareOpenCuVersions(b.version, a.version));
    const best = candidates[0]!;
    cache.failures = 0;
    cache.nextAllowedAt = 0;
    cache.cached = { version: best.version, source: best.source, checkedAt };
    return { version: best.version, source: best.source, checkedAt };
  })();

  cache.inflight = task;
  try {
    return await task;
  } finally {
    if (cache.inflight === task) cache.inflight = null;
  }
}

export async function resolveTargetOpenCuInstallVersion(
  requestedVersion: string | undefined,
  deps?: OpenCuVersionDiscoveryDeps,
): Promise<{ version: string; resolvedFromLatest: boolean }> {
  const raw = requestedVersion?.trim();
  if (!raw || raw.toLowerCase() === "latest") {
    const latest = await resolveLatestOpenCuUpstreamVersion(deps);
    return { version: latest?.version ?? OPENCU_DEFAULT_INSTALL_VERSION, resolvedFromLatest: true };
  }
  const strict = normalizeStrictStableSemver(raw);
  if (!strict) {
    throw new Error(`INVALID_VERSION: OpenCU version "${raw}" must be a stable semver (X.Y.Z) or "latest"`);
  }
  return { version: strict, resolvedFromLatest: false };
}

export function getCachedOpenCuLatestVersion(cache: OpenCuVersionCache = SHARED_OPENCU_VERSION_CACHE): string | undefined {
  return cache.cached?.version;
}

export interface OpenCuAutoUpdateInstallSnapshot {
  installed: boolean;
  source: "managed" | "system" | "none";
  version?: string;
  androidReady: boolean;
}

export interface OpenCuAutoUpdaterOptions {
  isEnabled: () => boolean;
  activeSessionCount: () => number;
  discoverRuntime: () => OpenCuAutoUpdateInstallSnapshot;
  installRuntime: (opts: {
    version: string;
    force?: boolean;
    includeAndroid?: boolean;
    canCommitSwap?: () => boolean;
  }) => Promise<RpcResult<"cu.install">>;
  discoveryDeps?: OpenCuVersionDiscoveryDeps;
  intervalMs?: number;
  initialDelayMs?: number;
  idleRetryDelayMs?: number;
  onLog?: (level: LogLevel, kind: string, msg: string, data?: Record<string, unknown>) => void;
  nowFn?: () => number;
}

export type OpenCuAutoUpdateCheckOutcome =
  | { action: "skipped"; reason: "plugin_disabled" | "not_installed" | "system_install" | "upstream_unavailable" }
  | { action: "up_to_date"; installedVersion: string; latestVersion: string }
  | { action: "deferred_active_session"; installedVersion: string; targetVersion: string; activeSessions: number }
  | { action: "updated"; fromVersion: string; toVersion: string; sha256?: string }
  | { action: "failed"; installedVersion: string; targetVersion: string; error: string };

export interface OpenCuAutoUpdaterState {
  running: boolean;
  checking: boolean;
  latestVersion?: string;
  pendingVersion?: string;
  lastCheckedAt?: number;
  lastUpdatedVersion?: string;
  lastError?: string;
}

export class OpenCuAutoUpdater {
  private readonly opts: OpenCuAutoUpdaterOptions;
  private running = false;
  private checking = false;
  private inflight: Promise<OpenCuAutoUpdateCheckOutcome> | null = null;
  private initialTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private idleRetryTimer: NodeJS.Timeout | null = null;
  private latestVersion?: string;
  private pendingVersion?: string;
  private lastCheckedAt?: number;
  private lastUpdatedVersion?: string;
  private lastError?: string;

  constructor(opts: OpenCuAutoUpdaterOptions) {
    this.opts = opts;
  }

  private log(level: LogLevel, msg: string, data?: Record<string, unknown>): void {
    this.opts.onLog?.(level, "opencu.autoupdate", msg, data);
  }

  getState(): OpenCuAutoUpdaterState {
    return {
      running: this.running,
      checking: this.checking,
      ...(this.latestVersion ? { latestVersion: this.latestVersion } : {}),
      ...(this.pendingVersion ? { pendingVersion: this.pendingVersion } : {}),
      ...(this.lastCheckedAt !== undefined ? { lastCheckedAt: this.lastCheckedAt } : {}),
      ...(this.lastUpdatedVersion ? { lastUpdatedVersion: this.lastUpdatedVersion } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const initialDelayMs = Math.max(0, this.opts.initialDelayMs ?? OPENCU_AUTO_UPDATE_INITIAL_DELAY_MS);
    const intervalMs = Math.max(1_000, this.opts.intervalMs ?? OPENCU_AUTO_UPDATE_INTERVAL_MS);
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      if (this.running) void this.checkNow();
    }, initialDelayMs);
    this.initialTimer.unref?.();
    this.intervalTimer = setInterval(() => {
      if (this.running) void this.checkNow();
    }, intervalMs);
    this.intervalTimer.unref?.();
  }

  stop(): void {
    this.running = false;
    this.pendingVersion = undefined;
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    if (this.idleRetryTimer) clearTimeout(this.idleRetryTimer);
    this.initialTimer = null;
    this.intervalTimer = null;
    this.idleRetryTimer = null;
  }

  recordInstalledVersion(version: string): void {
    const clean = normalizeStrictStableSemver(version) ?? version;
    this.lastUpdatedVersion = clean;
    if (this.pendingVersion && compareOpenCuVersions(clean, this.pendingVersion) >= 0) {
      this.pendingVersion = undefined;
    }
    this.lastError = undefined;
  }

  notifySessionsIdle(): void {
    if (!this.running || !this.pendingVersion || this.opts.activeSessionCount() > 0) return;
    if (this.idleRetryTimer) {
      clearTimeout(this.idleRetryTimer);
      this.idleRetryTimer = null;
    }
    void this.checkNow();
  }

  private scheduleIdleRetry(): void {
    if (!this.running || this.idleRetryTimer) return;
    const delayMs = Math.max(50, this.opts.idleRetryDelayMs ?? OPENCU_IDLE_RETRY_DELAY_MS);
    this.idleRetryTimer = setTimeout(() => {
      this.idleRetryTimer = null;
      if (this.running && this.pendingVersion) void this.checkNow();
    }, delayMs);
    this.idleRetryTimer.unref?.();
  }

  async checkNow(opts?: { bypassCache?: boolean }): Promise<OpenCuAutoUpdateCheckOutcome> {
    if (this.inflight) return this.inflight;
    const task = this.runCheckOnce(Boolean(opts?.bypassCache));
    this.inflight = task;
    this.checking = true;
    try {
      return await task;
    } finally {
      this.checking = false;
      if (this.inflight === task) this.inflight = null;
    }
  }

  private async runCheckOnce(bypassCache: boolean): Promise<OpenCuAutoUpdateCheckOutcome> {
    const nowFn = this.opts.nowFn ?? Date.now;
    this.lastCheckedAt = nowFn();
    if (!this.opts.isEnabled()) return { action: "skipped", reason: "plugin_disabled" };

    const install = this.opts.discoverRuntime();
    if (!install.installed || !install.version) return { action: "skipped", reason: "not_installed" };
    if (install.source !== "managed") return { action: "skipped", reason: "system_install" };

    const latestRes = await resolveLatestOpenCuUpstreamVersion({
      ...this.opts.discoveryDeps,
      ...(bypassCache ? { bypassCache: true } : {}),
    });
    if (!latestRes) return { action: "skipped", reason: "upstream_unavailable" };
    this.latestVersion = latestRes.version;

    const installedVersion = normalizeStrictStableSemver(install.version) ?? install.version;
    if (compareOpenCuVersions(latestRes.version, installedVersion) <= 0) {
      this.pendingVersion = undefined;
      this.lastError = undefined;
      return { action: "up_to_date", installedVersion, latestVersion: latestRes.version };
    }

    const activeSessions = this.opts.activeSessionCount();
    if (activeSessions > 0) {
      this.pendingVersion = latestRes.version;
      this.log("info", `deferred OpenCU update v${installedVersion} -> v${latestRes.version} (${activeSessions} active)`, {
        fromVersion: installedVersion,
        toVersion: latestRes.version,
        activeSessions,
      });
      this.scheduleIdleRetry();
      return { action: "deferred_active_session", installedVersion, targetVersion: latestRes.version, activeSessions };
    }

    try {
      const res = await this.opts.installRuntime({
        version: latestRes.version,
        force: true,
        includeAndroid: install.androidReady,
        canCommitSwap: () => this.opts.activeSessionCount() === 0,
      });
      this.pendingVersion = undefined;
      this.lastUpdatedVersion = res.version;
      this.lastError = undefined;
      this.log("info", `updated managed OpenCU v${installedVersion} -> v${res.version}`, {
        fromVersion: installedVersion,
        toVersion: res.version,
        ...(res.sha256 ? { sha256: res.sha256 } : {}),
      });
      return {
        action: "updated",
        fromVersion: installedVersion,
        toVersion: res.version,
        ...(res.sha256 ? { sha256: res.sha256 } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes(OPENCU_SWAP_DEFERRED_ERROR_CODE)) {
        this.pendingVersion = latestRes.version;
        const sessionsNow = Math.max(1, this.opts.activeSessionCount());
        this.log("info", `deferred OpenCU swap v${installedVersion} -> v${latestRes.version} (session became active)`, {
          fromVersion: installedVersion,
          toVersion: latestRes.version,
          activeSessions: sessionsNow,
        });
        this.scheduleIdleRetry();
        return {
          action: "deferred_active_session",
          installedVersion,
          targetVersion: latestRes.version,
          activeSessions: sessionsNow,
        };
      }
      this.lastError = msg;
      this.log("warn", `OpenCU auto-update v${installedVersion} -> v${latestRes.version} failed: ${msg}`, {
        fromVersion: installedVersion,
        toVersion: latestRes.version,
      });
      return { action: "failed", installedVersion, targetVersion: latestRes.version, error: msg };
    }
  }
}

let sharedHostdUpdater: OpenCuAutoUpdater | null = null;

export function startSharedOpenCuAutoUpdater(opts: OpenCuAutoUpdaterOptions): OpenCuAutoUpdater {
  if (!sharedHostdUpdater) sharedHostdUpdater = new OpenCuAutoUpdater(opts);
  sharedHostdUpdater.start();
  return sharedHostdUpdater;
}

export function stopSharedOpenCuAutoUpdater(): void {
  sharedHostdUpdater?.stop();
  sharedHostdUpdater = null;
}

export function notifySharedOpenCuSessionsIdle(): void {
  sharedHostdUpdater?.notifySessionsIdle();
}

export function getSharedOpenCuAutoUpdater(): OpenCuAutoUpdater | null {
  return sharedHostdUpdater;
}

export function recordInstalledOpenCuVersion(version: string): void {
  sharedHostdUpdater?.recordInstalledVersion(version);
}

export function computeOpenCuUpdateStatusFields(opts: {
  enabled: boolean;
  installed: boolean;
  version?: string;
  source?: "managed" | "system" | "none";
  cache?: OpenCuVersionCache;
  discoveryDeps?: OpenCuVersionDiscoveryDeps;
  triggerBackgroundRefresh?: boolean;
}): { latestVersion?: string; updateAvailable?: boolean; autoUpdateEnabled: boolean } {
  const cache = opts.cache ?? opts.discoveryDeps?.cache ?? SHARED_OPENCU_VERSION_CACHE;
  const latestVersion = sharedHostdUpdater?.getState().latestVersion ?? getCachedOpenCuLatestVersion(cache);
  const shouldTrigger = opts.triggerBackgroundRefresh ?? !process.env.NODE_TEST_CONTEXT;
  if (opts.installed && !latestVersion && shouldTrigger && !cache.inflight && cache.nextAllowedAt <= Date.now()) {
    void resolveLatestOpenCuUpstreamVersion({ ...opts.discoveryDeps, cache }).catch(() => undefined);
  }
  const updateAvailable = Boolean(
    opts.installed && opts.version && latestVersion && compareOpenCuVersions(latestVersion, opts.version) > 0,
  );
  const autoUpdateEnabled = Boolean(opts.enabled && opts.source !== "system");
  return {
    ...(latestVersion ? { latestVersion } : {}),
    ...(latestVersion ? { updateAvailable } : {}),
    autoUpdateEnabled,
  };
}
