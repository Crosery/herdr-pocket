/**
 * Pure presentation helpers for QuotasPane:
 * - Attention vs Healthy status partitioning
 * - Calm bar tone & window label formatting
 * - Compact collapsible account-pool summary copy
 */

import type {
  HostQuotaGroupBar,
  HostQuotaProviderGroup,
  InlineQuotaTone,
} from "@herdr-pocket/protocol";
import type { ProviderPoolHealthSummary } from "../../lib/quotaPoolHelpers";
import { normalizeQuotaWindowLabel } from "../../lib/turnTelemetry";

export const BAR_TONE_BAD_BELOW_PCT = 20;
export const BAR_TONE_WARN_BELOW_PCT = 50;
export const MIN_VISIBLE_FILL_PCT = 2;
export const MAX_PCT = 100;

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

/**
 * Determines whether a provider group belongs in the top "需要关注" partition.
 */
export function groupNeedsAttention(
  group: HostQuotaProviderGroup,
  stuckCount: number,
  warnRemainingPct: number,
): boolean {
  if (stuckCount > 0) return true;
  if (group.alertSeverity === "exhausted" || group.alertSeverity === "critical" || group.alertSeverity === "warn") {
    return true;
  }
  if (group.minRemainPct <= warnRemainingPct) return true;
  return false;
}

/**
 * Produces a calm one-line summary for the collapsed `本机账号池` footer toggle.
 * Avoids repeating email, percentage, and reset timestamps already visible in the card header/meter.
 */
export function formatAccountPoolSummary(opts: {
  accountCount: number;
  hostCount: number;
  poolHealth: ProviderPoolHealthSummary | null;
}): string {
  const parts: string[] = [];
  if (opts.hostCount > 1) {
    parts.push(`${opts.hostCount} 台设备`);
  } else {
    parts.push(`${opts.accountCount} 个账号`);
  }
  const h = opts.poolHealth;
  if (h) {
    if (h.expiredCount > 0 && h.cooldownCount > 0) {
      parts.push(`${h.cooldownCount} 冷却 · ${h.expiredCount} 过期`);
    } else if (h.expiredCount > 0) {
      parts.push(`${h.expiredCount} 过期`);
    } else if (h.cooldownCount > 0) {
      parts.push(`${h.cooldownCount} 冷却`);
    } else {
      parts.push("均正常");
    }
  }
  return `本机账号池（${parts.join(" · ")}）`;
}
