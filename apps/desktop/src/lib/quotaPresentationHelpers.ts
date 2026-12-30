/**
 * Pure presentation, strict device-account attribution, live reset countdown,
 * circuit-breaker recovery, and post-switch probe summary helpers for Quotas UI.
 */

import {
  formatQuotaResetCountdown,
  normalizeManagedAccountProvider,
  type AgentQuotaBar,
  type HostQuotaGroupBar,
  type HostQuotaProviderGroup,
  type HostQuotasResult,
  type ManagedAccountProvider,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import type { HostQuotaTarget } from "./hostQuotasStore";
import { fmtPctClean } from "./turnTelemetry";

/** Sentinel filter representing all online hosts. */
export const QUOTAS_ALL_HOSTS_FILTER = "all";
/** Grace window (ms) past `resetAt` after which a bar is shown as reset awaiting refresh. */
const RESET_PAST_GRACE_MS = 60_000;
const BAR_TONE_BAD_BELOW_PCT = 20;
const BAR_TONE_WARN_BELOW_PCT = 50;

export interface RegisteredAccountDisplayState {
  badgeLabel: string;
  badgeTone: "mint" | "warn" | "blush" | "neutral";
  needsRecovery: boolean;
  recoveryLabel: string;
  resetCountdownLabel: string;
}

export interface OrphanProviderAccountGroup {
  key: string;
  provider: ManagedAccountProvider;
  title: string;
  brandProvider: string;
  hostId: string;
  hostName: string;
  accounts: RegisteredAccountView[];
}

export type QuotaGroupHostScope = Pick<
  HostQuotaProviderGroup,
  "hostId" | "hostName" | "hostNames"
> & {
  hostIds?: readonly string[];
  bars?: ReadonlyArray<Pick<HostQuotaGroupBar, "hostId" | "hostName" | "hostNames"> & { hostIds?: readonly string[] }>;
  secondaryBars?: ReadonlyArray<Pick<HostQuotaGroupBar, "hostId" | "hostName" | "hostNames"> & { hostIds?: readonly string[] }>;
};

export interface GroupCaptureTarget {
  host: HostQuotaTarget;
  label: string;
}

export interface GroupDisplayHostChip {
  key: string;
  label: string;
}

export type QuotaBarWithProtocolCaps = Pick<
  HostQuotaGroupBar,
  "remainPct" | "windowMinutes" | "label" | "windowShort" | "resetAt" | "resetText"
> & {
  resetElapsed?: boolean;
  effectiveRemainPct?: number;
  constrainedByLabel?: string;
  constrainedUntilAt?: number;
};

export type RegisteredAccountWithProtocolFields = Pick<
  RegisteredAccountView,
  "status" | "statusNote" | "primaryRemainPct" | "primaryResetAt" | "resetAt"
> &
  Partial<Pick<RegisteredAccountView, "switchable" | "isActive">> & {
    retryAfterUntilMs?: number;
    slotAvailable?: boolean;
    resetElapsed?: boolean;
  };

export interface BlockingLongerWindowCap {
  windowLabel: string;
  resetLabel: string;
  badgeLabel: string;
  notice: string;
}

const MANAGED_PROVIDER_META: Readonly<Record<ManagedAccountProvider, { title: string; brandProvider: string }>> = {
  claude: { title: "Claude", brandProvider: "claude" },
  codex: { title: "Codex (OpenAI)", brandProvider: "openai" },
  google: { title: "Antigravity (Google)", brandProvider: "google" },
};

function shortHostTag(hostId: string): string {
  const clean = hostId.trim();
  return clean.length <= 6 ? clean : clean.slice(-4);
}

/**
 * Appends a short deterministic ID suffix whenever two or more hosts share the same display name,
 * so duplicate-named devices never collide visually or ambiguously in actions.
 */
export function formatDisambiguatedHostName(
  hostId: string,
  hostName: string,
  allHosts: readonly HostQuotaTarget[],
): string {
  const cleanId = hostId.trim();
  const cleanName = hostName.trim();
  if (!cleanName) return cleanId;
  const matchingIds = new Set<string>();
  for (const h of allHosts) {
    if (h.name.trim() === cleanName) matchingIds.add(h.id.trim());
  }
  if (cleanId && matchingIds.size > 1) {
    return `${cleanName} (#${shortHostTag(cleanId)})`;
  }
  return cleanName;
}

/**
 * Resolves the authoritative set of `hostId`s represented by a provider quota group, sorted
 * deterministically by ID (never by whichever host happened to win the latest sample).
 *
 * Uses protocol-supplied `hostIds[]` whenever present (zero name guessing). When rendering
 * snapshots without `hostIds[]`, only falls back to matching `hostNames` that uniquely identify
 * a single online host (never ambiguous duplicate host names).
 */
export function resolveGroupHostIds(
  group: QuotaGroupHostScope,
  onlineHosts?: readonly HostQuotaTarget[],
): string[] {
  const ids: string[] = [];
  const addId = (raw?: string) => {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (id && !ids.includes(id)) ids.push(id);
  };
  const allBars = [...(group.bars ?? []), ...(group.secondaryBars ?? [])];
  const hasProtocolHostIds =
    Boolean(group.hostIds?.length) || allBars.some((b) => Boolean(b.hostIds?.length));

  for (const id of group.hostIds ?? []) addId(id);
  for (const bar of allBars) {
    for (const id of bar.hostIds ?? []) addId(id);
    addId(bar.hostId);
  }
  addId(group.hostId);

  if (!hasProtocolHostIds && onlineHosts?.length) {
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
      if (n && countByName.get(n) === 1) addId(idByName.get(n));
    }
  }

  return ids.sort((a, b) => a.localeCompare(b));
}

/**
 * Resolves explicit, deterministically ordered per-host capture targets for a provider card so
 * merged multi-host cards never silently drift capture callbacks based on sample recency.
 */
export function resolveGroupCaptureTargets(
  group: QuotaGroupHostScope,
  hostById: ReadonlyMap<string, HostQuotaTarget>,
  usageHosts: readonly HostQuotaTarget[],
  allHosts: readonly HostQuotaTarget[] = usageHosts,
): GroupCaptureTarget[] {
  const targets = resolveGroupHostIds(group, allHosts)
    .map((id) => hostById.get(id))
    .filter((host): host is HostQuotaTarget => Boolean(host))
    .map((host) => ({ host, label: formatDisambiguatedHostName(host.id, host.name, allHosts) }));
  if (targets.length === 0 && usageHosts.length === 1) {
    const single = usageHosts[0]!;
    targets.push({ host: single, label: formatDisambiguatedHostName(single.id, single.name, allHosts) });
  }
  return targets;
}

/**
 * Resolves stable, duplicate-safe host chips for a quota card header in deterministic ID order.
 */
export function resolveGroupDisplayHostChips(
  group: QuotaGroupHostScope,
  hostById: ReadonlyMap<string, HostQuotaTarget>,
  allHosts: readonly HostQuotaTarget[],
): GroupDisplayHostChip[] {
  const ids = resolveGroupHostIds(group, allHosts);
  if (ids.length > 0) {
    return ids.map((id) => {
      const rawName = hostById.get(id)?.name || (ids.length === 1 ? group.hostName || "" : "") || id;
      return { key: id, label: formatDisambiguatedHostName(id, rawName, allHosts) };
    });
  }
  const names = group.hostNames?.length ? group.hostNames : group.hostName ? [group.hostName] : [];
  return [...names].sort((a, b) => a.localeCompare(b)).map((n) => ({ key: n, label: n }));
}

function normalizeAccountForTrayDisplay(
  acct: RegisteredAccountView & { slotAvailable?: boolean; resetElapsed?: boolean },
  onlineHosts?: readonly HostQuotaTarget[],
): RegisteredAccountView {
  let nextHostName = acct.hostName;
  if (onlineHosts && onlineHosts.length > 0 && acct.hostId) {
    const baseName = acct.hostName || onlineHosts.find((h) => h.id === acct.hostId)?.name || acct.hostId;
    nextHostName = formatDisambiguatedHostName(acct.hostId, baseName, onlineHosts);
  }
  let nextNote = acct.statusNote;
  const slotMissing = acct.slotAvailable === false || (!acct.switchable && acct.status !== "signed_out");
  const notePromisesSwitch = typeof nextNote === "string" && /可切换|可直接切换/.test(nextNote);
  if (slotMissing) {
    if (notePromisesSwitch) {
      nextNote = nextNote!.includes("已过重置") || acct.resetElapsed
        ? "已过重置时间 · 本机缺少切换槽位，请重新登记"
        : "本机缺少切换槽位，请重新登记";
    } else if (!acct.isActive && !nextNote) {
      nextNote = "本机缺少切换槽位，请重新登记";
    }
  } else if (acct.isActive && notePromisesSwitch) {
    nextNote = nextNote!.includes("已过重置") || acct.resetElapsed ? "已过重置时间 · 待刷新额度" : undefined;
  }
  if (nextHostName === acct.hostName && nextNote === acct.statusNote) return acct;
  return {
    ...acct,
    ...(nextHostName ? { hostName: nextHostName } : {}),
    ...(nextNote !== undefined ? { statusNote: nextNote } : { statusNote: undefined }),
  };
}

/**
 * Strictly resolves the owning host for an account action without cross-host fallback.
 * When `acct.hostId` is set, NEVER falls back to another computer in `usageHosts`.
 */
export function resolveStrictAccountHost(
  acct: Pick<RegisteredAccountView, "hostId">,
  hostById: ReadonlyMap<string, HostQuotaTarget>,
  usageHosts: readonly HostQuotaTarget[],
): HostQuotaTarget | undefined {
  const cleanHostId = typeof acct.hostId === "string" ? acct.hostId.trim() : "";
  if (cleanHostId) {
    return hostById.get(cleanHostId);
  }
  return usageHosts.length === 1 ? usageHosts[0] : undefined;
}

/**
 * Strictly filters registered accounts belonging to one rendered provider quota card by `hostId`,
 * preventing duplicate-named hosts or unrelated computers from cross-contaminating cards.
 */
export function filterProviderAccountsForGroup(
  providerAccounts: readonly RegisteredAccountView[],
  group: QuotaGroupHostScope,
  selectedHostId: string,
  onlineHosts?: readonly HostQuotaTarget[],
): RegisteredAccountView[] {
  const groupHostIds = new Set(resolveGroupHostIds(group, onlineHosts));
  const groupHostNames = new Set(
    groupHostIds.size === 0
      ? [group.hostName, ...(group.hostNames ?? [])]
          .filter((n): n is string => typeof n === "string" && Boolean(n.trim()))
          .map((n) => n.trim())
      : [],
  );

  return providerAccounts
    .filter((acct) => {
      const acctHostId = typeof acct.hostId === "string" ? acct.hostId.trim() : "";
      const acctHostName = typeof acct.hostName === "string" ? acct.hostName.trim() : "";
      if (selectedHostId !== QUOTAS_ALL_HOSTS_FILTER && (!acctHostId || acctHostId !== selectedHostId)) {
        return false;
      }
      if (groupHostIds.size > 0) return Boolean(acctHostId && groupHostIds.has(acctHostId));
      if (groupHostNames.size > 0) return Boolean(acctHostName && groupHostNames.has(acctHostName));
      return true;
    })
    .map((acct) => normalizeAccountForTrayDisplay(acct, onlineHosts));
}

/**
 * Collects `(hostId, provider)` account trays that currently have ZERO live quota cards
 * using strict `hostId` coverage (never collapsing two same-named computers together).
 */
export function collectOrphanRegisteredProviderGroups(
  registeredAccounts: readonly RegisteredAccountView[],
  renderedGroups: readonly (Pick<HostQuotaProviderGroup, "providerKey" | "source"> & QuotaGroupHostScope)[],
  selectedHostId: string,
  onlineHosts?: readonly HostQuotaTarget[],
): OrphanProviderAccountGroup[] {
  const coveredById = new Set<string>();
  for (const g of renderedGroups) {
    const managed =
      normalizeManagedAccountProvider(g.source) ?? normalizeManagedAccountProvider(g.providerKey);
    if (!managed) continue;
    const ids = resolveGroupHostIds(g, onlineHosts);
    if (ids.length > 0) {
      for (const id of ids) coveredById.add(`${id}:${managed}`);
    } else if (!g.hostName && !(g.hostNames && g.hostNames.length > 0)) {
      coveredById.add(`*:${managed}`);
    }
  }

  const buckets = new Map<string, OrphanProviderAccountGroup>();
  for (const acct of registeredAccounts) {
    const hostId = typeof acct.hostId === "string" ? acct.hostId.trim() : "";
    if (!hostId) continue;
    if (selectedHostId !== QUOTAS_ALL_HOSTS_FILTER && hostId !== selectedHostId) continue;
    if (coveredById.has(`${hostId}:${acct.provider}`) || coveredById.has(`*:${acct.provider}`)) {
      continue;
    }
    const normalizedAcct = normalizeAccountForTrayDisplay(acct, onlineHosts);
    const key = `${hostId}:${acct.provider}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.accounts.push(normalizedAcct);
    } else {
      const meta = MANAGED_PROVIDER_META[acct.provider];
      const rawHostName =
        acct.hostName?.trim() || onlineHosts?.find((h) => h.id === hostId)?.name || hostId;
      buckets.set(key, {
        key,
        provider: acct.provider,
        title: meta.title,
        brandProvider: meta.brandProvider,
        hostId,
        hostName: onlineHosts?.length
          ? formatDisambiguatedHostName(hostId, rawHostName, onlineHosts)
          : rawHostName,
        accounts: [normalizedAcct],
      });
    }
  }

  return [...buckets.values()].sort(
    (a, b) =>
      a.hostName.localeCompare(b.hostName) ||
      a.hostId.localeCompare(b.hostId) ||
      a.provider.localeCompare(b.provider),
  );
}

/**
 * Separates "no live quota" from actual standby switchability so cards never promise
 * switching when only the active account exists or when standby slots are missing/signed out.
 */
export function resolveOrphanGroupStatusBadge(
  accounts: readonly (RegisteredAccountView & { slotAvailable?: boolean })[],
): { label: string; tone: "warn" | "blush" | "neutral" } {
  const standbys = accounts.filter((a) => !a.isActive);
  const switchableStandbyCount = standbys.filter((a) => a.switchable && a.slotAvailable !== false).length;
  if (switchableStandbyCount > 0) {
    return { label: `待探测 · ${switchableStandbyCount} 个可用备用`, tone: "warn" };
  }
  if (standbys.length === 0) {
    return { label: "仅当前账号 · 暂无备用", tone: "neutral" };
  }
  if (standbys.some((a) => a.status === "signed_out")) {
    return { label: "备用已退出登录", tone: "neutral" };
  }
  if (standbys.some((a) => a.status === "expired")) {
    return { label: "备用凭证已过期", tone: "blush" };
  }
  return { label: "无可用备用槽位", tone: "warn" };
}

/**
 * Detects when an exhausted longer quota window (e.g. 7d weekly at 0%) caps a shorter window
 * (e.g. 5h session still at 90%), consuming protocol `constrainedByLabel`/`constrainedUntilAt`
 * first and falling back to sibling bar inspection.
 */
export function resolveBlockingLongerWindowCap(
  bar: QuotaBarWithProtocolCaps,
  siblingBars: readonly HostQuotaGroupBar[],
  nowMs: number = Date.now(),
): BlockingLongerWindowCap | null {
  if (bar.remainPct <= 0) return null;
  if (
    (typeof bar.constrainedByLabel === "string" && bar.constrainedByLabel.trim()) ||
    (typeof bar.effectiveRemainPct === "number" && bar.effectiveRemainPct <= 0)
  ) {
    const windowLabel = (bar.constrainedByLabel || "周额度").trim();
    const resetLabel =
      typeof bar.constrainedUntilAt === "number" && Number.isFinite(bar.constrainedUntilAt) && bar.constrainedUntilAt > 0
        ? resolveLiveBarResetCountdown({ resetAt: bar.constrainedUntilAt, resetText: "" }, nowMs)
        : "";
    return {
      windowLabel,
      resetLabel,
      badgeLabel: "受周额度限制",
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
    if (typeof other.resetAt === "number" && other.resetAt > 0 && nowMs >= other.resetAt + RESET_PAST_GRACE_MS) {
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
  const resetLabel = resolveLiveBarResetCountdown(blocker, nowMs);
  return {
    windowLabel,
    resetLabel,
    badgeLabel: "受周额度限制",
    notice: `受 ${windowLabel} 耗尽限制${resetLabel ? ` · ${resetLabel}` : ""}`,
  };
}

export function formatResetCountdownText(resetText: string): string {
  const clean = resetText.trim();
  if (!clean) return "";
  return clean === "即将重置" ? "即将重置" : `${clean} 后重置`;
}

/**
 * Recomputes a quota bar's reset countdown from `bar.resetAt` against live `nowMs`
 * so 5h/weekly countdowns stay accurate and indicate reset completion once elapsed.
 */
export function resolveLiveBarResetCountdown(
  bar: Pick<HostQuotaGroupBar, "resetAt" | "resetText"> & { resetElapsed?: boolean },
  nowMs: number = Date.now(),
): string {
  if (bar.resetElapsed === true) {
    return "已重置 · 点击刷新";
  }
  if (typeof bar.resetAt === "number" && Number.isFinite(bar.resetAt) && bar.resetAt > 0) {
    if (nowMs >= bar.resetAt + RESET_PAST_GRACE_MS) {
      return "已重置 · 点击刷新";
    }
    const live = formatQuotaResetCountdown(bar.resetAt, nowMs);
    return live ? formatResetCountdownText(live) : "";
  }
  return typeof bar.resetText === "string" ? formatResetCountdownText(bar.resetText) : "";
}

/**
 * Derives clear Chinese badge copy, tone, live reset countdown, and circuit-breaker
 * recovery affordances for a local registered account row (covering 401/429/exhausted/ok).
 */
export function resolveRegisteredAccountDisplayState(
  acct: RegisteredAccountWithProtocolFields,
  nowMs: number = Date.now(),
): RegisteredAccountDisplayState {
  const targetTs = acct.primaryResetAt ?? acct.resetAt;
  const retryUntil =
    typeof acct.retryAfterUntilMs === "number" && Number.isFinite(acct.retryAfterUntilMs) && acct.retryAfterUntilMs > 0
      ? acct.retryAfterUntilMs
      : undefined;
  const note = acct.statusNote ?? "";
  // Normal quota exhaustion uses `status === "cooldown"` waiting for resetAt; explicit 429/rate-limit notes
  // or an active `retryAfterUntilMs` backoff timestamp indicate HTTP 429 circuit-breaker!
  const isRateLimited = /429|限流/.test(note) || (retryUntil !== undefined && retryUntil > nowMs);
  const effectiveTs = isRateLimited ? (retryUntil ?? targetTs) : targetTs;
  const hasTs = typeof effectiveTs === "number" && Number.isFinite(effectiveTs) && effectiveTs > 0;
  const isPastGrace = hasTs && nowMs >= effectiveTs + RESET_PAST_GRACE_MS;
  const rawReset = hasTs ? formatQuotaResetCountdown(effectiveTs, nowMs) : "";
  const resetCountdownLabel = !hasTs
    ? ""
    : isRateLimited
      ? isPastGrace
        ? "可重试"
        : rawReset === "即将重置"
          ? "即将重试"
          : rawReset
            ? `${rawReset} 后重试`
            : ""
      : isPastGrace || acct.resetElapsed === true
        ? "已过重置 · 待刷新"
        : rawReset === "即将重置"
          ? "即将重置"
          : rawReset
            ? `${rawReset} 后重置`
            : "";

  if (acct.status === "expired") {
    return {
      badgeLabel: "已过期 (401)",
      badgeTone: "blush",
      needsRecovery: true,
      recoveryLabel: "重新检测",
      resetCountdownLabel,
    };
  }
  if (isRateLimited) {
    return {
      badgeLabel: "限流熔断 (429)",
      badgeTone: "warn",
      needsRecovery: true,
      recoveryLabel: "立即重试",
      resetCountdownLabel,
    };
  }
  if (acct.status === "error") {
    return {
      badgeLabel: "探测异常",
      badgeTone: "blush",
      needsRecovery: true,
      recoveryLabel: "重新检测",
      resetCountdownLabel,
    };
  }
  if (acct.status === "signed_out") {
    return {
      badgeLabel: "已退出登录",
      badgeTone: "neutral",
      needsRecovery: false,
      recoveryLabel: "重新检测",
      resetCountdownLabel: "",
    };
  }
  if (acct.status === "cooldown" || acct.status === "exhausted" || (typeof acct.primaryRemainPct === "number" && acct.primaryRemainPct <= 0)) {
    return {
      badgeLabel: "已用完",
      badgeTone: "blush",
      needsRecovery: false,
      recoveryLabel: "重新检测",
      resetCountdownLabel,
    };
  }
  if (typeof acct.primaryRemainPct === "number" && Number.isFinite(acct.primaryRemainPct)) {
    const tone: "mint" | "warn" | "blush" =
      acct.primaryRemainPct < BAR_TONE_BAD_BELOW_PCT
        ? "blush"
        : acct.primaryRemainPct < BAR_TONE_WARN_BELOW_PCT
          ? "warn"
          : "mint";
    const pctText =
      acct.primaryRemainPct > 0 && acct.primaryRemainPct < 0.1
        ? "<0.1%"
        : fmtPctClean(acct.primaryRemainPct);
    return {
      badgeLabel: `剩 ${pctText}`,
      badgeTone: tone,
      needsRecovery: false,
      recoveryLabel: "重新检测",
      resetCountdownLabel,
    };
  }
  if (acct.status === "ok" && (acct.resetElapsed === true || note.includes("已过重置"))) {
    const slotMissing = acct.slotAvailable === false || acct.switchable === false;
    return {
      badgeLabel: slotMissing
        ? "已过重置 · 缺槽位"
        : acct.isActive
          ? "已过重置 · 待刷新"
          : "已过重置",
      badgeTone: slotMissing ? "warn" : "mint",
      needsRecovery: false,
      recoveryLabel: "重新检测",
      resetCountdownLabel: "",
    };
  }
  return {
    badgeLabel: "待检测",
    badgeTone: "neutral",
    needsRecovery: true,
    recoveryLabel: "立即检测",
    resetCountdownLabel,
  };
}

function matchesManagedProviderBar(bar: AgentQuotaBar, provider: ManagedAccountProvider): boolean {
  const bySource = normalizeManagedAccountProvider(bar.source);
  if (bySource) return bySource === provider;
  return normalizeManagedAccountProvider(bar.provider) === provider;
}

/**
 * Summarizes the REAL post-switch live quota probe outcome for user feedback
 * (reporting real remaining %, 401 expired, 429 circuit-breaker, or probe failure).
 */
export function summarizePostSwitchProbeOutcome(opts: {
  hostName: string;
  accountLabel: string;
  provider: ManagedAccountProvider;
  quotasResult: HostQuotasResult | null;
  freshAccounts?: readonly RegisteredAccountView[];
  activeAccountId?: string;
}): { tone: "ok" | "error"; text: string } {
  const where = opts.hostName ? `${opts.accountLabel}（${opts.hostName}）` : opts.accountLabel;
  if (!opts.quotasResult) {
    return {
      tone: "error",
      text: `已切换至 ${where}，但实时额度探测失败，请点击重新检测`,
    };
  }

  const activeReg = (opts.freshAccounts ?? []).find(
    (a) => a.provider === opts.provider && (opts.activeAccountId ? a.id === opts.activeAccountId : a.isActive),
  );
  const liveAccounts = (opts.quotasResult.accounts ?? []).filter(
    (a) =>
      (normalizeManagedAccountProvider(a.source) ?? normalizeManagedAccountProvider(a.provider)) ===
      opts.provider,
  );
  const expiredAcc =
    liveAccounts.find((a) => a.status === "expired") ??
    (activeReg?.status === "expired" ? activeReg : undefined);
  if (expiredAcc) {
    return {
      tone: "error",
      text: `已切换至 ${where}，但登录凭证已过期（401），请重新登录或切换其他账号`,
    };
  }

  const rateLimitedNote =
    liveAccounts.find((a) => a.status === "error" && /429|限流/.test(a.statusNote ?? ""))?.statusNote ??
    (activeReg?.status === "cooldown" ? activeReg.statusNote : undefined);
  if (rateLimitedNote) {
    return {
      tone: "error",
      text: `已切换至 ${where}，${rateLimitedNote}`,
    };
  }

  const providerPrimaryBars = (opts.quotasResult.quotas ?? []).filter(
    (b) => matchesManagedProviderBar(b, opts.provider) && b.focusTier !== "secondary",
  );
  const expectedOwners = new Set<string>(
    [opts.accountLabel, activeReg?.label, activeReg?.maskedEmail]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .map((s) => s.trim().toLowerCase()),
  );
  const barBelongsToTarget = (b: AgentQuotaBar): boolean => {
    if (b.stale === true) return false;
    if (!b.account || !b.account.trim() || expectedOwners.size === 0) return true;
    return expectedOwners.has(b.account.trim().toLowerCase());
  };
  const matchingBars = providerPrimaryBars.filter(barBelongsToTarget);
  if (providerPrimaryBars.length > 0 && matchingBars.length === 0) {
    return {
      tone: "error",
      text: `已切换至 ${where}，但额度仍为旧账号或缓存快照，请点击重新检测`,
    };
  }
  if (matchingBars.length > 0) {
    let minRemain = 100;
    for (const b of matchingBars) {
      const rem = Math.max(0, Math.min(100, 100 - b.usedPct));
      if (rem < minRemain) minRemain = rem;
    }
    return {
      tone: "ok",
      text:
        minRemain <= 0
          ? `已切换至 ${where} · 当前窗口已用完`
          : `已切换至 ${where} · 实时剩余 ${fmtPctClean(minRemain)}`,
    };
  }

  if (typeof activeReg?.primaryRemainPct === "number" && Number.isFinite(activeReg.primaryRemainPct)) {
    return {
      tone: "ok",
      text: `已切换至 ${where} · 剩余 ${fmtPctClean(activeReg.primaryRemainPct)}`,
    };
  }

  if (
    opts.quotasResult.updatedAt === 0 &&
    providerPrimaryBars.length === 0 &&
    liveAccounts.length === 0
  ) {
    return {
      tone: "ok",
      text: `已切换至 ${where}，实时额度仍在探测中，稍后自动更新`,
    };
  }

  return {
    tone: "ok",
    text: `已切换至 ${where}，已完成实时探测（暂无活跃额度窗口）`,
  };
}

/**
 * Summarizes a standalone account re-probe outcome (active or standby) WITHOUT ever claiming
 * the active account was switched or attributing active-account bars to a standby account.
 */
export function summarizeAccountReprobeOutcome(opts: {
  hostName: string;
  accountLabel: string;
  provider: ManagedAccountProvider;
  targetAccountId?: string;
  targetIsActive: boolean;
  prevLastProbedAt?: number;
  quotasResult: HostQuotasResult | null;
  freshAccounts?: readonly RegisteredAccountView[];
}): { tone: "ok" | "error"; text: string } {
  const where = opts.hostName ? `${opts.accountLabel}（${opts.hostName}）` : opts.accountLabel;
  const targetReg = (opts.freshAccounts ?? []).find(
    (a) => a.provider === opts.provider && (opts.targetAccountId ? a.id === opts.targetAccountId : a.isActive === opts.targetIsActive),
  );

  if (!opts.targetIsActive) {
    if (!targetReg) {
      return { tone: "error", text: `未找到 ${where} 的待命探测结果，请稍后重试` };
    }
    const wasProbed =
      typeof targetReg.lastProbedAt === "number" &&
      targetReg.lastProbedAt > 0 &&
      targetReg.lastProbedAt !== opts.prevLastProbedAt;
    const note = targetReg.statusNote ?? "";
    const isRateLimited = /429|限流/.test(note);
    if (targetReg.status === "expired") {
      return {
        tone: "error",
        text: wasProbed
          ? `已重新检测 ${where}：登录凭证已过期（401），请重新登录`
          : `${where} 凭据未变化，未发起探测（仍为 401 已过期，请重新登录后再登记）`,
      };
    }
    if (isRateLimited) {
      return {
        tone: "error",
        text: wasProbed
          ? `已重新检测 ${where}：${note}`
          : `${where} 仍在限流退避窗口内，未发起探测（${note}）`,
      };
    }
    if (targetReg.status === "cooldown" || targetReg.status === "exhausted") {
      return {
        tone: "ok",
        text: wasProbed ? `已重新检测 ${where} · 当前窗口已用完` : `${where} 当前窗口已用完，未发起探测（等待重置）`,
      };
    }
    if (typeof targetReg.primaryRemainPct === "number" && Number.isFinite(targetReg.primaryRemainPct)) {
      return {
        tone: "ok",
        text: `已重新检测 ${where} · 剩余 ${fmtPctClean(targetReg.primaryRemainPct)}`,
      };
    }
    return {
      tone: "error",
      text: `${where} 未发起探测或暂无新结果，请稍后重试`,
    };
  }

  // Active account re-probe (reuse owner/freshness checks with non-switch copy).
  const raw = summarizePostSwitchProbeOutcome({
    hostName: opts.hostName,
    accountLabel: opts.accountLabel,
    provider: opts.provider,
    quotasResult: opts.quotasResult,
    freshAccounts: opts.freshAccounts,
    activeAccountId: opts.targetAccountId,
  });
  return { tone: raw.tone, text: raw.text.replace(/^已切换至 /, "已重新检测 ") };
}
