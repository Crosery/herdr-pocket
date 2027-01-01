import type { Agent, AgentStatus, SessionInfo } from "@herdr-pocket/protocol";
import type { HcTerminal } from "./hcContract.ts";
import type { RestartEchoGuard } from "./pasteEnterGuard.ts";

export interface TailEvent {
  kind: string;
  ts?: number;
  text?: string;
  session?: string;
  subtype?: string;
  reason?: string;
  partial?: boolean;
  synthetic?: boolean;
}

interface DeliveryGuard {
  restartEcho?: RestartEchoGuard;
  checkInspected: (current: HcTerminal) => void;
  target: HcTerminal;
  checkTarget: () => void;
  verifyForeground: () => Promise<void>;
}

export interface RestartContinueOptions {
  autoContinueEnabled?: () => boolean;
  sendContinuePrompt?: (address: string, text: string, harness: string, guard: DeliveryGuard) => Promise<void>;
  readSessionTailEvents?: (sessionKey: string, limit: number) => Promise<readonly TailEvent[]>;
  /** Shorter deadlines and a virtual clock for recovery simulations. */
  continueReadyTimeoutMs?: number;
  continueConfirmTimeoutMs?: number;
  crashCutTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export type AutoResumeMode = "working_first" | "working_only";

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
