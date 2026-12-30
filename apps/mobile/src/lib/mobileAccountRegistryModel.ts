/**
 * Pure, React-Native-free helper model for Mobile multi-host account registry grouping,
 * ID-strict host attribution, duplicate-name disambiguation, and quota/reset formatting.
 */

import {
  formatQuotaResetCountdown,
  normalizeManagedAccountProvider,
  type HostQuotaGroupBar,
  type HostQuotaProviderGroup,
  type ManagedAccountProvider,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";

const MOBILE_RESET_PAST_GRACE_MS = 60_000;
const PCT_MIN = 0;
const PCT_MAX = 100;

export interface MobileHostRef {
  id: string;
  name: string;
}

export type MobileQuotaGroupHostScope = Pick<
  HostQuotaProviderGroup,
  "hostId" | "hostName" | "hostNames"
> & {
  hostIds?: readonly string[];
  bars?: ReadonlyArray<Pick<HostQuotaGroupBar, "hostId" | "hostName" | "hostNames"> & { hostIds?: readonly string[] }>;
  secondaryBars?: ReadonlyArray<Pick<HostQuotaGroupBar, "hostId" | "hostName" | "hostNames"> & { hostIds?: readonly string[] }>;
};

export interface MobileCaptureTarget {
  hostId: string;
  label: string;
}

export interface MobileBlockingWindowCap {
  windowLabel: string;
  resetLabel: string;
  notice: string;
}

function shortMobileHostTag(hostId: string): string {
  const clean = hostId.trim();
  return clean.length <= 6 ? clean : clean.slice(-4);
}

/** Formats a percentage without rounding small non-zero fractions (e.g. `0.4%`) down to `0%`. */
export function formatMobilePctClean(pct: number): string {
  const clamped = Number.isFinite(pct) ? Math.max(PCT_MIN, Math.min(PCT_MAX, pct)) : 0;
  if (clamped > 0 && clamped < 0.1) return "<0.1%";
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

/** Appends a short deterministic host-ID suffix whenever multiple hosts share a display name. */
export function formatMobileDisambiguatedHostName(
  hostId: string,
  hostName: string,
  onlineHosts: readonly MobileHostRef[],
): string {
  const cleanId = hostId.trim();
  const cleanName = hostName.trim();
  if (!cleanName) return cleanId;
  const idsWithName = new Set<string>();
  for (const h of onlineHosts) {
    if (h.name.trim() === cleanName) idsWithName.add(h.id.trim());
  }
  if (cleanId && idsWithName.size > 1) {
    return `${cleanName} (#${shortMobileHostTag(cleanId)})`;
  }
  return cleanName;
}

/**
 * Resolves the authoritative set of `hostId`s represented by a provider quota group in
 * deterministic ID order (prefers protocol `hostIds[]`; falls back to unique-only host names).
 */
export function resolveMobileGroupHostIds(
  group: MobileQuotaGroupHostScope,
  onlineHosts?: readonly MobileHostRef[],
): string[] {
  const ids: string[] = [];
  const addId = (raw?: string) => {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (id && !ids.includes(id)) ids.push(id);
  };
  const hasProtocolHostIds =
    (Array.isArray(group.hostIds) && group.hostIds.length > 0) ||
    Boolean(group.bars?.some((b) => Array.isArray(b.hostIds) && b.hostIds.length > 0));

  if (Array.isArray(group.hostIds)) {
    for (const id of group.hostIds) addId(id);
  }
  if (Array.isArray(group.bars)) {
    for (const bar of group.bars) {
      if (Array.isArray(bar.hostIds)) {
        for (const id of bar.hostIds) addId(id);
      }
      addId(bar.hostId);
    }
  }
  if (Array.isArray(group.secondaryBars)) {
    for (const bar of group.secondaryBars) {
      if (Array.isArray(bar.hostIds)) {
        for (const id of bar.hostIds) addId(id);
      }
      addId(bar.hostId);
    }
  }
  addId(group.hostId);

  if (!hasProtocolHostIds && onlineHosts && onlineHosts.length > 0) {
    const countByName = new Map<string, number>();
    const idByName = new Map<string, string>();
    for (const h of onlineHosts) {
      const n = h.name.trim();
      if (!n) continue;
      countByName.set(n, (countByName.get(n) ?? 0) + 1);
      idByName.set(n, h.id.trim());
    }
    const rawNames = group.hostNames?.length ? group.hostNames : group.hostName ? [group.hostName] : [];
    for (const rawName of rawNames) {
      const n = rawName.trim();
      if (n && countByName.get(n) === 1) {
        addId(idByName.get(n));
      }
    }
  }

  return ids.sort((a, b) => a.localeCompare(b));
}

/** Filters registered accounts belonging to a Mobile provider quota card strictly by `hostId`. */
export function filterMobileAccountsForGroup(
  providerAccounts: readonly RegisteredAccountView[],
  group: MobileQuotaGroupHostScope,
  onlineHosts?: readonly MobileHostRef[],
): RegisteredAccountView[] {
  const hostIds = new Set(resolveMobileGroupHostIds(group, onlineHosts));
  return providerAccounts.filter((acct) => {
    const acctHostId = typeof acct.hostId === "string" ? acct.hostId.trim() : "";
    if (hostIds.size > 0) {
      return Boolean(acctHostId && hostIds.has(acctHostId));
    }
    return true;
  });
}

/** Resolves deterministic per-host capture targets so multi-host cards never drift by sample recency. */
export function resolveMobileGroupCaptureTargets(
  group: MobileQuotaGroupHostScope,
  onlineHosts: readonly MobileHostRef[],
): MobileCaptureTarget[] {
  const hostById = new Map(onlineHosts.map((h) => [h.id.trim(), h] as const));
  const ids = resolveMobileGroupHostIds(group, onlineHosts);
  const targets: MobileCaptureTarget[] = [];
  for (const id of ids) {
    const host = hostById.get(id);
    if (host) {
      targets.push({
        hostId: host.id,
        label: formatMobileDisambiguatedHostName(host.id, host.name, onlineHosts),
      });
    }
  }
  if (targets.length === 0 && onlineHosts.length === 1) {
    const single = onlineHosts[0]!;
    targets.push({
      hostId: single.id,
      label: formatMobileDisambiguatedHostName(single.id, single.name, onlineHosts),
    });
  }
  return targets;
}

/** Resolves deterministic, duplicate-safe host labels for a Mobile provider quota card header. */
export function resolveMobileGroupHostLabels(
  group: MobileQuotaGroupHostScope,
  onlineHosts: readonly MobileHostRef[],
): string[] {
  const hostById = new Map(onlineHosts.map((h) => [h.id.trim(), h] as const));
  const ids = resolveMobileGroupHostIds(group, onlineHosts);
  if (ids.length > 0) {
    return ids.map((id) => {
      const host = hostById.get(id);
      const rawName = host?.name || (ids.length === 1 ? group.hostName || "" : "") || id;
      return formatMobileDisambiguatedHostName(id, rawName, onlineHosts);
    });
  }
  const names = group.hostNames?.length ? group.hostNames : group.hostName ? [group.hostName] : [];
  return [...names].sort((a, b) => a.localeCompare(b));
}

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

/**
 * Computes a live bar reset label from `bar.resetAt` against `nowMs` so past-due reset
 * timestamps (e.g. 1h ago) never show a stale "即将重置" label.
 */
export function resolveMobileBarResetLabel(
  bar: Pick<HostQuotaGroupBar, "resetAt" | "resetText"> & { resetElapsed?: boolean },
  nowMs: number = Date.now(),
): string {
  if (bar.resetElapsed === true) {
    return "已过重置 · 待刷新";
  }
  if (typeof bar.resetAt === "number" && Number.isFinite(bar.resetAt) && bar.resetAt > 0) {
    if (nowMs >= bar.resetAt + MOBILE_RESET_PAST_GRACE_MS) {
      return "已过重置 · 待刷新";
    }
    const live = formatQuotaResetCountdown(bar.resetAt, nowMs);
    if (!live) return "";
    return live === "即将重置" ? "即将重置" : `${live} 后重置`;
  }
  const clean = typeof bar.resetText === "string" ? bar.resetText.trim() : "";
  if (!clean) return "";
  return clean === "即将重置" ? "即将重置" : `${clean} 后重置`;
}

/**
 * Detects when an exhausted longer window (e.g. 7d weekly at 0%) effectively limits a shorter
 * window (e.g. 5h session at 90%), consuming protocol `constrainedByLabel`/`constrainedUntilAt`
 * first and falling back to sibling bar inspection.
 */
export function resolveMobileBlockingLongerWindowCap(
  bar: Pick<HostQuotaGroupBar, "remainPct" | "windowMinutes" | "label" | "windowShort"> & {
    effectiveRemainPct?: number;
    constrainedByLabel?: string;
    constrainedUntilAt?: number;
  },
  siblingBars: readonly HostQuotaGroupBar[],
  nowMs: number = Date.now(),
): MobileBlockingWindowCap | null {
  if (bar.remainPct <= 0) return null;
  if (
    (typeof bar.constrainedByLabel === "string" && bar.constrainedByLabel.trim()) ||
    (typeof bar.effectiveRemainPct === "number" && bar.effectiveRemainPct <= 0)
  ) {
    const windowLabel = (bar.constrainedByLabel || "周额度").trim();
    const resetLabel =
      typeof bar.constrainedUntilAt === "number" && Number.isFinite(bar.constrainedUntilAt) && bar.constrainedUntilAt > 0
        ? resolveMobileBarResetLabel({ resetAt: bar.constrainedUntilAt, resetText: "" }, nowMs)
        : "";
    return {
      windowLabel,
      resetLabel,
      notice: `受 ${windowLabel} 耗尽限制${resetLabel ? ` · ${resetLabel}` : ""}`,
    };
  }
  if (typeof bar.windowMinutes !== "number" || !Number.isFinite(bar.windowMinutes) || bar.windowMinutes <= 0) {
    return null;
  }
  let blocker: HostQuotaGroupBar | null = null;
  for (const other of siblingBars) {
    if (other === bar || other.remainPct > 0) continue;
    if (
      typeof other.windowMinutes !== "number" ||
      !Number.isFinite(other.windowMinutes) ||
      other.windowMinutes <= bar.windowMinutes
    ) {
      continue;
    }
    if (typeof other.resetAt === "number" && other.resetAt > 0 && nowMs >= other.resetAt + MOBILE_RESET_PAST_GRACE_MS) {
      continue;
    }
    if (
      !blocker ||
      (other.resetAt ?? 0) > (blocker.resetAt ?? 0) ||
      ((other.resetAt ?? 0) === (blocker.resetAt ?? 0) && (other.windowMinutes ?? 0) > (blocker.windowMinutes ?? 0))
    ) {
      blocker = other;
    }
  }
  if (!blocker) return null;
  const windowLabel = (blocker.windowShort || blocker.label || "长周期").trim();
  const resetLabel = resolveMobileBarResetLabel(blocker, nowMs);
  return {
    windowLabel,
    resetLabel,
    notice: `受 ${windowLabel} 耗尽限制${resetLabel ? ` · ${resetLabel}` : ""}`,
  };
}

/**
 * Honest subtitle for an uncovered registered-account card: strictly separates lack of live
 * telemetry from whether any switchable standby slot actually exists.
 */
export function formatUncoveredMobileGroupSubtitle(
  accounts: readonly (RegisteredAccountView & { slotAvailable?: boolean })[],
): string {
  const standbys = accounts.filter((a) => !a.isActive);
  const switchableStandbyCount = standbys.filter((a) => a.switchable && a.slotAvailable !== false).length;
  if (switchableStandbyCount > 0) {
    return `暂无实时额度 · ${switchableStandbyCount} 个可用备用`;
  }
  if (standbys.length === 0) {
    return "暂无实时额度 · 仅当前账号，暂无备用";
  }
  if (standbys.some((a) => a.status === "signed_out")) {
    return "暂无实时额度 · 备用账号已退出登录";
  }
  if (standbys.some((a) => a.status === "expired")) {
    return "暂无实时额度 · 备用凭证已过期";
  }
  return "暂无实时额度 · 无可用备用槽位，请重新登记";
}

/** Explicit non-empty reason label when a standby account cannot currently be switched. */
export function formatMobileAccountDisabledReason(
  account: Pick<RegisteredAccountView, "isActive" | "switchable" | "status"> & { slotAvailable?: boolean },
): string {
  if (account.isActive || (account.switchable && account.slotAvailable !== false)) return "";
  if (account.status === "signed_out") return "";
  return "无可用槽位";
}

/**
 * Zero-emoji summary formatter for a registered account's credential, rate-limit, quota,
 * and reset/retry countdown axes (never leaks cached percentages for signed-out/429 rows
 * and never rounds sub-percent values like `0.4%` down to `0%`).
 */
export function formatMobileAccountQuotaMeta(
  account: Pick<RegisteredAccountView, "status" | "primaryRemainPct" | "primaryResetAt" | "resetAt"> &
    Partial<Pick<RegisteredAccountView, "statusNote" | "switchable" | "isActive">> & {
      retryAfterUntilMs?: number;
      slotAvailable?: boolean;
      resetElapsed?: boolean;
    },
  nowMs: number = Date.now(),
): { remainLabel: string; resetLabel: string } {
  const note = account.statusNote ?? "";
  const retryUntil =
    typeof account.retryAfterUntilMs === "number" && Number.isFinite(account.retryAfterUntilMs) && account.retryAfterUntilMs > 0
      ? account.retryAfterUntilMs
      : undefined;
  const isRateLimited = /429|限流/.test(note) || (retryUntil !== undefined && retryUntil > nowMs);
  const targetTs = account.primaryResetAt ?? account.resetAt;
  const effectiveTs = isRateLimited ? (retryUntil ?? targetTs) : targetTs;
  const hasTs = typeof effectiveTs === "number" && Number.isFinite(effectiveTs) && effectiveTs > 0;
  const isPastGrace = hasTs && nowMs >= effectiveTs + MOBILE_RESET_PAST_GRACE_MS;
  const rawCountdown = hasTs ? formatQuotaResetCountdown(effectiveTs, nowMs) : "";

  const formatWindowReset = (): string => {
    if (!hasTs) return "";
    if (isPastGrace || account.resetElapsed === true) return "已过重置 · 待刷新";
    if (!rawCountdown) return "";
    return rawCountdown === "即将重置" ? "即将重置" : `${rawCountdown} 后重置`;
  };

  if (account.status === "expired") {
    return { remainLabel: "已过期", resetLabel: formatWindowReset() };
  }
  if (isRateLimited) {
    const retryLabel = !hasTs
      ? ""
      : isPastGrace
        ? "可重试"
        : rawCountdown === "即将重置"
          ? "即将重试"
          : rawCountdown
            ? `${rawCountdown} 后重试`
            : "";
    return { remainLabel: "限流中 (429)", resetLabel: retryLabel };
  }
  if (account.status === "signed_out") {
    return { remainLabel: "已退出登录", resetLabel: "" };
  }
  if (account.status === "error") {
    return { remainLabel: "探测异常", resetLabel: formatWindowReset() };
  }
  if (
    account.status === "cooldown" ||
    account.status === "exhausted" ||
    (typeof account.primaryRemainPct === "number" && account.primaryRemainPct <= 0)
  ) {
    return { remainLabel: "已用完", resetLabel: formatWindowReset() };
  }
  if (typeof account.primaryRemainPct === "number" && Number.isFinite(account.primaryRemainPct)) {
    return {
      remainLabel: `剩 ${formatMobilePctClean(account.primaryRemainPct)}`,
      resetLabel: formatWindowReset(),
    };
  }
  if (account.status === "ok" && (account.resetElapsed === true || note.includes("已过重置"))) {
    const slotMissing = account.slotAvailable === false || account.switchable === false;
    return {
      remainLabel: slotMissing
        ? "已过重置 · 无可用槽位"
        : account.isActive
          ? "已过重置 · 待刷新"
          : "已过重置",
      resetLabel: "",
    };
  }
  return { remainLabel: "待检测", resetLabel: formatWindowReset() };
}
