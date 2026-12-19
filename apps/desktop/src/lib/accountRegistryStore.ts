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
import { fetchMultiHostQuotas, type HostQuotaTarget } from "./hostQuotasStore";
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
const listeners = new Set<() => void>();
let revision = 0;
let currentBusyKey: string | null = null;
let currentFeedback: { tone: "ok" | "error"; text: string; at: number } | null = null;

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

export function resetAccountRegistryStoreForTest(): void {
  hostEntries.clear();
  inFlightReads.clear();
  currentBusyKey = null;
  currentFeedback = null;
  notify();
}

/** Single-flight foreground reader for one host's non-secret registered accounts. */
export async function fetchHostAccounts(
  host: HostQuotaTarget,
  opts?: { forceRefresh?: boolean; sweepStandby?: boolean },
): Promise<HostAccountRegistryEntry> {
  const hostId = host.id.trim();
  if (!hostId) return EMPTY_ENTRY;

  const existing = inFlightReads.get(hostId);
  if (existing && !opts?.forceRefresh) {
    return existing;
  }

  const prev = hostEntries.get(hostId) ?? EMPTY_ENTRY;
  setHostEntry(hostId, { ...prev, loading: true, error: undefined });

  let job!: Promise<HostAccountRegistryEntry>;
  job = (async (): Promise<HostAccountRegistryEntry> => {
    try {
      const res: AccountsListResult = await rpcCall(
        hostId,
        "accounts.list",
        {
          ...(opts?.forceRefresh ? { forceRefresh: true } : {}),
          ...(opts?.sweepStandby === false ? { sweepStandby: false } : {}),
        },
        ACCOUNTS_RPC_TIMEOUT_MS,
      );
      const next: HostAccountRegistryEntry = {
        accounts: attachHostIdentity(Array.isArray(res?.accounts) ? res.accounts : [], host),
        updatedAt: typeof res?.updatedAt === "number" && res.updatedAt > 0 ? res.updatedAt : Date.now(),
        loading: false,
      };
      setHostEntry(hostId, next);
      return next;
    } catch (err) {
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

  inFlightReads.set(hostId, job);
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

/** Executes 4-step atomic fast switch on `host` and immediately refreshes that host's live quotas. */
export async function switchHostAccount(
  host: HostQuotaTarget,
  provider: ManagedAccountProvider,
  accountId: string,
): Promise<AccountSwitchResult | null> {
  const hostId = host.id.trim();
  if (!hostId || !accountId) return null;
  const key = `switch:${hostId}:${provider}:${accountId}`;
  currentBusyKey = key;
  currentFeedback = null;
  notify();
  try {
    const res = await rpcCall(
      hostId,
      "accounts.switch",
      { provider, accountId },
      ACCOUNTS_RPC_TIMEOUT_MS,
    );
    const prev = hostEntries.get(hostId) ?? EMPTY_ENTRY;
    if (Array.isArray(res.accounts)) {
      const mergedAccounts = mergeProviderAccounts(
        prev.accounts,
        attachHostIdentity(res.accounts, host),
        provider,
      );
      setHostEntry(hostId, {
        accounts: mergedAccounts,
        updatedAt: Date.now(),
        loading: false,
      });
    }
    if (res.ok) {
      currentFeedback = { tone: "ok", text: "账号已原子切换，正在刷新实时额度", at: Date.now() };
      void fetchMultiHostQuotas([host], { forceRefresh: true });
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
