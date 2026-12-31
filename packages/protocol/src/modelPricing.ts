import { BUILTIN_MODEL_PRICING_ENTRIES } from "./modelPricingBuiltin.ts";
export { BUILTIN_MODEL_PRICING_ENTRIES };
export {
  computeAggregatedUsageAnalytics,
  computeUsageRowBreakdown,
  effectiveCacheWriteRatePerM,
  resolveModelPricing,
  toUnitRateProfile,
} from "./usageCacheAnalytics.ts";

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

/** Public compliant upstream endpoints (strictly HTTPS, zero private gateways). */
export const PUBLIC_PRICING_UPSTREAMS: Readonly<Record<PricingUpstreamSourceId, string>> = {
  "models.dev": "https://models.dev/api.json",
  openrouter: "https://openrouter.ai/api/v1/models",
};

const ALLOWED_UPSTREAM_ENDPOINTS: Readonly<Record<string, ReadonlySet<string>>> = {
  "models.dev": new Set(["/api.json"]),
  "openrouter.ai": new Set(["/api/v1/models"]),
};

/** Default cache freshness window (6 hours) matching upstream pricing cadence. */
export const MODEL_PRICING_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** Default network fetch timeout per upstream source (12 seconds). */
export const MODEL_PRICING_FETCH_TIMEOUT_MS = 12_000;
/** Maximum accepted upstream JSON payload size (16 MB) to guard memory. */
export const MODEL_PRICING_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const FIRST_PARTY_PROVIDERS: readonly string[] = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "xai",
  "x-ai",
  "alibaba",
  "qwen",
  "moonshotai",
  "zhipuai",
  "zai",
  "z-ai",
  "minimax",
  "mistral",
  "mistralai",
  "xiaomi",
  "stepfun",
  "tencent",
  "baidu",
];

const FIRST_PARTY_PROVIDER_SET = new Set(FIRST_PARTY_PROVIDERS);

const VENDOR_NORMALIZATION: Readonly<Record<string, string>> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  deepseek: "deepseek",
  xai: "xai",
  "x-ai": "xai",
  alibaba: "qwen",
  qwen: "qwen",
  moonshot: "moonshot",
  moonshotai: "moonshot",
  zhipu: "zhipu",
  zhipuai: "zhipu",
  zai: "zhipu",
  "z-ai": "zhipu",
  minimax: "minimax",
  mistral: "mistral",
  mistralai: "mistral",
  xiaomi: "xiaomi",
  stepfun: "stepfun",
  tencent: "tencent",
  baidu: "baidu",
  meta: "meta",
  "meta-llama": "meta",
};

const VARIANT_SUFFIX_RE = /:(?:batch|free|nitro|floor|exacto|extended|beta)$/i;
const CONTEXT_BRACKET_RE = /\[(?:\d+(?:\.\d+)?[kmg])\]$/i;
const PAREN_EFFORT_RE = /\s*\((?:low|medium|high|xhigh|max|minimal|fast|thinking|nothinking)\)\s*$/i;
const COLON_EFFORT_RE = /:(?:low|medium|high|xhigh|max|minimal|off|none|auto|fast|persistent)$/i;

/**
 * Validates that an upstream sync URL strictly points to an allowlisted public HTTPS endpoint,
 * blocking SSRF vectors (HTTP, IP literals, localhost, private/internal domains, userinfo,
 * non-443 ports, and arbitrary paths).
 */
export function validatePublicPricingUpstreamUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "https_required" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "credentials_disallowed" };
  }
  if (parsed.port && parsed.port !== "443") {
    return { ok: false, reason: "non_standard_port" };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.includes(":") ||
    IPV4_LITERAL_RE.test(host)
  ) {
    return { ok: false, reason: "private_or_ip_host_blocked" };
  }
  const allowedPaths = ALLOWED_UPSTREAM_ENDPOINTS[host];
  if (!allowedPaths) {
    return { ok: false, reason: "host_not_allowlisted" };
  }
  if (!allowedPaths.has(parsed.pathname)) {
    return { ok: false, reason: "path_not_allowlisted" };
  }
  return { ok: true, url: parsed };
}

function roundRate(value: number): number {
  return Number(value.toFixed(6));
}

function toNonNegNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function toPosInt(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function inferVendorFromModelId(modelId: string, fallback = "other"): string {
  const low = modelId.toLowerCase();
  if (low.startsWith("claude")) return "anthropic";
  if (/^(?:gpt|o[134](?:-|$)|codex)/.test(low)) return "openai";
  if (/^(?:gemini|gemma)/.test(low)) return "google";
  if (low.startsWith("deepseek")) return "deepseek";
  if (low.startsWith("grok")) return "xai";
  if (/^(?:qwen|qwq|qvq)/.test(low)) return "qwen";
  if (/^(?:kimi|moonshot)/.test(low)) return "moonshot";
  if (/^(?:glm|chatglm)/.test(low)) return "zhipu";
  if (low.startsWith("minimax")) return "minimax";
  if (/^(?:mistral|mixtral|codestral)/.test(low)) return "mistral";
  if (low.startsWith("mimo")) return "xiaomi";
  if (low.startsWith("step-")) return "stepfun";
  if (/^(?:hy\d|hunyuan)/.test(low)) return "tencent";
  if (low.startsWith("ernie")) return "baidu";
  if (low.startsWith("llama")) return "meta";
  return VENDOR_NORMALIZATION[fallback.toLowerCase()] ?? (fallback.toLowerCase() || "other");
}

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

function cleanDisplayModelName(rawName: unknown, fallbackId: string): string {
  if (typeof rawName !== "string" || !rawName.trim()) return fallbackId;
  const trimmed = rawName.trim();
  const colonIdx = trimmed.indexOf(": ");
  if (colonIdx > 0 && colonIdx < 24) {
    return trimmed.slice(colonIdx + 2).trim() || trimmed;
  }
  return trimmed;
}

export function createBuiltinPricingCatalogSnapshot(): ModelPricingCatalogSnapshot {
  return {
    entries: BUILTIN_MODEL_PRICING_ENTRIES.map((e) => ({
      ...e,
      ...(e.leaderboard ? { leaderboard: { ...e.leaderboard } } : {}),
    })),
    sources: {
      "models.dev": { source: "models.dev", ok: false, count: 0, fetchedAt: null },
      openrouter: { source: "openrouter", ok: false, count: 0, fetchedAt: null },
    },
    syncedAt: null,
    mode: "builtin",
  };
}

/** Parses `https://models.dev/api.json` with first-party provider precedence. */
export function parseModelsDevPricingPayload(raw: unknown, fetchedAt: number): ModelPricingEntry[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const root = raw as Record<string, unknown>;
  const providerOrder = [
    ...FIRST_PARTY_PROVIDERS.filter((p) => p in root),
    ...Object.keys(root).filter((p) => !FIRST_PARTY_PROVIDERS.includes(p)),
  ];
  const byId = new Map<string, { rank: number; entry: ModelPricingEntry }>();

  for (let pIdx = 0; pIdx < providerOrder.length; pIdx += 1) {
    const providerKey = providerOrder[pIdx]!;
    const providerObj = root[providerKey];
    if (!providerObj || typeof providerObj !== "object") continue;
    const models = (providerObj as { models?: unknown }).models;
    if (!models || typeof models !== "object" || Array.isArray(models)) continue;
    const isFirstParty = FIRST_PARTY_PROVIDER_SET.has(providerKey);

    for (const [rawKey, item] of Object.entries(models as Record<string, unknown>)) {
      if (!item || typeof item !== "object") continue;
      const m = item as Record<string, unknown>;
      const rawId = typeof m.id === "string" && m.id.trim() ? m.id.trim() : rawKey;
      if (VARIANT_SUFFIX_RE.test(rawId)) continue;
      const id = normalizeModelPricingKey(rawId);
      if (!id) continue;

      const cost = m.cost && typeof m.cost === "object" ? (m.cost as Record<string, unknown>) : null;
      if (!cost) continue;
      const inputPerM = toNonNegNumber(cost.input);
      const outputPerM = toNonNegNumber(cost.output);
      if (inputPerM === null || outputPerM === null) continue;
      if (!isFirstParty && inputPerM === 0 && outputPerM === 0) continue;

      const cacheReadPerM = toNonNegNumber(cost.cache_read);
      const cacheWritePerM = toNonNegNumber(cost.cache_write);
      const limit = m.limit && typeof m.limit === "object" ? (m.limit as Record<string, unknown>) : null;
      const contextWindow = toPosInt(limit?.context);
      const maxOutput = toPosInt(limit?.output);

      const priorityScore =
        (isFirstParty ? 100 : 0) +
        (cacheReadPerM !== null ? 4 : 0) +
        (cacheWritePerM !== null ? 2 : 0) +
        (contextWindow !== null ? 1 : 0);

      const prev = byId.get(id);
      if (prev && prev.rank >= priorityScore) continue;

      byId.set(id, {
        rank: priorityScore,
        entry: {
          id,
          name: cleanDisplayModelName(m.name, id),
          vendor: inferVendorFromModelId(id, providerKey),
          inputPerM: roundRate(inputPerM),
          outputPerM: roundRate(outputPerM),
          cacheReadPerM: cacheReadPerM !== null ? roundRate(cacheReadPerM) : null,
          cacheWritePerM: cacheWritePerM !== null ? roundRate(cacheWritePerM) : null,
          contextWindow,
          maxOutput,
          reasoning: Boolean(m.reasoning),
          source: "models.dev",
          ...(typeof m.release_date === "string" && m.release_date ? { releaseDate: m.release_date } : {}),
          updatedAt: fetchedAt,
        },
      });
    }
  }

  return [...byId.values()].map((v) => v.entry);
}

/** Parses `https://openrouter.ai/api/v1/models` extracting pricing, cache rates, specs, and benchmarks. */
export function parseOpenRouterModelsPayload(raw: unknown, fetchedAt: number): ModelPricingEntry[] {
  const list =
    raw && typeof raw === "object" && Array.isArray((raw as { data?: unknown }).data)
      ? ((raw as { data: unknown[] }).data)
      : [];
  if (list.length === 0) return [];

  const byId = new Map<string, ModelPricingEntry>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const rawId = typeof m.id === "string" ? m.id.trim() : "";
    if (!rawId || VARIANT_SUFFIX_RE.test(rawId)) continue;
    const slash = rawId.indexOf("/");
    const rawVendor = slash > 0 ? rawId.slice(0, slash) : "other";
    const id = normalizeModelPricingKey(rawId);
    if (!id) continue;

    const pricing = m.pricing && typeof m.pricing === "object" ? (m.pricing as Record<string, unknown>) : null;
    const promptPerTok = toNonNegNumber(pricing?.prompt);
    const compPerTok = toNonNegNumber(pricing?.completion);
    if (promptPerTok === null || compPerTok === null) continue;
    const inputPerM = roundRate(promptPerTok * 1_000_000);
    const outputPerM = roundRate(compPerTok * 1_000_000);
    const crPerTok = toNonNegNumber(pricing?.input_cache_read);
    const cwPerTok = toNonNegNumber(pricing?.input_cache_write);
    const cacheReadPerM = crPerTok !== null ? roundRate(crPerTok * 1_000_000) : null;
    const cacheWritePerM = cwPerTok !== null ? roundRate(cwPerTok * 1_000_000) : null;

    const topProv =
      m.top_provider && typeof m.top_provider === "object"
        ? (m.top_provider as Record<string, unknown>)
        : null;
    const contextWindow = toPosInt(m.context_length) ?? toPosInt(topProv?.context_length);
    const maxOutput = toPosInt(topProv?.max_completion_tokens);

    const supportedParams = Array.isArray(m.supported_parameters)
      ? m.supported_parameters.map((x) => String(x))
      : [];
    const reasoning =
      Boolean(m.reasoning && typeof m.reasoning === "object") ||
      supportedParams.includes("reasoning") ||
      supportedParams.includes("include_reasoning");

    let leaderboard: ModelLeaderboardMetrics | undefined;
    const bm = m.benchmarks && typeof m.benchmarks === "object" ? (m.benchmarks as Record<string, unknown>) : null;
    if (bm) {
      const aa =
        bm.artificial_analysis && typeof bm.artificial_analysis === "object"
          ? (bm.artificial_analysis as Record<string, unknown>)
          : null;
      const intelligenceIndex = toNonNegNumber(aa?.intelligence_index);
      const codingIndex =
        toNonNegNumber(aa?.coding_agent_index) ??
        toNonNegNumber(aa?.coding_index) ??
        toNonNegNumber(aa?.agentic_index);
      let arenaElo: number | null = null;
      if (Array.isArray(bm.design_arena)) {
        const arenas = bm.design_arena.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
        const codeArena = arenas.find((x) => x.category === "codecategories" && toPosInt(x.elo) !== null);
        if (codeArena) {
          arenaElo = toPosInt(codeArena.elo);
        } else {
          for (const a of arenas) {
            const elo = toPosInt(a.elo);
            if (elo !== null && (arenaElo === null || elo > arenaElo)) arenaElo = elo;
          }
        }
      }
      if (intelligenceIndex !== null || codingIndex !== null || arenaElo !== null) {
        leaderboard = {
          intelligenceIndex,
          codingIndex,
          arenaElo,
          rank: null,
        };
      }
    }

    const existing = byId.get(id);
    if (existing && existing.leaderboard && !leaderboard) continue;
    byId.set(id, {
      id,
      name: cleanDisplayModelName(m.name, id),
      vendor: inferVendorFromModelId(id, rawVendor),
      inputPerM,
      outputPerM,
      cacheReadPerM,
      cacheWritePerM,
      contextWindow,
      maxOutput,
      reasoning,
      source: "openrouter",
      updatedAt: fetchedAt,
      ...(leaderboard ? { leaderboard } : {}),
    });
  }
  return [...byId.values()];
}

function scoreForRanking(entry: ModelPricingEntry): number {
  const lb = entry.leaderboard;
  if (!lb) return -1;
  if (lb.intelligenceIndex !== null) return lb.intelligenceIndex * 100 + (lb.codingIndex ?? 0) + (lb.arenaElo ?? 0) / 1000;
  if (lb.codingIndex !== null) return lb.codingIndex * 90 + (lb.arenaElo ?? 0) / 1000;
  if (lb.arenaElo !== null) return lb.arenaElo / 25;
  return -1;
}

/**
 * Merges built-in offline baseline with live `models.dev` (authoritative 1st-party pricing)
 * and `OpenRouter` (real-time benchmarks + extended catalog), computing deterministic ranks.
 */
export function mergePricingCatalogs(opts: {
  builtin?: readonly ModelPricingEntry[];
  modelsDev?: readonly ModelPricingEntry[];
  openRouter?: readonly ModelPricingEntry[];
  sources: Record<PricingUpstreamSourceId, UpstreamSyncSourceState>;
  syncedAt: number | null;
  mode: "live" | "cached" | "builtin";
}): ModelPricingCatalogSnapshot {
  const builtin = opts.builtin ?? BUILTIN_MODEL_PRICING_ENTRIES;
  const merged = new Map<string, ModelPricingEntry>();

  for (const e of builtin) {
    merged.set(e.id, { ...e, ...(e.leaderboard ? { leaderboard: { ...e.leaderboard } } : {}) });
  }

  for (const e of opts.openRouter ?? []) {
    const prev = merged.get(e.id);
    if (!prev) {
      merged.set(e.id, { ...e, ...(e.leaderboard ? { leaderboard: { ...e.leaderboard } } : {}) });
    } else {
      merged.set(e.id, {
        ...prev,
        name: e.name || prev.name,
        vendor: e.vendor !== "other" ? e.vendor : prev.vendor,
        inputPerM: e.inputPerM,
        outputPerM: e.outputPerM,
        cacheReadPerM: e.cacheReadPerM ?? prev.cacheReadPerM,
        cacheWritePerM: e.cacheWritePerM ?? prev.cacheWritePerM,
        contextWindow: e.contextWindow ?? prev.contextWindow,
        maxOutput: e.maxOutput ?? prev.maxOutput,
        reasoning: e.reasoning || prev.reasoning,
        source: "openrouter",
        updatedAt: e.updatedAt,
        leaderboard: e.leaderboard
          ? {
              intelligenceIndex: e.leaderboard.intelligenceIndex ?? prev.leaderboard?.intelligenceIndex ?? null,
              codingIndex: e.leaderboard.codingIndex ?? prev.leaderboard?.codingIndex ?? null,
              arenaElo: e.leaderboard.arenaElo ?? prev.leaderboard?.arenaElo ?? null,
              rank: null,
            }
          : prev.leaderboard,
      });
    }
  }

  for (const e of opts.modelsDev ?? []) {
    const prev = merged.get(e.id);
    if (!prev) {
      merged.set(e.id, { ...e });
    } else {
      merged.set(e.id, {
        ...prev,
        name: e.name || prev.name,
        vendor: e.vendor !== "other" ? e.vendor : prev.vendor,
        inputPerM: e.inputPerM,
        outputPerM: e.outputPerM,
        cacheReadPerM: e.cacheReadPerM ?? prev.cacheReadPerM,
        cacheWritePerM: e.cacheWritePerM ?? prev.cacheWritePerM,
        contextWindow: e.contextWindow ?? prev.contextWindow,
        maxOutput: e.maxOutput ?? prev.maxOutput,
        reasoning: e.reasoning || prev.reasoning,
        source: "models.dev",
        ...(e.releaseDate ? { releaseDate: e.releaseDate } : {}),
        updatedAt: e.updatedAt,
      });
    }
  }

  const all = [...merged.values()];
  const ranked = all
    .filter((e) => scoreForRanking(e) >= 0)
    .sort((a, b) => scoreForRanking(b) - scoreForRanking(a) || a.id.localeCompare(b.id));
  for (let i = 0; i < ranked.length; i += 1) {
    if (ranked[i]!.leaderboard) {
      ranked[i]!.leaderboard!.rank = i + 1;
    }
  }

  all.sort((a, b) => {
    const ra = a.leaderboard?.rank ?? Number.MAX_SAFE_INTEGER;
    const rb = b.leaderboard?.rank ?? Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return a.id.localeCompare(b.id);
  });

  return {
    entries: all,
    sources: opts.sources,
    syncedAt: opts.syncedAt,
    mode: opts.mode,
  };
}
