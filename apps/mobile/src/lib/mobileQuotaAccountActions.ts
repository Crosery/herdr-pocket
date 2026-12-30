/**
 * Terminal-free login, account rename, auto-switch pause policy, and 4-state account
 * row presentation helpers aligned with `accounts.loginStart`, `accounts.loginPoll`,
 * `accounts.rename`, and `accounts.policy.get|set`.
 */
import type { ManagedAccountProvider, RegisteredAccountView } from "@herdr-pocket/protocol";

export const MOBILE_LOGIN_RPC_TIMEOUT_MS = 15_000;
export const MOBILE_RENAME_RPC_TIMEOUT_MS = 12_000;
export const MOBILE_SWITCH_SPINNER_DELAY_MS = 200;

export type MobileAccountRowState = "active" | "standby" | "cooldown" | "expired";

export interface MobileLoginSessionView {
  readonly sessionId: string;
  readonly provider: ManagedAccountProvider;
  readonly status: "starting" | "awaiting_user" | "completed" | "failed" | "expired" | "cancelled";
  readonly authUrl?: string;
  readonly userCode?: string;
  readonly instruction?: string;
  readonly capturedAccount?: RegisteredAccountView;
  readonly accounts?: readonly RegisteredAccountView[];
  readonly error?: string;
  readonly errorCode?: string;
  readonly startedAt: number;
  readonly expiresAt: number;
  readonly updatedAt: number;
}

export interface MobileRenameAccountResult {
  readonly ok: boolean;
  readonly account?: RegisteredAccountView;
  readonly accounts: readonly RegisteredAccountView[];
  readonly error?: string;
}

export interface MobileAutoAccountSwitchPolicy {
  readonly enabled: boolean;
  readonly minRemainPct: number;
  readonly cooldownMs: number;
  readonly autoContinue: boolean;
  readonly providers?: Partial<Record<ManagedAccountProvider, boolean>>;
  readonly pausedAccountIds?: Partial<Record<ManagedAccountProvider, string[]>>;
  readonly updatedAt: number;
}

export interface MobilePolicyGetResult {
  readonly policy: MobileAutoAccountSwitchPolicy;
  readonly cooldownUntilByProvider?: Partial<Record<ManagedAccountProvider, number>>;
}

export type MobileAccountRpcInvoker = (
  deviceId: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;

/** Classifies a registered account row into 4 clear visual states (`当前` / `待命` / `冷却` / `已过期`). */
export function classifyMobileAccountRowState(
  acct: RegisteredAccountView,
  nowMs = Date.now(),
): MobileAccountRowState {
  if (acct.status === "expired" || acct.status === "signed_out") return "expired";
  if (acct.isActive) return "active";
  const retryUntil = (acct as RegisteredAccountView & { retryAfterUntilMs?: number }).retryAfterUntilMs;
  if (typeof retryUntil === "number" && retryUntil > nowMs) return "cooldown";
  if (
    typeof acct.primaryRemainPct === "number" &&
    acct.primaryRemainPct <= 0 &&
    typeof acct.primaryResetAt === "number" &&
    acct.primaryResetAt > nowMs
  ) {
    return "cooldown";
  }
  return "standby";
}

export function isMobileAccountPausedForAutoSwitch(
  policy: MobileAutoAccountSwitchPolicy | null | undefined,
  provider: ManagedAccountProvider,
  accountId: string,
): boolean {
  const list = policy?.pausedAccountIds?.[provider];
  return Array.isArray(list) && list.includes(accountId);
}

export function toggleMobilePausedAccountId(
  policy: MobileAutoAccountSwitchPolicy | null | undefined,
  provider: ManagedAccountProvider,
  accountId: string,
): Partial<Record<ManagedAccountProvider, string[]>> {
  const current = policy?.pausedAccountIds?.[provider] ?? [];
  const exists = current.includes(accountId);
  const nextProviderList = exists ? current.filter((id) => id !== accountId) : [...current, accountId];
  return {
    ...(policy?.pausedAccountIds ?? {}),
    [provider]: nextProviderList,
  };
}

export async function invokeMobileLoginStart(
  invoker: MobileAccountRpcInvoker,
  hostId: string,
  params: { readonly provider: ManagedAccountProvider; readonly label?: string },
): Promise<MobileLoginSessionView> {
  return (await invoker(
    hostId,
    "accounts.loginStart",
    { provider: params.provider, ...(params.label ? { label: params.label } : {}) },
    MOBILE_LOGIN_RPC_TIMEOUT_MS,
  )) as MobileLoginSessionView;
}

export async function invokeMobileLoginPoll(
  invoker: MobileAccountRpcInvoker,
  hostId: string,
  params: { readonly sessionId: string; readonly cancel?: boolean },
): Promise<MobileLoginSessionView> {
  return (await invoker(
    hostId,
    "accounts.loginPoll",
    { sessionId: params.sessionId, ...(params.cancel ? { cancel: true } : {}) },
    MOBILE_LOGIN_RPC_TIMEOUT_MS,
  )) as MobileLoginSessionView;
}

export async function invokeMobileRenameAccount(
  invoker: MobileAccountRpcInvoker,
  hostId: string,
  params: { readonly provider: ManagedAccountProvider; readonly accountId: string; readonly label: string },
): Promise<MobileRenameAccountResult> {
  return (await invoker(
    hostId,
    "accounts.rename",
    { provider: params.provider, accountId: params.accountId, label: params.label },
    MOBILE_RENAME_RPC_TIMEOUT_MS,
  )) as MobileRenameAccountResult;
}

export async function invokeMobilePolicyGet(
  invoker: MobileAccountRpcInvoker,
  hostId: string,
): Promise<MobilePolicyGetResult> {
  return (await invoker(hostId, "accounts.policy.get", {}, MOBILE_RENAME_RPC_TIMEOUT_MS)) as MobilePolicyGetResult;
}

export async function invokeMobilePolicySet(
  invoker: MobileAccountRpcInvoker,
  hostId: string,
  params: {
    readonly enabled?: boolean;
    readonly minRemainPct?: number;
    readonly cooldownMs?: number;
    readonly autoContinue?: boolean;
    readonly providers?: Partial<Record<ManagedAccountProvider, boolean>>;
    readonly pausedAccountIds?: Partial<Record<ManagedAccountProvider, string[]>>;
  },
): Promise<MobilePolicyGetResult> {
  return (await invoker(hostId, "accounts.policy.set", params as Record<string, unknown>, MOBILE_RENAME_RPC_TIMEOUT_MS)) as MobilePolicyGetResult;
}
