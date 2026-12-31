/**
 * Permanent regression & property-based suite for multi-bucket model & harness quota badge matching
 * (`v0.3.46-beta.32` Bug 1):
 * - Antigravity multi-bucket quotas (`Gemini` 81% vs third-party `Claude/GPT` 0%):
 *   - Selected `Gemini Helium` (both `follow_main` and direct `acp`) resolves strictly to `余 81%` (`ok`),
 *     never poisoned by `Claude/GPT` 0% or another harness's 0%.
 *   - Antigravity harness overview badge shows `余 81%` (`ok`), NEVER red `余 0%`, while usable buckets remain;
 *     only turns red `余 0%` when ALL buckets on that harness are exhausted.
 *   - Per-model row badges mark exhausted `Claude/GPT` models (including Antigravity placeholder IDs
 *     identified via label) with `余 0%` (`danger`) while marking Gemini models `余 81%` (`ok`).
 * - Single-bucket harnesses (Claude/Codex/Gemini CLI) still collapse `5h` + `7d` via `min` and suppress
 *   redundant per-row pills.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildHarnessOverviewQuotaBadges,
  resolveModelBucketKey,
  resolveModelRowQuotaBadge,
  resolveSelectedModelQuotaBadge,
  type QuotaBarLike,
} from "../src/modelQuotaMatch.ts";

const REAL_AGY_MIXED_QUOTAS: readonly QuotaBarLike[] = [
  { provider: "google", source: "agy", originProvider: "antigravity", focusTier: "primary", label: "5h · Gemini", usedPct: 19 },
  { provider: "google", source: "agy", originProvider: "antigravity", focusTier: "primary", label: "7d · Gemini", usedPct: 12 },
  { provider: "claude", source: "agy", originProvider: "antigravity", focusTier: "secondary", label: "5h · Claude/GPT", usedPct: 100 },
  { provider: "claude", source: "agy", originProvider: "antigravity", focusTier: "secondary", label: "7d · Claude/GPT", usedPct: 100 },
  { provider: "anthropic", source: "claude", label: "Claude 5h", usedPct: 100 },
  { provider: "openai", source: "codex", label: "Codex 5h", usedPct: 10 },
];

describe("b32-model-quota-match: multi-bucket model & harness quota badge invariants", () => {
  test("selected Gemini Helium on Antigravity (follow_main and acp) shows Gemini 81% and never 0%", () => {
    const followMainGemini = resolveSelectedModelQuotaBadge(REAL_AGY_MIXED_QUOTAS, {
      executionMode: "follow_main",
      mainExecutionMode: "acp",
      mainAcpHarness: "antigravity",
      mainAcpModel: "gemini-helium",
    });
    assert.deepEqual(followMainGemini, { label: "余 81%", tone: "ok" });

    const directAcpHelium = resolveSelectedModelQuotaBadge(REAL_AGY_MIXED_QUOTAS, {
      executionMode: "acp",
      acpHarness: "agy",
      acpModel: "MODEL_PLACEHOLDER_M26",
      acpModelLabel: "Gemini Helium",
    });
    assert.deepEqual(directAcpHelium, { label: "余 81%", tone: "ok" });

    const directAcpClaude = resolveSelectedModelQuotaBadge(REAL_AGY_MIXED_QUOTAS, {
      executionMode: "acp",
      acpHarness: "antigravity",
      acpModel: "claude-opus-4-6",
    });
    assert.deepEqual(directAcpClaude, { label: "余 0%", tone: "danger" });

    const directAcpGpt = resolveSelectedModelQuotaBadge(REAL_AGY_MIXED_QUOTAS, {
      executionMode: "acp",
      acpHarness: "antigravity",
      acpModel: "gpt-oss-120b",
    });
    assert.deepEqual(directAcpGpt, { label: "余 0%", tone: "danger" });
  });

  test("Antigravity harness overview shows best usable bucket (81%) and only flashes 0% when all buckets are exhausted", () => {
    const overview = buildHarnessOverviewQuotaBadges(REAL_AGY_MIXED_QUOTAS);
    assert.deepEqual(overview.antigravity, { label: "余 81%", tone: "ok" });
    assert.deepEqual(overview.claude, { label: "余 0%", tone: "danger" });
    assert.deepEqual(overview.codex, { label: "余 90%", tone: "ok" });

    const allExhausted: QuotaBarLike[] = [
      { provider: "google", source: "agy", originProvider: "antigravity", focusTier: "primary", label: "5h · Gemini", usedPct: 100 },
      { provider: "claude", source: "agy", originProvider: "antigravity", focusTier: "secondary", label: "5h · Claude/GPT", usedPct: 100 },
    ];
    assert.deepEqual(buildHarnessOverviewQuotaBadges(allExhausted).antigravity, { label: "余 0%", tone: "danger" });
  });

  test("cross-harness isolation and cloud API selections never leak unrelated local CLI 0%", () => {
    assert.deepEqual(
      resolveSelectedModelQuotaBadge(REAL_AGY_MIXED_QUOTAS, {
        executionMode: "acp",
        acpHarness: "codex",
        acpModel: "gpt-5.4",
      }),
      { label: "余 90%", tone: "ok" },
    );

    assert.equal(
      resolveSelectedModelQuotaBadge(REAL_AGY_MIXED_QUOTAS, {
        executionMode: "cloud",
        acpHarness: "claude",
      }),
      null,
    );

    assert.equal(
      resolveSelectedModelQuotaBadge(REAL_AGY_MIXED_QUOTAS, {
        executionMode: "follow_main",
        mainExecutionMode: "model",
      }),
      null,
    );

    assert.equal(
      resolveSelectedModelQuotaBadge(REAL_AGY_MIXED_QUOTAS, {
        executionMode: "acp",
        acpHarness: "kimi",
        acpModel: "kimi-k2.5",
      }),
      null,
    );
  });

  test("per-model row badges distinguish Antigravity buckets while staying null on single-bucket harnesses", () => {
    assert.deepEqual(resolveModelRowQuotaBadge(REAL_AGY_MIXED_QUOTAS, "antigravity", "gemini-helium", "Gemini Helium"), {
      label: "余 81%",
      tone: "ok",
    });
    assert.deepEqual(
      resolveModelRowQuotaBadge(REAL_AGY_MIXED_QUOTAS, "antigravity", "MODEL_PLACEHOLDER_M35", "Claude Sonnet 4.6 (Thinking)"),
      { label: "余 0%", tone: "danger" },
    );
    assert.deepEqual(resolveModelRowQuotaBadge(REAL_AGY_MIXED_QUOTAS, "antigravity", "gpt-oss-120b"), {
      label: "余 0%",
      tone: "danger",
    });
    assert.equal(resolveModelRowQuotaBadge(REAL_AGY_MIXED_QUOTAS, "codex", "gpt-5.4"), null);
    assert.equal(resolveModelRowQuotaBadge(REAL_AGY_MIXED_QUOTAS, "claude", "claude-sonnet-4-6"), null);
  });

  test("legacy Antigravity bars without focusTier and single-bucket multi-window harnesses classify accurately", () => {
    const legacyBars: QuotaBarLike[] = [
      { provider: "google", source: "agy", label: "5h · Gemini", usedPct: 19 },
      { provider: "antigravity-claude", source: "agy", label: "5h · Claude/GPT", usedPct: 100 },
      { provider: "anthropic", source: "claude", label: "Claude 5h", usedPct: 22 },
      { provider: "anthropic", source: "claude", label: "Claude 7d", usedPct: 38 },
    ];
    const badges = buildHarnessOverviewQuotaBadges(legacyBars);
    assert.deepEqual(badges.antigravity, { label: "余 81%", tone: "ok" });
    assert.deepEqual(badges.claude, { label: "余 62%", tone: "ok" });
    assert.equal(resolveModelBucketKey("antigravity", "gemini-3-pro"), "gemini");
    assert.equal(resolveModelBucketKey("antigravity", "claude-sonnet-4-6"), "claude_gpt");
  });

  test("seeded property check: Antigravity overview always equals max(bucketRemains) and Gemini selection never sees Claude 0%", () => {
    let seed = 0x517cc1b7;
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % (max + 1);
    };
    for (let i = 0; i < 64; i += 1) {
      const gem5h = nextInt(100);
      const gem7d = nextInt(100);
      const claude5h = nextInt(100);
      const claude7d = nextInt(100);
      const expectedGem = Math.min(100 - gem5h, 100 - gem7d);
      const expectedClaude = Math.min(100 - claude5h, 100 - claude7d);
      const bars: QuotaBarLike[] = [
        { provider: "google", source: "agy", originProvider: "antigravity", focusTier: "primary", label: "5h · Gemini", usedPct: gem5h },
        { provider: "google", source: "agy", originProvider: "antigravity", focusTier: "primary", label: "7d · Gemini", usedPct: gem7d },
        { provider: "claude", source: "agy", originProvider: "antigravity", focusTier: "secondary", label: "5h · Claude/GPT", usedPct: claude5h },
        { provider: "claude", source: "agy", originProvider: "antigravity", focusTier: "secondary", label: "7d · Claude/GPT", usedPct: claude7d },
      ];
      const overview = buildHarnessOverviewQuotaBadges(bars);
      assert.equal(overview.antigravity?.label, `余 ${Math.max(expectedGem, expectedClaude)}%`);
      const gemSelected = resolveSelectedModelQuotaBadge(bars, {
        executionMode: "follow_main",
        mainExecutionMode: "acp",
        mainAcpHarness: "antigravity",
        mainAcpModel: "gemini-helium",
      });
      assert.equal(gemSelected?.label, `余 ${expectedGem}%`);
      const claudeSelected = resolveSelectedModelQuotaBadge(bars, {
        executionMode: "acp",
        acpHarness: "antigravity",
        acpModel: "claude-opus-4-6",
      });
      assert.equal(claudeSelected?.label, `余 ${expectedClaude}%`);
    }
  });
});
