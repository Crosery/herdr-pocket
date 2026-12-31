import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import { uptime } from "node:os";
import { dirname } from "node:path";
import type { Agent, AgentStatus, CrashAgentActivityState, CrashRecoveryEntrySummary, CrashRecoverySummary, CrashWakeOutcome } from "@herdr-pocket/protocol";
import type { HcTerminal } from "./hc.ts";

/** Real-time coalesce window for structural crash-ledger writes (non-blocking async fsync). */
export const REALTIME_SNAPSHOT_DEBOUNCE_MS = 250;
/** Maximum wake-ledger records persisted across recent boots to keep state compact. */
export const MAX_WAKE_LEDGER_ENTRIES = 200;
/** Maximum sanitized characters retained for `lastTaskSummary` in crash snapshots. */
export const MAX_TASK_SUMMARY_CHARS = 160;
/** Maximum sanitized characters retained for user-assigned `label`. */
export const MAX_LABEL_CHARS = 80;
/** Quantization bucket (seconds) for Windows fallback boot-time ID so clock jitter never creates fake reboots. */
const WINDOWS_BOOT_BUCKET_SEC = 60;
/** Subprocess timeout (ms) when querying OS kernel boot identifier. */
const BOOT_ID_CMD_TIMEOUT_MS = 1_500;

export interface SystemBootIdDeps {
  platform?: NodeJS.Platform;
  readLinuxBootId?: () => string | undefined;
  readDarwinBootId?: () => string | undefined;
  readWindowsBootId?: () => string | undefined;
  now?: () => number;
  uptimeSec?: () => number;
}

let cachedSystemBootId: string | null | undefined;

function readLinuxBootIdDefault(): string | undefined {
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return id || undefined;
  } catch {
    return undefined;
  }
}

function readDarwinBootIdDefault(): string | undefined {
  try {
    const id = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
      encoding: "utf8",
      timeout: BOOT_ID_CMD_TIMEOUT_MS,
    }).trim();
    return id || undefined;
  } catch {
    return undefined;
  }
}

function readWindowsBootIdDefault(nowMs: number, uptimeSeconds: number, skipPowerShell = false): string | undefined {
  if (!skipPowerShell) {
    try {
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')"],
        { encoding: "utf8", timeout: BOOT_ID_CMD_TIMEOUT_MS, windowsHide: true },
      ).trim();
      if (out) return `winboot:${out}`;
    } catch {
      // Fall back to deterministic quantized boot epoch computed from OS uptime.
    }
  }
  const bootSec = Math.floor(Math.max(0, nowMs - Math.max(0, uptimeSeconds) * 1_000) / 1_000);
  const quantized = Math.round(bootSec / WINDOWS_BOOT_BUCKET_SEC) * WINDOWS_BOOT_BUCKET_SEC;
  return quantized > 0 ? `winboot:${quantized}` : undefined;
}

/**
 * Resolves an authoritative per-OS-boot identifier across macOS, Linux, and Windows:
 * - macOS: `sysctl -n kern.bootsessionuuid`
 * - Linux: `/proc/sys/kernel/random/boot_id`
 * - Windows: CIM `LastBootUpTime` with deterministic quantized uptime fallback
 * Accepts injectable `deps` for deterministic unit tests (never caches injected calls).
 */
export function resolveSystemBootId(deps?: SystemBootIdDeps): string | undefined {
  if (!deps && cachedSystemBootId !== undefined) return cachedSystemBootId ?? undefined;
  const plat = deps?.platform ?? process.platform;
  let resolved: string | undefined;
  if (plat === "linux") {
    resolved = (deps?.readLinuxBootId ?? readLinuxBootIdDefault)()?.trim() || undefined;
  } else if (plat === "darwin") {
    resolved = (deps?.readDarwinBootId ?? readDarwinBootIdDefault)()?.trim() || undefined;
  } else if (plat === "win32") {
    const nowMs = deps?.now ? deps.now() : Date.now();
    const upSec = deps?.uptimeSec ? deps.uptimeSec() : uptime();
    const injectedClock = Boolean(deps?.now || deps?.uptimeSec);
    resolved = (deps?.readWindowsBootId ? deps.readWindowsBootId() : readWindowsBootIdDefault(nowMs, upSec, injectedClock))?.trim() || undefined;
  }
  if (!deps) cachedSystemBootId = resolved ?? null;
  return resolved;
}

/**
 * Crash-durable async atomic file write (`tmp -> write -> await fsync -> close -> rename`).
 * Runs `fsync` on libuv's threadpool so it never blocks the Node.js event loop while surviving
 * sudden kernel panics and power cuts without 0-byte or half-written JSON files.
 */
export async function writeAtomicFileWithFsyncAsync(
  targetPath: string,
  content: string,
  shouldCommit?: () => boolean,
): Promise<boolean> {
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmp, "w", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.datasync().catch(() => handle!.sync());
    await handle.close();
    handle = null;
    if (shouldCommit && !shouldCommit()) {
      await unlink(tmp).catch(() => undefined);
      return false;
    }
    await rename(tmp, targetPath);
    await chmod(targetPath, 0o600).catch(() => undefined);
    return true;
  } catch (err) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/**
 * Crash-durable synchronous atomic write (`tmp -> write -> fsyncSync -> close -> rename`)
 * reserved for critical receipts (`wakeLedger`, `lastResumeKey`, `lastContinueKey`) and shutdown flushes.
 */
export function writeAtomicFileWithFsyncSync(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, targetPath);
    try {
      chmodSync(targetPath, 0o600);
    } catch {
      // ignore on Windows / restricted FS
    }
  } catch (err) {
    if (fd !== null) { try { closeSync(fd); } catch {} }
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

export interface DurableWriteOutcome {
  committed: boolean;
  superseded?: boolean;
  error?: Error;
}

interface DurableQueuedWaiter {
  resolve: (outcome: DurableWriteOutcome) => void;
}

/**
 * Single-flight coalesced crash-durable writer.
 * Collapses bursts into at most one trailing write, guarantees every waiter resolves,
 * and writes primary + `.bak` twin backup with async `fsync`.
 */
export class DurableSnapshotWriter {
  private readonly targetPath: string;
  private inFlight: Promise<void> | null = null;
  private inFlightWaiters: DurableQueuedWaiter[] = [];
  private pending: { content: string; backupPath?: string } | null = null;
  private pendingWaiters: DurableQueuedWaiter[] = [];
  private generation = 0;

  constructor(targetPath: string) {
    this.targetPath = targetPath;
  }

  bumpGeneration(): void {
    this.generation += 1;
    this.pending = null;
    const dropped = [...this.inFlightWaiters, ...this.pendingWaiters];
    this.inFlightWaiters = [];
    this.pendingWaiters = [];
    for (const w of dropped) w.resolve({ committed: false, superseded: true });
  }

  enqueue(job: { content: string; backupPath?: string }): Promise<DurableWriteOutcome> {
    return new Promise<DurableWriteOutcome>((resolve) => {
      this.pending = { content: job.content, backupPath: job.backupPath };
      this.pendingWaiters.push({ resolve });
      if (!this.inFlight) {
        this.inFlight = this.drain().finally(() => {
          this.inFlight = null;
        });
      }
    });
  }

  isBusy(): boolean {
    return this.inFlight !== null || this.pending !== null;
  }

  async waitIdle(): Promise<void> {
    if (this.inFlight) await this.inFlight;
  }

  private async drain(): Promise<void> {
    while (this.pending) {
      const job = this.pending;
      const waiters = this.pendingWaiters;
      this.pending = null;
      this.pendingWaiters = [];
      this.inFlightWaiters = waiters;
      const gen = this.generation;
      const isCurrent = () => gen === this.generation;
      try {
        if (!isCurrent()) {
          if (this.inFlightWaiters === waiters) this.inFlightWaiters = [];
          for (const w of waiters) w.resolve({ committed: false, superseded: true });
          continue;
        }
        const committed = await writeAtomicFileWithFsyncAsync(this.targetPath, job.content, isCurrent);
        if (!committed || !isCurrent()) {
          if (this.inFlightWaiters === waiters) {
            this.inFlightWaiters = [];
            for (const w of waiters) w.resolve({ committed: false, superseded: true });
          }
          continue;
        }
        if (job.backupPath) {
          try {
            await writeAtomicFileWithFsyncAsync(job.backupPath, job.content, isCurrent);
          } catch {
            // Best-effort twin backup; never fail primary commit on nearly full disks.
          }
        }
        if (this.inFlightWaiters === waiters) {
          this.inFlightWaiters = [];
          const outcome: DurableWriteOutcome = isCurrent()
            ? { committed: true }
            : { committed: false, superseded: true };
          for (const w of waiters) w.resolve(outcome);
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (this.inFlightWaiters === waiters) {
          this.inFlightWaiters = [];
          const outcome: DurableWriteOutcome = isCurrent()
            ? { committed: false, error }
            : { committed: false, superseded: true };
          for (const w of waiters) w.resolve(outcome);
        }
      }
    }
  }
}

export interface BackupFallbackReadResult<T> {
  data: T | null;
  source: "primary" | "backup" | "none";
  primaryCorrupt: boolean;
}

/**
 * Reads and validates a primary JSON file, transparently falling back to `.bak` whenever
 * the primary file is missing, 0-byte, truncated, or unparseable JSON.
 */
export function readSnapshotWithBackupFallback<T>(
  primaryPath: string,
  backupPath: string,
  parse: (path: string) => T | null,
): BackupFallbackReadResult<T> {
  const primaryExisted = existsSync(primaryPath);
  const primary = parse(primaryPath);
  if (primary !== null) {
    return { data: primary, source: "primary", primaryCorrupt: false };
  }
  const backup = parse(backupPath);
  if (backup !== null) {
    return { data: backup, source: "backup", primaryCorrupt: primaryExisted };
  }
  return { data: null, source: "none", primaryCorrupt: primaryExisted };
}

/** Clean single-line display summary safe for JSON snapshots and UI cards. */
function cleanSnippet(raw: string | undefined, maxChars: number): string | undefined {
  if (!raw) return undefined;
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars - 1)}…` : normalized;
}

export interface ClassifiedAgentActivity {
  activityState: CrashAgentActivityState;
  activeSwarm: boolean;
  swarmWorkersWorking?: number;
  subagentsWorking?: number;
  autoResumeEligible: boolean;
  label?: string;
  lastTaskSummary?: string;
}

/**
 * Classifies live agent + terminal telemetry into a crash-recovery activity state.
 * Preserves active `/swarm` coordinators (whose own PTY may be parked while workers run),
 * queued waiting turns, and user-attention blocks so `working_only` mode never drops them.
 */
export function classifyCrashAgentActivity(
  agent: Agent,
  terminal?: HcTerminal,
  effectiveStatus?: AgentStatus,
): ClassifiedAgentActivity {
  const status = effectiveStatus ?? agent.status;
  const swarmWorking = typeof agent.swarmWorkersWorking === "number" && agent.swarmWorkersWorking > 0
    ? agent.swarmWorkersWorking
    : 0;
  const subWorking = typeof agent.subagentsWorking === "number" && agent.subagentsWorking > 0
    ? agent.subagentsWorking
    : 0;
  const activeSwarm = swarmWorking > 0 || subWorking > 0;
  const hasQueued = typeof agent.queued === "number" && agent.queued > 0;
  const needsUser =
    !agent.errored &&
    ((!agent.restoredQuiet && terminal?.status?.state === "attention") ||
      Boolean(agent.interaction) ||
      Boolean(agent.statusKind) ||
      status === "blocked");

  let activityState: CrashAgentActivityState;
  if (activeSwarm) {
    activityState = "swarm";
  } else if (status === "working") {
    activityState = "working";
  } else if (needsUser) {
    activityState = "needs_user";
  } else if (hasQueued) {
    activityState = "waiting";
  } else if (status === "done") {
    activityState = "done";
  } else {
    activityState = "idle";
  }

  const autoResumeEligible =
    activityState === "working" ||
    activityState === "swarm" ||
    activityState === "waiting" ||
    activityState === "needs_user";

  const label = cleanSnippet(agent.name ?? terminal?.labels?.name, MAX_LABEL_CHARS);
  const summarySource =
    (hasQueued ? agent.queuedText : undefined) ??
    agent.statusNote ??
    agent.preview ??
    agent.title;
  const lastTaskSummary = cleanSnippet(summarySource, MAX_TASK_SUMMARY_CHARS);

  return {
    activityState,
    activeSwarm,
    ...(swarmWorking > 0 ? { swarmWorkersWorking: swarmWorking } : {}),
    ...(subWorking > 0 ? { subagentsWorking: subWorking } : {}),
    autoResumeEligible,
    ...(label ? { label } : {}),
    ...(lastTaskSummary ? { lastTaskSummary } : {}),
  };
}

/** Frozen pre-reboot / pre-crash snapshot preserved across empty-terminal startups. */
export interface PendingCrashRecoverySnapshot<TEntry = Record<string, unknown>> {
  sourceBootId: string;
  sourceBootBucket: number;
  capturedAt: number;
  frozenAt: number;
  reason: "boot_changed_empty_terminals" | "unconsumed_prior_boot";
  entries: Record<string, TEntry>;
}

/** Durable per-`(bootId, agentId)` wake ledger record preventing duplicate resumes/continuations. */
export interface CrashWakeLedgerRecord {
  key: string;
  bootId: string;
  agentId: string;
  address: string;
  resumedAddress?: string;
  agentKey?: string;
  harness: string;
  label?: string;
  title?: string;
  lastTaskSummary?: string;
  cwd?: string;
  spaceId?: string;
  where?: string;
  sessionKey?: string;
  conversationId?: string;
  preCrashState: CrashAgentActivityState;
  lastStatus?: AgentStatus;
  activeSwarm?: boolean;
  swarmWorkersWorking?: number;
  subagentsWorking?: number;
  autoResumeEligible: boolean;
  outcome: CrashWakeOutcome;
  continued?: boolean;
  reason?: string;
  sourceBootId?: string;
  lastSeenAt: number;
  updatedAt: number;
  canResume?: boolean;
}

/** Canonical deterministic wake-ledger key scoped strictly to `(bootId, agentId)`. */
export function makeWakeLedgerKey(bootId: string, agentId: string): string {
  return `${bootId}::${agentId}`;
}

/** Returns true when writing an empty `entries` map would clobber an unconsumed crash snapshot. */
export function shouldBlockEmptySnapshotOverwrite(input: {
  entriesCount: number;
  allowExplicitEmpty?: boolean;
  hasPendingCrashRecovery: boolean;
  diskHasNonEmptyEntries: boolean;
}): boolean {
  if (input.entriesCount > 0 || input.allowExplicitEmpty) return false;
  return input.hasPendingCrashRecovery || input.diskHasNonEmptyEntries;
}

/** Prunes wake-ledger records to at most `MAX_WAKE_LEDGER_ENTRIES`, keeping newest entries first. */
export function pruneWakeLedger(
  records: Record<string, CrashWakeLedgerRecord>,
  maxEntries = MAX_WAKE_LEDGER_ENTRIES,
): Record<string, CrashWakeLedgerRecord> {
  const list = Object.values(records);
  if (list.length <= maxEntries) return { ...records };
  list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const out: Record<string, CrashWakeLedgerRecord> = {};
  for (const rec of list.slice(0, maxEntries)) {
    out[rec.key] = rec;
  }
  return out;
}

/** Checks whether `(bootId, agentId)` has already been woken (or restored) during `bootId`. */
export function hasWokenInBoot(
  ledger: Readonly<Record<string, CrashWakeLedgerRecord>>,
  bootId: string,
  agentId: string,
): boolean {
  const rec = ledger[makeWakeLedgerKey(bootId, agentId)];
  return Boolean(rec && (rec.outcome === "auto_resumed" || rec.outcome === "restored_idle"));
}

/** Checks whether an idempotent continuation prompt was already claimed/sent for `(bootId, agentId)`. */
export function hasContinuedInBoot(
  ledger: Readonly<Record<string, CrashWakeLedgerRecord>>,
  bootId: string,
  agentId: string,
): boolean {
  const rec = ledger[makeWakeLedgerKey(bootId, agentId)];
  return Boolean(rec?.continued);
}

/** Validated live-activity sidecar stored alongside `agent-restore.json` with twin `.running.bak` recovery. */
export interface WorkingSidecarPayload {
  version: 1;
  bootId?: string;
  updatedAt: number;
  working: Record<string, number>;
  recentWorking?: { capturedAt: number; working: Record<string, number> };
  activity?: Record<
    string,
    {
      activityState: CrashAgentActivityState;
      activeSwarm?: boolean;
      swarmWorkersWorking?: number;
      subagentsWorking?: number;
      autoResumeEligible?: boolean;
      lastTaskSummary?: string;
      updatedAt: number;
    }
  >;
}

const VALID_ACTIVITY_STATES = new Set<CrashAgentActivityState>(["working", "waiting", "swarm", "needs_user", "idle", "done"]);
const VALID_WAKE_OUTCOMES = new Set<CrashWakeOutcome>(["auto_resumed", "restored_idle", "failed", "pending"]);

function parseTimestampMap(obj: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const [addr, ts] of Object.entries(obj as Record<string, unknown>)) {
    if (addr && typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
      out[addr] = ts;
    }
  }
  return out;
}

/** Reads `.running` sidecar with seamless fallback to `.running.bak` if primary is missing/0-byte/corrupt. */
export function readWorkingSidecarWithBackup(sidecarPath: string): WorkingSidecarPayload | null {
  const parseOne = (filePath: string): WorkingSidecarPayload | null => {
    try {
      if (!existsSync(filePath)) return null;
      const text = readFileSync(filePath, "utf8");
      if (!text.trim()) return null;
      const raw = JSON.parse(text) as {
        bootId?: unknown;
        updatedAt?: unknown;
        working?: unknown;
        recentWorking?: { capturedAt?: unknown; working?: unknown };
        activity?: unknown;
      };
      if (!raw || typeof raw !== "object" || !raw.working || typeof raw.working !== "object" || Array.isArray(raw.working)) {
        return null;
      }
      const working = parseTimestampMap(raw.working);
      let recentWorking: { capturedAt: number; working: Record<string, number> } | undefined;
      if (
        raw.recentWorking &&
        typeof raw.recentWorking === "object" &&
        typeof raw.recentWorking.capturedAt === "number" &&
        Number.isFinite(raw.recentWorking.capturedAt)
      ) {
        const rw = parseTimestampMap(raw.recentWorking.working);
        if (Object.keys(rw).length > 0) {
          recentWorking = { capturedAt: raw.recentWorking.capturedAt, working: rw };
        }
      }
      let activity: WorkingSidecarPayload["activity"];
      if (raw.activity && typeof raw.activity === "object" && !Array.isArray(raw.activity)) {
        const parsedAct: NonNullable<WorkingSidecarPayload["activity"]> = {};
        for (const [addr, val] of Object.entries(raw.activity as Record<string, unknown>)) {
          if (!addr || !val || typeof val !== "object" || Array.isArray(val)) continue;
          const a = val as Record<string, unknown>;
          if (typeof a.activityState !== "string" || !VALID_ACTIVITY_STATES.has(a.activityState as CrashAgentActivityState)) continue;
          parsedAct[addr] = {
            activityState: a.activityState as CrashAgentActivityState,
            ...(a.activeSwarm === true ? { activeSwarm: true } : {}),
            ...(typeof a.swarmWorkersWorking === "number" && a.swarmWorkersWorking > 0 ? { swarmWorkersWorking: a.swarmWorkersWorking } : {}),
            ...(typeof a.subagentsWorking === "number" && a.subagentsWorking > 0 ? { subagentsWorking: a.subagentsWorking } : {}),
            ...(typeof a.autoResumeEligible === "boolean" ? { autoResumeEligible: a.autoResumeEligible } : {}),
            ...(typeof a.lastTaskSummary === "string" && a.lastTaskSummary.trim() ? { lastTaskSummary: a.lastTaskSummary.trim().slice(0, MAX_TASK_SUMMARY_CHARS) } : {}),
            updatedAt: typeof a.updatedAt === "number" && Number.isFinite(a.updatedAt) ? a.updatedAt : 0,
          };
        }
        if (Object.keys(parsedAct).length > 0) activity = parsedAct;
      }
      return {
        version: 1,
        ...(typeof raw.bootId === "string" && raw.bootId.trim() ? { bootId: raw.bootId.trim() } : {}),
        updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
        working,
        ...(recentWorking ? { recentWorking } : {}),
        ...(activity ? { activity } : {}),
      };
    } catch {
      return null;
    }
  };
  return readSnapshotWithBackupFallback(sidecarPath, `${sidecarPath}.bak`, parseOne).data;
}

/** Validates persisted wake-ledger records loaded from disk. */
export function normalizeWakeLedger(raw: unknown): Record<string, CrashWakeLedgerRecord> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, CrashWakeLedgerRecord> = {};
  for (const [k, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const r = val as Partial<CrashWakeLedgerRecord>;
    if (typeof r.bootId !== "string" || !r.bootId.trim()) continue;
    if (typeof r.agentId !== "string" || !r.agentId.trim()) continue;
    if (typeof r.address !== "string" || !r.address.trim()) continue;
    if (typeof r.harness !== "string" || !r.harness.trim()) continue;
    if (typeof r.outcome !== "string" || !VALID_WAKE_OUTCOMES.has(r.outcome as CrashWakeOutcome)) continue;
    const preCrashState: CrashAgentActivityState =
      typeof r.preCrashState === "string" && VALID_ACTIVITY_STATES.has(r.preCrashState as CrashAgentActivityState)
        ? (r.preCrashState as CrashAgentActivityState)
        : "idle";
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    const key = str(r.key) ?? makeWakeLedgerKey(r.bootId.trim(), r.agentId.trim());
    out[key] = {
      key, bootId: r.bootId.trim(), agentId: r.agentId.trim(), address: r.address.trim(), harness: r.harness.trim(),
      ...(str(r.resumedAddress) ? { resumedAddress: str(r.resumedAddress) } : {}),
      ...(str(r.agentKey) ? { agentKey: str(r.agentKey) } : {}),
      ...(str(r.label) ? { label: str(r.label) } : {}),
      ...(str(r.title) ? { title: str(r.title) } : {}),
      ...(str(r.lastTaskSummary) ? { lastTaskSummary: str(r.lastTaskSummary) } : {}),
      ...(str(r.cwd) ? { cwd: str(r.cwd) } : {}),
      ...(str(r.spaceId) ? { spaceId: str(r.spaceId) } : {}),
      ...(str(r.where) ? { where: str(r.where) } : {}),
      ...(str(r.sessionKey) ? { sessionKey: str(r.sessionKey) } : {}),
      ...(str(r.conversationId) ? { conversationId: str(r.conversationId) } : {}),
      preCrashState,
      ...(typeof r.lastStatus === "string" ? { lastStatus: r.lastStatus as AgentStatus } : {}),
      ...(r.activeSwarm === true ? { activeSwarm: true } : {}),
      ...(typeof r.swarmWorkersWorking === "number" && r.swarmWorkersWorking > 0 ? { swarmWorkersWorking: r.swarmWorkersWorking } : {}),
      ...(typeof r.subagentsWorking === "number" && r.subagentsWorking > 0 ? { subagentsWorking: r.subagentsWorking } : {}),
      autoResumeEligible: Boolean(r.autoResumeEligible), outcome: r.outcome as CrashWakeOutcome,
      ...(r.continued === true ? { continued: true } : {}),
      ...(str(r.reason) ? { reason: str(r.reason) } : {}),
      ...(str(r.sourceBootId) ? { sourceBootId: str(r.sourceBootId) } : {}),
      lastSeenAt: typeof r.lastSeenAt === "number" && Number.isFinite(r.lastSeenAt) ? r.lastSeenAt : 0,
      updatedAt: typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : 0,
      ...(typeof r.canResume === "boolean" ? { canResume: r.canResume } : {}),
    };
  }
  return pruneWakeLedger(out);
}

/** Validates a persisted `pendingCrashRecovery` block loaded from disk. */
export function normalizePendingCrashRecovery<TEntry>(
  raw: unknown,
  cleanEntries: (entries: unknown) => Record<string, TEntry>,
): PendingCrashRecoverySnapshot<TEntry> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Partial<PendingCrashRecoverySnapshot<TEntry>>;
  if (typeof r.sourceBootId !== "string" || !r.sourceBootId.trim()) return undefined;
  const entries = cleanEntries(r.entries);
  if (Object.keys(entries).length === 0) return undefined;
  return {
    sourceBootId: r.sourceBootId.trim(),
    sourceBootBucket: typeof r.sourceBootBucket === "number" && Number.isFinite(r.sourceBootBucket) ? r.sourceBootBucket : 0,
    capturedAt: typeof r.capturedAt === "number" && Number.isFinite(r.capturedAt) ? r.capturedAt : 0,
    frozenAt: typeof r.frozenAt === "number" && Number.isFinite(r.frozenAt) ? r.frozenAt : 0,
    reason: r.reason === "boot_changed_empty_terminals" ? "boot_changed_empty_terminals" : "unconsumed_prior_boot",
    entries,
  };
}

/** Canonical stable agent identifier used in the per-boot idempotent wake ledger. */
export function ledgerAgentIdentity(
  address: string,
  canonicalSessionId?: string,
  rootSessionKey?: string,
): string {
  return canonicalSessionId ?? rootSessionKey ?? `term:${address}`;
}

/** Returns true when an entry belongs in Phase-1 priority auto-resume (working / active swarm / waiting / needs_user). */
export function isAutoResumePriorityEntry(
  entry: {
    address: string;
    lastStatus?: AgentStatus;
    activityState?: CrashAgentActivityState;
    activeSwarm?: boolean;
    autoResumeEligible?: boolean;
    exitedToShellAt?: number;
  },
  bootWorkingAddrs: ReadonlySet<string>,
): boolean {
  if (entry.exitedToShellAt != null) return false;
  return (
    entry.lastStatus === "working" ||
    entry.activeSwarm === true ||
    entry.autoResumeEligible === true ||
    entry.activityState === "swarm" ||
    entry.activityState === "waiting" ||
    bootWorkingAddrs.has(entry.address)
  );
}

/** Removes wake-ledger records matching dismissed/closed terminals, sessions, or spaces. */
export function purgeWakeLedgerEntries(
  ledger: Record<string, CrashWakeLedgerRecord>,
  filter: { addresses?: ReadonlySet<string>; sessionKeys?: ReadonlySet<string>; spaceId?: string; spaceName?: string },
): boolean {
  let removed = false;
  for (const [k, rec] of Object.entries(ledger)) {
    const recSpaceName = rec.where ? rec.where.split(" / ")[0]?.trim() : undefined;
    const matchAddr = Boolean(filter.addresses && (filter.addresses.has(rec.address) || (rec.resumedAddress && filter.addresses.has(rec.resumedAddress))));
    const matchSess = Boolean(filter.sessionKeys && (filter.sessionKeys.has(rec.agentId) || (rec.sessionKey && filter.sessionKeys.has(rec.sessionKey))));
    const matchSpace = Boolean((filter.spaceId && rec.spaceId === filter.spaceId) || (filter.spaceName && recSpaceName === filter.spaceName));
    if (matchAddr || matchSess || matchSpace) {
      delete ledger[k];
      removed = true;
    }
  }
  return removed;
}

/** Checks whether the on-disk primary or `.bak` snapshot currently contains at least one entry. */
export function diskSnapshotHasEntries(primaryPath: string, backupPath: string): boolean {
  for (const p of [primaryPath, backupPath]) {
    try {
      if (!existsSync(p)) continue;
      const raw = JSON.parse(readFileSync(p, "utf8")) as {
        entries?: Record<string, unknown>;
        pendingCrashRecovery?: { entries?: Record<string, unknown> };
      };
      if (raw?.entries && typeof raw.entries === "object" && Object.keys(raw.entries).length > 0) return true;
      if (
        raw?.pendingCrashRecovery?.entries &&
        typeof raw.pendingCrashRecovery.entries === "object" &&
        Object.keys(raw.pendingCrashRecovery.entries).length > 0
      ) {
        return true;
      }
    } catch {
      // ignore unreadable file; try next path
    }
  }
  return false;
}

/** Builds the structured `CrashRecoverySummary` exposed by `restore.list` for Desktop/Mobile UI. */
export function buildCrashRecoverySummary(input: {
  bootId: string;
  previousBootId?: string;
  pendingRecovery: boolean;
  autoResumeAfterCrash: boolean;
  ledger: Readonly<Record<string, CrashWakeLedgerRecord>>;
  pendingEntries?: readonly CrashRecoveryEntrySummary[];
  updatedAt: number;
}): CrashRecoverySummary | undefined {
  const byId = new Map<string, CrashRecoveryEntrySummary>();

  for (const rec of Object.values(input.ledger)) {
    if (rec.bootId !== input.bootId) continue;
    const id = `term:${rec.address}`;
    byId.set(id, {
      id,
      address: rec.address,
      ...(rec.resumedAddress ? { resumedAddress: rec.resumedAddress } : {}),
      ...(rec.agentKey ? { agentKey: rec.agentKey } : {}),
      harness: rec.harness,
      ...(rec.label ? { label: rec.label } : {}),
      ...(rec.title ? { title: rec.title } : {}),
      ...(rec.lastTaskSummary ? { lastTaskSummary: rec.lastTaskSummary } : {}),
      ...(rec.cwd ? { cwd: rec.cwd } : {}),
      ...(rec.spaceId ? { spaceId: rec.spaceId } : {}),
      ...(rec.where ? { where: rec.where } : {}),
      ...(rec.sessionKey ? { sessionKey: rec.sessionKey } : {}),
      ...(rec.conversationId ? { conversationId: rec.conversationId } : {}),
      preCrashState: rec.preCrashState,
      ...(rec.lastStatus ? { lastStatus: rec.lastStatus } : {}),
      ...(rec.activeSwarm ? { activeSwarm: true } : {}),
      ...(rec.swarmWorkersWorking ? { swarmWorkersWorking: rec.swarmWorkersWorking } : {}),
      ...(rec.subagentsWorking ? { subagentsWorking: rec.subagentsWorking } : {}),
      autoResumeEligible: rec.autoResumeEligible,
      outcome: rec.outcome,
      ...(rec.continued ? { continued: true } : {}),
      ...(rec.reason ? { reason: rec.reason } : {}),
      ...(rec.sourceBootId ? { sourceBootId: rec.sourceBootId } : {}),
      targetBootId: rec.bootId,
      lastSeenAt: rec.lastSeenAt,
      updatedAt: rec.updatedAt,
      canResume: rec.canResume !== false,
    });
  }

  for (const pending of input.pendingEntries ?? []) {
    if (!byId.has(pending.id)) {
      byId.set(pending.id, pending);
    }
  }

  const entries = [...byId.values()].sort((a, b) => {
    const rank = (o: CrashWakeOutcome) =>
      o === "failed" ? 0 : o === "pending" ? 1 : o === "auto_resumed" ? 2 : 3;
    const rd = rank(a.outcome) - rank(b.outcome);
    if (rd !== 0) return rd;
    return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
  });

  if (entries.length === 0 && !input.pendingRecovery) return undefined;

  let autoResumedCount = 0;
  let restoredIdleCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  for (const e of entries) {
    if (e.outcome === "auto_resumed") autoResumedCount += 1;
    else if (e.outcome === "restored_idle") restoredIdleCount += 1;
    else if (e.outcome === "failed") failedCount += 1;
    else pendingCount += 1;
  }

  return {
    bootId: input.bootId,
    ...(input.previousBootId && input.previousBootId !== input.bootId
      ? { previousBootId: input.previousBootId }
      : {}),
    pendingRecovery: input.pendingRecovery,
    autoResumeAfterCrash: input.autoResumeAfterCrash,
    totalPreCrash: entries.length,
    autoResumedCount,
    restoredIdleCount,
    failedCount,
    pendingCount,
    updatedAt: input.updatedAt,
    entries,
  };
}
