/**
 * Pure presentation helpers for QuotasPane.
 * Strictly zero store / UI-primitive imports so this module stays a cycle-free leaf.
 */

import type {
  HostQuotaGroupBar,
  HostQuotaProviderGroup,
  InlineQuotaTone,
  QuotaAlertSeverity,
} from "@herdr-pocket/protocol";
import { normalizeQuotaWindowLabel } from "../../lib/turnTelemetry";

export type QuotasMainTab = "overview" | "accounts" | "models";

export const ALL_HOSTS_FILTER = "all";
export const ATTENTION_FILTER = "attention";
export const BAR_TONE_BAD_BELOW_PCT = 20;
export const BAR_TONE_WARN_BELOW_PCT = 50;
export const MIN_VISIBLE_FILL_PCT = 2;
export const MAX_PCT = 100;

export interface PoolHealthCounts {
  total?: number;
  availableCount: number;
  lowCount?: number;
  exhaustedCount?: number;
  cooldownCount: number;
  expiredCount: number;
}

export interface QuotaBadgeView {
  key?: string;
  label: string;
  tone: "mint" | "warn" | "blush" | "neutral";
  mono?: boolean;
}

export interface QuotaBarView {
  key: string;
  label: string;
  remainPct: number;
  usedPct: number;
  remainText: string;
  usedText: string;
  resetLabel: string;
  barTone: InlineQuotaTone;
  fillWidth: number;
  paceStatus: string | null;
  paceElapsedPct: number | null;
  paceLabel: string | null;
  statusMeta: string | null;
  tooltip: string;
}

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_PCT, value));
}

export function formatWindowLabel(rawLabel: string): string {
  const clean = rawLabel.trim();
  if (!clean) return "窗口";
  if (clean.includes("·")) return clean;
  return normalizeQuotaWindowLabel(clean);
}

export function resolveBarTone(bar: HostQuotaGroupBar): InlineQuotaTone {
  if (
    bar.alertSeverity === "exhausted" ||
    bar.alertSeverity === "critical" ||
    bar.remainPct < BAR_TONE_BAD_BELOW_PCT
  ) {
    return "bad";
  }
  if (bar.alertSeverity === "warn" || bar.remainPct < BAR_TONE_WARN_BELOW_PCT) {
    return "warn";
  }
  return "ok";
}

export function resolveGroupHostNames(group: HostQuotaProviderGroup): string[] {
  if (group.hostNames && group.hostNames.length > 0) return group.hostNames;
  if (group.hostName) return [group.hostName];
  return [];
}

export function resolveBarHostNames(
  bar: HostQuotaGroupBar,
  groupHostNames: readonly string[],
): string[] {
  const names =
    bar.hostNames && bar.hostNames.length > 0
      ? bar.hostNames
      : bar.hostName
        ? [bar.hostName]
        : [];
  if (names.length === 0) return [];
  if (
    names.length === groupHostNames.length &&
    names.every((n, i) => n === groupHostNames[i])
  ) {
    return [];
  }
  return names;
}

export function groupNeedsAttention(
  group: HostQuotaProviderGroup,
  stuckCount: number,
  warnRemainingPct: number,
): boolean {
  if (stuckCount > 0) return true;
  if (
    group.alertSeverity === "exhausted" ||
    group.alertSeverity === "critical" ||
    group.alertSeverity === "warn"
  ) {
    return true;
  }
  return group.minRemainPct <= warnRemainingPct;
}

export function formatAccountPoolSummary(opts: {
  accountCount: number;
  hostCount: number;
  poolHealth: PoolHealthCounts | null;
}): string {
  const parts: string[] = [];
  if (opts.hostCount > 1) parts.push(`${opts.hostCount} 台设备`);
  else parts.push(`${opts.accountCount} 个账号`);

  const h = opts.poolHealth;
  if (h) {
    const exhausted = h.exhaustedCount ?? 0;
    const low = h.lowCount ?? 0;
    const total = h.total ?? opts.accountCount;
    const unhealthy = exhausted + h.cooldownCount + h.expiredCount;

    if (total > 0 && h.availableCount === 0) {
      if (exhausted === total) {
        parts.push("均已用完");
      } else if (h.expiredCount === total) {
        parts.push("均已过期");
      } else if (h.cooldownCount === total) {
        parts.push("均在冷却");
      } else {
        const issues: string[] = [];
        if (exhausted > 0) issues.push(`${exhausted} 已用完`);
        if (h.cooldownCount > 0) issues.push(`${h.cooldownCount} 冷却`);
        if (h.expiredCount > 0) issues.push(`${h.expiredCount} 过期`);
        if (issues.length > 0) parts.push(issues.join(" · "));
      }
    } else if (unhealthy > 0) {
      const segs: string[] = [];
      if (h.availableCount > 0) segs.push(`${h.availableCount} 可用`);
      if (exhausted > 0) segs.push(`${exhausted} 已用完`);
      if (h.cooldownCount > 0) segs.push(`${h.cooldownCount} 冷却`);
      if (h.expiredCount > 0) segs.push(`${h.expiredCount} 过期`);
      parts.push(segs.join(" · "));
    } else if (low > 0) {
      parts.push(`${low} 偏低`);
    } else if (total > 0) {
      parts.push("均正常");
    }
  }
  return `本机账号池（${parts.join(" · ")}）`;
}

/** Normalizes provider keys/sources into a canonical UI family key so duplicate same-provider cards coalesce cleanly. */
export function resolveProviderFamilyKey(
  providerKey?: string | null,
  source?: string | null,
): string {
  const p = (providerKey ?? "").trim().toLowerCase();
  const s = (source ?? "").trim().toLowerCase();
  if (
    p === "agy" ||
    p === "google-antigravity" ||
    p === "antigravity" ||
    p === "google" ||
    p === "gemini" ||
    s === "agy"
  ) {
    return "google";
  }
  if (p === "openai" || p === "codex" || s === "codex") return "codex";
  if (p === "anthropic" || p === "claude" || s === "claude") return "claude";
  return p || s || "other";
}

function alertSeverityRank(sev?: QuotaAlertSeverity | null): number {
  if (sev === "exhausted") return 3;
  if (sev === "critical") return 2;
  if (sev === "warn") return 1;
  return 0;
}

function toneSeverityRank(tone: InlineQuotaTone): number {
  if (tone === "bad") return 2;
  if (tone === "warn") return 1;
  return 0;
}

function tagBarsWithOriginHost(
  bars: readonly HostQuotaGroupBar[],
  group: HostQuotaProviderGroup,
): HostQuotaGroupBar[] {
  const fallbackHostNames = resolveGroupHostNames(group);
  return bars.map((b) => {
    const barHostNames = b.hostNames?.length ? b.hostNames : b.hostName ? [b.hostName] : fallbackHostNames;
    const barHostIds = b.hostIds?.length ? b.hostIds : b.hostId ? [b.hostId] : group.hostIds?.length ? group.hostIds : group.hostId ? [group.hostId] : [];
    return {
      ...b,
      ...(barHostNames.length > 0 ? { hostNames: barHostNames, hostName: b.hostName ?? barHostNames[0] } : {}),
      ...(barHostIds.length > 0 ? { hostIds: barHostIds, hostId: b.hostId ?? barHostIds[0] } : {}),
    };
  });
}

/**
 * Coalesces fragmented same-family provider cards (e.g. two Antigravity cards split because one host
 * lacked an account email while another reported one) into a single coherent overview card without
 * mutating protocol quota summaries. Preserves per-device attribution on every merged bar.
 */
export function groupQuotaCardsByProviderFamily(
  groups: readonly HostQuotaProviderGroup[],
): HostQuotaProviderGroup[] {
  const buckets = new Map<string, HostQuotaProviderGroup[]>();
  const order: string[] = [];

  for (const g of groups) {
    const family = resolveProviderFamilyKey(g.providerKey, g.source);
    const list = buckets.get(family);
    if (list) {
      list.push(g);
    } else {
      buckets.set(family, [g]);
      order.push(family);
    }
  }

  const out: HostQuotaProviderGroup[] = [];
  for (const family of order) {
    const list = buckets.get(family)!;
    if (list.length === 1) {
      out.push(list[0]!);
      continue;
    }

    // Pick primary anchor with highest alert severity (then lowest remaining %) for stable title/id.
    const sorted = [...list].sort(
      (a, b) =>
        alertSeverityRank(b.alertSeverity) - alertSeverityRank(a.alertSeverity) ||
        a.minRemainPct - b.minRemainPct,
    );
    const anchor = sorted[0]!;
    const mergedHostIds: string[] = [];
    const mergedHostNames: string[] = [];
    const distinctAccounts: string[] = [];
    const mergedBars: HostQuotaGroupBar[] = [];
    const mergedSecondary: HostQuotaGroupBar[] = [];
    let minRemainPct = anchor.minRemainPct;
    let worstTone: InlineQuotaTone = anchor.tone;
    let worstAlert: QuotaAlertSeverity | null = anchor.alertSeverity;

    const addUnique = (arr: string[], val?: string) => {
      const clean = (val ?? "").trim();
      if (clean && !arr.includes(clean)) arr.push(clean);
    };

    for (const item of list) {
      for (const hid of item.hostIds ?? []) addUnique(mergedHostIds, hid);
      addUnique(mergedHostIds, item.hostId);
      for (const hn of resolveGroupHostNames(item)) addUnique(mergedHostNames, hn);
      addUnique(distinctAccounts, item.account);
      if (item.minRemainPct < minRemainPct) minRemainPct = item.minRemainPct;
      if (toneSeverityRank(item.tone) > toneSeverityRank(worstTone)) worstTone = item.tone;
      if (alertSeverityRank(item.alertSeverity) > alertSeverityRank(worstAlert)) worstAlert = item.alertSeverity;
      mergedBars.push(...tagBarsWithOriginHost(item.bars, item));
      if (item.secondaryBars?.length) {
        mergedSecondary.push(...tagBarsWithOriginHost(item.secondaryBars, item));
      }
    }

    const mergedAccount =
      distinctAccounts.length === 1
        ? distinctAccounts[0]
        : distinctAccounts.length > 1
          ? `${distinctAccounts.length} 个账号`
          : undefined;

    out.push({
      ...anchor,
      account: mergedAccount,
      hostId: mergedHostIds[0] ?? anchor.hostId,
      hostIds: mergedHostIds.length > 0 ? mergedHostIds : anchor.hostIds,
      hostName: mergedHostNames[0] ?? anchor.hostName,
      hostNames: mergedHostNames.length > 0 ? mergedHostNames : anchor.hostNames,
      minRemainPct,
      tone: worstTone,
      alertSeverity: worstAlert,
      bars: mergedBars,
      ...(mergedSecondary.length > 0 ? { secondaryBars: mergedSecondary } : {}),
    });
  }
  return out;
}
