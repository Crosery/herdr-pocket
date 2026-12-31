import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { cpus, loadavg, uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  SHELL_HARNESSES, agentKey, canonicalUnifloHarnessId,
  type Agent, type AgentStatus, type CrashAgentActivityState, type CrashRecoveryEntrySummary, type CrashRecoverySummary, type CrashWakeOutcome,
  type RestorableSession, type RestoreListParams, type RestoreResumeResult, type SessionInfo,
} from "@herdr-pocket/protocol";
import { writeAtomicFileSyncNoFsync } from "./asyncAtomicFile.ts";
import {
  DurableSnapshotWriter, REALTIME_SNAPSHOT_DEBOUNCE_MS, buildCrashRecoverySummary, classifyCrashAgentActivity,
  diskSnapshotHasEntries, hasContinuedInBoot, hasWokenInBoot, isAutoResumePriorityEntry, ledgerAgentIdentity,
  makeWakeLedgerKey, normalizePendingCrashRecovery, normalizeWakeLedger, pruneWakeLedger, purgeWakeLedgerEntries,
  readSnapshotWithBackupFallback, readWorkingSidecarWithBackup, resolveSystemBootId,
  shouldBlockEmptySnapshotOverwrite, writeAtomicFileWithFsyncSync,
  type CrashWakeLedgerRecord, type PendingCrashRecoverySnapshot,
} from "./crashResumeLedger.ts";
import {
  SAFE_SESSION_ID_RE, buildFallbackResumeArgv, buildUnifloSearchQuery, extractSafeFlags,
  extractSessionIdFromArgv, formatInPlaceResumeCommand, formatResumeShellCommand, hasPendingShellInput,
  hasPriorShellPrompts, matchesCwdFilter, mergeSafeFlags, normalizePathForMatch, parseShellPromptLine,
  parseWhereParts, sessionIdFromKey, shellQuoteArg, stringArraysEqual, withCodexResumeCwdFlag,
} from "./sessionRestoreHelpers.ts";
import { CONFIG_DIR } from "./config.ts";
import { ensureWorkspaceTrustForCommand } from "./codexTrust.ts";
import { checkFolder, hasGarbledDisplayChars, resumeArgv, sanitizeDisplayText, withProgramPath } from "./create.ts";
import { matchesPty, returnedShell } from "./agentPty.ts";
import { HcAdapter, type HcTerminal } from "./hc.ts";
import { IS_WINDOWS } from "./platform.ts";
import { TransientRecoveryRetry, isTransientModeAShellRace, rollbackPreSendModeAFailure, type PreparedLaunch as RawPreparedLaunch } from "./sessionRecoveryRetry.ts";
import { readRestoreExtras, recoverySnapshot } from "./restoreListSnapshot.ts";
import { boundedMap } from "./boundedMap.ts";
import { adoptCrashCuts, continueAfterLaunch, normalizeTsMs, waitForWakeReady, type ContinueLaunch, type RestartContinueOptions } from "./restartContinue.ts";

export {
  buildFallbackResumeArgv, buildUnifloSearchQuery, extractSafeFlags, extractSessionIdFromArgv,
  formatInPlaceResumeCommand, formatResumeShellCommand, hasPendingShellInput, hasPriorShellPrompts,
  mergeSafeFlags, parseShellPromptLine, sessionIdFromKey, shellQuoteArg, withCodexResumeCwdFlag,
};

export const RESTORE_STATE_PATH = join(CONFIG_DIR, "agent-restore.json");

const MAX_PERSISTED_ENTRIES = 200;
const MAX_PREFETCHED_KEYS = 400;
// Retain a full tracked set and a full set of explicit history dismissals, evicting oldest first.
const MAX_DISMISSED_RECENT = 2 * MAX_PERSISTED_ENTRIES;
export const MAX_RESTORE_DISMISS_IDS = MAX_DISMISSED_RECENT;
export const MAX_RESTORE_ID_LENGTH = 200;
const MAX_RECENT_RESUMES = 200;
const ENTRY_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const RESPAWN_WINDOW_MS = 72 * 60 * 60 * 1000;
const REBOOT_AUTO_RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const NON_REBOOT_AUTO_RESUME_MAX_AGE_MS = 10 * 60 * 1000;
const ABANDONED_SHELL_RETIRE_MS = 60_000;
const UNIFLO_RECENT_WINDOW_MS = 48 * 60 * 60 * 1000;
const SAME_SHELL_EXIT_GRACE_MS = 15_000;
const RECENT_RESUME_LOCK_TTL_MS = 45_000;
const HEARTBEAT_SAVE_MS = 30 * 60 * 1000;
const SAVE_DEBOUNCE_MS = REALTIME_SNAPSHOT_DEBOUNCE_MS;
const WORKING_SIDECAR_DEBOUNCE_MS = REALTIME_SNAPSHOT_DEBOUNCE_MS;
// Match the boot prompt check: include earlier command lines as well as the editable row.
const SHELL_PROBE_LINES = 10;
/** A short coordination wait can straddle shutdown. Keep each observed active session for three minutes. */
const SHUTDOWN_TEARDOWN_WORKING_GRACE_MS = 180_000;
/** Without a sidecar only the original short shutdown signal skew is reliable evidence. */
const LEGACY_SHUTDOWN_SKEW_MS = 30_000;
const DEFAULT_SETTLE_MS = 2_000;
const UNIFLO_READY_RETRY_DELAY_MS = 500;
const WORKING_PRIORITY_STAGGER_MS = 150;
const DEFAULT_STAGGER_MS = 300;
const MAX_BACKGROUND_STAGGER_MS = 600;
const BACKGROUND_LOAD_MULTIPLIER_CAP = 2;
/** Bounded parallel concurrency for Phase-1 working tasks so interrupted active work recovers in < 1s. */
const WORKING_WAVE_CONCURRENCY = 4;
/** Strict serial concurrency (1) for Phase-2 quiet background sessions so large idle storms never stampede CPU/RAM. */
const BACKGROUND_WAVE_CONCURRENCY = 1;
/** Hard timeout bound on auxiliary Uniflo/hc calls inside `restore.list` so the UI never hangs 28s during boot load. */
const RESTORE_LIST_AUX_TIMEOUT_MS = 3_000;
const RECOVERY_LIVE_REFRESH_INTERVAL_MS = 3_000;
const ORPHAN_TMP_FILE_MAX_AGE_MS = 5 * 60 * 1000;
const MAX_ADAPTIVE_STAGGER_MS = 10_000;
const ADAPTIVE_LOAD_RATIO_THRESHOLD = 2.0;
const MAX_ADAPTIVE_LOAD_MULTIPLIER = 4;
const ADAPTIVE_BATCH_SIZE = 6;
const ADAPTIVE_BATCH_PAUSE_MS = 4_000;
const MAX_RESUMES_PER_BOOT = 32;
/** Host daemon default per-boot resume budget so large multi-space setups (40–100+ agents) never drop sessions at 32. */
export const HOST_DEFAULT_MAX_RESUMES_PER_BOOT = 128;

export type AutoResumeMode = "working_first" | "working_only";
export type RecoveryTier = "working" | "background";
const MAX_EMPTY_RECOVERY_RETRIES = 2;
const BOOT_BUCKET_DRIFT_MINUTES = 5;

export const RESUMABLE_HARNESSES = new Set([
  "claude", "claude-code", "omp", "oh-my-pi", "pi", "codex", "antigravity", "agy",
  "opencode", "kilo", "kilocode", "gemini", "minimax", "mcode", "mimocode", "mimo", "mimo-code",
  "qoder", "qodercli", "qwen", "qwen-code", "workbuddy", "codebuddy", "hermes", "factory", "droid",
  "cursor", "cursor-agent", "grok", "kimi", "kimi-code", "prime", "dsh", "dsh-tui",
  "deepseek-harness", "kiro", "kiro-cli", "deveco", "deveco-code",
]);

/** Known AI agent harnesses tracked for crash/reboot recovery (excludes plain CLI tools like vim/ssh/npm). */
export const TRACKABLE_HARNESSES = new Set([
  ...RESUMABLE_HARNESSES,
  "aider", "amp", "goose", "crush", "zcode", "commandcode", "reasonix", "crosery",
  "roo", "copilot", "devin", "craft", "openclaw", "cline", "iflow",
]);

const HARNESS_LAUNCHER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  claude: ["claude", "claude-code"],
  antigravity: ["antigravity", "agy"],
  cursor: ["cursor-agent", "cursor"],
  factory: ["droid", "factory"],
  qoder: ["qoder", "qodercli"],
  dsh: ["dsh", "dsh-tui"],
  minimax: ["minimax", "mcode"],
  mimocode: ["mimocode", "mimo"],
  kiro: ["kiro", "kiro-cli"],
};

export function isResumableHarness(harness: string): boolean {
  const low = harness.trim().toLowerCase();
  if (!low) return false;
  if (RESUMABLE_HARNESSES.has(low)) return true;
  const canonical = canonicalUnifloHarnessId(low);
  return Boolean(canonical && RESUMABLE_HARNESSES.has(canonical));
}

export interface PersistedAgentEntry {
  address: string;
  createdMs?: number;
  /** Outer terminal PTY PID (`t.pid`), used to distinguish a crash/reboot restart from an in-shell user `/exit`. */
  shellPid?: number;
  /** A PID inherited from an earlier boot cannot prove a same-shell exit. */
  shellBootKey?: string;
  keep?: boolean;
  cwd?: string;
  where?: string;
  spaceId?: string;
  tabId?: string;
  harness: string;
  label?: string;
  title?: string;
  lastTaskSummary?: string;
  model?: string;
  lastStatus?: AgentStatus;
  activityState?: CrashAgentActivityState;
  activeSwarm?: boolean;
  swarmWorkersWorking?: number;
  subagentsWorking?: number;
  autoResumeEligible?: boolean;
  /** Override for crash evidence, grace-only recovery, or a successful launch pending the next live observation. */
  interruptedWorking?: boolean;
  /** Timestamp when this agent was last observed actively `working`, used to prioritize recovery order. */
  lastWorkingAt?: number;
  /** Root Uniflo session key (never a transient subagent key). */
  sessionKey?: string;
  sessionId?: string;
  conversationId?: string;
  sourceBootId?: string;
  /** Last reset observed for this terminal, used to retire its old recovery target. */
  sessionClearedAt?: number;
  /** Sanitized launch flags preserved across restarts (e.g. Claude `--permission-mode`, `--model`). */
  safeFlags?: string[];
  /** Canonical Uniflo resume argv cached at record time for instant post-reboot recovery. */
  cachedResumeArgv?: string[];
  lastSeenAt: number;
  /** At-most-once guard per `(bootKey, generation)` so a failing CLI never retries in a loop. */
  lastResumeKey?: string;
  /** Durable receipt written before any continuation bytes are handed to the terminal. */
  lastContinueKey?: string;
  /**
   * Shell PID already observed sitting bare after a restart and skipped/abandoned by the user.
   * Prevents a later `hostd` restart from injecting into a shell the user chose to keep using.
   */
  observedBareShellPid?: number;
  observedBareShellBootKey?: string;
  /** An idle timer retires automatic recovery only. Actual shell use also retires on-demand wake. */
  passiveBareShell?: boolean;
  /**
   * Timestamp when the agent cleanly returned to a bare shell on the SAME `shellPid` (user `/exit`).
   * Persisted immediately so an immediate shutdown before the 15s grace period never resurrects it.
   */
  exitedToShellAt?: number;
  exitedShellPid?: number;
}

export interface RestoreStateFile {
  version: 1;
  /** Quantized OS boot minute epoch (`Math.round((now - uptime*1000) / 60_000)`). */
  bootBucket: number;
  /** Immutable kernel boot UUID (macOS `kern.bootsessionuuid`, Linux `boot_id`, Windows boot epoch). */
  bootId?: string;
  updatedAt: number;
  entries: Record<string, PersistedAgentEntry>;
  dismissedRecentKeys?: string[];
  /** Frozen prior-boot snapshot retained across empty-terminal startups until recovery completes. */
  pendingCrashRecovery?: PendingCrashRecoverySnapshot<PersistedAgentEntry>;
  /** Per-`(bootId, agentId)` durable wake & continuation ledger preventing duplicate resumes/loops. */
  wakeLedger?: Record<string, CrashWakeLedgerRecord>;
}

export interface SessionRestorerDeps extends RestartContinueOptions {
  statePath?: string;
  /** Current host device ID (for constructing canonical `Agent.key` on manual resume). */
  deviceId?: () => string;
  /** Defaults to `true` unless `readOnly` is set. Controls mutating `hc keep` / sends. */
  writable?: () => boolean;
  /** Defaults to `true` unless readOnly / config disables auto-resume. */
  autoResumeEnabled?: () => boolean;
  /** Optional explicit post-crash auto-resume gate (defaults to `true`). */
  autoResumeAfterCrash?: () => boolean;
  /** Policy for crash/reboot auto-resume (`"working_first"` default vs `"working_only"`). */
  autoResumeMode?: () => AutoResumeMode;
  /** Fired whenever auto-recovery quietly restores a previously non-working session so hostd suppresses attention popups. */
  onQuietSessionRestored?: (info: {
    address: string;
    harness: string;
    prevStatus?: AgentStatus;
    inPlace: boolean;
  }) => void;
  /** Returns live `hc` terminals map. */
  getTerminals: () => ReadonlyMap<string, HcTerminal>;
  /** Refreshes live `hc` terminal list before making a resume decision. */
  refreshLiveTerminals: () => Promise<void>;
  /** Lists all `hc` terminals including `finished` ones (for legacy `keep: false` crash recovery). */
  listAllTerminals: () => Promise<HcTerminal[]>;
  /** Enables `keep: true` on a live terminal (`hc keep <addr>`). */
  setKeep: (address: string, enabled: boolean) => Promise<void>;
  /** Called only with a validated launch folder, before the final terminal ownership check. */
  prepareLaunchFolder?: (folder: string, harness: string) => void | Promise<void>;
  /** Sends a command into a revived bare shell terminal. */
  sendToTerminal: (address: string, cmd: string) => Promise<void>;
  /** Optional cleanup hook to close an idle replaced terminal after in-instance resume spawns cleanly. */
  closeTerminal?: (address: string) => Promise<void>;
  /** Reads visible tail lines of a live terminal to verify no user input is pending at prompt. */
  snapshotTerminalTail: (address: string, lines?: number) => Promise<string>;
  /** Spawns a new kept terminal for a crash-killed `keep: false` entry or stopped Uniflo session. */
  respawnTerminal: (opts: {
    argv: string[];
    folder?: string;
    space?: string;
    spaceName?: string;
    tabName?: string;
  }) => Promise<{ space: string; tab: string; terminal: string; receipt?: HcTerminal }>;
  /** Resolves a subagent session key back to its root main conversation key via Uniflo. */
  rootSessionKey?: (sessionKey: string) => string;
  /** True when Uniflo is currently connected on this host. */
  unifloReady?: () => boolean;
  /** Optional hook to auto-start/wait for local Uniflo daemon before post-reboot recovery launches agents. */
  ensureUnifloReady?: () => Promise<boolean>;
  /** Optional callback fired after an auto-recovery pass launches one or more sessions. */
  onRecoveryCompleted?: (result: { resumedInPlace: number; respawned: number; skipped: number }) => void;
  /** Lists recent Uniflo sessions for 1-click recovery of stopped conversations. */
  listRecentUnifloSessions?: (limit: number) => Promise<SessionInfo[]>;
  /** Optional filtered Uniflo session query (used by `/resume` search beyond 48h). */
  queryUnifloSessions?: (q: string | undefined, limit: number) => Promise<SessionInfo[]>;
  /** Asks Uniflo for the canonical resume argv for `sessionKey`. */
  unifloResume: (sessionKey: string) => Promise<{ supported: boolean; argv?: unknown; cwd?: string } | null>;
  /** Installed launcher IDs (from `LAUNCHERS`). */
  installedLaunchers: () => Promise<string[]>;
  /** Re-collects current live agents (after refreshing `hc`). */
  collectAgents: () => Agent[];
  /** Local snapshot for the read-only fast path while boot discovery is active. */
  publishedAgents?: () => readonly Agent[];
  /** Structured logging hook. */
  log: (level: "debug" | "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
  /** Testability hooks. */
  now?: () => number;
  bootBucket?: () => number;
  bootId?: () => string | undefined;
  /** Returns current CPU load ratio (`loadavg[0] / cpuCores`) for load-aware boot pacing. */
  loadRatio?: () => number;
  /** Optional per-boot auto-resume cap override (default 32). */
  maxResumesPerBoot?: number;
  settleMs?: number;
  staggerMs?: number;
  saveDebounceMs?: number;
  sameShellExitGraceMs?: number;
  abandonedShellRetireMs?: number;
  recentResumeLockTtlMs?: number;
  restoreListAuxTimeoutMs?: number;
}

/** Computes a jitter-tolerant OS boot minute bucket (immune to minor NTP drift). */
export function currentBootBucket(nowMs = Date.now(), uptimeSec = uptime()): number {
  return Math.round((nowMs - Math.max(0, uptimeSec) * 1000) / 60_000);
}

/**
 * Reads an immutable per-boot OS identifier (cached once per process):
 * macOS `kern.bootsessionuuid`, Linux `/proc/sys/kernel/random/boot_id`, Windows boot epoch.
 */
export function currentBootId(): string | undefined {
  return resolveSystemBootId();
}

/**
 * Determines whether a live terminal is actually sitting at a bare shell at the OS process level.
 * Immune to stale `docs.json` `meta.app` overrides that make `HcAdapter.toAgent()` set `isShell = false`.
 */
export function isActualBareShell(t: HcTerminal | undefined, agent?: Agent): boolean {
  if (!t) return Boolean(agent?.isShell);
  if (returnedShell(t)) return true;
  if (t.status) return false;
  if (t.foreground?.argv?.[0] || t.argv?.[0]) {
    // Strip leading `-` from POSIX login shells (`-zsh`, `-bash`, `-fish`).
    const h = HcAdapter.harness(t).toLowerCase().replace(/^-+/, "");
    return SHELL_HARNESSES.has(h);
  }
  return Boolean(agent?.isShell || agent?.exitedToShell || agent?.dormant);
}

/** Normalizes harness aliases (`agy` -> `antigravity`, `claude-code` -> `claude`, etc.). */
export function canonicalHarnessName(harness: string): string {
  const low = harness.trim().toLowerCase();
  if (!low) return "";
  return canonicalUnifloHarnessId(low) ?? low;
}

/** True when `harness` (or its canonical alias) is a known AI agent harness. */
export function isTrackableHarnessName(harness: string): boolean {
  const low = harness.trim().toLowerCase();
  if (!low) return false;
  if (TRACKABLE_HARNESSES.has(low)) return true;
  const canonical = canonicalUnifloHarnessId(low);
  return Boolean(canonical && TRACKABLE_HARNESSES.has(canonical));
}

/**
 * Builds a canonical deduplication identity (`<canonicalHarness>:<sessionId>`) so harness aliases
 * like `agy:<uuid>` and `antigravity:<uuid>` or `claude-code:<uuid>` and `claude:<uuid>` collapse to one key.
 */
export function canonicalSessionIdentity(
  harness?: string,
  sessionKey?: string,
  sessionId?: string,
): string | undefined {
  const sid = sessionId && SAFE_SESSION_ID_RE.test(sessionId) ? sessionId : sessionIdFromKey(sessionKey);
  if (!sid) return undefined;
  const keyPrefix = sessionKey && sessionKey.includes(":") ? sessionKey.slice(0, sessionKey.indexOf(":")) : undefined;
  const canon = canonicalHarnessName(keyPrefix || harness || "");
  return canon ? `${canon}:${sid}` : undefined;
}

/** Synchronous atomic write; enables blocking `fsyncSync` ONLY for shutdown flushes & critical continuation claims. */
function writeAtomicFileSync(targetPath: string, content: string, syncFsync = false): void {
  if (syncFsync) writeAtomicFileWithFsyncSync(targetPath, content);
  else writeAtomicFileSyncNoFsync(targetPath, content);
}

/** Returns true only for known AI agent harnesses or Uniflo-tracked sessions (excludes vim/ssh/npm/etc.). */
export function isTrackableAgent(agent: Agent): boolean {
  if (agent.sessionKey) return true;
  return isTrackableHarnessName(agent.harness);
}

/**
 * Sorts recovery candidates so previously-running (`working` / `swarm` / `waiting` / `autoResumeEligible`)
 * sessions ALWAYS recover first, ordered by most-recent working activity and lastSeenAt.
 */
export function sortEntriesForRecovery(entries: readonly PersistedAgentEntry[]): PersistedAgentEntry[] {
  return [...entries].sort((a, b) => {
    const aWorking = a.lastStatus === "working" || a.activeSwarm || a.autoResumeEligible ? 1 : 0;
    const bWorking = b.lastStatus === "working" || b.activeSwarm || b.autoResumeEligible ? 1 : 0;
    if (aWorking !== bWorking) return bWorking - aWorking;
    const aWorkAt = a.lastWorkingAt ?? 0;
    const bWorkAt = b.lastWorkingAt ?? 0;
    if (aWorkAt !== bWorkAt) return bWorkAt - aWorkAt;
    return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
  });
}

/** Returns true iff `deadT` is a finished terminal killed by a host/daemon restart rather than user exit. */
function isCrashKilledFinishedTerminal(
  deadT: HcTerminal | undefined,
  entry: PersistedAgentEntry,
  previousSavedAt: number,
): boolean {
  if (!deadT || deadT.state !== "finished") return false;
  if (deadT.exit_code !== null && deadT.exit_code !== undefined) return false;
  if (deadT.reason && deadT.reason !== "stopped_by_restart") return false;
  if (entry.createdMs && deadT.created_ms && entry.createdMs !== deadT.created_ms) return false;
  // Reject terminals that already finished well before hostd's previous state snapshot (e.g. an earlier standalone hc restart).
  if (
    typeof deadT.finished_ms === "number" &&
    deadT.finished_ms > 0 &&
    previousSavedAt > 0 &&
    deadT.finished_ms < previousSavedAt - 120_000
  ) {
    return false;
  }
  return true;
}

/**
 * Event-driven crash/reboot agent persistence, Uniflo session recorder & fast recovery engine.
 *
 * - Zero idle polling timers: observes changes pushed via `Host.publishNow()`, resolves root Uniflo
 *   conversations (never transient subagents), caches canonical Uniflo resume argv once per session,
 *   writes atomically ONLY on structural changes (never on working<->idle churn), and self-heals
 *   `keep: true` on live top-level workspace terminals.
 * - Protects against false resurrection of manual `/exit` (immediate persisted flag + one-shot 15s
 *   grace timer), abandoned bare shells (`observedBareShellPid` + prompt history + recency caps),
 *   and duplicate launches (shared synchronous in-flight & recent-resume lock across auto & manual).
 * - Exposes `listRestorable()`, `resumeSession()`, and `dismissSession()` for instant 1-click UI recovery
 *   of both crash-lost tracked terminals and recent stopped Uniflo root conversations.
 */
export class AgentSessionRestorer {
  private deps: SessionRestorerDeps;
  private statePath: string;
  private readonly stateWriter: DurableSnapshotWriter;
  private readonly sidecarWriter: DurableSnapshotWriter;
  private state: RestoreStateFile;
  private pendingCrashRecovery: PendingCrashRecoverySnapshot<PersistedAgentEntry> | undefined;
  private wakeLedger: Record<string, CrashWakeLedgerRecord> = {};
  private previousBootBucket: number | null = null;
  private previousBootId: string | undefined = undefined;
  private previousStateSavedAt = 0;
  private lastDiskWriteAt = 0;
  private saveFailureBackoffMs = 0;
  private nextSaveRetryAt = 0;
  private lastSavedSig = "";
  private dirty = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private workingSidecarTimer: NodeJS.Timeout | null = null;
  private lastWorkingSidecarSig = "";
  /** The identity exposed in the snapshot must still own this address at the first wake probe. */
  private readonly dormantOwners = new WeakMap<Agent, HcTerminal>();
  /** Only lives for one recovery pass. An explicit message takes the place of an unsent continuation. */
  private readonly recoveryInput = new Map<string, "explicit" | "automatic">();
  private readonly nativeActivity = new Map<string, AgentStatus>();
  private readonly recoveryStop = new AbortController();
  private crashCutsProbed = false;
  /** Immutable pre-reboot working addresses captured at startup before early `observe()` ticks can demote them. */
  private bootWorkingAddrs = new Set<string>();
  /** Concurrent clicks and sends share one launch and receive its existing agent. */
  private inFlightManualResumes = new Map<string, Promise<RestoreResumeResult>>();
  private recoveryTimer: NodeJS.Timeout | null = null;
  private sameShellTimer: NodeJS.Timeout | null = null;
  private recoveryInFlight = false;
  private emptyRecoveryRetries = 0;
  private transientRetry = new TransientRecoveryRetry();
  private autoResumedCount = 0;
  private deferredForUniflo = false;
  private stopped = false;
  /** Live terminal addresses seen on the previous `observe()` tick (used to detect sudden hc crashes). */
  private lastObservedLiveAddrs = new Set<string>();
  /** Addresses for which we already attempted `hc keep` during this hostd process lifetime. */
  private keepAttempted = new Set<string>();
  /** Session keys for which we already prefetched canonical Uniflo resume argv. */
  private resumePrefetched = new Set<string>();
  /** Tracks live terminals that returned to a bare shell on the SAME outer `shellPid` (intentional user exit). */
  private sameShellSince = new Map<string, number>();
  /** Tracks live terminals sitting at a NEW bare `shellPid` while hostd is running, to retire abandoned shells. */
  private bareNewShellSince = new Map<string, { pid: number; since: number }>();
  /** Tracks `(address:pid)` pairs already evaluated for quiet suppression when `herdr-core` self-restored them across reboot. */
  private bootQuietChecked = new Set<string>();
  /** Hide dismissed roots if they are rediscovered by a later history scan. */
  private dismissedRecentKeys = new Set<string>();
  /** Synchronous mutual-exclusion lock across auto-resume and manual `restore.resume` calls. */
  private inFlightResumeKeys = new Set<string>();
  /** Recently launched terminal/session keys (TTL 45s) so double-clicks / Uniflo lag never duplicate agents. */
  private recentResumes = new Map<string, number>();

  constructor(deps: SessionRestorerDeps) {
    this.deps = deps;
    this.statePath = deps.statePath ?? RESTORE_STATE_PATH;
    this.stateWriter = new DurableSnapshotWriter(this.statePath);
    this.sidecarWriter = new DurableSnapshotWriter(this.workingSidecarPath());
    const now = this.now();
    const curBoot = this.bootBucket();
    const curBootId = this.bootId();
    this.cleanupOrphanTmpFiles(now);
    const loaded = this.loadState();
    if (loaded) {
      this.dismissedRecentKeys = new Set(loaded.dismissedRecentKeys);
      this.wakeLedger = loaded.wakeLedger ? { ...loaded.wakeLedger } : {};
      this.pendingCrashRecovery = loaded.pendingCrashRecovery;
      this.previousBootBucket = loaded.pendingCrashRecovery?.sourceBootBucket ?? loaded.bootBucket;
      this.previousBootId = loaded.pendingCrashRecovery?.sourceBootId ?? loaded.bootId;
      this.previousStateSavedAt = loaded.updatedAt || 0;
      this.lastDiskWriteAt = loaded.updatedAt || now;
      const mergedEntries: Record<string, PersistedAgentEntry> = { ...(loaded.pendingCrashRecovery?.entries ?? {}), ...loaded.entries };
      this.state = {
        version: 1,
        bootBucket: curBoot,
        ...(curBootId ? { bootId: curBootId } : {}),
        updatedAt: loaded.updatedAt || now,
        entries: mergedEntries,
      };
      this.pruneStale(now);
      const rebooted = this.hasRebooted();
      const boot = this.bootKey();
      const priorBootKey = this.previousBootId ?? String(this.previousBootBucket ?? loaded.bootBucket);
      for (const [addr, entry] of Object.entries(this.state.entries)) {
        if (rebooted) {
          entry.shellBootKey ??= priorBootKey;
          entry.sourceBootId ??= priorBootKey;
        }
        // Migrate old PID-only records while the original file's boot is still known.
        if (entry.observedBareShellPid !== undefined) {
          if (entry.observedBareShellBootKey ? entry.observedBareShellBootKey !== boot : rebooted) {
            delete entry.observedBareShellPid;
            delete entry.observedBareShellBootKey;
            delete entry.passiveBareShell;
          } else entry.observedBareShellBootKey = boot;
        }
        if (isAutoResumePriorityEntry(entry, this.bootWorkingAddrs)) {
          this.bootWorkingAddrs.add(addr);
        }
      }
      if (rebooted && Object.keys(this.state.entries).length > 0 && !this.pendingCrashRecovery) {
        this.pendingCrashRecovery = {
          sourceBootId: priorBootKey,
          sourceBootBucket: this.previousBootBucket ?? loaded.bootBucket,
          capturedAt: loaded.updatedAt || now,
          frozenAt: now,
          reason: "unconsumed_prior_boot",
          entries: { ...this.state.entries },
        };
      }
      this.lastSavedSig = this.computeEntriesSig();
    } else {
      this.previousBootBucket = curBoot;
      this.previousBootId = curBootId;
      this.previousStateSavedAt = 0;
      this.lastDiskWriteAt = now;
      this.state = {
        version: 1,
        bootBucket: curBoot,
        ...(curBootId ? { bootId: curBootId } : {}),
        updatedAt: now,
        entries: {},
      };
    }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private bootBucket(): number {
    return this.deps.bootBucket ? this.deps.bootBucket() : currentBootBucket(this.now());
  }

  private bootId(): string | undefined {
    if (this.deps.bootId) return this.deps.bootId();
    // If caller explicitly mocks `bootBucket` (e.g. unit tests), do not let the host Linux `boot_id` shadow it.
    if (this.deps.bootBucket) return undefined;
    return currentBootId();
  }

  private hasRebooted(): boolean {
    const curId = this.bootId();
    if (curId && this.previousBootId) {
      return curId !== this.previousBootId;
    }
    const curBoot = this.bootBucket();
    return this.previousBootBucket !== null && Math.abs(curBoot - this.previousBootBucket) >= BOOT_BUCKET_DRIFT_MINUTES;
  }

  private bootKey(): string {
    return this.bootId() ?? String(this.bootBucket());
  }

  private canonicalSessionKey(key: string | undefined): string | undefined {
    if (!key) return undefined;
    const trimmed = key.trim();
    if (!trimmed) return undefined;
    return this.deps.rootSessionKey ? this.deps.rootSessionKey(trimmed) : trimmed;
  }

  private pruneRecentResumes(now: number): void {
    const ttl = this.deps.recentResumeLockTtlMs ?? RECENT_RESUME_LOCK_TTL_MS;
    for (const [k, ts] of this.recentResumes.entries()) {
      if (now - ts >= ttl) this.recentResumes.delete(k);
    }
    if (this.recentResumes.size > MAX_RECENT_RESUMES) {
      const oldest = [...this.recentResumes.entries()].sort((a, b) => a[1] - b[1]);
      for (let i = 0; i < oldest.length - MAX_RECENT_RESUMES; i += 1) {
        this.recentResumes.delete(oldest[i]![0]);
      }
    }
  }

  /**
   * Synchronously claims an exclusive launch lock for `(address, rootSessionKey, canonicalId)` across both
   * automatic recovery and manual `restore.resume`. Returns the claimed lock keys, or `null` if
   * another launch for the same terminal/session is already in flight or ran within the TTL window.
   */
  private claimResumeLock(address?: string, rootKey?: string, canonicalId?: string): string[] | null {
    const now = this.now();
    this.pruneRecentResumes(now);
    const keys: string[] = [];
    if (address) keys.push(`term:${address}`);
    if (rootKey) keys.push(`sess:${rootKey}`);
    if (canonicalId) keys.push(`canon:${canonicalId}`);
    if (keys.length === 0) return [];
    for (const k of keys) {
      if (this.inFlightResumeKeys.has(k) || this.recentResumes.has(k)) return null;
    }
    for (const k of keys) {
      this.inFlightResumeKeys.add(k);
      this.recentResumes.set(k, now);
    }
    return keys;
  }

  private releaseResumeLock(keys: readonly string[], succeeded: boolean): void {
    for (const k of keys) {
      this.inFlightResumeKeys.delete(k);
      if (!succeeded) this.recentResumes.delete(k);
    }
  }

  private backupPath(): string {
    return `${this.statePath}.bak`;
  }

  /** Tiny sidecar persisting ONLY the active `working` address map so power loss never loses running-task priority without rewriting the full structural state file on status churn. */
  private workingSidecarPath(): string {
    return `${this.statePath}.running`;
  }

  /** Best-effort cleanup of stale `.tmp.<pid>.<ts>` files left behind by a sudden power loss mid-write. */
  private cleanupOrphanTmpFiles(now: number): void {
    try {
      const dir = dirname(this.statePath);
      if (!existsSync(dir)) return;
      const basePrefix = `${basename(this.statePath)}`;
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(basePrefix) || !name.includes(".tmp.")) continue;
        const full = join(dir, name);
        try {
          const st = statSync(full);
          if (now - st.mtimeMs >= ORPHAN_TMP_FILE_MAX_AGE_MS) {
            unlinkSync(full);
          }
        } catch {
          // ignore concurrent cleanup or permission errors
        }
      }
    } catch {
      // ignore unreadable state directory
    }
  }

  private buildWorkingSidecarPayload(now: number) {
    const working: Record<string, number> = {};
    const recent: Record<string, number> = {};
    const activity: NonNullable<ReturnType<typeof readWorkingSidecarWithBackup>>["activity"] = {};
    for (const [addr, e] of Object.entries(this.state.entries)) {
      if (e.exitedToShellAt != null) continue;
      const active = e.lastStatus === "working" || e.activeSwarm === true || e.activityState === "swarm" ||
        e.activityState === "waiting" || (e.lastStatus === "blocked" && e.lastWorkingAt !== undefined);
      if (active) working[addr] = e.lastWorkingAt ?? e.lastSeenAt ?? now;
      else if (e.lastWorkingAt && now >= e.lastWorkingAt && now - e.lastWorkingAt <= SHUTDOWN_TEARDOWN_WORKING_GRACE_MS) {
        recent[addr] = e.lastWorkingAt;
      }
      if (e.activityState && (e.activityState !== "idle" || e.lastTaskSummary)) {
        activity[addr] = {
          activityState: e.activityState,
          ...(e.activeSwarm ? { activeSwarm: true } : {}),
          ...(e.swarmWorkersWorking ? { swarmWorkersWorking: e.swarmWorkersWorking } : {}),
          ...(e.subagentsWorking ? { subagentsWorking: e.subagentsWorking } : {}),
          ...(e.autoResumeEligible !== undefined ? { autoResumeEligible: e.autoResumeEligible } : {}),
          ...(e.lastTaskSummary ? { lastTaskSummary: e.lastTaskSummary } : {}),
          updatedAt: e.lastSeenAt || now,
        };
      }
    }
    const sig = JSON.stringify([Object.keys(working).sort(), recent, activity]);
    const payload = `${JSON.stringify({
      version: 1,
      bootId: this.bootKey(),
      updatedAt: now,
      working,
      recentWorking: { capturedAt: now, working: recent },
      ...(Object.keys(activity).length ? { activity } : {}),
    })}\n`;
    return { sig, payload, isEmpty: Object.keys(working).length === 0 && Object.keys(recent).length === 0 };
  }

  private removePendingCrashEntry(addr: string): void {
    if (!this.pendingCrashRecovery?.entries?.[addr]) return;
    delete this.pendingCrashRecovery.entries[addr];
    if (Object.keys(this.pendingCrashRecovery.entries).length === 0) {
      this.pendingCrashRecovery = undefined;
    }
  }

  private flushWorkingSidecar(force = false, syncFsync = false): void {
    if (this.workingSidecarTimer) { clearTimeout(this.workingSidecarTimer); this.workingSidecarTimer = null; }
    const { sig, payload, isEmpty } = this.buildWorkingSidecarPayload(this.now());
    if (isEmpty && !this.lastWorkingSidecarSig && this.pendingCrashRecovery && Object.keys(this.pendingCrashRecovery.entries).length > 0) return;
    if (!force && !this.sidecarWriter.isBusy() && sig === this.lastWorkingSidecarSig) return;
    this.sidecarWriter.bumpGeneration();
    try {
      writeAtomicFileSync(this.workingSidecarPath(), payload, syncFsync);
      try { writeAtomicFileSync(`${this.workingSidecarPath()}.bak`, payload, syncFsync); } catch {}
      this.lastWorkingSidecarSig = sig;
    } catch { /* Best-effort priority hint; never fail hostd on transient disk error. */ }
  }

  private flushWorkingSidecarAsync(): void {
    if (this.workingSidecarTimer) { clearTimeout(this.workingSidecarTimer); this.workingSidecarTimer = null; }
    const { sig, payload, isEmpty } = this.buildWorkingSidecarPayload(this.now());
    if (isEmpty && this.pendingCrashRecovery && Object.keys(this.pendingCrashRecovery.entries).length > 0) return;
    if (!this.sidecarWriter.isBusy() && sig === this.lastWorkingSidecarSig) return;
    void this.sidecarWriter.enqueue({ content: payload, backupPath: `${this.workingSidecarPath()}.bak` }).then((outcome) => {
      if (outcome.committed) this.lastWorkingSidecarSig = sig;
    });
  }

  private scheduleWorkingSidecarSave(): void {
    if (this.stopped || this.workingSidecarTimer) return;
    const delayMs = Math.min(WORKING_SIDECAR_DEBOUNCE_MS, this.deps.saveDebounceMs ?? WORKING_SIDECAR_DEBOUNCE_MS);
    this.workingSidecarTimer = setTimeout(() => { this.workingSidecarTimer = null; this.flushWorkingSidecarAsync(); }, delayMs);
    this.workingSidecarTimer.unref?.();
  }

  private cleanPersistedEntries(rawEntries: unknown): Record<string, PersistedAgentEntry> {
    const cleanEntries: Record<string, PersistedAgentEntry> = {};
    if (!rawEntries || typeof rawEntries !== "object" || Array.isArray(rawEntries)) return cleanEntries;
    for (const [addr, val] of Object.entries(rawEntries as Record<string, unknown>)) {
      if (!addr || !val || typeof val !== "object" || Array.isArray(val)) continue;
      const e = val as Partial<PersistedAgentEntry>;
      if (typeof e.harness !== "string" || !e.harness.trim()) continue;
      if ((e.sessionKey !== undefined && typeof e.sessionKey !== "string") ||
          (e.sessionId !== undefined && typeof e.sessionId !== "string")) continue;
      const lastSeenAt = typeof e.lastSeenAt === "number" && Number.isFinite(e.lastSeenAt) ? e.lastSeenAt : 0;
      cleanEntries[addr] = {
        ...(e as PersistedAgentEntry),
        address: typeof e.address === "string" && e.address.trim() ? e.address.trim() : addr,
        harness: e.harness.trim(),
        lastSeenAt,
      };
    }
    return cleanEntries;
  }

  private readStateFile(path: string): RestoreStateFile | null {
    try {
      if (!existsSync(path)) return null;
      const text = readFileSync(path, "utf8");
      if (!text.trim()) return null;
      const raw = JSON.parse(text) as Partial<RestoreStateFile>;
      if (!raw || typeof raw !== "object" || !raw.entries || typeof raw.entries !== "object" || Array.isArray(raw.entries)) {
        return null;
      }
      const cleanEntries = this.cleanPersistedEntries(raw.entries);
      const pendingCrashRecovery = normalizePendingCrashRecovery(raw.pendingCrashRecovery, (x) => this.cleanPersistedEntries(x));
      const wakeLedger = normalizeWakeLedger(raw.wakeLedger);
      const bootBucket =
        typeof raw.bootBucket === "number" && Number.isFinite(raw.bootBucket) ? raw.bootBucket : this.bootBucket();
      return {
        version: 1,
        bootBucket,
        ...(typeof raw.bootId === "string" && raw.bootId.trim() ? { bootId: raw.bootId.trim() } : {}),
        updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : this.now(),
        entries: cleanEntries,
        ...(pendingCrashRecovery ? { pendingCrashRecovery } : {}),
        ...(Object.keys(wakeLedger).length ? { wakeLedger } : {}),
        ...(Array.isArray(raw.dismissedRecentKeys) ? { dismissedRecentKeys: raw.dismissedRecentKeys
          .filter((key): key is string => typeof key === "string" && !!key && key.length <= MAX_RESTORE_ID_LENGTH)
          .slice(-MAX_DISMISSED_RECENT) } : {}),
      };
    } catch {
      return null;
    }
  }

  private loadState(): RestoreStateFile | null {
    const readRes = readSnapshotWithBackupFallback(this.statePath, this.backupPath(), (p) => this.readStateFile(p));
    if (readRes.source === "backup" && readRes.data) {
      this.deps.log("warn", "agent-restore primary state missing or corrupt; recovered from .bak backup", {
        entries: Object.keys(readRes.data.entries).length,
      });
    }
    const loaded = readRes.data;
    if (!loaded) return null;
    const sidecar = readWorkingSidecarWithBackup(this.workingSidecarPath());
    const newest = sidecar && sidecar.updatedAt >= loaded.updatedAt;
    const now = this.now();
    for (const [addr, entry] of Object.entries(loaded.entries)) {
      if (entry.exitedToShellAt != null) continue;
      const act = newest ? sidecar?.activity?.[addr] : undefined;
      if (act) {
        entry.activityState = act.activityState;
        if (act.activeSwarm) entry.activeSwarm = true;
        if (act.swarmWorkersWorking) entry.swarmWorkersWorking = act.swarmWorkersWorking;
        if (act.subagentsWorking) entry.subagentsWorking = act.subagentsWorking;
        if (act.autoResumeEligible !== undefined) entry.autoResumeEligible = act.autoResumeEligible;
        if (act.lastTaskSummary) entry.lastTaskSummary = act.lastTaskSummary;
      }
      const recent = sidecar?.recentWorking?.working[addr];
      const correlated = recent !== undefined && (newest || recent === entry.lastWorkingAt) &&
        now >= recent && now - recent <= SHUTDOWN_TEARDOWN_WORKING_GRACE_MS;
      const attention = !newest && entry.lastStatus === "blocked" && sidecar?.working[addr] ? entry.lastWorkingAt : undefined;
      const workAt = (newest ? sidecar.working[addr] : attention) ?? (correlated ? recent : undefined);
      if (workAt !== undefined) {
        if ((!newest || sidecar.working[addr] === undefined) && entry.interruptedWorking === undefined)
          entry.interruptedWorking = false;
        entry.lastStatus = "working";
        entry.lastWorkingAt = Math.max(entry.lastWorkingAt ?? 0, workAt);
      } else if (newest) {
        if (entry.lastStatus === "working" && !entry.activeSwarm) entry.lastStatus = "idle";
        delete entry.interruptedWorking;
      } else if (loaded.updatedAt > 0 && typeof entry.lastWorkingAt === "number" &&
        loaded.updatedAt >= entry.lastWorkingAt && loaded.updatedAt - entry.lastWorkingAt <= LEGACY_SHUTDOWN_SKEW_MS) {
        if (entry.lastStatus !== "working") entry.interruptedWorking ??= false;
        entry.lastStatus = "working";
      }
    }
    return loaded;
  }

  private pruneStale(now: number): boolean {
    let changed = false;
    const graceMs = this.deps.sameShellExitGraceMs ?? SAME_SHELL_EXIT_GRACE_MS;
    const entries = Object.entries(this.state.entries);
    for (const [addr, e] of entries) {
      if (
        !e ||
        typeof e.harness !== "string" ||
        now - (e.lastSeenAt || 0) > ENTRY_TTL_MS ||
        (typeof e.exitedToShellAt === "number" && now - e.exitedToShellAt >= graceMs)
      ) {
        delete this.state.entries[addr];
        changed = true;
      }
    }
    const remaining = Object.entries(this.state.entries);
    if (remaining.length > MAX_PERSISTED_ENTRIES) {
      remaining.sort((a, b) => (a[1].lastSeenAt || 0) - (b[1].lastSeenAt || 0));
      const drop = remaining.length - MAX_PERSISTED_ENTRIES;
      for (let i = 0; i < drop; i += 1) {
        delete this.state.entries[remaining[i]![0]];
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Computes a deterministic signature of STRUCTURAL recovery fields only.
   * Excludes volatile display metadata (`title`, `model`, `lastStatus`, `lastSeenAt`) so working<->idle
   * churn never rewrites the main state file; active working-set priority is persisted separately in `.running`.
   */
  private computeEntriesSig(): string {
    return JSON.stringify(
      Object.entries(this.state.entries)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([addr, e]) => [
          addr,
          e.createdMs ?? 0,
          e.shellPid ?? 0,
          e.shellBootKey ?? "",
          e.keep ? 1 : 0,
          e.cwd ?? "",
          e.where ?? "",
          e.spaceId ?? "",
          e.tabId ?? "",
          e.harness,
          e.label ?? "",
          e.sessionKey ?? "",
          e.sessionId ?? "",
          e.conversationId ?? "",
          e.activeSwarm ? 1 : 0,
          e.sourceBootId ?? "",
          e.sessionClearedAt ?? 0,
          e.safeFlags ?? [],
          e.cachedResumeArgv ?? [],
          e.interruptedWorking,
          e.lastResumeKey ?? "",
          e.lastContinueKey ?? "",
          e.observedBareShellPid ?? 0,
          e.observedBareShellBootKey ?? "",
          e.passiveBareShell,
          e.exitedToShellAt ? 1 : 0,
          e.exitedShellPid ?? 0,
        ]),
    );
  }

  private scheduleSave(delayMs?: number): void {
    if (this.stopped) return;
    this.dirty = true;
    const now = this.now();
    const baseDelay = delayMs ?? this.deps.saveDebounceMs ?? SAVE_DEBOUNCE_MS;
    const backoffRemain = this.nextSaveRetryAt > now ? this.nextSaveRetryAt - now : 0;
    const targetDelay = Math.max(baseDelay, backoffRemain);
    if (this.saveTimer) {
      // If caller requested a faster save (e.g. manual /exit persistence) and we are not in failure backoff, shorten pending debounce.
      if (backoffRemain === 0 && delayMs !== undefined && delayMs < (this.deps.saveDebounceMs ?? SAVE_DEBOUNCE_MS)) {
        clearTimeout(this.saveTimer);
        this.saveTimer = null;
      } else {
        return;
      }
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flushSaveAsync();
    }, targetDelay);
    this.saveTimer.unref?.();
  }

  /** Arms a single one-shot timer for the earliest `sameShellSince` expiry (zero polling when empty). */
  private armSameShellTimer(): void {
    if (this.stopped) return;
    if (this.sameShellTimer) {
      clearTimeout(this.sameShellTimer);
      this.sameShellTimer = null;
    }
    if (this.sameShellSince.size === 0) return;
    const now = this.now();
    const graceMs = this.deps.sameShellExitGraceMs ?? SAME_SHELL_EXIT_GRACE_MS;
    let earliest = Infinity;
    for (const firstAt of this.sameShellSince.values()) {
      if (firstAt < earliest) earliest = firstAt;
    }
    const waitMs = Math.max(25, graceMs - (now - earliest) + 25);
    this.sameShellTimer = setTimeout(() => {
      this.sameShellTimer = null;
      this.sweepSameShellExits();
    }, waitMs);
    this.sameShellTimer.unref?.();
  }

  private sweepSameShellExits(): void {
    if (this.stopped || this.sameShellSince.size === 0) return;
    const now = this.now();
    const graceMs = this.deps.sameShellExitGraceMs ?? SAME_SHELL_EXIT_GRACE_MS;
    const liveTerms = this.deps.getTerminals();
    const liveAgents = this.deps.collectAgents();
    const liveByLocal = new Map(liveAgents.filter((a) => a.source === "hc").map((a) => [a.localId, a] as const));
    let removed = false;
    for (const [addr, firstAt] of [...this.sameShellSince.entries()]) {
      const t = liveTerms.get(addr);
      const entry = this.state.entries[addr];
      if (!t || !entry) {
        this.sameShellSince.delete(addr);
        continue;
      }
      if (!isActualBareShell(t, liveByLocal.get(addr))) {
        this.sameShellSince.delete(addr);
        continue;
      }
      if (typeof t.pid === "number" && typeof entry.shellPid === "number" && t.pid !== entry.shellPid) {
        this.sameShellSince.delete(addr);
        continue;
      }
      if (now - firstAt >= graceMs) {
        delete this.state.entries[addr];
        this.sameShellSince.delete(addr);
        removed = true;
      }
    }
    if (removed) {
      this.dirty = true;
      void this.flushSaveAsync(false, { allowExplicitEmpty: true });
    }
    if (this.sameShellSince.size > 0) {
      this.armSameShellTimer();
    }
  }

  private serializeStatePayload(): string {
    const prunedLedger = Object.keys(this.wakeLedger).length ? pruneWakeLedger(this.wakeLedger) : undefined;
    return `${JSON.stringify({
      ...this.state,
      ...(this.pendingCrashRecovery ? { pendingCrashRecovery: this.pendingCrashRecovery } : {}),
      ...(prunedLedger ? { wakeLedger: prunedLedger } : {}),
      ...(this.dismissedRecentKeys.size ? { dismissedRecentKeys: [...this.dismissedRecentKeys] } : {}),
    }, null, 2)}\n`;
  }

  private guardEmptySave(allowExplicitEmpty?: boolean, pruned = false): boolean {
    const count = Object.keys(this.state.entries).length;
    if (count > 0 || allowExplicitEmpty) return false;
    const hasPending = Boolean(this.pendingCrashRecovery && Object.keys(this.pendingCrashRecovery.entries).length > 0);
    const blocked = shouldBlockEmptySnapshotOverwrite({
      entriesCount: count,
      allowExplicitEmpty,
      hasPendingCrashRecovery: hasPending,
      diskHasNonEmptyEntries: !pruned && diskSnapshotHasEntries(this.statePath, this.backupPath()),
    });
    if (blocked) {
      this.deps.log("warn", "blocked empty snapshot overwrite to protect pending pre-crash entries", {
        pendingRecovery: hasPending,
      });
    }
    return blocked;
  }

  /** Waits for any in-flight async snapshot or sidecar fsync write to complete cleanly. */
  async waitForPendingSaves(): Promise<void> {
    await Promise.all([this.stateWriter.waitIdle(), this.sidecarWriter.waitIdle()]);
  }

  /** Single-flight non-blocking `fs/promises` + `fsync` persistence used on hot-path timers to avoid event-loop stalls. */
  async flushSaveAsync(force = false, opts?: { skipBackup?: boolean; allowExplicitEmpty?: boolean }): Promise<boolean> {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    const now = this.now(), pruned = this.pruneStale(now), sig = this.computeEntriesSig();
    if (this.guardEmptySave(opts?.allowExplicitEmpty, pruned)) return true;
    const writerBusy = this.stateWriter.isBusy();
    if (!force && !writerBusy && !this.dirty && !pruned && sig === this.lastSavedSig) return true;
    if (!force && !writerBusy && !this.dirty && Object.keys(this.state.entries).length === 0 && !existsSync(this.statePath)) return true;
    const curBootId = this.bootId();
    this.state.bootBucket = this.bootBucket();
    if (curBootId) this.state.bootId = curBootId;
    this.state.updatedAt = now;
    const outcome = await this.stateWriter.enqueue({
      content: this.serializeStatePayload(),
      ...(opts?.skipBackup ? {} : { backupPath: this.backupPath() }),
    });
    if (outcome.committed) {
      this.lastSavedSig = sig;
      this.lastDiskWriteAt = this.now();
      this.saveFailureBackoffMs = 0;
      this.nextSaveRetryAt = 0;
      if (sig === this.computeEntriesSig()) this.dirty = false;
      return true;
    }
    if (outcome.superseded) return true;
    this.lastDiskWriteAt = this.now();
    this.saveFailureBackoffMs = Math.min(this.saveFailureBackoffMs ? this.saveFailureBackoffMs * 2 : 15_000, 5 * 60_000);
    this.nextSaveRetryAt = this.lastDiskWriteAt + this.saveFailureBackoffMs;
    this.dirty = true;
    this.deps.log("warn", `agent-restore save failed: ${outcome.error?.message ?? "unknown error"}`);
    return false;
  }

  flushSave(force = false, opts?: { skipBackup?: boolean; allowExplicitEmpty?: boolean; syncFsync?: boolean }): boolean {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    const now = this.now(), pruned = this.pruneStale(now), sig = this.computeEntriesSig();
    if (this.guardEmptySave(opts?.allowExplicitEmpty, pruned)) return true;
    const writerBusy = this.stateWriter.isBusy();
    if (!force && !writerBusy && !this.dirty && !pruned && sig === this.lastSavedSig) return true;
    if (!force && !writerBusy && !this.dirty && Object.keys(this.state.entries).length === 0 && !existsSync(this.statePath)) return true;
    const curBootId = this.bootId();
    this.state.bootBucket = this.bootBucket();
    if (curBootId) this.state.bootId = curBootId;
    this.state.updatedAt = now;
    this.stateWriter.bumpGeneration();
    try {
      const serialized = this.serializeStatePayload();
      writeAtomicFileSync(this.statePath, serialized, opts?.syncFsync);
      if (!opts?.skipBackup) { try { writeAtomicFileSync(this.backupPath(), serialized, opts?.syncFsync); } catch {} }
      this.lastSavedSig = sig; this.lastDiskWriteAt = now; this.saveFailureBackoffMs = 0; this.nextSaveRetryAt = 0; this.dirty = false;
      return true;
    } catch (err) {
      this.lastDiskWriteAt = now;
      this.saveFailureBackoffMs = Math.min(this.saveFailureBackoffMs ? this.saveFailureBackoffMs * 2 : 15_000, 5 * 60_000);
      this.nextSaveRetryAt = now + this.saveFailureBackoffMs;
      this.deps.log("warn", `agent-restore save failed: ${(err as Error).message}`);
      return false;
    }
  }

  private activityOf(term: HcTerminal): AgentStatus | undefined {
    if (!term.status || term.state === "finished" || HcAdapter.errored(term) || returnedShell(term)) return;
    const status = term.status.state === "attention" ? "blocked" : HcAdapter.status(term);
    if (status === "working" || status === "blocked") return status;
  }

  /** Compare native edges, since a quiet start may intentionally mask an attention flag in the UI. */
  hasActivityEdge(terminals: ReadonlyMap<string, HcTerminal>): boolean {
    for (const [address, term] of terminals) {
      const status = this.activityOf(term);
      if (status && this.nativeActivity.get(address) !== status) return true;
    }
    return false;
  }

  /**
   * Event-driven observation called whenever `Host.publishNow()` builds a new snapshot.
   * Zero background polling; O(liveTerminals) with zero sorting/JSON serialization during steady-state work.
   */
  observe(terminals: ReadonlyMap<string, HcTerminal>, agents: readonly Agent[]): void {
    if (this.stopped) return;
    const now = this.now();
    // Zero-empty-overwrite guard: when hc boots empty while prior-boot entries exist, freeze them and never wipe disk.
    if (terminals.size === 0 && Object.keys(this.state.entries).length > 0 && (this.pendingCrashRecovery || this.hasRebooted())) {
      if (!this.pendingCrashRecovery) {
        const priorBoot = this.previousBootId ?? String(this.previousBootBucket ?? this.state.bootBucket);
        this.pendingCrashRecovery = {
          sourceBootId: priorBoot,
          sourceBootBucket: this.previousBootBucket ?? this.state.bootBucket,
          capturedAt: this.previousStateSavedAt || now,
          frozenAt: now,
          reason: "boot_changed_empty_terminals",
          entries: { ...this.state.entries },
        };
        this.dirty = true;
        void this.flushSaveAsync();
      }
      return;
    }
    const graceMs = this.deps.sameShellExitGraceMs ?? SAME_SHELL_EXIT_GRACE_MS;
    const retireMs = this.deps.abandonedShellRetireMs ?? ABANDONED_SHELL_RETIRE_MS;
    const byLocal = new Map<string, Agent>();
    for (const a of agents) {
      if (a.source === "hc") byLocal.set(a.localId, a);
    }

    const needKeep: string[] = [];
    const needPrefetch: Array<{ address: string; sessionKey: string }> = [];
    let structuralChanged = false;
    let addedNewEntry = false;
    let workingSetChanged = false;
    let persistActivityNow = false;
    let fastExitPersist = false;
    let shouldScheduleRecovery = false;
    let sameShellUpdated = false;
    const curBootKey = this.bootKey();

    this.nativeActivity.clear();
    for (const [addr, t] of terminals.entries()) {
      if (t.state && t.state !== "live") continue;
      const native = this.activityOf(t);
      if (native) this.nativeActivity.set(addr, native);
      const agent = byLocal.get(addr);
      if (agent?.modelHandoff?.phase === "resuming") continue; // Not an exit or a new recovery candidate.
      const bareShell = isActualBareShell(t, agent);

      // Self-heal legacy / externally created top-level workspace terminals that lack `keep: true`.
      // Never mark child subagents (`parent`), `die_with_parent`, or self-removing (`rm`) runs.
      const hasWorkspaceLabel = Boolean(t.labels?.["herdr.space"] || t.labels?.["herdr.tab"] || t.labels?.where);
      if (
        t.keep === false &&
        !t.parent &&
        !t.die_with_parent &&
        !t.rm &&
        (hasWorkspaceLabel || (agent && !bareShell && isTrackableAgent(agent))) &&
        !this.keepAttempted.has(addr)
      ) {
        if (this.keepAttempted.size > 500) this.keepAttempted.clear();
        this.keepAttempted.add(addr);
        needKeep.push(addr);
      }

      if (!agent) continue;

      if (bareShell) {
        const prev = this.state.entries[addr];
        if (!prev) continue;
        // A reset may land between the last foreground frame and the first shell frame.
        if (agent.sessionClearedAt !== undefined && agent.sessionClearedAt !== prev.sessionClearedAt) {
          delete this.state.entries[addr];
          this.removePendingCrashEntry(addr);
          this.bootWorkingAddrs.delete(addr);
          this.bareNewShellSince.delete(addr);
          this.sameShellSince.delete(addr);
          structuralChanged = persistActivityNow = fastExitPersist = true;
          continue;
        }
        const sameCreated = !prev.createdMs || !t.created_ms || prev.createdMs === t.created_ms;
        const sameBoot = !prev.shellBootKey || prev.shellBootKey === curBootKey;
        if (typeof t.pid === "number" && t.pid === prev.shellPid && sameCreated && sameBoot) {
          // Same outer shell PID returned to a bare shell => user intentionally ran `/exit`.
          this.bareNewShellSince.delete(addr);
          const firstAt = this.sameShellSince.get(addr) ?? now;
          if (!this.sameShellSince.has(addr)) {
            this.sameShellSince.set(addr, firstAt);
            sameShellUpdated = true;
          }
          if (!prev.exitedToShellAt || prev.exitedShellPid !== t.pid) {
            prev.exitedToShellAt = firstAt;
            prev.exitedShellPid = t.pid;
            structuralChanged = true;
            fastExitPersist = true;
          }
          if (now - firstAt >= graceMs) {
            delete this.state.entries[addr];
            if (this.sameShellSince.delete(addr)) sameShellUpdated = true;
            structuralChanged = true;
            fastExitPersist = true;
          }
        } else if (
          typeof t.pid === "number" &&
          typeof prev.shellPid === "number" &&
          (t.pid !== prev.shellPid || !sameBoot) &&
          sameCreated &&
          !prev.exitedToShellAt
        ) {
          // Revived bare shell with a NEW outer PID (e.g. mid-session `hc server restart`).
          if (this.sameShellSince.delete(addr)) sameShellUpdated = true;
          if (prev.observedBareShellPid !== t.pid) {
            const tracker = this.bareNewShellSince.get(addr);
            if (!tracker || tracker.pid !== t.pid) {
              this.bareNewShellSince.set(addr, { pid: t.pid, since: now });
              const genKey = `${curBootKey}:${t.pid}`;
              if (
                prev.lastResumeKey !== genKey &&
                now - prev.lastSeenAt <= REBOOT_AUTO_RESUME_MAX_AGE_MS &&
                !this.recoveryInFlight
              ) {
                shouldScheduleRecovery = true;
              }
            } else if (!this.recoveryInFlight && !this.recoveryTimer && now - tracker.since >= retireMs) {
              // User left or kept using this revived shell past the recovery window: retire it from auto-resume.
              prev.observedBareShellPid = t.pid;
              prev.observedBareShellBootKey = curBootKey;
              prev.passiveBareShell = true;
              this.bareNewShellSince.delete(addr);
              structuralChanged = true;
            }
          }
        } else {
          if (this.sameShellSince.delete(addr)) sameShellUpdated = true;
          this.bareNewShellSince.delete(addr);
        }
        continue;
      }

      // Live non-shell foreground process: if a revived shell (new PID) runs a regular command
      // (ls/git/clear/vim), immediately retire that shell PID from auto-resume even if the user later runs `clear`.
      if (this.sameShellSince.delete(addr)) sameShellUpdated = true;
      this.bareNewShellSince.delete(addr);
      if (!isTrackableAgent(agent)) {
        const prevRevived = this.state.entries[addr];
        if (
          prevRevived &&
          typeof t.pid === "number" &&
          (!prevRevived.createdMs || !t.created_ms || prevRevived.createdMs === t.created_ms) &&
          (prevRevived.observedBareShellPid !== t.pid || prevRevived.passiveBareShell)
        ) {
          prevRevived.observedBareShellPid = t.pid;
          prevRevived.observedBareShellBootKey = curBootKey;
          delete prevRevived.passiveBareShell;
          structuralChanged = true;
        }
        continue;
      }

      const prev = this.state.entries[addr];
      const sameTerminal = Boolean(prev && (!prev.createdMs || !t.created_ms || prev.createdMs === t.created_ms));
      const rootKey = this.canonicalSessionKey(agent.sessionKey);
      const clearedAt = agent.sessionClearedAt;
      const newClear = clearedAt !== undefined && clearedAt !== (sameTerminal ? prev?.sessionClearedAt : undefined);
      const pendingClear = sameTerminal && prev?.sessionClearedAt !== undefined && !prev.sessionKey;
      const canonicalHarness = canonicalHarnessName(agent.harness);
      const sameOwner = (!prev?.shellBootKey || prev.shellBootKey === curBootKey) &&
        (prev?.shellPid == null || t.pid == null || prev.shellPid === t.pid);
      // A new program on the same tab is not evidence that the previous conversation resumed.
      const keepPreviousSession = sameTerminal && !newClear && !!prev &&
        canonicalHarnessName(prev.harness) === canonicalHarness &&
        ((sameOwner && !prev.exitedToShellAt) || prev.lastResumeKey === `${curBootKey}:${t.pid}`);
      if (newClear) fastExitPersist = true;
      // Prefer authoritative Uniflo sessionKey over heuristic argv extraction.
      const extractedId = sessionIdFromKey(rootKey) ??
        (clearedAt === undefined && !pendingClear ? extractSessionIdFromArgv(t.foreground?.argv) : undefined);
      const recoveryClearAt = clearedAt ?? (pendingClear && !rootKey ? prev?.sessionClearedAt : undefined);
      const synthesizedKey =
        !rootKey && extractedId && canonicalHarness ? `${canonicalHarness}:${extractedId}` : undefined;
      const safeFlags = extractSafeFlags(agent.harness, t.foreground?.argv);
      const createdMs = typeof t.created_ms === "number" ? t.created_ms : sameTerminal ? prev?.createdMs : undefined;
      const shellPid = typeof t.pid === "number" ? t.pid : sameTerminal ? prev?.shellPid : undefined;
      const keep = t.keep !== false;
      const sessionKey = rootKey ?? synthesizedKey ?? (keepPreviousSession ? prev?.sessionKey : undefined);
      const sessionId = extractedId ?? (keepPreviousSession ? prev?.sessionId : undefined);
      const cwd = agent.cwd ?? t.foreground?.cwd ?? t.cwd ?? (sameTerminal ? prev?.cwd : undefined);
      const rawWhere =
        agent.where && !hasGarbledDisplayChars(agent.where)
          ? agent.where
          : t.labels?.where && !hasGarbledDisplayChars(t.labels.where)
            ? t.labels.where
            : (agent.where ?? t.labels?.where ?? (sameTerminal ? prev?.where : undefined));
      const where = rawWhere ? sanitizeDisplayText(rawWhere).trim() || undefined : undefined;
      const spaceId = t.labels?.["herdr.space"]?.trim() || (sameTerminal ? prev?.spaceId : undefined);
      const tabId = t.labels?.["herdr.tab"]?.trim() || (sameTerminal ? prev?.tabId : undefined);
      const rawTitle = agent.title?.trim() || (keepPreviousSession ? prev?.title : undefined);
      const title = rawTitle ? sanitizeDisplayText(rawTitle).trim() || undefined : undefined;
      const model = agent.model?.trim() || (keepPreviousSession ? prev?.model : undefined);
      const nextSafeFlags = safeFlags.length
        ? safeFlags
        : keepPreviousSession &&
            prev?.safeFlags?.length &&
            canonicalHarnessName(prev.harness) === canonicalHarness
          ? prev.safeFlags
          : undefined;
      const cachedResumeArgv =
        keepPreviousSession && prev?.sessionKey === sessionKey && prev?.cachedResumeArgv?.length
          ? prev.cachedResumeArgv
          : undefined;
      const lastResumeKey = keepPreviousSession ? prev?.lastResumeKey : undefined;
      const prevWasWorking = prev?.lastStatus === "working" || prev?.activeSwarm === true ||
        prev?.activityState === "swarm" || prev?.activityState === "waiting" ||
        (prev?.lastStatus === "blocked" && prev.lastWorkingAt != null);
      // A pending decision can also be the last durable evidence of an unfinished turn.
      const status = !agent.restoredQuiet && t.status?.state === "attention" ? "blocked" : agent.status;
      const activity = classifyCrashAgentActivity(agent, t, status);
      const conversationId = sessionId ?? sessionIdFromKey(sessionKey);
      const label = activity.label ?? (keepPreviousSession ? prev?.label : undefined);
      const lastTaskSummary = activity.lastTaskSummary ?? (keepPreviousSession ? prev?.lastTaskSummary : undefined);
      const nextIsWorking = activity.autoResumeEligible || status === "working" || (status === "blocked" && !agent.errored);
      if (nextIsWorking && sessionKey && this.dismissedRecentKeys.delete(sessionKey)) structuralChanged = true;
      // A key-only record may gain its explicit ID when the resumed foreground first appears.
      const oldIdentity = prev && canonicalSessionIdentity(prev.harness, prev.sessionKey, prev.sessionId);
      const sameSession = keepPreviousSession && prev && canonicalHarnessName(prev.harness) === canonicalHarness &&
        (oldIdentity ? oldIdentity === canonicalSessionIdentity(agent.harness, sessionKey, sessionId)
          : prev.sessionKey === sessionKey && prev.sessionId === sessionId);
      if (!sameSession) this.bootWorkingAddrs.delete(addr);
      if ((nextIsWorking && (!sameSession || !prevWasWorking || status !== prev?.lastStatus || Boolean(activity.activeSwarm) !== Boolean(prev?.activeSwarm))) ||
          (prevWasWorking && (!sameSession || status === "done" || agent.errored))) persistActivityNow = true;
      // A completed turn (unlike a temporary idle) closes this activity interval.
      const lastWorkingAt = nextIsWorking ? now : sameSession && agent.status !== "done" && !agent.errored ? prev?.lastWorkingAt : undefined;

      // When `herdr-core` itself restarts a previously non-working background agent across a reboot
      // (shellPid changed, live agent already running, previous state was NOT working), mark it quiet
      // so startup banners or restored turns never flash false "需要你处理" popups.
      if (
        sameTerminal &&
        typeof t.pid === "number" &&
        typeof prev?.shellPid === "number" &&
        t.pid !== prev.shellPid &&
        !prevWasWorking &&
        !nextIsWorking
      ) {
        const quietKey = `${addr}:${t.pid}`;
        if (!this.bootQuietChecked.has(quietKey)) {
          if (this.bootQuietChecked.size > MAX_PREFETCHED_KEYS) this.bootQuietChecked.clear();
          this.bootQuietChecked.add(quietKey);
          this.deps.onQuietSessionRestored?.({
            address: addr,
            harness: agent.harness,
            prevStatus: prev?.lastStatus,
            inPlace: true,
          });
        }
      }

      if (
        prevWasWorking !== nextIsWorking ||
        prev?.activityState !== activity.activityState ||
        (prev?.lastWorkingAt !== undefined && lastWorkingAt === undefined)
      ) {
        workingSetChanged = true;
      }
      if (!prev) addedNewEntry = true;
      if (
        !prev ||
        prev.createdMs !== createdMs ||
        prev.shellPid !== shellPid ||
        prev.shellBootKey !== undefined ||
        prev.keep !== keep ||
        prev.cwd !== cwd ||
        prev.where !== where ||
        prev.spaceId !== spaceId ||
        prev.tabId !== tabId ||
        prev.harness !== agent.harness ||
        prev.label !== label ||
        prev.sessionKey !== sessionKey ||
        prev.sessionId !== sessionId ||
        prev.conversationId !== conversationId ||
        Boolean(prev.activeSwarm) !== activity.activeSwarm ||
        prev.sourceBootId !== curBootKey ||
        prev.sessionClearedAt !== recoveryClearAt ||
        !stringArraysEqual(prev.safeFlags, nextSafeFlags) ||
        !stringArraysEqual(prev.cachedResumeArgv, cachedResumeArgv) ||
        prev.lastResumeKey !== lastResumeKey ||
        prev.interruptedWorking !== undefined ||
        prev.observedBareShellPid !== undefined ||
        prev.exitedToShellAt !== undefined
      ) {
        structuralChanged = true;
      }

      this.removePendingCrashEntry(addr);
      this.state.entries[addr] = {
        address: addr,
        ...(createdMs !== undefined ? { createdMs } : {}),
        ...(shellPid !== undefined ? { shellPid } : {}),
        keep,
        ...(cwd ? { cwd } : {}),
        ...(where ? { where } : {}),
        ...(spaceId ? { spaceId } : {}),
        ...(tabId ? { tabId } : {}),
        harness: agent.harness,
        ...(label ? { label } : {}),
        ...(title ? { title } : {}),
        ...(lastTaskSummary ? { lastTaskSummary } : {}),
        ...(model ? { model } : {}),
        lastStatus: status,
        activityState: activity.activityState,
        ...(activity.activeSwarm ? { activeSwarm: true } : {}),
        ...(activity.swarmWorkersWorking ? { swarmWorkersWorking: activity.swarmWorkersWorking } : {}),
        ...(activity.subagentsWorking ? { subagentsWorking: activity.subagentsWorking } : {}),
        ...(activity.autoResumeEligible ? { autoResumeEligible: true } : {}),
        ...(lastWorkingAt !== undefined ? { lastWorkingAt } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(conversationId ? { conversationId } : {}),
        sourceBootId: curBootKey,
        ...(recoveryClearAt !== undefined ? { sessionClearedAt: recoveryClearAt } : {}),
        ...(nextSafeFlags?.length ? { safeFlags: nextSafeFlags } : {}),
        ...(cachedResumeArgv ? { cachedResumeArgv } : {}),
        lastSeenAt: now,
        ...(lastResumeKey ? { lastResumeKey } : {}),
        ...(sameSession && prev?.lastContinueKey ? { lastContinueKey: prev.lastContinueKey } : {}),
      };

      if (sessionKey && !cachedResumeArgv && !this.resumePrefetched.has(sessionKey)) {
        if (this.resumePrefetched.size >= MAX_PREFETCHED_KEYS) this.resumePrefetched.clear();
        this.resumePrefetched.add(sessionKey);
        needPrefetch.push({ address: addr, sessionKey });
      }
    }

    // Detect sudden disappearance of a previously-live tracked terminal (e.g. live hc crash / keep:false death).
    const currentLiveAddrs = new Set<string>();
    for (const [addr, t] of terminals.entries()) {
      if (!t.state || t.state === "live") currentLiveAddrs.add(addr);
    }
    if (this.lastObservedLiveAddrs.size > 0) {
      for (const prevAddr of this.lastObservedLiveAddrs) {
        if (currentLiveAddrs.has(prevAddr)) continue;
        const tracked = this.state.entries[prevAddr];
        if (
          tracked &&
          tracked.exitedToShellAt == null &&
          now - tracked.lastSeenAt <= REBOOT_AUTO_RESUME_MAX_AGE_MS &&
          !this.recoveryInFlight
        ) {
          shouldScheduleRecovery = true;
          break;
        }
      }
    }
    this.lastObservedLiveAddrs = currentLiveAddrs;

    for (const addr of [...this.sameShellSince.keys()]) {
      if (!terminals.has(addr)) {
        this.sameShellSince.delete(addr);
        sameShellUpdated = true;
      }
    }
    for (const addr of [...this.bareNewShellSince.keys()]) {
      if (!terminals.has(addr)) this.bareNewShellSince.delete(addr);
    }

    if (sameShellUpdated) this.armSameShellTimer();

    if (needKeep.length > 0 && this.deps.writable?.() !== false) {
      void this.upgradeKeepBatch(needKeep);
    }
    if (needPrefetch.length > 0) {
      void this.prefetchResumeArgvBatch(needPrefetch);
    }
    if (shouldScheduleRecovery) {
      this.scheduleRecovery();
    }

    if (persistActivityNow) {
      // Atomic same-tick OS page-cache persist (sync, zero blocking fsyncSync) followed by async fsync durability.
      if (!structuralChanged && !this.dirty) {
        this.flushWorkingSidecar(false, false);
      } else if (this.flushSave(false, { allowExplicitEmpty: fastExitPersist })) {
        this.flushWorkingSidecar(false, false);
      }
      return;
    }
    if (workingSetChanged || fastExitPersist) this.scheduleWorkingSidecarSave();
    if (structuralChanged) {
      if (fastExitPersist && Object.keys(this.state.entries).length === 0) {
        this.flushSave(false, { allowExplicitEmpty: true });
      } else if (addedNewEntry) {
        this.flushSave(false);
      } else {
        this.scheduleSave(fastExitPersist ? Math.min(500, this.deps.saveDebounceMs ?? SAVE_DEBOUNCE_MS) : undefined);
      }
    } else if (
      Object.keys(this.state.entries).length > 0 &&
      now - this.lastDiskWriteAt >= HEARTBEAT_SAVE_MS
    ) {
      // Refresh `lastSeenAt` at most once every 30 minutes during uninterrupted multi-day sessions.
      this.scheduleSave();
    }
  }

  /**
   * Called by Host when Uniflo comes up after startup (either auto-started or started externally):
   * backfills any missing `cachedResumeArgv` and retries recovery if entries were deferred while Uniflo was down.
   */
  onUnifloReady(): void {
    if (this.stopped) return;
    const needPrefetch: Array<{ address: string; sessionKey: string }> = [];
    for (const entry of Object.values(this.state.entries)) {
      if (entry.sessionKey && !entry.cachedResumeArgv?.length) {
        this.resumePrefetched.delete(entry.sessionKey);
        needPrefetch.push({ address: entry.address, sessionKey: entry.sessionKey });
      }
    }
    if (needPrefetch.length > 0) {
      void this.prefetchResumeArgvBatch(needPrefetch);
    }
    if (this.deferredForUniflo && !this.recoveryInFlight) {
      this.deferredForUniflo = false;
      this.scheduleRecovery(Math.min(UNIFLO_READY_RETRY_DELAY_MS, this.deps.settleMs ?? DEFAULT_SETTLE_MS));
    }
  }

  /** True while automatic recovery is either waiting on its settle timer or actively running. */
  isAutoRecoveryActive(): boolean {
    if (this.stopped) return false;
    if (this.deps.autoResumeEnabled && !this.deps.autoResumeEnabled()) return false;
    return this.recoveryInFlight || this.recoveryTimer !== null;
  }

  private async prefetchResumeArgvBatch(items: Array<{ address: string; sessionKey: string }>): Promise<void> {
    let updated = false;
    for (const { address, sessionKey } of items) {
      if (this.stopped) return;
      try {
        const r = await this.deps.unifloResume(sessionKey);
        if (!r?.supported || !Array.isArray(r.argv) || !r.argv.every((x) => typeof x === "string" && x.length > 0)) {
          continue;
        }
        const entry = this.state.entries[address];
        if (!entry || entry.sessionKey !== sessionKey) continue;
        entry.cachedResumeArgv = r.argv as string[];
        if (!entry.cwd && typeof r.cwd === "string" && r.cwd.trim()) {
          entry.cwd = r.cwd.trim();
        }
        updated = true;
      } catch {
        // Uniflo may not be ready yet; live recovery will query again if needed.
      }
    }
    if (updated) this.scheduleSave();
  }

  private async upgradeKeepBatch(addresses: string[]): Promise<void> {
    let upgraded = 0;
    for (const addr of addresses) {
      if (this.stopped) return;
      try {
        await this.deps.setKeep(addr, true);
        upgraded += 1;
      } catch {
        // Older `hc` binary without `hc keep` or terminal vanished; never retry in a loop.
      }
    }
    if (upgraded > 0) {
      this.deps.log("info", `enabled keep:true on ${upgraded} live workspace terminal(s)`);
    }
  }

  /** Build the occupied set once per inventory, including foreground argv when the index is behind. */
  projectInventory(agents: Agent[], terms: ReadonlyMap<string, HcTerminal>): Agent[] {
    const occupied = agents.some(a => a.source === "hc" && (a.isShell || a.exitedToShell) && this.state.entries[a.localId])
      ? this.collectLiveOccupancy(terms, agents).activeCanonicalIds : undefined;
    return agents.map(agent => {
      const term = agent.source === "hc" ? terms.get(agent.localId) : undefined;
      return term ? this.projectDormant(agent, term, occupied) : agent;
    });
  }

  /** Read-only projection. A shell may outlive its previous program, but not a changed PTY or a reset. */
  projectDormant(agent: Agent, term: HcTerminal, occupied?: ReadonlySet<string>): Agent {
    const entry = this.state.entries[agent.localId];
    const bare = agent.isShell || agent.exitedToShell;
    if (!entry || (!bare && (!entry.lastResumeKey || agent.sessionKey)) ||
        entry.address !== term.address || term.state === "finished" || this.stopped ||
        (entry.createdMs != null && term.created_ms !== entry.createdMs) ||
        (agent.sessionClearedAt != null && agent.sessionClearedAt !== entry.sessionClearedAt) ||
        !isResumableHarness(entry.harness)) return agent;
    const id = entry.sessionId ?? sessionIdFromKey(entry.sessionKey);
    if (typeof id !== "string" || !SAFE_SESSION_ID_RE.test(id)) return agent;
    const identity = `${canonicalHarnessName(entry.harness)}:${id}`;
    const sessionKey = this.canonicalSessionKey(entry.sessionKey) ?? identity;
    if (canonicalSessionIdentity(entry.harness, sessionKey) !== identity || this.dismissedRecentKeys.has(sessionKey)) return agent;
    if (!bare) {
      // The index can lag a verified in-place resume. Bridge only the exact child argv, never a cwd guess.
      if (entry.lastResumeKey === `${this.bootKey()}:${term.pid}` && !agent.sessionClearedAt && agent.programPid &&
          canonicalHarnessName(agent.harness) === canonicalHarnessName(entry.harness) &&
          extractSessionIdFromArgv(term.foreground?.argv) === id) return { ...agent, sessionKey };
      return agent;
    }
    if (occupied?.has(identity) || !isActualBareShell(term, agent) || typeof term.pid !== "number" ||
        (term.foreground?.pid && term.foreground.pid !== term.pid) ||
        (entry.observedBareShellPid != null && entry.observedBareShellPid === term.pid && !entry.passiveBareShell)) return agent;
    const reboot = !!entry.shellBootKey && entry.shellBootKey !== this.bootKey();
    const exited = entry.exitedToShellAt != null || (!reboot && (entry.shellPid == null || entry.shellPid === term.pid));
    if (exited) return agent;
    const view: Agent = {
      key: agent.key, deviceId: agent.deviceId, localId: agent.localId, source: agent.source,
      harness: entry.harness, title: entry.title ?? agent.title, name: agent.name,
      where: agent.where ?? entry.where, cwd: entry.cwd ?? agent.cwd, model: entry.model,
      sessionKey, sessionClearedAt: entry.sessionClearedAt, updatedAt: agent.updatedAt,
      status: "idle", isShell: false, restoredQuiet: true, dormant: true,
      dormantReason: reboot ? "reboot" : "sleeping",
    };
    this.dormantOwners.set(view, { ...term, labels: { ...term.labels }, argv: term.argv?.slice() });
    return view;
  }

  /** Reserve the input before awaiting readiness. A passive focus never takes a turn away from boot. */
  preferExplicitInput(agent: Agent): void {
    if (!this.recoveryInFlight || agent.source !== "hc") return;
    if (this.recoveryInput.get(agent.localId) === "automatic") throw new Error("正在提交续接消息，请稍后再发送");
    this.recoveryInput.set(agent.localId, "explicit");
  }

  /** On-demand wake is in-place only. Manual restore's fallback to creating another tab is unsafe here. */
  async wakeInPlace(agent: Agent): Promise<HcTerminal> {
    const address = agent.localId;
    const initial = this.dormantOwners.get(agent);
    const entry = this.state.entries[address];
    const key = agent.sessionKey;
    const identity = canonicalSessionIdentity(agent.harness, key);
    if (!initial?.pid || !entry || !key || !identity || !agent.dormant) throw new Error("休眠会话已变化，请刷新后重试");
    const active = () => {
      const current = this.state.entries[address];
      return !this.stopped && this.deps.writable?.() !== false && !!current &&
        current.sessionClearedAt === agent.sessionClearedAt && current.createdMs === entry.createdMs &&
        canonicalSessionIdentity(current.harness, current.sessionKey, current.sessionId) === identity &&
        !this.dismissedRecentKeys.has(key);
    };
    const verifyShell = () => {
      const terms = this.deps.getTerminals();
      const term = terms.get(address);
      if (!active() || !term || !matchesPty(term, initial, agent.harness) || term.state === "finished" ||
          !isActualBareShell(term) || (term.foreground?.pid && term.foreground.pid !== term.pid) ||
          (entry.observedBareShellPid === term.pid && !entry.passiveBareShell)) throw new Error("原终端已变化，未启动会话");
      const agents = this.deps.collectAgents();
      const current = agents.find(a => a.key === agent.key);
      const occupied = this.collectLiveOccupancy(terms, agents);
      if (!current?.dormant || current.sessionKey !== key || occupied.activeCanonicalIds.has(identity)) {
        throw new Error("会话已在其他位置运行或已切换");
      }
      return term;
    };
    const locks = this.claimResumeLock(address, key, identity);
    let launched = false;
    try {
      // If an automatic or manual launch owns the same terminal, join its readiness checks only.
      if (locks) {
        await this.deps.refreshLiveTerminals();
        verifyShell();
        const resolved = await this.resolveValidatedResume(entry, await this.deps.installedLaunchers(), { preferCached: true });
        if (!resolved || canonicalHarnessName(resolved.argv[0]!) !== canonicalHarnessName(agent.harness) ||
            extractSessionIdFromArgv(resolved.argv) !== sessionIdFromKey(key)) throw new Error("无法确认原会话的启动命令");
        await this.deps.refreshLiveTerminals();
        verifyShell();
        const tail = await this.deps.snapshotTerminalTail(address, SHELL_PROBE_LINES);
        const owner = verifyShell();
        const last = tail.trimEnd().split(/\r?\n/).at(-1) ?? "";
        if (!parseShellPromptLine(last).isPrompt || hasPendingShellInput(tail) || hasPriorShellPrompts(tail)) {
          throw new Error("终端正在使用或有未发送的输入");
        }
        const cmd = formatInPlaceResumeCommand(resolved.argv, resolved.cwd, owner.cwd, IS_WINDOWS, HcAdapter.harness(owner).toLowerCase());
        const oldKey = entry.lastResumeKey;
        entry.lastResumeKey = `${this.bootKey()}:${owner.pid}`;
        if (!this.flushSave(true)) {
          entry.lastResumeKey = oldKey;
          throw new Error("无法保存唤醒记录");
        }
        this.deps.onQuietSessionRestored?.({ address, harness: entry.harness, prevStatus: entry.lastStatus, inPlace: true });
        await this.deps.sendToTerminal(address, cmd);
        launched = true;
        if (this.state.entries[address] === entry) {
          entry.interruptedWorking = false;
          this.flushSave(true);
        }
      } else if (!this.inFlightResumeKeys.has(`term:${address}`) && !this.recentResumes.has(`term:${address}`)) {
        throw new Error("会话正在其他终端恢复");
      }
      return await waitForWakeReady(this.deps, {
        address, harness: agent.harness, initial, turn: initial.turn ?? 0, active, pendingInput: hasPendingShellInput,
        matchesSession: (term, current) => {
          const id = extractSessionIdFromArgv(term.foreground?.argv);
          if (id && id !== sessionIdFromKey(key)) return false;
          if (current?.sessionKey) return !current.dormant && current.sessionKey === key;
          return id ? true : undefined;
        },
      }, this.recoveryStop.signal);
    } finally {
      if (locks) this.releaseResumeLock(locks, launched);
    }
  }

  /** Explicitly forgets a user-closed terminal so it will never be resurrected after a reboot. */
  forgetTerminal(address: string): void {
    const clean = address.trim();
    if (!clean) return;
    this.sameShellSince.delete(clean);
    this.bareNewShellSince.delete(clean);
    this.lastObservedLiveAddrs.delete(clean);
    this.bootWorkingAddrs.delete(clean);
    const prevEntry = this.state.entries[clean];
    const rootKey = this.canonicalSessionKey(prevEntry?.sessionKey);
    const canonId = prevEntry ? canonicalSessionIdentity(prevEntry.harness, rootKey, prevEntry.sessionId) : undefined;
    const sessKeys = new Set<string>([rootKey, canonId].filter((x): x is string => Boolean(x)));
    const ledgerChanged = purgeWakeLedgerEntries(this.wakeLedger, {
      addresses: new Set([clean]),
      ...(sessKeys.size ? { sessionKeys: sessKeys } : {}),
    });
    const hadEntry = clean in this.state.entries;
    if (hadEntry) delete this.state.entries[clean];
    if (this.pendingCrashRecovery && clean in this.pendingCrashRecovery.entries) {
      delete this.pendingCrashRecovery.entries[clean];
      if (Object.keys(this.pendingCrashRecovery.entries).length === 0) this.pendingCrashRecovery = undefined;
    }
    if (hadEntry || ledgerChanged) {
      this.dirty = true;
      this.flushSave(ledgerChanged, { allowExplicitEmpty: true });
    }
  }

  /** Explicitly forgets all terminals belonging to a user-deleted space. */
  forgetSpace(spaceId?: string, spaceName?: string): void {
    const sid = spaceId?.trim();
    const sname = spaceName?.trim();
    if (!sid && !sname) return;
    let removed = false;
    const removedAddrs = new Set<string>();
    const removedSess = new Set<string>();
    for (const [addr, entry] of Object.entries(this.state.entries)) {
      const entrySpaceName = parseWhereParts(entry.where).spaceName;
      if ((sid && entry.spaceId === sid) || (sname && entrySpaceName === sname)) {
        delete this.state.entries[addr];
        if (this.pendingCrashRecovery) delete this.pendingCrashRecovery.entries[addr];
        this.sameShellSince.delete(addr);
        this.bareNewShellSince.delete(addr);
        this.lastObservedLiveAddrs.delete(addr);
        this.bootWorkingAddrs.delete(addr);
        removedAddrs.add(addr);
        const rk = this.canonicalSessionKey(entry.sessionKey);
        const cid = canonicalSessionIdentity(entry.harness, rk, entry.sessionId);
        if (rk) removedSess.add(rk);
        if (cid) removedSess.add(cid);
        removed = true;
      }
    }
    if (this.pendingCrashRecovery && Object.keys(this.pendingCrashRecovery.entries).length === 0) {
      this.pendingCrashRecovery = undefined;
    }
    const ledgerChanged = purgeWakeLedgerEntries(this.wakeLedger, {
      ...(removedAddrs.size ? { addresses: removedAddrs } : {}),
      ...(removedSess.size ? { sessionKeys: removedSess } : {}),
      ...(sid ? { spaceId: sid } : {}),
      ...(sname ? { spaceName: sname } : {}),
    });
    if (removed || ledgerChanged) {
      this.dirty = true;
      void this.flushSaveAsync(ledgerChanged, { allowExplicitEmpty: true });
    }
  }

  /** Schedules a single post-startup / post-reconnect recovery pass after the settle window. */
  scheduleRecovery(delayOverrideMs?: number, replace = false): void {
    if (this.stopped) return;
    if (this.deps.autoResumeEnabled && !this.deps.autoResumeEnabled()) return;
    if (Object.keys(this.state.entries).length === 0) return;
    if (this.recoveryTimer) {
      if (!replace) return;
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    const settleMs = delayOverrideMs ?? this.deps.settleMs ?? DEFAULT_SETTLE_MS;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      void this.runRecoveryPass();
    }, settleMs);
    this.recoveryTimer.unref?.();
  }

  private async resolveValidatedResume(
    entry: Pick<PersistedAgentEntry, "harness" | "sessionKey" | "sessionId" | "safeFlags" | "cachedResumeArgv" | "cwd">,
    installed: string[], opts?: { preferCached?: boolean },
  ): Promise<{ argv: string[]; cwd?: string } | null> {
    const resolved = await this.validatedCommand(entry, installed, opts);
    if (resolved?.cwd) {
      try {
        if (this.deps.prepareLaunchFolder) {
          await this.deps.prepareLaunchFolder(resolved.cwd, entry.harness);
        } else {
          await ensureWorkspaceTrustForCommand(resolved.cwd, resolved.argv, undefined, entry.harness);
        }
      } catch {
        return null;
      }
    }
    return resolved;
  }

  private async validatedCommand(
    entry: Pick<PersistedAgentEntry, "harness" | "sessionKey" | "sessionId" | "safeFlags" | "cachedResumeArgv" | "cwd">,
    installed: string[],
    opts?: { preferCached?: boolean },
  ): Promise<{ argv: string[]; cwd?: string } | null> {
    // Fast path during auto-recovery: when we already cached a valid canonical resume argv on disk,
    // skip the per-agent Uniflo HTTP round-trip so multi-session boot restores run at wire speed.
    if (opts?.preferCached && entry.cachedResumeArgv?.length) {
      try {
        const cachedValidated = resumeArgv(entry.cachedResumeArgv, installed);
        const merged = withCodexResumeCwdFlag(mergeSafeFlags(cachedValidated, entry.safeFlags));
        const fullArgv = withProgramPath(merged);
        let safeCwd: string | undefined;
        if (entry.cwd) {
          try {
            safeCwd = checkFolder(entry.cwd);
          } catch {
            // Fall through to Uniflo lookup if cached folder no longer exists.
          }
        }
        if (!entry.cwd || safeCwd) {
          return { argv: fullArgv, ...(safeCwd ? { cwd: safeCwd } : {}) };
        }
      } catch {
        // Cached argv no longer valid; fall through to live Uniflo / fallback resolution.
      }
    }

    let unifloArgv: unknown;
    let resolvedCwd: string | undefined;
    if (entry.sessionKey) {
      try {
        const r = await this.deps.unifloResume(entry.sessionKey);
        if (r && typeof r.cwd === "string" && r.cwd.trim()) resolvedCwd = r.cwd.trim();
        if (r?.supported && Array.isArray(r.argv) && r.argv.length > 0) {
          unifloArgv = r.argv;
        }
      } catch {
        // Fall through to cached / fallback builder.
      }
    }

    // Try Uniflo's argv first; if Uniflo returned `supported: false` (e.g. gemini/mimocode/dsh) or
    // an unaccepted binary, fall back to cached argv and then our deterministic 21+ harness builder.
    const candidates: unknown[] = [];
    if (unifloArgv) candidates.push(unifloArgv);
    if (entry.cachedResumeArgv?.length) candidates.push(entry.cachedResumeArgv);
    const fb = buildFallbackResumeArgv(entry);
    if (fb) candidates.push(fb);

    let validated: string[] | null = null;
    for (const cand of candidates) {
      try {
        validated = resumeArgv(cand, installed);
        break;
      } catch {
        // Try next candidate.
      }
    }
    if (!validated) return null;

    const merged = withCodexResumeCwdFlag(mergeSafeFlags(validated, entry.safeFlags));
    const fullArgv = withProgramPath(merged);

    let safeCwd: string | undefined;
    for (const cand of [resolvedCwd, entry.cwd]) {
      if (!cand) continue;
      try {
        safeCwd = checkFolder(cand);
        break;
      } catch {
        // Directory may have been deleted; try fallback or omit.
      }
    }
    return { argv: fullArgv, ...(safeCwd ? { cwd: safeCwd } : {}) };
  }

  /** Collects live non-shell session keys, canonical harness:sid identities, and occupied (spaceId, tabId) slots. */
  private collectLiveOccupancy(
    liveTerms: ReadonlyMap<string, HcTerminal>,
    liveAgents: readonly Agent[],
  ): {
    activeSessionKeys: Set<string>;
    activeCanonicalIds: Set<string>;
    activeTabSlots: Set<string>;
  } {
    const activeSessionKeys = new Set<string>();
    const activeCanonicalIds = new Set<string>();
    const activeTabSlots = new Set<string>();
    for (const a of liveAgents) {
      const t = a.source === "hc" ? liveTerms.get(a.localId) : undefined;
      if (isActualBareShell(t, a)) continue;
      if (a.sessionKey) {
        activeSessionKeys.add(a.sessionKey);
        const root = this.canonicalSessionKey(a.sessionKey);
        if (root) activeSessionKeys.add(root);
        const cid = canonicalSessionIdentity(a.harness, root ?? a.sessionKey);
        if (cid) activeCanonicalIds.add(cid);
      }
      const argvSid = extractSessionIdFromArgv(t?.foreground?.argv);
      if (argvSid) {
        const cid = canonicalSessionIdentity(a.harness, undefined, argvSid);
        if (cid) {
          activeCanonicalIds.add(cid);
          activeSessionKeys.add(cid);
        }
      }
      const sp = t?.labels?.["herdr.space"]?.trim();
      const tb = t?.labels?.["herdr.tab"]?.trim();
      if (sp && tb) {
        activeTabSlots.add(`${sp}\0${tb}`);
      }
    }
    return { activeSessionKeys, activeCanonicalIds, activeTabSlots };
  }

  /** Computes bounded, load-aware pacing delay between sequential auto-recovery launches. */
  computeRecoveryDelayMs(baseStaggerMs: number, launchedCount: number): number {
    if (baseStaggerMs <= 0) return 0;
    const rawRatio = this.deps.loadRatio
      ? this.deps.loadRatio()
      : (loadavg()[0] ?? 0) / Math.max(1, cpus().length);
    const ratio = Number.isFinite(rawRatio) && rawRatio > 0 ? rawRatio : 0;
    let delay =
      ratio > ADAPTIVE_LOAD_RATIO_THRESHOLD
        ? Math.round(baseStaggerMs * Math.min(MAX_ADAPTIVE_LOAD_MULTIPLIER, ratio))
        : baseStaggerMs;
    if (launchedCount > 0 && launchedCount % ADAPTIVE_BATCH_SIZE === 0) {
      delay += ADAPTIVE_BATCH_PAUSE_MS;
    }
    return Math.min(MAX_ADAPTIVE_STAGGER_MS, Math.max(baseStaggerMs, delay));
  }

  /**
   * Computes tier-aware pacing delay for fast post-reboot recovery:
   * - `"working"` tier (previously running tasks): never throttled by post-boot Spotlight/Chrome CPU load
   *   so active tasks recover within seconds.
   * - `"background"` tier (idle/done sessions): gentle bounded load scaling (<= MAX_BACKGROUND_STAGGER_MS)
   *   avoiding the legacy 10s-per-agent stall.
   */
  computeTierRecoveryDelayMs(tier: RecoveryTier, baseStaggerMs: number): number {
    if (baseStaggerMs <= 0) return 0;
    if (tier === "working") {
      return Math.min(baseStaggerMs, WORKING_PRIORITY_STAGGER_MS);
    }
    const rawRatio = this.deps.loadRatio
      ? this.deps.loadRatio()
      : (loadavg()[0] ?? 0) / Math.max(1, cpus().length);
    const ratio = Number.isFinite(rawRatio) && rawRatio > 0 ? rawRatio : 0;
    const scaled =
      ratio > ADAPTIVE_LOAD_RATIO_THRESHOLD
        ? Math.round(baseStaggerMs * Math.min(BACKGROUND_LOAD_MULTIPLIER_CAP, ratio / ADAPTIVE_LOAD_RATIO_THRESHOLD + 1))
        : baseStaggerMs;
    return Math.min(MAX_BACKGROUND_STAGGER_MS, Math.max(baseStaggerMs, scaled));
  }

  /**
   * Lists crash-interrupted tracked terminals (highest priority), optional live sessions (`includeLive`),
   * plus stopped Uniflo root sessions not currently active in any live terminal. Zero background polling.
   */
  async listRestorable(opts?: RestoreListParams): Promise<{
    autoResume: boolean;
    autoResumeAfterCrash: boolean;
    autoResuming: boolean;
    autoResumedCount: number;
    unifloReady: boolean;
    trackedLostCount: number;
    interruptedWorkingCount: number;
    crashRecovery?: CrashRecoverySummary;
    items: RestorableSession[];
  }> {
    const includeUniflo = opts?.includeUnifloRecent !== false;
    const includeLive = opts?.includeLive === true;
    const maxItems = Math.min(Math.max(Number(opts?.limit ?? 24) || 24, 1), 100);
    const rawQueryStr = typeof opts?.query === "string" ? opts.query.trim() : "";
    const queryStr = rawQueryStr.replace(/(^|\s)parent:\S*/gi, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    const queryLower = queryStr.toLowerCase();
    const cwdNorm = normalizePathForMatch(typeof opts?.cwd === "string" ? opts.cwd : undefined);
    const harnessFilter =
      typeof opts?.harness === "string" && opts.harness.trim()
        ? (canonicalUnifloHarnessId(opts.harness.trim()) ?? opts.harness.trim().toLowerCase())
        : "";
    const maxAgeMs =
      typeof opts?.maxAgeHours === "number" && Number.isFinite(opts.maxAgeHours) && opts.maxAgeHours > 0
        ? opts.maxAgeHours * 60 * 60 * 1000
        : queryStr || cwdNorm || harnessFilter
          ? 90 * 24 * 60 * 60 * 1000
          : UNIFLO_RECENT_WINDOW_MS;

    const matchesHarness = (h: string): boolean => {
      if (!harnessFilter) return true;
      const canonical = canonicalUnifloHarnessId(h) ?? h.toLowerCase();
      return canonical === harnessFilter;
    };
    const matchesQuery = (fields: Array<string | undefined>): boolean => {
      if (!queryLower) return true;
      return fields.some((f) => typeof f === "string" && f.toLowerCase().includes(queryLower));
    };

    const localOnly = this.isAutoRecoveryActive();
    const initialTerms = this.deps.getTerminals();
    const rebooted = this.hasRebooted();
    const boot = this.bootKey();
    const now = this.now();
    const hasMissingRecentEntry = Object.values(this.state.entries).some(
      (e) =>
        e.exitedToShellAt == null &&
        (isTrackableHarnessName(e.harness) || Boolean(e.sessionKey)) &&
        (e.keep !== false || Boolean(e.sessionKey || e.sessionId || e.cachedResumeArgv?.length)) &&
        now - e.lastSeenAt <= RESPAWN_WINDOW_MS &&
        !(initialTerms.get(e.address) && (!initialTerms.get(e.address)!.state || initialTerms.get(e.address)!.state === "live")),
    );
    const unifloReady = Boolean(
      this.deps.unifloReady?.() && (this.deps.queryUnifloSessions || this.deps.listRecentUnifloSessions),
    );
    const history = includeUniflo && unifloReady ? {
      query: buildUnifloSearchQuery(queryStr || undefined, harnessFilter || undefined, cwdNorm || undefined),
      limit: Math.min(Math.max(maxItems * 3, 60), 180),
    } : undefined;
    const [installed, all, recent] = await readRestoreExtras(
      this.deps, localOnly, this.deps.restoreListAuxTimeoutMs ?? RESTORE_LIST_AUX_TIMEOUT_MS, hasMissingRecentEntry, history,
    );
    const liveTerms = this.deps.getTerminals();
    const liveAgents = localOnly ? recoverySnapshot(this.deps, liveTerms) : this.deps.collectAgents();
    const liveByLocal = new Map(liveAgents.filter(a => a.source === "hc").map(a => [a.localId, a] as const));
    const { activeSessionKeys, activeCanonicalIds } = this.collectLiveOccupancy(liveTerms, liveAgents);
    const installedSet = new Set(installed.map((x) => x.toLowerCase()));

    const canHarnessResume = (harness: string, hasCached: boolean, hasSid: boolean): boolean => {
      if (!hasCached && !hasSid) return false;
      const low = harness.toLowerCase();
      const canonical = canonicalUnifloHarnessId(low) ?? low;
      if (!isResumableHarness(canonical) && !hasCached) return false;
      if (installedSet.size === 0) return isResumableHarness(canonical);
      if (installedSet.has(canonical) || installedSet.has(low)) return true;
      const aliases = HARNESS_LAUNCHER_ALIASES[canonical];
      if (aliases && aliases.some((a) => installedSet.has(a))) return true;
      return false;
    };

    const items: RestorableSession[] = [];
    const listed = new Map(Object.entries(this.state.entries));
    const seenSessionKeys = new Set<string>([...activeSessionKeys, ...activeCanonicalIds]);
    const allTermsByAddr = all && new Map(all.map(t => [t.address, t] as const));
    let prunedCleanExits = false;

    for (const entry of Object.values(this.state.entries).sort((a, b) => b.lastSeenAt - a.lastSeenAt)) {
      if (entry.exitedToShellAt != null) continue;
      if (!isTrackableHarnessName(entry.harness) && !entry.sessionKey) continue;
      // Saving a different dismissal moves the file header to this boot. Preserve each lost terminal's origin.
      const fromPriorBoot = rebooted || (entry.shellBootKey !== undefined && entry.shellBootKey !== boot);
      const rootKey = this.canonicalSessionKey(entry.sessionKey);
      const entryCanonId = canonicalSessionIdentity(entry.harness, rootKey, entry.sessionId);
      if ((rootKey && activeSessionKeys.has(rootKey)) || (entryCanonId && activeCanonicalIds.has(entryCanonId))) continue;
      const liveT = liveTerms.get(entry.address);
      const liveAgent = liveByLocal.get(entry.address);
      if (liveT && (!liveT.state || liveT.state === "live")) {
        if (entry.createdMs && liveT.created_ms && entry.createdMs !== liveT.created_ms) continue;
        if (!isActualBareShell(liveT, liveAgent)) {
          // The terminal can come online before the active index has attached its conversation.
          if (rootKey && !liveAgent?.sessionKey) seenSessionKeys.add(rootKey);
          continue;
        }
        // PID equality only means the shell survived within one boot.
        if (typeof liveT.pid === "number" && liveT.pid === entry.shellPid && (!entry.shellBootKey || entry.shellBootKey === boot)) {
          continue;
        }
        const pidChanged =
          typeof entry.shellPid === "number" && typeof liveT.pid === "number" && liveT.pid !== entry.shellPid;
        if (!pidChanged && !fromPriorBoot) continue;
        if (
          matchesHarness(entry.harness) &&
          matchesCwdFilter(entry.cwd, cwdNorm) &&
          matchesQuery([entry.title, entry.label, entry.lastTaskSummary, entry.harness, entry.where, entry.cwd, entry.model, rootKey])
        ) {
          const wake = this.wakeLedger[makeWakeLedgerKey(boot, ledgerAgentIdentity(entry.address, entryCanonId, rootKey))];
          items.push({
            id: `term:${entry.address}`,
            source: "tracked_lost",
            reason: "shell_reset",
            harness: entry.harness,
            ...(entry.label ? { label: entry.label } : {}),
            ...(entry.title ? { title: entry.title } : {}),
            ...(entry.lastTaskSummary ? { lastTaskSummary: entry.lastTaskSummary } : {}),
            ...(rootKey ? { sessionKey: rootKey } : {}),
            ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
            address: entry.address,
            ...(entry.where ? { where: entry.where } : {}),
            ...(entry.spaceId ? { spaceId: entry.spaceId } : {}),
            ...(entry.cwd ? { cwd: entry.cwd } : {}),
            ...(entry.model ? { model: entry.model } : {}),
            ...(entry.lastStatus ? { lastStatus: entry.lastStatus } : {}),
            ...(entry.activityState ? { activityState: entry.activityState } : {}),
            ...(entry.activeSwarm ? { activeSwarm: true } : {}),
            ...(wake ? { wakeOutcome: wake.outcome, ...(wake.reason ? { wakeReason: wake.reason } : {}) } : {}),
            ...(entry.sourceBootId ? { sourceBootId: entry.sourceBootId } : {}),
            lastSeenAt: entry.lastSeenAt,
            canResume: canHarnessResume(
              entry.harness,
              Boolean(entry.cachedResumeArgv?.length),
              Boolean(entry.sessionId || sessionIdFromKey(rootKey)),
            ),
          });
        }
        if (rootKey) seenSessionKeys.add(rootKey);
        continue;
      }

      // Missing from live terminals: verify it was actually crash-killed rather than cleanly closed by the user.
      if (now - entry.lastSeenAt > RESPAWN_WINDOW_MS) continue;
      const hasRecoveryIdentity = Boolean(entry.sessionKey || entry.sessionId || entry.cachedResumeArgv?.length);
      if (entry.keep === false && !hasRecoveryIdentity && !fromPriorBoot) {
        if (localOnly) continue;
        // Ephemeral non-kept process with zero session identity that already vanished: prune to keep restore.list fast.
        delete this.state.entries[entry.address];
        prunedCleanExits = true;
        continue;
      }
      if (allTermsByAddr) {
        const deadT = allTermsByAddr.get(entry.address);
        if (deadT) {
          if (
            (deadT.exit_code !== null && deadT.exit_code !== undefined) ||
            (deadT.reason && deadT.reason !== "stopped_by_restart")
          ) {
            // User cleanly exited or killed the terminal outside Pocket: prune instead of flagging crash_lost.
            delete this.state.entries[entry.address];
            prunedCleanExits = true;
            continue;
          }
          if (!isCrashKilledFinishedTerminal(deadT, entry, this.previousStateSavedAt)) {
            continue;
          }
        } else if (!fromPriorBoot) {
          // Removed via `hc rm` while hostd stayed in the same OS boot: not a crash loss.
          continue;
        }
      } else if (!fromPriorBoot) {
        continue;
      }

      if (
        matchesHarness(entry.harness) &&
        matchesCwdFilter(entry.cwd, cwdNorm) &&
        matchesQuery([entry.title, entry.label, entry.lastTaskSummary, entry.harness, entry.where, entry.cwd, entry.model, rootKey])
      ) {
        const wake = this.wakeLedger[makeWakeLedgerKey(boot, ledgerAgentIdentity(entry.address, entryCanonId, rootKey))];
        items.push({
          id: `term:${entry.address}`,
          source: "tracked_lost",
          reason: "crash_lost",
          harness: entry.harness,
          ...(entry.label ? { label: entry.label } : {}),
          ...(entry.title ? { title: entry.title } : {}),
          ...(entry.lastTaskSummary ? { lastTaskSummary: entry.lastTaskSummary } : {}),
          ...(rootKey ? { sessionKey: rootKey } : {}),
          ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
          address: entry.address,
          ...(entry.where ? { where: entry.where } : {}),
          ...(entry.spaceId ? { spaceId: entry.spaceId } : {}),
          ...(entry.cwd ? { cwd: entry.cwd } : {}),
          ...(entry.model ? { model: entry.model } : {}),
          ...(entry.lastStatus ? { lastStatus: entry.lastStatus } : {}),
          ...(entry.activityState ? { activityState: entry.activityState } : {}),
          ...(entry.activeSwarm ? { activeSwarm: true } : {}),
          ...(wake ? { wakeOutcome: wake.outcome, ...(wake.reason ? { wakeReason: wake.reason } : {}) } : {}),
          ...(entry.sourceBootId ? { sourceBootId: entry.sourceBootId } : {}),
          lastSeenAt: entry.lastSeenAt,
          canResume: canHarnessResume(
            entry.harness,
            Boolean(entry.cachedResumeArgv?.length),
            Boolean(entry.sessionId || sessionIdFromKey(rootKey)),
          ),
        });
      }
      if (rootKey) seenSessionKeys.add(rootKey);
    }

    if (prunedCleanExits) {
      this.scheduleSave();
    }

    if (includeLive && items.length < maxItems) {
      const sortedLive = [...liveAgents].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      for (const a of sortedLive) {
        if (items.length >= maxItems) break;
        const t = a.source === "hc" ? liveTerms.get(a.localId) : undefined;
        if (isActualBareShell(t, a)) continue;
        if (!matchesHarness(a.harness)) continue;
        if (!matchesCwdFilter(a.cwd, cwdNorm)) continue;
        if (!matchesQuery([a.title, a.name, a.preview, a.harness, a.where, a.cwd, a.model, a.sessionKey])) continue;
        const rootKey = this.canonicalSessionKey(a.sessionKey);
        items.push({
          id: `live:${a.key}`,
          source: "live",
          reason: "live_running",
          harness: a.harness,
          ...(a.title || a.name ? { title: a.title || a.name } : {}),
          ...(a.preview ? { preview: a.preview } : {}),
          ...(rootKey ? { sessionKey: rootKey } : {}),
          ...(a.source === "hc" ? { address: a.localId } : {}),
          ...(a.where ? { where: a.where } : {}),
          ...(a.cwd ? { cwd: a.cwd } : {}),
          ...(a.model ? { model: a.model } : {}),
          lastStatus: a.status,
          lastSeenAt: a.updatedAt || now,
          canResume: true,
          liveAgentKey: a.key,
        });
      }
    }

    if (recent.length && items.length < maxItems) {
      for (const s of recent) {
        if (items.length >= maxItems) break;
        if (!s.key || s.parent) continue;
        const rootKey = this.canonicalSessionKey(s.key) ?? s.key;
        if (seenSessionKeys.has(rootKey) || this.dismissedRecentKeys.has(rootKey)) continue;
        const updatedMs = normalizeTsMs(s.updatedAt, 0);
        if (!updatedMs || now - updatedMs > maxAgeMs) continue;
        if (!isResumableHarness(s.harness || "")) continue;
        if (!matchesHarness(s.harness || "")) continue;
        if (!matchesCwdFilter(s.cwd, cwdNorm)) continue;
        if (!matchesQuery([s.title, s.preview, s.harness, s.cwd, s.model, rootKey])) continue;
        const canResume = canHarnessResume(s.harness || "", false, Boolean(sessionIdFromKey(rootKey)));
        if (!canResume) continue;
        seenSessionKeys.add(rootKey);
        items.push({
          id: `uniflo:${rootKey}`,
          source: "uniflo_recent",
          reason: "recent_stopped",
          harness: s.harness,
          ...(s.title ? { title: s.title } : {}),
          ...(s.preview ? { preview: s.preview } : {}),
          sessionKey: rootKey,
          ...(s.cwd ? { cwd: s.cwd } : {}),
          ...(s.model ? { model: s.model } : {}),
          lastSeenAt: updatedMs,
          canResume: true,
        });
      }
    }

    // History may have been slow. A dismissal or a real live observation wins over the old scan.
    const interrupted = new Set<string>();
    let trackedLostCount = 0;
    const current = items.filter((item) => {
      if (item.source !== "tracked_lost") return true;
      const entry = item.address && this.state.entries[item.address];
      if (!entry || entry !== listed.get(entry.address) || entry.exitedToShellAt != null) return false;
      trackedLostCount++;
      const wasWorking = entry.interruptedWorking ?? (entry.lastStatus === "working" || entry.activeSwarm === true || entry.activityState === "swarm" || entry.activityState === "waiting");
      const identity = canonicalSessionIdentity(entry.harness, item.sessionKey, entry.sessionId) ?? item.sessionKey ?? item.id;
      if (wasWorking && item.canResume && now - entry.lastSeenAt <= REBOOT_AUTO_RESUME_MAX_AGE_MS &&
          !this.inFlightResumeKeys.has(item.id) && !this.inFlightResumeKeys.has(`canon:${identity}`)) {
        interrupted.add(identity);
      }
      return true;
    });
    const crashRecovery = this.getCrashRecoverySummary(current);
    const autoResumeAfterCrash = this.deps.autoResumeAfterCrash ? this.deps.autoResumeAfterCrash() : (this.deps.autoResumeEnabled ? this.deps.autoResumeEnabled() : true);
    return {
      autoResume: this.deps.autoResumeEnabled ? this.deps.autoResumeEnabled() : true,
      autoResumeAfterCrash,
      autoResuming: this.isAutoRecoveryActive(),
      autoResumedCount: this.autoResumedCount,
      unifloReady,
      trackedLostCount,
      interruptedWorkingCount: interrupted.size,
      ...(crashRecovery ? { crashRecovery } : {}),
      items: current.slice(0, maxItems),
    };
  }

  /** Builds a structured post-reboot crash-recovery ledger summary for Desktop/Mobile UI & status bars. */
  getCrashRecoverySummary(listedItems?: readonly RestorableSession[]): CrashRecoverySummary | undefined {
    const boot = this.bootKey();
    const pendingEntries: CrashRecoveryEntrySummary[] = [];
    const seenAddrs = new Set<string>();
    const pushPending = (entry: PersistedAgentEntry, canResume: boolean) => {
      if (seenAddrs.has(entry.address) || entry.exitedToShellAt != null) return;
      seenAddrs.add(entry.address);
      const rootKey = this.canonicalSessionKey(entry.sessionKey);
      const preCrashState: CrashAgentActivityState = entry.activityState ?? (entry.activeSwarm ? "swarm" : entry.lastStatus === "working" ? "working" : entry.lastStatus === "blocked" ? "needs_user" : entry.lastStatus === "done" ? "done" : "idle");
      pendingEntries.push({
        id: `term:${entry.address}`,
        address: entry.address,
        harness: entry.harness,
        ...(entry.label ? { label: entry.label } : {}),
        ...(entry.title ? { title: entry.title } : {}),
        ...(entry.lastTaskSummary ? { lastTaskSummary: entry.lastTaskSummary } : {}),
        ...(entry.cwd ? { cwd: entry.cwd } : {}),
        ...(entry.spaceId ? { spaceId: entry.spaceId } : {}),
        ...(entry.where ? { where: entry.where } : {}),
        ...(rootKey ? { sessionKey: rootKey } : {}),
        ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
        preCrashState,
        ...(entry.lastStatus ? { lastStatus: entry.lastStatus } : {}),
        ...(entry.activeSwarm ? { activeSwarm: true } : {}),
        ...(entry.swarmWorkersWorking ? { swarmWorkersWorking: entry.swarmWorkersWorking } : {}),
        ...(entry.subagentsWorking ? { subagentsWorking: entry.subagentsWorking } : {}),
        autoResumeEligible: isAutoResumePriorityEntry(entry, this.bootWorkingAddrs),
        outcome: "pending",
        ...(entry.sourceBootId ? { sourceBootId: entry.sourceBootId } : {}),
        targetBootId: boot,
        lastSeenAt: entry.lastSeenAt,
        updatedAt: entry.lastSeenAt,
        canResume,
      });
    };
    for (const item of listedItems ?? []) {
      if (item.source === "tracked_lost" && item.address && this.state.entries[item.address]) {
        pushPending(this.state.entries[item.address]!, item.canResume);
      }
    }
    if (this.pendingCrashRecovery) {
      for (const entry of Object.values(this.pendingCrashRecovery.entries)) {
        pushPending(entry, Boolean(entry.cachedResumeArgv?.length || entry.sessionId || sessionIdFromKey(entry.sessionKey)));
      }
    }
    const autoResumeAfterCrash = this.deps.autoResumeAfterCrash ? this.deps.autoResumeAfterCrash() : (this.deps.autoResumeEnabled ? this.deps.autoResumeEnabled() : true);
    return buildCrashRecoverySummary({
      bootId: boot,
      previousBootId: this.pendingCrashRecovery?.sourceBootId ?? this.previousBootId,
      pendingRecovery: Boolean(this.pendingCrashRecovery && Object.keys(this.pendingCrashRecovery.entries).length > 0),
      autoResumeAfterCrash,
      ledger: this.wakeLedger,
      pendingEntries,
      updatedAt: this.state.updatedAt || this.now(),
    });
  }

  /**
   * One-click resume for a single tracked/Uniflo session or all tracked interrupted sessions (`all: true`).
   * Mutually exclusive with auto-recovery and recent launches; never spawns duplicate session writers.
   */
  async resumeSession(opts: {
    id?: string;
    address?: string;
    sessionKey?: string;
    space?: string;
    targetAddress?: string;
    replaceTarget?: boolean;
    expectedTargetSessionKey?: string;
    all?: boolean;
  }): Promise<RestoreResumeResult> {
    // Concurrent clicks/sends on the same sleeping session share one launch
    // and every follower receives `existingAgent` once the leader resolves (preserving `resumed: 1, skipped: N-1`).
    const coalesceKey = !opts.all
      ? (opts.sessionKey?.trim()
          ? `uniflo:${this.canonicalSessionKey(opts.sessionKey.trim()) ?? opts.sessionKey.trim()}`
          : undefined) ||
        opts.id?.trim() ||
        (opts.address?.trim() ? `term:${opts.address.trim()}` : undefined)
      : undefined;
    if (coalesceKey) {
      const inflight = this.inFlightManualResumes.get(coalesceKey);
      if (inflight) {
        const leader = await inflight;
        const resolvedAgent = leader.resumed[0]?.agent ?? leader.existingAgent;
        return {
          resumed: [],
          skipped: 1,
          errors: [],
          ...(resolvedAgent ? { existingAgent: resolvedAgent } : {}),
        };
      }
      const p = this.executeResumeSession(opts);
      this.inFlightManualResumes.set(coalesceKey, p);
      try {
        return await p;
      } finally {
        if (this.inFlightManualResumes.get(coalesceKey) === p) {
          this.inFlightManualResumes.delete(coalesceKey);
        }
      }
    }
    return this.executeResumeSession(opts);
  }

  private async executeResumeSession(opts: {
    id?: string;
    address?: string;
    sessionKey?: string;
    space?: string;
    targetAddress?: string;
    replaceTarget?: boolean;
    expectedTargetSessionKey?: string;
    all?: boolean;
  }): Promise<RestoreResumeResult> {
    await this.deps.refreshLiveTerminals().catch(() => {});
    const installed = await this.deps.installedLaunchers().catch(() => [] as string[]);
    const liveTerms = this.deps.getTerminals();
    const liveAgents = this.deps.collectAgents();
    const liveByLocal = new Map(liveAgents.filter((a) => a.source === "hc").map((a) => [a.localId, a] as const));
    const activeSessionKeys = new Set<string>();
    const activeAgentBySessionKey = new Map<string, Agent>();
    const activeAgentByExactKey = new Map<string, Agent>();
    const activeAgentByCanonId = new Map<string, Agent>();
    for (const a of liveAgents) {
      const t = a.source === "hc" ? liveTerms.get(a.localId) : undefined;
      if (isActualBareShell(t, a)) continue;
      if (a.sessionKey) {
        activeSessionKeys.add(a.sessionKey);
        if (!activeAgentByExactKey.has(a.sessionKey)) activeAgentByExactKey.set(a.sessionKey, a);
        if (!activeAgentBySessionKey.has(a.sessionKey)) activeAgentBySessionKey.set(a.sessionKey, a);
        const root = this.canonicalSessionKey(a.sessionKey);
        if (root) {
          activeSessionKeys.add(root);
          if (!activeAgentBySessionKey.has(root)) activeAgentBySessionKey.set(root, a);
        }
        const cid = canonicalSessionIdentity(a.harness, root ?? a.sessionKey);
        if (cid && !activeAgentByCanonId.has(cid)) activeAgentByCanonId.set(cid, a);
      }
      const argvSid = extractSessionIdFromArgv(t?.foreground?.argv);
      if (argvSid) {
        const cid = canonicalSessionIdentity(a.harness, undefined, argvSid);
        if (cid && !activeAgentByCanonId.has(cid)) activeAgentByCanonId.set(cid, a);
      }
    }

    const devId = this.deps.deviceId?.() || "";
    const resumed: Array<{ id: string; agent: string; terminal: string; space: string; harness: string; title?: string; inPlace: boolean }> = [];
    let skipped = 0;
    const errors: string[] = [];
    let existingAgent: string | undefined;
    let replacedAddress: string | undefined;
    const targetAddr = typeof opts.targetAddress === "string" && opts.targetAddress.trim() ? opts.targetAddress.trim() : undefined;
    const wantReplaceTarget = opts.replaceTarget === true && Boolean(targetAddr) && !opts.all;

    const targets: Array<{
      id: string;
      entry?: PersistedAgentEntry;
      unifloKey?: string;
      exactSession?: boolean;
      harness?: string;
      title?: string;
      cwd?: string;
    }> = [];

    if (opts.all) {
      const listed = await this.listRestorable({ includeUnifloRecent: false, limit: MAX_RESUMES_PER_BOOT });
      for (const item of listed.items) {
        if (item.source === "tracked_lost" && item.address && this.state.entries[item.address]) {
          targets.push({ id: item.id, entry: this.state.entries[item.address] });
        }
      }
    } else {
      const liveFromId = opts.id?.startsWith("live:") ? opts.id.slice(5).trim() : undefined;
      if (liveFromId) {
        const directLive = liveAgents.find((a) => a.key === liveFromId);
        if (directLive) {
          return { resumed: [], skipped: 1, errors: [], existingAgent: directLive.key };
        }
      }
      const addrFromId = opts.id?.startsWith("term:") ? opts.id.slice(5).trim() : undefined;
      const keyFromId = opts.id?.startsWith("uniflo:") ? opts.id.slice(7).trim() : undefined;
      const addr = opts.address?.trim() || addrFromId;
      const rawSessionKey = (opts.sessionKey || keyFromId)?.trim();
      const canonicalSKey = this.canonicalSessionKey(rawSessionKey);
      const isExplicitChildSession = Boolean(
        !addr && !keyFromId && rawSessionKey && canonicalSKey && rawSessionKey !== canonicalSKey,
      );
      const addrEntry = addr ? this.state.entries[addr] : undefined;
      const addrEntryCanonical = addrEntry ? this.canonicalSessionKey(addrEntry.sessionKey) : undefined;
      if (addrEntry && (!canonicalSKey || (addrEntryCanonical !== undefined && addrEntryCanonical === canonicalSKey))) {
        targets.push({ id: `term:${addr}`, entry: addrEntry });
      } else if (isExplicitChildSession && rawSessionKey) {
        targets.push({
          id: `uniflo:${rawSessionKey}`,
          unifloKey: rawSessionKey,
          exactSession: true,
          harness: rawSessionKey.split(":")[0] ?? "agent",
        });
      } else if (canonicalSKey) {
        const matchedTracked = Object.values(this.state.entries).find(
          (e) => this.canonicalSessionKey(e.sessionKey) === canonicalSKey,
        );
        if (matchedTracked) {
          targets.push({ id: `term:${matchedTracked.address}`, entry: matchedTracked });
        } else {
          const recent = this.deps.listRecentUnifloSessions
            ? await this.deps.listRecentUnifloSessions(50).catch(() => [] as SessionInfo[])
            : [];
          let hit = recent.find((s) => this.canonicalSessionKey(s.key) === canonicalSKey || s.key === canonicalSKey);
          if (!hit && this.deps.queryUnifloSessions) {
            const sid = sessionIdFromKey(canonicalSKey);
            const hPrefix = canonicalSKey.split(":")[0] ?? "";
            const qHit = buildUnifloSearchQuery(sid || canonicalSKey, canonicalUnifloHarnessId(hPrefix) ?? undefined);
            const found = await this.deps.queryUnifloSessions(qHit, 10).catch(() => [] as SessionInfo[]);
            hit = found.find((s) => this.canonicalSessionKey(s.key) === canonicalSKey || s.key === canonicalSKey);
          }
          targets.push({
            id: `uniflo:${canonicalSKey}`,
            unifloKey: canonicalSKey,
            harness: hit?.harness ?? canonicalSKey.split(":")[0] ?? "agent",
            title: hit?.title,
            cwd: hit?.cwd,
          });
        }
      }
    }

    if (targets.length === 0) {
      return { resumed, skipped, errors: opts.all ? [] : ["找不到可恢复的会话"] };
    }

    const curBootKey = this.bootKey();
    const staggerMs = targets.length > 1 ? Math.min(this.deps.staggerMs ?? 600, 1_500) : 0;

    for (const target of targets.slice(0, MAX_RESUMES_PER_BOOT)) {
      if (this.stopped) break;
      const entry = target.entry;
      const rootKey = target.exactSession
        ? target.unifloKey
        : this.canonicalSessionKey(entry?.sessionKey ?? target.unifloKey);

      const resolveManualLedger = (resumedAddr: string, liveKey: string, reason: string) => {
        if (!entry) return;
        this.recordWakeLedger(entry, curBootKey, "auto_resumed", { resumedAddress: resumedAddr, agentKey: liveKey, reason });
        if (this.pendingCrashRecovery) {
          delete this.pendingCrashRecovery.entries[entry.address];
          if (Object.keys(this.pendingCrashRecovery.entries).length === 0) this.pendingCrashRecovery = undefined;
        }
        this.dirty = true;
      };

      // Guard 1: Session already live in Uniflo or any active terminal (including harness aliases).
      const entryCanonId = canonicalSessionIdentity(entry?.harness ?? target.harness, rootKey, entry?.sessionId);
      const existingByKey = rootKey
        ? target.exactSession
          ? activeAgentByExactKey.get(rootKey)
          : activeAgentBySessionKey.get(rootKey) ?? (entryCanonId ? activeAgentByCanonId.get(entryCanonId) : undefined)
        : entryCanonId
          ? activeAgentByCanonId.get(entryCanonId)
          : undefined;
      if (
        existingByKey ||
        (rootKey && !target.exactSession && activeSessionKeys.has(rootKey))
      ) {
        if (existingByKey && !existingAgent) existingAgent = existingByKey.key;
        if (entry && existingByKey) {
          resolveManualLedger(existingByKey.localId || entry.address, existingByKey.key, "already_live");
          void this.flushSaveAsync(true);
        }
        skipped += 1;
        continue;
      }

      // Guard 2: Tracked terminal already has a live non-shell agent running (e.g. just auto-resumed
      // or started by an external daemon before Uniflo indexed its PID). NEVER spawn a duplicate.
      const liveT = entry ? liveTerms.get(entry.address) : undefined;
      const liveAgent = entry ? liveByLocal.get(entry.address) : undefined;
      if (entry && liveT && (!liveT.state || liveT.state === "live") && !isActualBareShell(liveT, liveAgent)) {
        const liveKey = liveAgent?.key ?? (devId ? agentKey(devId, "hc", entry.address) : entry.address);
        if (!existingAgent) existingAgent = liveKey;
        resolveManualLedger(entry.address, liveKey, "already_live");
        void this.flushSaveAsync(true);
        skipped += 1;
        continue;
      }

      // Guard 3: Synchronous lock shared with auto-recovery & rapid double-clicks (45s TTL).
      const lockKeys = this.claimResumeLock(entry?.address, rootKey, entryCanonId);
      if (!lockKeys) {
        skipped += 1;
        continue;
      }

      let launched = false;
      try {
        const candidate = entry ?? {
          harness: target.harness || "claude",
          sessionKey: rootKey,
          sessionId: sessionIdFromKey(rootKey),
          cwd: target.cwd,
        };
        const resolved = await this.resolveValidatedResume(candidate, installed);
        if (!resolved) {
          errors.push(`会话 ${target.title || rootKey || target.id} 暂无可用续跑命令或程序未安装`);
          continue;
        }

        // Re-check live state right before launching in case auto-resume/external daemon just started it.
        await this.deps.refreshLiveTerminals().catch(() => {});
        const freshTerms = this.deps.getTerminals();
        const freshAgents = this.deps.collectAgents();
        const freshT = entry ? freshTerms.get(entry.address) : undefined;
        const freshAgent = entry ? freshAgents.find((a) => a.source === "hc" && a.localId === entry.address) : undefined;
        if (entry && freshT && (!freshT.state || freshT.state === "live") && !isActualBareShell(freshT, freshAgent)) {
          const liveKey = freshAgent?.key ?? (devId ? agentKey(devId, "hc", entry.address) : entry.address);
          if (!existingAgent) existingAgent = liveKey;
          resolveManualLedger(entry.address, liveKey, "already_live");
          void this.flushSaveAsync(true);
          skipped += 1;
          launched = true;
          continue;
        }
        const freshMatched = rootKey
          ? freshAgents.find((a) => {
              const ft = a.source === "hc" ? freshTerms.get(a.localId) : undefined;
              if (isActualBareShell(ft, a)) return false;
              if (target.exactSession) return a.sessionKey === rootKey;
              return a.sessionKey === rootKey || this.canonicalSessionKey(a.sessionKey) === rootKey;
            })
          : undefined;
        if (freshMatched) {
          if (!existingAgent) existingAgent = freshMatched.key;
          if (entry) {
            resolveManualLedger(freshMatched.localId || entry.address, freshMatched.key, "already_live");
            void this.flushSaveAsync(true);
          }
          skipped += 1;
          launched = true;
          continue;
        }

        // Prefer in-place shell resume when the tracked terminal OR explicit `targetAddress` is alive and idle at a bare shell.
        const targetT = targetAddr ? freshTerms.get(targetAddr) : undefined;
        const targetAgent = targetAddr ? freshAgents.find((a) => a.source === "hc" && a.localId === targetAddr) : undefined;
        const targetTermStatus = typeof targetT?.status === "string" ? targetT.status : targetT?.status?.state;
        const expectedTargetCanon = opts.expectedTargetSessionKey?.trim()
          ? this.canonicalSessionKey(opts.expectedTargetSessionKey.trim()) ?? opts.expectedTargetSessionKey.trim()
          : undefined;
        const targetCanon = targetAgent?.sessionKey
          ? this.canonicalSessionKey(targetAgent.sessionKey) ?? targetAgent.sessionKey
          : undefined;
        const canReplaceTargetBeforeSpawn = Boolean(
          wantReplaceTarget &&
            targetAddr &&
            targetT &&
            (!targetT.state || targetT.state === "live") &&
            targetTermStatus !== "working" &&
            targetTermStatus !== "blocked" &&
            targetAgent?.status !== "working" &&
            targetAgent?.status !== "blocked" &&
            (!expectedTargetCanon || (targetCanon !== undefined && targetCanon === expectedTargetCanon)),
        );
        const preTargetSnap = canReplaceTargetBeforeSpawn
          ? {
              pid: targetT?.pid,
              fgPid: targetT?.foreground?.pid,
              hasAgent: Boolean(targetAgent),
              programPid: targetAgent?.programPid,
              sessionKey: targetAgent?.sessionKey,
              entrySessionKey: targetAddr ? this.state.entries[targetAddr]?.sessionKey : undefined,
            }
          : null;
        const inPlaceAddr =
          entry && freshT && (!freshT.state || freshT.state === "live") && isActualBareShell(freshT, freshAgent)
            ? entry.address
            : canReplaceTargetBeforeSpawn && targetAddr && targetT && isActualBareShell(targetT, targetAgent)
              ? targetAddr
              : undefined;

        if (inPlaceAddr) {
          const tail = await this.deps.snapshotTerminalTail(inPlaceAddr, 6).catch(() => "");
          if (!hasPendingShellInput(tail)) {
            const owner = freshTerms.get(inPlaceAddr);
            const cmd = formatInPlaceResumeCommand(
              resolved.argv,
              resolved.cwd,
              owner?.cwd,
              IS_WINDOWS,
              owner && HcAdapter.harness(owner).toLowerCase(),
            );
            if (entry && inPlaceAddr === entry.address) {
              const liveTermForEntry = freshTerms.get(entry.address);
              entry.lastResumeKey = `${curBootKey}:${liveTermForEntry?.pid ?? "manual"}`;
              delete entry.observedBareShellPid;
              delete entry.observedBareShellBootKey;
              delete entry.exitedToShellAt;
              delete entry.exitedShellPid;
              entry.lastSeenAt = this.now();
              this.dirty = true;
              this.flushSave();
            }
            await this.deps.sendToTerminal(inPlaceAddr, cmd);
            launched = true;
            const liveKey = devId ? agentKey(devId, "hc", inPlaceAddr) : inPlaceAddr;
            if (entry && this.state.entries[entry.address] === entry) {
              entry.interruptedWorking = false;
              resolveManualLedger(inPlaceAddr, liveKey, "manual_resumed");
              this.flushSave(true);
            }
            if (rootKey) {
              activeSessionKeys.add(rootKey);
              this.dismissedRecentKeys.delete(rootKey);
            }
            resumed.push({
              id: target.id,
              agent: liveKey,
              terminal: inPlaceAddr,
              space: entry?.spaceId ?? opts.space?.trim() ?? "",
              harness: entry?.harness ?? target.harness ?? "agent",
              ...(entry?.title ?? target.title ? { title: entry?.title ?? target.title } : {}),
              inPlace: true,
            });
            if (staggerMs > 0) await new Promise((r) => setTimeout(r, staggerMs));
            continue;
          }
        }

        // Otherwise spawn a fresh `--keep` terminal in the requested, current-instance, or original space.
        const fallbackWhere = entry?.where ?? targetAgent?.where;
        const { spaceName, tabName } = parseWhereParts(fallbackWhere);
        const targetFolder = resolved.cwd ?? targetAgent?.cwd ?? (targetT?.cwd || undefined);
        const spawned = await this.deps.respawnTerminal({
          argv: resolved.argv,
          folder: targetFolder,
          space: opts.space?.trim() || entry?.spaceId,
          spaceName: opts.space?.trim() ? undefined : spaceName,
          tabName: entry ? tabName : undefined,
        });
        launched = true;
        if (entry) {
          delete this.state.entries[entry.address];
          const nextEntry: PersistedAgentEntry = {
            ...entry,
            address: spawned.terminal,
            keep: true,
            ...(spawned.space ? { spaceId: spawned.space } : {}),
            ...(spawned.tab ? { tabId: spawned.tab } : {}),
            lastSeenAt: this.now(),
            lastResumeKey: `${curBootKey}:manual`,
            interruptedWorking: false,
          };
          delete nextEntry.observedBareShellPid;
          delete nextEntry.observedBareShellBootKey;
          delete nextEntry.exitedToShellAt;
          delete nextEntry.exitedShellPid;
          this.state.entries[spawned.terminal] = nextEntry;
          const liveKey = devId ? agentKey(devId, "hc", spawned.terminal) : spawned.terminal;
          resolveManualLedger(spawned.terminal, liveKey, "manual_resumed");
          this.flushSave(true);
        }
        if (rootKey) {
          activeSessionKeys.add(rootKey);
          this.dismissedRecentKeys.delete(rootKey);
        }

        // Safely replace an idle current instance strictly AFTER the new resumed terminal spawned cleanly
        // AND re-verifying live state/owner right before close (never close working/blocked/swapped panes).
        if (preTargetSnap && targetAddr && targetAddr !== spawned.terminal && this.deps.closeTerminal) {
          await this.deps.refreshLiveTerminals().catch(() => {});
          const postT = this.deps.getTerminals().get(targetAddr);
          const postAgent = this.deps.collectAgents().find((a) => a.source === "hc" && a.localId === targetAddr);
          const postTermStatus = typeof postT?.status === "string" ? postT.status : postT?.status?.state;
          const postCanon = postAgent?.sessionKey
            ? this.canonicalSessionKey(postAgent.sessionKey) ?? postAgent.sessionKey
            : undefined;
          const stillSafeToReplace = Boolean(
            postT &&
              (!postT.state || postT.state === "live") &&
              postTermStatus !== "working" &&
              postTermStatus !== "blocked" &&
              (preTargetSnap.hasAgent ? Boolean(postAgent) : !postAgent) &&
              postAgent?.status !== "working" &&
              postAgent?.status !== "blocked" &&
              postT.pid === preTargetSnap.pid &&
              postT.foreground?.pid === preTargetSnap.fgPid &&
              postAgent?.programPid === preTargetSnap.programPid &&
              postAgent?.sessionKey === preTargetSnap.sessionKey &&
              this.state.entries[targetAddr]?.sessionKey === preTargetSnap.entrySessionKey &&
              (!expectedTargetCanon || (postCanon !== undefined && postCanon === expectedTargetCanon)),
          );
          if (stillSafeToReplace) {
            let closed = false;
            try {
              await this.deps.closeTerminal(targetAddr);
              closed = true;
            } catch {
              closed = false;
            }
            if (closed) {
              if (this.state.entries[targetAddr]) {
                delete this.state.entries[targetAddr];
                this.dirty = true;
                this.flushSave();
              }
              replacedAddress = targetAddr;
            }
          }
        }

        resumed.push({
          id: target.id,
          agent: devId ? agentKey(devId, "hc", spawned.terminal) : spawned.terminal,
          terminal: spawned.terminal,
          space: spawned.space,
          harness: entry?.harness ?? target.harness ?? "agent",
          ...(entry?.title ?? target.title ? { title: entry?.title ?? target.title } : {}),
          inPlace: Boolean(replacedAddress),
        });
        if (staggerMs > 0) await new Promise((r) => setTimeout(r, staggerMs));
      } catch (err) {
        errors.push(`恢复 ${entry?.harness ?? target.harness ?? "agent"} 失败：${(err as Error).message}`);
      } finally {
        this.releaseResumeLock(lockKeys, launched);
      }
    }

    return {
      resumed,
      skipped,
      errors,
      ...(existingAgent ? { existingAgent } : {}),
      ...(replacedAddress ? { replacedAddress } : {}),
    };
  }

  /** A batch is a single durable change. Ignore stale selections that have since become live. */
  dismissSession(opts: { id?: string; ids?: string[]; address?: string; sessionKey?: string; all?: boolean }): number {
    const addresses = new Set<string>();
    const roots = new Set<string>();
    const rootOf = (e: PersistedAgentEntry) => this.canonicalSessionKey(e.sessionKey) ??
      canonicalSessionIdentity(e.harness, undefined, e.sessionId);
    const addRoot = (key?: string) => {
      const root = this.canonicalSessionKey(key);
      if (root) roots.add(root);
    };
    if (opts.address?.trim()) addresses.add(opts.address.trim());
    addRoot(opts.sessionKey);
    for (const id of [...(opts.ids ?? []), opts.id]) {
      if (id?.startsWith("term:")) addresses.add(id.slice("term:".length).trim());
      else if (id?.startsWith("uniflo:")) addRoot(id.slice("uniflo:".length));
    }
    if (!opts.all && !addresses.size && !roots.size) return 0;
    const terms = this.deps.getTerminals();
    const agents = this.deps.collectAgents();
    const live = new Map(agents.filter((a) => a.source === "hc").map((a) => [a.localId, a]));
    const { activeSessionKeys, activeCanonicalIds } = this.collectLiveOccupancy(terms, agents);
    const explicit = new Set(roots);
    const candidates: PersistedAgentEntry[] = [];
    for (const e of Object.values(this.state.entries)) {
      const root = rootOf(e);
      const canonical = canonicalSessionIdentity(e.harness, root, e.sessionId);
      const term = terms.get(e.address);
      if (root) explicit.delete(root);
      if ((term && (!term.state || term.state === "live") && !isActualBareShell(term, live.get(e.address))) ||
          (root && activeSessionKeys.has(root)) || (canonical && activeCanonicalIds.has(canonical)) ||
          this.inFlightResumeKeys.has(`term:${e.address}`)) continue;
      if (root && (opts.all || addresses.has(e.address))) roots.add(root);
      candidates.push(e);
    }
    const removed = candidates.filter((e) => opts.all || addresses.has(e.address) || roots.has(rootOf(e) ?? ""));
    const hidden = new Set(this.dismissedRecentKeys);
    for (const e of removed) {
      const root = rootOf(e);
      if (root) hidden.add(root);
    }
    let dismissed = removed.length;
    for (const key of explicit) {
      if (hidden.has(key) || activeSessionKeys.has(key) || activeCanonicalIds.has(key)) continue;
      hidden.add(key);
      dismissed++;
    }
    const original = this.state, previous = this.dismissedRecentKeys, prevPending = this.pendingCrashRecovery;
    const prevLedger = { ...this.wakeLedger };
    this.state = { ...original, entries: { ...original.entries } };
    const purgedAddrs = new Set<string>(addresses);
    const purgedRoots = new Set<string>(roots);
    for (const e of removed) {
      delete this.state.entries[e.address];
      if (this.pendingCrashRecovery) delete this.pendingCrashRecovery.entries[e.address];
      purgedAddrs.add(e.address);
      const r = rootOf(e);
      if (r) purgedRoots.add(r);
    }
    if (this.pendingCrashRecovery && Object.keys(this.pendingCrashRecovery.entries).length === 0) {
      this.pendingCrashRecovery = undefined;
    }
    const ledgerPurged = opts.all
      ? Object.entries(this.wakeLedger).reduce((acc, [k, rec]) => {
          if (rec.outcome === "failed" || rec.outcome === "pending") { delete this.wakeLedger[k]; return true; }
          return acc;
        }, false)
      : purgeWakeLedgerEntries(this.wakeLedger, {
          ...(purgedAddrs.size ? { addresses: purgedAddrs } : {}),
          ...(purgedRoots.size ? { sessionKeys: purgedRoots } : {}),
        });
    if (!dismissed && !ledgerPurged) {
      this.state = original;
      return 0;
    }
    this.dismissedRecentKeys = new Set([...hidden].slice(-MAX_DISMISSED_RECENT));
    if (!this.flushSave(true, { allowExplicitEmpty: true })) {
      this.state = original;
      this.dismissedRecentKeys = previous;
      this.pendingCrashRecovery = prevPending;
      this.wakeLedger = prevLedger;
      throw new Error("无法保存忽略记录，请检查主机存储空间");
    }
    for (const { address } of removed) {
      this.sameShellSince.delete(address);
      this.bareNewShellSince.delete(address);
      this.bootWorkingAddrs.delete(address);
    }
    if (removed.length) this.flushWorkingSidecar(true);
    return dismissed || (ledgerPurged ? 1 : 0);
  }

  private recoveryEnabled(): boolean {
    return !this.stopped && this.deps.writable?.() !== false &&
      this.deps.autoResumeEnabled?.() !== false && this.deps.autoResumeAfterCrash?.() !== false;
  }

  private recordWakeLedger(
    entry: PersistedAgentEntry,
    bootId: string,
    outcome: CrashWakeOutcome,
    opts?: { resumedAddress?: string; agentKey?: string; reason?: string; continued?: boolean; canResume?: boolean },
  ): void {
    const rootKey = this.canonicalSessionKey(entry.sessionKey);
    const canonId = canonicalSessionIdentity(entry.harness, rootKey, entry.sessionId);
    const agentId = ledgerAgentIdentity(entry.address, canonId, rootKey);
    const key = makeWakeLedgerKey(bootId, agentId);
    const existing = this.wakeLedger[key];
    const preCrashState: CrashAgentActivityState = entry.activityState ??
      (entry.activeSwarm ? "swarm" : entry.lastStatus === "working" ? "working" : entry.lastStatus === "blocked" ? "needs_user" : entry.lastStatus === "done" ? "done" : "idle");
    this.wakeLedger[key] = {
      ...(existing ?? {}),
      key,
      bootId,
      agentId,
      address: existing?.address ?? entry.address,
      ...(opts?.resumedAddress ?? existing?.resumedAddress ? { resumedAddress: opts?.resumedAddress ?? existing?.resumedAddress } : {}),
      ...(opts?.agentKey ?? existing?.agentKey ? { agentKey: opts?.agentKey ?? existing?.agentKey } : {}),
      harness: entry.harness,
      ...(entry.label ? { label: entry.label } : {}),
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.lastTaskSummary ? { lastTaskSummary: entry.lastTaskSummary } : {}),
      ...(entry.cwd ? { cwd: entry.cwd } : {}),
      ...(entry.spaceId ? { spaceId: entry.spaceId } : {}),
      ...(entry.where ? { where: entry.where } : {}),
      ...(rootKey ? { sessionKey: rootKey } : {}),
      ...(entry.conversationId ?? entry.sessionId ? { conversationId: entry.conversationId ?? entry.sessionId } : {}),
      preCrashState,
      ...(entry.lastStatus ? { lastStatus: entry.lastStatus } : {}),
      ...(entry.activeSwarm ? { activeSwarm: true } : {}),
      ...(entry.swarmWorkersWorking ? { swarmWorkersWorking: entry.swarmWorkersWorking } : {}),
      ...(entry.subagentsWorking ? { subagentsWorking: entry.subagentsWorking } : {}),
      autoResumeEligible: isAutoResumePriorityEntry(entry, this.bootWorkingAddrs),
      outcome,
      ...(opts?.continued || existing?.continued ? { continued: true } : {}),
      ...(opts?.reason ? { reason: opts.reason } : {}),
      ...(entry.sourceBootId ? { sourceBootId: entry.sourceBootId } : {}),
      lastSeenAt: entry.lastSeenAt,
      updatedAt: this.now(),
      ...(opts?.canResume !== undefined ? { canResume: opts.canResume } : {}),
    };
    this.wakeLedger = pruneWakeLedger(this.wakeLedger);
  }

  private async discoverInterruptedSessions(): Promise<void> {
    if (this.crashCutsProbed || !this.previousStateSavedAt || this.deps.unifloReady?.() === false) return;
    this.crashCutsProbed = true;
    const tracked = new Map<string, string>();
    // Older snapshots may only know the ID extracted from the launch command.
    const storedKey = (entry: PersistedAgentEntry) => entry.sessionKey ??
      (isResumableHarness(entry.harness) ? canonicalSessionIdentity(entry.harness, undefined, entry.sessionId) : undefined);
    for (const entry of sortEntriesForRecovery(Object.values(this.state.entries))) {
      const key = storedKey(entry);
      if (!key || entry.exitedToShellAt != null || this.dismissedRecentKeys.has(key)) continue;
      if (this.canonicalSessionKey(key) !== key) continue;
      const terminal = this.deps.getTerminals().get(entry.address);
      if (terminal && terminal.state !== "finished" && !isActualBareShell(terminal)) continue;
      tracked.set(entry.address, key);
    }
    const { found, exited } = await adoptCrashCuts(this.deps, new Set(tracked.values()), this.now(), this.recoveryStop.signal, MAX_PERSISTED_ENTRIES);
    if (!this.recoveryEnabled()) return;
    let adopted = 0;
    let retired = false;
    for (const [address, key] of tracked) {
      const live = this.state.entries[address];
      if (!live || storedKey(live) !== key || live.exitedToShellAt != null || this.dismissedRecentKeys.has(key)) continue;
      const terminal = this.deps.getTerminals().get(address);
      if (terminal && terminal.state !== "finished" && !isActualBareShell(terminal)) continue;
      if (exited.has(key)) {
        live.exitedToShellAt = this.now();
        this.bootWorkingAddrs.delete(address);
        retired = true;
      } else if (found.has(key)) {
        if (!live.lastResumeKey?.startsWith(`${this.bootKey()}:`)) live.interruptedWorking = true;
        if (!this.bootWorkingAddrs.has(address)) {
          this.bootWorkingAddrs.add(address);
          adopted++;
        }
      }
    }
    if (retired) this.flushSave(true);
    if (adopted) this.deps.log("info", "crash cuts adopted", { adopted });
  }

  private continuation(
    entry: PersistedAgentEntry, address: string, boot: string, initial?: HcTerminal, turn = 0,
  ): ContinueLaunch | undefined {
    if (!this.deps.sendContinuePrompt || this.deps.autoContinueEnabled?.() === false) return;
    const harness = canonicalHarnessName(entry.harness);
    const sessionId = sessionIdFromKey(entry.sessionKey) ?? entry.sessionId;
    if (!sessionId || !SAFE_SESSION_ID_RE.test(sessionId)) {
      this.deps.log("info", "continueWithheld", { address, reason: "unknown_session" });
      return;
    }
    const identity = `${harness}:${sessionId}`;
    const active = () => {
      const current = this.state.entries[address];
      return this.recoveryInput.get(address) !== "explicit" && this.recoveryEnabled() && this.deps.autoContinueEnabled?.() !== false &&
        !!current && current.exitedToShellAt == null && current.sessionClearedAt === entry.sessionClearedAt &&
        canonicalSessionIdentity(current.harness, current.sessionKey, current.sessionId) === identity;
    };
    return {
      address, harness, initial, turn, active, pendingInput: hasPendingShellInput,
      matchesSession: (term, agent) => {
        if (agent?.sessionClearedAt != null && agent.sessionClearedAt !== entry.sessionClearedAt) return false;
        const argvId = extractSessionIdFromArgv(term.foreground?.argv);
        if (argvId && argvId !== sessionId) return false;
        if (agent?.sessionKey) return canonicalSessionIdentity(harness, agent.sessionKey) === identity;
        // The foreground may appear before the session index has attached to it.
        return argvId ? true : undefined;
      },
      claim: pid => {
        const current = this.state.entries[address];
        if (!current || !active()) return "persistence_failed";
        const key = `${boot}:${pid}:${sessionId}`;
        const ledgerId = ledgerAgentIdentity(address, identity, this.canonicalSessionKey(current.sessionKey));
        if (current.lastContinueKey === key || hasContinuedInBoot(this.wakeLedger, boot, ledgerId)) return "already_sent";
        const previous = current.lastContinueKey;
        const wakeKey = makeWakeLedgerKey(boot, ledgerId);
        const prevWake = this.wakeLedger[wakeKey] ? { ...this.wakeLedger[wakeKey]! } : undefined;
        current.lastContinueKey = key;
        this.recordWakeLedger(current, boot, "auto_resumed", { resumedAddress: address, continued: true, reason: "auto_continued" });
        if (!this.flushSave(true, { syncFsync: true }) || this.state.entries[address] !== current) {
          current.lastContinueKey = previous;
          if (prevWake) this.wakeLedger[wakeKey] = prevWake;
          else delete this.wakeLedger[wakeKey];
          return "persistence_failed";
        }
        this.recoveryInput.set(address, "automatic");
      },
    };
  }

  /**
   * Executes one bounded auto-recovery pass on startup / reboot / hc-restart:
   * - Ensures local Uniflo daemon is up first (when configured) so resumed agents bind immediately.
   * - Mode A: Revived `keep: true` bare shells whose outer `shellPid` changed across crash/reboot
   *   (capped by recency, `observedBareShellPid`, `exitedToShellAt`, pending input, and prompt history).
   * - Mode B: Crash-killed (`finished`, `stopped_by_restart`, `exit_code == null`) terminals on reboot OR
   *   mid-boot `hc` crash, plus tracked terminals whose finished record was lost across an OS reboot.
   * - Uses load-aware adaptive pacing so multi-session boot restores never stampede CPU/RAM.
   */
  async runRecoveryPass(): Promise<{ resumedInPlace: number; respawned: number; skipped: number }> {
    if (!this.recoveryEnabled() || this.recoveryInFlight) return { resumedInPlace: 0, respawned: 0, skipped: 0 };
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    this.recoveryInFlight = true;
    const passStartedAt = Date.now();
    let resumedInPlace = 0;
    let respawned = 0;
    let resumedWorking = 0;
    let resumedBackground = 0;
    let workingPhaseFinishedAt = 0;
    let skipped = 0;
    const skipReasons: Record<string, number> = {};
    const recordSkip = (reason: string): void => {
      skipped += 1;
      skipReasons[reason] = (skipReasons[reason] ?? 0) + 1;
    };
    let prunedCleanExits = false;
    let deferredForUnifloInPass = false;
    let stateMutatedInPass = false;
    const transientPass = this.transientRetry.beginPass();
    let retryDelayMs: number | null = null;
    try {
      // Bring up local Uniflo BEFORE launching resumed CLIs so restored sessions bind to ChatUI immediately.
      if (this.deps.unifloReady && !this.deps.unifloReady() && this.deps.ensureUnifloReady) {
        await this.deps.ensureUnifloReady().catch(() => false);
      }
      if (this.stopped) return { resumedInPlace, respawned, skipped };

      await this.deps.refreshLiveTerminals().catch(() => {});
      let lastLiveRefreshAt = Date.now();
      await this.discoverInterruptedSessions();
      if (!this.recoveryEnabled()) return { resumedInPlace, respawned, skipped };
      const installed = await this.deps.installedLaunchers().catch(() => [] as string[]);
      if (installed.length === 0 || this.stopped) return { resumedInPlace, respawned, skipped };

      const liveTerms = this.deps.getTerminals();
      // If hc core is still starting up (0 terminals reported while we have tracked entries), freeze & retry with bounded backoff.
      if (
        liveTerms.size === 0 &&
        Object.keys(this.state.entries).length > 0 &&
        this.emptyRecoveryRetries < MAX_EMPTY_RECOVERY_RETRIES
      ) {
        const allCheck = await this.deps.listAllTerminals().catch(() => [] as HcTerminal[]);
        if (allCheck.length === 0) {
          if (!this.pendingCrashRecovery && this.hasRebooted()) {
            this.pendingCrashRecovery = {
              sourceBootId: this.previousBootId ?? String(this.previousBootBucket ?? this.state.bootBucket),
              sourceBootBucket: this.previousBootBucket ?? this.state.bootBucket,
              capturedAt: this.previousStateSavedAt || this.now(),
              frozenAt: this.now(),
              reason: "boot_changed_empty_terminals",
              entries: { ...this.state.entries },
            };
            this.dirty = true;
            this.flushSave(true);
          }
          this.emptyRecoveryRetries += 1;
          const retryMs = this.emptyRecoveryRetries === 1 ? 25_000 : 45_000;
          this.deps.log("debug", `auto-resume waiting for hc core startup (retry ${this.emptyRecoveryRetries})`);
          this.scheduleRecovery(Math.min(retryMs, (this.deps.settleMs ?? DEFAULT_SETTLE_MS) * 3 || retryMs));
          return { resumedInPlace, respawned, skipped };
        }
      }
      this.emptyRecoveryRetries = 0;

      const liveAgents = this.deps.collectAgents();
      const liveByLocal = new Map(liveAgents.filter((a) => a.source === "hc").map((a) => [a.localId, a] as const));
      const { activeSessionKeys, activeCanonicalIds, activeTabSlots } = this.collectLiveOccupancy(liveTerms, liveAgents);

      const curBoot = this.bootBucket();
      const curBootId = this.bootId();
      const curBootKey = this.bootKey();
      const rebooted = this.hasRebooted() || Boolean(this.pendingCrashRecovery) || this.transientRetry.isRebootHintActive();
      const mode: AutoResumeMode = this.deps.autoResumeMode ? this.deps.autoResumeMode() : "working_first";
      const now = this.now();
      const baseStaggerMs = this.deps.staggerMs ?? DEFAULT_STAGGER_MS;
      const maxResumes = Math.max(1, this.deps.maxResumesPerBoot ?? MAX_RESUMES_PER_BOOT);
      const maxModeAAgeMs = rebooted ? REBOOT_AUTO_RESUME_MAX_AGE_MS : NON_REBOOT_AUTO_RESUME_MAX_AGE_MS;
      const continuations: ContinueLaunch[] = [];

      let allTermsByAddr: Map<string, HcTerminal> | null = null;
      const snapshotEntries = sortEntriesForRecovery(
        Object.values(this.state.entries).map((e) =>
          isAutoResumePriorityEntry(e, this.bootWorkingAddrs) && e.lastStatus !== "working"
            ? { ...e, lastStatus: "working" as const }
            : e,
        ),
      );
      const isWorkingEntry = (e: PersistedAgentEntry): boolean => isAutoResumePriorityEntry(e, this.bootWorkingAddrs);
      const workingEntries = snapshotEntries.filter(isWorkingEntry);
      const backgroundEntries = snapshotEntries.filter((e) => !isWorkingEntry(e));
      if (snapshotEntries.length > 0) {
        this.deps.log("info", "auto-recovery pass started", {
          mode,
          rebooted,
          maxResumes,
          workingCandidates: workingEntries.length,
          backgroundCandidates: backgroundEntries.length,
          totalTracked: snapshotEntries.length,
        });
      }

      const ensureAllTermsByAddr = async (): Promise<Map<string, HcTerminal>> => {
        if (!allTermsByAddr) {
          const allList = await this.deps.listAllTerminals().catch(() => [] as HcTerminal[]);
          allTermsByAddr = new Map(allList.map((t) => [t.address, t] as const));
        }
        return allTermsByAddr;
      };

      type PreparedLaunch = RawPreparedLaunch<PersistedAgentEntry, RecoveryTier>;

      const prepareOne = async (
        snapshotEntry: PersistedAgentEntry,
        tier: RecoveryTier,
      ): Promise<PreparedLaunch | null> => {
        const entry = this.state.entries[snapshotEntry.address];
        if (!entry || this.stopped) return null;
        if (entry.exitedToShellAt != null) {
          recordSkip("exitedToShell");
          return null;
        }
        if (!isTrackableHarnessName(entry.harness) && !entry.sessionKey) {
          recordSkip("untrackable");
          return null;
        }
        const rootKey = this.canonicalSessionKey(entry.sessionKey);
        const entryCanonId = canonicalSessionIdentity(entry.harness, rootKey, entry.sessionId);
        const ledgerId = ledgerAgentIdentity(entry.address, entryCanonId, rootKey);
        if (
          (rootKey && activeSessionKeys.has(rootKey)) ||
          (entryCanonId && activeCanonicalIds.has(entryCanonId))
        ) {
          recordSkip("alreadyLive");
          return null;
        }
        if (entry.lastResumeKey?.startsWith(`${curBootKey}:`) && hasWokenInBoot(this.wakeLedger, curBootKey, ledgerId)) {
          recordSkip("wakeLedgerIdempotent");
          return null;
        }

        const liveT = liveTerms.get(entry.address);
        if (liveT && (!liveT.state || liveT.state === "live")) {
          // Mode A: Revived keep:true terminal sitting at an actual bare shell after crash/reboot/hc-restart.
          const liveAgent = liveByLocal.get(entry.address);
          if (!isActualBareShell(liveT, liveAgent)) return null;
          if (entry.createdMs && liveT.created_ms && entry.createdMs !== liveT.created_ms) return null;
          if (typeof liveT.pid === "number" && liveT.pid === entry.shellPid && (!entry.shellBootKey || entry.shellBootKey === curBootKey)) {
            return null;
          }
          const pidChanged =
            typeof entry.shellPid === "number" && typeof liveT.pid === "number" && liveT.pid !== entry.shellPid;
          if (!pidChanged && !rebooted) return null;
          if (typeof liveT.pid === "number" && entry.observedBareShellPid === liveT.pid && entry.observedBareShellBootKey === curBootKey) {
            recordSkip("observedBare");
            return null;
          }
          const liveTransition = this.bareNewShellSince.get(entry.address);
          const isFreshLiveTransition =
            Boolean(liveTransition && typeof liveT.pid === "number" && liveTransition.pid === liveT.pid) &&
            now - liveTransition!.since <= NON_REBOOT_AUTO_RESUME_MAX_AGE_MS &&
            now - entry.lastSeenAt <= REBOOT_AUTO_RESUME_MAX_AGE_MS;
          if (!isFreshLiveTransition && now - entry.lastSeenAt > maxModeAAgeMs) {
            if (typeof liveT.pid === "number") {
              entry.observedBareShellPid = liveT.pid;
              entry.observedBareShellBootKey = curBootKey;
              entry.passiveBareShell = true;
              this.dirty = true;
              stateMutatedInPass = true;
            }
            recordSkip("ageExceeded");
            return null;
          }

          const genKey = `${curBootKey}:${liveT.pid ?? "live"}`;
          if (entry.lastResumeKey === genKey) {
            recordSkip("alreadyAttempted");
            return null;
          }
          const lockKeys = this.claimResumeLock(entry.address, rootKey, entryCanonId);
          if (!lockKeys) {
            recordSkip("locked");
            return null;
          }
          let keepLock = false;
          try {
            const tResolve0 = Date.now();
            const resolved = await this.resolveValidatedResume(entry, installed, { preferCached: true });
            const resolveMs = Date.now() - tResolve0;
            if (!resolved) {
              if (this.deps.unifloReady && !this.deps.unifloReady()) {
                deferredForUnifloInPass = true;
              } else if (rebooted) {
                this.recordWakeLedger(entry, curBootKey, "failed", { reason: "no_resume_argv", canResume: false });
                stateMutatedInPass = true;
              }
              recordSkip("noResumeArgv");
              return null;
            }
            const tVerify0 = Date.now();
            if (Date.now() - lastLiveRefreshAt >= RECOVERY_LIVE_REFRESH_INTERVAL_MS) {
              lastLiveRefreshAt = Date.now();
              await this.deps.refreshLiveTerminals().catch(() => {});
            }
            const freshTerms = this.deps.getTerminals();
            const freshT = freshTerms.get(entry.address);
            const freshAgents = this.deps.collectAgents();
            const freshAgent = freshAgents.find((a) => a.source === "hc" && a.localId === entry.address);
            if (!freshT || (freshT.state && freshT.state !== "live") || !isActualBareShell(freshT, freshAgent)) {
              recordSkip("alreadyLive");
              return null;
            }
            const freshOcc = this.collectLiveOccupancy(freshTerms, freshAgents);
            if (
              (rootKey && freshOcc.activeSessionKeys.has(rootKey)) ||
              (entryCanonId && freshOcc.activeCanonicalIds.has(entryCanonId))
            ) {
              recordSkip("alreadyLive");
              return null;
            }
            if (freshT.pid !== liveT.pid || freshT.created_ms !== liveT.created_ms) {
              transientPass.noteSkip(entry.address, tier);
              recordSkip("replaced");
              return null;
            }
            const initial = { ...freshT };
            const screenTail = await this.deps.snapshotTerminalTail(entry.address, SHELL_PROBE_LINES).catch(() => "");
            const verifyMs = Date.now() - tVerify0;
            if (hasPendingShellInput(screenTail) || hasPriorShellPrompts(screenTail)) {
              if (typeof freshT.pid === "number") {
                entry.observedBareShellPid = freshT.pid;
                entry.observedBareShellBootKey = curBootKey;
                delete entry.passiveBareShell;
                this.dirty = true;
                stateMutatedInPass = true;
              }
              this.deps.log("info", `auto-resume skipped ${entry.address}: shell already active or has pending input`);
              recordSkip("promptActive");
              return null;
            }
            const cmd = formatInPlaceResumeCommand(
              resolved.argv,
              resolved.cwd,
              freshT.cwd,
              IS_WINDOWS,
              HcAdapter.harness(freshT).toLowerCase(),
            );
            keepLock = true;
            return { kind: "modeA", entry, tier, genKey, initial, lockKeys, rootKey, entryCanonId, cmd, resolveMs, verifyMs };
          } finally {
            if (!keepLock) this.releaseResumeLock(lockKeys, false);
          }
        }

        // Mode B: Crash-killed (`finished`, `stopped_by_restart`, `exit_code == null`) terminals on reboot OR
        // mid-boot `hc` crash, plus vanished terminals across an OS reboot whose finished record `hc` dropped.
        if (now - entry.lastSeenAt > RESPAWN_WINDOW_MS) return null;
        const allMap = await ensureAllTermsByAddr();
        const deadT = allMap.get(entry.address);
        if (deadT) {
          if (
            (deadT.exit_code !== null && deadT.exit_code !== undefined) ||
            (deadT.reason && deadT.reason !== "stopped_by_restart")
          ) {
            delete this.state.entries[entry.address];
            prunedCleanExits = true;
            recordSkip("cleanExit");
            return null;
          }
          if (!isCrashKilledFinishedTerminal(deadT, entry, this.previousStateSavedAt)) return null;
        } else {
          const hasIdentity = Boolean(entry.sessionKey || entry.sessionId || entry.cachedResumeArgv?.length);
          if (!rebooted || !hasIdentity || now - entry.lastSeenAt > REBOOT_AUTO_RESUME_MAX_AGE_MS) return null;
        }
        if (entry.spaceId && entry.tabId && activeTabSlots.has(`${entry.spaceId}\0${entry.tabId}`)) {
          recordSkip("tabOccupied");
          return null;
        }
        const respawnKey = rebooted
          ? `${curBootKey}:respawn`
          : `${curBootKey}:crash:${deadT?.finished_ms ?? entry.address}`;
        if (entry.lastResumeKey === respawnKey) {
          recordSkip("alreadyAttempted");
          return null;
        }
        const lockKeys = this.claimResumeLock(entry.address, rootKey, entryCanonId);
        if (!lockKeys) {
          recordSkip("locked");
          return null;
        }
        let keepLock = false;
        try {
          const tResolve0 = Date.now();
          const resolved = await this.resolveValidatedResume(entry, installed, { preferCached: true });
          const resolveMs = Date.now() - tResolve0;
          if (!resolved) {
            if (this.deps.unifloReady && !this.deps.unifloReady()) {
              deferredForUnifloInPass = true;
            }
            recordSkip("noResumeArgv");
            return null;
          }
          const tVerify0 = Date.now();
          if (Date.now() - lastLiveRefreshAt >= RECOVERY_LIVE_REFRESH_INTERVAL_MS) {
            lastLiveRefreshAt = Date.now();
            await this.deps.refreshLiveTerminals().catch(() => {});
          }
          const freshTerms = this.deps.getTerminals();
          const freshAgents = this.deps.collectAgents();
          const freshOcc = this.collectLiveOccupancy(freshTerms, freshAgents);
          const verifyMs = Date.now() - tVerify0;
          if (
            (rootKey && freshOcc.activeSessionKeys.has(rootKey)) ||
            (entryCanonId && freshOcc.activeCanonicalIds.has(entryCanonId)) ||
            (entry.spaceId && entry.tabId && freshOcc.activeTabSlots.has(`${entry.spaceId}\0${entry.tabId}`))
          ) {
            recordSkip("alreadyLive");
            return null;
          }
          keepLock = true;
          return { kind: "modeB", entry, tier, respawnKey, lockKeys, rootKey, entryCanonId, resolved, resolveMs, verifyMs };
        } finally {
          if (!keepLock) this.releaseResumeLock(lockKeys, false);
        }
      };

      const executeWave = async (entries: PersistedAgentEntry[], tier: RecoveryTier, concurrency: number): Promise<void> => {
        // Preload finished terminals once if any entry in this tier is missing from live terminals.
        if (entries.some((e) => !liveTerms.get(e.address))) {
          await ensureAllTermsByAddr();
        }
        for (let i = 0; i < entries.length && this.recoveryEnabled(); ) {
          if (tier === "background" && this.deps.autoResumeMode?.() === "working_only") break;
          const remainingBudget = maxResumes - (resumedInPlace + respawned);
          if (remainingBudget <= 0) {
            for (let j = i; j < entries.length; j += 1) recordSkip("capReached");
            break;
          }
          const batchSize = Math.min(concurrency, remainingBudget, entries.length - i);
          const slice = entries.slice(i, i + batchSize);
          i += batchSize;

          const preparedRaw = await Promise.all(slice.map((e) => prepareOne(e, tier)));
          const prepared = preparedRaw.filter((x): x is PreparedLaunch => {
            if (!x) return false;
            const current = this.deps.getTerminals().get(x.entry.address);
            if (!this.recoveryEnabled() || this.state.entries[x.entry.address] !== x.entry || x.entry.exitedToShellAt != null ||
              (tier === "background" && this.deps.autoResumeMode?.() === "working_only") ||
              (x.kind === "modeA" && (!current || current.pid !== x.initial.pid ||
                current.created_ms !== x.initial.created_ms || current.state === "finished" ||
                !isActualBareShell(current, liveByLocal.get(x.entry.address))))) {
              if (isTransientModeAShellRace({ recoveryEnabled: this.recoveryEnabled(), entryStillTracked: this.state.entries[x.entry.address] === x.entry, exitedToShellAt: x.entry.exitedToShellAt, tier, autoResumeMode: this.deps.autoResumeMode?.(), launchKind: x.kind, initial: x.kind === "modeA" ? x.initial : undefined, current })) {
                transientPass.noteSkip(x.entry.address, tier);
              }
              this.releaseResumeLock(x.lockKeys, false);
              recordSkip("changed");
              return false;
            }
            return true;
          });
          if (prepared.length === 0) {
            if (stateMutatedInPass) this.flushSave(false, { skipBackup: true });
            continue;
          }

          // Crash-safe at-most-once: persist `lastResumeKey` ONCE per wave BEFORE launching any process in the wave.
          for (const item of prepared) {
            if (item.kind === "modeA") {
              item.prevResumeKey = item.entry.lastResumeKey;
              item.entry.lastResumeKey = item.genKey;
              delete item.entry.observedBareShellPid;
              delete item.entry.observedBareShellBootKey;
            } else {
              item.entry.lastResumeKey = item.respawnKey;
            }
            if (item.rootKey) activeSessionKeys.add(item.rootKey);
            if (item.entryCanonId) activeCanonicalIds.add(item.entryCanonId);
            if (item.entry.spaceId && item.entry.tabId) activeTabSlots.add(`${item.entry.spaceId}\0${item.entry.tabId}`);
          }
          this.dirty = true;
          this.flushSave(false, { skipBackup: true });
          stateMutatedInPass = true;

          let waveRespawnMutated = false;
          await Promise.all(
            prepared.map(async (item) => {
              let launched = false;
              try {
                const tSend0 = Date.now();
                if (item.kind === "modeA") {
                  await this.deps.sendToTerminal(item.entry.address, item.cmd);
                  const sendMs = Date.now() - tSend0;
                  launched = true;
                  item.entry.interruptedWorking = false;
                  resumedInPlace += 1;
                  const devId = this.deps.deviceId?.() || "";
                  const liveKey = devId ? agentKey(devId, "hc", item.entry.address) : undefined;
                  if (item.tier === "working") {
                    resumedWorking += 1;
                    this.recordWakeLedger(item.entry, curBootKey, "auto_resumed", {
                      resumedAddress: item.entry.address,
                      agentKey: liveKey,
                      reason: item.entry.activeSwarm ? "swarm_auto_resumed" : "working_auto_resumed",
                    });
                    const job = this.continuation(item.entry, item.entry.address, curBootKey, item.initial, item.initial.turn);
                    if (job) continuations.push(job);
                  } else {
                    resumedBackground += 1;
                    this.recordWakeLedger(item.entry, curBootKey, "restored_idle", {
                      resumedAddress: item.entry.address,
                      agentKey: liveKey,
                      reason: "background_restored_idle",
                    });
                    this.deps.onQuietSessionRestored?.({
                      address: item.entry.address,
                      harness: item.entry.harness,
                      prevStatus: item.entry.lastStatus,
                      inPlace: true,
                    });
                  }
                  this.autoResumedCount += 1;
                  this.deps.log("info", `auto-resumed ${item.entry.harness} in ${item.entry.address}`, {
                    address: item.entry.address,
                    harness: item.entry.harness,
                    tier: item.tier,
                    resolveMs: item.resolveMs,
                    verifyMs: item.verifyMs,
                    sendMs,
                    ...(item.entry.where ? { where: item.entry.where } : {}),
                  });
                } else {
                  const { spaceName, tabName } = parseWhereParts(item.entry.where);
                  const spawned = await this.deps.respawnTerminal({
                    argv: item.resolved.argv,
                    folder: item.resolved.cwd,
                    space: item.entry.spaceId,
                    spaceName,
                    tabName,
                  });
                  const sendMs = Date.now() - tSend0;
                  launched = true;
                  delete this.state.entries[item.entry.address];
                  this.state.entries[spawned.terminal] = {
                    ...item.entry,
                    address: spawned.terminal,
                    keep: true,
                    ...(spawned.space ? { spaceId: spawned.space } : {}),
                    ...(spawned.tab ? { tabId: spawned.tab } : {}),
                    lastSeenAt: this.now(),
                    lastResumeKey: item.respawnKey,
                    interruptedWorking: false,
                  };
                  waveRespawnMutated = true;
                  respawned += 1;
                  const devId = this.deps.deviceId?.() || "";
                  const liveKey = devId ? agentKey(devId, "hc", spawned.terminal) : undefined;
                  if (item.tier === "working") {
                    resumedWorking += 1;
                    this.recordWakeLedger(item.entry, curBootKey, "auto_resumed", {
                      resumedAddress: spawned.terminal,
                      agentKey: liveKey,
                      reason: item.entry.activeSwarm ? "swarm_auto_respawned" : "working_auto_respawned",
                    });
                    const initial = spawned.receipt ?? this.deps.getTerminals().get(spawned.terminal);
                    const job = this.continuation(item.entry, spawned.terminal, curBootKey, initial && { ...initial });
                    if (job) continuations.push(job);
                  } else {
                    resumedBackground += 1;
                    this.recordWakeLedger(item.entry, curBootKey, "restored_idle", {
                      resumedAddress: spawned.terminal,
                      agentKey: liveKey,
                      reason: "background_respawned_idle",
                    });
                    this.deps.onQuietSessionRestored?.({
                      address: spawned.terminal,
                      harness: item.entry.harness,
                      prevStatus: item.entry.lastStatus,
                      inPlace: false,
                    });
                  }
                  this.autoResumedCount += 1;
                  if (spawned.space && spawned.tab) activeTabSlots.add(`${spawned.space}\0${spawned.tab}`);
                  this.deps.log("info", `auto-respawned lost ${item.entry.harness} ${item.entry.address} -> ${spawned.terminal}`, {
                    oldAddress: item.entry.address,
                    newAddress: spawned.terminal,
                    harness: item.entry.harness,
                    tier: item.tier,
                    resolveMs: item.resolveMs,
                    verifyMs: item.verifyMs,
                    sendMs,
                    ...(item.entry.where ? { where: item.entry.where } : {}),
                  });
                }
              } catch (err) {
                const rolledBack = item.kind === "modeA" && rollbackPreSendModeAFailure(item.entry, item.genKey, item.prevResumeKey, err);
                if (rolledBack) {
                  waveRespawnMutated = true;
                  transientPass.noteSkip(item.entry.address, item.tier);
                } else {
                  this.recordWakeLedger(item.entry, curBootKey, "failed", { reason: (err as Error).message.slice(0, 120) });
                  waveRespawnMutated = true;
                }
                const verb = item.kind === "modeA" ? "auto-resume send" : "auto-respawn";
                this.deps.log("warn", `${verb} failed for ${item.entry.address}: ${(err as Error).message}`);
              } finally {
                this.releaseResumeLock(item.lockKeys, launched);
              }
            }),
          );
          if (waveRespawnMutated) {
            this.dirty = true;
            this.flushSave(false, { skipBackup: true });
            stateMutatedInPass = true;
          }
          if (i < entries.length && !this.stopped) {
            const delayMs = this.computeTierRecoveryDelayMs(tier, baseStaggerMs);
            if (delayMs > 0) {
              await new Promise((r) => setTimeout(r, delayMs));
            }
          }
        }
      };

      const customPositiveStagger = this.deps.staggerMs !== undefined && this.deps.staggerMs > 0;
      const workingConcurrency = customPositiveStagger ? 1 : WORKING_WAVE_CONCURRENCY;
      const backgroundConcurrency = customPositiveStagger ? 1 : BACKGROUND_WAVE_CONCURRENCY;

      // Phase 1: Bounded-parallel recovery of previously running (`working`) tasks FIRST!
      if (workingEntries.length > 0) {
        await executeWave(workingEntries, "working", workingConcurrency);
      }
      workingPhaseFinishedAt = Date.now();
      this.bootWorkingAddrs.clear();

      // Publish Phase-1 working tasks immediately so the user sees active tasks back in < 1s without waiting for Phase 2.
      const hadWorkingLaunches = resumedWorking > 0;
      const willRunBackground = mode !== "working_only" && backgroundEntries.length > 0;
      if (hadWorkingLaunches && willRunBackground) {
        this.deps.onRecoveryCompleted?.({ resumedInPlace, respawned, skipped });
      }

      // Readiness must never serialize launches or stall quiet recovery behind a slow foreground.
      const continuing = boundedMap(continuations, WORKING_WAVE_CONCURRENCY, async launch => {
        try {
          await continueAfterLaunch(this.deps, launch, this.recoveryStop.signal);
        } finally {
          this.recoveryInput.delete(launch.address);
        }
      });

      // Phase 2: Background / non-working sessions.
      // In `working_only`, leave idle sessions asleep for on-demand resume.
      // In `working_first`, recover them gently in bounded pairs with quiet popup suppression.
      if (mode === "working_only") {
        for (let j = 0; j < backgroundEntries.length; j += 1) {
          recordSkip("modeWorkingOnly");
        }
      } else if (backgroundEntries.length > 0 && !this.stopped) {
        await executeWave(backgroundEntries, "background", backgroundConcurrency);
      }
      await continuing;

      if (prunedCleanExits) {
        this.scheduleSave();
      }
      this.deferredForUniflo = deferredForUnifloInPass;
      if (!deferredForUnifloInPass && transientPass.count === 0 && (liveTerms.size > 0 || resumedInPlace + respawned > 0 || !rebooted)) {
        this.previousBootBucket = curBoot;
        this.previousBootId = curBootId;
        if (this.pendingCrashRecovery) {
          this.pendingCrashRecovery = undefined;
          stateMutatedInPass = true;
        }
      }
      const totalMs = Date.now() - passStartedAt;
      const workingPhaseMs = workingPhaseFinishedAt > 0 ? workingPhaseFinishedAt - passStartedAt : totalMs;
      if (resumedInPlace + respawned > 0 || snapshotEntries.length > 0) {
        this.deps.log("info", "auto-recovery pass finished", {
          resumedInPlace,
          respawned,
          resumedWorking,
          resumedBackground,
          skipped,
          ...(Object.keys(skipReasons).length > 0 ? { skipReasons } : {}),
          workingPhaseMs,
          totalMs,
        });
      }
      if (!this.stopped && (!deferredForUnifloInPass || transientPass.count > 0)) {
        retryDelayMs = transientPass.finish(rebooted, this.bootWorkingAddrs, this.state.entries);
        if (retryDelayMs !== null) {
          this.deps.log("info", "auto-recovery scheduled retry after transient skips", { transientSkips: transientPass.count, retryDelayMs, attempt: this.transientRetry.getAttempts() });
        }
      }
      const result = { resumedInPlace, respawned, skipped };
      if (resumedInPlace + respawned > 0) {
        this.deps.onRecoveryCompleted?.(result);
      }
      return result;
    } finally {
      // Reset bare-shell abandonment timers so time spent waiting in the recovery queue
      // never falsely poisons remaining shells with `observedBareShellPid` right after a pass ends.
      const finishNow = this.now();
      for (const tracker of this.bareNewShellSince.values()) {
        if (tracker.since < finishNow) tracker.since = finishNow;
      }
      if (stateMutatedInPass) {
        // Refresh `.bak` once at the end of a multi-agent pass instead of fsyncing twice per entry.
        this.flushSave(true);
      }
      this.recoveryInput.clear();
      this.recoveryInFlight = false;
      if (retryDelayMs !== null) this.scheduleRecovery(retryDelayMs, true);
    }
  }

  getEntriesSnapshot(): Record<string, PersistedAgentEntry> {
    return { ...this.state.entries };
  }

  stop(): void {
    this.stopped = true;
    this.transientRetry.reset();
    this.recoveryStop.abort();
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.sameShellTimer) {
      clearTimeout(this.sameShellTimer);
      this.sameShellTimer = null;
    }
    if (this.workingSidecarTimer) {
      clearTimeout(this.workingSidecarTimer);
      this.workingSidecarTimer = null;
    }
    const hasEntries = Object.keys(this.state.entries).length > 0;
    this.flushSave(hasEntries, { syncFsync: true });
    if (hasEntries) this.flushWorkingSidecar(true, true);
  }
}
