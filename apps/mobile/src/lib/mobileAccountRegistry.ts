/**
 * Mobile multi-host local account registry controller & pure presentation helpers.
 *
 * Calls the same zero-secret host-direct `accounts.list`, `accounts.capture`,
 * `accounts.switch`, and `accounts.remove` RPCs as Desktop/HarmonyOS so users
 * can monitor standby reset countdowns and switch host accounts with 1 tap.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AccountsListResult,
  AccountSwitchResult,
  HostQuotaProviderGroup,
  HostQuotasResult,
  ManagedAccountProvider,
  RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { call } from "./relay";
import { useLive } from "./store";
import {
  filterMobileAccountsForGroup,
  formatMobileAccountDisabledReason,
  formatMobileAccountQuotaMeta,
  formatMobileDisambiguatedHostName,
  formatMobilePctClean,
  formatUncoveredMobileGroupSubtitle,
  groupRegisteredAccountsForMobile,
  resolveMobileBarResetLabel,
  resolveMobileBlockingLongerWindowCap,
  resolveMobileGroupCaptureTargets,
  resolveMobileGroupHostIds,
  resolveMobileGroupHostLabels,
  resolveMobileManagedProvider,
  type MobileCaptureTarget,
} from "./mobileAccountRegistryModel";

export {
  filterMobileAccountsForGroup,
  formatMobileAccountDisabledReason,
  formatMobileAccountQuotaMeta,
  formatMobileDisambiguatedHostName,
  formatMobilePctClean,
  formatUncoveredMobileGroupSubtitle,
  groupRegisteredAccountsForMobile,
  resolveMobileBarResetLabel,
  resolveMobileBlockingLongerWindowCap,
  resolveMobileGroupCaptureTargets,
  resolveMobileGroupHostIds,
  resolveMobileGroupHostLabels,
  resolveMobileManagedProvider,
  type MobileCaptureTarget,
};

export const MOBILE_ACCOUNTS_RPC_TIMEOUT_MS = 12_000;

export interface MobileAccountHostTarget {
  id: string;
  name: string;
}

export interface MobileQuotaRefreshResult {
  ok: boolean;
  failedHosts: string[];
  error?: string;
}

export type MobileAfterSwitchHandler = (
  hostId: string,
  provider: ManagedAccountProvider,
) => Promise<MobileQuotaRefreshResult | void>;

export interface MobileStandbyAccountGroup {
  key: string;
  hostId: string;
  hostName: string;
  provider: ManagedAccountProvider;
  title: string;
  accounts: RegisteredAccountView[];
}

const MANAGED_PROVIDER_TITLES: Record<ManagedAccountProvider, string> = {
  claude: "Claude",
  codex: "Codex",
  google: "Google",
};

/**
 * Strips cached quota bars & subscription account entries for one managed provider on a host
 * so switching accounts NEVER leaks the previous account's stale percentage under the new account.
 */
export function stripHostProviderQuotaSnapshot(
  snap: HostQuotasResult | undefined,
  provider: ManagedAccountProvider,
): HostQuotasResult | undefined {
  if (!snap) return snap;
  return {
    ...snap,
    quotas: (snap.quotas ?? []).filter((q) => resolveMobileManagedProvider(q.provider, q.source) !== provider),
    accounts: (snap.accounts ?? []).filter((a) => resolveMobileManagedProvider(a.provider, a.source) !== provider),
    ...(Array.isArray(snap.sources)
      ? { sources: snap.sources.filter((s) => resolveMobileManagedProvider(s, s) !== provider) }
      : {}),
  };
}

/**
 * Collects registered `(hostId, provider)` account groups that have NO live `ProviderQuotaCard`
 * (e.g. active account expired with 0 bars, or quota refresh timed out) so standby accounts
 * remain 1-tap switchable at all times.
 */
export function collectUncoveredMobileAccountGroups(
  groups: readonly HostQuotaProviderGroup[],
  accounts: readonly RegisteredAccountView[],
  onlineHosts: readonly MobileAccountHostTarget[],
): MobileStandbyAccountGroup[] {
  if (accounts.length === 0) return [];
  const covered = new Set<string>();
  for (const g of groups) {
    const managed = resolveMobileManagedProvider(g.providerKey, g.source);
    if (!managed) continue;
    const hostIds = resolveMobileGroupHostIds(g, onlineHosts);
    if (hostIds.length > 0) {
      for (const id of hostIds) covered.add(`${id}:${managed}`);
    } else if (!g.hostName && !(g.hostNames && g.hostNames.length > 0)) {
      covered.add(`*:${managed}`);
    }
  }

  const hostNameById = new Map(onlineHosts.map((h) => [h.id, h.name] as const));
  const fallbackHostId = onlineHosts[0]?.id ?? "";
  const buckets = new Map<string, { hostId: string; hostName: string; provider: ManagedAccountProvider; accounts: RegisteredAccountView[] }>();

  for (const acct of accounts) {
    const hostId = acct.hostId || fallbackHostId;
    if (covered.has(`${hostId}:${acct.provider}`) || covered.has(`*:${acct.provider}`)) continue;
    const key = `${hostId}:${acct.provider}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.accounts.push(acct);
    } else {
      const rawHostName = acct.hostName || hostNameById.get(hostId) || hostId;
      buckets.set(key, {
        hostId,
        hostName: formatMobileDisambiguatedHostName(hostId, rawHostName, onlineHosts),
        provider: acct.provider,
        accounts: [acct],
      });
    }
  }

  const out: MobileStandbyAccountGroup[] = [];
  for (const [key, b] of buckets) {
    const sorted = groupRegisteredAccountsForMobile(b.accounts).get(b.provider) ?? b.accounts;
    out.push({
      key,
      hostId: b.hostId,
      hostName: b.hostName,
      provider: b.provider,
      title: MANAGED_PROVIDER_TITLES[b.provider] ?? b.provider,
      accounts: sorted,
    });
  }
  return out;
}

/** Formats honest post-switch feedback reflecting whether the follow-up quota refresh actually succeeded. */
export function formatMobileSwitchRefreshFeedback(
  outcome: MobileQuotaRefreshResult | void,
): { tone: "ok" | "error"; text: string } {
  if (!outcome || outcome.ok) {
    return { tone: "ok", text: "已原子切换账号并刷新额度" };
  }
  const err = outcome.error ?? "";
  if (/timeout|timed out|超时|abort/i.test(err)) {
    return { tone: "error", text: "已切换账号，但额度刷新超时，请稍后重试" };
  }
  return { tone: "error", text: "已切换账号，但额度刷新失败，请稍后重试" };
}

export interface MobileAccountRegistryState {
  accounts: RegisteredAccountView[];
  loading: boolean;
  busyKey: string | null;
  feedback: { tone: "ok" | "error"; text: string } | null;
  refresh: (forceRefresh?: boolean) => Promise<void>;
  capture: (hostId: string, provider?: ManagedAccountProvider) => Promise<void>;
  switchAccount: (hostId: string, provider: ManagedAccountProvider, accountId: string) => Promise<AccountSwitchResult | null>;
  removeAccount: (hostId: string, provider: ManagedAccountProvider, accountId: string, allowActive?: boolean) => Promise<void>;
  clearFeedback: () => void;
}

/**
 * Foreground-only React hook fetching and mutating host-local registered accounts
 * when `MobileQuotasModal` is open. Zero idle background polling.
 */
export function useMobileAccountRegistry(
  onlineHosts: readonly MobileAccountHostTarget[],
  active: boolean,
  onAfterSwitch?: MobileAfterSwitchHandler,
): MobileAccountRegistryState {
  const link = useLive((s) => s.link);
  const [accountsByHost, setAccountsByHost] = useState<Record<string, RegisteredAccountView[]>>({});
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [fence] = useState(() => ({
    listGen: 0,
    hostGen: {} as Record<string, number>,
    inFlightKey: null as string | null,
    inFlightPromise: null as Promise<void> | null,
  }));

  const hostsSig = useMemo(
    () => onlineHosts.map((h) => `${h.id}:${h.name}`).join("|"),
    [onlineHosts],
  );

  const refresh = useCallback(
    async (forceRefresh = false) => {
      if (onlineHosts.length === 0) {
        fence.listGen += 1;
        setAccountsByHost({});
        return;
      }
      if (!forceRefresh && fence.inFlightPromise && fence.inFlightKey === hostsSig) {
        return fence.inFlightPromise;
      }
      const reqListGen = ++fence.listGen;
      const hostGenBefore: Record<string, number> = {};
      for (const host of onlineHosts) hostGenBefore[host.id] = fence.hostGen[host.id] ?? 0;
      setLoading(true);
      let run!: Promise<void>;
      run = (async () => {
        try {
          const settled = await Promise.allSettled(
            onlineHosts.map(async (host) => {
              const res: AccountsListResult = await call(
                host.id,
                "accounts.list",
                forceRefresh ? { forceRefresh: true } : {},
                MOBILE_ACCOUNTS_RPC_TIMEOUT_MS,
              );
              const list = (Array.isArray(res?.accounts) ? res.accounts : []).map((a) => ({
                ...a,
                hostId: a.hostId || host.id,
                hostName: a.hostName || host.name,
              }));
              return { hostId: host.id, list };
            }),
          );
          const next: Record<string, RegisteredAccountView[]> = {};
          for (const item of settled) {
            if (item.status === "fulfilled") {
              const hid = item.value.hostId;
              if (fence.listGen !== reqListGen || (fence.hostGen[hid] ?? 0) !== (hostGenBefore[hid] ?? 0)) {
                continue;
              }
              next[hid] = item.value.list;
            }
          }
          if (Object.keys(next).length > 0) {
            setAccountsByHost((prev) => ({ ...prev, ...next }));
          }
        } finally {
          if (fence.listGen === reqListGen) setLoading(false);
          if (fence.inFlightPromise === run) {
            fence.inFlightPromise = null;
            fence.inFlightKey = null;
          }
        }
      })();
      if (!forceRefresh) {
        fence.inFlightKey = hostsSig;
        fence.inFlightPromise = run;
      }
      return run;
    },
    [fence, hostsSig, onlineHosts],
  );

  useEffect(() => {
    if (!active || link !== "online") return;
    void refresh(false);
  }, [active, hostsSig, link, refresh]);

  const capture = useCallback(
    async (hostId: string, provider?: ManagedAccountProvider) => {
      const key = `capture:${hostId}:${provider ?? "all"}`;
      setBusyKey(key);
      setFeedback(null);
      try {
        const res = await call(
          hostId,
          "accounts.capture",
          provider ? { provider } : {},
          MOBILE_ACCOUNTS_RPC_TIMEOUT_MS,
        );
        const hostName = onlineHosts.find((h) => h.id === hostId)?.name ?? hostId;
        fence.hostGen[hostId] = (fence.hostGen[hostId] ?? 0) + 1;
        fence.listGen += 1;
        const incoming = (res.accounts ?? []).map((a) => ({
          ...a,
          hostId: a.hostId || hostId,
          hostName: a.hostName || hostName,
        }));
        setAccountsByHost((prev) => {
          const cur = prev[hostId] ?? [];
          const merged = provider
            ? [...cur.filter((a) => a.provider !== provider), ...incoming]
            : incoming;
          return { ...prev, [hostId]: merged };
        });
        const count = res.captured?.length ?? 0;
        setFeedback(
          count > 0
            ? { tone: "ok", text: `已登记 ${count} 个活跃账号` }
            : { tone: "error", text: "未检测到可登记的活跃 OAuth 登录态" },
        );
      } catch (err) {
        setFeedback({
          tone: "error",
          text: `登记失败：${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        setBusyKey(null);
      }
    },
    [onlineHosts],
  );

  const switchAccount = useCallback(
    async (
      hostId: string,
      provider: ManagedAccountProvider,
      accountId: string,
    ): Promise<AccountSwitchResult | null> => {
      const key = `switch:${hostId}:${provider}:${accountId}`;
      setBusyKey(key);
      setFeedback(null);
      try {
        const res = await call(
          hostId,
          "accounts.switch",
          { provider, accountId },
          MOBILE_ACCOUNTS_RPC_TIMEOUT_MS,
        );
        const hostName = onlineHosts.find((h) => h.id === hostId)?.name ?? hostId;
        const switchGen = (fence.hostGen[hostId] ?? 0) + 1;
        fence.hostGen[hostId] = switchGen;
        fence.listGen += 1;
        if (Array.isArray(res.accounts)) {
          const incoming = res.accounts.map((a) => ({
            ...a,
            hostId: a.hostId || hostId,
            hostName: a.hostName || hostName,
          }));
          setAccountsByHost((prev) => {
            const cur = prev[hostId] ?? [];
            return {
              ...prev,
              [hostId]: [...cur.filter((a) => a.provider !== provider), ...incoming],
            };
          });
        }
        if (res.ok) {
          let refreshOutcome: MobileQuotaRefreshResult | void = { ok: true, failedHosts: [] };
          if (onAfterSwitch) {
            try {
              refreshOutcome = await onAfterSwitch(hostId, provider);
            } catch (err) {
              refreshOutcome = {
                ok: false,
                failedHosts: [hostId],
                error: err instanceof Error ? err.message : String(err),
              };
            }
          }
          if ((fence.hostGen[hostId] ?? 0) === switchGen) {
            setFeedback(formatMobileSwitchRefreshFeedback(refreshOutcome));
          }
        } else {
          setFeedback({
            tone: "error",
            text: res.error || (res.rolledBack ? "切换失败，已自动回滚" : "切换账号失败"),
          });
        }
        return res;
      } catch (err) {
        setFeedback({
          tone: "error",
          text: `切换失败：${err instanceof Error ? err.message : String(err)}`,
        });
        return null;
      } finally {
        setBusyKey(null);
      }
    },
    [fence, onAfterSwitch, onlineHosts],
  );

  const removeAccount = useCallback(
    async (
      hostId: string,
      provider: ManagedAccountProvider,
      accountId: string,
      allowActive = false,
    ) => {
      const key = `remove:${hostId}:${provider}:${accountId}`;
      setBusyKey(key);
      setFeedback(null);
      try {
        const res = await call(
          hostId,
          "accounts.remove",
          { provider, accountId, allowActive },
          MOBILE_ACCOUNTS_RPC_TIMEOUT_MS,
        );
        const hostName = onlineHosts.find((h) => h.id === hostId)?.name ?? hostId;
        fence.hostGen[hostId] = (fence.hostGen[hostId] ?? 0) + 1;
        fence.listGen += 1;
        const incoming = (res.accounts ?? []).map((a) => ({
          ...a,
          hostId: a.hostId || hostId,
          hostName: a.hostName || hostName,
        }));
        setAccountsByHost((prev) => {
          const cur = prev[hostId] ?? [];
          return {
            ...prev,
            [hostId]: [...cur.filter((a) => a.provider !== provider), ...incoming],
          };
        });
        setFeedback(
          res.ok
            ? { tone: "ok", text: "已移除本地账号登记" }
            : { tone: "error", text: res.error || "移除失败" },
        );
      } catch (err) {
        setFeedback({
          tone: "error",
          text: `移除失败：${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        setBusyKey(null);
      }
    },
    [fence, onlineHosts],
  );

  const accounts = useMemo(() => {
    const out: RegisteredAccountView[] = [];
    for (const host of onlineHosts) {
      const list = accountsByHost[host.id];
      if (list) out.push(...list);
    }
    return out;
  }, [accountsByHost, onlineHosts]);

  return {
    accounts,
    loading,
    busyKey,
    feedback,
    refresh,
    capture,
    switchAccount,
    removeAccount,
    clearFeedback: () => setFeedback(null),
  };
}
