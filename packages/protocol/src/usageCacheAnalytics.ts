import type { UsageRow } from "./usageContracts.ts";
import {
  normalizeModelPricingKey,
  type AggregatedUsageAnalytics,
  type ModelPricingCatalogSnapshot,
  type ModelPricingEntry,
  type UnitRateProfile,
  type UsageCacheBreakdown,
} from "./modelPricingContracts.ts";

/** Official Anthropic 5-minute cache write multiplier when explicit cacheWrite price is omitted. */
const ANTHROPIC_DEFAULT_CACHE_WRITE_MULTIPLIER = 1.25;
/** Conservative fallback unit rates when estimating cache savings without matched models. */
const DEFAULT_FALLBACK_UNIT_RATES: UnitRateProfile = {
  inputPerM: 3.0,
  outputPerM: 15.0,
  cacheReadPerM: 0.3,
  cacheWritePerM: 3.75,
};
const DATE_SUFFIX_RE = /-(?:20\d{6}|\d{4})$/;
const VERSION_NUM_RE = /\d+(?:\.\d+)*/g;

function roundRate(value: number): number {
  return Number(value.toFixed(6));
}

function roundMoney(value: number): number {
  return Number(value.toFixed(6));
}

function versionSkeleton(id: string): string {
  return id.replace(VERSION_NUM_RE, "#");
}

/**
 * Resolves pricing for any reported model ID via exact normalized lookup, dot/hyphen version
 * variants (`4.6` <-> `4-6`), date-suffix stripping, and nearest-version skeleton fallback.
 */
export function resolveModelPricing(
  modelId: string,
  entries: readonly ModelPricingEntry[],
): ModelPricingEntry | null {
  const key = normalizeModelPricingKey(modelId);
  if (!key || entries.length === 0) return null;

  const byId = new Map<string, ModelPricingEntry>();
  for (const e of entries) byId.set(e.id.toLowerCase(), e);

  const candidates = new Set<string>([
    key,
    key.replace(/(\d)\.(\d)/g, "$1-$2"),
    key.replace(/(\d)-(\d)/g, "$1.$2"),
    key.replace(DATE_SUFFIX_RE, ""),
    key.replace(DATE_SUFFIX_RE, "").replace(/(\d)\.(\d)/g, "$1-$2"),
    key.replace(DATE_SUFFIX_RE, "").replace(/(\d)-(\d)/g, "$1.$2"),
  ]);
  for (const cand of candidates) {
    const hit = byId.get(cand);
    if (hit) return hit;
  }

  // Nearest version match with identical non-numeric skeleton (never mixes flash/pro or haiku/opus).
  const skel = versionSkeleton(key.replace(DATE_SUFFIX_RE, ""));
  if (skel === key) return null;
  const wantNums = (key.match(VERSION_NUM_RE) ?? []).map(Number);
  let best: ModelPricingEntry | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    const candId = entry.id.toLowerCase().replace(DATE_SUFFIX_RE, "");
    if (versionSkeleton(candId) !== skel) continue;
    const gotNums = (candId.match(VERSION_NUM_RE) ?? []).map(Number);
    if (gotNums.length !== wantNums.length) continue;
    const dist = gotNums.reduce((sum, v, idx) => sum + Math.abs(v - wantNums[idx]!), 0);
    if (dist < bestDist || (dist === bestDist && best && entry.id < best.id)) {
      best = entry;
      bestDist = dist;
    }
  }
  return best;
}

/** Resolves effective cache write $/1M rate (uses explicit rate, or 1.25x input for Anthropic). */
export function effectiveCacheWriteRatePerM(
  entry: Pick<ModelPricingEntry, "vendor" | "inputPerM" | "cacheReadPerM" | "cacheWritePerM">,
): number {
  if (typeof entry.cacheWritePerM === "number" && Number.isFinite(entry.cacheWritePerM) && entry.cacheWritePerM >= 0) {
    return entry.cacheWritePerM;
  }
  if (entry.vendor === "anthropic" && entry.inputPerM > 0) {
    return roundRate(entry.inputPerM * ANTHROPIC_DEFAULT_CACHE_WRITE_MULTIPLIER);
  }
  return entry.inputPerM;
}

/** Converts a ModelPricingEntry into a complete 4-rate pricing profile. */
export function toUnitRateProfile(entry: ModelPricingEntry): UnitRateProfile {
  return {
    inputPerM: entry.inputPerM,
    outputPerM: entry.outputPerM,
    cacheReadPerM: entry.cacheReadPerM ?? entry.inputPerM,
    cacheWritePerM: effectiveCacheWriteRatePerM(entry),
  };
}

/** Computes 4-segment token composition, cache hit rate, estimated cost, and net cache savings. */
export function computeUsageRowBreakdown(
  row: Pick<UsageRow, "input" | "output" | "cacheRead" | "cacheWrite" | "costUsd">,
  opts?: {
    modelId?: string;
    catalog?: readonly ModelPricingEntry[];
    preferCatalogCost?: boolean;
    fallbackUnitRates?: UnitRateProfile | null;
  },
): UsageCacheBreakdown {
  const input = Math.max(0, Number.isFinite(row.input) ? row.input : 0);
  const cacheRead = Math.max(0, Number.isFinite(row.cacheRead) ? row.cacheRead : 0);
  const cacheWrite = Math.max(0, Number.isFinite(row.cacheWrite) ? row.cacheWrite : 0);
  const output = Math.max(0, Number.isFinite(row.output) ? row.output : 0);
  const rawCostUsd = Math.max(0, Number.isFinite(row.costUsd) ? row.costUsd : 0);

  const promptTokens = input + cacheRead + cacheWrite;
  const totalTokens = promptTokens + output;

  const pct = (part: number) => (totalTokens > 0 ? Math.round((part / totalTokens) * 1000) / 10 : 0);
  const inputPct = pct(input);
  const cacheReadPct = pct(cacheRead);
  const cacheWritePct = pct(cacheWrite);
  const outputPct =
    totalTokens > 0 ? Math.max(0, Math.round((100 - inputPct - cacheReadPct - cacheWritePct) * 10) / 10) : 0;

  const cacheHitRatePct = promptTokens > 0 ? Math.round((cacheRead / promptTokens) * 1000) / 10 : null;

  const matchedPrice =
    opts?.modelId && opts?.catalog ? resolveModelPricing(opts.modelId, opts.catalog) : null;
  const rates: UnitRateProfile | null = matchedPrice
    ? toUnitRateProfile(matchedPrice)
    : opts?.fallbackUnitRates ?? null;

  let estimatedCostUsd = rawCostUsd;
  let costSource: UsageCacheBreakdown["costSource"] = "reported";
  let cacheReadSavingsUsd = 0;
  let cacheWritePremiumUsd = 0;
  let netCacheSavingsUsd: number | null = null;

  if (rates) {
    const calcCost = roundMoney(
      (input * rates.inputPerM +
        cacheRead * rates.cacheReadPerM +
        cacheWrite * rates.cacheWritePerM +
        output * rates.outputPerM) /
        1_000_000,
    );
    cacheReadSavingsUsd = roundMoney((cacheRead * Math.max(0, rates.inputPerM - rates.cacheReadPerM)) / 1_000_000);
    cacheWritePremiumUsd = roundMoney((cacheWrite * Math.max(0, rates.cacheWritePerM - rates.inputPerM)) / 1_000_000);
    netCacheSavingsUsd = roundMoney(cacheReadSavingsUsd - cacheWritePremiumUsd);

    const shouldUseCatalog =
      matchedPrice !== null &&
      (opts?.preferCatalogCost === true || (rawCostUsd <= 0 && totalTokens > 0));
    if (shouldUseCatalog) {
      estimatedCostUsd = calcCost;
      costSource = matchedPrice.source === "builtin" ? "builtin_pricing" : "live_pricing";
    }
  }

  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    promptTokens,
    totalTokens,
    inputPct,
    cacheReadPct,
    cacheWritePct,
    outputPct,
    cacheHitRatePct,
    rawCostUsd,
    estimatedCostUsd,
    cacheReadSavingsUsd,
    cacheWritePremiumUsd,
    netCacheSavingsUsd,
    matchedPrice,
    costSource,
  };
}

/**
 * Computes end-to-end cache analytics & live-pricing-driven cost estimates across
 * `byModel`, `byProject`, `byHarness`, `byDay`, and `total` consistently.
 */
export function computeAggregatedUsageAnalytics(
  usage: {
    total: UsageRow;
    byModel: readonly UsageRow[];
    byProject: readonly UsageRow[];
    byHarness: readonly UsageRow[];
    byDay: readonly UsageRow[];
  },
  catalog: ModelPricingCatalogSnapshot,
): AggregatedUsageAnalytics {
  const preferLive = catalog.mode === "live";
  const byModel = new Map<string, UsageCacheBreakdown>();
  let pricedModelCount = 0;

  let weightSum = 0;
  let wInput = 0;
  let wOutput = 0;
  let wCacheRead = 0;
  let wCacheWrite = 0;

  let modelLiveCostSum = 0;
  let modelReadSavingsSum = 0;
  let modelWritePremiumSum = 0;
  let hasPricedCacheModel = false;

  for (const row of usage.byModel) {
    const bd = computeUsageRowBreakdown(row, {
      modelId: row.key || row.label,
      catalog: catalog.entries,
      preferCatalogCost: preferLive,
    });
    byModel.set(row.key, bd);
    if (bd.matchedPrice) {
      pricedModelCount += 1;
      const rates = toUnitRateProfile(bd.matchedPrice);
      const w = Math.max(1, bd.promptTokens || bd.totalTokens);
      weightSum += w;
      wInput += rates.inputPerM * w;
      wOutput += rates.outputPerM * w;
      wCacheRead += rates.cacheReadPerM * w;
      wCacheWrite += rates.cacheWritePerM * w;
      modelReadSavingsSum += bd.cacheReadSavingsUsd;
      modelWritePremiumSum += bd.cacheWritePremiumUsd;
      hasPricedCacheModel = true;
    }
    modelLiveCostSum += bd.estimatedCostUsd;
  }

  const weightedFallback: UnitRateProfile | null =
    weightSum > 0
      ? {
          inputPerM: wInput / weightSum,
          outputPerM: wOutput / weightSum,
          cacheReadPerM: wCacheRead / weightSum,
          cacheWritePerM: wCacheWrite / weightSum,
        }
      : usage.total.cacheRead > 0 || usage.total.cacheWrite > 0
        ? DEFAULT_FALLBACK_UNIT_RATES
        : null;

  const byProject = new Map<string, UsageCacheBreakdown>();
  for (const row of usage.byProject) {
    byProject.set(row.key, computeUsageRowBreakdown(row, { fallbackUnitRates: weightedFallback }));
  }

  const byHarness = new Map<string, UsageCacheBreakdown>();
  for (const row of usage.byHarness) {
    byHarness.set(row.key, computeUsageRowBreakdown(row, { fallbackUnitRates: weightedFallback }));
  }

  const byDay = new Map<string, UsageCacheBreakdown>();
  for (const row of usage.byDay) {
    byDay.set(row.key, computeUsageRowBreakdown(row, { fallbackUnitRates: weightedFallback }));
  }

  const totalBase = computeUsageRowBreakdown(usage.total, { fallbackUnitRates: weightedFallback });
  const useModelCostTotal = preferLive && pricedModelCount > 0 && modelLiveCostSum > 0;
  const total: UsageCacheBreakdown = {
    ...totalBase,
    estimatedCostUsd: useModelCostTotal ? roundMoney(modelLiveCostSum) : totalBase.estimatedCostUsd,
    cacheReadSavingsUsd: hasPricedCacheModel ? roundMoney(modelReadSavingsSum) : totalBase.cacheReadSavingsUsd,
    cacheWritePremiumUsd: hasPricedCacheModel ? roundMoney(modelWritePremiumSum) : totalBase.cacheWritePremiumUsd,
    netCacheSavingsUsd: hasPricedCacheModel
      ? roundMoney(modelReadSavingsSum - modelWritePremiumSum)
      : totalBase.netCacheSavingsUsd,
    costSource: useModelCostTotal ? "live_pricing" : totalBase.costSource,
  };

  return {
    total,
    byModel,
    byProject,
    byHarness,
    byDay,
    pricingBasis: useModelCostTotal
      ? "live"
      : catalog.mode === "cached"
        ? "cached"
        : pricedModelCount > 0
          ? "builtin"
          : "reported",
    pricedModelCount,
    totalModelCount: usage.byModel.length,
  };
}
