import type { AgentStatus } from "./agentIdentity.ts";

/**
 * Normalized pre-crash activity state persisted in real time so sudden power cuts
 * or OS reboots never collapse active swarm coordinators, queued turns, or
 * user-approval waits into plain `"idle"`.
 */
export type CrashAgentActivityState =
  | "working"
  | "waiting"
  | "swarm"
  | "needs_user"
  | "idle"
  | "done";

/** Authoritative outcome recorded per `(bootId, agentId)` in the post-crash wake ledger. */
export type CrashWakeOutcome =
  | "auto_resumed"
  | "restored_idle"
  | "failed"
  | "pending";

/** Per-agent crash snapshot + post-boot auto-wake report surfaced to Desktop/Mobile recovery UI. */
export interface CrashRecoveryEntrySummary {
  /** Stable recovery identifier (`term:<address>` or `uniflo:<sessionKey>`). */
  id: string;
  /** Original terminal address recorded before crash/reboot. */
  address: string;
  /** Active terminal address after respawn, if different from `address`. */
  resumedAddress?: string;
  /** Live agent key (`<deviceId>/hc:<addr>`) once running, enabling 1-click jump. */
  agentKey?: string;
  harness: string;
  /** User-assigned terminal/agent label when set. */
  label?: string;
  title?: string;
  /** Sanitized one-line summary of the task running or queued before crash/reboot. */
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
  /** True when the entry qualified for automatic wake + continuation after crash/reboot. */
  autoResumeEligible: boolean;
  outcome: CrashWakeOutcome;
  /** True when an idempotent post-crash continuation prompt was dispatched for this boot. */
  continued?: boolean;
  /** Concise machine/human diagnostic code or failure reason. */
  reason?: string;
  sourceBootId?: string;
  targetBootId?: string;
  lastSeenAt: number;
  updatedAt: number;
  canResume: boolean;
}

/** Host-level post-reboot / post-crash recovery summary exposed in `restore.list`. */
export interface CrashRecoverySummary {
  bootId?: string;
  previousBootId?: string;
  /** True while a prior-boot snapshot is frozen awaiting initialized terminals. */
  pendingRecovery: boolean;
  /** Effective host policy for automatic wake + continuation after crash/reboot. */
  autoResumeAfterCrash: boolean;
  totalPreCrash: number;
  autoResumedCount: number;
  restoredIdleCount: number;
  failedCount: number;
  pendingCount: number;
  updatedAt: number;
  entries: CrashRecoveryEntrySummary[];
}
