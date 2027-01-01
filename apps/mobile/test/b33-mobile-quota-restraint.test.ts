/**
 * b33 Mobile Quota & Cache Restraint Redesign — Same-Package Regression Test.
 *
 * Run inside apps/mobile:
 *   node --test test/b33-mobile-quota-restraint.test.ts
 */
import assert from "node:assert/strict";
import test from "node:test";

const HOOK_KEY = "__hp_b33_mobile_quota_restraint_hook__";
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve?: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (s: string, c?: { parentURL?: string }) => unknown,
    ) => unknown;
  }) => void;
}

const fsSpec = "node:fs";
const urlSpec = "node:url";
const { existsSync, readFileSync } = (await import(fsSpec)) as {
  existsSync: (p: string) => boolean;
  readFileSync: (path: URL, encoding: "utf8") => string;
};
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

async function ensureProtocolHook(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;
  const modSpec = "node:module";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

await ensureProtocolHook();

const {
  aggregateMobileMultiHostUsageCache,
  formatMobileCacheUsd,
  formatMobileCompactTokens,
  resolveMobileProviderHeaderBadges,
} = await import("../src/lib/mobileQuotaCacheBreakdown.ts");

const EMOJI_RE = /\p{Extended_Pictographic}/u;

const modalSrc = readFileSync(new URL("../src/components/MobileQuotasModal.tsx", import.meta.url), "utf8");
const cardSrc = readFileSync(new URL("../src/components/quotas/MobileProviderQuotaCard.tsx", import.meta.url), "utf8");
const cacheSrc = readFileSync(new URL("../src/components/MobileQuotaCacheCard.tsx", import.meta.url), "utf8");

test("b33 mobile modal/card/cache files obey Pocket hygiene, zero emoji, zero native controls, and <=800L", () => {
  for (const [name, src] of [
    ["MobileQuotasModal.tsx", modalSrc],
    ["MobileProviderQuotaCard.tsx", cardSrc],
    ["MobileQuotaCacheCard.tsx", cacheSrc],
  ] as const) {
    assert.equal(EMOJI_RE.test(src), false, `${name} must contain zero emoji`);
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.equal(/<select\b|window\.confirm\s*\(/.test(stripped), false, `${name} must not use native controls`);
    assert.ok(src.split("\n").length <= 800, `${name} must remain <= 800 lines`);
  }
});

test("b33 MobileQuotasModal partitions attention vs healthy providers and forwards secondaryBars", () => {
  assert.ok(modalSrc.includes("attentionGroups"), "must partition attention groups");
  assert.ok(modalSrc.includes("healthyGroups"), "must partition healthy groups");
  assert.ok(modalSrc.includes("需要关注"), "must render 需要关注 section heading");
  assert.ok(modalSrc.includes("运行正常"), "must render 运行正常 section heading");
  assert.ok(modalSrc.includes("secondaryBars={g.secondaryBars}"), "must forward secondaryBars");
  assert.ok(modalSrc.includes("needsAttention={needsAttention}"), "must forward needsAttention");
  assert.ok(modalSrc.includes("MobileProviderQuotaCard"), "must delegate provider card rendering");
});

test("b33 MobileProviderQuotaCard uses calm left accent stripe, 4px bar, and collapsible account pool", () => {
  assert.ok(cardSrc.includes("borderLeftWidth: stripeColor ? 3 : 1"), "warning/exhausted cards use 3px left stripe");
  assert.ok(cardSrc.includes("borderColor: p.divider"), "outer card border stays calm neutral divider");
  assert.ok(cardSrc.includes("height: 4"), "progress bars must be refined 4px height");
  assert.ok(cardSrc.includes("useState(needsAttention)"), "account pool collapsed by default on healthy cards");
  assert.ok(cardSrc.includes("本机账号池"), "must expose reversible account pool toggle");
  assert.ok(cardSrc.includes("次要额度"), "must expose reversible secondary buckets toggle");
});

test("b33 MobileQuotaCacheCard renders sleek 4px proportional bar and inline legend", () => {
  assert.ok(cacheSrc.includes("mobile-quota-four-seg-bar"), "must preserve four-seg bar testID");
  assert.ok(cacheSrc.includes("mobile-quota-cache-hit-rate"), "must preserve hit-rate testID");
  assert.ok(cacheSrc.includes("mobile-quota-cache-savings"), "must preserve savings testID");
  assert.ok(cacheSrc.includes("height: 4"), "proportional bar must be 4px thin");
  assert.ok(cacheSrc.includes("缓存命中"), "must label cache hit rate cleanly");
  assert.ok(cacheSrc.includes("净省"), "must display net savings inline");
});

test("b33 mobile cache breakdown & formatting helpers handle empty, zero, B-scale totals, and deduplicated badges", () => {
  const empty = aggregateMobileMultiHostUsageCache([undefined, undefined]);
  assert.equal(empty.hasAnyTokens, false);
  assert.equal(empty.sessions, 0);
  assert.equal(formatMobileCacheUsd(0), "$0.00");
  assert.equal(formatMobileCompactTokens(0), "0");

  const big = aggregateMobileMultiHostUsageCache([
    {
      window: "7d",
      since: 0,
      fetchedAt: Date.now(),
      available: true,
      total: {
        key: "total",
        label: "total",
        sessions: 2656,
        steps: 26560,
        prompts: 7968,
        input: 1_510_000_000,
        cacheRead: 52_270_000_000,
        cacheWrite: 0,
        output: 228_200_000,
        costUsd: 22558,
      },
      byProject: [],
      byHarness: [],
      byModel: [],
      byDay: [],
    },
  ]);
  assert.equal(big.hasAnyTokens, true);
  assert.equal(big.sessions, 2656);
  assert.ok(big.breakdown.cacheHitRatePct !== null && big.breakdown.cacheHitRatePct > 95);
  assert.match(formatMobileCompactTokens(big.breakdown.cacheRead), /52\.27B|52\.3B/);
  assert.match(formatMobileCacheUsd(22558), /^\$22,?558/);

  const badges = resolveMobileProviderHeaderBadges({
    alertSeverity: "exhausted",
    minRemainPct: 0,
    tone: "bad",
    overallRemainLabel: "已用完",
  });
  assert.equal(badges.filter((b) => b.label === "已用完").length, 1);

  const healthyBadges = resolveMobileProviderHeaderBadges({
    alertSeverity: null,
    minRemainPct: 94,
    tone: "ok",
    overallRemainLabel: "剩 94%",
  });
  assert.equal(healthyBadges.length, 1);
  assert.equal(healthyBadges[0]?.label, "剩 94%");
});
