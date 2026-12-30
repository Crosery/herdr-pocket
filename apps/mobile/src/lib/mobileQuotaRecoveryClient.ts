/**
 * Pure React-Native-free candidate selection, stuck-session triage, topbar quota status dot
 * summary, and RPC contract wrappers for Mobile 1-2 tap quota switching & session recovery.
 */
import {
  classifyAgentErrorCategory,
  type Agent,
  type Device,
  type HostQuotaProviderGroup,
  type ManagedAccountProvider,
  type QuotaAlertItem,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { resolveMobileManagedProvider } from "./mobileAccountRegistryModel";
export {
  MOBILE_LOGIN_RPC_TIMEOUT_MS,
  MOBILE_RENAME_RPC_TIMEOUT_MS,
  MOBILE_SWITCH_SPINNER_DELAY_MS,
  classifyMobileAccountRowState,
  invokeMobileLoginPoll,
  invokeMobileLoginStart,
  invokeMobilePolicyGet,
  invokeMobilePolicySet,
  invokeMobileRenameAccount,
  isMobileAccountPausedForAutoSwitch,
  toggleMobilePausedAccountId,
  type MobileAccountRowState,
  type MobileAutoAccountSwitchPolicy,
  type MobileLoginSessionView,
  type MobilePolicyGetResult,
  type MobileRenameAccountResult,
} from "./mobileQuotaAccountActions";

export const MOBILE_RECOVERY_RPC_TIMEOUT_MS = 45_000;
export const MOBILE_QUOTA_CONTINUE_TEXT = "继续";

export type MobileQuotaRecoveryScope = "quota_stuck_only" | "all_stale_provider";
export type MobileAccountRecoveryErrorCode =
  | "no_available_account"
  | "cooldown_active"
  | "login_failed"
  | "login_timeout"
  | string;

export interface MobileQuotaRecoveredAgentItem {
  readonly agentKey: string;
  readonly localId: string;
  readonly harness: string;
  readonly title?: string;
  readonly reason: string;
  readonly continued?: boolean;
  readonly crossAccountRefused?: boolean;
  readonly handoffSuggested?: boolean;
  readonly error?: string;
}

export interface MobileQuotaRecoveryReport {
  readonly provider: ManagedAccountProvider;
  readonly scope: MobileQuotaRecoveryScope;
  readonly resumed: readonly MobileQuotaRecoveredAgentItem[];
  readonly continued: readonly MobileQuotaRecoveredAgentItem[];
  readonly skippedHealthy: readonly MobileQuotaRecoveredAgentItem[];
  readonly failed: readonly MobileQuotaRecoveredAgentItem[];
  readonly summaryText: string;
  readonly durationMs: number;
}

export interface MobileSwitchAndRecoverParams {
  readonly provider: ManagedAccountProvider;
  readonly accountId?: string;
  readonly recoverStuck?: boolean;
  readonly scope?: MobileQuotaRecoveryScope;
  readonly agentKeys?: readonly string[];
  readonly autoContinue?: boolean;
  readonly continueText?: string;
  readonly trigger?: "manual" | "assistant" | "auto";
}

export interface MobileSwitchAndRecoverResult {
  readonly ok: boolean;
  readonly provider: ManagedAccountProvider;
  readonly previousAccountId?: string;
  readonly previousAccountLabel?: string;
  readonly activeAccountId?: string;
  readonly activeAccountLabel?: string;
  readonly activeRemainPct?: number;
  readonly switched: boolean;
  readonly rolledBack: boolean;
  readonly error?: string;
  readonly errorCode?: MobileAccountRecoveryErrorCode;
  readonly earliestResetAt?: number;
  readonly recovery?: MobileQuotaRecoveryReport;
  readonly accounts?: readonly RegisteredAccountView[];
  readonly summaryText: string;
}

export interface MobileRecoverStuckParams {
  readonly provider?: ManagedAccountProvider;
  readonly scope?: MobileQuotaRecoveryScope;
  readonly agentKeys?: readonly string[];
  readonly autoContinue?: boolean;
  readonly continueText?: string;
  readonly lastSwitchAt?: number;
}

export interface MobileRecoverStuckResult {
  readonly ok: boolean;
  readonly provider?: ManagedAccountProvider;
  readonly scope: MobileQuotaRecoveryScope;
  readonly resumed: readonly MobileQuotaRecoveredAgentItem[];
  readonly continued: readonly MobileQuotaRecoveredAgentItem[];
  readonly skippedHealthy: readonly MobileQuotaRecoveredAgentItem[];
  readonly failed: readonly MobileQuotaRecoveredAgentItem[];
  readonly summaryText: string;
  readonly durationMs: number;
  readonly error?: string;
  readonly errorCode?: MobileAccountRecoveryErrorCode;
}

export interface MobileQuickSwitchPlan {
  readonly hostId: string;
  readonly hostName: string;
  readonly provider: ManagedAccountProvider;
  readonly providerTitle: string;
  readonly targetAccount: RegisteredAccountView;
  readonly targetRemainPct?: number;
  readonly stuckCount: number;
}

export interface MobileTopbarQuotaDotState {
  readonly visible: boolean;
  readonly severity: "ok" | "warn" | "critical" | "exhausted";
  readonly label: string;
  readonly stuckCount: number;
}

export type MobileHostRpcInvoker = (
  deviceId: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;

export function resolveMobileHarnessManagedProvider(harness?: string | null): ManagedAccountProvider | null {
  const key = (harness ?? "").trim().toLowerCase();
  if (!key) return null;
  if (key.includes("claude")) return "claude";
  if (key.includes("codex") || key.includes("openai")) return "codex";
  if (key.includes("agy") || key.includes("antigravity") || key.includes("gemini") || key.includes("google")) {
    return "google";
  }
  return null;
}

export function isMobileAgentQuotaStuck(agent: Agent, hostOnline: boolean): boolean {
  if (!hostOnline || agent.isShell || !agent.errored) return false;
  const cat = classifyAgentErrorCategory(agent.statusNote);
  return cat === "quota" || cat === "rate_limit";
}

export function countStuckAgentsForHostProvider(
  agentsByHost: Readonly<Record<string, readonly Agent[]>> | undefined,
  devices: Readonly<Record<string, Device | undefined>> | undefined,
  hostId: string,
  provider: ManagedAccountProvider,
): number {
  if (!devices?.[hostId]?.online) return 0;
  let n = 0;
  for (const agent of agentsByHost?.[hostId] ?? []) {
    if (!isMobileAgentQuotaStuck(agent, true)) continue;
    if (resolveMobileHarnessManagedProvider(agent.harness) === provider) n += 1;
  }
  return n;
}

function isAccountBlocked(acct: RegisteredAccountView, nowMs: number): boolean {
  if (acct.isActive || !acct.switchable || acct.slotAvailable === false) return true;
  if (acct.status === "expired" || acct.status === "signed_out") return true;
  const retryUntil = (acct as RegisteredAccountView & { retryAfterUntilMs?: number }).retryAfterUntilMs;
  if (typeof retryUntil === "number" && retryUntil > nowMs) return true;
  if (
    typeof acct.primaryRemainPct === "number" &&
    acct.primaryRemainPct <= 0 &&
    typeof acct.primaryResetAt === "number" &&
    acct.primaryResetAt > nowMs
  ) {
    return true;
  }
  return false;
}

export function pickBestMobileFallbackAccount(
  accounts: readonly RegisteredAccountView[],
  opts: { readonly provider: ManagedAccountProvider; readonly hostId?: string; readonly nowMs?: number },
): { readonly account: RegisteredAccountView | null; readonly earliestResetAt?: number } {
  const nowMs = opts.nowMs ?? Date.now();
  let earliestResetAt: number | undefined;
  const positive: RegisteredAccountView[] = [];
  const resetElapsed: RegisteredAccountView[] = [];
  const unprobed: RegisteredAccountView[] = [];

  for (const acct of accounts) {
    if (acct.provider !== opts.provider) continue;
    if (opts.hostId && acct.hostId && acct.hostId !== opts.hostId) continue;
    if (typeof acct.primaryResetAt === "number" && acct.primaryResetAt > nowMs) {
      earliestResetAt = earliestResetAt === undefined ? acct.primaryResetAt : Math.min(earliestResetAt, acct.primaryResetAt);
    }
    if (isAccountBlocked(acct, nowMs)) continue;
    if (typeof acct.primaryRemainPct === "number" && acct.primaryRemainPct > 0) positive.push(acct);
    else if (typeof acct.primaryResetAt === "number" && acct.primaryResetAt <= nowMs) resetElapsed.push(acct);
    else if (acct.primaryRemainPct === undefined) unprobed.push(acct);
  }

  positive.sort((a, b) => (b.primaryRemainPct ?? 0) - (a.primaryRemainPct ?? 0) || (b.lastProbedAt ?? 0) - (a.lastProbedAt ?? 0));
  return { account: positive[0] ?? resetElapsed[0] ?? unprobed[0] ?? null, earliestResetAt };
}

export function buildMobileQuickSwitchPlans(input: {
  readonly groups: readonly HostQuotaProviderGroup[];
  readonly alerts: readonly QuotaAlertItem[];
  readonly accounts: readonly RegisteredAccountView[];
  readonly agentsByHost: Readonly<Record<string, readonly Agent[]>> | undefined;
  readonly devices: Readonly<Record<string, Device | undefined>> | undefined;
  readonly onlineHosts: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly nowMs?: number;
}): MobileQuickSwitchPlan[] {
  const nowMs = input.nowMs ?? Date.now();
  const seen = new Set<string>();
  const plans: MobileQuickSwitchPlan[] = [];
  const fallbackHost = input.onlineHosts[0];

  const tryAdd = (hostId: string, provider: ManagedAccountProvider, providerTitle: string) => {
    const key = `${hostId}:${provider}`;
    if (!hostId || seen.has(key)) return;
    const picked = pickBestMobileFallbackAccount(input.accounts, { hostId, provider, nowMs });
    if (!picked.account) return;
    seen.add(key);
    const hostName = input.onlineHosts.find((h) => h.id === hostId)?.name ?? input.devices?.[hostId]?.name ?? hostId;
    plans.push({
      hostId,
      hostName,
      provider,
      providerTitle,
      targetAccount: picked.account,
      targetRemainPct: picked.account.primaryRemainPct,
      stuckCount: countStuckAgentsForHostProvider(input.agentsByHost, input.devices, hostId, provider),
    });
  };

  for (const g of input.groups) {
    if (g.minRemainPct > 0) continue;
    const provider = resolveMobileManagedProvider(g.providerKey, g.source);
    if (!provider) continue;
    const hostIds = g.hostIds?.length ? g.hostIds : g.hostId ? [g.hostId] : fallbackHost ? [fallbackHost.id] : [];
    for (const hid of hostIds) tryAdd(hid, provider, g.title);
  }

  for (const alert of input.alerts) {
    if (alert.severity !== "exhausted") continue;
    const provider = resolveMobileManagedProvider(alert.providerKey, alert.providerTitle);
    if (!provider) continue;
    tryAdd(alert.hostId || fallbackHost?.id || "", provider, alert.providerTitle);
  }

  for (const host of input.onlineHosts) {
    for (const a of input.agentsByHost?.[host.id] ?? []) {
      if (!isMobileAgentQuotaStuck(a, true)) continue;
      const provider = resolveMobileHarnessManagedProvider(a.harness);
      if (provider) tryAdd(host.id, provider, provider === "google" ? "Antigravity" : provider === "codex" ? "Codex" : "Claude");
    }
  }

  return plans.sort((a, b) => b.stuckCount - a.stuckCount || (b.targetRemainPct ?? 0) - (a.targetRemainPct ?? 0));
}

export function summarizeMobileTopbarQuotaDot(input: {
  readonly onlineHostCount: number;
  readonly alerts: readonly QuotaAlertItem[];
  readonly agentsByHost: Readonly<Record<string, readonly Agent[]>> | undefined;
  readonly devices: Readonly<Record<string, Device | undefined>> | undefined;
}): MobileTopbarQuotaDotState {
  if (input.onlineHostCount <= 0) {
    return { visible: false, severity: "ok", label: "订阅与额度", stuckCount: 0 };
  }
  let stuckCount = 0;
  for (const [hid, list] of Object.entries(input.agentsByHost ?? {})) {
    const hostOnline = Boolean(input.devices?.[hid]?.online);
    for (const a of list ?? []) {
      if (isMobileAgentQuotaStuck(a, hostOnline)) stuckCount += 1;
    }
  }
  if (stuckCount > 0 || input.alerts.some((a) => a.severity === "exhausted")) {
    return {
      visible: true,
      severity: "exhausted",
      label: stuckCount > 0 ? `额度已耗尽（${stuckCount} 个会话受阻），点按快切` : "额度已耗尽，点按快速切换账号",
      stuckCount,
    };
  }
  if (input.alerts.some((a) => a.severity === "critical")) {
    return { visible: true, severity: "critical", label: "额度告急，点按查看与切号", stuckCount: 0 };
  }
  if (input.alerts.some((a) => a.severity === "warn")) {
    return { visible: true, severity: "warn", label: "低额度提醒，点按查看与切号", stuckCount: 0 };
  }
  return { visible: true, severity: "ok", label: "订阅与额度（快速切号）", stuckCount: 0 };
}

export function formatMobileRecoveryReceipt(result: MobileSwitchAndRecoverResult): { tone: "ok" | "error"; text: string } {
  if (!result.ok) {
    if (result.errorCode === "no_available_account") {
      return { tone: "error", text: result.summaryText || "当前没有可用的高额备用账号" };
    }
    return { tone: "error", text: result.error || result.summaryText || "换号续跑失败" };
  }
  if (result.summaryText?.trim()) return { tone: "ok", text: result.summaryText.trim() };
  const target = result.activeAccountLabel || "新账号";
  const pct = typeof result.activeRemainPct === "number" ? `（剩 ${Math.round(result.activeRemainPct)}%）` : "";
  const resumed = result.recovery?.resumed.length ?? 0;
  const skipped = result.recovery?.skippedHealthy.length ?? 0;
  const parts = [`已切至 ${target}${pct}`];
  if (resumed > 0) parts.push(`续跑 ${resumed} 个会话`);
  if (skipped > 0) parts.push(`保护 ${skipped} 个健康会话`);
  return { tone: "ok", text: parts.join(" · ") };
}

export async function invokeMobileSwitchAndRecover(
  invoker: MobileHostRpcInvoker,
  hostId: string,
  params: MobileSwitchAndRecoverParams,
): Promise<MobileSwitchAndRecoverResult> {
  return (await invoker(
    hostId,
    "accounts.switchAndRecover",
    {
      provider: params.provider,
      ...(params.accountId ? { accountId: params.accountId } : {}),
      recoverStuck: params.recoverStuck ?? true,
      scope: params.scope ?? "quota_stuck_only",
      ...(params.agentKeys?.length ? { agentKeys: [...params.agentKeys] } : {}),
      autoContinue: params.autoContinue ?? true,
      continueText: params.continueText ?? MOBILE_QUOTA_CONTINUE_TEXT,
      trigger: params.trigger ?? "manual",
    },
    MOBILE_RECOVERY_RPC_TIMEOUT_MS,
  )) as MobileSwitchAndRecoverResult;
}

export async function invokeMobileRecoverStuck(
  invoker: MobileHostRpcInvoker,
  hostId: string,
  params: MobileRecoverStuckParams,
): Promise<MobileRecoverStuckResult> {
  return (await invoker(
    hostId,
    "accounts.recoverStuck",
    {
      ...(params.provider ? { provider: params.provider } : {}),
      scope: params.scope ?? "quota_stuck_only",
      ...(params.agentKeys?.length ? { agentKeys: [...params.agentKeys] } : {}),
      autoContinue: params.autoContinue ?? true,
      continueText: params.continueText ?? MOBILE_QUOTA_CONTINUE_TEXT,
      ...(typeof params.lastSwitchAt === "number" ? { lastSwitchAt: params.lastSwitchAt } : {}),
    },
    MOBILE_RECOVERY_RPC_TIMEOUT_MS,
  )) as MobileRecoverStuckResult;
}
