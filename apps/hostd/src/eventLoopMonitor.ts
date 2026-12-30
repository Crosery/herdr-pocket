import { loadavg } from "node:os";
import { performance } from "node:perf_hooks";
import { openHostStageWindow } from "./hostStages.ts";
import {
  HOSTD_EVENT_LOOP_LAG_ERROR_MS,
  HOSTD_EVENT_LOOP_LAG_WARN_MS,
  HOSTD_EVENT_LOOP_SAMPLE_MS,
  sanitizeTransferErrorCode,
  type LogLevel,
} from "@herdr-pocket/protocol";

export const HOSTD_SLEEP_JUMP_GUARD_MS = 3_000;
export const HOSTD_RSS_WARN_BYTES = 1024 * 1024 * 1024;
export const HOSTD_MEM_WARN_COOLDOWN_MS = 60_000;
export const HOSTD_ANOMALY_MAX_FRAMES = 6;
const MAX_ANOMALY_MSG_LEN = 180;
const APP_FRAME_RE = /(?:apps\/hostd|packages\/protocol)\/src\/[^\s):]+:\d+(?::\d+)?/i;
const FILE_LINE_RE = /([^/\\\s():]+\.[cm]?[jt]s:\d+(?::\d+)?)/i;

export interface HostAnomalyReport {
  errorType: string;
  code: string;
  message: string;
  frames: string[];
}

function redactHostText(raw: string): string {
  return raw
    .replace(/\/Users\/[^/\s"'`]+/g, "~")
    .replace(/\/home\/[^/\s"'`]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "~")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***")
    .replace(/\bhp_[A-Za-z0-9_-]{8,}/g, "hp_***")
    .replace(/\bsk[-_](?:ant-)?[A-Za-z0-9_-]{8,}/gi, "sk-***")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, "AIza***")
    .replace(/\b(?:gh[pousr]|github_pat|xox[baprs])_[0-9A-Za-z_-]{8,}/gi, "***")
    .replace(/\bxox[baprs]-[0-9A-Za-z_-]{8,}/gi, "***")
    .replace(/([?&](?:token|key|api_key|apikey|secret|password|auth|sig|signature)=)[^&\s"']+/gi, "$1***")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Privacy-sanitized anomaly extractor: keeps only error type, bounded code, redacted summary,
 * and relative application frames (never local home paths, tokens, or raw payload dumps).
 */
export function sanitizeHostAnomaly(err: unknown): HostAnomalyReport {
  const errorType =
    err instanceof Error && err.name
      ? err.name.slice(0, 48)
      : err && typeof err === "object" && typeof (err as { name?: unknown }).name === "string"
        ? String((err as { name: string }).name).slice(0, 48)
        : "Error";
  const rawMsg =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string"
          ? String((err as { message: string }).message)
          : String(err ?? "unknown");
  const rawStack = err instanceof Error && typeof err.stack === "string" ? err.stack : "";
  const frames: string[] = [];
  for (const line of rawStack.split(/\r?\n/)) {
    if (frames.length >= HOSTD_ANOMALY_MAX_FRAMES) break;
    if (!/^\s*at\s+/.test(line)) continue;
    const normalized = line.replace(/\\/g, "/");
    const appMatch = APP_FRAME_RE.exec(normalized);
    if (appMatch) {
      frames.push(appMatch[0]);
      continue;
    }
    if (!normalized.includes("node_modules") && !normalized.includes("node:internal")) {
      const fileMatch = FILE_LINE_RE.exec(normalized);
      if (fileMatch) frames.push(fileMatch[1]!);
    }
  }
  return {
    errorType,
    code: sanitizeTransferErrorCode(err),
    message: redactHostText(rawMsg).slice(0, MAX_ANOMALY_MSG_LEN) || "unknown",
    frames,
  };
}

export interface HostEventLoopSample {
  lagMs: number;
  rssBytes: number;
  heapUsedBytes: number;
  loadAverage: number;
  activeOps: number;
}

export interface HostEventLoopMonitorOptions {
  emit: (level: LogLevel, kind: string, msg: string, data: Record<string, unknown>) => void;
  onSample?: (sample: HostEventLoopSample) => void;
  readActiveOps?: () => number;
  intervalMs?: number;
  warnLagMs?: number;
  errorLagMs?: number;
  rssWarnBytes?: number;
  monotonicNowMs?: () => number;
  wallNowMs?: () => number;
  readMemory?: () => { rss: number; heapUsed: number };
  readLoad1m?: () => number;
}

export interface HostEventLoopMonitor {
  stop: () => void;
  sampleNow: () => HostEventLoopSample | null;
  reportAnomaly: (scope: string, err: unknown, extra?: Record<string, unknown>) => HostAnomalyReport;
}

/**
 * Fixed-interval Node.js event-loop lag + memory/load sampler with sleep clock-jump exclusion
 * and privacy-sanitized anomaly reporting.
 */
export function startHostEventLoopMonitor(opts: HostEventLoopMonitorOptions): HostEventLoopMonitor {
  const intervalMs = opts.intervalMs ?? HOSTD_EVENT_LOOP_SAMPLE_MS;
  const warnLagMs = opts.warnLagMs ?? HOSTD_EVENT_LOOP_LAG_WARN_MS;
  const errorLagMs = opts.errorLagMs ?? HOSTD_EVENT_LOOP_LAG_ERROR_MS;
  const rssWarnBytes = opts.rssWarnBytes ?? HOSTD_RSS_WARN_BYTES;
  const monoNow = opts.monotonicNowMs ?? (() => performance.now());
  const wallNow = opts.wallNowMs ?? (() => Date.now());
  const readMem = opts.readMemory ?? (() => process.memoryUsage());
  const readLoad1m = opts.readLoad1m ?? (() => loadavg()[0] ?? 0);

  const stageWindow = openHostStageWindow();
  let prevMono = monoNow();
  let prevWall = wallNow();
  let lastMemWarnWall = 0;
  let stopped = false;

  const sampleNow = (): HostEventLoopSample | null => {
    if (stopped) return null;
    const curMono = monoNow();
    const curWall = wallNow();
    const monoDelta = Math.max(0, curMono - prevMono);
    const wallDelta = curWall - prevWall;
    prevMono = curMono;
    prevWall = curWall;
    const stages = stageWindow.drain();

    const sleepJump =
      Math.abs(wallDelta - monoDelta) >= HOSTD_SLEEP_JUMP_GUARD_MS ||
      wallDelta < -HOSTD_SLEEP_JUMP_GUARD_MS;
    if (sleepJump) return null;

    const lagMs = Math.max(0, Math.round(monoDelta - intervalMs));
    const mem = readMem();
    const loadAverage = Math.round((readLoad1m() || 0) * 100) / 100;
    const activeOps = opts.readActiveOps ? opts.readActiveOps() : 0;
    const sample: HostEventLoopSample = {
      lagMs,
      rssBytes: Math.max(0, Math.round(mem.rss)),
      heapUsedBytes: Math.max(0, Math.round(mem.heapUsed)),
      loadAverage,
      activeOps,
    };
    opts.onSample?.(sample);

    if (lagMs >= warnLagMs) {
      const level: LogLevel = lagMs >= errorLagMs ? "error" : "warn";
      opts.emit(level, "perf.host_lag", `hostd event loop blocked ${lagMs}ms`, {
        ...sample,
        ...(stages && { stages }),
      });
    }
    if (sample.rssBytes >= rssWarnBytes && curWall - lastMemWarnWall >= HOSTD_MEM_WARN_COOLDOWN_MS) {
      lastMemWarnWall = curWall;
      opts.emit("warn", "sys.host_mem_high", `hostd rss ${Math.round(sample.rssBytes / (1024 * 1024))}MB`, {
        ...sample,
      });
    }
    return sample;
  };

  const timer = setInterval(() => {
    sampleNow();
  }, intervalMs);
  timer.unref?.();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      stageWindow.stop();
      clearInterval(timer);
    },
    sampleNow,
    reportAnomaly: (scope, err, extra) => {
      const report = sanitizeHostAnomaly(err);
      opts.emit("error", "host.anomaly", `${scope}: ${report.errorType} (${report.code})`, {
        scope,
        errorType: report.errorType,
        errorCode: report.code,
        frames: report.frames,
        ...(extra ?? {}),
      });
      return report;
    },
  };
}
