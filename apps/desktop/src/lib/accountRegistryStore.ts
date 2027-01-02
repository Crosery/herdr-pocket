/**
 * Independent Desktop/HarmonyOS multi-host account registry store.
 *
 * Calls host-direct `accounts.list`, `accounts.capture`, `accounts.switch`, and
 * `accounts.remove` RPCs with bounded fan-out concurrency and zero raw secrets.
 * After a successful switch, triggers `fetchMultiHostQuotas` for that host so
 * live quota bars reflect the newly active account immediately.
 */

import { useMemo, useSyncExternalStore } from "react";
import {
  normalizeManagedAccountProvider,
  type AccountsCaptureParams,
  type AccountsCaptureResult,
  type AccountsListResult,
  type AccountsRemoveResult,
  type AccountSwitchResult,
  type ManagedAccountProvider,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { fetchHostQuotas, type HostQuotaTarget } from "./hostQuotasStore";
import { summarizeAccountReprobeOutcome, summarizePostSwitchProbeOutcome } from "./quotaPresentationHelpers";
import { rpcCall } from "./relay";

/** Bounded FIFO host cache capacity (mirrors `hostQuotasStore` memory ceiling). */
export const MAX_ACCOUNT_REGISTRY_HOSTS = 32;
/** RPC timeout (ms) for foreground `accounts.*` calls across online hosts. */
export const ACCOUNTS_RPC_TIMEOUT_MS = 12_000;
/** Maximum parallel `accounts.list` RPCs during multi-host fan-out. */
export const MAX_CONCURRENT_ACCOUNT_FETCHES = 4;

export interface HostAccountRegistryEntry {
  accounts: RegisteredAccountView[];
  updatedAt: number;
  loading: boolean;
  error?: string;
}

export interface MultiHostAccountsSnapshot {
  accounts: RegisteredAccountView[];
  loading: boolean;
  anyLoaded: boolean;
  updatedAt: number;
  busyKey: string | null;
  lastFeedback: { tone: "ok" | "error"; text: string; at: number } | null;
}

const EMPTY_ENTRY: HostAccountRegistryEntry = Object.freeze({
  accounts: [],
  updatedAt: 0,
  loading: false,
});

const hostEntries = new Map<string, HostAccountRegistryEntry>();
const inFlightReads = new Map<string, Promise<HostAccountRegistryEntry>>();
const hostEpochById = new Map<string, number>();
const listeners = new Set<() => void>();
let revision = 0;
let currentBusyKey: string | null = null;
let currentFeedback: { tone: "ok" | "error"; text: string; at: number } | null = null;

function bumpHostEpoch(hostId: string): number {
  const next = (hostEpochById.get(hostId) ?? 0) + 1;
  hostEpochById.set(hostId, next);
  inFlightReads.delete(hostId);
  return next;
}

function notify(): void {
  revision += 1;
  for (const fn of listeners) fn();
}

function setHostEntry(hostId: string, entry: HostAccountRegistryEntry): void {
  if (!hostEntries.has(hostId) && hostEntries.size >= MAX_ACCOUNT_REGISTRY_HOSTS) {
    const oldest = hostEntries.keys().next().value;
    if (oldest !== undefined) hostEntries.delete(oldest);
  }
  hostEntries.set(hostId, entry);
  notify();
}

function attachHostIdentity(
  accounts: readonly RegisteredAccountView[],
  host: HostQuotaTarget,
): RegisteredAccountView[] {
  return accounts.map((a) => ({
    ...a,
    hostId: a.hostId || host.id,
    hostName: a.hostName || host.name,
  }));
}

export function getHostAccountsSnapshot(hostId: string): HostAccountRegistryEntry {
  return hostEntries.get(hostId) ?? EMPTY_ENTRY;
}

export function clearAccountRegistryFeedback(): void {
  if (currentFeedback !== null) {
    currentFeedback = null;
    notify();
  }
}

export function setAccountRegistryFeedback(
  feedback: { tone: "ok" | "error"; text: string } | null,
): void {
  currentFeedback = feedback ? { ...feedback, at: Date.now() } : null;
  notify();
}

export function applyHostAccountsUpdate(
  host: HostQuotaTarget,
  accounts: readonly RegisteredAccountView[],
  scopedProvider?: ManagedAccountProvider,
): void {
  const hostId = host.id.trim();
  if (!hostId) return;
  bumpHostEpoch(hostId);
  const prev = hostEntries.get(hostId) ?? EMPTY_ENTRY;
  const merged = mergeProviderAccounts(
    prev.accounts,
    attachHostIdentity(accounts, host),
    scopedProvider,
  );
  setHostEntry(hostId, {
    accounts: merged,
    updatedAt: Date.now(),
    loading: false,
  });
}

export function resetAccountRegistryStoreForTest(): void {
  hostEntries.clear();
  inFlightReads.clear();
  hostEpochById.clear();
  currentBusyKey = null;
  currentFeedback = null;
  notify();
}

/** Single-flight foreground reader for one host's non-secret registered accounts. */
export async function fetchHostAccounts(
  host: HostQuotaTarget,
  opts?: {
    provider?: ManagedAccountProvider;
    forceRefresh?: boolean;
    sweepStandby?: boolean;
    rpcCallImpl?: typeof rpcCall;
  },
): Promise<HostAccountRegistryEntry> {
  const hostId = host.id.trim();
  if (!hostId) return EMPTY_ENTRY;

  const existing = inFlightReads.get(hostId);
  if (existing && !opts?.forceRefresh && !opts?.provider) {
    return existing;
  }
  const myEpoch = opts?.forceRefresh ? bumpHostEpoch(hostId) : (hostEpochById.get(hostId) ?? 0);

  const prev = hostEntries.get(hostId) ?? EMPTY_ENTRY;
  setHostEntry(hostId, { ...prev, loading: true, error: undefined });

  const callRpc = opts?.rpcCallImpl ?? rpcCall;
  let job!: Promise<HostAccountRegistryEntry>;
  job = (async (): Promise<HostAccountRegistryEntry> => {
    try {
      const res: AccountsListResult = await callRpc(
        hostId,
        "accounts.list",
        {
          ...(opts?.provider ? { provider: opts.provider } : {}),
          ...(opts?.forceRefresh ? { forceRefresh: true } : {}),
          ...(opts?.sweepStandby === false ? { sweepStandby: false } : {}),
        },
        ACCOUNTS_RPC_TIMEOUT_MS,
      );
      if ((hostEpochById.get(hostId) ?? 0) !== myEpoch) {
        return hostEntries.get(hostId) ?? EMPTY_ENTRY;
      }
      const incoming = attachHostIdentity(Array.isArray(res?.accounts) ? res.accounts : [], host);
      const latest = hostEntries.get(hostId) ?? EMPTY_ENTRY;
      const merged = opts?.provider ? mergeProviderAccounts(latest.accounts, incoming, opts.provider) : incoming;
      const next: HostAccountRegistryEntry = {
        accounts: merged,
        updatedAt: typeof res?.updatedAt === "number" && res.updatedAt > 0 ? res.updatedAt : Date.now(),
        loading: false,
      };
      setHostEntry(hostId, next);
      return next;
    } catch (err) {
      if ((hostEpochById.get(hostId) ?? 0) !== myEpoch) {
        return hostEntries.get(hostId) ?? EMPTY_ENTRY;
      }
      const latest = hostEntries.get(hostId) ?? EMPTY_ENTRY;
      const failed: HostAccountRegistryEntry = {
        ...latest,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      };
      setHostEntry(hostId, failed);
      return failed;
    } finally {
      if (inFlightReads.get(hostId) === job) {
        inFlightReads.delete(hostId);
      }
    }
  })();

  if (!opts?.provider) inFlightReads.set(hostId, job);
  return job;
}

/** Bounded-concurrency foreground fetch across all online host devices. */
export async function fetchMultiHostAccounts(
  hosts: readonly HostQuotaTarget[],
  opts?: { forceRefresh?: boolean; sweepStandby?: boolean },
): Promise<void> {
  const unique: HostQuotaTarget[] = [];
  const seen = new Set<string>();
  for (const h of hosts) {
    const id = h?.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push({ id, name: h.name || id });
  }
  if (unique.length === 0) return;

  let cursor = 0;
  const workerCount = Math.min(MAX_CONCURRENT_ACCOUNT_FETCHES, unique.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < unique.length) {
        const target = unique[cursor]!;
        cursor += 1;
        await fetchHostAccounts(target, opts).catch(() => undefined);
      }
    }),
  );
}

/** Captures currently logged-in OAuth account(s) on `host` into its local private vault. */
export async function captureHostAccounts(
  host: HostQuotaTarget,
  params: AccountsCaptureParams = {},
): Promise<AccountsCaptureResult | null> {
  const hostId = host.id.trim();
  if (!hostId) return null;
  const key = `capture:${hostId}:${params.provider ?? "all"}`;
  currentBusyKey = key;
  currentFeedback = null;
  notify();
  try {
    const res = await rpcCall(hostId, "accounts.capture", params, ACCOUNTS_RPC_TIMEOUT_MS);
    bumpHostEpoch(hostId);
    const prev = hostEntries.get(hostId) ?? EMPTY_ENTRY;
    const mergedAccounts = mergeProviderAccounts(
      prev.accounts,
      attachHostIdentity(res.accounts ?? [], host),
      params.provider,
    );
    setHostEntry(hostId, {
      accounts: mergedAccounts,
      updatedAt: res.updatedAt || Date.now(),
      loading: false,
    });
    const count = res.captured?.length ?? 0;
    currentFeedback =
      count > 0
        ? { tone: "ok", text: `已登记 ${count} 个本地活跃账号`, at: Date.now() }
        : { tone: "error", text: "当前设备上未检测到可登记的活跃 OAuth 登录态", at: Date.now() };
    return res;
  } catch (err) {
    currentFeedback = {
      tone: "error",
      text: `登记账号失败：${err instanceof Error ? err.message : String(err)}`,
      at: Date.now(),
    };
    return null;
  } finally {
    if (currentBusyKey === key) currentBusyKey = null;
    notify();
  }
}

/**
 * Executes 4-step atomic fast switch on `host`, awaits an immediate live quota probe on that
 * exact host, refreshes registered account states, and reports the real probe result or error.
 */
export async function switchHostAccount(
  host: HostQuotaTarget,
  provider: ManagedAccountProvider,
  accountId: string,
  opts?: {
    rpcCallImpl?: typeof rpcCall;
    fetchHostQuotasImpl?: typeof fetchHostQuotas;
  },
): Promise<AccountSwitchResult | null> {
  const hostId = host.id.trim();
  if (!hostId || !accountId) return null;
  const callRpc = opts?.rpcCallImpl ?? rpcCall;
  const probeQuotas = opts?.fetchHostQuotasImpl ?? fetchHostQuotas;
  const key = `switch:${hostId}:${provider}:${accountId}`;
  currentBusyKey = key;
  currentFeedback = null;
  notify();
  try {
    const res = await callRpc(
      hostId,
      "accounts.switch",
      { provider, accountId },
      ACCOUNTS_RPC_TIMEOUT_MS,
    );
    bumpHostEpoch(hostId);
    const prev = hostEntries.get(hostId) ?? EMPTY_ENTRY;
    let updatedAccounts = prev.accounts;
    if (Array.isArray(res.accounts)) {
      updatedAccounts = mergeProviderAccounts(
        prev.accounts,
        attachHostIdentity(res.accounts, host),
        provider,
      );
      setHostEntry(hostId, {
        accounts: updatedAccounts,
        updatedAt: Date.now(),
        loading: false,
      });
    }
    if (res.keychainAclBlocked === true) {
      currentFeedback = {
        tone: "error",
        text: res.error || "macOS 钥匙串授权被拒，请解锁钥匙串或允许访问后重试",
        at: Date.now(),
      };
    } else if (res.ok && res.verifiedLiveIdentity === false) {
      currentFeedback = {
        tone: "error",
        text: res.error || "凭据已写入但实态校验未生效，请检查本机 CLI 登录状态或重试",
        at: Date.now(),
      };
    } else if (res.ok) {
      const switchedRec = updatedAccounts.find((a) => a.provider === provider && a.id === (res.activeAccountId ?? accountId));
      const accountLabel = switchedRec?.label || switchedRec?.maskedEmail || accountId;
      currentFeedback = {
        tone: "ok",
        text: `已切换至 ${accountLabel}${host.name ? `（${host.name}）` : ""}，正在实时探测额度…`,
        at: Date.now(),
      };
      notify();

      const quotasResult = await probeQuotas(hostId, {
        forceRefresh: true,
        supersedeInFlight: true,
        provider,
        hostName: host.name,
        ...(opts?.rpcCallImpl ? { rpcCallImpl: opts.rpcCallImpl } : {}),
      }).catch(() => null);

      const freshEntry = opts?.rpcCallImpl
        ? hostEntries.get(hostId) ?? EMPTY_ENTRY
        : await fetchHostAccounts(host, { forceRefresh: true, sweepStandby: false }).catch(() => hostEntries.get(hostId) ?? EMPTY_ENTRY);

      const outcome = summarizePostSwitchProbeOutcome({
        hostName: host.name || hostId,
        accountLabel,
        provider,
        quotasResult,
        freshAccounts: freshEntry.accounts,
        activeAccountId: res.activeAccountId ?? accountId,
      });
      currentFeedback = { tone: outcome.tone, text: outcome.text, at: Date.now() };
    } else {
      currentFeedback = {
        tone: "error",
        text: res.error || (res.rolledBack ? "切换失败，已自动回滚到原账号" : "切换账号失败"),
        at: Date.now(),
      };
    }
    return res;
  } catch (err) {
    currentFeedback = {
      tone: "error",
      text: `切换账号失败：${err instanceof Error ? err.message : String(err)}`,
      at: Date.now(),
    };
    return null;
  } finally {
    if (currentBusyKey === key) currentBusyKey = null;
    notify();
  }
}

/**
 * Forces an immediate live quota & account re-probe on `host` for one target account
 * (standby accounts sweep via `accounts.list` without pretending to switch or reading active
 * account's bars; active accounts refresh `host.quotas` + `accounts.list` with fresh wording).
 */
export async function probeHostAccountQuotas(
  host: HostQuotaTarget,
  provider: ManagedAccountProvider,
  accountLabel?: string,
  opts?: {
    accountId?: string;
    isActive?: boolean;
    rpcCallImpl?: typeof rpcCall;
    fetchHostQuotasImpl?: typeof fetchHostQuotas;
  },
): Promise<void> {
  const hostId = host.id.trim();
  if (!hostId) return;
  const probeQuotas = opts?.fetchHostQuotasImpl ?? fetchHostQuotas;
  const key = `probe:${hostId}:${provider}`;
  const prevAccounts = (hostEntries.get(hostId) ?? EMPTY_ENTRY).accounts;
  const prevTarget = opts?.accountId
    ? prevAccounts.find((a) => a.provider === provider && a.id === opts.accountId)
    : undefined;
  const targetIsActive = opts?.isActive ?? prevTarget?.isActive ?? true;
  currentBusyKey = key;
  currentFeedback = {
    tone: "ok",
    text: `正在重新探测 ${accountLabel || provider}（${host.name || hostId}）的实时额度…`,
    at: Date.now(),
  };
  notify();
  try {
    const quotasResult = targetIsActive
      ? await probeQuotas(hostId, {
          forceRefresh: true,
          supersedeInFlight: true,
          provider,
          hostName: host.name,
          ...(opts?.rpcCallImpl ? { rpcCallImpl: opts.rpcCallImpl } : {}),
        }).catch(() => null)
      : null;
    const freshEntry = opts?.rpcCallImpl
      ? hostEntries.get(hostId) ?? EMPTY_ENTRY
      : await fetchHostAccounts(host, {
          provider,
          forceRefresh: true,
          ...(targetIsActive ? { sweepStandby: false } : {}),
        }).catch(() => hostEntries.get(hostId) ?? EMPTY_ENTRY);
    const outcome = summarizeAccountReprobeOutcome({
      hostName: host.name || hostId,
      accountLabel: accountLabel || provider,
      provider,
      targetAccountId: opts?.accountId,
      targetIsActive,
      prevLastProbedAt: prevTarget?.lastProbedAt,
      quotasResult,
      freshAccounts: freshEntry.accounts,
    });
    currentFeedback = { tone: outcome.tone, text: outcome.text, at: Date.now() };
  } catch (err) {
    currentFeedback = {
      tone: "error",
      text: `探测失败：${err instanceof Error ? err.message : String(err)}`,
      at: Date.now(),
    };
  } finally {
    if (currentBusyKey === key) currentBusyKey = null;
    notify();
  }
}

/** Removes a registered account slot from `host`'s local private vault. */
export async function removeHostAccount(
  host: HostQuotaTarget,
  provider: ManagedAccountProvider,
  accountId: string,
  allowActive = false,
): Promise<AccountsRemoveResult | null> {
  const hostId = host.id.trim();
  if (!hostId || !accountId) return null;
  const key = `remove:${hostId}:${provider}:${accountId}`;
  currentBusyKey = key;
  currentFeedback = null;
  notify();
  try {
    const res = await rpcCall(
      hostId,
      "accounts.remove",
      { provider, accountId, allowActive },
      ACCOUNTS_RPC_TIMEOUT_MS,
    );
    bumpHostEpoch(hostId);
    const prev = hostEntries.get(hostId) ?? EMPTY_ENTRY;
    const mergedAccounts = mergeProviderAccounts(
      prev.accounts,
      attachHostIdentity(res.accounts ?? [], host),
      provider,
    );
    setHostEntry(hostId, {
      accounts: mergedAccounts,
      updatedAt: Date.now(),
      loading: false,
    });
    currentFeedback = res.ok
      ? { tone: "ok", text: "已移除该本地账号登记", at: Date.now() }
      : { tone: "error", text: res.error || "移除账号失败", at: Date.now() };
    return res;
  } catch (err) {
    currentFeedback = {
      tone: "error",
      text: `移除账号失败：${err instanceof Error ? err.message : String(err)}`,
      at: Date.now(),
    };
    return null;
  } finally {
    if (currentBusyKey === key) currentBusyKey = null;
    notify();
  }
}

function mergeProviderAccounts(
  existing: readonly RegisteredAccountView[],
  incoming: readonly RegisteredAccountView[],
  scopedProvider?: ManagedAccountProvider,
): RegisteredAccountView[] {
  if (!scopedProvider) return [...incoming];
  const kept = existing.filter((a) => a.provider !== scopedProvider);
  return [...kept, ...incoming];
}

/** Matches a UI provider group (`agy`, `google`, `claude`, `openai`, `codex`) to a managed account provider. */
export function resolveManagedProviderForGroup(
  providerKey: string,
  source?: string,
): ManagedAccountProvider | null {
  return normalizeManagedAccountProvider(source) ?? normalizeManagedAccountProvider(providerKey);
}

/** React hook subscribing to multi-host registered account snapshots. */
export function useMultiHostAccounts(hosts: readonly HostQuotaTarget[]): MultiHostAccountsSnapshot {
  const rev = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    () => revision,
    () => revision,
  );

  return useMemo(() => {
    void rev;
    const all: RegisteredAccountView[] = [];
    let loading = false;
    let anyLoaded = false;
    let updatedAt = 0;

    for (const h of hosts) {
      const entry = hostEntries.get(h.id);
      if (!entry) continue;
      if (entry.loading) loading = true;
      if (entry.updatedAt > 0) {
        anyLoaded = true;
        if (entry.updatedAt > updatedAt) updatedAt = entry.updatedAt;
      }
      for (const acct of entry.accounts) {
        all.push({
          ...acct,
          hostId: acct.hostId || h.id,
          hostName: acct.hostName || h.name,
        });
      }
    }

    return {
      accounts: all,
      loading,
      anyLoaded,
      updatedAt,
      busyKey: currentBusyKey,
      lastFeedback: currentFeedback,
    };
  }, [hosts, rev]);
}
