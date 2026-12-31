import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  BUILTIN_MODEL_PRICING_ENTRIES,
  PUBLIC_PRICING_UPSTREAMS,
  computeAggregatedUsageAnalytics,
  computeUsageRowBreakdown,
  createBuiltinPricingCatalogSnapshot,
  effectiveCacheWriteRatePerM,
  mergePricingCatalogs,
  normalizeModelPricingKey,
  parseModelsDevPricingPayload,
  parseOpenRouterModelsPayload,
  resolveModelPricing,
  validatePublicPricingUpstreamUrl,
  type UsageRow,
} from "../src/index.ts";

describe("b32 modelPricing: SSRF allowlist & upstream parsing", () => {
  test("validatePublicPricingUpstreamUrl allows ONLY public allowlisted HTTPS endpoints and blocks SSRF vectors", () => {
    assert.equal(validatePublicPricingUpstreamUrl(PUBLIC_PRICING_UPSTREAMS["models.dev"]).ok, true);
    assert.equal(validatePublicPricingUpstreamUrl(PUBLIC_PRICING_UPSTREAMS.openrouter).ok, true);

    const blockedUrls = [
      "http://models.dev/api.json",
      "https://127.0.0.1/api.json",
      "https://localhost/api.json",
      "https://[::1]/api.json",
      "https://10.0.0.8/api/v1/models",
      "https://169.254.169.254/latest/meta-data/",
      "https://gateway.internal/api.json",
      "https://router.local/api/v1/models",
      "https://user:pass@models.dev/api.json",
      "https://models.dev:8443/api.json",
      "https://models.dev/other-path",
      "https://openrouter.ai/api/v1/chat/completions",
      "https://evil.example.com/api.json",
      "file:///etc/passwd",
      "not-a-url",
    ];
    for (const bad of blockedUrls) {
      const res = validatePublicPricingUpstreamUrl(bad);
      assert.equal(res.ok, false, `must reject unsafe URL: ${bad}`);
    }
  });

  test("parseModelsDevPricingPayload prefers first-party providers and parses 4-part cache rates", () => {
    const now = Date.UTC(2026, 11, 31, 8, 0, 0);
    const payload = {
      reseller: {
        models: {
          "claude-opus-4-6": {
            id: "claude-opus-4-6",
            name: "Reseller Opus",
            cost: { input: 99, output: 199, cache_read: 50 },
            limit: { context: 100_000, output: 8_000 },
          },
          "zero-stub": {
            id: "zero-stub",
            cost: { input: 0, output: 0 },
          },
        },
      },
      anthropic: {
        models: {
          "claude-opus-4-6": {
            id: "claude-opus-4-6",
            name: "Claude Opus 4.6",
            reasoning: true,
            release_date: "2026-02-01",
            cost: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
            limit: { context: 200_000, output: 64_000 },
          },
        },
      },
    };
    const entries = parseModelsDevPricingPayload(payload, now);
    assert.equal(entries.length, 1, "third-party zero stub must be skipped and first-party must win");
    const opus = entries[0]!;
    assert.equal(opus.id, "claude-opus-4-6");
    assert.equal(opus.vendor, "anthropic");
    assert.equal(opus.inputPerM, 5);
    assert.equal(opus.outputPerM, 25);
    assert.equal(opus.cacheReadPerM, 0.5);
    assert.equal(opus.cacheWritePerM, 6.25);
    assert.equal(opus.contextWindow, 200_000);
    assert.equal(opus.reasoning, true);
  });

  test("parseOpenRouterModelsPayload converts $/token to $/1M, skips :batch/:free variants, and parses benchmarks", () => {
    const now = Date.UTC(2026, 11, 31, 8, 0, 0);
    const payload = {
      data: [
        {
          id: "anthropic/claude-opus-5.6",
          name: "Anthropic: Claude Opus 5.6",
          context_length: 1_000_000,
          top_provider: { max_completion_tokens: 128_000 },
          pricing: {
            prompt: "0.000004",
            completion: "0.00002",
            input_cache_read: "0.0000002",
            input_cache_write: "0.000005",
          },
          reasoning: { default_enabled: true },
          benchmarks: {
            artificial_analysis: { intelligence_index: 65, coding_agent_index: 60 },
            design_arena: [
              { category: "3d", elo: 1450 },
              { category: "codecategories", elo: 1503 },
            ],
          },
        },
        {
          id: "anthropic/claude-opus-5.6:batch",
          name: "Anthropic: Claude Opus 5.6 (batch)",
          context_length: 1_000_000,
          pricing: { prompt: "0.000002", completion: "0.00001" },
        },
      ],
    };
    const entries = parseOpenRouterModelsPayload(payload, now);
    assert.equal(entries.length, 1, ":batch duplicate must be filtered out");
    const m = entries[0]!;
    assert.equal(m.id, "claude-opus-5.6");
    assert.equal(m.name, "Claude Opus 5.6");
    assert.equal(m.inputPerM, 4);
    assert.equal(m.outputPerM, 20);
    assert.equal(m.cacheReadPerM, 0.2);
    assert.equal(m.cacheWritePerM, 5);
    assert.equal(m.leaderboard?.intelligenceIndex, 65);
    assert.equal(m.leaderboard?.codingIndex, 60);
    assert.equal(m.leaderboard?.arenaElo, 1503);
  });

  test("mergePricingCatalogs combines models.dev first-party rates with OpenRouter leaderboards and assigns deterministic ranks", () => {
    const now = Date.UTC(2026, 11, 31, 9, 0, 0);
    const md = parseModelsDevPricingPayload(
      {
        anthropic: {
          models: {
            "claude-opus-5.6": {
              id: "claude-opus-5.6",
              name: "Claude Opus 5.6",
              reasoning: true,
              cost: { input: 3.5, output: 18, cache_read: 0.18, cache_write: 4.375 },
              limit: { context: 1_000_000, output: 128_000 },
            },
          },
        },
      },
      now,
    );
    const or = parseOpenRouterModelsPayload(
      {
        data: [
          {
            id: "anthropic/claude-opus-5.6",
            name: "Anthropic: Claude Opus 5.6",
            context_length: 1_000_000,
            pricing: { prompt: "0.000004", completion: "0.00002", input_cache_read: "0.0000002" },
            benchmarks: { artificial_analysis: { intelligence_index: 68, coding_agent_index: 63 }, design_arena: [{ category: "codecategories", elo: 1520 }] },
          },
        ],
      },
      now,
    );
    const merged = mergePricingCatalogs({
      modelsDev: md,
      openRouter: or,
      sources: {
        "models.dev": { source: "models.dev", ok: true, count: md.length, fetchedAt: now },
        openrouter: { source: "openrouter", ok: true, count: or.length, fetchedAt: now },
      },
      syncedAt: now,
      mode: "live",
    });

    const opus = merged.entries.find((e) => e.id === "claude-opus-5.6");
    assert.ok(opus);
    assert.equal(opus.source, "models.dev", "models.dev first-party price takes precedence");
    assert.equal(opus.inputPerM, 3.5);
    assert.equal(opus.cacheWritePerM, 4.375);
    assert.equal(opus.leaderboard?.intelligenceIndex, 68, "OpenRouter live leaderboard overlays cleanly");
    assert.equal(opus.leaderboard?.rank, 1);
  });
});

describe("b32 usageCacheAnalytics: token composition, hit rate, net savings & live-price linkage", () => {
  test("normalizeModelPricingKey & resolveModelPricing match prefixes, effort tags, dot/hyphen variants and nearest version", () => {
    assert.equal(normalizeModelPricingKey("anthropic/claude-opus-4-6[1m]"), "claude-opus-4-6");
    assert.equal(normalizeModelPricingKey("demo/gpt-5.4-codex:high"), "gpt-5.4-codex");
    assert.equal(normalizeModelPricingKey("deepseek-reasoner (high)"), "deepseek-reasoner");

    const dotHit = resolveModelPricing("claude-opus-4.6", BUILTIN_MODEL_PRICING_ENTRIES);
    assert.equal(dotHit?.id, "claude-opus-4-6");

    const nearestHit = resolveModelPricing("claude-sonnet-5.7", BUILTIN_MODEL_PRICING_ENTRIES);
    assert.equal(nearestHit?.id, "claude-sonnet-5.6");
  });

  test("computeUsageRowBreakdown calculates exact 4-segment percentages, hit rate, and net cache savings", () => {
    const row: UsageRow = {
      key: "claude-opus-4-6",
      label: "claude-opus-4-6",
      sessions: 10,
      steps: 120,
      prompts: 40,
      input: 1_000_000, // $5.00
      cacheRead: 4_000_000, // $2.00 instead of $20.00 -> saves $18.00
      cacheWrite: 1_000_000, // $6.25 instead of $5.00 -> write premium $1.25
      output: 200_000, // $5.00
      costUsd: 18.25,
    };
    const bd = computeUsageRowBreakdown(row, {
      modelId: "claude-opus-4-6",
      catalog: BUILTIN_MODEL_PRICING_ENTRIES,
      preferCatalogCost: true,
    });
    assert.equal(bd.promptTokens, 6_000_000);
    assert.equal(bd.totalTokens, 6_200_000);
    assert.equal(bd.cacheHitRatePct, 66.7); // 4M / 6M = 66.666...%
    assert.equal(bd.cacheReadSavingsUsd, 18);
    assert.equal(bd.cacheWritePremiumUsd, 1.25);
    assert.equal(bd.netCacheSavingsUsd, 16.75);
    assert.equal(bd.estimatedCostUsd, 18.25);
    assert.equal(
      Math.round((bd.inputPct + bd.cacheReadPct + bd.cacheWritePct + bd.outputPct) * 10) / 10,
      100,
    );

    // Anthropic without explicit cacheWrite derives 1.25x input; non-Anthropic defaults to 1.0x input.
    assert.equal(
      effectiveCacheWriteRatePerM({ vendor: "anthropic", inputPerM: 4, cacheReadPerM: 0.2, cacheWritePerM: null }),
      5,
    );
    assert.equal(
      effectiveCacheWriteRatePerM({ vendor: "openai", inputPerM: 2.5, cacheReadPerM: 0.25, cacheWritePerM: null }),
      2.5,
    );
  });

  test("computeAggregatedUsageAnalytics preserves reported cost offline and switches to live-recomputed cost after upstream sync", () => {
    const modelRow: UsageRow = {
      key: "claude-opus-4-6",
      label: "claude-opus-4-6",
      sessions: 5,
      steps: 40,
      prompts: 12,
      input: 1_000_000,
      cacheRead: 2_000_000,
      cacheWrite: 500_000,
      output: 100_000,
      costUsd: 8.4,
    };
    const usage = {
      total: { ...modelRow, key: "total", label: "total" },
      byModel: [modelRow],
      byProject: [{ ...modelRow, key: "/workspace/demo", label: "demo" }],
      byHarness: [{ ...modelRow, key: "claude", label: "claude" }],
      byDay: [{ ...modelRow, key: "2026-12-30", label: "2026-12-30" }],
    };

    const offlineCatalog = createBuiltinPricingCatalogSnapshot();
    const offline = computeAggregatedUsageAnalytics(usage, offlineCatalog);
    assert.equal(offline.total.estimatedCostUsd, 8.4, "offline mode preserves reported headline costUsd");
    assert.ok((offline.total.netCacheSavingsUsd ?? 0) > 8, "offline mode still computes net cache savings");

    // Simulate live upstream price drop on claude-opus-4-6 (input $2, output $10, cacheRead $0.2, cacheWrite $2.5)
    const now = Date.UTC(2026, 11, 31, 10, 0, 0);
    const liveCatalog = mergePricingCatalogs({
      modelsDev: parseModelsDevPricingPayload(
        {
          anthropic: {
            models: {
              "claude-opus-4-6": {
                id: "claude-opus-4-6",
                name: "Claude Opus 4.6",
                cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
                limit: { context: 200_000, output: 64_000 },
              },
            },
          },
        },
        now,
      ),
      sources: {
        "models.dev": { source: "models.dev", ok: true, count: 1, fetchedAt: now },
        openrouter: { source: "openrouter", ok: false, count: 0, fetchedAt: null },
      },
      syncedAt: now,
      mode: "live",
    });

    const live = computeAggregatedUsageAnalytics(usage, liveCatalog);
    // Expected: 1M*2 + 2M*0.2 + 0.5M*2.5 + 0.1M*10 = 2 + 0.4 + 1.25 + 1 = $4.65
    assert.equal(live.pricingBasis, "live");
    assert.equal(live.total.estimatedCostUsd, 4.65);
    assert.equal(live.byModel.get("claude-opus-4-6")?.estimatedCostUsd, 4.65);
    // Net cache savings: read 2M*(2-0.2)=$3.60 minus write 0.5M*(2.5-2)=$0.25 = $3.35
    assert.equal(live.total.netCacheSavingsUsd, 3.35);
  });
});
