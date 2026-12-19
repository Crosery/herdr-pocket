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
  ManagedAccountProvider,
  RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { call } from "./relay";
import { useLive } from "./store";

export {
  formatMobileAccountQuotaMeta,
  groupRegisteredAccountsForMobile,
  resolveMobileManagedProvider,
} from "./mobileAccountRegistryModel";

export const MOBILE_ACCOUNTS_RPC_TIMEOUT_MS = 12_000;

export interface MobileAccountHostTarget {
  id: string;
  name: string;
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
  onAfterSwitch?: () => Promise<void>,
): MobileAccountRegistryState {
  const link = useLive((s) => s.link);
  const [accountsByHost, setAccountsByHost] = useState<Record<string, RegisteredAccountView[]>>({});
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const hostsSig = useMemo(
    () => onlineHosts.map((h) => `${h.id}:${h.name}`).join("|"),
    [onlineHosts],
  );

  const refresh = useCallback(
    async (forceRefresh = false) => {
      if (onlineHosts.length === 0) {
        setAccountsByHost({});
        return;
      }
      setLoading(true);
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
            next[item.value.hostId] = item.value.list;
          }
        }
        setAccountsByHost((prev) => ({ ...prev, ...next }));
      } finally {
        setLoading(false);
      }
    },
    [onlineHosts],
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
          setFeedback({ tone: "ok", text: "已原子切换账号并刷新额度" });
          if (onAfterSwitch) await onAfterSwitch();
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
    [onAfterSwitch, onlineHosts],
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
    [onlineHosts],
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
