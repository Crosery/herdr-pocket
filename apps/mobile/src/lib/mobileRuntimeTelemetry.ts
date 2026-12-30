/**
 * Structured Mobile Runtime Telemetry: `perf.rpc`, `link.webrtc`, and Native JS ErrorBoundary
 * + Unhandled Promise Rejection Reporting (M-04).
 *
 * Enriches every record with real `appVersion`, `appBuild`, and fine-grained `platform`
 * (`"ios" | "android" | "harmony"`), deduplicates burst error reports to prevent double-logging,
 * and aggregates routine RPC stats into bounded summary windows to avoid flooding Relay's log DB.
 */
import { clipCodePoints as clip } from "@herdr-pocket/protocol";
import { applog } from "./applog";
import { formatTelemetryMs, resolveMobileRuntimeMetadata } from "./mobileTelemetryMeta";

/** Matches `DEFERRED_LOG_UPLOAD_MS` in `applog.ts` without breaking minimal `./applog` test stubs. */
const MOBILE_TELEMETRY_DEFER_UPLOAD_MS = 15_000;

/** RPC duration (ms) above which an individual `perf.rpc` warning is emitted. */
export const MOBILE_SLOW_RPC_WARN_MS = 1_000;
/** Minimum spacing (ms) between per-method slow/failed `perf.rpc` warning logs. */
export const MOBILE_RPC_WARN_COOLDOWN_MS = 5_000;
/** Aggregation window (ms) for routine `perf.rpc` summary telemetry. */
export const MOBILE_RPC_SUMMARY_WINDOW_MS = 60_000;
/** Deduplication window (ms) preventing duplicate JS ErrorBoundary / global rejection logs. */
export const MOBILE_ERROR_DEDUP_WINDOW_MS = 5_000;

export interface MobileRpcPerfSample {
  readonly method: string;
  readonly transport: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly to?: string;
  readonly nowMs?: number;
}

export interface MobileWebRtcTelemetryEvent {
  readonly phase: "dial_ok" | "dial_fail" | "probe_ok" | "probe_fail" | "ice_stats" | "degraded" | "evicted";
  readonly to?: string;
  readonly rttMs?: number | null;
  readonly iceRttMs?: number | null;
  readonly p95Ms?: number | null;
  readonly lossRate?: number | null;
  readonly localCandidateType?: string | null;
  readonly remoteCandidateType?: string | null;
  readonly hairpinReason?: string | null;
  readonly reason?: string | null;
  readonly backoffMs?: number | null;
  readonly durationMs?: number | null;
}

export interface MobileErrorBoundaryReport {
  readonly error: unknown;
  readonly route?: string;
  readonly componentStack?: string;
  readonly source?: "error_boundary" | "unhandled_rejection" | "global_error";
  readonly fatal?: boolean;
  readonly nowMs?: number;
}

const rpcSamples: number[] = [];
const rpcByTransport: Record<string, number> = {};
let rpcFailCount = 0;
let rpcWindowStartedAt = 0;
const lastSlowWarnByKey = new Map<string, number>();
const recentErrorSigAt = new Map<string, number>();
let rejectionHookInstalled = false;

function percentile(sorted: readonly number[], rank: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * rank) - 1));
  return Math.round(sorted[idx]!);
}

/** Flushes aggregated `perf.rpc` window stats if any calls were recorded. */
export function flushMobileRpcPerfSummary(nowMs = Date.now()): boolean {
  if (rpcSamples.length === 0) return false;
  const sorted = [...rpcSamples].sort((a, b) => a - b);
  const count = sorted.length;
  const fails = rpcFailCount;
  const byTransport = { ...rpcByTransport };
  rpcSamples.length = 0;
  for (const k of Object.keys(rpcByTransport)) delete rpcByTransport[k];
  rpcFailCount = 0;
  rpcWindowStartedAt = nowMs;

  const meta = resolveMobileRuntimeMetadata();
  const p50Ms = percentile(sorted, 0.5);
  const p95Ms = percentile(sorted, 0.95);
  const maxMs = sorted[sorted.length - 1] ?? 0;
  applog(
    fails > 0 && fails / count >= 0.1 ? "warn" : "info",
    "perf.rpc",
    `mobile rpc summary count=${count} fail=${fails} p50=${formatTelemetryMs(p50Ms)} p95=${formatTelemetryMs(p95Ms)}`,
    {
      count,
      failCount: fails,
      p50Ms,
      p95Ms,
      maxMs,
      byTransport,
      platform: meta.platform,
      appVersion: meta.appVersion,
      ...(meta.appBuild ? { appBuild: meta.appBuild } : {}),
    },
    { deferUploadMs: MOBILE_TELEMETRY_DEFER_UPLOAD_MS },
  );
  return true;
}

/** Records one completed mobile RPC for `perf.rpc` slow/error tracking and periodic summary aggregation. */
export function recordMobileRpcPerf(sample: MobileRpcPerfSample): void {
  const nowMs = Math.floor(sample.nowMs ?? Date.now());
  const ms = Math.max(0, Math.round(Number.isFinite(sample.durationMs) ? sample.durationMs : 0));
  if (rpcWindowStartedAt === 0) rpcWindowStartedAt = nowMs;

  rpcSamples.push(ms);
  rpcByTransport[sample.transport] = (rpcByTransport[sample.transport] ?? 0) + 1;
  if (!sample.ok) rpcFailCount += 1;

  const isNotFound = sample.errorCode === "not_found";
  const shouldWarn = (!sample.ok && !isNotFound) || ms >= MOBILE_SLOW_RPC_WARN_MS;
  if (shouldWarn) {
    const dedupKey = `${sample.method}:${sample.transport}:${sample.ok ? "slow" : sample.errorCode ?? "err"}`;
    const last = lastSlowWarnByKey.get(dedupKey);
    if (last === undefined || nowMs - last >= MOBILE_RPC_WARN_COOLDOWN_MS) {
      lastSlowWarnByKey.set(dedupKey, nowMs);
      if (lastSlowWarnByKey.size > 64) {
        const oldest = lastSlowWarnByKey.keys().next().value;
        if (oldest !== undefined) lastSlowWarnByKey.delete(oldest);
      }
      const meta = resolveMobileRuntimeMetadata();
      applog(
        "warn",
        "perf.rpc",
        sample.ok
          ? `slow mobile rpc ${sample.method} via ${sample.transport} (${formatTelemetryMs(ms)})`
          : `mobile rpc ${sample.method} failed via ${sample.transport} (${sample.errorCode ?? "error"}, ${formatTelemetryMs(ms)})`,
        {
          method: sample.method,
          transport: sample.transport,
          ms,
          ok: sample.ok,
          ...(sample.errorCode ? { errorCode: sample.errorCode } : {}),
          ...(sample.to ? { to: sample.to } : {}),
          platform: meta.platform,
          appVersion: meta.appVersion,
          ...(meta.appBuild ? { appBuild: meta.appBuild } : {}),
        },
        { deferUploadMs: MOBILE_TELEMETRY_DEFER_UPLOAD_MS },
      );
    }
  }

  if (nowMs - rpcWindowStartedAt >= MOBILE_RPC_SUMMARY_WINDOW_MS) {
    flushMobileRpcPerfSummary(nowMs);
  }
}

/** Reports fine-grained WebRTC dial, burst-probe, ICE stats, degradation, and eviction metrics via `link.webrtc`. */
export function recordMobileWebRtcEvent(ev: MobileWebRtcTelemetryEvent): void {
  const meta = resolveMobileRuntimeMetadata();
  const isWarn =
    ev.phase === "dial_fail" ||
    ev.phase === "probe_fail" ||
    ev.phase === "degraded" ||
    ev.phase === "evicted";
  const parts: string[] = [`webrtc ${ev.phase}`];
  if (ev.rttMs !== undefined && ev.rttMs !== null) parts.push(`rtt=${formatTelemetryMs(ev.rttMs)}`);
  if (ev.p95Ms !== undefined && ev.p95Ms !== null) parts.push(`p95=${formatTelemetryMs(ev.p95Ms)}`);
  if (typeof ev.lossRate === "number" && Number.isFinite(ev.lossRate)) {
    parts.push(`loss=${(ev.lossRate * 100).toFixed(1)}%`);
  }
  if (ev.hairpinReason) parts.push(`hairpin=${ev.hairpinReason}`);
  if (ev.reason) parts.push(`reason=${ev.reason}`);

  applog(
    isWarn ? "warn" : "info",
    "link.webrtc",
    parts.join(" "),
    {
      phase: ev.phase,
      ...(ev.to ? { to: ev.to } : {}),
      ...(typeof ev.rttMs === "number" && Number.isFinite(ev.rttMs) ? { rttMs: Math.round(ev.rttMs) } : {}),
      ...(typeof ev.iceRttMs === "number" && Number.isFinite(ev.iceRttMs) ? { iceRttMs: Math.round(ev.iceRttMs) } : {}),
      ...(typeof ev.p95Ms === "number" && Number.isFinite(ev.p95Ms) ? { p95Ms: Math.round(ev.p95Ms) } : {}),
      ...(typeof ev.lossRate === "number" && Number.isFinite(ev.lossRate) ? { lossRate: Number(ev.lossRate.toFixed(4)) } : {}),
      ...(ev.localCandidateType ? { localCandidateType: ev.localCandidateType } : {}),
      ...(ev.remoteCandidateType ? { remoteCandidateType: ev.remoteCandidateType } : {}),
      ...(ev.hairpinReason ? { hairpinReason: ev.hairpinReason } : {}),
      ...(ev.reason ? { reason: ev.reason } : {}),
      ...(typeof ev.backoffMs === "number" && Number.isFinite(ev.backoffMs) ? { backoffMs: Math.round(ev.backoffMs) } : {}),
      ...(typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) ? { durationMs: Math.round(ev.durationMs) } : {}),
      platform: meta.platform,
      appVersion: meta.appVersion,
      ...(meta.appBuild ? { appBuild: meta.appBuild } : {}),
    },
    isWarn ? undefined : { deferUploadMs: MOBILE_TELEMETRY_DEFER_UPLOAD_MS },
  );
}

/**
 * Deduplicated native JS ErrorBoundary & unhandled rejection telemetry reporter.
 * Emits `app.boundary` for React ErrorBoundary crashes and `app.js` for unhandled rejections.
 */
export function reportMobileErrorBoundary(report: MobileErrorBoundaryReport): boolean {
  const nowMs = Math.floor(report.nowMs ?? Date.now());
  const errObj = report.error as { name?: string; message?: string; stack?: string } | null | undefined;
  const name = typeof errObj?.name === "string" && errObj.name.trim() ? errObj.name.trim() : "Error";
  const message =
    typeof errObj?.message === "string" && errObj.message.trim()
      ? errObj.message.trim()
      : String(report.error ?? "unknown error").trim();
  const source = report.source ?? "error_boundary";
  const sig = `${source}:${name}:${message.slice(0, 120)}:${report.route ?? ""}`;

  for (const [k, at] of recentErrorSigAt) {
    if (nowMs - at >= MOBILE_ERROR_DEDUP_WINDOW_MS) recentErrorSigAt.delete(k);
  }
  const prevAt = recentErrorSigAt.get(sig);
  if (prevAt !== undefined && nowMs - prevAt < MOBILE_ERROR_DEDUP_WINDOW_MS) {
    return false;
  }
  recentErrorSigAt.set(sig, nowMs);

  const meta = resolveMobileRuntimeMetadata();
  const kind = source === "error_boundary" ? "app.boundary" : "app.js";
  applog(
    report.fatal === false ? "warn" : "error",
    kind,
    `${name}: ${message}`,
    {
      source,
      name,
      ...(report.route ? { route: report.route } : {}),
      ...(typeof report.fatal === "boolean" ? { fatal: report.fatal } : {}),
      ...(errObj?.stack ? { stack: clip(errObj.stack, 600) } : {}),
      ...(report.componentStack ? { componentStack: clip(report.componentStack, 400) } : {}),
      platform: meta.platform,
      appVersion: meta.appVersion,
      ...(meta.appBuild ? { appBuild: meta.appBuild } : {}),
    },
  );
  return true;
}

/** Reports Portal decode mode, FPS, and fallback telemetry enriched with `platform` & `appVersion`. */
export function recordMobilePortalDecodeTelemetry(
  msg: string,
  data: Record<string, unknown>,
): void {
  const meta = resolveMobileRuntimeMetadata();
  applog(
    "info",
    "portal.decode_mode",
    msg,
    {
      ...data,
      platform: meta.platform,
      appVersion: meta.appVersion,
      ...(meta.appBuild ? { appBuild: meta.appBuild } : {}),
    },
    { deferUploadMs: MOBILE_TELEMETRY_DEFER_UPLOAD_MS },
  );
}

/** Installs an idempotent unhandled promise rejection telemetry hook (safe in Hermes, Web & Node). */
export function installMobileUnhandledRejectionTelemetry(getRoute?: () => string): () => void {
  if (rejectionHookInstalled) return () => {};
  const g = globalThis as {
    addEventListener?: (type: string, fn: (ev: { reason?: unknown }) => void) => void;
    removeEventListener?: (type: string, fn: (ev: { reason?: unknown }) => void) => void;
  };
  if (typeof g.addEventListener !== "function") return () => {};
  rejectionHookInstalled = true;
  const handler = (ev: { reason?: unknown }) => {
    reportMobileErrorBoundary({
      error: ev?.reason ?? "unhandled promise rejection",
      route: getRoute?.(),
      source: "unhandled_rejection",
      fatal: false,
    });
  };
  g.addEventListener("unhandledrejection", handler);
  return () => {
    rejectionHookInstalled = false;
    g.removeEventListener?.("unhandledrejection", handler);
  };
}

export function resetMobileRuntimeTelemetryForTest(): void {
  rpcSamples.length = 0;
  for (const k of Object.keys(rpcByTransport)) delete rpcByTransport[k];
  rpcFailCount = 0;
  rpcWindowStartedAt = 0;
  lastSlowWarnByKey.clear();
  recentErrorSigAt.clear();
  rejectionHookInstalled = false;
}
