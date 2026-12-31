import {
  canonicalUnifloHarnessId,
  type Agent,
  type CrashRecoverySummary,
  type RestorableSession,
} from "@herdr-pocket/protocol";

/** Normalizes slashes and trailing separators for deterministic CWD comparisons. */
export function normalizeCwdForCompare(raw?: string | null): string {
  if (!raw) return "";
  let clean = raw.trim().replace(/\\/g, "/");
  if (!clean) return "";
  if (clean.length > 1) clean = clean.replace(/\/+$/, "");
  if (clean.startsWith("/private/tmp/")) clean = `/tmp/${clean.slice("/private/tmp/".length)}`;
  else if (clean === "/private/tmp") clean = "/tmp";
  else if (clean.startsWith("/private/var/")) clean = `/var/${clean.slice("/private/var/".length)}`;
  return clean;
}

/** Strips `/Users/<user>` or `/home/<user>` into `~` so tilde-shortened UI paths match absolute host paths. */
function toTildeRelative(norm: string): string | null {
  if (norm === "~" || norm.startsWith("~/")) return norm;
  const m = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(norm);
  if (!m) return null;
  return m[1] ? `~${m[1]}` : "~";
}

/**
 * Returns true when `itemCwd` is identical to or a subdirectory of `targetCwd`.
 * Handles `~` vs `/Users/<name>` (and `/home/<name>`) plus `/tmp` vs `/private/tmp` transparently.
 */
export function cwdMatchesTarget(itemCwd: string | undefined | null, targetCwd: string | undefined | null): boolean {
  const t = normalizeCwdForCompare(targetCwd);
  if (!t) return true;
  const i = normalizeCwdForCompare(itemCwd);
  if (!i) return false;
  if (i === t || i.startsWith(`${t}/`)) return true;

  const tTilde = toTildeRelative(t);
  const iTilde = toTildeRelative(i);
  if (tTilde && iTilde) {
    return iTilde === tTilde || iTilde.startsWith(`${tTilde}/`);
  }
  return false;
}

/** Canonicalizes harness names cleanly (`claude-code` -> `claude`, `agy` -> `antigravity`, etc.). */
export function canonicalHarnessKey(raw?: string | null): string {
  const trimmed = (raw ?? "").trim().toLowerCase();
  if (!trimmed) return "";
  return canonicalUnifloHarnessId(trimmed) ?? trimmed;
}

/**
 * Merges server-returned `restore.list` items with live client `liveStore` agents for the same host.
 * Ensures older remote `hostd` daemons (which do not support `includeLive: true` yet) still show all
 * live running agents immediately without duplicate entries.
 */
export function mergeHostRestorableItems(
  hostId: string,
  serverItems: readonly RestorableSession[],
  liveAgents: readonly Agent[],
): RestorableSession[] {
  const byId = new Map<string, RestorableSession>();
  const liveAgentKeys = new Set<string>();
  const liveSessionKeys = new Set<string>();

  for (const item of serverItems) {
    byId.set(item.id, item);
    if (item.source === "live") {
      if (item.liveAgentKey) liveAgentKeys.add(item.liveAgentKey);
      if (item.sessionKey) liveSessionKeys.add(item.sessionKey);
    }
  }

  for (const a of liveAgents) {
    if (a.deviceId !== hostId || a.isShell) continue;
    if (liveAgentKeys.has(a.key)) continue;
    if (a.sessionKey && liveSessionKeys.has(a.sessionKey)) continue;
    const id = `live:${a.key}`;
    if (byId.has(id)) continue;
    byId.set(id, {
      id,
      source: "live",
      reason: "live_running",
      harness: a.harness,
      ...(a.title || a.name ? { title: a.title || a.name } : {}),
      ...(a.preview ? { preview: a.preview } : {}),
      ...(a.sessionKey ? { sessionKey: a.sessionKey } : {}),
      ...(a.source === "hc" ? { address: a.localId } : {}),
      ...(a.where ? { where: a.where } : {}),
      ...(a.cwd ? { cwd: a.cwd } : {}),
      ...(a.model ? { model: a.model } : {}),
      lastStatus: a.status,
      lastSeenAt: a.updatedAt || Date.now(),
      canResume: true,
      liveAgentKey: a.key,
    });
    liveAgentKeys.add(a.key);
    if (a.sessionKey) liveSessionKeys.add(a.sessionKey);
  }

  // Drop stale `uniflo_recent` rows whose sessionKey is already represented by a live row.
  const out: RestorableSession[] = [];
  for (const item of byId.values()) {
    if (item.source === "uniflo_recent" && item.sessionKey && liveSessionKeys.has(item.sessionKey)) {
      continue;
    }
    out.push(item);
  }
  return out;
}

/** Host-local display names only. RPC targets and the cached snapshot stay intact. */
export function recoveryDisplayItem(item: RestorableSession, spaces: ReadonlyMap<string, string>): RestorableSession {
  const id = item.spaceId?.trim();
  const label = (key: string) => {
    const name = spaces.get(key)?.trim();
    return name && name !== key && !/^sp[\da-f]{8,}$/i.test(name) ? name : "原空间";
  };
  // Older hosts also used non-hexadecimal keys. Only replace those on an exact match.
  const display = (value?: string) => value?.replace(/\bsp[\w-]+\b/gi, (token) =>
    token === id || spaces.has(token) || /^sp[\da-f]{8,}$/i.test(token) ? label(token) : token);
  const space = id && label(id);
  const where = display(item.where)?.trim();
  return {
    ...item,
    title: display(item.title),
    preview: display(item.preview),
    where: space && !where?.includes(space) ? (where ? `${space} · ${where}` : space) : where,
  };
}

export interface RecoveryRowEntry {
  hostId: string;
  hostName: string;
  item: RestorableSession;
}

export interface RecoverySelectionInput {
  allRows: readonly RecoveryRowEntry[];
  query: string;
  cwdScope: "cwd" | "all";
  activeSeedCwd: string;
  harnessFilter: string;
  currentAgentKey?: string;
  currentSessionKey?: string;
  isSlashResume: boolean;
  /** When true, automatically broaden empty strict `/resume` results into a labeled fallback section. */
  allowAutoFallback: boolean;
}

export interface RecoverySelectionResult {
  rows: RecoveryRowEntry[];
  currentRow: RecoveryRowEntry | null;
  fallbackNotice: string | null;
}

function rowMatchesQuery(row: RecoveryRowEntry, qLower: string): boolean {
  if (!qLower) return true;
  const { item, hostName } = row;
  const hay = `${item.title ?? ""} ${item.preview ?? ""} ${item.harness} ${item.where ?? ""} ${item.cwd ?? ""} ${item.model ?? ""} ${item.sessionKey ?? ""} ${hostName}`.toLowerCase();
  return hay.includes(qLower);
}

function isCurrentInstanceRow(
  row: RecoveryRowEntry,
  currentAgentKey?: string,
  currentSessionKey?: string,
): boolean {
  if (currentAgentKey && row.item.liveAgentKey === currentAgentKey) return true;
  if (currentSessionKey && row.item.sessionKey && row.item.sessionKey === currentSessionKey) return true;
  return false;
}

function sortRecoveryRows(list: RecoveryRowEntry[], isSlashResume: boolean): RecoveryRowEntry[] {
  // In `/resume`, prioritize recoverable stopped history & live peers cleanly by recency within priority tier.
  const rank = (src: RestorableSession["source"]) => {
    if (src === "tracked_lost") return 0;
    if (isSlashResume) return src === "uniflo_recent" ? 1 : 2;
    return src === "live" ? 1 : 2;
  };
  return [...list].sort(
    (a, b) => rank(a.item.source) - rank(b.item.source) || b.item.lastSeenAt - a.item.lastSeenAt,
  );
}

/**
 * Filters, deduplicates, excludes the currently active self-session, and provides smart zero-dead-end
 * fallback when `/resume` strict (`本目录` + `harness`) finds no other sessions on the host.
 */
export function selectRecoveryRows(input: RecoverySelectionInput): RecoverySelectionResult {
  const qLower = input.query.trim().toLowerCase();
  const targetHarness = input.harnessFilter !== "__all__" ? canonicalHarnessKey(input.harnessFilter) : "";
  const wantCwd = input.cwdScope === "cwd" && Boolean(normalizeCwdForCompare(input.activeSeedCwd));

  let currentRow: RecoveryRowEntry | null = null;
  const nonSelf: RecoveryRowEntry[] = [];
  for (const row of input.allRows) {
    if (input.isSlashResume && isCurrentInstanceRow(row, input.currentAgentKey, input.currentSessionKey)) {
      if (!currentRow) currentRow = row;
      continue;
    }
    nonSelf.push(row);
  }

  const strict = nonSelf.filter((row) => {
    if (targetHarness && canonicalHarnessKey(row.item.harness) !== targetHarness) return false;
    if (wantCwd && !cwdMatchesTarget(row.item.cwd, input.activeSeedCwd)) return false;
    if (!rowMatchesQuery(row, qLower)) return false;
    return true;
  });

  if (strict.length > 0 || !input.isSlashResume || !input.allowAutoFallback || qLower) {
    return {
      rows: sortRecoveryRows(strict, input.isSlashResume),
      currentRow,
      fallbackNotice: null,
    };
  }

  // Fallback 1: same directory (`本目录`), any harness
  if (wantCwd && targetHarness) {
    const sameDirAnyHarness = nonSelf.filter((row) => cwdMatchesTarget(row.item.cwd, input.activeSeedCwd));
    if (sameDirAnyHarness.length > 0) {
      return {
        rows: sortRecoveryRows(sameDirAnyHarness, true),
        currentRow,
        fallbackNotice: `本目录暂无其他 ${targetHarness} 历史会话，以下为本目录其他程序会话`,
      };
    }
  }

  // Fallback 2: same harness, any directory on this host
  if (targetHarness) {
    const sameHarnessAnyDir = nonSelf.filter((row) => canonicalHarnessKey(row.item.harness) === targetHarness);
    if (sameHarnessAnyDir.length > 0) {
      return {
        rows: sortRecoveryRows(sameHarnessAnyDir, true),
        currentRow,
        fallbackNotice: `本目录暂无其他 ${targetHarness} 历史会话，以下为同机其他目录的 ${targetHarness} 会话`,
      };
    }
  }

  // Fallback 3: any recent session on this host
  if (nonSelf.length > 0) {
    return {
      rows: sortRecoveryRows(nonSelf, true),
      currentRow,
      fallbackNotice: "当前目录与程序下暂无其他历史会话，以下为同机近期可恢复会话",
    };
  }

  return { rows: [], currentRow, fallbackNotice: null };
}

/** Bounded follow-up poll delays (ms) while an online host is still running post-reboot auto-recovery. */
export const RESTORE_SETTLE_FOLLOWUP_DELAYS_MS: readonly number[] = [5_000, 10_000, 15_000, 20_000, 25_000];

export interface RestoreHostSnapshot {
  autoResume: boolean;
  autoResumeAfterCrash?: boolean;
  autoResuming?: boolean;
  autoResumedCount?: number;
  unifloReady: boolean;
  trackedLostCount: number;
  /** Interrupted sessions that were actively working before restart/crash and have not been restored yet. */
  interruptedWorkingCount?: number;
  /** Post-reboot crash-recovery ledger and per-agent auto-wake outcomes reported by hostd. */
  crashRecovery?: CrashRecoverySummary;
  items: RestorableSession[];
}

/** Compact relative time formatter shared by SessionRecoveryModal and CrashRecoverySummaryStrip. */
export function shortRecoveryTimeAgo(tsMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 60) return "刚刚";
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  return `${day} 天前`;
}

/** Shortens a filesystem path to its final two segments for recovery rows. */
export function shortRecoveryPathLabel(raw?: string): string {
  if (!raw) return "";
  const clean = raw.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return clean;
  return `…/${parts.slice(-2).join("/")}`;
}

/** Formats recovery source reason into a compact PocketBadge spec. */
export function recoveryReasonBadge(reason: RestorableSession["reason"]): { label: string; tone: "pink" | "lav" | "neutral" } {
  if (reason === "live_running") return { label: "运行中", tone: "pink" };
  if (reason === "shell_reset") return { label: "重启回退终端", tone: "pink" };
  if (reason === "crash_lost") return { label: "异常中断", tone: "pink" };
  return { label: "历史会话", tone: "lav" };
}

/** Stable primitive selector summarizing post-crash wake outcomes across hosts. */
export function selectCrashRecoveryKey(cache: RestoreCacheState): string {
  const parts: string[] = [];
  for (const [hostId, snap] of Object.entries(cache.byHost)) {
    const cr = snap.crashRecovery;
    if (!cr || cr.totalPreCrash === 0) continue;
    parts.push(`${hostId}\u0002${cr.autoResumedCount}:${cr.restoredIdleCount}:${cr.failedCount}:${cr.pendingCount}:${cr.pendingRecovery ? 1 : 0}`);
  }
  parts.sort();
  return parts.join("\u0001");
}

/** Counts genuinely interrupted running sessions needing recovery (excludes idle/archived history). */
export function selectInterruptedWorkingKey(cache: RestoreCacheState): string {
  const parts: string[] = [];
  for (const [hostId, snap] of Object.entries(cache.byHost)) {
    const count =
      typeof snap.interruptedWorkingCount === "number"
        ? snap.interruptedWorkingCount
        : snap.items.filter((it) => it.source === "tracked_lost" && it.lastStatus === "working" && !it.liveAgentKey).length;
    if (count > 0) parts.push(`${hostId}\u0002${count}`);
  }
  parts.sort();
  return parts.join("\u0001");
}

export interface RestoreCacheState {
  byHost: Record<string, RestoreHostSnapshot>;
  updatedAt: number;
}

/** Stable primitive selector for topbar restore badge so background polls don't re-render the tab bar. */
export function selectTrackedLostKey(cache: RestoreCacheState): string {
  const parts: string[] = [];
  for (const [hostId, snap] of Object.entries(cache.byHost)) {
    if (snap.trackedLostCount > 0) parts.push(`${hostId}\u0002${snap.trackedLostCount}`);
  }
  parts.sort();
  return parts.join("\u0001");
}

/** Stable primitive selector of hosts currently running automatic crash/reboot recovery. */
export function selectAutoResumingKey(cache: RestoreCacheState): string {
  const hosts: string[] = [];
  for (const [hostId, snap] of Object.entries(cache.byHost)) {
    if (snap.autoResuming) hosts.push(hostId);
  }
  hosts.sort();
  return hosts.join("\u0001");
}

/** True when any online host is actively running automatic session recovery. */
export function hasAutoResumingHostFromKey(
  autoResumingKey: string,
  onlineHostIds?: ReadonlySet<string>,
): boolean {
  if (!autoResumingKey) return false;
  for (const hostId of autoResumingKey.split("\u0001")) {
    if (!hostId) continue;
    if (!onlineHostIds || onlineHostIds.has(hostId)) return true;
  }
  return false;
}

/** True when any online host in `cache` is actively running automatic session recovery. */
export function hasAutoResumingHosts(
  cache: RestoreCacheState,
  onlineHostIds?: ReadonlySet<string>,
): boolean {
  return hasAutoResumingHostFromKey(selectAutoResumingKey(cache), onlineHostIds);
}

/** Sums tracked lost sessions for currently online hosts from a pre-selected primitive key. */
export function countTrackedLostFromKey(
  trackedLostKey: string,
  onlineHostIds?: ReadonlySet<string>,
): number {
  if (!trackedLostKey) return 0;
  let total = 0;
  for (const part of trackedLostKey.split("\u0001")) {
    const sep = part.indexOf("\u0002");
    if (sep <= 0) continue;
    const hostId = part.slice(0, sep);
    if (onlineHostIds && !onlineHostIds.has(hostId)) continue;
    total += Number(part.slice(sep + 1)) || 0;
  }
  return total;
}

/** Counts tracked crash-interrupted sessions awaiting recovery across all online hosts. */
export function countTrackedLostSessions(
  cache: RestoreCacheState,
  onlineHostIds?: ReadonlySet<string>,
): number {
  return countTrackedLostFromKey(selectTrackedLostKey(cache), onlineHostIds);
}
