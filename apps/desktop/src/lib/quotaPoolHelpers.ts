/**
 * Pure helpers for multi-account pool health, duplicate-badge elimination,
 * intelligent account-pool ordering, and compact token/price formatting.
 */

import type {
  InlineQuotaTone,
  QuotaAlertSeverity,
  RegisteredAccountView,
} from "@herdr-pocket/protocol";
import {
  classifyAccountHealthState,
  classifyAccountRowVisualState,
  pickBestBackupAccount,
} from "./accountRecoveryClient";

export interface ProviderHeaderBadge {
  key: string;
  label: string;
  tone: "mint" | "warn" | "blush" | "neutral";
  mono?: boolean;
}

function alertSeverityBadge(severity: QuotaAlertSeverity): { label: string; tone: "warn" | "blush" } {
  switch (severity) {
    case "exhausted":
      return { label: "已用完", tone: "blush" };
    case "critical":
      return { label: "额度告急", tone: "blush" };
    default:
      return { label: "低额度", tone: "warn" };
  }
}

function toneToBadgeTone(tone: InlineQuotaTone): "mint" | "warn" | "blush" {
  if (tone === "bad") return "blush";
  if (tone === "warn") return "warn";
  return "mint";
}

/**
 * Resolves header status badges for a provider quota card while strictly deduplicating
 * identical labels (e.g., never emitting two "已用完" badges when both alertSeverity
 * and minRemainPct indicate 0% remaining).
 */
export function resolveProviderCardHeaderBadges(opts: {
  alertSeverity?: QuotaAlertSeverity | null;
  minRemainPct: number;
  tone: InlineQuotaTone;
  overallRemainLabel: string;
}): ProviderHeaderBadge[] {
  const badges: ProviderHeaderBadge[] = [];
  const seenLabels = new Set<string>();

  const pushUnique = (badge: ProviderHeaderBadge) => {
    const normalized = badge.label.trim().toLowerCase();
    if (!normalized || seenLabels.has(normalized)) return;
    seenLabels.add(normalized);
    badges.push(badge);
  };

  if (opts.alertSeverity) {
    const alert = alertSeverityBadge(opts.alertSeverity);
    pushUnique({ key: `alert:${opts.alertSeverity}`, label: alert.label, tone: alert.tone });
  }

  pushUnique({
    key: "remain",
    label: opts.overallRemainLabel,
    tone: toneToBadgeTone(opts.tone),
    mono: true,
  });

  return badges;
}

export interface ProviderPoolHealthSummary {
  total: number;
  availableCount: number;
  lowCount: number;
  exhaustedCount: number;
  cooldownCount: number;
  expiredCount: number;
  bestStandby: RegisteredAccountView | null;
  bestStandbyRemainPct: number | null;
  earliestResetAt: number | undefined;
}

/**
 * Summarizes an account pool for one provider on the active host scope, identifying
 * truthful live health counts (never marking exhausted 0% active accounts as available)
 * and picking the highest-remaining switchable standby account for 1-click fast switching.
 */
export function resolveProviderPoolHealth(
  accounts: readonly RegisteredAccountView[],
  opts: {
    provider: RegisteredAccountView["provider"];
    hostId?: string;
    nowMs?: number;
    warnPct?: number;
    pausedAccountIds?: readonly string[];
  },
): ProviderPoolHealthSummary {
  const nowMs = opts.nowMs ?? Date.now();
  let availableCount = 0;
  let lowCount = 0;
  let exhaustedCount = 0;
  let cooldownCount = 0;
  let expiredCount = 0;

  for (const acct of accounts) {
    const health = classifyAccountHealthState(acct, nowMs, opts.warnPct);
    if (health === "expired" || health === "signed_out") {
      expiredCount += 1;
    } else if (health === "cooldown") {
      cooldownCount += 1;
    } else if (health === "exhausted") {
      exhaustedCount += 1;
    } else {
      availableCount += 1;
      if (health === "low") lowCount += 1;
    }
  }

  const pick = pickBestBackupAccount(accounts, {
    provider: opts.provider,
    hostId: opts.hostId,
    nowMs,
    pausedAccountIds: opts.pausedAccountIds,
    isAutoSwitch: false,
  });

  const bestRemain =
    pick.best && typeof pick.best.primaryRemainPct === "number" && Number.isFinite(pick.best.primaryRemainPct)
      ? pick.best.primaryRemainPct
      : null;

  return {
    total: accounts.length,
    availableCount,
    lowCount,
    exhaustedCount,
    cooldownCount,
    expiredCount,
    bestStandby: pick.best,
    bestStandbyRemainPct: bestRemain,
    earliestResetAt: pick.earliestResetAt,
  };
}

/**
 * Sorts registered accounts for scannable pool management:
 * Active first -> healthy standbys by remaining % descending -> cooldown by earliest reset -> expired.
 */
export function sortAccountsForPoolDisplay(
  accounts: readonly RegisteredAccountView[],
  nowMs: number = Date.now(),
): RegisteredAccountView[] {
  const rankState = (acct: RegisteredAccountView): number => {
    const state = classifyAccountRowVisualState(acct, nowMs);
    if (state === "active") return 0;
    if (state === "standby") return 1;
    if (state === "cooldown") return 2;
    return 3;
  };
  return [...accounts].sort((a, b) => {
    const ra = rankState(a);
    const rb = rankState(b);
    if (ra !== rb) return ra - rb;
    if (ra === 1) {
      const pa = typeof a.primaryRemainPct === "number" && Number.isFinite(a.primaryRemainPct) ? a.primaryRemainPct : -1;
      const pb = typeof b.primaryRemainPct === "number" && Number.isFinite(b.primaryRemainPct) ? b.primaryRemainPct : -1;
      if (pa !== pb) return pb - pa;
    }
    if (ra === 2) {
      const ta = a.primaryResetAt ?? a.resetAt ?? Number.MAX_SAFE_INTEGER;
      const tb = b.primaryResetAt ?? b.resetAt ?? Number.MAX_SAFE_INTEGER;
      if (ta !== tb) return ta - tb;
    }
    return a.label.localeCompare(b.label) || a.id.localeCompare(b.id);
  });
}

export function formatCompactTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

export function formatUsdPricePerM(rate: number | null | undefined): string {
  if (typeof rate !== "number" || !Number.isFinite(rate)) return "—";
  if (rate === 0) return "免费";
  if (rate >= 10) return `$${rate.toFixed(2)}`;
  if (rate >= 1) return `$${rate.toFixed(2)}`;
  if (rate >= 0.1) return `$${rate.toFixed(3)}`;
  return `$${rate.toFixed(4)}`;
}

export function formatContextWindowShort(tokens: number | null | undefined): string {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return "—";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  return `${Math.max(1, Math.round(tokens / 1_000))}K`;
}

export function computeCacheDiscountPct(
  inputPerM: number,
  cacheReadPerM: number | null,
): number | null {
  if (cacheReadPerM === null || !Number.isFinite(inputPerM) || inputPerM <= 0) return null;
  if (cacheReadPerM >= inputPerM) return null;
  return Math.round(((inputPerM - cacheReadPerM) / inputPerM) * 100);
}
