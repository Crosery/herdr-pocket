/**
 * Mobile Quotas 4-Segment Cache Breakdown Aggregator & Provider Header Badge Deduplicator.
 *
 * Mirrors Desktop `QuotasPane.tsx` / `SpendOverviewPanel.tsx` / `quotaPoolHelpers.ts`:
 * 1. Strictly deduplicates provider header status badges so `"已用完"` NEVER appears twice
 *    when both `alertSeverity === "exhausted"` and `minRemainPct <= 0`.
 * 2. Aggregates multi-host `host.usage` snapshots into a unified 4-segment token breakdown
 *    (`输入` / `缓存读` / `缓存写` / `输出`), cache hit rate (`%`), and net cache savings (`$`).
 *
 * Pure zero-RN module directly testable in Node.
 */
import {
  computeAggregatedUsageAnalytics,
  createBuiltinPricingCatalogSnapshot,
  type HostUsageResult,
  type InlineQuotaTone,
  type QuotaAlertSeverity,
  type UsageCacheBreakdown,
  type UsageRow,
} from "@herdr-pocket/protocol";

export interface MobileProviderHeaderBadge {
  key: string;
  label: string;
  tone: "ok" | "warn" | "bad" | "neutral";
  mono?: boolean;
}

function alertSeverityBadgeMeta(severity: QuotaAlertSeverity): { label: string; tone: "warn" | "bad" } {
  switch (severity) {
    case "exhausted":
      return { label: "已用完", tone: "bad" };
    case "critical":
      return { label: "额度告急", tone: "bad" };
    default:
      return { label: "低额度", tone: "warn" };
  }
}

/**
 * Resolves provider card header badges while deduplicating identical labels
 * (e.g., never emitting two `"已用完"` pills when both `alertSeverity === "exhausted"`
 * and `overallRemainLabel === "已用完"`).
 */
export function resolveMobileProviderHeaderBadges(opts: {
  alertSeverity?: QuotaAlertSeverity | null;
  minRemainPct: number;
  tone: InlineQuotaTone;
  overallRemainLabel: string;
}): MobileProviderHeaderBadge[] {
  const badges: MobileProviderHeaderBadge[] = [];
  const seen = new Set<string>();

  const pushUnique = (badge: MobileProviderHeaderBadge) => {
    const norm = badge.label.trim().toLowerCase();
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    badges.push(badge);
  };

  if (opts.alertSeverity) {
    const meta = alertSeverityBadgeMeta(opts.alertSeverity);
    pushUnique({ key: `alert:${opts.alertSeverity}`, label: meta.label, tone: meta.tone });
  }

  pushUnique({
    key: "remain",
    label: opts.overallRemainLabel,
    tone: opts.tone === "bad" ? "bad" : opts.tone === "warn" ? "warn" : "ok",
    mono: true,
  });

  return badges;
}

export interface MobileMultiHostCacheSummary {
  available: boolean;
  hasAnyTokens: boolean;
  sessions: number;
  breakdown: UsageCacheBreakdown;
  hostCount: number;
}

function mergeUsageRow(target: UsageRow, incoming: UsageRow): UsageRow {
  return {
    key: target.key,
    label: target.label || incoming.label,
    sessions: target.sessions + (incoming.sessions || 0),
    steps: target.steps + (incoming.steps || 0),
    prompts: target.prompts + (incoming.prompts || 0),
    input: target.input + (incoming.input || 0),
    output: target.output + (incoming.output || 0),
    cacheRead: target.cacheRead + (incoming.cacheRead || 0),
    cacheWrite: target.cacheWrite + (incoming.cacheWrite || 0),
    costUsd: target.costUsd + (incoming.costUsd || 0),
  };
}

function emptyUsageRow(key: string, label: string): UsageRow {
  return { key, label, sessions: 0, steps: 0, prompts: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
}

/**
 * Merges multi-host `host.usage` snapshots and computes complete 4-segment cache composition
 * (`输入` / `缓存读` / `缓存写` / `输出`), cache hit rate (`%`), and net cache savings (`$`).
 */
export function aggregateMobileMultiHostUsageCache(
  results: readonly (HostUsageResult | null | undefined)[],
): MobileMultiHostCacheSummary {
  let total = emptyUsageRow("total", "总计");
  const byModelMap = new Map<string, UsageRow>();
  let available = false;
  let hostCount = 0;

  for (const res of results) {
    if (!res || !res.available) continue;
    available = true;
    hostCount += 1;
    if (res.total) total = mergeUsageRow(total, res.total);
    for (const row of res.byModel ?? []) {
      const k = (row.key || row.label || "unknown").toLowerCase();
      const prev = byModelMap.get(k);
      byModelMap.set(k, prev ? mergeUsageRow(prev, row) : { ...row });
    }
  }

  const catalog = createBuiltinPricingCatalogSnapshot();
  const analytics = computeAggregatedUsageAnalytics(
    {
      total,
      byModel: [...byModelMap.values()],
      byProject: [],
      byHarness: [],
      byDay: [],
    },
    catalog,
  );

  return {
    available,
    hasAnyTokens: analytics.total.totalTokens > 0,
    sessions: total.sessions,
    breakdown: analytics.total,
    hostCount,
  };
}

/** Compact monospace token formatter aligned with Desktop SpendOverviewPanel (`1.2M`, `45.8K`, `820`). */
export function formatMobileCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2).replace(/\.?0+$/, "")}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.round(n));
}

/** Compact monospace USD formatter for estimated API value and net cache savings. */
export function formatMobileCacheUsd(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  if (usd >= 100) return `$${usd.toFixed(0)}`;
  return `$${usd.toFixed(2)}`;
}
