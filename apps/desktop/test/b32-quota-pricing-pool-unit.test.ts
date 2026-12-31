import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { RegisteredAccountView } from "@herdr-pocket/protocol";
import {
  computeCacheDiscountPct,
  formatCompactTokenCount,
  formatContextWindowShort,
  formatUsdPricePerM,
  resolveProviderCardHeaderBadges,
  resolveProviderPoolHealth,
  sortAccountsForPoolDisplay,
} from "../src/lib/quotaPoolHelpers.ts";
import {
  getModelPricingStoreSnapshot,
  resetModelPricingStoreForTest,
  syncModelPricingFromUpstream,
} from "../src/lib/modelPricingStore.ts";

const NOW_MS = Date.UTC(2026, 11, 31, 12, 0, 0);

function makeAcct(overrides: Partial<RegisteredAccountView> & { id: string }): RegisteredAccountView {
  return {
    provider: "codex",
    accountKey: `acct:${overrides.id}`,
    label: `acct-${overrides.id}`,
    isActive: false,
    switchable: true,
    status: "ok",
    lastSeenAt: NOW_MS - 30_000,
    hostId: "host-mac",
    hostName: "MacBook",
    ...overrides,
  };
}

afterEach(() => {
  resetModelPricingStoreForTest();
});

describe("b32 quotaPoolHelpers: duplicate badge elimination & pool ranking", () => {
  test("resolveProviderCardHeaderBadges eliminates duplicate '已用完' badges on exhausted cards", () => {
    const exhausted = resolveProviderCardHeaderBadges({
      alertSeverity: "exhausted",
      minRemainPct: 0,
      tone: "bad",
      overallRemainLabel: "已用完",
    });
    assert.equal(exhausted.length, 1, "exhausted card must render exactly 1 '已用完' badge, never 2");
    assert.equal(exhausted[0]?.label, "已用完");
    assert.equal(exhausted[0]?.tone, "blush");

    const critical = resolveProviderCardHeaderBadges({
      alertSeverity: "critical",
      minRemainPct: 8,
      tone: "bad",
      overallRemainLabel: "剩 8%",
    });
    assert.deepEqual(
      critical.map((b) => b.label),
      ["额度告急", "剩 8%"],
      "distinct severity and remaining % badges are both preserved",
    );

    const healthy = resolveProviderCardHeaderBadges({
      alertSeverity: null,
      minRemainPct: 82,
      tone: "ok",
      overallRemainLabel: "剩 82%",
    });
    assert.deepEqual(
      healthy.map((b) => b.label),
      ["剩 82%"],
    );
  });

  test("sortAccountsForPoolDisplay & resolveProviderPoolHealth order Active -> highest remaining standby -> soonest reset cooldown -> expired", () => {
    const accounts: RegisteredAccountView[] = [
      makeAcct({ id: "exp", status: "expired", primaryRemainPct: 0 }),
      makeAcct({ id: "cool-late", status: "cooldown", primaryRemainPct: 0, primaryResetAt: NOW_MS + 5 * 3_600_000 }),
      makeAcct({ id: "st-low", status: "ok", primaryRemainPct: 35 }),
      makeAcct({ id: "act", isActive: true, status: "cooldown", primaryRemainPct: 0, primaryResetAt: NOW_MS + 2 * 3_600_000 }),
      makeAcct({ id: "st-high", status: "ok", primaryRemainPct: 92 }),
      makeAcct({ id: "cool-soon", status: "cooldown", primaryRemainPct: 0, primaryResetAt: NOW_MS + 30 * 60_000 }),
    ];

    const sorted = sortAccountsForPoolDisplay(accounts, NOW_MS);
    assert.deepEqual(
      sorted.map((a) => a.id),
      ["act", "st-high", "st-low", "cool-soon", "cool-late", "exp"],
    );

    const health = resolveProviderPoolHealth(accounts, {
      provider: "codex",
      hostId: "host-mac",
      nowMs: NOW_MS,
    });
    assert.equal(health.total, 6);
    assert.equal(health.bestStandby?.id, "st-high");
    assert.equal(health.bestStandbyRemainPct, 92);
    assert.equal(health.expiredCount, 1);
    assert.equal(health.cooldownCount, 2);
  });

  test("compact formatting helpers produce clean human-readable tokens, prices, context & discounts", () => {
    assert.equal(formatCompactTokenCount(4_250_000), "4.25M");
    assert.equal(formatCompactTokenCount(145_000), "145k");
    assert.equal(formatUsdPricePerM(0), "免费");
    assert.equal(formatUsdPricePerM(4), "$4.00");
    assert.equal(formatUsdPricePerM(0.006), "$0.0060");
    assert.equal(formatUsdPricePerM(null), "—");
    assert.equal(formatContextWindowShort(1_048_576), "1.0M");
    assert.equal(formatContextWindowShort(200_000), "200K");
    assert.equal(computeCacheDiscountPct(4, 0.2), 95);
    assert.equal(computeCacheDiscountPct(4, 4), null);
  });
});

describe("b32 modelPricingStore: upstream sync, partial degradation, SSRF rejection & offline fallback", () => {
  test("syncModelPricingFromUpstream merges dual public feeds into live mode and handles offline/SSRF failures gracefully", async () => {
    const initial = getModelPricingStoreSnapshot();
    assert.equal(initial.catalog.mode, "builtin");
    assert.ok(initial.catalog.entries.length >= 25);

    // 1. Both sources succeed
    const okSnap = await syncModelPricingFromUpstream({
      nowMs: NOW_MS,
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes("models.dev")) {
          return new Response(
            JSON.stringify({
              anthropic: {
                models: {
                  "claude-opus-5.6": {
                    id: "claude-opus-5.6",
                    name: "Claude Opus 5.6",
                    reasoning: true,
                    cost: { input: 3.8, output: 19, cache_read: 0.19, cache_write: 4.75 },
                    limit: { context: 1_000_000, output: 128_000 },
                  },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "anthropic/claude-opus-5.6",
                name: "Anthropic: Claude Opus 5.6",
                context_length: 1_000_000,
                pricing: { prompt: "0.000004", completion: "0.00002", input_cache_read: "0.0000002" },
                benchmarks: { artificial_analysis: { intelligence_index: 67, coding_agent_index: 62 }, design_arena: [{ category: "codecategories", elo: 1515 }] },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    assert.equal(okSnap.catalog.mode, "live");
    assert.equal(okSnap.catalog.sources["models.dev"].ok, true);
    assert.equal(okSnap.catalog.sources.openrouter.ok, true);
    assert.equal(okSnap.lastError, null);
    const liveOpus = okSnap.catalog.entries.find((e) => e.id === "claude-opus-5.6");
    assert.equal(liveOpus?.inputPerM, 3.8);
    assert.equal(liveOpus?.leaderboard?.intelligenceIndex, 67);

    // 2. SSRF URL override is strictly blocked and degrades safely without crashing
    resetModelPricingStoreForTest();
    let fetchInvoked = 0;
    const blockedSnap = await syncModelPricingFromUpstream({
      nowMs: NOW_MS + 1000,
      urls: {
        "models.dev": "http://127.0.0.1:8080/api.json",
        openrouter: "https://internal.local/api/v1/models",
      },
      fetchImpl: async () => {
        fetchInvoked += 1;
        return new Response("{}", { status: 200 });
      },
    });
    assert.equal(fetchInvoked, 0, "SSRF guard must block disallowed URLs before calling fetch");
    assert.equal(blockedSnap.catalog.mode, "builtin", "must fall back to builtin catalog");
    assert.ok(blockedSnap.lastError && blockedSnap.lastError.includes("离线内置价目表"));

    // 3. Partial upstream outage still succeeds via surviving feed
    const partialSnap = await syncModelPricingFromUpstream({
      nowMs: NOW_MS + 2000,
      fetchImpl: async (url) => {
        if (String(url).includes("models.dev")) {
          throw new Error("network timeout");
        }
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "openai/gpt-5.4-codex",
                name: "OpenAI: GPT-5.4 Codex",
                context_length: 400_000,
                pricing: { prompt: "0.000002", completion: "0.000012", input_cache_read: "0.0000002" },
                benchmarks: { artificial_analysis: { intelligence_index: 50, coding_agent_index: 56 } },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    assert.equal(partialSnap.catalog.mode, "live");
    assert.equal(partialSnap.catalog.sources["models.dev"].ok, false);
    assert.equal(partialSnap.catalog.sources.openrouter.ok, true);
    assert.ok(partialSnap.lastError?.includes("models.dev 不可达"));
    assert.equal(partialSnap.catalog.entries.find((e) => e.id === "gpt-5.4-codex")?.inputPerM, 2);
  });
});
