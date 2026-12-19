/**
 * Pure, React-Native-free helper model for Mobile multi-host account registry grouping
 * and quota/reset countdown formatting.
 */

import {
  formatQuotaResetCountdown,
  normalizeManagedAccountProvider,
  type ManagedAccountProvider,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";

/** Matches a provider group to a managed multi-account provider key (`claude` | `codex` | `google`). */
export function resolveMobileManagedProvider(
  providerKey: string,
  source?: string,
): ManagedAccountProvider | null {
  return normalizeManagedAccountProvider(source) ?? normalizeManagedAccountProvider(providerKey);
}

/** Groups registered accounts by managed provider (active first, then highest remaining quota). */
export function groupRegisteredAccountsForMobile(
  accounts: readonly RegisteredAccountView[],
): Map<ManagedAccountProvider, RegisteredAccountView[]> {
  const map = new Map<ManagedAccountProvider, RegisteredAccountView[]>();
  for (const acct of accounts) {
    const list = map.get(acct.provider);
    if (list) list.push(acct);
    else map.set(acct.provider, [acct]);
  }
  for (const list of map.values()) {
    list.sort(
      (a, b) =>
        Number(b.isActive) - Number(a.isActive) ||
        (b.primaryRemainPct ?? -1) - (a.primaryRemainPct ?? -1) ||
        b.lastSeenAt - a.lastSeenAt,
    );
  }
  return map;
}

/** Zero-emoji summary formatter for a registered account's remaining quota & reset countdown. */
export function formatMobileAccountQuotaMeta(
  account: Pick<RegisteredAccountView, "status" | "primaryRemainPct" | "primaryResetAt" | "resetAt">,
  nowMs: number = Date.now(),
): { remainLabel: string; resetLabel: string } {
  const remainLabel =
    account.status === "expired"
      ? "已过期"
      : typeof account.primaryRemainPct === "number"
        ? account.primaryRemainPct <= 0
          ? "已用完"
          : `剩 ${Math.round(account.primaryRemainPct)}%`
        : "待检测";
  const resetText = formatQuotaResetCountdown(account.primaryResetAt ?? account.resetAt, nowMs);
  const resetLabel = !resetText
    ? ""
    : resetText === "即将重置"
      ? "即将重置"
      : `${resetText} 后重置`;
  return { remainLabel, resetLabel };
}
