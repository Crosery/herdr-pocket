/**
 * Wire contracts, pure ranking & health-protection invariants, and named
 * constants for fast account switching, quota-exhaustion recovery, automatic
 * failover policy, and terminal-free managed CLI login.
 */

import {
  type AccountSwitchErrorCode, type ManagedAccountProvider, type RegisteredAccountView,
  normalizeManagedAccountProvider, shouldSkipStandbyQuotaProbe,
} from "./accountRegistry.ts";
import type { AccountSwitchReceiptFields, AccountSwitchScope } from "./accountPoolSync.ts";
import type { CompactActionCard } from "./actionCardCompact.ts";
import { canonicalUnifloHarnessId } from "./harnessRegistry.ts";
import { isQuotaOrRateLimitErrorText } from "./agentErrorCategory.ts";
import type { Agent } from "./agentIdentity.ts";
import type { AgentQuotaBar } from "./usageContracts.ts";

// Named protocol & recovery constants (zero magic numbers).
export const AUTO_SWITCH_MIN_REMAIN_PCT = 15;
export const AUTO_SWITCH_COOLDOWN_MS = 120_000;
export const AUTO_SWITCH_MIN_COOLDOWN_MS = 30_000;
export const AUTO_SWITCH_MAX_COOLDOWN_MS = 3_600_000;
export const QUOTA_RECOVERY_MAX_CONCURRENCY = 2;
export const QUOTA_POPUP_ESC_STEP_MS = 120;
export const QUOTA_POPUP_ESC_MAX_MS = 1_500;
export const QUOTA_EXIT_REAP_BUDGET_MS = 6_000;
export const QUOTA_EXIT_CTRL_C_INTERVAL_MS = 250;
export const QUOTA_RECOVERY_CONTINUE_TEXT = "继续";
export const ACCOUNT_LOGIN_SESSION_TTL_MS = 10 * 60_000;

const LONG_QUOTA_WINDOW_MIN_MINUTES = 1_440;
const LONG_QUOTA_WINDOW_LABEL_RE = /(?:7d|week|weekly|周|月|month)/i;

export type AccountRecoveryErrorCode =
  | AccountSwitchErrorCode
  | "no_available_account" | "cooldown_active" | "login_failed" | "login_timeout";

export type QuotaRecoveryScope = AccountSwitchScope | "all_stale_provider";

export interface QuotaRecoveredAgentItem {
  agentKey: string; localId: string; harness: string; title?: string; sessionKey?: string;
  oldPid?: number; newPid?: number; reason: string; continued?: boolean;
  crossAccountRefused?: boolean; handoffSuggested?: boolean; error?: string;
}

export interface QuotaRecoveryReport {
  provider: ManagedAccountProvider; scope: QuotaRecoveryScope;
  resumed: QuotaRecoveredAgentItem[]; continued: QuotaRecoveredAgentItem[];
  skippedHealthy: QuotaRecoveredAgentItem[]; failed: QuotaRecoveredAgentItem[];
  summaryText: string; durationMs: number;
}

export interface AccountsSwitchAndRecoverParams {
  provider: ManagedAccountProvider; accountId?: string; recoverStuck?: boolean;
  scope?: QuotaRecoveryScope; agentKeys?: string[]; autoContinue?: boolean;
  continueText?: string; trigger?: "manual" | "assistant" | "auto";
}
export interface AccountsSwitchAndRecoverResult extends AccountSwitchReceiptFields {
  ok: boolean; provider: ManagedAccountProvider;
  previousAccountId?: string; previousAccountLabel?: string;
  activeAccountId?: string; activeAccountLabel?: string; activeRemainPct?: number;
  switched: boolean; rolledBack: boolean;
  error?: string; errorCode?: AccountRecoveryErrorCode; earliestResetAt?: number;
  recovery?: QuotaRecoveryReport; accounts?: RegisteredAccountView[];
  actionCard?: CompactActionCard; summaryText: string;
}
export interface AccountsRecoverStuckParams {
  provider?: ManagedAccountProvider; scope?: QuotaRecoveryScope;
  agentKeys?: string[]; autoContinue?: boolean; continueText?: string; lastSwitchAt?: number;
}
export interface AccountsRecoverStuckResult {
  ok: boolean; provider?: ManagedAccountProvider; scope: QuotaRecoveryScope;
  resumed: QuotaRecoveredAgentItem[]; continued: QuotaRecoveredAgentItem[];
  skippedHealthy: QuotaRecoveredAgentItem[]; failed: QuotaRecoveredAgentItem[];
  summaryText: string; durationMs: number; error?: string; errorCode?: AccountRecoveryErrorCode;
}
export interface AutoAccountSwitchPolicy {
  enabled: boolean; minRemainPct: number; cooldownMs: number; autoContinue: boolean;
  providers?: Partial<Record<ManagedAccountProvider, boolean>>;
  pausedAccountIds?: Partial<Record<ManagedAccountProvider, string[]>>; updatedAt: number;
}
export interface AccountsPolicyGetResult {
  policy: AutoAccountSwitchPolicy;
  cooldownUntilByProvider?: Partial<Record<ManagedAccountProvider, number>>;
}
export interface AccountsPolicySetParams {
  enabled?: boolean; minRemainPct?: number; cooldownMs?: number; autoContinue?: boolean;
  providers?: Partial<Record<ManagedAccountProvider, boolean>>;
  pausedAccountIds?: Partial<Record<ManagedAccountProvider, string[]>>;
}

export type AccountLoginStatus = "starting" | "awaiting_user" | "completed" | "failed" | "expired" | "cancelled";
export interface AccountsLoginStartParams { provider: ManagedAccountProvider; label?: string; }
export interface AccountsLoginPollParams { sessionId: string; cancel?: boolean; }
export interface AccountsLoginSessionView {
  sessionId: string; provider: ManagedAccountProvider; status: AccountLoginStatus;
  authUrl?: string; userCode?: string; instruction?: string;
  capturedAccount?: RegisteredAccountView; accounts?: RegisteredAccountView[];
  error?: string; errorCode?: AccountRecoveryErrorCode;
  startedAt: number; expiresAt: number; updatedAt: number;
}

export interface AccountsSwitchAndRecoverRpc { params: AccountsSwitchAndRecoverParams; result: AccountsSwitchAndRecoverResult; }
export interface AccountsRecoverStuckRpc { params: AccountsRecoverStuckParams; result: AccountsRecoverStuckResult; }
export interface AccountsPolicyGetRpc { params: Record<string, never>; result: AccountsPolicyGetResult; }
export interface AccountsPolicySetRpc { params: AccountsPolicySetParams; result: AccountsPolicyGetResult; }
export interface AccountsLoginStartRpc { params: AccountsLoginStartParams; result: AccountsLoginSessionView; }
export interface AccountsLoginPollRpc { params: AccountsLoginPollParams; result: AccountsLoginSessionView; }

export function createDefaultAutoAccountSwitchPolicy(nowMs = 0): AutoAccountSwitchPolicy {
  return { enabled: false, minRemainPct: AUTO_SWITCH_MIN_REMAIN_PCT, cooldownMs: AUTO_SWITCH_COOLDOWN_MS, autoContinue: true, updatedAt: nowMs };
}
export function normalizeAutoAccountSwitchPolicy(
  raw: Partial<AutoAccountSwitchPolicy> | undefined | null, fallbackNowMs = 0,
): AutoAccountSwitchPolicy {
  const base = createDefaultAutoAccountSwitchPolicy(fallbackNowMs);
  if (!raw || typeof raw !== "object") return base;
  const minRemainPct = typeof raw.minRemainPct === "number" && Number.isFinite(raw.minRemainPct) ? Math.max(1, Math.min(99, Math.round(raw.minRemainPct))) : base.minRemainPct;
  const cooldownMs = typeof raw.cooldownMs === "number" && Number.isFinite(raw.cooldownMs) ? Math.max(AUTO_SWITCH_MIN_COOLDOWN_MS, Math.min(AUTO_SWITCH_MAX_COOLDOWN_MS, Math.round(raw.cooldownMs))) : base.cooldownMs;
  const providers: Partial<Record<ManagedAccountProvider, boolean>> = {};
  if (raw.providers && typeof raw.providers === "object") {
    for (const k of ["claude", "codex", "google"] as const) if (typeof raw.providers[k] === "boolean") providers[k] = raw.providers[k];
  }
  const pausedAccountIds: Partial<Record<ManagedAccountProvider, string[]>> = {};
  if (raw.pausedAccountIds && typeof raw.pausedAccountIds === "object") {
    for (const k of ["claude", "codex", "google"] as const) {
      const list = raw.pausedAccountIds[k];
      if (!Array.isArray(list)) continue;
      const clean = [...new Set(list.filter((id): id is string => typeof id === "string").map((id) => id.trim()).filter(Boolean))].slice(0, 64);
      if (clean.length > 0) pausedAccountIds[k] = clean;
    }
  }
  return {
    enabled: raw.enabled === true, minRemainPct, cooldownMs, autoContinue: raw.autoContinue !== false,
    ...(Object.keys(providers).length > 0 ? { providers } : {}),
    ...(Object.keys(pausedAccountIds).length > 0 ? { pausedAccountIds } : {}),
    updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0 ? raw.updatedAt : fallbackNowMs,
  };
}
export function getPausedAccountIds(policy: AutoAccountSwitchPolicy, provider: ManagedAccountProvider): string[] {
  return policy.pausedAccountIds?.[provider]?.slice() ?? [];
}
export function isAutoSwitchEnabledForProvider(policy: AutoAccountSwitchPolicy, provider: ManagedAccountProvider): boolean {
  if (!policy.enabled) return false;
  const override = policy.providers?.[provider];
  return override === undefined ? true : override;
}
export function managedProviderForHarness(harness: string | undefined | null): ManagedAccountProvider | null {
  if (!harness || typeof harness !== "string") return null;
  return normalizeManagedAccountProvider(canonicalUnifloHarnessId(harness) ?? harness.trim().toLowerCase());
}

export interface AccountRecoveryCandidate extends RegisteredAccountView {
  retryAfterUntilMs?: number; slotAvailable?: boolean; resetElapsed?: boolean;
}
export interface PickBestAccountOptions {
  provider: ManagedAccountProvider; hostId?: string; nowMs?: number; minRemainPct?: number;
  excludeAccountIds?: readonly string[]; pausedAccountIds?: readonly string[]; isAutoSwitch?: boolean; allowProbeCandidates?: boolean;
}
export type BestAccountPickResult =
  | {
      ok: true; candidate: AccountRecoveryCandidate;
      reason: "highest_known_quota" | "reset_elapsed_needs_probe" | "unprobed_needs_probe";
      effectiveRemainPct?: number; longWindowRemainPct?: number; needsProbe: boolean; nextResetAt?: number;
    }
  | { ok: false; errorCode: "no_available_account"; reason: string; earliestResetAt?: number; skippedCount: number };

const isLongWindow = (bar: AgentQuotaBar): boolean =>
  (typeof bar.windowMinutes === "number" && bar.windowMinutes >= LONG_QUOTA_WINDOW_MIN_MINUTES) || LONG_QUOTA_WINDOW_LABEL_RE.test(bar.label);

const barRemainPct = (bar: AgentQuotaBar): number =>
  Math.round((100 - (Number.isFinite(bar.usedPct) ? Math.max(0, Math.min(100, bar.usedPct)) : 0)) * 10) / 10;

function evaluateCandidateMetrics(account: AccountRecoveryCandidate, nowMs: number) {
  const primaryBars = (account.quotaBars ?? account.primaryQuotaWindows ?? []).filter((b) => b.focusTier !== "secondary");
  let minRemain: number | undefined;
  let longRemain: number | undefined;
  let earliestFutureReset: number | undefined;
  let hasBlockingExhausted = false;
  let hasElapsedExhausted = false;
  for (const bar of primaryBars) {
    const remain = barRemainPct(bar);
    const hasReset = typeof bar.resetAt === "number" && Number.isFinite(bar.resetAt);
    if (hasReset && bar.resetAt! > nowMs) {
      earliestFutureReset = earliestFutureReset === undefined ? bar.resetAt! : Math.min(earliestFutureReset, bar.resetAt!);
    }
    if (remain <= 0) {
      if (hasReset && bar.resetAt! <= nowMs) { hasElapsedExhausted = true; continue; }
      hasBlockingExhausted = true;
    }
    minRemain = minRemain === undefined ? remain : Math.min(minRemain, remain);
    if (isLongWindow(bar)) longRemain = longRemain === undefined ? remain : Math.min(longRemain, remain);
  }
  const primaryReset = account.primaryResetAt ?? account.resetAt;
  if (typeof primaryReset === "number" && Number.isFinite(primaryReset) && primaryReset > nowMs) {
    earliestFutureReset = earliestFutureReset === undefined ? primaryReset : Math.min(earliestFutureReset, primaryReset);
  }
  const scalarRemain = typeof account.primaryRemainPct === "number" && Number.isFinite(account.primaryRemainPct)
    ? Math.max(0, Math.min(100, account.primaryRemainPct)) : undefined;
  const scalarPast = typeof primaryReset === "number" && Number.isFinite(primaryReset) && primaryReset <= nowMs;
  const resetElapsed = !hasBlockingExhausted && (
    account.resetElapsed === true || hasElapsedExhausted ||
    ((account.status === "exhausted" || account.status === "cooldown" || scalarRemain === 0) && scalarPast)
  );
  const effectiveRemainPct = hasBlockingExhausted
    ? 0
    : resetElapsed && (scalarRemain === undefined || scalarRemain === 0)
      ? undefined
      : scalarRemain !== undefined && minRemain !== undefined
        ? Math.min(scalarRemain, minRemain)
        : (minRemain ?? scalarRemain);
  return { effectiveRemainPct, longWindowRemainPct: longRemain, resetElapsed, nextResetAt: earliestFutureReset };
}

/**
 * Pure deterministic selector choosing the best switchable standby account.
 * Skips 0%/cooling, 429 retry-after, 401/expired, signed-out, and unswitchable slots.
 * Never blindly switches when the pool is exhausted (`no_available_account` + earliest reset).
 */
export function pickBestSwitchableAccount(
  accounts: readonly AccountRecoveryCandidate[], opts: PickBestAccountOptions,
): BestAccountPickResult {
  const nowMs = opts.nowMs ?? Date.now();
  const minRemainPct = Math.max(0, opts.minRemainPct ?? 0);
  const allowProbe = opts.allowProbeCandidates !== false;
  const excluded = new Set<string>([
    ...(opts.excludeAccountIds ?? []),
    ...(opts.isAutoSwitch && opts.pausedAccountIds ? opts.pausedAccountIds : []),
  ]);
  const known: Array<{ candidate: AccountRecoveryCandidate; effectiveRemainPct: number; longWindowRemainPct: number; probedAt: number; nextResetAt?: number }> = [];
  const elapsed: Array<{ candidate: AccountRecoveryCandidate; resetAt: number; seenAt: number; nextResetAt?: number }> = [];
  const unprobed: Array<{ candidate: AccountRecoveryCandidate; seenAt: number; nextResetAt?: number }> = [];
  let earliestResetAt: number | undefined;
  let skippedCount = 0;

  for (const acc of accounts) {
    if (acc.provider !== opts.provider) continue;
    if (opts.hostId && acc.hostId && acc.hostId !== opts.hostId) continue;
    const m = evaluateCandidateMetrics(acc, nowMs);
    if (m.nextResetAt !== undefined) earliestResetAt = earliestResetAt === undefined ? m.nextResetAt : Math.min(earliestResetAt, m.nextResetAt);
    if (acc.isActive) continue;
    const probeGate = shouldSkipStandbyQuotaProbe(acc, nowMs, { retryAfterUntilMs: acc.retryAfterUntilMs });
    if (!acc.switchable || acc.slotAvailable === false || excluded.has(acc.id) ||
        acc.status === "expired" || acc.status === "signed_out" ||
        (typeof acc.retryAfterUntilMs === "number" && nowMs < acc.retryAfterUntilMs) ||
        (probeGate.skip && !m.resetElapsed)) {
      skippedCount += 1;
      continue;
    }
    if (m.effectiveRemainPct !== undefined) {
      if (m.effectiveRemainPct <= 0 || m.effectiveRemainPct < minRemainPct) { skippedCount += 1; continue; }
      known.push({ candidate: acc, effectiveRemainPct: m.effectiveRemainPct, longWindowRemainPct: m.longWindowRemainPct ?? m.effectiveRemainPct, probedAt: acc.lastProbedAt ?? acc.lastSeenAt ?? 0, nextResetAt: m.nextResetAt });
    } else if (allowProbe && m.resetElapsed) {
      elapsed.push({ candidate: acc, resetAt: acc.primaryResetAt ?? acc.resetAt ?? 0, seenAt: acc.lastSeenAt ?? 0, nextResetAt: m.nextResetAt });
    } else if (allowProbe && (acc.status === "unprobed" || acc.status === "ok")) {
      unprobed.push({ candidate: acc, seenAt: acc.lastSeenAt ?? 0, nextResetAt: m.nextResetAt });
    } else {
      skippedCount += 1;
    }
  }
  if (known.length > 0) {
    known.sort((a, b) => b.effectiveRemainPct - a.effectiveRemainPct || b.longWindowRemainPct - a.longWindowRemainPct || b.probedAt - a.probedAt || a.candidate.id.localeCompare(b.candidate.id));
    const top = known[0]!;
    return { ok: true, candidate: top.candidate, reason: "highest_known_quota", effectiveRemainPct: top.effectiveRemainPct, longWindowRemainPct: top.longWindowRemainPct, needsProbe: false, ...(top.nextResetAt !== undefined ? { nextResetAt: top.nextResetAt } : {}) };
  }
  if (elapsed.length > 0) {
    elapsed.sort((a, b) => a.resetAt - b.resetAt || b.seenAt - a.seenAt || a.candidate.id.localeCompare(b.candidate.id));
    const top = elapsed[0]!;
    return { ok: true, candidate: top.candidate, reason: "reset_elapsed_needs_probe", needsProbe: true, ...(top.nextResetAt !== undefined ? { nextResetAt: top.nextResetAt } : {}) };
  }
  if (unprobed.length > 0) {
    unprobed.sort((a, b) => b.seenAt - a.seenAt || a.candidate.id.localeCompare(b.candidate.id));
    const top = unprobed[0]!;
    return { ok: true, candidate: top.candidate, reason: "unprobed_needs_probe", needsProbe: true, ...(top.nextResetAt !== undefined ? { nextResetAt: top.nextResetAt } : {}) };
  }
  return { ok: false, errorCode: "no_available_account", reason: "当前没有可用的高额备用账号", ...(earliestResetAt !== undefined ? { earliestResetAt } : {}), skippedCount };
}

export type QuotaRecoverySkipReason =
  | "provider_mismatch" | "not_targeted" | "shell_or_dormant" | "no_session_key"
  | "healthy_working" | "active_subagents_or_swarm" | "already_on_new_account" | "not_quota_stuck";
export type QuotaRecoveryEligibility =
  | { eligible: true; reason: "inline_quota_error" | "agent_quota_errored" | "terminal_quota_popup" | "stale_provider_session" }
  | { eligible: false; skipReason: QuotaRecoverySkipReason };
export interface QuotaRecoveryEligibilityInput {
  agent: Pick<Agent, "key" | "localId" | "harness" | "status" | "errored" | "statusNote" | "isShell" | "exitedToShell" | "dormant" | "sessionKey" | "subagentsWorking">;
  provider?: ManagedAccountProvider; scope: QuotaRecoveryScope;
  hasInlineQuotaError?: boolean; hasTerminalQuotaPopup?: boolean; hasActiveSwarmOrSubagents?: boolean;
  programStartedAt?: number; lastSwitchAt?: number; targetAgentKeys?: ReadonlySet<string> | readonly string[];
}

/** Pure health-protection gate: never kills active swarm/subagents, sessions on new account, or healthy working sessions. */
export function classifyQuotaRecoveryEligibility(input: QuotaRecoveryEligibilityInput): QuotaRecoveryEligibility {
  const { agent, scope } = input;
  const agentProvider = managedProviderForHarness(agent.harness);
  if ((input.provider && agentProvider !== input.provider) || (!input.provider && !agentProvider)) {
    return { eligible: false, skipReason: "provider_mismatch" };
  }
  if (input.targetAgentKeys) {
    const targets = input.targetAgentKeys instanceof Set ? input.targetAgentKeys : new Set(input.targetAgentKeys);
    if (targets.size > 0 && !targets.has(agent.key) && !targets.has(agent.localId)) return { eligible: false, skipReason: "not_targeted" };
  }
  if (agent.isShell || agent.exitedToShell || agent.dormant) return { eligible: false, skipReason: "shell_or_dormant" };
  if (typeof input.programStartedAt === "number" && Number.isFinite(input.programStartedAt) &&
      typeof input.lastSwitchAt === "number" && Number.isFinite(input.lastSwitchAt) &&
      input.programStartedAt >= input.lastSwitchAt) {
    return { eligible: false, skipReason: "already_on_new_account" };
  }
  if (input.hasActiveSwarmOrSubagents || (agent.subagentsWorking ?? 0) > 0) {
    return { eligible: false, skipReason: "active_subagents_or_swarm" };
  }
  const hasAgentQuotaError = Boolean(agent.errored && isQuotaOrRateLimitErrorText(agent.statusNote));
  const explicitlyStuck = Boolean(input.hasInlineQuotaError || input.hasTerminalQuotaPopup || hasAgentQuotaError);
  if (agent.status === "working" && !explicitlyStuck) return { eligible: false, skipReason: "healthy_working" };
  if (!agent.sessionKey?.trim()) return { eligible: false, skipReason: "no_session_key" };
  if (input.hasInlineQuotaError) return { eligible: true, reason: "inline_quota_error" };
  if (input.hasTerminalQuotaPopup) return { eligible: true, reason: "terminal_quota_popup" };
  if (hasAgentQuotaError) return { eligible: true, reason: "agent_quota_errored" };
  if (scope === "all_stale_provider") return { eligible: true, reason: "stale_provider_session" };
  return { eligible: false, skipReason: "not_quota_stuck" };
}
