/** Public upstream identifiers supported for real-time model pricing & leaderboard sync. */
export type PricingUpstreamSourceId = "models.dev" | "openrouter";
export type ModelPricingSourceId = PricingUpstreamSourceId | "builtin";

export interface ModelLeaderboardMetrics {
  /** Composite intelligence score (0-100 scale, null if unrated). */
  intelligenceIndex: number | null;
  /** Coding / agentic benchmark score (0-100 scale, null if unrated). */
  codingIndex: number | null;
  /** Arena Elo rating (null if unrated). */
  arenaElo: number | null;
  /** Deterministic leaderboard rank among rated models (1-based). */
  rank: number | null;
}

export interface ModelPricingEntry {
  /** Canonical normalized model identifier (e.g. "claude-opus-5.6", "gpt-5.4"). */
  id: string;
  /** Human-friendly display title. */
  name: string;
  /** Normalized vendor key (e.g. "anthropic", "openai", "google", "deepseek"). */
  vendor: string;
  /** Fresh input unit price in USD per 1M tokens. */
  inputPerM: number;
  /** Output unit price in USD per 1M tokens. */
  outputPerM: number;
  /** Cache read unit price in USD per 1M tokens (null when unquoted). */
  cacheReadPerM: number | null;
  /** Cache write unit price in USD per 1M tokens (null when unquoted / no write surcharge). */
  cacheWritePerM: number | null;
  /** Maximum context window tokens (null if unknown). */
  contextWindow: number | null;
  /** Maximum output completion tokens (null if unknown). */
  maxOutput: number | null;
  /** Whether the model supports reasoning / thinking effort modes. */
  reasoning: boolean;
  /** Origin source of the active pricing numbers. */
  source: ModelPricingSourceId;
  /** Optional ISO release date string (YYYY-MM-DD). */
  releaseDate?: string;
  /** Epoch ms when this entry was recorded/synced. */
  updatedAt: number;
  /** Optional real-time benchmark & leaderboard metrics. */
  leaderboard?: ModelLeaderboardMetrics;
}

export interface UpstreamSyncSourceState {
  source: PricingUpstreamSourceId;
  ok: boolean;
  count: number;
  fetchedAt: number | null;
  error?: string;
}

export interface ModelPricingCatalogSnapshot {
  entries: ModelPricingEntry[];
  sources: Record<PricingUpstreamSourceId, UpstreamSyncSourceState>;
  syncedAt: number | null;
  mode: "live" | "cached" | "builtin";
}

export interface UnitRateProfile {
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
  cacheWritePerM: number;
}

export interface UsageCacheBreakdown {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  promptTokens: number;
  totalTokens: number;
  inputPct: number;
  cacheReadPct: number;
  cacheWritePct: number;
  outputPct: number;
  /** Cache read / (input + cacheRead + cacheWrite) * 100; null when promptTokens === 0. */
  cacheHitRatePct: number | null;
  /** Original reported costUsd from UsageRow. */
  rawCostUsd: number;
  /** Effective USD cost (driven by live upstream pricing when active, or reported cost). */
  estimatedCostUsd: number;
  /** Gross savings from cache reads vs fresh input price (USD, >= 0). */
  cacheReadSavingsUsd: number;
  /** Extra surcharge paid for cache writes above fresh input price (USD, >= 0). */
  cacheWritePremiumUsd: number;
  /** Net cache savings = cacheReadSavingsUsd - cacheWritePremiumUsd (null when unpriced). */
  netCacheSavingsUsd: number | null;
  /** Matched catalog pricing entry (for model rows). */
  matchedPrice: ModelPricingEntry | null;
  /** Indicates whether estimatedCostUsd used live synced pricing, builtin pricing, or raw reported cost. */
  costSource: "live_pricing" | "builtin_pricing" | "reported";
}

export interface AggregatedUsageAnalytics {
  total: UsageCacheBreakdown;
  byModel: ReadonlyMap<string, UsageCacheBreakdown>;
  byProject: ReadonlyMap<string, UsageCacheBreakdown>;
  byHarness: ReadonlyMap<string, UsageCacheBreakdown>;
  byDay: ReadonlyMap<string, UsageCacheBreakdown>;
  pricingBasis: "live" | "cached" | "builtin" | "reported";
  pricedModelCount: number;
  totalModelCount: number;
}
const CONTEXT_BRACKET_RE = /\[(?:\d+(?:\.\d+)?[kmg])\]$/i;
const PAREN_EFFORT_RE = /\s*\((?:low|medium|high|xhigh|max|minimal|fast|thinking|nothinking)\)\s*$/i;
const COLON_EFFORT_RE = /:(?:low|medium|high|xhigh|max|minimal|off|none|auto|fast|persistent)$/i;

/**
 * Canonicalizes a model ID for pricing/leaderboard matching by removing leading provider
 * prefixes (`anthropic/`, `demo/`), context tags (`[1m]`), and reasoning effort suffixes.
 */
export function normalizeModelPricingKey(rawModel: string): string {
  let name = String(rawModel ?? "").trim();
  if (!name) return "";
  const slash = name.lastIndexOf("/");
  if (slash !== -1) name = name.slice(slash + 1);
  name = name
    .replace(CONTEXT_BRACKET_RE, "")
    .replace(PAREN_EFFORT_RE, "")
    .replace(COLON_EFFORT_RE, "")
    .trim();
  return name.toLowerCase();
}
