import type {
  CrashAgentActivityState,
  CrashRecoveryEntrySummary,
  CrashRecoverySummary,
  CrashWakeOutcome,
} from "@herdr-pocket/protocol";
import { createStore } from "./store.ts";

export {
  AUTO_RESUME_BASE_DELAY_MS,
  AUTO_RESUME_MAX_DELAY_MS,
  AUTO_RESUME_MAX_RETRIES,
  AUTO_RESUME_PROMPT,
  computeAutoResumeDelayMs,
  detectAutoResumeCandidate,
  isNonErrorSystemEvent,
  isPermanentAgentErrorKind,
  isPermanentErrorText,
  isRecoverableTransientErrorText,
  isSwarmWaitOutputText,
  isSwarmWaitToolName,
  isTurnEndedInPermanentError,
  isTurnParkedInSwarmWait,
  type AutoResumeCandidate,
} from "@herdr-pocket/protocol";

const STORAGE_KEY = "herdr-pocket-auto-resume-v1";
const DEFAULT_ENABLED_STORAGE_KEY = "herdr-pocket-auto-resume-default-v1";
const WAKE_SLEEPING_STORAGE_KEY = "herdr-pocket-auto-wake-sleeping-v1";
const WORKFLOW_PLUGINS_STORAGE_KEY = "herdr-pocket-workflow-plugins-v1";

interface AutoResumePrefsState {
  /** Global default for temporary-error auto-resume across all agents (defaults to true). */
  defaultEnabled: boolean;
  /** Automatically wake sleeping/historical sessions when opened (defaults to true). */
  autoWakeSleepingOnOpen: boolean;
  /** Explicit per-agent overrides (`true` or `false`). */
  byAgent: Record<string, boolean>;
}

function loadInitialBoolean(key: string, fallback: boolean): boolean {
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (key === DEFAULT_ENABLED_STORAGE_KEY) {
      const wf = localStorage.getItem(WORKFLOW_PLUGINS_STORAGE_KEY);
      if (wf) {
        const parsed = JSON.parse(wf) as Record<string, unknown>;
        if (typeof parsed["auto-resume-guard"] === "boolean") {
          return parsed["auto-resume-guard"] as boolean;
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return fallback;
}

function loadInitialPrefs(): Record<string, boolean> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export const autoResumeStore = createStore<AutoResumePrefsState>({
  defaultEnabled: loadInitialBoolean(DEFAULT_ENABLED_STORAGE_KEY, true),
  autoWakeSleepingOnOpen: loadInitialBoolean(WAKE_SLEEPING_STORAGE_KEY, true),
  byAgent: loadInitialPrefs(),
});

export function isAgentAutoResumeEnabled(agentKey: string): boolean {
  const s = autoResumeStore.get();
  return s.byAgent[agentKey] !== undefined ? s.byAgent[agentKey]! : s.defaultEnabled;
}

export function setDefaultAutoResumeEnabled(enabled: boolean): void {
  autoResumeStore.set({ defaultEnabled: enabled });
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(DEFAULT_ENABLED_STORAGE_KEY, enabled ? "true" : "false");
    } catch {
      // ignore storage quota errors
    }
  }
}

export function setAutoWakeSleepingOnOpen(enabled: boolean): void {
  autoResumeStore.set({ autoWakeSleepingOnOpen: enabled });
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(WAKE_SLEEPING_STORAGE_KEY, enabled ? "true" : "false");
    } catch {
      // ignore storage quota errors
    }
  }
}

export function setAgentAutoResumeEnabled(agentKey: string, enabled: boolean): void {
  const s = autoResumeStore.get();
  const next = { ...s.byAgent };
  if (enabled === s.defaultEnabled) delete next[agentKey];
  else next[agentKey] = enabled;
  autoResumeStore.set({ byAgent: next });
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage quota errors
    }
  }
}

export interface CrashBadgeSpec {
  label: string;
  tone: "pink" | "lav" | "neutral";
}

/** Formats a persisted pre-crash agent activity state for Desktop/Mobile recovery cards. */
export function formatCrashActivityBadge(state?: CrashAgentActivityState): CrashBadgeSpec {
  if (state === "swarm") return { label: "协作群运行中", tone: "pink" };
  if (state === "working") return { label: "重启前运行中", tone: "pink" };
  if (state === "waiting") return { label: "重启前排队中", tone: "pink" };
  if (state === "needs_user") return { label: "重启前待确认", tone: "lav" };
  if (state === "done") return { label: "重启前已完成", tone: "neutral" };
  return { label: "重启前空闲", tone: "neutral" };
}

/** Formats a post-reboot wake outcome (`auto_resumed` / `restored_idle` / `failed` / `pending`). */
export function formatCrashWakeOutcomeBadge(outcome: CrashWakeOutcome, continued?: boolean): CrashBadgeSpec {
  if (outcome === "auto_resumed") return { label: continued ? "已自动续跑" : "已自动唤醒", tone: "pink" };
  if (outcome === "restored_idle") return { label: "已恢复待命", tone: "lav" };
  if (outcome === "failed") return { label: "续跑失败", tone: "pink" };
  return { label: "待补唤", tone: "neutral" };
}

export interface AggregatedCrashRecoveryEntry extends CrashRecoveryEntrySummary {
  hostId: string;
  hostName: string;
}

export interface AggregatedCrashRecoverySummary {
  totalPreCrash: number;
  autoResumedCount: number;
  restoredIdleCount: number;
  failedCount: number;
  pendingCount: number;
  pendingRecovery: boolean;
  entries: AggregatedCrashRecoveryEntry[];
}

/** Aggregates host-reported post-crash wake ledgers across currently online hosts. */
export function aggregateCrashRecoverySummaries(
  byHost: Readonly<Record<string, { crashRecovery?: CrashRecoverySummary }>>,
  hostNames?: ReadonlyMap<string, string>,
  onlineHostIds?: ReadonlySet<string>,
): AggregatedCrashRecoverySummary {
  let autoResumedCount = 0;
  let restoredIdleCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  let pendingRecovery = false;
  const entries: AggregatedCrashRecoveryEntry[] = [];

  for (const [hostId, snap] of Object.entries(byHost)) {
    if (onlineHostIds && !onlineHostIds.has(hostId)) continue;
    const cr = snap?.crashRecovery;
    if (!cr) continue;
    if (cr.pendingRecovery) pendingRecovery = true;
    const hostName = hostNames?.get(hostId) || hostId;
    for (const entry of cr.entries ?? []) {
      entries.push({ ...entry, hostId, hostName });
      if (entry.outcome === "auto_resumed") autoResumedCount += 1;
      else if (entry.outcome === "restored_idle") restoredIdleCount += 1;
      else if (entry.outcome === "failed") failedCount += 1;
      else pendingCount += 1;
    }
  }

  entries.sort((a, b) => {
    const rank = (o: CrashWakeOutcome) => (o === "failed" ? 0 : o === "pending" ? 1 : o === "auto_resumed" ? 2 : 3);
    const rd = rank(a.outcome) - rank(b.outcome);
    if (rd !== 0) return rd;
    return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
  });

  return {
    totalPreCrash: entries.length,
    autoResumedCount,
    restoredIdleCount,
    failedCount,
    pendingCount,
    pendingRecovery,
    entries,
  };
}

