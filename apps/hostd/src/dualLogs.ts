/**
 * Dual-side log reader, normalizer, merger, and tri-mode formatter for `hrp logs`.
 *
 * Correlates three log sources in one chronological timeline:
 * - `desktop`: local Desktop NDJSON log (`herdr-pocket-desktop.log`)
 * - `hostd`:   local host daemon log (`hostd.log`)
 * - `relay`:   remote Relay `/v1/logs` entries (fetched via Bearer token, never printed)
 */

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, resolve, win32 } from "node:path";
import type { LogEntry } from "@herdr-pocket/protocol";
import { createStyle, formatMarkdownTable, padEndDisplay, type OutputContext } from "./cliStyle.ts";
import { clipChars, levelOf, redactLine } from "./logbuf.ts";
import { localAppData } from "./platform.ts";

export type DualLogSide = "local" | "relay" | "both";
export type DualLogSource = "desktop" | "hostd" | "relay";
export type DualLogLevel = "debug" | "info" | "warn" | "error";

export interface DualLogEntry {
  ts: number;
  iso: string;
  source: DualLogSource;
  subsource?: string;
  level: DualLogLevel;
  kind: string;
  msg: string;
  data?: Record<string, unknown>;
  relayId?: number;
}

export interface LocalLogPaths {
  desktopPath: string;
  desktopExists: boolean;
  hostdPaths: string[];
  hostdExistingPaths: string[];
}

export interface DualLogFilter {
  cutoffMs: number;
  level?: DualLogLevel;
  kind?: string;
  source?: string;
  text?: string;
  limit: number;
}

const DESKTOP_BUNDLE_ID = "dev.crosery.herdrpocket.desktop";
const DESKTOP_LOG_FILE = "herdr-pocket-desktop.log";
const DEFAULT_TAIL_MAX_BYTES = 1024 * 1024; // 1 MiB bounded tail per local log file

const LEVEL_RANK: Record<DualLogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

export function parseLogSide(raw?: string): DualLogSide {
  const s = (raw ?? "both").trim().toLowerCase();
  if (s === "local" || s === "relay" || s === "both") return s;
  throw new Error(`unknown --side "${raw}" (expected local|relay|both)`);
}

export function parseLogLevel(raw?: string): DualLogLevel | undefined {
  if (!raw || !raw.trim()) return undefined;
  const s = raw.trim().toLowerCase();
  if (s === "debug" || s === "trace") return "debug";
  if (s === "info" || s === "log") return "info";
  if (s === "warn" || s === "warning") return "warn";
  if (s === "error" || s === "fatal") return "error";
  throw new Error(`unknown --level "${raw}" (expected debug|info|warn|error)`);
}

export function parseLogLimit(raw?: string, fallback = 50): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 2000) {
    throw new Error(`invalid --limit "${raw}" (expected integer 1..2000)`);
  }
  return n;
}

/**
 * Parses `--since` into an epoch-ms cutoff timestamp.
 * Accepts: `all` / `0`, relative durations (`30s`, `15m`, `2h`, `7d`), epoch ms, or ISO-8601 date.
 */
export function parseSinceCutoff(raw: string | undefined, nowMs = Date.now()): number {
  const s = (raw ?? "1h").trim();
  if (!s || s.toLowerCase() === "all" || s === "0") return 0;

  const rel = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i.exec(s);
  if (rel) {
    const val = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const mult =
      unit === "ms"
        ? 1
        : unit === "s"
          ? 1_000
          : unit === "m"
            ? 60_000
            : unit === "h"
              ? 3_600_000
              : 86_400_000;
    return Math.max(0, Math.floor(nowMs - val * mult));
  }

  if (/^\d{10,15}$/.test(s)) {
    const num = Number(s);
    // 10-digit unix seconds -> ms
    return s.length <= 10 ? num * 1000 : num;
  }

  const parsedDate = Date.parse(s);
  if (Number.isFinite(parsedDate)) return parsedDate;

  throw new Error(`invalid --since "${raw}" (expected e.g. 15m, 1h, 7d, all, or ISO timestamp)`);
}

export function resolveLocalLogPaths(opts?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): LocalLogPaths {
  const plat = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  const home = opts?.homeDir ?? homedir();

  // 1) Desktop log path (matches Tauri app_log_dir() per OS)
  let desktopPath: string;
  const envDesktop = env.HRP_DESKTOP_LOG_PATH?.trim();
  if (envDesktop) {
    desktopPath = envDesktop;
  } else if (plat === "darwin") {
    desktopPath = posix.join(home, "Library", "Logs", DESKTOP_BUNDLE_ID, DESKTOP_LOG_FILE);
  } else if (plat === "win32") {
    desktopPath = win32.join(localAppData(env, home), DESKTOP_BUNDLE_ID, "logs", DESKTOP_LOG_FILE);
  } else {
    const dataHome = env.XDG_DATA_HOME?.trim() || posix.join(home, ".local", "share");
    const stateHome = env.XDG_STATE_HOME?.trim() || posix.join(home, ".local", "state");
    const candidates = [
      posix.join(dataHome, DESKTOP_BUNDLE_ID, "logs", DESKTOP_LOG_FILE),
      posix.join(stateHome, DESKTOP_BUNDLE_ID, "logs", DESKTOP_LOG_FILE),
      posix.join(home, ".local", "share", DESKTOP_BUNDLE_ID, "logs", DESKTOP_LOG_FILE),
    ];
    desktopPath = candidates.find((p) => existsSync(p)) ?? candidates[0]!;
  }

  // 2) Hostd log paths (primary: stateDir/hostd.log, e.g. ~/.local/state/atmamis/hostd.log with
  //    legacy ~/.local/state/herdr-pocket/hostd.log fallback; plus macOS launchd ~/Library/Logs/{atmamis,herdr-pocket}/hostd.log).
  const hostdCandidates: string[] = [];
  const envHostd = env.HRP_HOSTD_LOG_PATH?.trim();
  if (envHostd) {
    hostdCandidates.push(envHostd);
  } else {
    const explicitState = env.ATMAMIS_STATE?.trim() || env.ATMA_STATE?.trim() || env.HERDR_POCKET_STATE?.trim();
    if (explicitState) {
      hostdCandidates.push((plat === "win32" ? win32.join : posix.join)(explicitState, "hostd.log"));
    } else if (plat === "win32") {
      const localBase = localAppData(env, home);
      hostdCandidates.push(win32.join(localBase, "atmamis", "hostd.log"));
      hostdCandidates.push(win32.join(localBase, "herdr-pocket", "hostd.log"));
    } else {
      const stateBase = env.XDG_STATE_HOME?.trim() || posix.join(home, ".local", "state");
      hostdCandidates.push(posix.join(stateBase, "atmamis", "hostd.log"));
      hostdCandidates.push(posix.join(stateBase, "herdr-pocket", "hostd.log"));
    }
    if (plat === "darwin") {
      hostdCandidates.push(posix.join(home, "Library", "Logs", "atmamis", "hostd.log"));
      hostdCandidates.push(posix.join(home, "Library", "Logs", "herdr-pocket", "hostd.log"));
      hostdCandidates.push("/tmp/atmamis-hostd.log");
      hostdCandidates.push("/tmp/herdr-pocket-hostd.log");
    }
  }

  const seen = new Set<string>();
  const hostdPaths: string[] = [];
  for (const p of hostdCandidates) {
    const key = plat === "win32" ? p.toLowerCase() : resolve(p);
    if (!seen.has(key)) {
      seen.add(key);
      hostdPaths.push(p);
    }
  }

  return {
    desktopPath,
    desktopExists: existsSync(desktopPath),
    hostdPaths,
    hostdExistingPaths: hostdPaths.filter((p) => existsSync(p)),
  };
}

/** Reads up to the last `maxBytes` of a file and splits into non-empty lines safely. */
export function readTailLines(filePath: string, maxBytes = DEFAULT_TAIL_MAX_BYTES): string[] {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) return [];
    const readLen = Math.min(st.size, maxBytes);
    const start = Math.max(0, st.size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, buf, 0, readLen, start);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const firstNl = text.indexOf("\n");
      text = firstNl >= 0 ? text.slice(firstNl + 1) : "";
    }
    return text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function redactValue(val: unknown, depth = 0): unknown {
  if (depth > 4) return "[...]";
  if (typeof val === "string") return clipChars(redactLine(val), 240);
  if (val === null || typeof val === "number" || typeof val === "boolean") return val;
  if (Array.isArray(val)) return val.slice(0, 12).map((x) => redactValue(x, depth + 1));
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (/(token|secret|password|authorization|cookie|apikey|api_key)/i.test(k)) {
        out[k] = "***";
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(val);
}

function normalizeLevel(raw: unknown, fallbackLine = ""): DualLogLevel {
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (s === "debug" || s === "trace") return "debug";
    if (s === "info" || s === "log") return "info";
    if (s === "warn" || s === "warning") return "warn";
    if (s === "error" || s === "fatal") return "error";
  }
  return levelOf(fallbackLine);
}

function toIso(ts: number): string {
  try {
    return new Date(ts).toISOString();
  } catch {
    return new Date(0).toISOString();
  }
}

export function parseDesktopLogLine(line: string, fallbackTs = Date.now()): DualLogEntry | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as {
        ts?: unknown;
        t?: unknown;
        level?: unknown;
        src?: unknown;
        kind?: unknown;
        msg?: unknown;
        data?: unknown;
      };
      const ts =
        typeof obj.ts === "number" && Number.isFinite(obj.ts)
          ? obj.ts
          : typeof obj.t === "string" && Number.isFinite(Date.parse(obj.t))
            ? Date.parse(obj.t)
            : fallbackTs;
      const msg = typeof obj.msg === "string" ? clipChars(redactLine(obj.msg.replace(/\s+/g, " ").trim()), 400) : "";
      const kind = typeof obj.kind === "string" && obj.kind.trim() ? obj.kind.trim() : "desktop";
      const subsource = typeof obj.src === "string" && obj.src.trim() ? obj.src.trim() : undefined;
      const level = normalizeLevel(obj.level, msg);
      const data =
        obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
          ? (redactValue(obj.data) as Record<string, unknown>)
          : undefined;
      return {
        ts,
        iso: toIso(ts),
        source: "desktop",
        ...(subsource ? { subsource } : {}),
        level,
        kind,
        msg,
        ...(data && Object.keys(data).length ? { data } : {}),
      };
    } catch {
      // fall through to plain text parse
    }
  }
  const redacted = clipChars(redactLine(trimmed), 400);
  return {
    ts: fallbackTs,
    iso: toIso(fallbackTs),
    source: "desktop",
    level: levelOf(redacted),
    kind: "desktop",
    msg: redacted,
  };
}

const HOST_TS_RE = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)\s+(.*)$/;
const HOST_TAG_RE = /^\[([a-zA-Z0-9._:/-]+)\]\s*(.*)$/;

export function parseHostdLogLine(line: string, fallbackTs = Date.now()): DualLogEntry | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as {
        ts?: unknown;
        level?: unknown;
        kind?: unknown;
        msg?: unknown;
        data?: unknown;
      };
      const ts = typeof obj.ts === "number" && Number.isFinite(obj.ts) ? obj.ts : fallbackTs;
      const msg = typeof obj.msg === "string" ? clipChars(redactLine(obj.msg.replace(/\s+/g, " ").trim()), 400) : "";
      const kind = typeof obj.kind === "string" && obj.kind.trim() ? obj.kind.trim() : "hostd";
      const data =
        obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
          ? (redactValue(obj.data) as Record<string, unknown>)
          : undefined;
      return {
        ts,
        iso: toIso(ts),
        source: "hostd",
        level: normalizeLevel(obj.level, msg),
        kind,
        msg,
        ...(data && Object.keys(data).length ? { data } : {}),
      };
    } catch {
      // fall through to text parsing
    }
  }

  let ts = fallbackTs;
  let rest = trimmed;
  const tsMatch = HOST_TS_RE.exec(trimmed);
  if (tsMatch) {
    const parsed = Date.parse(tsMatch[1]!.replace(" ", "T"));
    if (Number.isFinite(parsed)) ts = parsed;
    rest = tsMatch[2] ?? "";
  }

  let kind = "hostd";
  const tagMatch = HOST_TAG_RE.exec(rest);
  if (tagMatch) {
    kind = tagMatch[1]!.trim() || "hostd";
    rest = tagMatch[2] ?? "";
  }

  const msg = clipChars(redactLine(rest.replace(/\s+/g, " ").trim() || trimmed), 400);
  return {
    ts,
    iso: toIso(ts),
    source: "hostd",
    level: levelOf(msg),
    kind,
    msg,
  };
}

export function mapRelayLogEntry(entry: LogEntry): DualLogEntry {
  const ts = typeof entry.ts === "number" && Number.isFinite(entry.ts) ? entry.ts : Date.now();
  const subsource =
    entry.source === "relay" ? "relay" : `${entry.source}/${entry.deviceName ?? entry.device ?? "?"}`;
  const msg = clipChars(redactLine(String(entry.msg ?? "").replace(/\s+/g, " ").trim()), 400);
  const data =
    entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
      ? (redactValue(entry.data) as Record<string, unknown>)
      : undefined;
  return {
    ts,
    iso: toIso(ts),
    source: "relay",
    subsource,
    level: normalizeLevel(entry.level, msg),
    kind: entry.kind || "relay",
    msg,
    ...(data && Object.keys(data).length ? { data } : {}),
    relayId: entry.id,
  };
}

export function readLocalDualLogs(opts?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  maxBytesPerFile?: number;
}): {
  paths: LocalLogPaths;
  entries: DualLogEntry[];
  warnings: string[];
} {
  const paths = resolveLocalLogPaths(opts);
  const maxBytes = opts?.maxBytesPerFile ?? DEFAULT_TAIL_MAX_BYTES;
  const entries: DualLogEntry[] = [];
  const warnings: string[] = [];

  if (paths.desktopExists) {
    let fallbackTs = Date.now();
    try {
      fallbackTs = statSync(paths.desktopPath).mtimeMs;
    } catch {
      // ignore
    }
    const lines = readTailLines(paths.desktopPath, maxBytes);
    for (const line of lines) {
      const parsed = parseDesktopLogLine(line, fallbackTs);
      if (parsed) {
        fallbackTs = parsed.ts;
        entries.push(parsed);
      }
    }
  } else {
    warnings.push(`desktop log not found: ${paths.desktopPath}`);
  }

  if (paths.hostdExistingPaths.length > 0) {
    for (const hostdFile of paths.hostdExistingPaths) {
      let fallbackTs = Date.now();
      try {
        fallbackTs = statSync(hostdFile).mtimeMs;
      } catch {
        // ignore
      }
      const lines = readTailLines(hostdFile, maxBytes);
      for (const line of lines) {
        const parsed = parseHostdLogLine(line, fallbackTs);
        if (parsed) {
          fallbackTs = parsed.ts;
          entries.push(parsed);
        }
      }
    }
  } else {
    warnings.push(`hostd log not found: ${paths.hostdPaths[0]}`);
  }

  return { paths, entries, warnings };
}

export function filterAndMergeDualLogs(
  batches: readonly DualLogEntry[][],
  filter: DualLogFilter,
): DualLogEntry[] {
  const minRank = filter.level ? LEVEL_RANK[filter.level] : 0;
  const kindPrefix = filter.kind?.trim().toLowerCase() || "";
  const sourceFilter = filter.source?.trim().toLowerCase() || "";
  const textFilter = filter.text?.trim().toLowerCase() || "";

  const tagged: Array<{ entry: DualLogEntry; seq: number }> = [];
  let seq = 0;

  for (const batch of batches) {
    for (const e of batch) {
      if (filter.cutoffMs > 0 && e.ts < filter.cutoffMs) continue;
      if (LEVEL_RANK[e.level] < minRank) continue;
      if (kindPrefix && !e.kind.toLowerCase().startsWith(kindPrefix)) continue;
      if (sourceFilter) {
        const matchSrc =
          e.source.toLowerCase() === sourceFilter ||
          (e.subsource?.toLowerCase().startsWith(sourceFilter) ?? false);
        if (!matchSrc) continue;
      }
      if (textFilter) {
        const hay = `${e.kind} ${e.msg} ${e.subsource ?? ""} ${e.data ? JSON.stringify(e.data) : ""}`.toLowerCase();
        if (!hay.includes(textFilter)) continue;
      }
      tagged.push({ entry: e, seq: seq++ });
    }
  }

  const sourceOrder: Record<DualLogSource, number> = { desktop: 0, hostd: 1, relay: 2 };
  tagged.sort((a, b) => a.entry.ts - b.entry.ts || sourceOrder[a.entry.source] - sourceOrder[b.entry.source] || a.seq - b.seq);

  const sliced = tagged.length > filter.limit ? tagged.slice(-filter.limit) : tagged;
  return sliced.map((x) => x.entry);
}

function formatTimeShort(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function formatCompactData(data?: Record<string, unknown>, maxLen = 120): string {
  if (!data || Object.keys(data).length === 0) return "";
  const raw = Object.entries(data)
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" ");
  return clipChars(raw, maxLen);
}

export function formatDualLogsAi(opts: {
  side: DualLogSide;
  since: string;
  limit: number;
  entries: readonly DualLogEntry[];
  warnings: readonly string[];
  next: readonly string[];
}): string {
  const counts = { desktop: 0, hostd: 0, relay: 0 };
  for (const e of opts.entries) counts[e.source] += 1;

  const lines = [
    `hrp logs · ok · side=${opts.side} · since=${opts.since} · count=${opts.entries.length}/${opts.limit} · desktop=${counts.desktop} hostd=${counts.hostd} relay=${counts.relay}`,
  ];
  if (opts.warnings.length > 0) {
    lines.push(`notes: ${opts.warnings.join(" | ")}`);
  }
  if (opts.entries.length === 0) {
    lines.push("no matching log entries.");
  } else {
    lines.push(
      formatMarkdownTable(
        ["time", "source", "level", "kind", "message"],
        opts.entries.map((e) => {
          const srcLabel = e.subsource && e.subsource !== e.source ? `${e.source}:${e.subsource}` : e.source;
          const extra = formatCompactData(e.data, 90);
          return [
            formatTimeShort(e.ts),
            srcLabel,
            e.level,
            e.kind,
            extra ? `${e.msg} (${extra})` : e.msg,
          ];
        }),
      ),
    );
  }
  if (opts.next.length > 0) {
    lines.push(`next: ${opts.next.join(" | ")}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatDualLogsHuman(
  ctx: OutputContext,
  opts: {
    side: DualLogSide;
    since: string;
    limit: number;
    entries: readonly DualLogEntry[];
    warnings: readonly string[];
  },
): string {
  const st = createStyle(ctx);
  const counts = { desktop: 0, hostd: 0, relay: 0 };
  for (const e of opts.entries) counts[e.source] += 1;

  const meta = `side=${opts.side} · since=${opts.since} · ${opts.entries.length} 条 (desktop ${counts.desktop} · hostd ${counts.hostd} · relay ${counts.relay})`;
  const lines = [st.section("双端日志", "cyan", meta)];

  if (opts.entries.length === 0) {
    lines.push(`  ${st.dot("off")} ${st.dim("暂无匹配日志")}`);
  } else {
    for (const e of opts.entries) {
      const timeStr = st.dim(formatTimeShort(e.ts));
      const lvlRaw = e.level.toUpperCase().padEnd(5);
      const lvlStr =
        e.level === "error"
          ? st.red(lvlRaw)
          : e.level === "warn"
            ? st.amber(lvlRaw)
            : e.level === "info"
              ? st.green(lvlRaw)
              : st.dim(lvlRaw);
      const srcTag = e.subsource && e.subsource !== e.source ? `${e.source}/${e.subsource}` : e.source;
      const srcColored =
        e.source === "desktop" ? st.pink(srcTag) : e.source === "hostd" ? st.cyan(srcTag) : st.violet(srcTag);
      const srcCol = padEndDisplay(srcColored, 16);
      const extra = formatCompactData(e.data, 120);
      const dataStr = extra ? `  ${st.dim(extra)}` : "";
      lines.push(`  ${timeStr} ${lvlStr} ${srcCol} ${st.bold(e.kind)}: ${e.msg}${dataStr}`);
    }
  }

  if (opts.warnings.length > 0) {
    lines.push("", ...opts.warnings.map((w) => `  ${st.dot("warn")} ${st.dim(w)}`));
  }
  return `${lines.join("\n")}\n`;
}
