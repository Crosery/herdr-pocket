/**
 * Desktop/HarmonyOS account recovery, fast-switch, auto-switch policy, and
 * zero-terminal managed login client aligned with hostd `accounts.*` RPCs.
 */

import { useSyncExternalStore } from "react";
import {
  classifyAgentErrorCategory,
  normalizeManagedAccountProvider,
  type AccountSwitchErrorCode,
  type AccountSwitchManualActionItem,
  type AccountSwitchReceiptFields,
  type AccountSwitchScope,
  type Agent,
  type ManagedAccountProvider,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { ACCOUNTS_RPC_TIMEOUT_MS, fetchHostAccounts } from "./accountRegistryStore";
import { fetchHostQuotas, type HostQuotaTarget } from "./hostQuotasStore";
import { rpcCall } from "./relay";

/** Default minimum remaining quota (%) required before auto-switching to a standby account. */
export const AUTO_SWITCH_MIN_REMAIN_PCT = 15;
/** Default cooldown window (ms) preventing provider auto-switch ping-pong loops. */
export const AUTO_SWITCH_COOLDOWN_MS = 120_000;
/** Default continue prompt sent after in-place resume of a quota-stuck session. */
export const QUOTA_RECOVERY_CONTINUE_TEXT = "继续";
/** Timeout (ms) for switch + multi-session recovery RPCs. */
export const ACCOUNT_RECOVERY_RPC_TIMEOUT_MS = 45_000;
/** Polling cadence (ms) for zero-terminal managed OAuth/device-code login sessions. */
export const ACCOUNT_LOGIN_POLL_INTERVAL_MS = 2_000;
/** Anti-flash delay (ms) before fading in switch button spinner so fast local switches never flicker. */
export const ACCOUNT_SWITCH_SPINNER_DELAY_MS = 200;

export interface AccountsRenameParams {
  provider: ManagedAccountProvider;
  accountId: string;
  label: string;
}

export interface AccountsRenameResult {
  ok: boolean;
  account?: RegisteredAccountView;
  accounts?: RegisteredAccountView[];
  error?: string;
}

export type AccountRowVisualState = "active" | "expired" | "cooldown" | "standby";

/**
 * Orthogonal live health classification for a registered account slot.
 * Strictly decoupled from active role (`isActive`) so an exhausted 0% active account
 * NEVER classifies as healthy or renders a false green indicator.
 */
export type AccountHealthState =
  | "healthy"
  | "low"
  | "exhausted"
  | "cooldown"
  | "expired"
  | "signed_out"
  | "unknown";

/** Default remaining percentage threshold below/at which a live account is classified as `low`. */
export const DEFAULT_ACCOUNT_LOW_HEALTH_PCT = 20;

export type QuotaRecoveryScope = "quota_stuck_only" | "all_stale_provider";
export type UnifiedAccountSwitchScope = QuotaRecoveryScope | AccountSwitchScope;
export type AccountRecoveryErrorCode =
  | AccountSwitchErrorCode | "no_available_account" | "cooldown_active" | "login_failed" | "login_timeout";

export interface QuotaRecoveredAgentItem {
  agentKey: string; localId: string; harness: string; title?: string; sessionKey?: string;
  oldPid?: number; newPid?: number; reason: string; continued?: boolean;
  crossAccountRefused?: boolean; handoffSuggested?: boolean; error?: string;
}

export interface QuotaRecoveryReport {
  provider: ManagedAccountProvider; scope: UnifiedAccountSwitchScope;
  resumed: QuotaRecoveredAgentItem[]; continued: QuotaRecoveredAgentItem[];
  skippedHealthy: QuotaRecoveredAgentItem[]; failed: QuotaRecoveredAgentItem[];
  summaryText: string; durationMs: number;
}

export interface AccountsSwitchAndRecoverParams {
  provider: ManagedAccountProvider; accountId?: string; recoverStuck?: boolean;
  scope?: UnifiedAccountSwitchScope; agentKeys?: string[]; autoContinue?: boolean;
  continueText?: string; trigger?: "manual" | "assistant" | "auto";
}

export interface AccountsSwitchAndRecoverResult extends AccountSwitchReceiptFields {
  ok: boolean; provider: ManagedAccountProvider;
  previousAccountId?: string; previousAccountLabel?: string;
  activeAccountId?: string; activeAccountLabel?: string; activeRemainPct?: number;
  switched: boolean; rolledBack: boolean; error?: string; errorCode?: AccountRecoveryErrorCode;
  earliestResetAt?: number; recovery?: QuotaRecoveryReport; accounts?: RegisteredAccountView[];
  summaryText: string;
}

export interface AccountsRecoverStuckParams {
  provider?: ManagedAccountProvider; scope?: UnifiedAccountSwitchScope; agentKeys?: string[];
  autoContinue?: boolean; continueText?: string; lastSwitchAt?: number;
}

export interface AccountsRecoverStuckResult {
  ok: boolean; provider?: ManagedAccountProvider; scope: UnifiedAccountSwitchScope;
  resumed: QuotaRecoveredAgentItem[]; continued: QuotaRecoveredAgentItem[];
  skippedHealthy: QuotaRecoveredAgentItem[]; failed: QuotaRecoveredAgentItem[];
  summaryText: string; durationMs: number; error?: string; errorCode?: AccountRecoveryErrorCode;
}

export interface SwitchActionReceipt {
  host: HostQuotaTarget;
  provider: ManagedAccountProvider;
  activeAccountLabel: string;
  verifiedLiveIdentity?: boolean;
  restartedCount: number;
  stillOnOldAccountKeys: string[];
  manualActionRequired: AccountSwitchManualActionItem[];
  at: number;
}

export interface AutoAccountSwitchPolicy {
  enabled: boolean; minRemainPct: number; cooldownMs: number; autoContinue: boolean;
  providers?: Partial<Record<ManagedAccountProvider, boolean>>;
  pausedAccountIds?: Partial<Record<ManagedAccountProvider, string[]>>;
  updatedAt: number;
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

export type AccountsLoginSessionStatus =
  | "starting" | "awaiting_user" | "completed" | "failed" | "expired" | "cancelled";

export interface AccountsLoginSessionView {
  sessionId: string; provider: ManagedAccountProvider; status: AccountsLoginSessionStatus;
  authUrl?: string; userCode?: string; instruction?: string;
  capturedAccount?: RegisteredAccountView; accounts?: RegisteredAccountView[];
  error?: string; errorCode?: AccountRecoveryErrorCode;
  startedAt: number; expiresAt: number; updatedAt: number;
}

export type RawRpcCaller = (deviceId: string, method: string, params: unknown, timeoutMs?: number) => Promise<unknown>;

function invokeRawRpc<TResult>(
  hostId: string,
  method: string,
  params: unknown,
  timeoutMs: number,
  rpcImpl?: RawRpcCaller,
): Promise<TResult> {
  return (rpcImpl ?? (rpcCall as unknown as RawRpcCaller))(hostId, method, params, timeoutMs) as Promise<TResult>;
}

/** Maps a CLI harness name (`agy`, `codex`, `claude`, `gemini`, etc.) to a managed account provider. */
export function managedProviderForHarness(harness?: string | null): ManagedAccountProvider | null {
  const raw = (harness ?? "").trim().toLowerCase();
  if (!raw) return null;
  if (raw === "agy" || raw.includes("antigravity") || raw.includes("gemini") || raw === "google") return "google";
  if (raw === "codex" || raw.includes("openai")) return "codex";
  if (raw === "claude" || raw.startsWith("claude-") || raw.includes("anthropic")) return "claude";
  return normalizeManagedAccountProvider(raw);
}

/**
 * Returns ONLY agents on `hostId` (if specified) belonging to `provider` that are currently
 * errored due to quota exhaustion or rate limiting — never healthy working sessions.
 */
export function findQuotaStuckAgentsForProvider(
  agents: readonly Agent[],
  provider: ManagedAccountProvider,
  hostId?: string,
): Agent[] {
  const out: Agent[] = [];
  for (const agent of agents) {
    if (!agent || agent.isShell || !agent.errored) continue;
    if (hostId && agent.deviceId !== hostId) continue;
    if (managedProviderForHarness(agent.harness) !== provider) continue;
    const cat = classifyAgentErrorCategory(agent.statusNote);
    if (cat === "quota" || cat === "rate_limit") out.push(agent);
  }
  return out;
}

export interface BackupAccountSelection {
  best: RegisteredAccountView | null;
  earliestResetAt?: number;
}

/**
 * Pure selector picking the highest-remaining switchable standby account for a provider.
 * Skips 0% cooled-down accounts, 429-backoff accounts, expired/signed-out accounts, and active slots.
 */
export function pickBestBackupAccount(
  accounts: readonly RegisteredAccountView[],
  opts: {
    provider: ManagedAccountProvider;
    hostId?: string;
    nowMs?: number;
    pausedAccountIds?: readonly string[];
    isAutoSwitch?: boolean;
  },
): BackupAccountSelection {
  const nowMs = opts.nowMs ?? Date.now();
  const pausedSet = opts.isAutoSwitch && opts.pausedAccountIds?.length ? new Set(opts.pausedAccountIds) : null;
  const knownPositive: RegisteredAccountView[] = [];
  const resetElapsed: RegisteredAccountView[] = [];
  const unprobed: RegisteredAccountView[] = [];
  let earliestResetAt: number | undefined;
  const trackReset = (ts: number) => {
    if (earliestResetAt === undefined || ts < earliestResetAt) earliestResetAt = ts;
  };

  for (const acct of accounts) {
    if (acct.provider !== opts.provider) continue;
    if (opts.hostId && acct.hostId && acct.hostId !== opts.hostId) continue;
    if (acct.isActive || !acct.switchable || acct.slotAvailable === false) continue;
    if (pausedSet?.has(acct.id)) continue;
    if (acct.status === "expired" || acct.status === "signed_out") continue;
    if (typeof acct.retryAfterUntilMs === "number" && acct.retryAfterUntilMs > nowMs) {
      trackReset(acct.retryAfterUntilMs);
      continue;
    }
    const remain = typeof acct.primaryRemainPct === "number" && Number.isFinite(acct.primaryRemainPct)
      ? acct.primaryRemainPct : null;
    const resetAt = typeof acct.primaryResetAt === "number" && Number.isFinite(acct.primaryResetAt)
      ? acct.primaryResetAt : null;

    if (remain !== null && remain <= 0) {
      if (resetAt !== null && resetAt > nowMs) trackReset(resetAt);
      else if (resetAt !== null && resetAt <= nowMs) resetElapsed.push(acct);
      continue;
    }
    if (remain !== null && remain > 0) knownPositive.push(acct);
    else if (resetAt !== null && resetAt <= nowMs) resetElapsed.push(acct);
    else unprobed.push(acct);
  }

  knownPositive.sort((a, b) => ((b.primaryRemainPct ?? 0) - (a.primaryRemainPct ?? 0)) || ((b.lastProbedAt ?? 0) - (a.lastProbedAt ?? 0)));
  return { best: knownPositive[0] ?? resetElapsed[0] ?? unprobed[0] ?? null, earliestResetAt };
}

/** Concise single-line alias for compact UI buttons and rows (respects optional revealed override). */
export function formatShortAccountAlias(
  acct: Pick<RegisteredAccountView, "maskedEmail" | "label" | "id">,
  displayOverride?: string,
): string {
  const raw = (displayOverride || acct.maskedEmail || acct.label || acct.id || "").trim();
  if (raw.length <= 24) return raw;
  const at = raw.indexOf("@");
  return at > 0 ? raw.slice(0, Math.min(at, 14)) : `${raw.slice(0, 22)}…`;
}

export function formatResetEtaShort(resetAt?: number, nowMs = Date.now()): string {
  if (!resetAt || !Number.isFinite(resetAt)) return "";
  const remMs = resetAt - nowMs;
  if (remMs <= 0) return "即将重置";
  const mins = Math.ceil(remMs / 60_000);
  if (mins < 60) return `${mins} 分钟后重置`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  if (hrs < 24) return remMin > 0 ? `${hrs} 小时 ${remMin} 分后重置` : `${hrs} 小时后重置`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs > 0 ? `${days} 天 ${remHrs} 小时后重置` : `${days} 天后重置`;
}

/** Extracts an actionable follow-up receipt when a switch leaves running agents on the old account. */
export function buildSwitchActionReceipt(
  host: HostQuotaTarget,
  provider: ManagedAccountProvider,
  res: AccountsSwitchAndRecoverResult,
): SwitchActionReceipt | null {
  if (!res?.ok || res.verifiedLiveIdentity === false || res.keychainAclBlocked === true) return null;
  const stillKeys = Array.isArray(res.stillOnOldAccountKeys) ? res.stillOnOldAccountKeys.filter(Boolean) : [];
  const manual = Array.isArray(res.manualActionRequired) ? res.manualActionRequired.filter((m) => Boolean(m?.reason)) : [];
  if (stillKeys.length === 0 && manual.length === 0) return null;
  const restartedCount = Array.isArray(res.restartedAgentKeys)
    ? res.restartedAgentKeys.length
    : (res.recovery?.resumed.length ?? 0);
  return {
    host,
    provider,
    activeAccountLabel: res.activeAccountLabel || res.activeAccountId || "新账号",
    verifiedLiveIdentity: res.verifiedLiveIdentity,
    restartedCount,
    stillOnOldAccountKeys: stillKeys,
    manualActionRequired: manual,
    at: Date.now(),
  };
}

/** Formats a truthful single-line toast summary from an `accounts.switchAndRecover` RPC result. */
export function formatSwitchAndRecoverFeedback(
  res: AccountsSwitchAndRecoverResult,
): { tone: "ok" | "error"; text: string } {
  if (res.keychainAclBlocked === true) {
    return { tone: "error", text: res.error || "macOS 钥匙串授权被拒，请解锁钥匙串或允许访问后重试" };
  }
  if (!res.ok) {
    if (res.verifiedLiveIdentity === false) {
      return {
        tone: "error",
        text: res.error || (res.rolledBack ? "切换后实态校验未生效，已自动回滚，请检查本机 CLI 登录状态" : "切换后实态校验未生效，请检查本机 CLI 登录状态"),
      };
    }
    if (res.errorCode === "no_available_account") {
      const eta = formatResetEtaShort(res.earliestResetAt);
      return { tone: "error", text: eta ? `当前无可用高额备用号，最早 ${eta}` : "当前无可用高额备用号" };
    }
    return { tone: "error", text: res.error || res.summaryText || "切换账号失败" };
  }
  if (res.verifiedLiveIdentity === false) {
    return { tone: "error", text: res.error || "凭据已写入但实态校验未生效，请检查本机 CLI 登录状态或重试" };
  }
  const stillCount = Array.isArray(res.stillOnOldAccountKeys) ? res.stillOnOldAccountKeys.length : 0;
  const restartedCount = Array.isArray(res.restartedAgentKeys) ? res.restartedAgentKeys.length : 0;
  if (res.summaryText?.trim()) {
    const base = res.summaryText.trim();
    if (stillCount > 0 && !base.includes("旧账号") && !base.includes("需重启")) {
      return { tone: "ok", text: `${base} · 仍有 ${stillCount} 个活跃会话需重启生效` };
    }
    return { tone: "ok", text: base };
  }
  const label = res.activeAccountLabel || res.activeAccountId || "新账号";
  const pct = typeof res.activeRemainPct === "number" ? `（剩 ${Math.round(res.activeRemainPct)}%）` : "";
  const rec = res.recovery;
  if (!rec) {
    const parts = [`已切换至 ${label}${pct}`];
    if (res.verifiedLiveIdentity === true) parts.push("实态校验生效");
    if (restartedCount > 0) parts.push(`已重启 ${restartedCount} 个会话`);
    if (stillCount > 0) parts.push(`仍有 ${stillCount} 个活跃会话需重启`);
    if (res.manualActionRequired?.length) {
      parts.push(res.manualActionRequired[0]?.hint || res.manualActionRequired[0]?.reason || "需手动确认");
    }
    return { tone: "ok", text: parts.join(" · ") };
  }
  const parts = [`已切至 ${label}${pct}`];
  if (rec.resumed.length > 0) parts.push(`重拉 ${rec.resumed.length} 个受阻会话`);
  else if (restartedCount > 0) parts.push(`已重启 ${restartedCount} 个会话`);
  if (rec.skippedHealthy.length > 0) parts.push(`跳过 ${rec.skippedHealthy.length} 个健康会话`);
  if (stillCount > 0) parts.push(`仍有 ${stillCount} 个活跃会话需重启`);
  if (rec.failed.length > 0) parts.push(`${rec.failed.length} 个待手动处理`);
  return { tone: "ok", text: parts.join(" · ") };
}

/** Atomic switch + optional stuck-session recovery RPC, followed by fresh host quota/account refresh. */
export async function switchAndRecoverAccount(
  host: HostQuotaTarget,
  params: AccountsSwitchAndRecoverParams,
  opts?: { rpcCallImpl?: RawRpcCaller; fetchHostQuotasImpl?: typeof fetchHostQuotas; fetchHostAccountsImpl?: typeof fetchHostAccounts },
): Promise<AccountsSwitchAndRecoverResult> {
  const res = await invokeRawRpc<AccountsSwitchAndRecoverResult>(
    host.id, "accounts.switchAndRecover", params, ACCOUNT_RECOVERY_RPC_TIMEOUT_MS, opts?.rpcCallImpl,
  );
  if (res?.ok) {
    const refreshQuotas = opts?.fetchHostQuotasImpl ?? fetchHostQuotas;
    const refreshAccounts = opts?.fetchHostAccountsImpl ?? fetchHostAccounts;
    void Promise.allSettled([
      refreshQuotas(host.id, { forceRefresh: true, supersedeInFlight: true, provider: params.provider, hostName: host.name }),
      refreshAccounts(host, { forceRefresh: true, sweepStandby: false }),
    ]);
  }
  return res;
}

/** Batch recover quota-stuck sessions on `host` without switching accounts (strictly skips healthy sessions). */
export async function recoverStuckAgents(
  host: HostQuotaTarget,
  params: AccountsRecoverStuckParams = {},
  opts?: { rpcCallImpl?: RawRpcCaller },
): Promise<AccountsRecoverStuckResult> {
  return invokeRawRpc<AccountsRecoverStuckResult>(
    host.id, "accounts.recoverStuck", { scope: "quota_stuck_only", autoContinue: true, ...params },
    ACCOUNT_RECOVERY_RPC_TIMEOUT_MS, opts?.rpcCallImpl,
  );
}

/** Starts a zero-terminal managed OAuth/device-code login session on `host`. */
export async function startManagedAccountLogin(
  host: HostQuotaTarget,
  provider: ManagedAccountProvider,
  label?: string,
  opts?: { rpcCallImpl?: RawRpcCaller },
): Promise<AccountsLoginSessionView> {
  return invokeRawRpc<AccountsLoginSessionView>(
    host.id, "accounts.loginStart", label ? { provider, label } : { provider }, ACCOUNTS_RPC_TIMEOUT_MS, opts?.rpcCallImpl,
  );
}

/** Polls or cancels an in-flight managed account login session on `host`. */
export async function pollManagedAccountLogin(
  host: HostQuotaTarget,
  sessionId: string,
  cancel = false,
  opts?: { rpcCallImpl?: RawRpcCaller; fetchHostAccountsImpl?: typeof fetchHostAccounts },
): Promise<AccountsLoginSessionView> {
  const view = await invokeRawRpc<AccountsLoginSessionView>(
    host.id, "accounts.loginPoll", cancel ? { sessionId, cancel: true } : { sessionId }, ACCOUNTS_RPC_TIMEOUT_MS, opts?.rpcCallImpl,
  );
  if (view?.status === "completed") {
    void (opts?.fetchHostAccountsImpl ?? fetchHostAccounts)(host, { forceRefresh: true, sweepStandby: false }).catch(() => undefined);
  }
  return view;
}

// ---------------------------------------------------------------------------
// Per-host auto-switch policy cache (`accounts.policy.get|set`)
// ---------------------------------------------------------------------------

export interface HostAutoSwitchPolicyEntry {
  policy: AutoAccountSwitchPolicy;
  loading: boolean;
  loaded: boolean;
  unsupported?: boolean;
  error?: string;
}

export const DEFAULT_AUTO_SWITCH_POLICY: AutoAccountSwitchPolicy = Object.freeze({
  enabled: false,
  minRemainPct: AUTO_SWITCH_MIN_REMAIN_PCT,
  cooldownMs: AUTO_SWITCH_COOLDOWN_MS,
  autoContinue: true,
  updatedAt: 0,
});

const EMPTY_POLICY_ENTRY: HostAutoSwitchPolicyEntry = Object.freeze({
  policy: DEFAULT_AUTO_SWITCH_POLICY,
  loading: false,
  loaded: false,
});

const policyEntries = new Map<string, HostAutoSwitchPolicyEntry>();
const policyListeners = new Set<() => void>();

function setPolicyEntry(hostId: string, entry: HostAutoSwitchPolicyEntry): HostAutoSwitchPolicyEntry {
  policyEntries.set(hostId, entry);
  for (const fn of policyListeners) fn();
  return entry;
}

export function resetAccountPolicyStoreForTest(): void {
  policyEntries.clear();
  for (const fn of policyListeners) fn();
}

export async function fetchHostAutoSwitchPolicy(
  hostId: string,
  opts?: { rpcCallImpl?: RawRpcCaller },
): Promise<HostAutoSwitchPolicyEntry> {
  const id = hostId.trim();
  if (!id) return EMPTY_POLICY_ENTRY;
  const prev = policyEntries.get(id) ?? EMPTY_POLICY_ENTRY;
  setPolicyEntry(id, { ...prev, loading: true, error: undefined });
  try {
    const res = await invokeRawRpc<AccountsPolicyGetResult>(id, "accounts.policy.get", {}, ACCOUNTS_RPC_TIMEOUT_MS, opts?.rpcCallImpl);
    return setPolicyEntry(id, {
      policy: res?.policy ? { ...DEFAULT_AUTO_SWITCH_POLICY, ...res.policy } : DEFAULT_AUTO_SWITCH_POLICY,
      loading: false,
      loaded: true,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const unsupported = /unknown|not found|unsupported|method/i.test(msg);
    return setPolicyEntry(id, { policy: prev.policy, loading: false, loaded: true, unsupported, error: unsupported ? undefined : msg });
  }
}

export async function updateHostAutoSwitchPolicy(
  hostId: string,
  patch: AccountsPolicySetParams,
  opts?: { rpcCallImpl?: RawRpcCaller },
): Promise<HostAutoSwitchPolicyEntry> {
  const id = hostId.trim();
  if (!id) return EMPTY_POLICY_ENTRY;
  const prev = policyEntries.get(id) ?? EMPTY_POLICY_ENTRY;
  setPolicyEntry(id, { ...prev, loading: true, error: undefined });
  try {
    const res = await invokeRawRpc<AccountsPolicyGetResult>(id, "accounts.policy.set", patch, ACCOUNTS_RPC_TIMEOUT_MS, opts?.rpcCallImpl);
    return setPolicyEntry(id, {
      policy: res?.policy ? { ...DEFAULT_AUTO_SWITCH_POLICY, ...res.policy } : { ...prev.policy, ...patch, updatedAt: Date.now() },
      loading: false,
      loaded: true,
    });
  } catch (err) {
    return setPolicyEntry(id, { policy: prev.policy, loading: false, loaded: true, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Classifies an account row into one of 4 glanceable visual states (`active | expired | cooldown | standby`). */
export function classifyAccountRowVisualState(
  acct: RegisteredAccountView,
  nowMs = Date.now(),
): AccountRowVisualState {
  if (acct.isActive) return "active";
  if (acct.status === "expired" || acct.status === "signed_out") return "expired";
  const inRetryBackoff = typeof acct.retryAfterUntilMs === "number" && acct.retryAfterUntilMs > nowMs;
  const exhaustedCooling =
    typeof acct.primaryRemainPct === "number" &&
    acct.primaryRemainPct <= 0 &&
    typeof acct.primaryResetAt === "number" &&
    acct.primaryResetAt > nowMs;
  if (inRetryBackoff || exhaustedCooling) return "cooldown";
  return "standby";
}

/**
 * Classifies live quota/auth health of an account independently of `acct.isActive`.
 * Active 0% accounts classify as `exhausted` (never `healthy`), standby cooling accounts as `cooldown`,
 * expired/signed-out accounts as `expired`/`signed_out`, and low-quota accounts as `low`.
 */
export function classifyAccountHealthState(
  acct: RegisteredAccountView,
  nowMs = Date.now(),
  warnPct = DEFAULT_ACCOUNT_LOW_HEALTH_PCT,
): AccountHealthState {
  if (acct.status === "signed_out") return "signed_out";
  if (acct.status === "expired") return "expired";

  const inRetryBackoff = typeof acct.retryAfterUntilMs === "number" && acct.retryAfterUntilMs > nowMs;
  const remainPct =
    typeof acct.primaryRemainPct === "number" && Number.isFinite(acct.primaryRemainPct)
      ? acct.primaryRemainPct
      : null;
  const resetAt =
    typeof acct.primaryResetAt === "number" && Number.isFinite(acct.primaryResetAt)
      ? acct.primaryResetAt
      : typeof acct.resetAt === "number" && Number.isFinite(acct.resetAt)
        ? acct.resetAt
        : null;

  if (remainPct !== null && remainPct <= 0) {
    if (acct.isActive) return "exhausted";
    if (inRetryBackoff || acct.status === "cooldown" || (resetAt !== null && resetAt > nowMs)) {
      return "cooldown";
    }
    return "exhausted";
  }

  if (inRetryBackoff || (!acct.isActive && acct.status === "cooldown")) return "cooldown";
  if (acct.status === "cooldown") return "exhausted";

  if (remainPct !== null) {
    return remainPct <= warnPct ? "low" : "healthy";
  }
  if (acct.status === "ok") return "healthy";
  return "unknown";
}

/** Returns paused account IDs for `provider` under the current auto-switch policy. */
export function getPausedAccountIds(
  policy: AutoAccountSwitchPolicy | undefined,
  provider: ManagedAccountProvider,
): string[] {
  const raw = policy?.pausedAccountIds?.[provider];
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
}

/** True when `accountId` is opted out of automatic failover switching (manual switching still works). */
export function isAccountAutoSwitchPaused(
  policy: AutoAccountSwitchPolicy | undefined,
  provider: ManagedAccountProvider,
  accountId: string,
): boolean {
  return getPausedAccountIds(policy, provider).includes(accountId);
}

/** Detects providers whose active account changed externally (not triggered by an in-app switch). */
export function detectExternalAccountDrift(
  prevActiveByProvider: ReadonlyMap<string, string>,
  nextAccounts: readonly RegisteredAccountView[],
): ManagedAccountProvider[] {
  const drifted = new Set<ManagedAccountProvider>();
  for (const acct of nextAccounts) {
    if (!acct.isActive) continue;
    const key = `${acct.hostId ?? ""}:${acct.provider}`;
    const prevId = prevActiveByProvider.get(key);
    if (prevId && prevId !== acct.id) drifted.add(acct.provider);
  }
  return [...drifted];
}

/** Renames a locally registered account slot via `accounts.rename` and refreshes host accounts. */
export async function renameHostAccount(
  host: HostQuotaTarget,
  provider: ManagedAccountProvider,
  accountId: string,
  label: string,
  opts?: { rpcCallImpl?: RawRpcCaller; fetchHostAccountsImpl?: typeof fetchHostAccounts },
): Promise<AccountsRenameResult> {
  const res = await invokeRawRpc<AccountsRenameResult>(
    host.id,
    "accounts.rename",
    { provider, accountId, label: label.trim() },
    ACCOUNTS_RPC_TIMEOUT_MS,
    opts?.rpcCallImpl,
  );
  if (res?.ok) {
    void (opts?.fetchHostAccountsImpl ?? fetchHostAccounts)(host, { forceRefresh: true, sweepStandby: false }).catch(() => undefined);
  }
  return res;
}

/** Toggles whether `accountId` participates in automatic failover switching via `accounts.policy.set`. */
export async function toggleAccountAutoSwitchPaused(
  hostId: string,
  provider: ManagedAccountProvider,
  accountId: string,
  paused: boolean,
  opts?: { rpcCallImpl?: RawRpcCaller },
): Promise<HostAutoSwitchPolicyEntry> {
  const current = policyEntries.get(hostId)?.policy ?? DEFAULT_AUTO_SWITCH_POLICY;
  const existing = new Set(getPausedAccountIds(current, provider));
  if (paused) existing.add(accountId);
  else existing.delete(accountId);
  const nextMap: Partial<Record<ManagedAccountProvider, string[]>> = {
    ...(current.pausedAccountIds ?? {}),
    [provider]: [...existing],
  };
  return updateHostAutoSwitchPolicy(hostId, { pausedAccountIds: nextMap }, opts);
}

export function useHostAutoSwitchPolicy(hostId: string | null | undefined): HostAutoSwitchPolicyEntry {
  const getSnapshot = () => (hostId ? (policyEntries.get(hostId) ?? EMPTY_POLICY_ENTRY) : EMPTY_POLICY_ENTRY);
  return useSyncExternalStore(
    (cb) => { policyListeners.add(cb); return () => { policyListeners.delete(cb); }; },
    getSnapshot,
    getSnapshot,
  );
}
